import type {
  AdviceProvider,
  MatchAdviceContext,
  PlayerAdvice,
  PlayerRuleFinding,
  SquadMemberMetrics,
} from '../advice/types.js';
import type { KookRestClient } from '../kook/rest-client.js';
import type { PubgClient } from '../pubg/client.js';
import { getGameModeLabel, getMapLabel } from '../pubg/dictionaries.js';
import { readTelemetryArrayFromStream } from '../pubg/json-stream.js';
import type { PubgReadCache, TelemetryCacheEntry } from '../pubg/match-cache.js';
import { extractSquadTelemetry } from '../pubg/telemetry-extractor.js';
import type {
  PubgMatchDetail,
  PubgPlatform,
  PubgRoster,
} from '../pubg/types.js';
import type { CardMemberRow, MatchReportViewModel } from '../render/card-html.js';
import type { PlaywrightCardRenderer } from '../render/card-renderer.js';
import { redactSecretTokens } from '../security/secret-box.js';
import {
  getGamingDateKey,
  type DailyMatchPlayerRecord,
  type DailyStatsStore,
} from '../storage/daily-stats-store.js';
import {
  DEFAULT_MAX_RETRIES,
  SENTINEL_ROSTER_ID,
  type MatchStore,
} from '../storage/match-store.js';
import type { RosterStore, TrackedPlayer } from '../storage/roster-store.js';
import { getMatchFinishedAtMs, shouldProcessMatch } from './match-filter.js';
import type { TelemetrySemaphore } from './telemetry-semaphore.js';

export interface LogMethod {
  (obj: Record<string, unknown>, msg?: string): void;
  (msg: string): void;
}

export interface PipelineLogger {
  info: LogMethod;
  warn: LogMethod;
  error: LogMethod;
  debug: LogMethod;
}

export interface MatchProcessorConfig {
  kookChannelId: string;
  includeIbr?: boolean;
  includeArcade: boolean;
  includeCustom: boolean;
  maxMatchAgeMinutes: number;
  timezone: string;
  maxRetries?: number;
}

export interface MatchProcessorOptions {
  rosterStore: Pick<RosterStore, 'listActive'>;
  matchStore: Pick<
    MatchStore,
    'markMatchSkipped' | 'claimRosterMatch' | 'markPushed' | 'markFailedAttempt'
  >;
  dailyStatsStore?: Pick<DailyStatsStore, 'recordMatchPlayerStats'>;
  pubgClient: Pick<PubgClient, 'fetchMatch' | 'openTelemetryStream'>;
  matchCache?: Pick<PubgReadCache, 'getOrFetchMatch' | 'getOrExtractTelemetry'>;
  telemetrySemaphore?: Pick<TelemetrySemaphore, 'run'>;
  adviceProvider: AdviceProvider;
  cardRenderer: Pick<PlaywrightCardRenderer, 'render'>;
  kookClient: Pick<KookRestClient, 'uploadAsset' | 'sendChannelImage'>;
  onKookPushSuccess?: () => void;
  onKookPushError?: (err: unknown) => void;
  config: MatchProcessorConfig;
  logger?: PipelineLogger;
  nowMs?: () => number;
}

export interface ProcessMatchOptions {
  force?: boolean;
  focusAccountId?: string;
}

export interface ProcessMatchResult {
  matchId: string;
  pushedRosters: number;
  skippedReason?: 'skipped_old' | 'skipped_mode' | 'no_matching_roster' | 'already_processed';
  failedRosters: number;
}

const NOOP_LOGGER: PipelineLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function formatFinishedAt(finishedAtMs: number, timezone: string): string {
  if (!Number.isFinite(finishedAtMs)) {
    return '--';
  }
  const date = new Date(finishedAtMs);
  const formatter = new Intl.DateTimeFormat('zh-CN', {
    timeZone: timezone,
    hour12: false,
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });

  const parts = formatter.formatToParts(date);
  const month = parts.find((p) => p.type === 'month')?.value;
  const day = parts.find((p) => p.type === 'day')?.value;
  const rawHour = parts.find((p) => p.type === 'hour')?.value;
  const minute = parts.find((p) => p.type === 'minute')?.value;

  if (month && day && rawHour && minute) {
    const hour = rawHour === '24' ? '00' : rawHour;
    return `${month}-${day} ${hour}:${minute}`;
  }
  return formatter.format(date);
}

