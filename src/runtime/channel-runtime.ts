import type { DatabaseSync } from 'node:sqlite';
import { createDailySummaryReviewProvider } from '../advice/daily-summary-provider.js';
import { createAdviceProvider } from '../advice/factory.js';
import { LlmCircuitBreaker, type LlmCircuitBreakerState } from '../advice/llm-circuit-breaker.js';
import { OpenAiCompatLlmClient } from '../advice/llm-client.js';
import { createMonthlySummaryReviewProvider } from '../advice/monthly-summary-provider.js';
import type { AdviceLogger } from '../advice/types.js';
import {
  DEFAULT_CHANNEL_SIZE_TIER,
  DEFAULT_CHANNEL_TIER,
  DEFAULT_DAILY_MSG_CAP,
  defaultMaxAutoWatchForTier,
  type ChannelConfig,
  type ChannelSizeTier,
  type ChannelSource,
  type ChannelTier,
} from '../config/channels-config.js';
import {
  DEFAULT_MONTHLY_SUMMARY_ENABLED,
  DEFAULT_MONTHLY_SUMMARY_HOUR,
  DEFAULT_RETENTION_CONFIG,
  type AdviceMode,
  type InteractionMode,
  type PubgPlatform,
  type SeedPlayerInput,
} from '../config/env.js';
import type { KookQuotaGuard } from '../kook/quota-guard.js';
import type { KookRestClient } from '../kook/rest-client.js';
import type { LoggerLike } from '../kook/ws-client.js';
import { DailySummaryService } from '../pipeline/daily-summary.js';
import { MatchProcessor, type PipelineLogger } from '../pipeline/match-processor.js';
import { MonthlySummaryService } from '../pipeline/monthly-summary.js';
import { MatchPoller } from '../pipeline/poller.js';
import type { TelemetrySemaphore } from '../pipeline/telemetry-semaphore.js';
import { PubgApiError, PubgNotFoundError, type PubgClient } from '../pubg/client.js';
import type { PooledPubgClientHandle, PubgKeyPool } from '../pubg/key-pool.js';
import type { PubgReadCache } from '../pubg/match-cache.js';
import type { SharedPubgKeyManager } from '../pubg/shared-key-pool.js';
import type { PubgPlayerSummary } from '../pubg/types.js';
import type { AssetUrlCache } from '../render/asset-url-cache.js';
import type { PlaywrightCardRenderer } from '../render/card-renderer.js';
import { redactSecretTokens } from '../security/secret-box.js';
import type { SafeDnsLookupFn } from '../security/ssrf-guard.js';
import { DailyStatsStore } from '../storage/daily-stats-store.js';
import { DailySummaryPushStore } from '../storage/daily-summary-push-store.js';
import { LlmSettingsStore } from '../storage/llm-settings-store.js';
import { MatchReportCacheStore } from '../storage/match-report-cache-store.js';
import { MatchStore } from '../storage/match-store.js';
import {
  RosterStore,
  type ResolvedSeedPlayer,
  type TrackedPlayer,
} from '../storage/roster-store.js';

export type ChannelHealthStatus = 'running' | 'paused' | 'auth_error' | 'kook_error';

export type ChannelRuntimeLogger = LoggerLike & PipelineLogger & AdviceLogger;

export interface ChannelHealthSnapshot {
  channelId: string;
  guildId?: string;
  name?: string;
  source: ChannelSource;
  status: ChannelHealthStatus;
  interactionMode: InteractionMode;
  activePlayers: number;
  pushedCount: number;
  pushedMatchCount: number;
  activeGroupCount: number;
  pubgKeyFingerprint: string;
  adviceMode: AdviceMode;
  llmModel?: string;
  llmCircuitState?: LlmCircuitBreakerState;
  lastError: string | null;
  consecutiveFailures: number;
  needsDeclarativeSync: boolean;
  needsInitialSeed: boolean;
}

export interface ChannelAuthErrorAlert {
  channelId: string;
  channelName?: string;
  status: number;
  pubgKeyFingerprint: string;
  message: string;
}

export interface ChannelKookErrorAlert {
  channelId: string;
  channelName?: string;
  consecutiveFailures: number;
  message: string;
}

export interface ChannelRuntimeOptions {
  db: DatabaseSync;
  config: ChannelConfig;
  pubgKeyPool: Pick<PubgKeyPool, 'acquireClient'>;
  matchCache: Pick<PubgReadCache, 'getOrFetchMatch' | 'getOrExtractTelemetry'>;
  telemetrySemaphore: Pick<TelemetrySemaphore, 'run'>;
  cardRenderer: Pick<
    PlaywrightCardRenderer,
    'render' | 'renderDailySummary' | 'renderMonthlySummary'
  >;
  kookClient: Pick<KookRestClient, 'uploadAsset' | 'sendChannelImage' | 'sendChannelMessage'>;
  assetUrlCache?: Pick<AssetUrlCache, 'get' | 'set' | 'getOrUpload'>;
  quotaGuard?: Pick<KookQuotaGuard, 'canSendAutoPush'>;
  sharedPubgKeyManager?: Pick<
    SharedPubgKeyManager,
    'assignKeyForChannel' | 'decryptApiKey' | 'handleKeyAuthError'
  >;
  sharedPoolPaused?: boolean;
  isSharedPoolPaused?: () => boolean;
  onMatchRecorded?: (finishedAtIso: string) => void;
  onSharedKeyAuthError?: (keyId: string, errorMessage: string) => Promise<void> | void;
  matchCacheRetentionDays?: number;
  monthlySummaryHour?: number;
  monthlyInitialJitterMs?: number;
  monthlyCheckIntervalMs?: number;
  logger?: ChannelRuntimeLogger;
  nowMs?: () => number;
  runImmediatelyOnStart?: boolean;
  llmFetchImpl?: typeof fetch;
  llmLookupImpl?: SafeDnsLookupFn;
  onAuthErrorAlert?: (alert: ChannelAuthErrorAlert) => Promise<void> | void;
  onKookError?: (alert: ChannelKookErrorAlert) => Promise<void> | void;
}

