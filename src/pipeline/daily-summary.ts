import type {
  DailyPlayerStats,
  DailySummaryMatchBrief,
  DailySummaryReviewContext,
  DailySummaryReviewProvider,
  DailySummaryReviewResult,
} from '../advice/daily-summary-types.js';
import type { KookRestClient } from '../kook/rest-client.js';
import type { DailySummaryCardViewModel } from '../render/daily-card-html.js';
import type { PlaywrightCardRenderer } from '../render/card-renderer.js';
import {
  getGamingDateKey,
  type DailyMatchPlayerRecord,
  type DailyStatsStore,
} from '../storage/daily-stats-store.js';
import type { PipelineLogger } from './match-processor.js';

export interface DailySummaryServiceOptions {
  dailyStatsStore: Pick<
    DailyStatsStore,
    'listByGamingDate' | 'hasUnsummarizedMatches' | 'markDailySummarySent'
  >;
  reviewProvider: DailySummaryReviewProvider;
  cardRenderer: Pick<PlaywrightCardRenderer, 'renderDailySummary'>;
  kookClient: Pick<KookRestClient, 'uploadAsset' | 'sendChannelImage'>;
  kookChannelId: string;
  timezone: string;
  logger?: PipelineLogger;
  nowMs?: () => number;
}

export interface PushDailySummaryOptions {
  /** Timestamp inside the target gaming day (defaults to nowMs()). */
  referenceMs?: number;
  /** Explicit gaming date (`YYYY-MM-DD`); takes precedence over referenceMs. */
  gamingDate?: string;
  /** Bypass unsummarized watermark deduplication (used by manual `!pubg today`). */
  force?: boolean;
}

export interface PushDailySummaryResult {
  sent: boolean;
  gamingDate: string;
  matchCount: number;
  playerCount: number;
  skippedReason?: 'no_matches' | 'already_summarized';
}

export interface AggregatedDailyData {
  context: DailySummaryReviewContext;
  sessionRangeText: string;
  latestFinishedAtMs: number;
}

const NOOP_LOGGER: PipelineLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

const EARLY_DEATH_THRESHOLD_SEC = 300;

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function extractLocalClockParts(
  ms: number,
  timezone: string,
): { dateKey: string; timeText: string } {
  const safeMs = Number.isFinite(ms) ? ms : Date.now();
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = formatter.formatToParts(new Date(safeMs));
  const year = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  const rawHour = parts.find((p) => p.type === 'hour')?.value ?? '00';
  const hour = rawHour === '24' ? '00' : rawHour;
  const minute = parts.find((p) => p.type === 'minute')?.value ?? '00';
  return {
    dateKey: `${year}-${month}-${day}`,
    timeText: `${hour}:${minute}`,
  };
}

export function formatSessionRange(
  startMs: number,
  endMs: number,
  timezone: string,
): string {
  const safeStart = Number.isFinite(startMs) && startMs > 0 ? startMs : endMs;
  const safeEnd = Number.isFinite(endMs) && endMs > 0 ? endMs : safeStart;
  const start = extractLocalClockParts(safeStart, timezone);
  const end = extractLocalClockParts(safeEnd, timezone);
  if (start.dateKey !== end.dateKey) {
    return `${start.timeText} ~ 次日 ${end.timeText}`;
  }
  return `${start.timeText} ~ ${end.timeText}`;
}

/**
 * Pure aggregation transforming raw `daily_match_stats` rows for a single gaming
 * day into a sanitized `DailySummaryReviewContext` ready for rule-based or future
 * LLM review generation and card rendering.
 */