function buildSortedMembers(
  roster: PubgRoster,
  trackedByAccountId: ReadonlyMap<string, TrackedPlayer>,
): CardMemberRow[] {
  const members: CardMemberRow[] = roster.participants.map((participant) => {
    const tracked = trackedByAccountId.get(participant.accountId);
    const trimmedDisplayName = tracked?.displayName?.trim();
    const row: CardMemberRow = {
      accountId: participant.accountId,
      pubgName: participant.name || tracked?.pubgName || participant.accountId,
      isTracked: tracked !== undefined,
      isMvp: false,
      kills: participant.kills,
      assists: participant.assists,
      dbnos: participant.dbnos,
      damageDealt: participant.damageDealt,
      revives: participant.revives,
      survivalTimeSec: participant.survivalTimeSec,
      headshotKills: participant.headshotKills,
      longestKill: participant.longestKill,
    };
    if (trimmedDisplayName) {
      row.displayName = trimmedDisplayName;
    }
    return row;
  });

  members.sort((a, b) => {
    if (a.isTracked !== b.isTracked) {
      return a.isTracked ? -1 : 1;
    }
    if (b.damageDealt !== a.damageDealt) {
      return b.damageDealt - a.damageDealt;
    }
    if (b.kills !== a.kills) {
      return b.kills - a.kills;
    }
    if (b.survivalTimeSec !== a.survivalTimeSec) {
      return b.survivalTimeSec - a.survivalTimeSec;
    }
    return a.pubgName.localeCompare(b.pubgName);
  });

  let mvpIndex = -1;
  let bestDamage = 0;
  for (let i = 0; i < members.length; i += 1) {
    const damage = members[i]!.damageDealt;
    if (Number.isFinite(damage) && damage > bestDamage) {
      bestDamage = damage;
      mvpIndex = i;
    }
  }
  if (mvpIndex >= 0) {
    members[mvpIndex]!.isMvp = true;
  }

  return members;
}

function sanitizeFilenamePart(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '_');
}

export class MatchProcessor {
  private readonly rosterStore: MatchProcessorOptions['rosterStore'];
  private readonly matchStore: MatchProcessorOptions['matchStore'];
  private readonly dailyStatsStore?: MatchProcessorOptions['dailyStatsStore'];
  private readonly pubgClient: MatchProcessorOptions['pubgClient'];
  private readonly matchCache?: MatchProcessorOptions['matchCache'];
  private readonly telemetrySemaphore?: MatchProcessorOptions['telemetrySemaphore'];
  private readonly adviceProvider: AdviceProvider;
  private readonly cardRenderer: MatchProcessorOptions['cardRenderer'];
  private readonly kookClient: MatchProcessorOptions['kookClient'];
  private readonly onKookPushSuccess?: () => void;
  private readonly onKookPushError?: (err: unknown) => void;
  private readonly config: MatchProcessorConfig;
  private readonly logger: PipelineLogger;
  private readonly nowMs: () => number;

