import { existsSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type {
  ChannelConfig,
  ChannelDefaultsConfig,
  ChannelLlmConfig,
  ChannelSource,
} from '../config/channels-config.js';
import {
  checkMaxMatchAgeAgainstRetention,
  DEFAULT_MONTHLY_SUMMARY_ENABLED,
  DEFAULT_MONTHLY_SUMMARY_HOUR,
  DEFAULT_RETENTION_CONFIG,
  type AppConfig,
  type DeploymentProfile,
  type PollScheduleEntry,
} from '../config/env.js';
import type { KookQuotaGuard } from '../kook/quota-guard.js';
import type { KookRestClient } from '../kook/rest-client.js';
import type { TelemetrySemaphore } from '../pipeline/telemetry-semaphore.js';
import type { PubgKeyPool } from '../pubg/key-pool.js';
import type { PubgReadCache } from '../pubg/match-cache.js';
import type { SharedPubgKeyManager } from '../pubg/shared-key-pool.js';
import type { AssetUrlCache } from '../render/asset-url-cache.js';
import type { PlaywrightCardRenderer } from '../render/card-renderer.js';
import type { SafeDnsLookupFn } from '../security/ssrf-guard.js';
import type { ChannelStore, DynamicChannelRecord } from '../storage/channel-store.js';
import type { ChannelRetentionPolicy } from '../storage/data-retention.js';
import type { GuildRecord, GuildStore } from '../storage/guild-store.js';
import {
  DEFAULT_DYNAMIC_SYSTEM_SETTINGS,
  SYSTEM_SETTING_KEYS,
  type SystemSettingsStore,
} from '../storage/system-settings-store.js';
import {
  ChannelRuntime,
  type ChannelHealthSnapshot,
  type ChannelRuntimeLogger,
  type ChannelRuntimeOptions,
} from './channel-runtime.js';

export type DerivedChannelStatus =
  | 'running'
  | 'paused'
  | 'auth_error'
  | 'kook_error'
  | 'hibernated'
  | 'exited';

export class PublicModeReloadNotSupportedError extends Error {
  readonly code = 'CONFLICT';

  constructor(
    message = 'File-based channel reload is not supported when DEPLOYMENT_PROFILE=public; SQLite is the single source of truth.',
  ) {
    super(message);
    this.name = 'PublicModeReloadNotSupportedError';
  }
}

export interface ReconcileFileChannelsResult {
  added: string[];
  updated: string[];
  removed: string[];
  unchanged: string[];
  skippedOverCapacity: string[];
}

export interface IdleHibernationCheckResult {
  checkedCount: number;
  slowedChannelIds: string[];
  hibernatedChannelIds: string[];
  restoredChannelIds: string[];
}

export interface ChannelStatusSummary {
  total: number;
  running: number;
  paused: number;
  authError: number;
  kookError: number;
  hibernated: number;
  exited: number;
  sharedPool: number;
  byok: number;
  activeChannels: number;
  maxActiveChannels: number;
}

export interface GlobalHealthSummary {
  activeChannels: number;
  maxActiveChannels: number;
  totalTrackedPlayers: number;
  channels: ChannelHealthSnapshot[];
}

export interface ChannelManagerOptions {
  db: DatabaseSync;
  appConfig: AppConfig;
  defaults: ChannelDefaultsConfig;
  fileChannels: readonly ChannelConfig[];
  channelStore: Pick<ChannelStore, 'listEnabled' | 'findByChannelId'> &
    Partial<
      Pick<
        ChannelStore,
        | 'listAll'
        | 'listByGuildId'
        | 'listUsingSharedKey'
        | 'reassignSharedKey'
        | 'updateActivityTimestamps'
        | 'setHibernated'
        | 'updateChannel'
      >
    >;
  pubgKeyPool: Pick<PubgKeyPool, 'acquireClient'>;
  matchCache: Pick<PubgReadCache, 'getOrFetchMatch' | 'getOrExtractTelemetry'>;
  telemetrySemaphore: Pick<TelemetrySemaphore, 'run'>;
  cardRenderer: Pick<
    PlaywrightCardRenderer,
    'render' | 'renderDailySummary' | 'renderMonthlySummary'
  >;
  kookClient: Pick<KookRestClient, 'uploadAsset' | 'sendChannelImage' | 'sendChannelMessage'>;
  sharedPubgKeyManager?: Pick<
    SharedPubgKeyManager,
    | 'assignKeyForChannel'
    | 'decryptApiKey'
    | 'handleKeyAuthError'
    | 'setSharedPoolPaused'
    | 'isSharedPoolPaused'
  >;
  quotaGuard?: Pick<KookQuotaGuard, 'canSendAutoPush'>;
  systemSettingsStore?: Pick<SystemSettingsStore, 'get' | 'getMergedSettings'>;
  assetUrlCache?: Pick<AssetUrlCache, 'get' | 'set' | 'getOrUpload'>;
  guildStore?: Pick<GuildStore, 'getById'>;
  idleSlowdownDays?: number;
  logger?: ChannelRuntimeLogger;
  nowMs?: () => number;
  maxStartupJitterMs?: number;
  monthlyInitialJitterMs?: number;
  monthlyCheckIntervalMs?: number;
  runPollersImmediatelyOnStart?: boolean;
  llmFetchImpl?: typeof fetch;
  llmLookupImpl?: SafeDnsLookupFn;
  onAuthErrorAlert?: ChannelRuntimeOptions['onAuthErrorAlert'];
  onKookError?: ChannelRuntimeOptions['onKookError'];
  onSharedKeyAuthError?: ChannelRuntimeOptions['onSharedKeyAuthError'];
}

const DEFAULT_MAX_STARTUP_JITTER_MS = 15_000;
const DEFAULT_IDLE_SLOWDOWN_DAYS = 7;
const SHARED_TRIAL_MIN_POLL_INTERVAL_SEC = 300;
const SHARED_TRIAL_MAX_AUTO_WATCH = 10;
const MS_PER_DAY = 86_400_000;

const NOOP_LOGGER: ChannelRuntimeLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

/**
 * Canonical channel status priority:
 * exited > hibernated > runtime health (auth_error | kook_error | paused | running) > !enabled => paused
 */
export function deriveChannelStatus(
  channel: Pick<DynamicChannelRecord, 'enabled' | 'hibernatedAt'>,
  runtime?:
    | Pick<ChannelRuntime, 'getHealthSnapshot'>
    | Pick<ChannelHealthSnapshot, 'status'>
    | null,
  guild?: Pick<GuildRecord, 'exitedAt'> | null,
): DerivedChannelStatus {
  if (guild?.exitedAt != null) {
    return 'exited';
  }
  if (channel.hibernatedAt != null) {
    return 'hibernated';
  }
  if (runtime) {
    const status =
      typeof (runtime as { getHealthSnapshot?: unknown }).getHealthSnapshot === 'function'
        ? (runtime as Pick<ChannelRuntime, 'getHealthSnapshot'>).getHealthSnapshot().status
        : (runtime as Pick<ChannelHealthSnapshot, 'status'>).status;
    if (
      status === 'auth_error' ||
      status === 'kook_error' ||
      status === 'paused' ||
      status === 'running'
    ) {
      return status;
    }
  }
  if (!channel.enabled) {
    return 'paused';
  }
  return 'paused';
}

function parseOptionalIsoMs(value: string | null | undefined): number {
  if (!value) {
    return Number.NaN;
  }
  return Date.parse(value);
}

function clonePollSchedule(entries: readonly PollScheduleEntry[]): PollScheduleEntry[] {
  return entries.map((entry) => ({ cron: entry.cron, intervalSec: entry.intervalSec }));
}

function scalePollSchedule(
  entries: readonly PollScheduleEntry[],
  multiplier: number,
): PollScheduleEntry[] {
  if (multiplier === 1) {
    return clonePollSchedule(entries);
  }
  return entries.map((entry) => ({
    cron: entry.cron,
    intervalSec: Math.max(1, Math.round(entry.intervalSec * multiplier)),
  }));
}

function cloneChannelConfig(config: ChannelConfig): ChannelConfig {
  return {
    ...config,
    adminKookIds: [...config.adminKookIds],
    pollSchedule: clonePollSchedule(config.pollSchedule),
    seedPlayers: config.seedPlayers.map((p) => ({ ...p })),
    ...(config.llm !== undefined ? { llm: { ...config.llm } } : {}),
  };
}

function serializeChannelConfigForDiff(config: ChannelConfig): string {
  const llm = config.llm
    ? {
        baseUrl: config.llm.baseUrl,
        apiKey: config.llm.apiKey,
        model: config.llm.model,
        scope: config.llm.scope,
        style: config.llm.style,
        extraPrompt: config.llm.extraPrompt ?? null,
        timeoutMs: config.llm.timeoutMs,
        maxRetries: config.llm.maxRetries,
        httpProxy: config.llm.httpProxy ?? null,
        allowPrivateUrl: config.llm.allowPrivateUrl,
      }
    : null;

  return JSON.stringify({
    channelId: config.channelId,
    guildId: config.guildId ?? null,
    name: config.name ?? null,
    source: config.source,
    legacyPrimary: config.legacyPrimary ?? false,
    enabled: config.enabled,
    interactionMode: config.interactionMode,
    pubgPlatform: config.pubgPlatform,
    pubgApiKey: config.pubgApiKey,
    pubgRateLimitRpm: config.pubgRateLimitRpm,
    pubgHttpProxy: config.pubgHttpProxy ?? null,
    adminKookIds: config.adminKookIds,
    pollIntervalSec: config.pollIntervalSec,
    pollSchedule: config.pollSchedule.map((entry) => ({
      cron: entry.cron,
      intervalSec: entry.intervalSec,
    })),
    pollActiveIdleMinutes: config.pollActiveIdleMinutes,
    maxMatchAgeMinutes: config.maxMatchAgeMinutes,
    includeIbr: config.includeIbr,
    includeArcade: config.includeArcade,
    includeCustom: config.includeCustom,
    dailySummaryEnabled: config.dailySummaryEnabled,
    monthlySummaryEnabled: config.monthlySummaryEnabled ?? DEFAULT_MONTHLY_SUMMARY_ENABLED,
    tier: config.tier ?? null,
    sizeTier: config.sizeTier ?? null,
    maxAutoWatch: config.maxAutoWatch ?? null,
    useSharedPubgPool: config.useSharedPubgPool ?? false,
    sharedPubgKeyId: config.sharedPubgKeyId ?? null,
    dailyMsgCap: config.dailyMsgCap ?? null,
    timezone: config.timezone,
    adviceMode: config.adviceMode,
    llm,
    seedPlayers: config.seedPlayers.map((seed) => ({
      pubgName: seed.pubgName,
      displayName: seed.displayName ?? null,
      platform: seed.platform ?? null,
    })),
  });
}

function channelConfigsEqual(a: ChannelConfig, b: ChannelConfig): boolean {
  return serializeChannelConfigForDiff(a) === serializeChannelConfigForDiff(b);
}

function dedupeAdminIdsWithOwner(adminIds: readonly string[], ownerId: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const candidates = [ownerId, ...adminIds];
  for (const raw of candidates) {
    const trimmed = raw.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function sourcePriority(source: ChannelSource): number {
  switch (source) {
    case 'file':
      return 0;
    case 'legacy_env':
      return 1;
    case 'dynamic':
      return 2;
  }
}

/**
 * Orchestrates all active ChannelRuntime instances across `private` (`file > legacy_env > dynamic`)
 * and `public` (SQLite-only) deployment profiles with dynamic limits, shared PUBG key pool
 * controls, 7d slowdown / 30d hibernation, millisecond wake, and safe hot-reload.
 */
export class ChannelManager {
  private readonly db: DatabaseSync;
  private readonly appConfig: AppConfig;
  private readonly deploymentProfile: DeploymentProfile;
  private defaults: ChannelDefaultsConfig;
  private readonly channelStore: ChannelManagerOptions['channelStore'];
  private readonly pubgKeyPool: ChannelManagerOptions['pubgKeyPool'];
  private readonly matchCache: ChannelManagerOptions['matchCache'];
  private readonly telemetrySemaphore: ChannelManagerOptions['telemetrySemaphore'];
  private readonly cardRenderer: ChannelManagerOptions['cardRenderer'];
  private readonly kookClient: ChannelManagerOptions['kookClient'];
  private readonly sharedPubgKeyManager?: ChannelManagerOptions['sharedPubgKeyManager'];
  private readonly quotaGuard?: ChannelManagerOptions['quotaGuard'];
  private readonly systemSettingsStore?: ChannelManagerOptions['systemSettingsStore'];
  private readonly assetUrlCache?: ChannelManagerOptions['assetUrlCache'];
  private readonly guildStore?: ChannelManagerOptions['guildStore'];
  private readonly idleSlowdownDays: number;
  private readonly logger: ChannelRuntimeLogger;
  private readonly nowMs: () => number;
  private readonly maxStartupJitterMs: number;
  private readonly monthlyInitialJitterMs?: number;
  private readonly monthlyCheckIntervalMs?: number;
  private readonly runPollersImmediatelyOnStart: boolean;
  private readonly llmFetchImpl?: typeof fetch;
  private readonly llmLookupImpl?: SafeDnsLookupFn;
  private readonly onAuthErrorAlert?: ChannelRuntimeOptions['onAuthErrorAlert'];
  private readonly onKookError?: ChannelRuntimeOptions['onKookError'];
  private readonly onSharedKeyAuthError?: ChannelRuntimeOptions['onSharedKeyAuthError'];

  private fileManagedConfigs = new Map<string, ChannelConfig>();
  private readonly runtimes = new Map<string, ChannelRuntime>();
  private readonly idleSlowdownChannelIds = new Set<string>();
  private readonly lastRecordedMatchMs = new Map<string, number>();
  private sharedPoolPaused: boolean;
  private started = false;
  private stopped = false;
  private mutationChain: Promise<void> = Promise.resolve();

  constructor(options: ChannelManagerOptions) {
    this.db = options.db;
    this.appConfig = options.appConfig;
    this.deploymentProfile = options.appConfig.deploymentProfile ?? 'private';
    this.defaults = options.defaults;
    this.channelStore = options.channelStore;
    this.pubgKeyPool = options.pubgKeyPool;
    this.matchCache = options.matchCache;
    this.telemetrySemaphore = options.telemetrySemaphore;
    this.cardRenderer = options.cardRenderer;
    this.kookClient = options.kookClient;
    this.sharedPubgKeyManager = options.sharedPubgKeyManager;
    this.quotaGuard = options.quotaGuard;
    this.systemSettingsStore = options.systemSettingsStore;
    this.assetUrlCache = options.assetUrlCache;
    this.guildStore = options.guildStore;
    const slowdownDays = options.idleSlowdownDays ?? DEFAULT_IDLE_SLOWDOWN_DAYS;
    this.idleSlowdownDays =
      Number.isFinite(slowdownDays) && slowdownDays > 0 ? slowdownDays : DEFAULT_IDLE_SLOWDOWN_DAYS;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.nowMs = options.nowMs ?? (() => Date.now());
    const jitter = options.maxStartupJitterMs ?? DEFAULT_MAX_STARTUP_JITTER_MS;
    this.maxStartupJitterMs = Number.isFinite(jitter) && jitter > 0 ? Math.floor(jitter) : 0;
    this.monthlyInitialJitterMs = options.monthlyInitialJitterMs;
    this.monthlyCheckIntervalMs = options.monthlyCheckIntervalMs;
    this.runPollersImmediatelyOnStart = options.runPollersImmediatelyOnStart ?? true;
    this.llmFetchImpl = options.llmFetchImpl;
    this.llmLookupImpl = options.llmLookupImpl;
    this.onAuthErrorAlert = options.onAuthErrorAlert;
    this.onKookError = options.onKookError;
    this.onSharedKeyAuthError = options.onSharedKeyAuthError;

    const dbPaused = options.systemSettingsStore?.get<boolean>(SYSTEM_SETTING_KEYS.sharedPoolPaused);
    this.sharedPoolPaused =
      typeof dbPaused === 'boolean'
        ? dbPaused
        : (options.sharedPubgKeyManager?.isSharedPoolPaused() ?? false);

    if (this.deploymentProfile === 'public') {
      this.fileManagedConfigs = new Map();
      const hasResidualFileOnDisk =
        Boolean(this.appConfig.channelsFilePath) && existsSync(this.appConfig.channelsFilePath);
      const hasFileEntries = options.fileChannels.some((cfg) => cfg.source === 'file');
      const hasLegacyEntries = options.fileChannels.some((cfg) => cfg.source === 'legacy_env');
      if (hasResidualFileOnDisk || hasFileEntries || hasLegacyEntries) {
        this.logger.warn(
          {
            channelsFilePath: this.appConfig.channelsFilePath,
            ignoredFileEntries: options.fileChannels.filter((c) => c.source === 'file').length,
            ignoredLegacyEntries: options.fileChannels.filter((c) => c.source === 'legacy_env')
              .length,
          },
          'DEPLOYMENT_PROFILE=public ignores channels.json and legacy single-channel .env config; migrate existing channels to SQLite via npm run init',
        );
      }
    } else {
      this.fileManagedConfigs = this.buildFileManagedMap(options.fileChannels);
    }
  }

  getDeploymentProfile(): DeploymentProfile {
    return this.deploymentProfile;
  }

  isSharedPoolPaused(): boolean {
    return this.sharedPoolPaused;
  }

  getChannel(channelId: string): ChannelRuntime | undefined {
    return this.runtimes.get(channelId);
  }

  listChannels(): ChannelRuntime[] {
    return Array.from(this.runtimes.values());
  }

  getActiveChannelCount(): number {
    return this.runtimes.size;
  }

  getMaxActiveChannels(): number {
    const merged = this.systemSettingsStore?.getMergedSettings({
      limits: { maxActiveChannels: this.appConfig.maxActiveChannels },
    });
    const limit = merged?.limits.maxActiveChannels ?? this.appConfig.maxActiveChannels;
    return Number.isFinite(limit) && limit >= 1
      ? Math.floor(limit)
      : this.appConfig.maxActiveChannels;
  }

  private getIdleHibernateDays(): number {
    const merged = this.systemSettingsStore?.getMergedSettings({
      limits: { idleHibernateDays: DEFAULT_DYNAMIC_SYSTEM_SETTINGS.limits.idleHibernateDays },
    });
    const days =
      merged?.limits.idleHibernateDays ?? DEFAULT_DYNAMIC_SYSTEM_SETTINGS.limits.idleHibernateDays;
    return Number.isFinite(days) && days > 0
      ? days
      : DEFAULT_DYNAMIC_SYSTEM_SETTINGS.limits.idleHibernateDays;
  }

  isFileManagedChannel(channelId: string): boolean {
    return this.fileManagedConfigs.has(channelId);
  }

  getChannelSource(channelId: string): ChannelSource | null {
    const fileConfig = this.fileManagedConfigs.get(channelId);
    if (fileConfig) {
      return fileConfig.source;
    }
    const active = this.runtimes.get(channelId);
    if (active) {
      return active.config.source;
    }
    const dynamic = this.channelStore.findByChannelId(channelId);
    return dynamic ? 'dynamic' : null;
  }

  getChannelRetentionPolicy(channelId: string): ChannelRetentionPolicy | undefined {
    const active = this.runtimes.get(channelId);
    if (active) {
      return {
        timezone: active.config.timezone,
        monthlySummaryEnabled: active.monthlySummaryEnabled,
        enabled: true,
      };
    }
    const fileConfig = this.fileManagedConfigs.get(channelId);
    if (fileConfig) {
      return {
        timezone: fileConfig.timezone,
        monthlySummaryEnabled:
          fileConfig.monthlySummaryEnabled ??
          this.appConfig.monthlySummaryEnabled ??
          DEFAULT_MONTHLY_SUMMARY_ENABLED,
        enabled: fileConfig.enabled,
      };
    }
    const dynamic = this.channelStore.findByChannelId(channelId);
    if (dynamic) {
      return {
        timezone: dynamic.timezone,
        monthlySummaryEnabled:
          dynamic.monthlySummaryEnabled ??
          this.appConfig.monthlySummaryEnabled ??
          DEFAULT_MONTHLY_SUMMARY_ENABLED,
        enabled: dynamic.enabled,
      };
    }
    return undefined;
  }

  async startAll(): Promise<void> {
    if (this.stopped) {
      return;
    }
    return this.runSerialized(async () => {
      if (this.stopped || this.started) {
        return;
      }
      this.started = true;

      const fileCandidates =
        this.deploymentProfile === 'public'
          ? []
          : Array.from(this.fileManagedConfigs.values())
              .filter((cfg) => cfg.enabled)
              .sort((a, b) => sourcePriority(a.source) - sourcePriority(b.source));

      const dynamicRecords = this.channelStore.listEnabled();
      const candidateConfigs: ChannelConfig[] = [...fileCandidates];

      for (const record of dynamicRecords) {
        if (this.fileManagedConfigs.has(record.channelId)) {
          this.logger.info(
            {
              channelId: record.channelId,
              fileSource: this.fileManagedConfigs.get(record.channelId)?.source,
            },
            'Skipping dynamic channel because a higher-priority file/legacy configuration exists',
          );
          continue;
        }
        if (record.hibernatedAt != null) {
          this.logger.debug(
            { channelId: record.channelId, hibernatedAt: record.hibernatedAt },
            'Skipping hibernated dynamic channel during startAll',
          );
          continue;
        }
        if (this.guildStore?.getById(record.guildId)?.exitedAt != null) {
          this.logger.debug(
            { channelId: record.channelId, guildId: record.guildId },
            'Skipping dynamic channel belonging to exited guild during startAll',
          );
          continue;
        }
        const resolved = this.resolveDynamicChannelConfig(record);
        if (resolved) {
          candidateConfigs.push(resolved);
        }
      }

      const maxActive = this.getMaxActiveChannels();
      const toStart: ChannelRuntime[] = [];
      for (const cfg of candidateConfigs) {
        if (this.runtimes.size >= maxActive) {
          this.logger.warn(
            {
              channelId: cfg.channelId,
              source: cfg.source,
              maxActiveChannels: maxActive,
            },
            'Skipping channel activation because MAX_ACTIVE_CHANNELS limit has been reached',
          );
          continue;
        }
        try {
          const runtime = this.createRuntime(cfg);
          this.runtimes.set(cfg.channelId, runtime);
          toStart.push(runtime);
        } catch (err) {
          this.logger.error(
            {
              channelId: cfg.channelId,
              source: cfg.source,
              err: err instanceof Error ? err.message : String(err),
            },
            'Failed to initialize channel runtime; continuing with other channels',
          );
        }
      }

      await Promise.allSettled(
        toStart.map((runtime) => runtime.start(this.computeStartupJitterMs())),
      );
    });
  }

  async upsertDynamicChannel(record: DynamicChannelRecord): Promise<ChannelRuntime | null> {
    if (this.stopped) {
      return null;
    }
    return this.runSerialized(async () => {
      if (this.stopped) {
        return null;
      }
      if (this.fileManagedConfigs.has(record.channelId)) {
        this.logger.warn(
          {
            channelId: record.channelId,
            fileSource: this.fileManagedConfigs.get(record.channelId)?.source,
          },
          'Refusing to upsert dynamic channel because it is managed by file or legacy_env config',
        );
        return null;
      }

      if (
        !record.enabled ||
        record.hibernatedAt != null ||
        this.guildStore?.getById(record.guildId)?.exitedAt != null
      ) {
        this.idleSlowdownChannelIds.delete(record.channelId);
        await this.stopAndRemoveRuntime(record.channelId);
        return null;
      }

      const resolved = this.resolveDynamicChannelConfig(record);
      if (!resolved) {
        this.idleSlowdownChannelIds.delete(record.channelId);
        await this.stopAndRemoveRuntime(record.channelId);
        return null;
      }

      const existing = this.runtimes.get(record.channelId);
      const maxActive = this.getMaxActiveChannels();
      if (!existing && this.runtimes.size >= maxActive) {
        this.logger.warn(
          {
            channelId: record.channelId,
            activeChannels: this.runtimes.size,
            maxActiveChannels: maxActive,
          },
          'Cannot activate dynamic channel because MAX_ACTIVE_CHANNELS limit has been reached',
        );
        return null;
      }

      // Build the replacement runtime BEFORE stopping the old one so shared
      // PubgKeyPool ProxyAgents keep refcount > 0 across hot updates.
      const nextRuntime = this.createRuntime(resolved);
      if (existing) {
        await existing.stop();
      }
      this.runtimes.set(resolved.channelId, nextRuntime);

      if (this.started && !this.stopped) {
        await nextRuntime.start(this.computeStartupJitterMs());
      }
      return nextRuntime;
    });
  }

  async disableDynamicChannel(channelId: string): Promise<void> {
    return this.runSerialized(async () => {
      if (this.fileManagedConfigs.has(channelId)) {
        return;
      }
      this.idleSlowdownChannelIds.delete(channelId);
      await this.stopAndRemoveRuntime(channelId);
    });
  }

  async removeDynamicChannel(channelId: string): Promise<void> {
    return this.runSerialized(async () => {
      if (this.fileManagedConfigs.has(channelId)) {
        return;
      }
      this.idleSlowdownChannelIds.delete(channelId);
      await this.stopAndRemoveRuntime(channelId);
    });
  }

  async reloadFileChannels(
    nextFileChannels?: readonly ChannelConfig[],
    nextDefaults?: ChannelDefaultsConfig,
  ): Promise<ReconcileFileChannelsResult> {
    if (this.deploymentProfile === 'public') {
      throw new PublicModeReloadNotSupportedError();
    }
    const targets = nextFileChannels ?? Array.from(this.fileManagedConfigs.values());
    return this.reconcileFileChannels(targets, nextDefaults);
  }

  async reconcileFileChannels(
    nextFileChannels: readonly ChannelConfig[],
    nextDefaults?: ChannelDefaultsConfig,
  ): Promise<ReconcileFileChannelsResult> {
    if (this.deploymentProfile === 'public') {
      throw new PublicModeReloadNotSupportedError();
    }
    return this.runSerialized(async () => {
      const result: ReconcileFileChannelsResult = {
        added: [],
        updated: [],
        removed: [],
        unchanged: [],
        skippedOverCapacity: [],
      };

      if (this.stopped) {
        return result;
      }

      if (nextDefaults !== undefined) {
        this.defaults = nextDefaults;
      }

      const maxActive = this.getMaxActiveChannels();
      const nextFileMap = this.buildFileManagedMap(nextFileChannels);
      const removedFileIds: string[] = [];
      for (const prevId of this.fileManagedConfigs.keys()) {
        if (!nextFileMap.has(prevId)) {
          removedFileIds.push(prevId);
        }
      }

      // 1. Remove file/legacy runtimes that were deleted or disabled in the new snapshot,
      //    and stop dynamic runtimes now shadowed by a disabled file/legacy override.
      for (const [channelId, runtime] of Array.from(this.runtimes.entries())) {
        const nextConfig = nextFileMap.get(channelId);
        const isFileManaged =
          runtime.config.source === 'file' || runtime.config.source === 'legacy_env';
        if (isFileManaged) {
          if (!nextConfig || !nextConfig.enabled) {
            this.runtimes.delete(channelId);
            await runtime.stop();
            result.removed.push(channelId);
          }
          continue;
        }
        if (nextConfig && !nextConfig.enabled) {
          this.runtimes.delete(channelId);
          await runtime.stop();
          result.removed.push(channelId);
        }
      }

      this.fileManagedConfigs = nextFileMap;

      // 2. Add or update enabled file/legacy channels in priority order.
      const enabledNext = Array.from(nextFileMap.values())
        .filter((cfg) => cfg.enabled)
        .sort((a, b) => sourcePriority(a.source) - sourcePriority(b.source));

      for (const nextConfig of enabledNext) {
        const existing = this.runtimes.get(nextConfig.channelId);
        if (existing) {
          if (channelConfigsEqual(existing.config, nextConfig)) {
            result.unchanged.push(nextConfig.channelId);
            continue;
          }
          let nextRuntime: ChannelRuntime;
          try {
            nextRuntime = this.createRuntime(nextConfig);
          } catch (err) {
            this.logger.error(
              {
                channelId: nextConfig.channelId,
                source: nextConfig.source,
                err: err instanceof Error ? err.message : String(err),
              },
              'Failed to create replacement runtime during hot-reload; keeping existing runtime',
            );
            continue;
          }
          await existing.stop();
          this.runtimes.set(nextConfig.channelId, nextRuntime);
          if (this.started && !this.stopped) {
            await nextRuntime.start(this.computeStartupJitterMs());
          }
          result.updated.push(nextConfig.channelId);
          continue;
        }

        if (this.runtimes.size >= maxActive) {
          result.skippedOverCapacity.push(nextConfig.channelId);
          this.logger.warn(
            {
              channelId: nextConfig.channelId,
              source: nextConfig.source,
              maxActiveChannels: maxActive,
            },
            'Skipped file channel during hot-reload because MAX_ACTIVE_CHANNELS limit is reached',
          );
          continue;
        }

        let nextRuntime: ChannelRuntime;
        try {
          nextRuntime = this.createRuntime(nextConfig);
        } catch (err) {
          this.logger.error(
            {
              channelId: nextConfig.channelId,
              source: nextConfig.source,
              err: err instanceof Error ? err.message : String(err),
            },
            'Failed to initialize new channel runtime during hot-reload; continuing with other channels',
          );
          continue;
        }
        this.runtimes.set(nextConfig.channelId, nextRuntime);
        if (this.started && !this.stopped) {
          await nextRuntime.start(this.computeStartupJitterMs());
        }
        result.added.push(nextConfig.channelId);
      }

      // 3. Restore enabled dynamic channels whose file override was completely removed.
      for (const channelId of removedFileIds) {
        if (this.stopped) {
          break;
        }
        if (this.runtimes.has(channelId) || this.fileManagedConfigs.has(channelId)) {
          continue;
        }
        const dynamicRecord = this.channelStore.findByChannelId(channelId);
        if (
          !dynamicRecord ||
          !dynamicRecord.enabled ||
          dynamicRecord.hibernatedAt != null ||
          this.guildStore?.getById(dynamicRecord.guildId)?.exitedAt != null
        ) {
          continue;
        }
        if (this.runtimes.size >= maxActive) {
          this.logger.warn(
            {
              channelId,
              maxActiveChannels: maxActive,
            },
            'Could not restore dynamic channel after file override removal due to MAX_ACTIVE_CHANNELS',
          );
          continue;
        }
        const resolved = this.resolveDynamicChannelConfig(dynamicRecord);
        if (!resolved) {
          continue;
        }
        let restored: ChannelRuntime;
        try {
          restored = this.createRuntime(resolved);
        } catch (err) {
          this.logger.error(
            {
              channelId,
              source: resolved.source,
              err: err instanceof Error ? err.message : String(err),
            },
            'Failed to restore dynamic channel runtime after file override removal; continuing',
          );
          continue;
        }
        this.runtimes.set(channelId, restored);
        if (this.started && !this.stopped) {
          await restored.start(this.computeStartupJitterMs());
        }
        this.logger.info(
          { channelId },
          'Restored enabled dynamic channel after removing file override',
        );
      }

      return result;
    });
  }

  async setSharedPoolPaused(paused: boolean): Promise<number> {
    return this.runSerialized(async () => {
      this.sharedPoolPaused = paused;
      const targets = Array.from(this.runtimes.values()).filter((rt) => rt.useSharedPubgPool);
      await Promise.allSettled(targets.map((rt) => rt.setSharedPoolPaused(paused)));
      return targets.length;
    });
  }

  async reassignChannelsUsingSharedKey(
    fromKeyId: string,
    toKeyId: string | null,
  ): Promise<string[]> {
    return this.runSerialized(async () => {
      if (this.stopped) {
        return [];
      }

      const affectedIds = new Set<string>();
      const dbUsing = this.channelStore.listUsingSharedKey?.(fromKeyId) ?? [];
      for (const rec of dbUsing) {
        affectedIds.add(rec.channelId);
      }
      for (const [channelId, runtime] of this.runtimes.entries()) {
        if (runtime.useSharedPubgPool && runtime.sharedPubgKeyId === fromKeyId) {
          affectedIds.add(channelId);
        }
      }

      if (affectedIds.size === 0) {
        return [];
      }

      if (fromKeyId !== toKeyId) {
        if (this.channelStore.reassignSharedKey) {
          this.channelStore.reassignSharedKey(fromKeyId, toKeyId);
        } else if (this.channelStore.updateChannel) {
          for (const channelId of affectedIds) {
            this.channelStore.updateChannel(channelId, { sharedPubgKeyId: toKeyId });
          }
        }
      }

      const updatedIds: string[] = [];
      for (const channelId of affectedIds) {
        updatedIds.push(channelId);
        if (toKeyId === null) {
          await this.stopAndRemoveRuntime(channelId);
          continue;
        }
        const record = this.channelStore.findByChannelId(channelId);
        if (
          !record ||
          !record.enabled ||
          record.hibernatedAt != null ||
          this.guildStore?.getById(record.guildId)?.exitedAt != null
        ) {
          await this.stopAndRemoveRuntime(channelId);
          continue;
        }
        const effectiveRecord: DynamicChannelRecord = {
          ...record,
          sharedPubgKeyId: toKeyId,
        };
        const resolved = this.resolveDynamicChannelConfig(effectiveRecord);
        if (!resolved) {
          await this.stopAndRemoveRuntime(channelId);
          continue;
        }
        const existing = this.runtimes.get(channelId);
        try {
          const nextRuntime = this.createRuntime(resolved);
          if (existing) {
            await existing.stop();
          }
          this.runtimes.set(channelId, nextRuntime);
          if (this.started && !this.stopped) {
            await nextRuntime.start(0);
          }
        } catch (err) {
          this.logger.error(
            {
              channelId,
              fromKeyId,
              toKeyId,
              err: err instanceof Error ? err.message : String(err),
            },
            'Failed to hot-rebuild channel runtime after shared PUBG key reassignment',
          );
        }
      }

      return updatedIds;
    });
  }

  async runIdleHibernationCheck(nowMsOverride?: number): Promise<IdleHibernationCheckResult> {
    return this.runSerialized(async () => {
      const now = nowMsOverride ?? this.nowMs();
      const nowIso = new Date(now).toISOString();
      const slowdownThresholdMs = this.idleSlowdownDays * MS_PER_DAY;
      const hibernateThresholdMs = this.getIdleHibernateDays() * MS_PER_DAY;

      const result: IdleHibernationCheckResult = {
        checkedCount: 0,
        slowedChannelIds: [],
        hibernatedChannelIds: [],
        restoredChannelIds: [],
      };

      if (this.stopped) {
        return result;
      }

      const enabledDynamic = this.channelStore.listEnabled();
      for (const record of enabledDynamic) {
        if (this.fileManagedConfigs.has(record.channelId)) {
          continue;
        }
        if (record.hibernatedAt != null) {
          this.idleSlowdownChannelIds.delete(record.channelId);
          await this.stopAndRemoveRuntime(record.channelId);
          continue;
        }
        if (this.guildStore?.getById(record.guildId)?.exitedAt != null) {
          this.idleSlowdownChannelIds.delete(record.channelId);
          await this.stopAndRemoveRuntime(record.channelId);
          continue;
        }

        result.checkedCount += 1;

        const candidates = [
          parseOptionalIsoMs(record.lastMatchAt),
          parseOptionalIsoMs(record.lastCommandAt),
          parseOptionalIsoMs(record.createdAt),
        ].filter((ts) => Number.isFinite(ts));
        const lastActivityMs = candidates.length > 0 ? Math.max(...candidates) : now;
        const idleMs = Math.max(0, now - lastActivityMs);

        if (idleMs >= hibernateThresholdMs) {
          if (this.channelStore.setHibernated) {
            this.channelStore.setHibernated(record.channelId, nowIso);
          } else {
            this.channelStore.updateChannel?.(record.channelId, { hibernatedAt: nowIso });
          }
          this.idleSlowdownChannelIds.delete(record.channelId);
          await this.stopAndRemoveRuntime(record.channelId);
          result.hibernatedChannelIds.push(record.channelId);
          this.logger.info(
            {
              channelId: record.channelId,
              idleDays: Math.floor(idleMs / MS_PER_DAY),
              hibernatedAt: nowIso,
            },
            'Auto-hibernated inactive dynamic channel and released runtime slot',
          );
          continue;
        }

        if (idleMs >= slowdownThresholdMs) {
          const alreadySlowed = this.idleSlowdownChannelIds.has(record.channelId);
          if (!alreadySlowed) {
            this.idleSlowdownChannelIds.add(record.channelId);
            const existing = this.runtimes.get(record.channelId);
            if (existing) {
              const resolved = this.resolveDynamicChannelConfig(record);
              if (resolved) {
                const nextRuntime = this.createRuntime(resolved);
                await existing.stop();
                this.runtimes.set(record.channelId, nextRuntime);
                if (this.started && !this.stopped) {
                  await nextRuntime.start(0);
                }
              }
            }
            result.slowedChannelIds.push(record.channelId);
          }
          continue;
        }

        if (this.idleSlowdownChannelIds.delete(record.channelId)) {
          const existing = this.runtimes.get(record.channelId);
          if (existing) {
            const resolved = this.resolveDynamicChannelConfig(record);
            if (resolved) {
              const nextRuntime = this.createRuntime(resolved);
              await existing.stop();
              this.runtimes.set(record.channelId, nextRuntime);
              if (this.started && !this.stopped) {
                await nextRuntime.start(0);
              }
            }
          }
          result.restoredChannelIds.push(record.channelId);
        }
      }

      return result;
    });
  }

  async wakeChannel(channelId: string): Promise<ChannelRuntime | null> {
    if (this.stopped) {
      return null;
    }
    return this.runSerialized(async () => {
      if (this.stopped) {
        return null;
      }

      if (this.fileManagedConfigs.has(channelId)) {
        return this.runtimes.get(channelId) ?? null;
      }

      const record = this.channelStore.findByChannelId(channelId);
      if (!record || !record.enabled) {
        return null;
      }
      if (this.guildStore?.getById(record.guildId)?.exitedAt != null) {
        return null;
      }

      const existing = this.runtimes.get(channelId);
      const wasSlowed = this.idleSlowdownChannelIds.has(channelId);
      const nowIso = new Date(this.nowMs()).toISOString();

      if (existing && !wasSlowed) {
        if (this.channelStore.setHibernated) {
          this.channelStore.setHibernated(channelId, null);
        } else {
          this.channelStore.updateChannel?.(channelId, { hibernatedAt: null });
        }
        this.channelStore.updateActivityTimestamps?.(channelId, { lastCommandAt: nowIso });
        return existing;
      }

      const maxActive = this.getMaxActiveChannels();
      if (!existing && this.runtimes.size >= maxActive) {
        this.logger.warn(
          { channelId, activeChannels: this.runtimes.size, maxActiveChannels: maxActive },
          'Cannot wake channel because MAX_ACTIVE_CHANNELS limit has been reached',
        );
        return null;
      }

      const wokeRecord: DynamicChannelRecord = {
        ...record,
        hibernatedAt: null,
        lastCommandAt: nowIso,
      };
      if (wasSlowed) {
        this.idleSlowdownChannelIds.delete(channelId);
      }
      const resolved = this.resolveDynamicChannelConfig(wokeRecord);
      if (!resolved) {
        if (wasSlowed) {
          this.idleSlowdownChannelIds.add(channelId);
        }
        return null;
      }

      const nextRuntime = this.createRuntime(resolved);
      if (existing) {
        await existing.stop();
      }
      this.runtimes.set(channelId, nextRuntime);
      if (this.channelStore.setHibernated) {
        this.channelStore.setHibernated(channelId, null);
      } else {
        this.channelStore.updateChannel?.(channelId, { hibernatedAt: null });
      }
      this.channelStore.updateActivityTimestamps?.(channelId, { lastCommandAt: nowIso });
      if (this.started && !this.stopped) {
        await nextRuntime.start(0);
      }
      this.logger.info({ channelId }, 'Hot-woke dynamic channel runtime');
      return nextRuntime;
    });
  }

  async stopGuildChannels(guildId: string): Promise<number> {
    return this.runSerialized(async () => {
      const targetIds = new Set<string>();
      for (const [channelId, runtime] of this.runtimes.entries()) {
        if (runtime.config.guildId === guildId) {
          targetIds.add(channelId);
        }
      }
      const dbChannels = this.channelStore.listByGuildId?.(guildId) ?? [];
      for (const rec of dbChannels) {
        targetIds.add(rec.channelId);
      }

      let stoppedCount = 0;
      for (const channelId of targetIds) {
        this.idleSlowdownChannelIds.delete(channelId);
        if (this.runtimes.has(channelId)) {
          await this.stopAndRemoveRuntime(channelId);
          stoppedCount += 1;
        }
      }
      return stoppedCount;
    });
  }

  async stopDeletedChannel(channelId: string): Promise<boolean> {
    return this.runSerialized(async () => {
      this.idleSlowdownChannelIds.delete(channelId);
      if (!this.runtimes.has(channelId)) {
        return false;
      }
      await this.stopAndRemoveRuntime(channelId);
      return true;
    });
  }

  resetChannelHealth(channelId: string): boolean {
    const runtime = this.runtimes.get(channelId);
    if (!runtime) {
      return false;
    }
    runtime.resetHealth();
    return true;
  }

  recordCommandActivity(channelId: string): void {
    this.idleSlowdownChannelIds.delete(channelId);
    const nowIso = new Date(this.nowMs()).toISOString();
    try {
      this.channelStore.updateActivityTimestamps?.(channelId, { lastCommandAt: nowIso });
    } catch (err) {
      this.logger.warn(
        { channelId, err: err instanceof Error ? err.message : String(err) },
        'Failed to persist channels.last_command_at',
      );
    }
  }

  getChannelStatusSummary(): ChannelStatusSummary {
    const summary: ChannelStatusSummary = {
      total: 0,
      running: 0,
      paused: 0,
      authError: 0,
      kookError: 0,
      hibernated: 0,
      exited: 0,
      sharedPool: 0,
      byok: 0,
      activeChannels: this.runtimes.size,
      maxActiveChannels: this.getMaxActiveChannels(),
    };

    const seen = new Set<string>();
    const addStatus = (status: DerivedChannelStatus, useSharedPool: boolean): void => {
      summary.total += 1;
      if (useSharedPool) {
        summary.sharedPool += 1;
      } else {
        summary.byok += 1;
      }
      switch (status) {
        case 'running':
          summary.running += 1;
          break;
        case 'paused':
          summary.paused += 1;
          break;
        case 'auth_error':
          summary.authError += 1;
          break;
        case 'kook_error':
          summary.kookError += 1;
          break;
        case 'hibernated':
          summary.hibernated += 1;
          break;
        case 'exited':
          summary.exited += 1;
          break;
      }
    };

    if (this.deploymentProfile !== 'public') {
      for (const cfg of this.fileManagedConfigs.values()) {
        seen.add(cfg.channelId);
        const rt = this.runtimes.get(cfg.channelId) ?? null;
        const guild = cfg.guildId ? this.guildStore?.getById(cfg.guildId) : null;
        addStatus(
          deriveChannelStatus({ enabled: cfg.enabled, hibernatedAt: null }, rt, guild),
          cfg.useSharedPubgPool ?? false,
        );
      }
    }

    const dbChannels = this.channelStore.listAll?.() ?? this.channelStore.listEnabled();
    for (const rec of dbChannels) {
      if (seen.has(rec.channelId)) {
        continue;
      }
      seen.add(rec.channelId);
      const rt = this.runtimes.get(rec.channelId) ?? null;
      const guild = this.guildStore?.getById(rec.guildId) ?? null;
      addStatus(deriveChannelStatus(rec, rt, guild), rec.useSharedPubgPool);
    }

    for (const [channelId, rt] of this.runtimes.entries()) {
      if (seen.has(channelId)) {
        continue;
      }
      seen.add(channelId);
      const guild = rt.config.guildId ? this.guildStore?.getById(rt.config.guildId) : null;
      addStatus(
        deriveChannelStatus({ enabled: rt.config.enabled, hibernatedAt: null }, rt, guild),
        rt.useSharedPubgPool,
      );
    }

    return summary;
  }

  getGlobalHealthSummary(): GlobalHealthSummary {
    const channels = Array.from(this.runtimes.values()).map((rt) => rt.getHealthSnapshot());
    const totalTrackedPlayers = channels.reduce((sum, ch) => sum + ch.activePlayers, 0);
    return {
      activeChannels: channels.length,
      maxActiveChannels: this.getMaxActiveChannels(),
      totalTrackedPlayers,
      channels,
    };
  }

  async stopAll(): Promise<void> {
    this.stopped = true;
    await this.runSerialized(async () => {
      const activeRuntimes = Array.from(this.runtimes.values());
      this.runtimes.clear();
      this.idleSlowdownChannelIds.clear();
      this.lastRecordedMatchMs.clear();
      await Promise.allSettled(activeRuntimes.map((runtime) => runtime.stop()));
    });
  }

  private recordMatchActivity(channelId: string, finishedAtIso: string): void {
    const finishedMs = Date.parse(finishedAtIso);
    if (!Number.isFinite(finishedMs)) {
      return;
    }
    const prev = this.lastRecordedMatchMs.get(channelId);
    if (prev === undefined) {
      const record = this.channelStore.findByChannelId(channelId);
      const dbPrev = parseOptionalIsoMs(record?.lastMatchAt);
      if (Number.isFinite(dbPrev) && finishedMs <= dbPrev) {
        this.lastRecordedMatchMs.set(channelId, dbPrev);
        return;
      }
    } else if (finishedMs <= prev) {
      return;
    }
    this.lastRecordedMatchMs.set(channelId, finishedMs);
    this.idleSlowdownChannelIds.delete(channelId);
    try {
      this.channelStore.updateActivityTimestamps?.(channelId, { lastMatchAt: finishedAtIso });
    } catch (err) {
      this.logger.warn(
        { channelId, err: err instanceof Error ? err.message : String(err) },
        'Failed to persist channels.last_match_at',
      );
    }
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.mutationChain.then(fn, fn);
    this.mutationChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private buildFileManagedMap(configs: readonly ChannelConfig[]): Map<string, ChannelConfig> {
    const map = new Map<string, ChannelConfig>();
    const processedMatchDays =
      this.appConfig.retention?.processedMatchDays ?? DEFAULT_RETENTION_CONFIG.processedMatchDays;
    for (const cfg of configs) {
      const existing = map.get(cfg.channelId);
      if (!existing || sourcePriority(cfg.source) < sourcePriority(existing.source)) {
        map.set(cfg.channelId, cloneChannelConfig(cfg));
      }
    }
    for (const cfg of map.values()) {
      const warning = checkMaxMatchAgeAgainstRetention(
        cfg.maxMatchAgeMinutes,
        processedMatchDays,
        cfg.channelId,
      );
      if (warning) {
        this.logger.warn({ channelId: cfg.channelId }, warning);
      }
    }
    return map;
  }

  private computeStartupJitterMs(): number {
    if (!this.runPollersImmediatelyOnStart || this.maxStartupJitterMs <= 0) {
      return 0;
    }
    return this.maxStartupJitterMs;
  }

  private async stopAndRemoveRuntime(channelId: string): Promise<void> {
    const existing = this.runtimes.get(channelId);
    if (!existing) {
      return;
    }
    this.runtimes.delete(channelId);
    await existing.stop();
  }

  private createRuntime(config: ChannelConfig): ChannelRuntime {
    return new ChannelRuntime({
      db: this.db,
      config: cloneChannelConfig(config),
      pubgKeyPool: this.pubgKeyPool,
      matchCache: this.matchCache,
      telemetrySemaphore: this.telemetrySemaphore,
      cardRenderer: this.cardRenderer,
      kookClient: this.kookClient,
      ...(this.assetUrlCache ? { assetUrlCache: this.assetUrlCache } : {}),
      ...(this.quotaGuard ? { quotaGuard: this.quotaGuard } : {}),
      ...(this.sharedPubgKeyManager ? { sharedPubgKeyManager: this.sharedPubgKeyManager } : {}),
      sharedPoolPaused: this.sharedPoolPaused,
      isSharedPoolPaused: () => this.sharedPoolPaused,
      onMatchRecorded: (finishedAtIso) => this.recordMatchActivity(config.channelId, finishedAtIso),
      ...(this.onSharedKeyAuthError ? { onSharedKeyAuthError: this.onSharedKeyAuthError } : {}),
      matchCacheRetentionDays:
        this.appConfig.retention?.matchCacheDays ?? DEFAULT_RETENTION_CONFIG.matchCacheDays,
      monthlySummaryHour: this.appConfig.monthlySummaryHour ?? DEFAULT_MONTHLY_SUMMARY_HOUR,
      ...(this.monthlyInitialJitterMs !== undefined
        ? { monthlyInitialJitterMs: this.monthlyInitialJitterMs }
        : {}),
      ...(this.monthlyCheckIntervalMs !== undefined
        ? { monthlyCheckIntervalMs: this.monthlyCheckIntervalMs }
        : {}),
      logger: this.logger,
      nowMs: this.nowMs,
      runImmediatelyOnStart: this.runPollersImmediatelyOnStart,
      ...(this.llmFetchImpl ? { llmFetchImpl: this.llmFetchImpl } : {}),
      ...(this.llmLookupImpl ? { llmLookupImpl: this.llmLookupImpl } : {}),
      ...(this.onAuthErrorAlert ? { onAuthErrorAlert: this.onAuthErrorAlert } : {}),
      ...(this.onKookError ? { onKookError: this.onKookError } : {}),
    });
  }

  private resolveDynamicChannelConfig(record: DynamicChannelRecord): ChannelConfig | null {
    const ageWarning = checkMaxMatchAgeAgainstRetention(
      record.maxMatchAgeMinutes,
      this.appConfig.retention?.processedMatchDays ?? DEFAULT_RETENTION_CONFIG.processedMatchDays,
      record.channelId,
    );
    if (ageWarning) {
      this.logger.warn({ channelId: record.channelId }, ageWarning);
    }

    let pubgApiKey = '';
    let sharedPubgKeyId: string | null = record.sharedPubgKeyId ?? null;

    if (record.useSharedPubgPool) {
      if (this.sharedPubgKeyManager) {
        const assigned = this.sharedPubgKeyManager.assignKeyForChannel(
          record.channelId,
          record.sharedPubgKeyId ?? null,
        );
        if (!assigned) {
          this.logger.warn(
            { channelId: record.channelId },
            'Shared-pool channel has no assignable healthy shared PUBG key; skipping activation',
          );
          return null;
        }
        sharedPubgKeyId = assigned.id;
        if (assigned.id !== record.sharedPubgKeyId) {
          try {
            this.channelStore.updateChannel?.(record.channelId, { sharedPubgKeyId: assigned.id });
          } catch (err) {
            this.logger.warn(
              { channelId: record.channelId, err: err instanceof Error ? err.message : String(err) },
              'Failed to persist assigned shared PUBG key ID',
            );
          }
        }
      } else {
        const fallbackKey = record.pubgApiKey?.trim();
        if (!fallbackKey) {
          this.logger.warn(
            { channelId: record.channelId },
            'Shared-pool channel requires sharedPubgKeyManager or explicit pubgApiKey; skipping',
          );
          return null;
        }
        pubgApiKey = fallbackKey;
      }
    } else if (record.useDefaultPubgKey) {
      if (!this.appConfig.dynamicAllowDefaultPubgKey) {
        this.logger.warn(
          { channelId: record.channelId },
          'Dynamic channel requests host default PUBG key, but DYNAMIC_ALLOW_DEFAULT_PUBG_KEY is false; skipping',
        );
        return null;
      }
      const defaultKey = this.defaults.pubgApiKey?.trim() || this.appConfig.pubgApiKey?.trim();
      if (!defaultKey) {
        this.logger.warn(
          { channelId: record.channelId },
          'Dynamic channel requests host default PUBG key, but none is configured; skipping',
        );
        return null;
      }
      pubgApiKey = defaultKey;
    } else {
      const ownKey = record.pubgApiKey?.trim();
      if (!ownKey) {
        this.logger.warn(
          { channelId: record.channelId },
          'Dynamic channel has no PUBG API key configured; skipping',
        );
        return null;
      }
      pubgApiKey = ownKey;
    }

    // Enforce shared_trial hard boundaries (§6.1)
    const isSharedTrial = record.tier === 'shared_trial';
    const basePollIntervalSec = isSharedTrial
      ? Math.max(SHARED_TRIAL_MIN_POLL_INTERVAL_SEC, record.pollIntervalSec)
      : record.pollIntervalSec;
    const pollMultiplier = this.idleSlowdownChannelIds.has(record.channelId) ? 2 : 1;
    const pollIntervalSec = basePollIntervalSec * pollMultiplier;
    const maxAutoWatch = isSharedTrial
      ? Math.min(SHARED_TRIAL_MAX_AUTO_WATCH, record.maxAutoWatch)
      : record.maxAutoWatch;

    // Dynamic channels inherit PUBG_HTTP_PROXY when column is NULL, never into LLM.
    const pubgHttpProxy =
      record.pubgHttpProxy === null
        ? (this.appConfig.pubgHttpProxy ?? this.defaults.pubgHttpProxy)
        : record.pubgHttpProxy.trim() || undefined;

    // pollSchedule: null inherits defaults.pollSchedule; [] explicitly disables schedule (fixed interval).
    const basePollSchedule =
      record.pollSchedule === null
        ? this.defaults.pollSchedule
        : record.pollSchedule;
    const pollSchedule = scalePollSchedule(basePollSchedule, pollMultiplier);

    let adviceMode = record.adviceMode;
    let llm: ChannelLlmConfig | undefined;

    if (adviceMode === 'llm') {
      if (record.useDefaultLlm) {
        if (!this.appConfig.dynamicAllowDefaultLlm) {
          this.logger.warn(
            { channelId: record.channelId },
            'Dynamic channel requests host default LLM, but DYNAMIC_ALLOW_DEFAULT_LLM is false; degrading to rules',
          );
          adviceMode = 'rules';
        } else {
          const baseLlm = this.appConfig.llm ?? this.defaults.llm;
          if (!baseLlm?.baseUrl || !baseLlm.apiKey || !baseLlm.model) {
            this.logger.warn(
              { channelId: record.channelId },
              'Dynamic channel requests host default LLM, but host default LLM is incomplete; degrading to rules',
            );
            adviceMode = 'rules';
          } else {
            llm = {
              baseUrl: baseLlm.baseUrl,
              apiKey: baseLlm.apiKey,
              model: baseLlm.model,
              scope: record.llmScope ?? baseLlm.scope ?? 'both',
              style: record.llmStyle ?? baseLlm.style ?? 'balanced',
              timeoutMs: record.llmTimeoutMs ?? baseLlm.timeoutMs ?? 15_000,
              maxRetries: record.llmMaxRetries ?? baseLlm.maxRetries ?? 1,
              // Security invariant: only migrated or super-admin-approved dynamic channels may allow private LLM URLs; never inherit PUBG proxy.
              allowPrivateUrl: record.allowPrivateLlmUrl === true,
              ...(record.llmExtraPrompt
                ? { extraPrompt: record.llmExtraPrompt }
                : baseLlm.extraPrompt
                  ? { extraPrompt: baseLlm.extraPrompt }
                  : {}),
            };
          }
        }
      } else if (record.llmBaseUrl && record.llmApiKey && record.llmModel) {
        llm = {
          baseUrl: record.llmBaseUrl,
          apiKey: record.llmApiKey,
          model: record.llmModel,
          scope: record.llmScope,
          style: record.llmStyle,
          timeoutMs: record.llmTimeoutMs,
          maxRetries: record.llmMaxRetries,
          // Security invariant: enforce SSRF guard unless DB row explicitly sets allow_private_llm_url = 1; never inherit PUBG proxy.
          allowPrivateUrl: record.allowPrivateLlmUrl === true,
          ...(record.llmExtraPrompt ? { extraPrompt: record.llmExtraPrompt } : {}),
        };
      } else {
        this.logger.warn(
          { channelId: record.channelId },
          'Dynamic channel has adviceMode="llm" with incomplete LLM settings; degrading to rules',
        );
        adviceMode = 'rules';
      }
    }

    return {
      channelId: record.channelId,
      guildId: record.guildId,
      ...(record.channelName ? { name: record.channelName } : {}),
      source: 'dynamic',
      enabled: record.enabled,
      interactionMode: record.interactionMode,
      pubgPlatform: record.pubgPlatform,
      pubgApiKey,
      pubgRateLimitRpm: record.pubgRateLimitRpm,
      ...(pubgHttpProxy !== undefined ? { pubgHttpProxy } : {}),
      adminKookIds: dedupeAdminIdsWithOwner(record.adminKookIds, record.ownerKookId),
      pollIntervalSec,
      pollSchedule,
      pollActiveIdleMinutes: record.pollActiveIdleMinutes,
      maxMatchAgeMinutes: record.maxMatchAgeMinutes,
      includeIbr: record.includeIbr,
      includeArcade: record.includeArcade,
      includeCustom: record.includeCustom,
      dailySummaryEnabled: record.dailySummaryEnabled,
      monthlySummaryEnabled:
        record.monthlySummaryEnabled ??
        this.appConfig.monthlySummaryEnabled ??
        DEFAULT_MONTHLY_SUMMARY_ENABLED,
      tier: record.tier,
      sizeTier: record.sizeTier,
      maxAutoWatch,
      useSharedPubgPool: record.useSharedPubgPool,
      sharedPubgKeyId,
      dailyMsgCap: record.dailyMsgCap,
      timezone: record.timezone,
      adviceMode,
      ...(llm !== undefined ? { llm } : {}),
      seedPlayers: [],
    };
  }
}