const KOOK_ERROR_THRESHOLD = 3;
const MONTHLY_INITIAL_JITTER_MAX_MS = 120_000;
const MONTHLY_CHECK_INTERVAL_MS = 15 * 60_000;
const AUTH_SYNC_BACKOFF_STEPS_MS = [15 * 60_000, 30 * 60_000, 60 * 60_000] as const;
const TRANSIENT_SYNC_BACKOFF_STEPS_MS = [30_000, 60_000, 120_000, 300_000] as const;

const NOOP_LOGGER: ChannelRuntimeLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

interface NormalizedSeedPlayer {
  pubgName: string;
  platform: PubgPlatform;
  displayName: string | null;
}

interface SeedResolutionResult {
  resolved: ResolvedSeedPlayer[];
  matchIdsByAccountId: Map<string, string[]>;
  hadTransientError: boolean;
  authError: PubgApiError | null;
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isPubgAuthError(err: unknown): err is PubgApiError {
  return err instanceof PubgApiError && (err.status === 401 || err.status === 403);
}

function normalizeSeedPlayers(
  seedPlayers: readonly SeedPlayerInput[],
  defaultPlatform: PubgPlatform,
): NormalizedSeedPlayer[] {
  const deduped = new Map<string, NormalizedSeedPlayer>();
  for (const seed of seedPlayers) {
    const pubgName = seed.pubgName.trim();
    if (!pubgName) {
      continue;
    }
    const platform: PubgPlatform = seed.platform ?? defaultPlatform;
    const displayName = seed.displayName?.trim() || null;
    const key = `${platform}:${pubgName.toLowerCase()}`;
    deduped.set(key, { pubgName, platform, displayName });
  }
  return Array.from(deduped.values());
}

/**
 * Isolated runtime container for a single KOOK channel. Owns channel-scoped
 * SQLite stores, pooled PUBG client handle, optional per-channel LLM client and
 * circuit breaker, match processor, daily summary service, poller, and fault state.
 */
export class ChannelRuntime {
  readonly channelId: string;
  readonly config: ChannelConfig;
  readonly tier: ChannelTier;
  readonly sizeTier: ChannelSizeTier;
  readonly maxAutoWatch: number;
  readonly dailyMsgCap: number;
  readonly useSharedPubgPool: boolean;
  readonly sharedPubgKeyId: string | null;
  readonly pubgKeyFingerprint: string;
  readonly rosterStore: RosterStore;
  readonly matchStore: MatchStore;
  readonly dailyStatsStore: DailyStatsStore;
  readonly dailySummaryPushStore: DailySummaryPushStore;
  readonly matchReportCacheStore: MatchReportCacheStore;
  readonly llmSettingsStore: LlmSettingsStore;
  readonly pubgClient: PubgClient;
  readonly matchProcessor: MatchProcessor;
  readonly dailySummaryService: DailySummaryService;
  readonly monthlySummaryService: MonthlySummaryService;
  readonly poller: MatchPoller;
  readonly llmCircuitBreaker: LlmCircuitBreaker | null;

  private readonly _monthlySummaryEnabled: boolean;
  private readonly monthlyInitialJitterMsOverride?: number;
  private readonly monthlyCheckIntervalMs: number;
  private readonly pooledPubg: PooledPubgClientHandle;
  private readonly llmClient: OpenAiCompatLlmClient | null;
  private readonly kookClient: ChannelRuntimeOptions['kookClient'];
  private readonly quotaGuard?: ChannelRuntimeOptions['quotaGuard'];
  private readonly sharedPubgKeyManager?: ChannelRuntimeOptions['sharedPubgKeyManager'];
  private readonly onSharedKeyAuthError?: ChannelRuntimeOptions['onSharedKeyAuthError'];
  private readonly isSharedPoolPausedFn?: () => boolean;
  private sharedPoolPausedState: boolean;
  private readonly logger: ChannelRuntimeLogger;
  private readonly nowMs: () => number;
  private readonly onAuthErrorAlert?: ChannelRuntimeOptions['onAuthErrorAlert'];
  private readonly onKookError?: ChannelRuntimeOptions['onKookError'];

  private healthErrorStatus: 'auth_error' | 'kook_error' | null = null;
  private lastError: string | null = null;
  private consecutiveFailures = 0;
  private consecutiveKookFailures = 0;
  private needsDeclarativeSync = false;
  private needsInitialSeed = false;
  private syncBackoffLevel = 0;
  private nextSyncAttemptAtMs: number | null = null;
  private authAlertSent = false;
  private started = false;
  private startPromise: Promise<void> | null = null;
  private recoveryScanPromise: Promise<void> | null = null;
  private stopRequested = false;
  private stopPromise: Promise<void> | null = null;
  private monthlyJitterTimer: ReturnType<typeof setTimeout> | null = null;
  private monthlyCheckTimer: ReturnType<typeof setInterval> | null = null;

  get monthlySummaryEnabled(): boolean {
    return this._monthlySummaryEnabled;
  }