  constructor(options: MatchProcessorOptions) {
    this.rosterStore = options.rosterStore;
    this.matchStore = options.matchStore;
    this.dailyStatsStore = options.dailyStatsStore;
    this.pubgClient = options.pubgClient;
    this.matchCache = options.matchCache;
    this.telemetrySemaphore = options.telemetrySemaphore;
    this.adviceProvider = options.adviceProvider;
    this.cardRenderer = options.cardRenderer;
    this.kookClient = options.kookClient;
    this.onKookPushSuccess = options.onKookPushSuccess;
    this.onKookPushError = options.onKookPushError;
    this.config = options.config;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  async processMatch(
    matchId: string,
    platform: PubgPlatform,
    options?: ProcessMatchOptions,
  ): Promise<ProcessMatchResult> {
    const force = options?.force === true;
    const focusAccountId = options?.focusAccountId;
    const maxRetries = this.config.maxRetries ?? DEFAULT_MAX_RETRIES;

    const match = this.matchCache
      ? await this.matchCache.getOrFetchMatch(platform, matchId, () =>
          this.pubgClient.fetchMatch(platform, matchId),
        )
      : await this.pubgClient.fetchMatch(platform, matchId);

    if (!force) {
      const filterResult = shouldProcessMatch(match, {
        ...(this.config.includeIbr !== undefined ? { includeIbr: this.config.includeIbr } : {}),
        includeArcade: this.config.includeArcade,
        includeCustom: this.config.includeCustom,
        maxMatchAgeMinutes: this.config.maxMatchAgeMinutes,
        nowMs: this.nowMs(),
      });
      if (!filterResult.ok) {
        this.matchStore.markMatchSkipped(matchId, filterResult.reason);
        this.logger.debug(
          { matchId, reason: filterResult.reason, gameMode: match.gameMode, matchType: match.matchType },
          'Skipped PUBG match by filter',
        );
        return {
          matchId,
          pushedRosters: 0,
          skippedReason: filterResult.reason,
          failedRosters: 0,
        };
      }
    }

    const activePlayers = this.rosterStore.listActive();
    const trackedByAccountId = new Map<string, TrackedPlayer>(
      activePlayers.map((player) => [player.accountId, player]),
    );

    const matchingRosters = this.selectTargetRosters(match, trackedByAccountId, focusAccountId);
    if (matchingRosters.length === 0) {
      return {
        matchId,
        pushedRosters: 0,
        skippedReason: 'no_matching_roster',
        failedRosters: 0,
      };
    }

    let rostersToProcess: PubgRoster[];
    if (force) {
      rostersToProcess = matchingRosters;
    } else {
      rostersToProcess = matchingRosters.filter(
        (roster) =>
          roster.rosterId.length > 0 &&
          roster.rosterId !== SENTINEL_ROSTER_ID &&
          this.matchStore.claimRosterMatch(matchId, roster.rosterId, maxRetries),
      );
      if (rostersToProcess.length === 0) {
        return {
          matchId,
          pushedRosters: 0,
          skippedReason: 'already_processed',
          failedRosters: 0,
        };
      }
    }

    const mapLabel = getMapLabel(match.mapName);
    const modeLabel = getGameModeLabel(match.gameMode, match.matchType);
    const totalTeams = match.rosters.length;
    const rawFinishedAtMs = getMatchFinishedAtMs(match);
    const finishedAtMs = Number.isFinite(rawFinishedAtMs) ? rawFinishedAtMs : this.nowMs();
    const rawStartedAtMs = Date.parse(match.createdAt);
    const startedAtMs = Number.isFinite(rawStartedAtMs)
      ? rawStartedAtMs
      : Math.max(0, finishedAtMs - Math.max(0, match.durationSec) * 1000);
    const finishedAtText = formatFinishedAt(rawFinishedAtMs, this.config.timezone);

    let pushedRosters = 0;
    let failedRosters = 0;

    for (const roster of rostersToProcess) {
      try {
        const telemetry = await this.extractTelemetryForRoster(match, roster);
        const members = buildSortedMembers(roster, trackedByAccountId);
        const rank = roster.rank > 0 ? roster.rank : (roster.participants[0]?.winPlace ?? 0);

        const squadMetrics: SquadMemberMetrics[] = members.map((member) => ({
          accountId: member.accountId,
          playerName: member.pubgName,
          ...(member.displayName ? { displayName: member.displayName } : {}),
          isTracked: member.isTracked,
          kills: member.kills,
          assists: member.assists,
          dbnos: member.dbnos,
          damageDealt: member.damageDealt,
          revives: member.revives,
          survivalTimeSec: member.survivalTimeSec,
          headshotKills: member.headshotKills,
          longestKill: member.longestKill,
        }));

        const ruleFindings: PlayerRuleFinding[] = members.map((member) => ({
          accountId: member.accountId,
          signals: telemetry.telemetryDegraded ? undefined : telemetry.playerSignals[member.accountId],
        }));

        const adviceContext: MatchAdviceContext = {
          match: {
            matchId,
            mapZh: mapLabel.zh,
            mapEn: mapLabel.en,
            modeLabel,
            rank,
            totalTeams,
            durationSec: match.durationSec,
          },
          squad: squadMetrics,
          highlights: telemetry.highlights,
          ruleFindings,
          telemetryDegraded: telemetry.telemetryDegraded,
        };

        let advices: PlayerAdvice[] = [];
        try {
          advices = await this.adviceProvider.generate(adviceContext);
        } catch (adviceErr) {
          this.logger.warn(
            {
              matchId,
              rosterId: roster.rosterId,
              provider: this.adviceProvider.name,
              err: redactSecretTokens(formatError(adviceErr)),
            },
            'Advice provider failed unexpectedly; continuing with empty advices',
          );
        }

        const viewModel: MatchReportViewModel = {
          matchId,
          rank,
          totalTeams,
          mapZh: mapLabel.zh,
          mapEn: mapLabel.en,
          modeLabel,
          durationSec: match.durationSec,
          finishedAtText,
          members,
          highlights: telemetry.highlights,
          advices,
          telemetryDegraded: telemetry.telemetryDegraded,
        };

        const png = await this.cardRenderer.render(viewModel, {
          priority: force ? 'high' : 'normal',
          channelId: this.config.kookChannelId,
        });
        const filename = `pubg-match-${sanitizeFilenamePart(matchId)}-${sanitizeFilenamePart(roster.rosterId)}.png`;
        try {
          const assetUrl = await this.kookClient.uploadAsset(png, filename);
          await this.kookClient.sendChannelImage(this.config.kookChannelId, assetUrl);
        } catch (kookErr) {
          try {
            this.onKookPushError?.(kookErr);
          } catch {
            // Never let callback errors mask the original KOOK failure
          }
          throw kookErr;
        }
        try {
          this.onKookPushSuccess?.();
        } catch {
          // Ignore callback errors after successful KOOK delivery
        }

        if (!force) {
          this.matchStore.markPushed(matchId, roster.rosterId);
          this.recordDailyStatsSafely({
            matchId,
            roster,
            rank,
            totalTeams,
            mapZh: mapLabel.zh,
            modeLabel,
            startedAtMs,
            finishedAtMs,
            durationSec: match.durationSec,
            trackedByAccountId,
            telemetry,
          });
        }
        pushedRosters += 1;
        this.logger.info(
          {
            matchId,
            rosterId: roster.rosterId,
            rank,
            telemetryDegraded: telemetry.telemetryDegraded,
            force,
          },
          'Pushed PUBG match report to KOOK channel',
        );
      } catch (err) {
        failedRosters += 1;
        const message = redactSecretTokens(formatError(err));
        if (!force) {
          const attempt = this.matchStore.markFailedAttempt(
            matchId,
            roster.rosterId,
            message,
            maxRetries,
          );
          this.logger.error(
            {
              matchId,
              rosterId: roster.rosterId,
              retryCount: attempt.retryCount,
              terminal: attempt.terminal,
              err: message,
            },
            'Failed to process and push PUBG match roster',
          );
        } else {
          this.logger.error(
            {
              matchId,
              rosterId: roster.rosterId,
              force: true,
              err: message,
            },
            'Failed to force-push PUBG match roster',
          );
        }
      }
    }

    return {
      matchId,
      pushedRosters,
      failedRosters,
    };
  }

  private selectTargetRosters(
    match: PubgMatchDetail,
    trackedByAccountId: ReadonlyMap<string, TrackedPlayer>,
    focusAccountId?: string,
  ): PubgRoster[] {
    if (focusAccountId !== undefined) {
      const focused = match.rosters.find((roster) =>
        roster.participants.some((participant) => participant.accountId === focusAccountId),
      );
      return focused ? [focused] : [];
    }

    return match.rosters.filter((roster) =>
      roster.participants.some((participant) => trackedByAccountId.has(participant.accountId)),
    );
  }

  private async extractTelemetryForRoster(
    match: PubgMatchDetail,
    roster: PubgRoster,
  ): Promise<TelemetryCacheEntry> {
    const telemetryUrl = match.telemetryUrl?.trim();
    if (!telemetryUrl) {
      this.logger.warn(
        { matchId: match.matchId, rosterId: roster.rosterId },
        'Match telemetry URL missing; degrading to basic match stats',
      );
      return {
        highlights: [],
        playerSignals: {},
        telemetryDegraded: true,
      };
    }

    const squadAccountIds = new Set(
      roster.participants
        .map((participant) => participant.accountId)
        .filter((accountId) => accountId.length > 0),
    );

    const downloadAndExtract = async (): Promise<TelemetryCacheEntry> => {
      try {
        const stream = await this.pubgClient.openTelemetryStream(telemetryUrl);
        const events = readTelemetryArrayFromStream(stream);
        const extracted = await extractSquadTelemetry(events, squadAccountIds, match.durationSec);
        return {
          highlights: extracted.highlights,
          playerSignals: extracted.playerSignals,
          telemetryDegraded: false,
        };
      } catch (err) {
        this.logger.warn(
          {
            matchId: match.matchId,
            rosterId: roster.rosterId,
            err: redactSecretTokens(formatError(err)),
          },
          'Telemetry extraction failed; degrading to basic match stats',
        );
        return {
          highlights: [],
          playerSignals: {},
          telemetryDegraded: true,
        };
      }
    };

    // Strict nesting order (RF-3 & RF-7): TelemetrySemaphore.run() MUST stay inside
    // PubgReadCache.getOrExtractTelemetry() so cache hits and Single-Flight waiters
    // consume zero semaphore slots.
    const runWithSemaphore = (): Promise<TelemetryCacheEntry> =>
      this.telemetrySemaphore
        ? this.telemetrySemaphore.run(downloadAndExtract)
        : downloadAndExtract();

    if (this.matchCache) {
      return this.matchCache.getOrExtractTelemetry(match.matchId, roster.rosterId, runWithSemaphore);
    }
    return runWithSemaphore();
  }

  private recordDailyStatsSafely(params: {
    matchId: string;
    roster: PubgRoster;
    rank: number;
    totalTeams: number;
    mapZh: string;
    modeLabel: string;
    startedAtMs: number;
    finishedAtMs: number;
    durationSec: number;
    trackedByAccountId: ReadonlyMap<string, TrackedPlayer>;
    telemetry: TelemetryCacheEntry;
  }): void {
    if (!this.dailyStatsStore) {
      return;
    }

    const gamingDate = getGamingDateKey(params.finishedAtMs, this.config.timezone);
    const records: DailyMatchPlayerRecord[] = [];

    for (const participant of params.roster.participants) {
      const tracked = params.trackedByAccountId.get(participant.accountId);
      if (!tracked) {
        continue;
      }

      const signals = params.telemetry.telemetryDegraded
        ? undefined
        : params.telemetry.playerSignals[participant.accountId];
      const deaths = participant.deathType
        ? participant.deathType.toLowerCase() === 'alive'
          ? 0
          : 1
        : params.rank === 1
          ? 0
          : 1;

      records.push({
        matchId: params.matchId,
        accountId: participant.accountId,
        gamingDate,
        pubgName: participant.name || tracked.pubgName || participant.accountId,
        displayName: tracked.displayName?.trim() || null,
        rosterId: params.roster.rosterId,
        rank: params.rank,
        totalTeams: params.totalTeams,
        won: params.rank === 1,
        mapZh: params.mapZh,
        modeLabel: params.modeLabel,
        startedAtMs: params.startedAtMs,
        finishedAtMs: params.finishedAtMs,
        durationSec: params.durationSec,
        kills: participant.kills,
        assists: participant.assists,
        deaths,
        dbnos: participant.dbnos,
        damageDealt: participant.damageDealt,
        revives: participant.revives,
        survivalTimeSec: participant.survivalTimeSec,
        headshotKills: participant.headshotKills,
        longestKill: participant.longestKill,
        heals: participant.heals ?? 0,
        boosts: participant.boosts ?? 0,
        healAmount: signals?.healAmount ?? 0,
        throwablePickups: signals?.throwablePickups ?? 0,
        throwablesUsed: signals?.throwablesUsed ?? 0,
        throwableDamage: signals?.throwableDamage ?? 0,
        throwableKills: signals?.throwableKills ?? 0,
        friendlyFireDamage: signals?.friendlyFireDamageDealt ?? 0,
        diedOutsideSafeZone: signals?.diedOutsideSafeZone ?? false,
        selfKilled: signals?.selfKilled ?? false,
        telemetryDegraded: params.telemetry.telemetryDegraded,
      });
    }

    if (records.length === 0) {
      return;
    }

    try {
      this.dailyStatsStore.recordMatchPlayerStats(records);
    } catch (err) {
      this.logger.warn(
        {
          matchId: params.matchId,
          rosterId: params.roster.rosterId,
          err: formatError(err),
        },
        'Failed to persist daily match stats; continuing',
      );
    }
  }
}
