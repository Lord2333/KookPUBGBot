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
import {
  extractSquadTelemetry,
  serializeNonGunBreakdown,
} from '../pubg/telemetry-extractor.js';
import type {
  NonGunMatchBreakdown,
  PubgMatchDetail,
  PubgPlatform,
  PubgRoster,
} from '../pubg/types.js';
import type { AssetUrlCache } from '../render/asset-url-cache.js';
import type { CardMemberRow, MatchReportViewModel } from '../render/card-html.js';
import type { PlaywrightCardRenderer } from '../render/card-renderer.js';
import { redactSecretTokens } from '../security/secret-box.js';
import {
  getGamingDateKey,
  type DailyMatchPlayerRecord,
  type DailyStatsStore,
} from '../storage/daily-stats-store.js';
import type { MatchReportCacheStore } from '../storage/match-report-cache-store.js';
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
  matchReportCacheStore?: Pick<MatchReportCacheStore, 'findValidByMatchAndAccount' | 'put'>;
  matchCacheRetentionDays?: number;
  pubgClient: Pick<PubgClient, 'fetchMatch' | 'openTelemetryStream'>;
  matchCache?: Pick<PubgReadCache, 'getOrFetchMatch' | 'getOrExtractTelemetry'>;
  telemetrySemaphore?: Pick<TelemetrySemaphore, 'run'>;
  adviceProvider: AdviceProvider;
  cardRenderer: Pick<PlaywrightCardRenderer, 'render'>;
  kookClient: Pick<KookRestClient, 'uploadAsset' | 'sendChannelImage'>;
  assetUrlCache?: Pick<AssetUrlCache, 'get' | 'set' | 'getOrUpload'>;
  canAutoPush?: () => boolean;
  onMatchRecorded?: (finishedAtIso: string) => void;
  onKookPushSuccess?: () => void;
  onKookPushError?: (err: unknown) => void;
  config: MatchProcessorConfig;
  logger?: PipelineLogger;
  nowMs?: () => number;
}

export interface ProcessMatchOptions {
  force?: boolean;
  focusAccountId?: string;
  replyMsgId?: string;
}

export interface ProcessMatchResult {
  matchId: string;
  pushedRosters: number;
  skippedReason?:
    | 'skipped_old'
    | 'skipped_mode'
    | 'no_matching_roster'
    | 'already_processed'
    | 'skipped_quota';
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

function buildNonGunBreakdownJson(
  breakdown: NonGunMatchBreakdown | undefined,
  isWinMatch: boolean,
): string | null {
  if (!breakdown) {
    return null;
  }
  const cloned: NonGunMatchBreakdown = {
    ...breakdown,
    ...(breakdown.moments
      ? {
          moments: breakdown.moments.map((moment) => ({
            ...moment,
            isWinMatch,
          })),
        }
      : {}),
  };
  return serializeNonGunBreakdown(cloned);
}

const DEFAULT_MATCH_CACHE_RETENTION_DAYS = 1;
const MAX_MATCH_ACCOUNT_ROSTER_MAP_ENTRIES = 1_000;

export class MatchProcessor {
  private readonly rosterStore: MatchProcessorOptions['rosterStore'];
  private readonly matchStore: MatchProcessorOptions['matchStore'];
  private readonly dailyStatsStore?: MatchProcessorOptions['dailyStatsStore'];
  private readonly matchReportCacheStore?: MatchProcessorOptions['matchReportCacheStore'];
  private readonly matchCacheRetentionDays: number;
  private readonly pubgClient: MatchProcessorOptions['pubgClient'];
  private readonly matchCache?: MatchProcessorOptions['matchCache'];
  private readonly telemetrySemaphore?: MatchProcessorOptions['telemetrySemaphore'];
  private readonly adviceProvider: AdviceProvider;
  private readonly cardRenderer: MatchProcessorOptions['cardRenderer'];
  private readonly kookClient: MatchProcessorOptions['kookClient'];
  private readonly assetUrlCache?: MatchProcessorOptions['assetUrlCache'];
  private readonly canAutoPush?: () => boolean;
  private readonly onMatchRecorded?: (finishedAtIso: string) => void;
  private readonly onKookPushSuccess?: () => void;
  private readonly onKookPushError?: (err: unknown) => void;
  private readonly config: MatchProcessorConfig;
  private readonly logger: PipelineLogger;
  private readonly nowMs: () => number;
  private readonly matchAccountToRosterId = new Map<string, string>();