  constructor(options: ChannelRuntimeOptions) {
    this.channelId = options.config.channelId;
    this.config = options.config;
    this.tier = options.config.tier ?? DEFAULT_CHANNEL_TIER;
    this.sizeTier = options.config.sizeTier ?? DEFAULT_CHANNEL_SIZE_TIER;
    const rawMaxAutoWatch =
      options.config.maxAutoWatch ?? defaultMaxAutoWatchForTier(this.tier);
    this.maxAutoWatch =
      this.tier === 'shared_trial' ? Math.min(10, rawMaxAutoWatch) : rawMaxAutoWatch;
    this.dailyMsgCap = options.config.dailyMsgCap ?? DEFAULT_DAILY_MSG_CAP;
    this.useSharedPubgPool = options.config.useSharedPubgPool ?? false;
    this._monthlySummaryEnabled =
      options.config.monthlySummaryEnabled ?? DEFAULT_MONTHLY_SUMMARY_ENABLED;
    this.monthlyInitialJitterMsOverride = options.monthlyInitialJitterMs;
    this.monthlyCheckIntervalMs =
      options.monthlyCheckIntervalMs !== undefined &&
      Number.isFinite(options.monthlyCheckIntervalMs) &&
      options.monthlyCheckIntervalMs > 0
        ? Math.floor(options.monthlyCheckIntervalMs)
        : MONTHLY_CHECK_INTERVAL_MS;
    this.kookClient = options.kookClient;
    this.quotaGuard = options.quotaGuard;
    this.sharedPubgKeyManager = options.sharedPubgKeyManager;
    this.onSharedKeyAuthError = options.onSharedKeyAuthError;
    this.isSharedPoolPausedFn = options.isSharedPoolPaused;
    this.sharedPoolPausedState = options.sharedPoolPaused ?? false;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.onAuthErrorAlert = options.onAuthErrorAlert;
    this.onKookError = options.onKookError;

    const nowIso = (): string => new Date(this.nowMs()).toISOString();

    if (this.useSharedPubgPool && this.sharedPubgKeyManager) {
      const assigned = this.sharedPubgKeyManager.assignKeyForChannel(
        this.channelId,
        options.config.sharedPubgKeyId ?? null,
      );
      if (!assigned) {
        throw new Error(
          `No assignable shared PUBG API key available for channel ${this.channelId}`,
        );
      }
      const decryptedKey = this.sharedPubgKeyManager.decryptApiKey(assigned);
      this.sharedPubgKeyId = assigned.id;
      this.pooledPubg = options.pubgKeyPool.acquireClient({
        apiKey: decryptedKey,
        rateLimitRpm:
          assigned.observedRpmLimit ?? assigned.configuredRpm ?? options.config.pubgRateLimitRpm,
        label: assigned.label,
        isSharedPool: true,
        healthStatus: assigned.healthStatus,
        channelId: this.channelId,
        defaultPriority: 'shared_background',
        ...(options.config.pubgHttpProxy ? { proxyUrl: options.config.pubgHttpProxy } : {}),
      });
    } else {
      this.sharedPubgKeyId = this.useSharedPubgPool
        ? (options.config.sharedPubgKeyId ?? null)
        : null;
      this.pooledPubg = options.pubgKeyPool.acquireClient({
        apiKey: options.config.pubgApiKey,
        rateLimitRpm: options.config.pubgRateLimitRpm,
        isSharedPool: this.useSharedPubgPool,
        channelId: this.channelId,
        defaultPriority: this.useSharedPubgPool ? 'shared_background' : 'byok_or_boost',
        ...(options.config.pubgHttpProxy ? { proxyUrl: options.config.pubgHttpProxy } : {}),
      });
    }

    let llmClient: OpenAiCompatLlmClient | null = null;
    try {
      this.pubgClient = this.pooledPubg.client;
      this.pubgKeyFingerprint = this.pooledPubg.fingerprint;

      this.rosterStore = new RosterStore(options.db, this.channelId, nowIso);
      this.matchStore = new MatchStore(options.db, this.channelId, this.nowMs);
      this.dailyStatsStore = new DailyStatsStore(options.db, this.channelId, nowIso);
      this.dailySummaryPushStore = new DailySummaryPushStore(options.db, this.nowMs);
      this.matchReportCacheStore = new MatchReportCacheStore(options.db, this.channelId, this.nowMs);
      this.llmSettingsStore = new LlmSettingsStore(options.db, this.channelId);

      const llmRuntimeConfig =
        options.config.adviceMode === 'llm' && options.config.llm !== undefined
          ? options.config.source === 'dynamic'
            ? {
                baseUrl: options.config.llm.baseUrl,
                apiKey: options.config.llm.apiKey,
                model: options.config.llm.model,
                scope: options.config.llm.scope,
                style: options.config.llm.style,
                timeoutMs: options.config.llm.timeoutMs,
                maxRetries: options.config.llm.maxRetries,
                allowPrivateUrl: options.config.llm.allowPrivateUrl === true,
                ...(options.config.llm.extraPrompt
                  ? { extraPrompt: options.config.llm.extraPrompt }
                  : {}),
              }
            : options.config.llm
          : undefined;

      if (llmRuntimeConfig) {
        this.llmCircuitBreaker = new LlmCircuitBreaker({ nowMs: this.nowMs });
        llmClient = new OpenAiCompatLlmClient({
          baseUrl: llmRuntimeConfig.baseUrl,
          apiKey: llmRuntimeConfig.apiKey,
          model: llmRuntimeConfig.model,
          timeoutMs: llmRuntimeConfig.timeoutMs,
          maxRetries: llmRuntimeConfig.maxRetries,
          allowPrivateUrl: llmRuntimeConfig.allowPrivateUrl,
          ...(llmRuntimeConfig.httpProxy ? { httpProxy: llmRuntimeConfig.httpProxy } : {}),
          ...(options.llmFetchImpl ? { fetchImpl: options.llmFetchImpl } : {}),
          ...(options.llmLookupImpl ? { lookupImpl: options.llmLookupImpl } : {}),
          logger: this.logger,
        });
      } else {
        this.llmCircuitBreaker = null;
      }
      this.llmClient = llmClient;

      const llmProviderOptions =
        llmRuntimeConfig && this.llmClient && this.llmCircuitBreaker
          ? {
              llmClient: this.llmClient,
              circuitBreaker: this.llmCircuitBreaker,
              getRuntimeSettings: () => {
                const effective = this.llmSettingsStore.getEffectiveSettings({
                  scope: llmRuntimeConfig.scope,
                  style: llmRuntimeConfig.style,
                });
                return { scope: effective.scope, style: effective.style };
              },
            }
          : undefined;

      const adviceProvider = createAdviceProvider(
        options.config.adviceMode,
        this.logger,
        llmRuntimeConfig,
        llmProviderOptions,
      );
      const dailySummaryReviewProvider = createDailySummaryReviewProvider(
        options.config.adviceMode,
        this.logger,
        llmRuntimeConfig,
        llmProviderOptions,
      );
      const monthlySummaryReviewProvider = createMonthlySummaryReviewProvider(
        options.config.adviceMode,
        this.logger,
        llmRuntimeConfig,
        llmProviderOptions,
      );

      const canAutoPush = (): boolean => this.canAutoPush();

      this.matchProcessor = new MatchProcessor({
        rosterStore: this.rosterStore,
        matchStore: this.matchStore,
        dailyStatsStore: this.dailyStatsStore,
        matchReportCacheStore: this.matchReportCacheStore,
        matchCacheRetentionDays:
          options.matchCacheRetentionDays ?? DEFAULT_RETENTION_CONFIG.matchCacheDays,
        pubgClient: this.pubgClient,
        matchCache: options.matchCache,
        telemetrySemaphore: options.telemetrySemaphore,
        adviceProvider,
        cardRenderer: options.cardRenderer,
        kookClient: options.kookClient,
        ...(options.assetUrlCache ? { assetUrlCache: options.assetUrlCache } : {}),
        canAutoPush,
        ...(options.onMatchRecorded ? { onMatchRecorded: options.onMatchRecorded } : {}),
        onKookPushSuccess: () => this.handleKookPushSuccess(),
        onKookPushError: (err) => this.handleKookPushError(err),
        config: {
          kookChannelId: this.channelId,
          includeIbr: options.config.includeIbr,
          includeArcade: options.config.includeArcade,
          includeCustom: options.config.includeCustom,
          maxMatchAgeMinutes: options.config.maxMatchAgeMinutes,
          timezone: options.config.timezone,
        },
        logger: this.logger,
        nowMs: this.nowMs,
      });

      this.dailySummaryService = new DailySummaryService({
        dailyStatsStore: this.dailyStatsStore,
        dailySummaryPushStore: this.dailySummaryPushStore,
        reviewProvider: dailySummaryReviewProvider,
        cardRenderer: options.cardRenderer,
        kookClient: options.kookClient,
        kookChannelId: this.channelId,
        timezone: options.config.timezone,
        pollActiveIdleMinutes: options.config.pollActiveIdleMinutes,
        matchStore: this.matchStore,
        dailySummaryEnabled: options.config.dailySummaryEnabled,
        canAutoPush,
        logger: this.logger,
        nowMs: this.nowMs,
      });

      this.monthlySummaryService = new MonthlySummaryService({
        dailyStatsStore: this.dailyStatsStore,
        matchStore: this.matchStore,
        rosterStore: this.rosterStore,
        cardRenderer: options.cardRenderer,
        kookClient: options.kookClient,
        reviewProvider: monthlySummaryReviewProvider,
        ...(options.assetUrlCache ? { assetUrlCache: options.assetUrlCache } : {}),
        canAutoPush,
        channelId: this.channelId,
        channelName: options.config.name ?? this.channelId,
        timezone: options.config.timezone,
        adviceMode: options.config.adviceMode,
        monthlySummaryEnabled: this._monthlySummaryEnabled,
        monthlySummaryHour: options.monthlySummaryHour ?? DEFAULT_MONTHLY_SUMMARY_HOUR,
        onKookPushSuccess: () => this.handleKookPushSuccess(),
        onKookError: (err) => this.handleKookPushError(err),
        nowMs: this.nowMs,
        logger: this.logger,
      });

      this.poller = new MatchPoller({
        rosterStore: this.rosterStore,
        matchStore: this.matchStore,
        pubgClient: this.pubgClient,
        matchProcessor: this.matchProcessor,
        pollIntervalSec: options.config.pollIntervalSec,
        pollSchedule: options.config.pollSchedule,
        timezone: options.config.timezone,
        activeIdleMinutes: options.config.pollActiveIdleMinutes,
        channelId: this.channelId,
        tier: this.tier,
        useSharedPubgPool: this.useSharedPubgPool,
        beforePollSync: () => this.runBeforePollSync(),
        onAuthError: (err) => this.enterAuthError(err),
        onAuthRecovered: () => this.handleAuthRecovered(),
        onPollCycleComplete: async () => {
          await this.dailySummaryService.checkIdleGroupsAndPush();
        },
        logger: this.logger,
        nowMs: this.nowMs,
        runImmediatelyOnStart: options.runImmediatelyOnStart ?? true,
      });
    } catch (err) {
      if (llmClient !== null) {
        void llmClient.close().catch(() => undefined);
      }
      this.pooledPubg.release();
      throw err;
    }
  }

