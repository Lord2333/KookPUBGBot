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
  DEFAULT_GAMING_DAY_RESET_HOUR,
  getGamingDateKey,
  type DailyMatchPlayerRecord,
  type DailyStatsStore,
} from '../storage/daily-stats-store.js';
import type {
  DailySummaryPushRecord,
  DailySummaryPushScope,
  DailySummaryPushStore,
  DailySummaryPushTriggerType,
} from '../storage/daily-summary-push-store.js';
import {
  clusterDailySquadGroups,
  formatPlayerShortName,
  type DailySquadGroup,
} from './daily-squad-grouper.js';
import type { PipelineLogger } from './match-processor.js';

export const DEFAULT_POLL_ACTIVE_IDLE_MINUTES = 26;
export const DEFAULT_STALE_GROUP_MAX_AGE_MS = 6 * 3_600_000;
export const DEFAULT_RECENT_URL_REUSE_MS = 10 * 60_000;

export type DailySummaryRequestedScope = DailySummaryPushScope | 'auto';

export type PushDailySummaryStatus =
  | 'sent'
  | 'no_matches'
  | 'already_summarized'
  | 'ambiguous_groups'
  | 'skipped_disabled'
  | 'skipped_paused'
  | 'skipped_quota'
  | 'skipped_stale';

export interface DailySquadGroupOption {
  groupKey: string;
  label: string;
  matchCount: number;
  coreAccountIds: string[];
  allAccountIds: string[];
  lastMatchFinishedAtMs: number;
}

export interface DailySummaryServiceOptions {
  dailyStatsStore: Pick<
    DailyStatsStore,
    'listByGamingDate' | 'hasUnsummarizedMatches' | 'markDailySummarySent'
  >;
  dailySummaryPushStore?: Pick<
    DailySummaryPushStore,
    'recordPush' | 'listByGamingDate' | 'findRecentMatchingUrl'
  >;
  reviewProvider: DailySummaryReviewProvider;
  cardRenderer: Pick<PlaywrightCardRenderer, 'renderDailySummary'>;
  kookClient: Pick<KookRestClient, 'uploadAsset' | 'sendChannelImage'>;
  kookChannelId: string;
  timezone: string;
  pollActiveIdleMinutes?: number;
  staleGroupMaxAgeMs?: number;
  recentUrlReuseMs?: number;
  matchStore?: { isAutoPushPaused(): boolean };
  dailySummaryEnabled?: boolean | (() => boolean);
  canAutoPush?: () => boolean;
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
  /** Target scope. `'auto'` resolves squad/solo from `targetAccountId` or single-group day. */
  scope?: DailySummaryRequestedScope;
  /** Target player accountId (used by `scope: 'auto'`, `'group'`, or `'solo'`). */
  targetAccountId?: string;
  /** Explicit groupKey when targeting a specific squad group. */
  groupKey?: string;
  /** Trigger source recorded in `daily_summary_pushes`. */
  triggerType?: DailySummaryPushTriggerType;
  /** KOOK message id to reply to (enables KOOK 5-minute reply discount). */
  replyMsgId?: string;
  /** Explicit render queue priority override. */
  priority?: 'high' | 'normal';
}

export interface PushDailySummaryResult {
  sent: boolean;
  status: PushDailySummaryStatus;
  gamingDate: string;
  matchCount: number;
  playerCount: number;
  scope?: DailySummaryPushScope;
  groupKey?: string;
  groupLabel?: string;
  reusedAssetUrl?: boolean;
  groups?: DailySquadGroupOption[];
  skippedReason?:
    | 'no_matches'
    | 'already_summarized'
    | 'ambiguous_groups'
    | 'disabled'
    | 'paused'
    | 'quota'
    | 'stale';
}

export interface CheckIdleGroupsResult {
  checkedDates: string[];
  pushedGroups: Array<{ gamingDate: string; groupKey: string; matchCount: number }>;
  skippedGroups: Array<{
    gamingDate: string;
    groupKey: string;
    reason: 'not_idle' | 'stale' | 'already_covered' | 'disabled' | 'paused' | 'quota';
  }>;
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

function normalizeMatchIds(ids: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const id of ids) {
    if (id.length > 0) {
      unique.add(id);
    }
  }
  return Array.from(unique).sort();
}

function collectMatchIds(records: readonly DailyMatchPlayerRecord[]): string[] {
  return normalizeMatchIds(records.map((r) => r.matchId));
}

