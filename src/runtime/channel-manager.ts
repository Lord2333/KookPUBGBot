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
  type PollScheduleEntry,
} from '../config/env.js';
import type { KookRestClient } from '../kook/rest-client.js';
import type { TelemetrySemaphore } from '../pipeline/telemetry-semaphore.js';
import type { PubgKeyPool } from '../pubg/key-pool.js';
import type { PubgReadCache } from '../pubg/match-cache.js';
import type { PlaywrightCardRenderer } from '../render/card-renderer.js';
import type { SafeDnsLookupFn } from '../security/ssrf-guard.js';
import type { ChannelStore, DynamicChannelRecord } from '../storage/channel-store.js';
import type { ChannelRetentionPolicy } from '../storage/data-retention.js';
import {
  ChannelRuntime,
  type ChannelHealthSnapshot,
  type ChannelRuntimeLogger,
  type ChannelRuntimeOptions,
} from './channel-runtime.js';

export interface ReconcileFileChannelsResult {
  added: string[];
  updated: string[];
  removed: string[];
  unchanged: string[];
  skippedOverCapacity: string[];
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
  channelStore: Pick<ChannelStore, 'listEnabled' | 'findByChannelId'>;
  pubgKeyPool: Pick<PubgKeyPool, 'acquireClient'>;
  matchCache: Pick<PubgReadCache, 'getOrFetchMatch' | 'getOrExtractTelemetry'>;
  telemetrySemaphore: Pick<TelemetrySemaphore, 'run'>;
  cardRenderer: Pick<
    PlaywrightCardRenderer,
    'render' | 'renderDailySummary' | 'renderMonthlySummary'
  >;
  kookClient: Pick<KookRestClient, 'uploadAsset' | 'sendChannelImage' | 'sendChannelMessage'>;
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
}

const DEFAULT_MAX_STARTUP_JITTER_MS = 15_000;

const NOOP_LOGGER: ChannelRuntimeLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