  /**
   * Starts this channel runtime with isolated startup roster sync (never throws)
   * and optional random startup jitter before the first immediate poll.
   */
  async start(initialJitterMs?: number): Promise<void> {
    if (this.stopRequested || this.started) {
      return;
    }
    this.started = true;

    const runStart = (async (): Promise<void> => {
      try {
        await this.syncRosterSafely();
      } catch (err) {
        // Belt-and-suspenders: startup sync failures must never crash other channels or the app.
        this.lastError = redactSecretTokens(formatError(err));
        this.consecutiveFailures += 1;
        if (this.config.interactionMode === 'push_only') {
          this.needsDeclarativeSync = true;
        } else {
          this.needsInitialSeed = true;
        }
        this.scheduleSyncRetry(false);
        this.logger.error(
          { channelId: this.channelId, err: this.lastError },
          'Unexpected error during channel startup sync; deferring retry to poller',
        );
      }

      if (this.stopRequested) {
        return;
      }

      try {
        const recovered = this.matchStore.recoverStaleProcessing(0);
        if (recovered > 0) {
          this.logger.info(
            { channelId: this.channelId, recoveredCount: recovered },
            'Recovered stale processing match rows back to retry_pending',
          );
        }
      } catch (err) {
        this.logger.warn(
          { channelId: this.channelId, err: redactSecretTokens(formatError(err)) },
          'Failed to recover stale processing match rows during channel start',
        );
      }

      if (this.stopRequested) {
        return;
      }

      if (!(this.useSharedPubgPool && this.isSharedPoolPausedEffective())) {
        this.poller.start(initialJitterMs);
      }
      this.scheduleMonthlySummaryChecks();

      if (!this.stopRequested && this.config.dailySummaryEnabled) {
        const recovery = this.dailySummaryService
          .checkIdleGroupsAndPush()
          .then(() => undefined)
          .catch((err) => {
            this.logger.warn(
              { channelId: this.channelId, err: redactSecretTokens(formatError(err)) },
              'Unexpected error during startup daily summary recovery scan',
            );
          });
        this.recoveryScanPromise = recovery;
        void recovery.finally(() => {
          if (this.recoveryScanPromise === recovery) {
            this.recoveryScanPromise = null;
          }
        });
      }
    })();

    this.startPromise = runStart;
    try {
      await runStart;
    } finally {
      if (this.startPromise === runStart) {
        this.startPromise = null;
      }
    }
  }