  constructor(options: MatchProcessorOptions) {
    this.rosterStore = options.rosterStore;
    this.matchStore = options.matchStore;
    this.dailyStatsStore = options.dailyStatsStore;
    this.matchReportCacheStore = options.matchReportCacheStore;
    this.matchCacheRetentionDays = options.matchCacheRetentionDays ?? DEFAULT_MATCH_CACHE_RETENTION_DAYS;
    this.pubgClient = options.pubgClient;
    this.matchCache = options.matchCache;
    this.telemetrySemaphore = options.telemetrySemaphore;
    this.adviceProvider = options.adviceProvider;
    this.cardRenderer = options.cardRenderer;
    this.kookClient = options.kookClient;
    this.assetUrlCache = options.assetUrlCache;
    this.canAutoPush = options.canAutoPush;
    this.onMatchRecorded = options.onMatchRecorded;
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
    const replyMsgId = options?.replyMsgId?.trim() || undefined;
    const maxRetries = this.config.maxRetries ?? DEFAULT_MAX_RETRIES;

    if (!force && this.canAutoPush && !this.canAutoPush()) {
      this.logger.debug(
        { matchId, channelId: this.config.kookChannelId },
        'Skipped automatic match processing because quota guard disallowed auto-push',
      );
      return {
        matchId,
        pushedRosters: 0,
        skippedReason: 'skipped_quota',
        failedRosters: 0,
      };
    }

    if (force && focusAccountId && this.matchReportCacheStore) {
      const cachedRosterId = this.getCachedRosterId(matchId, focusAccountId);
      const rosterAssetKey = cachedRosterId
        ? this.buildMatchAssetKey(matchId, cachedRosterId)
        : null;
      const accountAssetKey = this.buildMatchAccountAssetKey(matchId, focusAccountId);

      if (this.assetUrlCache) {
        const hitUrl =
          (rosterAssetKey ? this.assetUrlCache.get(rosterAssetKey) : null) ??
          this.assetUrlCache.get(accountAssetKey);
        if (hitUrl) {
          try {
            await this.sendCardImageAndNotify(hitUrl, replyMsgId);
            this.logger.info(
              { matchId, focusAccountId, cached: true, assetUrlCached: true, force: true },
              'Pushed PUBG match report from asset URL cache',
            );
            return {
              matchId,
              pushedRosters: 1,
              failedRosters: 0,
            };
          } catch (err) {
            const message = redactSecretTokens(formatError(err));
            this.logger.error(
              {
                matchId,
                focusAccountId,
                cached: true,
                assetUrlCached: true,
                force: true,
                err: message,
              },
              'Failed to push cached PUBG match report URL',
            );
            return {
              matchId,
              pushedRosters: 0,
              failedRosters: 1,
            };
          }
        }
      }

      let cachedViewModel: MatchReportViewModel | null = null;
      try {
        cachedViewModel = this.matchReportCacheStore.findValidByMatchAndAccount(
          matchId,
          focusAccountId,
        );
      } catch (cacheErr) {
        this.logger.warn(
          { matchId, focusAccountId, err: redactSecretTokens(formatError(cacheErr)) },
          'Failed to read match report cache; falling back to live fetch',
        );
      }
      if (cachedViewModel) {
        try {
          const filename = `pubg-match-${sanitizeFilenamePart(matchId)}-cached.png`;
          const renderAndUpload = async (): Promise<string> => {
            const png = await this.cardRenderer.render(cachedViewModel, {
              priority: 'high',
              channelId: this.config.kookChannelId,
            });
            return this.uploadAssetAndNotify(png, filename);
          };
          const cacheKey = rosterAssetKey ?? accountAssetKey;
          const assetUrl = this.assetUrlCache
            ? await this.assetUrlCache.getOrUpload(cacheKey, renderAndUpload)
            : await renderAndUpload();
          await this.sendCardImageAndNotify(assetUrl, replyMsgId);
          this.logger.info(
            { matchId, focusAccountId, cached: true, force: true },
            'Pushed PUBG match report from 1-day cache',
          );
          return {
            matchId,
            pushedRosters: 1,
            failedRosters: 0,
          };
        } catch (err) {
          const message = redactSecretTokens(formatError(err));
          this.logger.error(
            { matchId, focusAccountId, cached: true, force: true, err: message },
            'Failed to render or push cached PUBG match report',
          );
          return {
            matchId,
            pushedRosters: 0,
            failedRosters: 1,
          };
        }
      }
    }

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
        const rosterAssetKey = this.buildMatchAssetKey(matchId, roster.rosterId);
        const participantAccountIds = roster.participants.map((participant) => participant.accountId);
        const rank = roster.rank > 0 ? roster.rank : (roster.participants[0]?.winPlace ?? 0);

        if (force && this.assetUrlCache) {
          const cachedUrl = this.assetUrlCache.get(rosterAssetKey);
          if (cachedUrl) {
            await this.sendCardImageAndNotify(cachedUrl, replyMsgId);
            this.rememberRosterForMatch(matchId, roster.rosterId, participantAccountIds);
            this.notifyMatchRecorded(finishedAtMs);
            pushedRosters += 1;
            this.logger.info(
              {
                matchId,
                rosterId: roster.rosterId,
                rank,
                assetUrlCached: true,
                force: true,
              },
              'Pushed PUBG match report to KOOK channel from asset URL cache',
            );
            continue;
          }
        }

        let telemetryDegraded = false;
        let usedAssetUrl = '';

        const renderAndUploadRoster = async (): Promise<string> => {
          const telemetry = await this.extractTelemetryForRoster(match, roster);
          telemetryDegraded = telemetry.telemetryDegraded;
          const members = buildSortedMembers(roster, trackedByAccountId);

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
          const assetUrl = await this.uploadAssetAndNotify(png, filename);
          usedAssetUrl = assetUrl;

          if (!telemetry.telemetryDegraded && this.matchReportCacheStore) {
            try {
              this.matchReportCacheStore.put({
                matchId,
                rosterId: roster.rosterId,
                viewModel,
                finishedAtMs,
                ttlDays: this.matchCacheRetentionDays,
              });
            } catch (cacheErr) {
              this.logger.warn(
                {
                  matchId,
                  rosterId: roster.rosterId,
                  err: redactSecretTokens(formatError(cacheErr)),
                },
                'Failed to persist match report cache; continuing',
              );
            }
          }

          if (!force) {
            this.assetUrlCache?.set(rosterAssetKey, assetUrl);
            this.rememberRosterForMatch(matchId, roster.rosterId, participantAccountIds);
            await this.sendCardImageAndNotify(assetUrl, replyMsgId);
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

          return assetUrl;
        };

        if (force) {
          usedAssetUrl = this.assetUrlCache
            ? await this.assetUrlCache.getOrUpload(rosterAssetKey, renderAndUploadRoster)
            : await renderAndUploadRoster();
          this.rememberRosterForMatch(matchId, roster.rosterId, participantAccountIds);
          await this.sendCardImageAndNotify(usedAssetUrl, replyMsgId);
        } else {
          await renderAndUploadRoster();
        }

        this.notifyMatchRecorded(finishedAtMs);
        pushedRosters += 1;
        this.logger.info(
          {
            matchId,
            rosterId: roster.rosterId,
            rank,
            telemetryDegraded,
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
        weaponsAcquired: participant.weaponsAcquired ?? 0,
        walkDistance: participant.walkDistance ?? 0,
        rideDistance: participant.rideDistance ?? 0,
        swimDistance: participant.swimDistance ?? 0,
        roadKills: participant.roadKills ?? 0,
        vehicleDestroys: participant.vehicleDestroys ?? 0,
        meleeKills: signals?.meleeKills ?? 0,
        meleeDamage: signals?.meleeDamage ?? 0,
        crossbowKills: signals?.crossbowKills ?? 0,
        crossbowDamage: signals?.crossbowDamage ?? 0,
        vehicleImpactKills: signals?.vehicleImpactKills ?? 0,
        vehicleImpactDamage: signals?.vehicleImpactDamage ?? 0,
        vehicleExplosionKills: signals?.vehicleExplosionKills ?? 0,
        vehicleExplosionDamage: signals?.vehicleExplosionDamage ?? 0,
        medPickups: signals?.medPickups ?? 0,
        boostPickups: signals?.boostPickups ?? 0,
        smokePickups: signals?.smokePickups ?? 0,
        lv3GearPickups: signals?.lv3GearPickups ?? 0,
        endgameThrowablesUsed: signals?.endgameThrowablesUsed ?? 0,
        nearestTeammateAtDeathM: signals?.nearestAliveTeammateAtDeathM ?? null,
        nonGunBreakdownJson: buildNonGunBreakdownJson(signals?.nonGunBreakdown, params.rank === 1),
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

  private buildMatchAssetKey(matchId: string, rosterId: string): string {
    return `${this.config.kookChannelId}:match:${matchId}:${rosterId}`;
  }

  private buildMatchAccountAssetKey(matchId: string, accountId: string): string {
    return `${this.config.kookChannelId}:match:${matchId}:account:${accountId}`;
  }

  private rememberRosterForMatch(
    matchId: string,
    rosterId: string,
    accountIds: readonly string[],
  ): void {
    if (!rosterId) {
      return;
    }
    for (const accountId of accountIds) {
      if (!accountId) {
        continue;
      }
      const key = `${matchId}:${accountId}`;
      if (this.matchAccountToRosterId.has(key)) {
        this.matchAccountToRosterId.delete(key);
      } else {
        while (this.matchAccountToRosterId.size >= MAX_MATCH_ACCOUNT_ROSTER_MAP_ENTRIES) {
          const oldest = this.matchAccountToRosterId.keys().next().value;
          if (oldest === undefined) {
            break;
          }
          this.matchAccountToRosterId.delete(oldest);
        }
      }
      this.matchAccountToRosterId.set(key, rosterId);
    }
  }

  private getCachedRosterId(matchId: string, accountId: string): string | undefined {
    return this.matchAccountToRosterId.get(`${matchId}:${accountId}`);
  }

  private notifyMatchRecorded(finishedAtMs: number): void {
    if (!this.onMatchRecorded || !Number.isFinite(finishedAtMs) || finishedAtMs <= 0) {
      return;
    }
    try {
      this.onMatchRecorded(new Date(finishedAtMs).toISOString());
    } catch {
      // Never let activity tracking errors fail a completed match push
    }
  }

  private async uploadAssetAndNotify(png: Buffer, filename: string): Promise<string> {
    try {
      return await this.kookClient.uploadAsset(png, filename);
    } catch (kookErr) {
      try {
        this.onKookPushError?.(kookErr);
      } catch {
        // Never let callback errors mask the original KOOK failure
      }
      throw kookErr;
    }
  }

  private async sendCardImageAndNotify(assetUrl: string, replyMsgId?: string): Promise<void> {
    try {
      if (replyMsgId) {
        await this.kookClient.sendChannelImage(this.config.kookChannelId, assetUrl, {
          replyMsgId,
        });
      } else {
        await this.kookClient.sendChannelImage(this.config.kookChannelId, assetUrl);
      }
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
  }
}