export function aggregateDailyRecords(
  records: readonly DailyMatchPlayerRecord[],
  gamingDate: string,
  timezone: string,
): AggregatedDailyData {
  interface MutableMatch {
    matchId: string;
    mapZh: string;
    modeLabel: string;
    rank: number;
    totalTeams: number;
    won: boolean;
    startedAtMs: number;
    finishedAtMs: number;
    durationSec: number;
    squadKills: number;
    squadDamage: number;
    telemetryDegraded: boolean;
  }

  interface MutablePlayer {
    accountId: string;
    pubgName: string;
    displayName: string | null;
    matchesPlayed: number;
    wins: number;
    top5Count: number;
    rankSum: number;
    validRankCount: number;
    bestRank: number;
    totalKills: number;
    totalAssists: number;
    totalDeaths: number;
    totalDbnos: number;
    totalDamage: number;
    totalRevives: number;
    totalSurvivalTimeSec: number;
    headshotKills: number;
    longestKill: number;
    totalHeals: number;
    totalBoosts: number;
    totalHealAmount: number;
    totalThrowablePickups: number;
    totalThrowablesUsed: number;
    totalThrowableDamage: number;
    totalThrowableKills: number;
    totalFriendlyFireDamage: number;
    earlyDeathCount: number;
    bluezoneDeathCount: number;
    selfKillCount: number;
    telemetryMatchesCount: number;
    telemetryDegradedMatchesCount: number;
  }

  const matchesById = new Map<string, MutableMatch>();
  const playersById = new Map<string, MutablePlayer>();

  let sessionStartMs = Number.POSITIVE_INFINITY;
  let sessionEndMs = 0;
  let anyTelemetryDegraded = false;

  for (const r of records) {
    const startCandidate =
      Number.isFinite(r.startedAtMs) && r.startedAtMs > 0 ? r.startedAtMs : r.finishedAtMs;
    if (Number.isFinite(startCandidate) && startCandidate < sessionStartMs) {
      sessionStartMs = startCandidate;
    }
    if (Number.isFinite(r.finishedAtMs) && r.finishedAtMs > sessionEndMs) {
      sessionEndMs = r.finishedAtMs;
    }
    if (r.telemetryDegraded) {
      anyTelemetryDegraded = true;
    }

    // Match digest
    const existingMatch = matchesById.get(r.matchId);
    if (!existingMatch) {
      matchesById.set(r.matchId, {
        matchId: r.matchId,
        mapZh: r.mapZh,
        modeLabel: r.modeLabel,
        rank: r.rank,
        totalTeams: r.totalTeams,
        won: r.won,
        startedAtMs: startCandidate,
        finishedAtMs: r.finishedAtMs,
        durationSec: r.durationSec,
        squadKills: r.kills,
        squadDamage: r.damageDealt,
        telemetryDegraded: r.telemetryDegraded,
      });
    } else {
      if (r.rank > 0 && (existingMatch.rank <= 0 || r.rank < existingMatch.rank)) {
        existingMatch.rank = r.rank;
      }
      existingMatch.won = existingMatch.won || r.won;
      existingMatch.startedAtMs = Math.min(existingMatch.startedAtMs, startCandidate);
      existingMatch.finishedAtMs = Math.max(existingMatch.finishedAtMs, r.finishedAtMs);
      existingMatch.squadKills += r.kills;
      existingMatch.squadDamage = round1(existingMatch.squadDamage + r.damageDealt);
      existingMatch.telemetryDegraded = existingMatch.telemetryDegraded || r.telemetryDegraded;
    }

    // Player stats
    let player = playersById.get(r.accountId);
    if (!player) {
      player = {
        accountId: r.accountId,
        pubgName: r.pubgName,
        displayName: r.displayName,
        matchesPlayed: 0,
        wins: 0,
        top5Count: 0,
        rankSum: 0,
        validRankCount: 0,
        bestRank: Number.POSITIVE_INFINITY,
        totalKills: 0,
        totalAssists: 0,
        totalDeaths: 0,
        totalDbnos: 0,
        totalDamage: 0,
        totalRevives: 0,
        totalSurvivalTimeSec: 0,
        headshotKills: 0,
        longestKill: 0,
        totalHeals: 0,
        totalBoosts: 0,
        totalHealAmount: 0,
        totalThrowablePickups: 0,
        totalThrowablesUsed: 0,
        totalThrowableDamage: 0,
        totalThrowableKills: 0,
        totalFriendlyFireDamage: 0,
        earlyDeathCount: 0,
        bluezoneDeathCount: 0,
        selfKillCount: 0,
        telemetryMatchesCount: 0,
        telemetryDegradedMatchesCount: 0,
      };
      playersById.set(r.accountId, player);
    } else {
      // Records arrive sorted oldest -> newest so latest names/aliases win
      if (r.pubgName) {
        player.pubgName = r.pubgName;
      }
      if (r.displayName !== null) {
        player.displayName = r.displayName;
      }
    }

    player.matchesPlayed += 1;
    if (r.won) {
      player.wins += 1;
    }
    if (r.rank > 0) {
      player.rankSum += r.rank;
      player.validRankCount += 1;
      if (r.rank < player.bestRank) {
        player.bestRank = r.rank;
      }
      if (r.rank <= 5) {
        player.top5Count += 1;
      }
    }

    player.totalKills += r.kills;
    player.totalAssists += r.assists;
    player.totalDeaths += r.deaths;
    player.totalDbnos += r.dbnos;
    player.totalDamage = round1(player.totalDamage + r.damageDealt);
    player.totalRevives += r.revives;
    player.totalSurvivalTimeSec += r.survivalTimeSec;
    player.headshotKills += r.headshotKills;
    if (r.longestKill > player.longestKill) {
      player.longestKill = r.longestKill;
    }
    player.totalHeals += r.heals;
    player.totalBoosts += r.boosts;

    if (r.deaths > 0 && r.survivalTimeSec < EARLY_DEATH_THRESHOLD_SEC) {
      player.earlyDeathCount += 1;
    }

    if (r.telemetryDegraded) {
      player.telemetryDegradedMatchesCount += 1;
    } else {
      player.telemetryMatchesCount += 1;
      player.totalHealAmount = round1(player.totalHealAmount + r.healAmount);
      player.totalThrowablePickups += r.throwablePickups;
      player.totalThrowablesUsed += r.throwablesUsed;
      player.totalThrowableDamage = round1(player.totalThrowableDamage + r.throwableDamage);
      player.totalThrowableKills += r.throwableKills;
      player.totalFriendlyFireDamage = round1(
        player.totalFriendlyFireDamage + r.friendlyFireDamage,
      );
      if (r.diedOutsideSafeZone) {
        player.bluezoneDeathCount += 1;
      }
      if (r.selfKilled) {
        player.selfKillCount += 1;
      }
    }
  }

  const matches: DailySummaryMatchBrief[] = Array.from(matchesById.values())
    .sort((a, b) => a.finishedAtMs - b.finishedAtMs || a.matchId.localeCompare(b.matchId))
    .map((m) => ({
      ...m,
      squadDamage: round1(m.squadDamage),
    }));

  const players: DailyPlayerStats[] = Array.from(playersById.values())
    .map((p): DailyPlayerStats => {
      const kda = round2((p.totalKills + p.totalAssists) / Math.max(1, p.totalDeaths));
      const avgDamage = p.matchesPlayed > 0 ? round1(p.totalDamage / p.matchesPlayed) : 0;
      const avgRank = p.validRankCount > 0 ? round1(p.rankSum / p.validRankCount) : 0;
      const avgSurvivalTimeSec =
        p.matchesPlayed > 0 ? Math.round(p.totalSurvivalTimeSec / p.matchesPlayed) : 0;

      return {
        accountId: p.accountId,
        pubgName: p.pubgName,
        displayName: p.displayName,
        matchesPlayed: p.matchesPlayed,
        wins: p.wins,
        top5Count: p.top5Count,
        avgRank,
        bestRank: Number.isFinite(p.bestRank) ? p.bestRank : 0,
        totalKills: p.totalKills,
        totalAssists: p.totalAssists,
        totalDeaths: p.totalDeaths,
        kda,
        totalDbnos: p.totalDbnos,
        totalDamage: round1(p.totalDamage),
        avgDamage,
        totalRevives: p.totalRevives,
        totalSurvivalTimeSec: p.totalSurvivalTimeSec,
        avgSurvivalTimeSec,
        headshotKills: p.headshotKills,
        longestKill: round1(p.longestKill),
        totalHeals: p.totalHeals,
        totalBoosts: p.totalBoosts,
        totalHealAmount: round1(p.totalHealAmount),
        totalThrowablePickups: p.totalThrowablePickups,
        totalThrowablesUsed: p.totalThrowablesUsed,
        totalThrowableDamage: round1(p.totalThrowableDamage),
        totalThrowableKills: p.totalThrowableKills,
        totalFriendlyFireDamage: round1(p.totalFriendlyFireDamage),
        earlyDeathCount: p.earlyDeathCount,
        bluezoneDeathCount: p.bluezoneDeathCount,
        selfKillCount: p.selfKillCount,
        telemetryMatchesCount: p.telemetryMatchesCount,
        telemetryDegradedMatchesCount: p.telemetryDegradedMatchesCount,
      };
    })
    .sort((a, b) => {
      if (b.totalDamage !== a.totalDamage) {
        return b.totalDamage - a.totalDamage;
      }
      if (b.totalKills !== a.totalKills) {
        return b.totalKills - a.totalKills;
      }
      if (b.kda !== a.kda) {
        return b.kda - a.kda;
      }
      return a.pubgName.localeCompare(b.pubgName);
    });

  const totalMatches = matches.length;
  const totalWins = matches.reduce((sum, m) => sum + (m.won ? 1 : 0), 0);
  const squadTotalKills = players.reduce((sum, p) => sum + p.totalKills, 0);
  const squadTotalDamage = round1(players.reduce((sum, p) => sum + p.totalDamage, 0));

  const resolvedStartMs = Number.isFinite(sessionStartMs) ? sessionStartMs : sessionEndMs;
  const sessionRangeText = formatSessionRange(resolvedStartMs, sessionEndMs, timezone);

  const context: DailySummaryReviewContext = {
    gamingDate,
    timezone,
    sessionStartMs: resolvedStartMs,
    sessionEndMs,
    totalMatches,
    totalWins,
    squadTotalKills,
    squadTotalDamage,
    anyTelemetryDegraded,
    matches,
    players,
  };

  return {
    context,
    sessionRangeText,
    latestFinishedAtMs: sessionEndMs,
  };
}