  async setSharedPoolPaused(paused: boolean): Promise<void> {
    if (!this.useSharedPubgPool) {
      return;
    }
    this.sharedPoolPausedState = paused;
    if (paused) {
      await this.poller.stop().catch(() => undefined);
    } else if (this.started && !this.stopRequested) {
      this.poller.start();
    }
  }

  resetHealth(): void {
    this.healthErrorStatus = null;
    this.consecutiveFailures = 0;
    this.consecutiveKookFailures = 0;
    this.lastError = null;
    this.authAlertSent = false;
    this.syncBackoffLevel = 0;
    this.nextSyncAttemptAtMs = null;
    this.llmCircuitBreaker?.reset();
    this.poller.resetAuthCooldown();
  }

  resetHealthError(): void {
    this.resetHealth();
  }

  getHealthSnapshot(): ChannelHealthSnapshot {
    const sharedPaused = this.useSharedPubgPool && this.isSharedPoolPausedEffective();
    const status: ChannelHealthStatus =
      this.healthErrorStatus ??
      (this.matchStore.isAutoPushPaused() || sharedPaused ? 'paused' : 'running');
    const activePlayers = this.rosterStore.listActive().length;
    const pushedCount = this.matchStore.getStats().pushedCount;
    const activeGroupCount = this.dailySummaryService.getActiveGroupCount();
    const llmCircuitState = this.llmCircuitBreaker?.getState().state;

    return {
      channelId: this.channelId,
      ...(this.config.guildId !== undefined ? { guildId: this.config.guildId } : {}),
      ...(this.config.name !== undefined ? { name: this.config.name } : {}),
      source: this.config.source,
      status,
      interactionMode: this.config.interactionMode,
      activePlayers,
      pushedCount,
      pushedMatchCount: pushedCount,
      activeGroupCount,
      pubgKeyFingerprint: this.pubgKeyFingerprint,
      adviceMode: this.config.adviceMode,
      ...(this.config.adviceMode === 'llm' && this.config.llm?.model
        ? { llmModel: this.config.llm.model }
        : {}),
      ...(llmCircuitState !== undefined ? { llmCircuitState } : {}),
      lastError: this.lastError,
      consecutiveFailures: this.consecutiveFailures,
      needsDeclarativeSync: this.needsDeclarativeSync,
      needsInitialSeed: this.needsInitialSeed,
    };
  }

  async stop(): Promise<void> {
    if (this.stopPromise !== null) {
      return this.stopPromise;
    }
    this.stopRequested = true;
    this.clearMonthlySummaryTimers();
    const runStop = (async (): Promise<void> => {
      if (this.startPromise !== null) {
        await this.startPromise.catch(() => undefined);
      }
      this.clearMonthlySummaryTimers();
      await this.poller.stop().catch(() => undefined);
      if (this.recoveryScanPromise !== null) {
        await this.recoveryScanPromise.catch(() => undefined);
      }
      await this.monthlySummaryService.waitForInFlight().catch(() => undefined);
      if (this.llmClient !== null) {
        await this.llmClient.close().catch(() => undefined);
      }
      this.pooledPubg.release();
    })();
    this.stopPromise = runStop;
    return runStop;
  }

  private isSharedPoolPausedEffective(): boolean {
    if (this.sharedPoolPausedState) {
      return true;
    }
    return this.isSharedPoolPausedFn?.() ?? false;
  }

  private canAutoPush(): boolean {
    if (this.useSharedPubgPool && this.isSharedPoolPausedEffective()) {
      return false;
    }
    if (!this.quotaGuard) {
      return true;
    }
    return this.quotaGuard.canSendAutoPush(this.channelId, {
      tier: this.tier,
      dailyCap: this.dailyMsgCap,
    }).allowed;
  }