function clonePollSchedule(entries: readonly PollScheduleEntry[]): PollScheduleEntry[] {
  return entries.map((entry) => ({ cron: entry.cron, intervalSec: entry.intervalSec }));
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
 * Orchestrates all active ChannelRuntime instances across `file`, `legacy_env`,
 * and `dynamic` sources with deterministic priority (`file > legacy_env > dynamic`),
 * uniform `MAX_ACTIVE_CHANNELS` enforcement, startup jitter, and safe hot-reload.
 */
export class ChannelManager {
  private readonly db: DatabaseSync;
  private readonly appConfig: AppConfig;
  private defaults: ChannelDefaultsConfig;
  private readonly channelStore: ChannelManagerOptions['channelStore'];
  private readonly pubgKeyPool: ChannelManagerOptions['pubgKeyPool'];
  private readonly matchCache: ChannelManagerOptions['matchCache'];
  private readonly telemetrySemaphore: ChannelManagerOptions['telemetrySemaphore'];
  private readonly cardRenderer: ChannelManagerOptions['cardRenderer'];
  private readonly kookClient: ChannelManagerOptions['kookClient'];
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

  private fileManagedConfigs = new Map<string, ChannelConfig>();
  private readonly runtimes = new Map<string, ChannelRuntime>();
  private started = false;
  private stopped = false;
  private mutationChain: Promise<void> = Promise.resolve();

  constructor(options: ChannelManagerOptions) {
    this.db = options.db;
    this.appConfig = options.appConfig;
    this.defaults = options.defaults;
    this.channelStore = options.channelStore;
    this.pubgKeyPool = options.pubgKeyPool;
    this.matchCache = options.matchCache;
    this.telemetrySemaphore = options.telemetrySemaphore;
    this.cardRenderer = options.cardRenderer;
    this.kookClient = options.kookClient;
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

    this.fileManagedConfigs = this.buildFileManagedMap(options.fileChannels);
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
    return this.appConfig.maxActiveChannels;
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

      const fileCandidates = Array.from(this.fileManagedConfigs.values())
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
        const resolved = this.resolveDynamicChannelConfig(record);
        if (resolved) {
          candidateConfigs.push(resolved);
        }
      }

      const toStart: ChannelRuntime[] = [];
      for (const cfg of candidateConfigs) {
        if (this.runtimes.size >= this.appConfig.maxActiveChannels) {
          this.logger.warn(
            {
              channelId: cfg.channelId,
              source: cfg.source,
              maxActiveChannels: this.appConfig.maxActiveChannels,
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

      if (!record.enabled) {
        await this.stopAndRemoveRuntime(record.channelId);
        return null;
      }

      const resolved = this.resolveDynamicChannelConfig(record);
      if (!resolved) {
        return null;
      }

      const existing = this.runtimes.get(record.channelId);
      if (!existing && this.runtimes.size >= this.appConfig.maxActiveChannels) {
        this.logger.warn(
          {
            channelId: record.channelId,
            activeChannels: this.runtimes.size,
            maxActiveChannels: this.appConfig.maxActiveChannels,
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
      await this.stopAndRemoveRuntime(channelId);
    });
  }

  async removeDynamicChannel(channelId: string): Promise<void> {
    return this.runSerialized(async () => {
      if (this.fileManagedConfigs.has(channelId)) {
        return;
      }
      await this.stopAndRemoveRuntime(channelId);
    });
  }

  async reconcileFileChannels(
    nextFileChannels: readonly ChannelConfig[],
    nextDefaults?: ChannelDefaultsConfig,
  ): Promise<ReconcileFileChannelsResult> {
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

        if (this.runtimes.size >= this.appConfig.maxActiveChannels) {
          result.skippedOverCapacity.push(nextConfig.channelId);
          this.logger.warn(
            {
              channelId: nextConfig.channelId,
              source: nextConfig.source,
              maxActiveChannels: this.appConfig.maxActiveChannels,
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
        if (!dynamicRecord || !dynamicRecord.enabled) {
          continue;
        }
        if (this.runtimes.size >= this.appConfig.maxActiveChannels) {
          this.logger.warn(
            {
              channelId,
              maxActiveChannels: this.appConfig.maxActiveChannels,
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

  getGlobalHealthSummary(): GlobalHealthSummary {
    const channels = Array.from(this.runtimes.values()).map((rt) => rt.getHealthSnapshot());
    const totalTrackedPlayers = channels.reduce((sum, ch) => sum + ch.activePlayers, 0);
    return {
      activeChannels: channels.length,
      maxActiveChannels: this.appConfig.maxActiveChannels,
      totalTrackedPlayers,
      channels,
    };
  }

  async stopAll(): Promise<void> {
    this.stopped = true;
    await this.runSerialized(async () => {
      const activeRuntimes = Array.from(this.runtimes.values());
      this.runtimes.clear();
      await Promise.allSettled(activeRuntimes.map((runtime) => runtime.stop()));
    });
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

    let pubgApiKey: string | undefined;
    if (record.useDefaultPubgKey) {
      if (!this.appConfig.dynamicAllowDefaultPubgKey) {
        this.logger.warn(
          { channelId: record.channelId },
          'Dynamic channel requests host default PUBG key, but DYNAMIC_ALLOW_DEFAULT_PUBG_KEY is false; skipping',
        );
        return null;
      }
      pubgApiKey = this.defaults.pubgApiKey?.trim() || this.appConfig.pubgApiKey?.trim();
      if (!pubgApiKey) {
        this.logger.warn(
          { channelId: record.channelId },
          'Dynamic channel requests host default PUBG key, but none is configured; skipping',
        );
        return null;
      }
    } else {
      pubgApiKey = record.pubgApiKey?.trim();
      if (!pubgApiKey) {
        this.logger.warn(
          { channelId: record.channelId },
          'Dynamic channel has no PUBG API key configured; skipping',
        );
        return null;
      }
    }

    // Dynamic channels inherit PUBG_HTTP_PROXY when column is NULL, never into LLM.
    const pubgHttpProxy =
      record.pubgHttpProxy === null
        ? (this.appConfig.pubgHttpProxy ?? this.defaults.pubgHttpProxy)
        : record.pubgHttpProxy.trim() || undefined;

    // pollSchedule: null inherits defaults.pollSchedule; [] explicitly disables schedule (fixed interval).
    const pollSchedule =
      record.pollSchedule === null
        ? clonePollSchedule(this.defaults.pollSchedule)
        : clonePollSchedule(record.pollSchedule);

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
              // Security invariant: dynamic channels never allow private URLs or proxy overrides for LLM.
              allowPrivateUrl: false,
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
          // Security invariant: dynamic channels always enforce SSRF guard and never inherit PUBG proxy.
          allowPrivateUrl: false,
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
      pollIntervalSec: record.pollIntervalSec,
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
      timezone: record.timezone,
      adviceMode,
      ...(llm !== undefined ? { llm } : {}),
      seedPlayers: [],
    };
  }
}