function countUniquePlayers(records: readonly DailyMatchPlayerRecord[]): number {
  return new Set(records.map((r) => r.accountId)).size;
}

function isMatchIdSubset(subset: readonly string[], superset: readonly string[]): boolean {
  if (subset.length === 0) {
    return false;
  }
  const set = new Set(superset);
  for (const id of subset) {
    if (!set.has(id)) {
      return false;
    }
  }
  return true;
}

/**
 * Checks whether a valid squad group's matchIds are already completely covered by prior pushes.
 * A `scope === 'all'` push only suppresses a squad group when the day has exactly 1 valid squad
 * group, so multi-group overviews never silence an individual squad's dedicated report.
 */
export function isSquadGroupCoveredByPushes(
  group: Pick<DailySquadGroup, 'groupKey' | 'matchIds'>,
  totalValidSquadGroups: number,
  pushes: readonly DailySummaryPushRecord[],
): boolean {
  for (const pushed of pushes) {
    if (pushed.scope === 'group' && pushed.groupKey === group.groupKey) {
      if (isMatchIdSubset(group.matchIds, pushed.coveredMatchIds)) {
        return true;
      }
    } else if (pushed.scope === 'all' && totalValidSquadGroups === 1) {
      if (isMatchIdSubset(group.matchIds, pushed.coveredMatchIds)) {
        return true;
      }
    }
  }
  return false;
}

function toGroupOptions(groups: readonly DailySquadGroup[]): DailySquadGroupOption[] {
  return groups.map((g) => ({
    groupKey: g.groupKey,
    label: g.label,
    matchCount: g.matchIds.length,
    coreAccountIds: g.coreAccountIds,
    allAccountIds: g.allAccountIds,
    lastMatchFinishedAtMs: g.lastMatchFinishedAtMs,
  }));
}