  private scheduleMonthlySummaryChecks(): void {
    this.clearMonthlySummaryTimers();
    if (this.stopRequested || !this._monthlySummaryEnabled) {
      return;
    }
    const jitterMs =
      this.monthlyInitialJitterMsOverride !== undefined
        ? Math.max(0, Math.floor(this.monthlyInitialJitterMsOverride))
        : Math.floor(Math.random() * (MONTHLY_INITIAL_JITTER_MAX_MS + 1));

    this.monthlyJitterTimer = setTimeout(() => {
      this.monthlyJitterTimer = null;
      if (this.stopRequested) {
        return;
      }
      void this.monthlySummaryService.checkAndTriggerScheduledPush().catch((err) => {
        this.logger.warn(
          { channelId: this.channelId, err: redactSecretTokens(formatError(err)) },
          'Unexpected error during initial monthly summary check',
        );
      });
      if (!this.stopRequested) {
        this.monthlyCheckTimer = setInterval(() => {
          if (this.stopRequested) {
            return;
          }
          void this.monthlySummaryService.checkAndTriggerScheduledPush().catch((err) => {
            this.logger.warn(
              { channelId: this.channelId, err: redactSecretTokens(formatError(err)) },
              'Unexpected error during scheduled monthly summary check',
            );
          });
        }, this.monthlyCheckIntervalMs);
        this.monthlyCheckTimer.unref?.();
      }
    }, jitterMs);
    this.monthlyJitterTimer.unref?.();
  }

  private clearMonthlySummaryTimers(): void {
    if (this.monthlyJitterTimer !== null) {
      clearTimeout(this.monthlyJitterTimer);
      this.monthlyJitterTimer = null;
    }
    if (this.monthlyCheckTimer !== null) {
      clearInterval(this.monthlyCheckTimer);
      this.monthlyCheckTimer = null;
    }
  }

  private scheduleSyncRetry(isAuthError: boolean): void {
    const steps = isAuthError ? AUTH_SYNC_BACKOFF_STEPS_MS : TRANSIENT_SYNC_BACKOFF_STEPS_MS;
    const stepIndex = Math.min(this.syncBackoffLevel, steps.length - 1);
    const delayMs = steps[stepIndex]!;
    this.syncBackoffLevel += 1;
    this.nextSyncAttemptAtMs = this.nowMs() + delayMs;
  }

  private clearSyncRetry(): void {
    this.syncBackoffLevel = 0;
    this.nextSyncAttemptAtMs = null;
  }

  private async runBeforePollSync(): Promise<void> {
    if (!this.needsDeclarativeSync && !this.needsInitialSeed) {
      return;
    }
    const now = this.nowMs();
    if (this.nextSyncAttemptAtMs !== null && now < this.nextSyncAttemptAtMs) {
      throw new Error(`Deferred startup roster sync backing off for channel ${this.channelId}`);
    }
    const synced = await this.syncRosterSafely();
    if (!synced) {
      throw new Error(`Deferred startup roster sync still pending for channel ${this.channelId}`);
    }
  }

  private async resolveSeedPlayers(): Promise<SeedResolutionResult> {
    const normalized = normalizeSeedPlayers(this.config.seedPlayers, this.config.pubgPlatform);
    const resolved: ResolvedSeedPlayer[] = [];
    const matchIdsByAccountId = new Map<string, string[]>();
    const uncachedByPlatform = new Map<PubgPlatform, NormalizedSeedPlayer[]>();
    let hadTransientError = false;
    let authError: PubgApiError | null = null;

    for (const seed of normalized) {
      const cached = this.rosterStore.findByPubgName(seed.pubgName, seed.platform, true);
      if (cached !== null) {
        resolved.push({
          accountId: cached.accountId,
          pubgName: cached.pubgName,
          platform: cached.platform,
          displayName: seed.displayName,
        });
        continue;
      }

      const group = uncachedByPlatform.get(seed.platform);
      if (group) {
        group.push(seed);
      } else {
        uncachedByPlatform.set(seed.platform, [seed]);
      }
    }

    for (const [platform, uncachedSeeds] of uncachedByPlatform) {
      if (this.stopRequested) {
        break;
      }
      const names = uncachedSeeds.map((seed) => seed.pubgName);
      let summaries: PubgPlayerSummary[];
      try {
        summaries = await this.pubgClient.fetchPlayersByNames(platform, names, {
          priority: this.useSharedPubgPool ? 'shared_background' : 'byok_or_boost',
          channelId: this.channelId,
        });
      } catch (err) {
        if (err instanceof PubgNotFoundError) {
          this.logger.warn(
            { channelId: this.channelId, platform, names },
            'Uncached seed players not found on PUBG API; skipping',
          );
          continue;
        }
        hadTransientError = true;
        if (isPubgAuthError(err)) {
          authError = err;
          this.logger.error(
            {
              channelId: this.channelId,
              platform,
              status: err.status,
              err: redactSecretTokens(formatError(err)),
            },
            'PUBG API authentication error while resolving seed players',
          );
          break;
        }
        this.logger.error(
          {
            channelId: this.channelId,
            platform,
            names,
            err: redactSecretTokens(formatError(err)),
          },
          'Failed to resolve uncached seed players from PUBG API',
        );
        continue;
      }

      const summaryByLowerName = new Map<string, PubgPlayerSummary>();
      for (const summary of summaries) {
        if (summary.name) {
          summaryByLowerName.set(summary.name.toLowerCase(), summary);
        }
      }

      for (const seed of uncachedSeeds) {
        const summary = summaryByLowerName.get(seed.pubgName.toLowerCase());
        if (!summary) {
          this.logger.warn(
            { channelId: this.channelId, platform, pubgName: seed.pubgName },
            'Seed player missing from PUBG API lookup response; skipping',
          );
          continue;
        }
        resolved.push({
          accountId: summary.accountId,
          pubgName: summary.name || seed.pubgName,
          platform: summary.platform,
          displayName: seed.displayName,
        });
        matchIdsByAccountId.set(summary.accountId, summary.matchIds);
      }
    }

    return { resolved, matchIdsByAccountId, hadTransientError, authError };
  }