export class DailySummaryService {
  private readonly dailyStatsStore: DailySummaryServiceOptions['dailyStatsStore'];
  private readonly reviewProvider: DailySummaryReviewProvider;
  private readonly cardRenderer: DailySummaryServiceOptions['cardRenderer'];
  private readonly kookClient: DailySummaryServiceOptions['kookClient'];
  private readonly kookChannelId: string;
  private readonly timezone: string;
  private readonly logger: PipelineLogger;
  private readonly nowMs: () => number;

  constructor(options: DailySummaryServiceOptions) {
    this.dailyStatsStore = options.dailyStatsStore;
    this.reviewProvider = options.reviewProvider;
    this.cardRenderer = options.cardRenderer;
    this.kookClient = options.kookClient;
    this.kookChannelId = options.kookChannelId;
    this.timezone = options.timezone;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  async pushDailySummary(options?: PushDailySummaryOptions): Promise<PushDailySummaryResult> {
    const force = options?.force === true;
    const gamingDate =
      options?.gamingDate ??
      getGamingDateKey(options?.referenceMs ?? this.nowMs(), this.timezone);

    const records = this.dailyStatsStore.listByGamingDate(gamingDate);
    if (records.length === 0) {
      return {
        sent: false,
        gamingDate,
        matchCount: 0,
        playerCount: 0,
        skippedReason: 'no_matches',
      };
    }

    if (!force && !this.dailyStatsStore.hasUnsummarizedMatches(gamingDate)) {
      this.logger.debug(
        { gamingDate },
        'Daily battle summary already sent for latest match; skipping duplicate',
      );
      return {
        sent: false,
        gamingDate,
        matchCount: 0,
        playerCount: 0,
        skippedReason: 'already_summarized',
      };
    }

    const aggregated = aggregateDailyRecords(records, gamingDate, this.timezone);
    const { context, sessionRangeText, latestFinishedAtMs } = aggregated;

    let reviewResult: DailySummaryReviewResult = {
      provider: this.reviewProvider.name,
      overallHeadline: null,
      playerReviews: [],
    };
    try {
      reviewResult = await this.reviewProvider.generate(context);
    } catch (err) {
      this.logger.warn(
        { gamingDate, provider: this.reviewProvider.name, err: formatError(err) },
        'Daily summary review provider failed; continuing with stats-only card',
      );
    }

    const viewModel: DailySummaryCardViewModel = {
      gamingDate,
      sessionRangeText,
      timezone: this.timezone,
      totalMatches: context.totalMatches,
      totalWins: context.totalWins,
      squadTotalKills: context.squadTotalKills,
      squadTotalDamage: context.squadTotalDamage,
      players: context.players,
      matches: context.matches,
      overallHeadline: reviewResult.overallHeadline,
      reviews: reviewResult.playerReviews,
      anyTelemetryDegraded: context.anyTelemetryDegraded,
    };

    const png = await this.cardRenderer.renderDailySummary(viewModel, {
      priority: force ? 'high' : 'normal',
      channelId: this.kookChannelId,
    });
    const safeDate = gamingDate.replace(/[^0-9-]/g, '');
    const filename = `pubg-daily-summary-${safeDate || 'today'}.png`;
    const assetUrl = await this.kookClient.uploadAsset(png, filename);
    await this.kookClient.sendChannelImage(this.kookChannelId, assetUrl);

    if (!force && latestFinishedAtMs > 0) {
      this.dailyStatsStore.markDailySummarySent(gamingDate, latestFinishedAtMs);
    }

    this.logger.info(
      {
        gamingDate,
        matchCount: context.totalMatches,
        playerCount: context.players.length,
        totalWins: context.totalWins,
        reviewProvider: reviewResult.provider,
        force,
      },
      'Pushed daily battle summary image to KOOK channel',
    );

    return {
      sent: true,
      gamingDate,
      matchCount: context.totalMatches,
      playerCount: context.players.length,
    };
  }
}