function pickLatestGroup(groups: readonly DailySquadGroup[]): DailySquadGroup | null {
  if (groups.length === 0) {
    return null;
  }
  let best = groups[0]!;
  for (let i = 1; i < groups.length; i += 1) {
    const candidate = groups[i]!;
    if (
      candidate.lastMatchFinishedAtMs > best.lastMatchFinishedAtMs ||
      (candidate.lastMatchFinishedAtMs === best.lastMatchFinishedAtMs &&
        candidate.groupKey.localeCompare(best.groupKey) < 0)
    ) {
      best = candidate;
    }
  }
  return best;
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

interface InFlightFlight {
  coveredKey: string;
  promise: Promise<PushDailySummaryResult>;
}

interface ResolvedPushTarget {
  scope: DailySummaryPushScope;
  groupKey: string;
  groupLabel?: string;
  targetRecords: DailyMatchPlayerRecord[];
  totalValidSquadGroups: number;
  allowLegacyWatermarkWrite: boolean;
}

export class DailySummaryService {
  private readonly dailyStatsStore: DailySummaryServiceOptions['dailyStatsStore'];
  private readonly dailySummaryPushStore?: DailySummaryServiceOptions['dailySummaryPushStore'];
  private readonly reviewProvider: DailySummaryReviewProvider;
  private readonly cardRenderer: DailySummaryServiceOptions['cardRenderer'];
  private readonly kookClient: DailySummaryServiceOptions['kookClient'];
  private readonly kookChannelId: string;
  private readonly timezone: string;
  private readonly pollActiveIdleMinutes: number;
  private readonly staleGroupMaxAgeMs: number;
  private readonly recentUrlReuseMs: number;
  private readonly matchStore?: { isAutoPushPaused(): boolean };
  private readonly dailySummaryEnabled: boolean | (() => boolean);
  private readonly canAutoPush?: () => boolean;
  private readonly logger: PipelineLogger;
  private readonly nowMs: () => number;

  private readonly inFlightByGroup = new Map<string, InFlightFlight>();

  constructor(options: DailySummaryServiceOptions) {
    this.dailyStatsStore = options.dailyStatsStore;
    this.dailySummaryPushStore = options.dailySummaryPushStore;
    this.reviewProvider = options.reviewProvider;
    this.cardRenderer = options.cardRenderer;
    this.kookClient = options.kookClient;
    this.kookChannelId = options.kookChannelId;
    this.timezone = options.timezone;
    this.pollActiveIdleMinutes =
      options.pollActiveIdleMinutes !== undefined &&
      Number.isFinite(options.pollActiveIdleMinutes) &&
      options.pollActiveIdleMinutes > 0
        ? options.pollActiveIdleMinutes
        : DEFAULT_POLL_ACTIVE_IDLE_MINUTES;
    this.staleGroupMaxAgeMs =
      options.staleGroupMaxAgeMs !== undefined &&
      Number.isFinite(options.staleGroupMaxAgeMs) &&
      options.staleGroupMaxAgeMs > 0
        ? options.staleGroupMaxAgeMs
        : DEFAULT_STALE_GROUP_MAX_AGE_MS;
    this.recentUrlReuseMs =
      options.recentUrlReuseMs !== undefined &&
      Number.isFinite(options.recentUrlReuseMs) &&
      options.recentUrlReuseMs >= 0
        ? options.recentUrlReuseMs
        : DEFAULT_RECENT_URL_REUSE_MS;
    this.matchStore = options.matchStore;
    this.dailySummaryEnabled = options.dailySummaryEnabled ?? true;
    this.canAutoPush = options.canAutoPush;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  private isDailySummaryEnabled(): boolean {
    return typeof this.dailySummaryEnabled === 'function'
      ? this.dailySummaryEnabled()
      : this.dailySummaryEnabled;
  }

  private getCandidateGamingDates(nowMs: number): string[] {
    const idleMs = this.pollActiveIdleMinutes * 60_000;
    const prevDate = getGamingDateKey(nowMs - idleMs, this.timezone, DEFAULT_GAMING_DAY_RESET_HOUR);
    const currDate = getGamingDateKey(nowMs, this.timezone, DEFAULT_GAMING_DAY_RESET_HOUR);
    return prevDate === currDate ? [currDate] : [prevDate, currDate];
  }

  /**
   * Returns the count of non-stale valid squad groups across the active gaming-day window.
   */
  getActiveGroupCount(nowMsOverride?: number): number {
    const nowMs = nowMsOverride ?? this.nowMs();
    const candidateDates = this.getCandidateGamingDates(nowMs);
    const activeKeys = new Set<string>();

    for (const gamingDate of candidateDates) {
      const records = this.dailyStatsStore.listByGamingDate(gamingDate);
      if (records.length === 0) {
        continue;
      }
      const { squadGroups } = clusterDailySquadGroups(records);
      for (const group of squadGroups) {
        if (nowMs - group.lastMatchFinishedAtMs <= this.staleGroupMaxAgeMs) {
          activeKeys.add(`${gamingDate}:${group.groupKey}`);
        }
      }
    }

    return activeKeys.size;
  }

  /**
   * Scans candidate gaming dates (crossing 06:00 rollover when needed) and independently
   * triggers idle daily summary cards for each valid squad group that has been idle for
   * at least `pollActiveIdleMinutes` and is not stale (> `staleGroupMaxAgeMs`).
   */
  async checkIdleGroupsAndPush(nowMsOverride?: number): Promise<CheckIdleGroupsResult> {
    const nowMs = nowMsOverride ?? this.nowMs();
    const idleMs = this.pollActiveIdleMinutes * 60_000;
    const checkedDates = this.getCandidateGamingDates(nowMs);

    const result: CheckIdleGroupsResult = {
      checkedDates,
      pushedGroups: [],
      skippedGroups: [],
    };

    for (const gamingDate of checkedDates) {
      const records = this.dailyStatsStore.listByGamingDate(gamingDate);
      if (records.length === 0) {
        continue;
      }

      const { squadGroups } = clusterDailySquadGroups(records);
      const totalValidSquadGroups = squadGroups.length;
      if (totalValidSquadGroups === 0) {
        continue;
      }

      for (const group of squadGroups) {
        const ageMs = nowMs - group.lastMatchFinishedAtMs;
        if (ageMs > this.staleGroupMaxAgeMs) {
          result.skippedGroups.push({ gamingDate, groupKey: group.groupKey, reason: 'stale' });
          continue;
        }
        if (ageMs < idleMs) {
          result.skippedGroups.push({ gamingDate, groupKey: group.groupKey, reason: 'not_idle' });
          continue;
        }

        // Watermark pre-check before touching gates / LLM / renderer
        if (this.dailySummaryPushStore) {
          const pushed = this.dailySummaryPushStore.listByGamingDate(
            this.kookChannelId,
            gamingDate,
          );
          if (isSquadGroupCoveredByPushes(group, totalValidSquadGroups, pushed)) {
            result.skippedGroups.push({
              gamingDate,
              groupKey: group.groupKey,
              reason: 'already_covered',
            });
            continue;
          }
        } else if (!this.dailyStatsStore.hasUnsummarizedMatches(gamingDate)) {
          result.skippedGroups.push({
            gamingDate,
            groupKey: group.groupKey,
            reason: 'already_covered',
          });
          continue;
        }

        if (!this.isDailySummaryEnabled()) {
          result.skippedGroups.push({ gamingDate, groupKey: group.groupKey, reason: 'disabled' });
          continue;
        }
        if (this.matchStore?.isAutoPushPaused()) {
          result.skippedGroups.push({ gamingDate, groupKey: group.groupKey, reason: 'paused' });
          continue;
        }
        if (this.canAutoPush && !this.canAutoPush()) {
          result.skippedGroups.push({ gamingDate, groupKey: group.groupKey, reason: 'quota' });
          continue;
        }

        try {
          const pushRes = await this.pushResolvedTarget({
            gamingDate,
            target: {
              scope: 'group',
              groupKey: group.groupKey,
              groupLabel: group.label,
              targetRecords: group.records,
              totalValidSquadGroups,
              allowLegacyWatermarkWrite: false,
            },
            force: false,
            triggerType: 'auto_idle',
            priority: 'normal',
            matchIdsOverride: group.matchIds,
          });
          if (pushRes.sent) {
            result.pushedGroups.push({
              gamingDate,
              groupKey: group.groupKey,
              matchCount: pushRes.matchCount,
            });
          } else if (pushRes.skippedReason === 'already_summarized') {
            result.skippedGroups.push({
              gamingDate,
              groupKey: group.groupKey,
              reason: 'already_covered',
            });
          }
        } catch (err) {
          this.logger.error(
            { gamingDate, groupKey: group.groupKey, err: formatError(err) },
            'Failed to push idle squad group daily summary',
          );
        }
      }
    }

    return result;
  }

  async pushDailySummary(options?: PushDailySummaryOptions): Promise<PushDailySummaryResult> {
    const force = options?.force === true;
    const gamingDate =
      options?.gamingDate ??
      getGamingDateKey(
        options?.referenceMs ?? this.nowMs(),
        this.timezone,
        DEFAULT_GAMING_DAY_RESET_HOUR,
      );

    const records = this.dailyStatsStore.listByGamingDate(gamingDate);
    if (records.length === 0) {
      return {
        sent: false,
        status: 'no_matches',
        gamingDate,
        matchCount: 0,
        playerCount: 0,
        skippedReason: 'no_matches',
      };
    }

    const requestedScope: DailySummaryRequestedScope =
      options?.scope ??
      (this.dailySummaryPushStore && options?.targetAccountId ? 'auto' : 'all');

    let resolved: ResolvedPushTarget;
    if (requestedScope === 'all') {
      resolved = {
        scope: 'all',
        groupKey: 'all',
        ...(options?.scope === 'all' ? { groupLabel: '全频道今日总览' } : {}),
        targetRecords: records,
        totalValidSquadGroups: 0,
        allowLegacyWatermarkWrite: true,
      };
    } else {
      const grouping = clusterDailySquadGroups(records);
      const totalValidSquadGroups = grouping.squadGroups.length;

      if (requestedScope === 'solo') {
        const targetAccountId = options?.targetAccountId;
        if (!targetAccountId) {
          return {
            sent: false,
            status: 'no_matches',
            gamingDate,
            matchCount: 0,
            playerCount: 0,
            skippedReason: 'no_matches',
          };
        }
        const playerRecords = records.filter((r) => r.accountId === targetAccountId);
        if (playerRecords.length === 0) {
          return {
            sent: false,
            status: 'no_matches',
            gamingDate,
            matchCount: 0,
            playerCount: 0,
            skippedReason: 'no_matches',
          };
        }
        const latestRec = playerRecords[playerRecords.length - 1]!;
        resolved = {
          scope: 'solo',
          groupKey: `solo:${targetAccountId}`,
          groupLabel: `个人今日战况 · ${formatPlayerShortName(latestRec)}`,
          targetRecords: playerRecords,
          totalValidSquadGroups,
          allowLegacyWatermarkWrite: false,
        };
      } else if (requestedScope === 'group') {
        let group: DailySquadGroup | null = null;
        if (options?.groupKey) {
          group = pickLatestGroup(
            grouping.squadGroups.filter((g) => g.groupKey === options.groupKey),
          );
        } else if (options?.targetAccountId) {
          group = pickLatestGroup(
            grouping.squadGroups.filter((g) => g.allAccountIds.includes(options.targetAccountId!)),
          );
        } else if (grouping.squadGroups.length === 1) {
          group = grouping.squadGroups[0]!;
        } else if (grouping.squadGroups.length >= 2) {
          return {
            sent: false,
            status: 'ambiguous_groups',
            gamingDate,
            matchCount: 0,
            playerCount: 0,
            groups: toGroupOptions(grouping.squadGroups),
            skippedReason: 'ambiguous_groups',
          };
        }

        if (!group) {
          return {
            sent: false,
            status: 'no_matches',
            gamingDate,
            matchCount: 0,
            playerCount: 0,
            skippedReason: 'no_matches',
          };
        }

        resolved = {
          scope: 'group',
          groupKey: group.groupKey,
          groupLabel: group.label,
          targetRecords: group.records,
          totalValidSquadGroups,
          allowLegacyWatermarkWrite: false,
        };
      } else {
        // requestedScope === 'auto'
        const targetAccountId = options?.targetAccountId;
        if (targetAccountId) {
          const matchedGroup = pickLatestGroup(
            grouping.squadGroups.filter((g) => g.allAccountIds.includes(targetAccountId)),
          );
          if (matchedGroup) {
            resolved = {
              scope: 'group',
              groupKey: matchedGroup.groupKey,
              groupLabel: matchedGroup.label,
              targetRecords: matchedGroup.records,
              totalValidSquadGroups,
              allowLegacyWatermarkWrite: false,
            };
          } else {
            const matchedSolo = grouping.soloPlayers.find((s) => s.accountId === targetAccountId);
            if (matchedSolo) {
              const latestRec = matchedSolo.records[matchedSolo.records.length - 1]!;
              resolved = {
                scope: 'solo',
                groupKey: `solo:${matchedSolo.accountId}`,
                groupLabel: `个人今日战况 · ${formatPlayerShortName(latestRec)}`,
                targetRecords: matchedSolo.records,
                totalValidSquadGroups,
                allowLegacyWatermarkWrite: false,
              };
            } else {
              // Target did not play today: fall back to channel's single group or ambiguous list
              const fallback = this.resolveChannelDefaultTarget(grouping, records, gamingDate);
              if (!fallback.ok) {
                return fallback.result;
              }
              resolved = fallback.target;
            }
          }
        } else {
          const fallback = this.resolveChannelDefaultTarget(grouping, records, gamingDate);
          if (!fallback.ok) {
            return fallback.result;
          }
          resolved = fallback.target;
        }
      }
    }

    const triggerType: DailySummaryPushTriggerType =
      options?.triggerType ?? (force ? 'manual_today' : 'auto_idle');
    const priority: 'high' | 'normal' = options?.priority ?? (force ? 'high' : 'normal');

    return this.pushResolvedTarget({
      gamingDate,
      target: resolved,
      force,
      triggerType,
      priority,
      ...(options?.replyMsgId ? { replyMsgId: options.replyMsgId } : {}),
    });
  }

  private resolveChannelDefaultTarget(
    grouping: ReturnType<typeof clusterDailySquadGroups>,
    allRecords: readonly DailyMatchPlayerRecord[],
    gamingDate: string,
  ):
    | { ok: true; target: ResolvedPushTarget }
    | { ok: false; result: PushDailySummaryResult } {
    if (grouping.squadGroups.length === 1) {
      const only = grouping.squadGroups[0]!;
      return {
        ok: true,
        target: {
          scope: 'group',
          groupKey: only.groupKey,
          groupLabel: only.label,
          targetRecords: only.records,
          totalValidSquadGroups: 1,
          allowLegacyWatermarkWrite: false,
        },
      };
    }
    if (grouping.squadGroups.length >= 2) {
      return {
        ok: false,
        result: {
          sent: false,
          status: 'ambiguous_groups',
          gamingDate,
          matchCount: 0,
          playerCount: 0,
          groups: toGroupOptions(grouping.squadGroups),
          skippedReason: 'ambiguous_groups',
        },
      };
    }
    if (grouping.soloPlayers.length === 1) {
      const solo = grouping.soloPlayers[0]!;
      const latestRec = solo.records[solo.records.length - 1]!;
      return {
        ok: true,
        target: {
          scope: 'solo',
          groupKey: `solo:${solo.accountId}`,
          groupLabel: `个人今日战况 · ${formatPlayerShortName(latestRec)}`,
          targetRecords: solo.records,
          totalValidSquadGroups: 0,
          allowLegacyWatermarkWrite: false,
        },
      };
    }
    return {
      ok: true,
      target: {
        scope: 'all',
        groupKey: 'all',
        groupLabel: '全频道今日总览',
        targetRecords: [...allRecords],
        totalValidSquadGroups: 0,
        allowLegacyWatermarkWrite: true,
      },
    };
  }

  private async sendImage(assetUrl: string, replyMsgId?: string): Promise<void> {
    if (replyMsgId) {
      await this.kookClient.sendChannelImage(this.kookChannelId, assetUrl, { replyMsgId });
      return;
    }
    await this.kookClient.sendChannelImage(this.kookChannelId, assetUrl);
  }

  private async pushResolvedTarget(params: {
    gamingDate: string;
    target: ResolvedPushTarget;
    force: boolean;
    triggerType: DailySummaryPushTriggerType;
    priority: 'high' | 'normal';
    replyMsgId?: string;
    matchIdsOverride?: readonly string[];
  }): Promise<PushDailySummaryResult> {
    const { gamingDate, target, force, triggerType, priority, replyMsgId } = params;
    const coveredMatchIds = params.matchIdsOverride
      ? normalizeMatchIds(params.matchIdsOverride)
      : collectMatchIds(target.targetRecords);
    const coveredKey = coveredMatchIds.join(',');
    const lockKey = `${gamingDate}:${target.groupKey}`;

    while (true) {
      const existing = this.inFlightByGroup.get(lockKey);
      if (!existing) {
        break;
      }

      if (existing.coveredKey === coveredKey) {
        const outcome = await existing.promise.then(
          (res) => ({ ok: true as const, res }),
          (err: unknown) => ({ ok: false as const, err }),
        );
        if (!outcome.ok) {
          throw outcome.err;
        }
        if (force) {
          if (outcome.res.sent) {
            return outcome.res;
          }
          continue;
        }
        if (outcome.res.sent) {
          return {
            sent: false,
            status: 'already_summarized',
            gamingDate,
            matchCount: coveredMatchIds.length,
            playerCount: countUniquePlayers(target.targetRecords),
            scope: target.scope,
            groupKey: target.groupKey,
            ...(target.groupLabel ? { groupLabel: target.groupLabel } : {}),
            skippedReason: 'already_summarized',
          };
        }
        return outcome.res;
      }

      // Different matchIds in flight for the same groupKey: wait for it to finish, then proceed
      await existing.promise.catch(() => undefined);
    }

    const rawPromise = this.executeLockedPush({
      gamingDate,
      target,
      coveredMatchIds,
      force,
      triggerType,
      priority,
      ...(replyMsgId ? { replyMsgId } : {}),
    });
    const runPromise = rawPromise.finally(() => {
      if (this.inFlightByGroup.get(lockKey)?.promise === runPromise) {
        this.inFlightByGroup.delete(lockKey);
      }
    });

    this.inFlightByGroup.set(lockKey, { coveredKey, promise: runPromise });
    return await runPromise;
  }

  private async executeLockedPush(params: {
    gamingDate: string;
    target: ResolvedPushTarget;
    coveredMatchIds: string[];
    force: boolean;
    triggerType: DailySummaryPushTriggerType;
    priority: 'high' | 'normal';
    replyMsgId?: string;
  }): Promise<PushDailySummaryResult> {
    const { gamingDate, target, coveredMatchIds, force, triggerType, priority, replyMsgId } =
      params;

    // Watermark deduplication (for non-force auto pushes)
    if (!force) {
      if (target.scope === 'group' && this.dailySummaryPushStore) {
        const pushes = this.dailySummaryPushStore.listByGamingDate(this.kookChannelId, gamingDate);
        if (
          isSquadGroupCoveredByPushes(
            { groupKey: target.groupKey, matchIds: coveredMatchIds },
            target.totalValidSquadGroups,
            pushes,
          )
        ) {
          this.logger.debug(
            { gamingDate, groupKey: target.groupKey },
            'Squad group daily summary already covered by prior push; skipping duplicate',
          );
          return {
            sent: false,
            status: 'already_summarized',
            gamingDate,
            matchCount: 0,
            playerCount: 0,
            scope: target.scope,
            groupKey: target.groupKey,
            ...(target.groupLabel ? { groupLabel: target.groupLabel } : {}),
            skippedReason: 'already_summarized',
          };
        }
      } else if (!this.dailyStatsStore.hasUnsummarizedMatches(gamingDate)) {
        this.logger.debug(
          { gamingDate },
          'Daily battle summary already sent for latest match; skipping duplicate',
        );
        return {
          sent: false,
          status: 'already_summarized',
          gamingDate,
          matchCount: 0,
          playerCount: 0,
          skippedReason: 'already_summarized',
        };
      }
    }

    // 10-minute KOOK asset URL reuse on forced/manual requests for identical match set
    if (force && this.dailySummaryPushStore && this.recentUrlReuseMs > 0) {
      const cachedUrl = this.dailySummaryPushStore.findRecentMatchingUrl(
        this.kookChannelId,
        gamingDate,
        target.scope,
        target.groupKey,
        coveredMatchIds,
        this.recentUrlReuseMs,
        this.nowMs(),
      );
      if (cachedUrl) {
        await this.sendImage(cachedUrl, replyMsgId);
        this.logger.info(
          {
            gamingDate,
            scope: target.scope,
            groupKey: target.groupKey,
            matchCount: coveredMatchIds.length,
            reusedAssetUrl: true,
          },
          'Reused recent KOOK asset URL for daily summary',
        );
        return {
          sent: true,
          status: 'sent',
          gamingDate,
          matchCount: coveredMatchIds.length,
          playerCount: countUniquePlayers(target.targetRecords),
          scope: target.scope,
          groupKey: target.groupKey,
          ...(target.groupLabel ? { groupLabel: target.groupLabel } : {}),
          reusedAssetUrl: true,
        };
      }
    }

    const aggregated = aggregateDailyRecords(target.targetRecords, gamingDate, this.timezone);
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
      ...(target.groupLabel ? { groupLabel: target.groupLabel } : {}),
    };

    const png = await this.cardRenderer.renderDailySummary(viewModel, {
      priority,
      channelId: this.kookChannelId,
    });
    const safeDate = gamingDate.replace(/[^0-9-]/g, '');
    const filename = `pubg-daily-summary-${safeDate || 'today'}.png`;
    const assetUrl = await this.kookClient.uploadAsset(png, filename);
    await this.sendImage(assetUrl, replyMsgId);

    // Record group-level push watermark for both auto and manual triggers so 26m idle never double-pushes
    if (this.dailySummaryPushStore) {
      this.dailySummaryPushStore.recordPush({
        channelId: this.kookChannelId,
        gamingDate,
        scope: target.scope,
        groupKey: target.groupKey,
        coveredMatchIds,
        latestFinishedAtMs,
        uploadedAssetUrl: assetUrl,
        triggerType,
      });
    }

    // Preserve legacy whole-channel watermark for callers without DailySummaryPushStore or `scope === 'all'`
    if (target.allowLegacyWatermarkWrite && latestFinishedAtMs > 0) {
      this.dailyStatsStore.markDailySummarySent(gamingDate, latestFinishedAtMs);
    }

    this.logger.info(
      {
        gamingDate,
        scope: target.scope,
        groupKey: target.groupKey,
        matchCount: context.totalMatches,
        playerCount: context.players.length,
        totalWins: context.totalWins,
        reviewProvider: reviewResult.provider,
        triggerType,
        force,
      },
      'Pushed daily battle summary image to KOOK channel',
    );

    if (this.dailySummaryPushStore || target.groupLabel) {
      return {
        sent: true,
        status: 'sent',
        gamingDate,
        matchCount: context.totalMatches,
        playerCount: context.players.length,
        scope: target.scope,
        groupKey: target.groupKey,
        ...(target.groupLabel ? { groupLabel: target.groupLabel } : {}),
      };
    }

    return {
      sent: true,
      status: 'sent',
      gamingDate,
      matchCount: context.totalMatches,
      playerCount: context.players.length,
    };
  }
}