  private async baselineNewlyAddedPlayers(
    added: TrackedPlayer[],
    matchIdsByAccountId: ReadonlyMap<string, string[]>,
  ): Promise<number> {
    if (added.length === 0) {
      return 0;
    }

    const matchIdsToBaseline: string[] = [];
    const missingByPlatform = new Map<PubgPlatform, string[]>();

    for (const player of added) {
      const knownMatchIds = matchIdsByAccountId.get(player.accountId);
      if (knownMatchIds !== undefined) {
        matchIdsToBaseline.push(...knownMatchIds);
      } else {
        const group = missingByPlatform.get(player.platform);
        if (group) {
          group.push(player.accountId);
        } else {
          missingByPlatform.set(player.platform, [player.accountId]);
        }
      }
    }

    for (const [platform, accountIds] of missingByPlatform) {
      if (this.stopRequested) {
        return 0;
      }
      try {
        const summaries = await this.pubgClient.fetchPlayersByIds(platform, accountIds, {
          priority: this.useSharedPubgPool ? 'shared_background' : 'byok_or_boost',
          channelId: this.channelId,
        });
        for (const summary of summaries) {
          matchIdsToBaseline.push(...summary.matchIds);
        }
      } catch (err) {
        this.logger.warn(
          {
            channelId: this.channelId,
            platform,
            accountIds,
            err: redactSecretTokens(formatError(err)),
          },
          'Failed to fetch match history for reactivated seed players during baseline',
        );
      }
    }

    if (this.stopRequested || matchIdsToBaseline.length === 0) {
      return 0;
    }

    const baselinedCount = this.poller.bootstrapPlayerMatches(matchIdsToBaseline);
    if (baselinedCount > 0) {
      this.logger.info(
        {
          channelId: this.channelId,
          addedPlayers: added.length,
          baselinedMatches: baselinedCount,
        },
        'Baselined historical matches for newly added seed players',
      );
    }
    return baselinedCount;
  }

  private async syncRosterSafely(): Promise<boolean> {
    if (this.config.interactionMode === 'push_only') {
      const { resolved, matchIdsByAccountId, hadTransientError, authError } =
        await this.resolveSeedPlayers();
      if (this.stopRequested) {
        return false;
      }

      if (hadTransientError) {
        const added: TrackedPlayer[] = [];
        for (const item of resolved) {
          const { player, isNew } = this.rosterStore.upsertPlayer({
            accountId: item.accountId,
            pubgName: item.pubgName,
            platform: item.platform,
            displayName: item.displayName ?? null,
          });
          if (isNew) {
            added.push(player);
          }
        }
        await this.baselineNewlyAddedPlayers(added, matchIdsByAccountId);
        this.needsDeclarativeSync = true;
        if (authError) {
          await this.enterAuthError(authError);
          this.scheduleSyncRetry(true);
        } else {
          this.consecutiveFailures += 1;
          this.lastError = 'Mode A roster sync failed due to a transient PUBG API error';
          this.scheduleSyncRetry(false);
        }
        this.logger.error(
          {
            channelId: this.channelId,
            mode: 'push_only',
            resolvedCount: resolved.length,
            addedCount: added.length,
            hadTransientError: true,
          },
          'Deferred Mode A declarative roster sync without deactivating existing players',
        );
        return false;
      }

      const { added, deactivatedCount } = this.rosterStore.syncDeclarativeModeA(resolved);
      this.needsDeclarativeSync = false;
      this.clearSyncRetry();
      if (this.healthErrorStatus === 'auth_error') {
        this.handleAuthRecovered();
      }
      this.logger.info(
        {
          channelId: this.channelId,
          mode: 'push_only',
          resolvedCount: resolved.length,
          addedCount: added.length,
          deactivatedCount,
        },
        'Synchronized Mode A declarative roster',
      );
      await this.baselineNewlyAddedPlayers(added, matchIdsByAccountId);
      return true;
    }

    // Mode B (interactive): skip name resolution when initial_seed_completed is already set.
    if (this.rosterStore.isInitialSeedCompleted()) {
      this.needsInitialSeed = false;
      this.clearSyncRetry();
      this.logger.info(
        { channelId: this.channelId, mode: 'interactive' },
        'Initial Mode B seed already completed; skipping seed resolution',
      );
      return true;
    }

    const { resolved, matchIdsByAccountId, hadTransientError, authError } =
      await this.resolveSeedPlayers();
    if (this.stopRequested) {
      return false;
    }

    if (hadTransientError) {
      const added: TrackedPlayer[] = [];
      for (const item of resolved) {
        const existing = this.rosterStore.findByAccountId(item.accountId);
        if (!existing || !existing.isActive) {
          const { player, isNew } = this.rosterStore.upsertPlayer({
            accountId: item.accountId,
            pubgName: item.pubgName,
            platform: item.platform,
            displayName: item.displayName ?? null,
          });
          if (isNew) {
            added.push(player);
          }
        }
      }
      this.needsInitialSeed = true;
      if (authError) {
        await this.enterAuthError(authError);
        this.scheduleSyncRetry(true);
      } else {
        this.consecutiveFailures += 1;
        this.lastError = 'Mode B initial seed failed due to a transient PUBG API error';
        this.scheduleSyncRetry(false);
      }
      this.logger.warn(
        { channelId: this.channelId, mode: 'interactive', addedCount: added.length },
        'Deferred Mode B initial seed completion until retry succeeds',
      );
      await this.baselineNewlyAddedPlayers(added, matchIdsByAccountId);
      return false;
    }

    const { seeded, added } = this.rosterStore.seedOnceModeB(resolved);
    this.needsInitialSeed = false;
    this.clearSyncRetry();
    if (this.healthErrorStatus === 'auth_error') {
      this.handleAuthRecovered();
    }
    this.logger.info(
      { channelId: this.channelId, mode: 'interactive', seeded, addedCount: added.length },
      'Completed initial Mode B roster seed',
    );
    await this.baselineNewlyAddedPlayers(added, matchIdsByAccountId);
    return true;
  }

  private async enterAuthError(err: PubgApiError): Promise<void> {
    const wasAuthError = this.healthErrorStatus === 'auth_error';
    const sanitizedMessage = redactSecretTokens(formatError(err));
    this.healthErrorStatus = 'auth_error';
    this.consecutiveFailures += 1;
    this.lastError = sanitizedMessage;

    if (wasAuthError || this.authAlertSent) {
      return;
    }
    this.authAlertSent = true;

    let sharedFailoverHandled = false;
    if (this.useSharedPubgPool && this.sharedPubgKeyId) {
      const keyId = this.sharedPubgKeyId;
      const failoverTask = this.onSharedKeyAuthError
        ? () => this.onSharedKeyAuthError!(keyId, sanitizedMessage)
        : this.sharedPubgKeyManager
          ? () => this.sharedPubgKeyManager!.handleKeyAuthError(keyId, sanitizedMessage)
          : null;
      if (failoverTask) {
        sharedFailoverHandled = true;
        // Decouple failover from pollOnce() stack so hot-rebuilding this runtime never deadlocks
        // waiting for the active pollOnce() promise to finish.
        void Promise.resolve()
          .then(async () => {
            await failoverTask();
          })
          .catch((failoverErr) => {
            this.logger.warn(
              {
                channelId: this.channelId,
                sharedPubgKeyId: keyId,
                err: redactSecretTokens(formatError(failoverErr)),
              },
              'Shared PUBG key failover callback failed',
            );
          });
      }
    }

    const alert: ChannelAuthErrorAlert = {
      channelId: this.channelId,
      ...(this.config.name !== undefined ? { channelName: this.config.name } : {}),
      status: err.status,
      pubgKeyFingerprint: this.pubgKeyFingerprint,
      message: sanitizedMessage,
    };

    if (this.onAuthErrorAlert) {
      try {
        await this.onAuthErrorAlert(alert);
      } catch (alertErr) {
        this.logger.warn(
          {
            channelId: this.channelId,
            err: redactSecretTokens(formatError(alertErr)),
          },
          'onAuthErrorAlert callback failed',
        );
      }
      return;
    }

    if (sharedFailoverHandled) {
      return;
    }

    const warningText = [
      `**⚠️ PUBG API 鉴权失败（HTTP ${err.status}）**`,
      `当前频道使用的 PUBG API Key（指纹 \`fp:${this.pubgKeyFingerprint}\`）无效或无权限，已自动进入冷却退避以避免刷屏重试。`,
      `请检查并更新密钥后发送 \`!pubg resume\`（或通过私信 \`!pubg config\` 更新）以立即恢复检测。`,
    ].join('\n');

    try {
      await this.kookClient.sendChannelMessage(this.channelId, warningText);
    } catch (sendErr) {
      this.logger.warn(
        {
          channelId: this.channelId,
          err: redactSecretTokens(formatError(sendErr)),
        },
        'Failed to deliver auth error warning to channel',
      );
    }
  }

  private handleAuthRecovered(): void {
    if (this.healthErrorStatus === 'auth_error') {
      this.healthErrorStatus = null;
      this.consecutiveFailures = 0;
      this.lastError = null;
    }
    this.authAlertSent = false;
    this.clearSyncRetry();
  }

  private handleKookPushSuccess(): void {
    this.consecutiveKookFailures = 0;
    if (this.healthErrorStatus === 'kook_error') {
      this.healthErrorStatus = null;
      this.consecutiveFailures = 0;
      this.lastError = null;
    }
  }

  private handleKookPushError(err: unknown): void {
    const sanitized = redactSecretTokens(formatError(err));
    this.consecutiveKookFailures += 1;
    this.consecutiveFailures += 1;
    this.lastError = sanitized;

    if (this.consecutiveKookFailures >= KOOK_ERROR_THRESHOLD) {
      const wasKookError = this.healthErrorStatus === 'kook_error';
      this.healthErrorStatus = 'kook_error';
      try {
        this.matchStore.setAutoPushPaused(true);
      } catch (pauseErr) {
        this.logger.warn(
          {
            channelId: this.channelId,
            err: redactSecretTokens(formatError(pauseErr)),
          },
          'Failed to persist auto_push_paused after consecutive KOOK errors',
        );
      }
      this.logger.error(
        {
          channelId: this.channelId,
          consecutiveKookFailures: this.consecutiveKookFailures,
          err: sanitized,
        },
        'Consecutive KOOK push failures reached threshold; transitioning channel to kook_error and pausing auto-push',
      );

      if (!wasKookError && this.onKookError) {
        try {
          void Promise.resolve(
            this.onKookError({
              channelId: this.channelId,
              ...(this.config.name !== undefined ? { channelName: this.config.name } : {}),
              consecutiveFailures: this.consecutiveKookFailures,
              message: sanitized,
            }),
          ).catch(() => undefined);
        } catch {
          // Ignore callback error
        }
      }
    }
  }
}
