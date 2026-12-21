import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import pino from 'pino';
import { createDailySummaryReviewProvider } from './advice/daily-summary-provider.js';
import type { DailySummaryReviewProvider } from './advice/daily-summary-types.js';
import { createAdviceProvider } from './advice/factory.js';
import { OpenAiCompatLlmClient } from './advice/llm-client.js';
import type { AdviceLogger, AdviceProvider } from './advice/types.js';
import {
  loadConfig,
  type AppConfig,
  type LlmScope,
  type LlmStyle,
  type PubgPlatform,
  type SeedPlayerInput,
} from './config/env.js';
import {
  formatScheduleStatusSummary,
  formatTimestamp,
  KookCommandHandler,
} from './kook/command-handler.js';
import { KookRestClient } from './kook/rest-client.js';
import {
  KookWsClient,
  type KookWsClientOptions,
  type LoggerLike,
  type TimerOverrides,
  type WsLike,
} from './kook/ws-client.js';
import { DailySummaryService } from './pipeline/daily-summary.js';
import { MatchProcessor, type PipelineLogger } from './pipeline/match-processor.js';
import { MatchPoller, type PollScheduleStatus } from './pipeline/poller.js';
import { PubgClient, PubgNotFoundError } from './pubg/client.js';
import type { PubgPlayerSummary } from './pubg/types.js';
import { PlaywrightCardRenderer } from './render/card-renderer.js';
import { DailyStatsStore } from './storage/daily-stats-store.js';
import { openDatabase } from './storage/db.js';
import { LlmSettingsStore } from './storage/llm-settings-store.js';
import { MatchStore } from './storage/match-store.js';
import {
  RosterStore,
  type ResolvedSeedPlayer,
  type TrackedPlayer,
} from './storage/roster-store.js';
import { UpdateChecker, type UpdateCheckerFetch } from './version/update-checker.js';
import { formatDisplayVersion, readLocalVersion } from './version/version.js';

export type AppLogger = LoggerLike & PipelineLogger & AdviceLogger;

export type AppPubgClient = Pick<
  PubgClient,
  'fetchPlayersByNames' | 'fetchPlayersByIds' | 'fetchMatch' | 'openTelemetryStream'
> & {
  checkApiStatus?: PubgClient['checkApiStatus'];
  close?: () => Promise<void>;
};

export type AppLlmClient = Pick<OpenAiCompatLlmClient, 'completeJson'> & {
  close?: () => Promise<void>;
};

export type AppKookRestClient = Pick<
  KookRestClient,
  'uploadAsset' | 'sendChannelImage' | 'sendChannelMessage' | 'getGatewayUrl'
>;

export type AppCardRenderer = Pick<
  PlaywrightCardRenderer,
  'render' | 'renderDailySummary' | 'close'
>;

export type AppKookWsClient = Pick<KookWsClient, 'start' | 'stop'>;

export interface AppOverrides {
  db?: DatabaseSync;
  logger?: AppLogger;
  pubgClient?: AppPubgClient;
  llmClient?: AppLlmClient;
  kookClient?: AppKookRestClient;
  cardRenderer?: AppCardRenderer;
  adviceProvider?: AdviceProvider;
  dailySummaryReviewProvider?: DailySummaryReviewProvider;
  createWebSocket?: (url: string) => WsLike;
  wsTimers?: TimerOverrides;
  createKookWsClient?: (options: KookWsClientOptions) => AppKookWsClient;
  nowMs?: () => number;
  runPollerImmediatelyOnStart?: boolean;
  updateCheckFetch?: UpdateCheckerFetch;
  currentVersion?: string;
}

export interface BotApp {
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface StartupOnlineNoticeInput {
  version: string;
  interactionMode: AppConfig['interactionMode'];
  pubgPlatform: AppConfig['pubgPlatform'];
  activePlayers: number;
  includeIbr: boolean;
  scheduleStatus: PollScheduleStatus;
  startedAtIso: string;
  timezone: string;
  adviceMode?: AppConfig['adviceMode'];
  llm?: {
    model: string;
    scope: LlmScope;
    style: LlmStyle;
  };
}

export function buildStartupOnlineMessage(input: StartupOnlineNoticeInput): string {
  const modeDesc =
    input.interactionMode === 'interactive'
      ? '`interactive`（频道交互 + 自动推送）'
      : '`push_only`（纯自动推送）';
  const startedText = formatTimestamp(input.startedAtIso, input.timezone);
  const lines = [
    `**🚀 KookPUBGBot 已上线运行** \`${formatDisplayVersion(input.version)}\``,
    '---',
    `- **运行模式**：${modeDesc}`,
    `- **默认平台**：\`${input.pubgPlatform}\``,
    `- **监控玩家**：${input.activePlayers} 人`,
    `- **检测频率**：${formatScheduleStatusSummary(input.scheduleStatus)}`,
    `- **激战模式 (IBR)**：${input.includeIbr ? '已开启' : '已关闭'}`,
    ...(input.adviceMode === 'llm' && input.llm
      ? [
          `- **AI 复盘**：\`${input.llm.model}\`（范围 \`${input.llm.scope}\` · 风格 \`${input.llm.style}\`）`,
        ]
      : []),
    `- **上线时间**：\`${startedText}\``,
  ];

  if (input.interactionMode === 'interactive') {
    lines.push(
      '> 开打可发送 `!pubg start` 立即切换高频检测，发送 `!pubg status` 查看实时状态与延迟，`!pubg help` 查看全部指令。',
    );
  }

  return lines.join('\n');
}

interface NormalizedSeedPlayer {
  pubgName: string;
  platform: PubgPlatform;
  displayName: string | null;
}

interface SeedResolutionResult {
  resolved: ResolvedSeedPlayer[];
  matchIdsByAccountId: Map<string, string[]>;
  hadTransientError: boolean;
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function normalizeSeedPlayers(
  seedPlayers: SeedPlayerInput[],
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

async function resolveSeedPlayers(
  seedPlayers: SeedPlayerInput[],
  defaultPlatform: PubgPlatform,
  rosterStore: RosterStore,
  pubgClient: Pick<AppPubgClient, 'fetchPlayersByNames'>,
  logger: AppLogger,
): Promise<SeedResolutionResult> {
  const normalized = normalizeSeedPlayers(seedPlayers, defaultPlatform);
  const resolved: ResolvedSeedPlayer[] = [];
  const matchIdsByAccountId = new Map<string, string[]>();
  const uncachedByPlatform = new Map<PubgPlatform, NormalizedSeedPlayer[]>();
  let hadTransientError = false;

  for (const seed of normalized) {
    // Reuse already-cached SQLite account_ids (including inactive rows) to avoid redundant PUBG API calls
    const cached = rosterStore.findByPubgName(seed.pubgName, seed.platform, true);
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
    const names = uncachedSeeds.map((seed) => seed.pubgName);
    let summaries: PubgPlayerSummary[];
    try {
      summaries = await pubgClient.fetchPlayersByNames(platform, names);
    } catch (err) {
      if (err instanceof PubgNotFoundError) {
        logger.warn(
          { platform, names },
          'Uncached seed players not found on PUBG API; skipping',
        );
        continue;
      }
      hadTransientError = true;
      logger.error(
        { err: formatError(err), platform, names },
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
        logger.warn(
          { platform, pubgName: seed.pubgName },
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

  return { resolved, matchIdsByAccountId, hadTransientError };
}

export async function createApp(
  config: AppConfig,
  overrides?: AppOverrides,
): Promise<BotApp> {
  const logger: AppLogger = overrides?.logger ?? pino({ level: config.logLevel });
  const nowMs = overrides?.nowMs ?? (() => Date.now());
  const nowIso = (): string => new Date(nowMs()).toISOString();

  const db = overrides?.db ?? openDatabase(config.dbPath);
  const ownsDb = overrides?.db === undefined;

  let rosterStore: RosterStore;
  let matchStore: MatchStore;
  let dailyStatsStore: DailyStatsStore;
  let llmSettingsStore: LlmSettingsStore;
  let pubgClient: AppPubgClient;
  let llmClient: AppLlmClient | null = null;
  let kookClient: AppKookRestClient;
  let adviceProvider: AdviceProvider;
  let dailySummaryReviewProvider: DailySummaryReviewProvider;
  let cardRenderer: AppCardRenderer;
  let matchProcessor: MatchProcessor;
  let dailySummaryService: DailySummaryService;
  let poller: MatchPoller;
  let wsClient: AppKookWsClient | null = null;
  let updateChecker: UpdateChecker | null = null;
  const currentVersion = overrides?.currentVersion ?? readLocalVersion();
  const inFlightCommandTasks = new Set<Promise<void>>();
  let startedAtMs: number | null = null;

  try {
    rosterStore = new RosterStore(db, nowIso);
    matchStore = new MatchStore(db, nowMs);
    dailyStatsStore = new DailyStatsStore(db, nowIso);
    llmSettingsStore = new LlmSettingsStore(db);

    pubgClient =
      overrides?.pubgClient ??
      new PubgClient({
        apiKey: config.pubgApiKey,
        proxyUrl: config.pubgHttpProxy,
      });

    kookClient =
      overrides?.kookClient ??
      new KookRestClient({
        botToken: config.kookBotToken,
      });

    const llmRuntimeConfig =
      config.adviceMode === 'llm' && config.llm !== undefined ? config.llm : undefined;
    let getRuntimeLlmSettings: (() => { scope: LlmScope; style: LlmStyle }) | null = null;

    if (llmRuntimeConfig) {
      const runtimeConfig = llmRuntimeConfig;
      getRuntimeLlmSettings = () => {
        const effective = llmSettingsStore.getEffectiveSettings({
          scope: runtimeConfig.scope,
          style: runtimeConfig.style,
        });
        return { scope: effective.scope, style: effective.style };
      };

      if (overrides?.llmClient) {
        llmClient = overrides.llmClient;
      } else if (!overrides?.adviceProvider || !overrides?.dailySummaryReviewProvider) {
        llmClient = new OpenAiCompatLlmClient({
          baseUrl: runtimeConfig.baseUrl,
          apiKey: runtimeConfig.apiKey,
          model: runtimeConfig.model,
          timeoutMs: runtimeConfig.timeoutMs,
          maxRetries: runtimeConfig.maxRetries,
          ...(runtimeConfig.httpProxy ? { httpProxy: runtimeConfig.httpProxy } : {}),
          logger,
        });
      }
    }

    const llmProviderOptions =
      llmRuntimeConfig && llmClient && getRuntimeLlmSettings
        ? { llmClient, getRuntimeSettings: getRuntimeLlmSettings }
        : undefined;

    adviceProvider =
      overrides?.adviceProvider ??
      createAdviceProvider(config.adviceMode, logger, llmRuntimeConfig, llmProviderOptions);

    dailySummaryReviewProvider =
      overrides?.dailySummaryReviewProvider ??
      createDailySummaryReviewProvider(
        config.adviceMode,
        logger,
        llmRuntimeConfig,
        llmProviderOptions,
      );

    cardRenderer =
      overrides?.cardRenderer ??
      new PlaywrightCardRenderer({
        idleTimeoutMs: config.browserIdleTimeoutSec * 1000,
      });

    matchProcessor = new MatchProcessor({
      rosterStore,
      matchStore,
      dailyStatsStore,
      pubgClient,
      adviceProvider,
      cardRenderer,
      kookClient,
      config: {
        kookChannelId: config.kookChannelId,
        includeIbr: config.includeIbr,
        includeArcade: config.includeArcade,
        includeCustom: config.includeCustom,
        maxMatchAgeMinutes: config.maxMatchAgeMinutes,
        timezone: config.timezone,
      },
      logger,
      nowMs,
    });

    dailySummaryService = new DailySummaryService({
      dailyStatsStore,
      reviewProvider: dailySummaryReviewProvider,
      cardRenderer,
      kookClient,
      kookChannelId: config.kookChannelId,
      timezone: config.timezone,
      logger,
      nowMs,
    });

    poller = new MatchPoller({
      rosterStore,
      matchStore,
      pubgClient,
      matchProcessor,
      pollIntervalSec: config.pollIntervalSec,
      pollSchedule: config.pollSchedule,
      timezone: config.timezone,
      activeIdleMinutes: config.pollActiveIdleMinutes,
      ...(config.dailySummaryEnabled
        ? {
            onSessionIdle: async (referenceMatchMs: number) => {
              await dailySummaryService.pushDailySummary({ referenceMs: referenceMatchMs });
            },
          }
        : {}),
      logger,
      nowMs,
      runImmediatelyOnStart: overrides?.runPollerImmediatelyOnStart ?? true,
    });

    if (config.updateCheckEnabled) {
      updateChecker = new UpdateChecker({
        currentVersion,
        repo: config.updateCheckRepo,
        branch: config.updateCheckBranch,
        kookChannelId: config.kookChannelId,
        kookClient,
        matchStore,
        logger,
        intervalMs: config.updateCheckIntervalHours * 60 * 60 * 1000,
        proxyUrl: config.pubgHttpProxy,
        ...(overrides?.updateCheckFetch ? { fetchImpl: overrides.updateCheckFetch } : {}),
      });
    }

    // Mode B (interactive) only: construct KookCommandHandler and KookWsClient.
    // Mode A (push_only) intentionally never constructs KookWsClient or connects to KOOK gateway.
    if (config.interactionMode === 'interactive') {
      const commandHandler = new KookCommandHandler({
        rosterStore,
        matchStore,
        llmSettingsStore,
        pubgClient,
        kookClient,
        matchProcessor,
        dailySummaryService,
        poller,
        config: {
          kookChannelId: config.kookChannelId,
          pubgPlatform: config.pubgPlatform,
          adminKookIds: config.adminKookIds,
          interactionMode: config.interactionMode,
          adviceMode: config.adviceMode,
          timezone: config.timezone,
          ...(llmRuntimeConfig
            ? {
                llm: {
                  model: llmRuntimeConfig.model,
                  scope: llmRuntimeConfig.scope,
                  style: llmRuntimeConfig.style,
                },
              }
            : {}),
        },
        logger,
        startedAtMs: () => startedAtMs,
        nowMs,
        appVersion: currentVersion,
      });

      const wsOptions: KookWsClientOptions = {
        restClient: kookClient,
        onEvent: (event) => {
          const task = Promise.resolve(commandHandler.handleEvent(event)).finally(() => {
            inFlightCommandTasks.delete(task);
          });
          inFlightCommandTasks.add(task);
          return task;
        },
        logger,
        ...(overrides?.createWebSocket ? { createWebSocket: overrides.createWebSocket } : {}),
        ...(overrides?.wsTimers ? { timers: overrides.wsTimers } : {}),
      };

      wsClient = overrides?.createKookWsClient
        ? overrides.createKookWsClient(wsOptions)
        : new KookWsClient(wsOptions);
    }
  } catch (err) {
    if (llmClient !== null && typeof llmClient.close === 'function') {
      await llmClient.close().catch(() => undefined);
    }
    if (ownsDb) {
      try {
        db.close();
      } catch {
        // Ignore cleanup failure when aborting createApp
      }
    }
    throw err;
  }

  let started = false;
  let stopRequested = false;
  let startPromise: Promise<void> | null = null;
  let stopPromise: Promise<void> | null = null;
  let dbClosed = false;

  async function baselineNewlyAddedPlayers(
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

    // Only hit fetchPlayersByIds for reactivated cached players whose recent matches aren't yet loaded
    for (const [platform, accountIds] of missingByPlatform) {
      if (stopRequested) {
        return 0;
      }
      try {
        const summaries = await pubgClient.fetchPlayersByIds(platform, accountIds);
        for (const summary of summaries) {
          matchIdsToBaseline.push(...summary.matchIds);
        }
      } catch (err) {
        logger.warn(
          { err: formatError(err), platform, accountIds },
          'Failed to fetch match history for reactivated seed players during baseline',
        );
      }
    }

    if (stopRequested || matchIdsToBaseline.length === 0) {
      return 0;
    }

    const baselinedCount = poller.bootstrapPlayerMatches(matchIdsToBaseline);
    if (baselinedCount > 0) {
      logger.info(
        { addedPlayers: added.length, baselinedMatches: baselinedCount },
        'Baselined historical matches for newly added seed players',
      );
    }
    return baselinedCount;
  }

  async function syncRosterOnStartup(): Promise<void> {
    if (config.interactionMode === 'push_only') {
      const { resolved, matchIdsByAccountId, hadTransientError } = await resolveSeedPlayers(
        config.seedPlayers,
        config.pubgPlatform,
        rosterStore,
        pubgClient,
        logger,
      );
      if (stopRequested) {
        return;
      }

      if (hadTransientError) {
        const added: TrackedPlayer[] = [];
        for (const item of resolved) {
          const { player, isNew } = rosterStore.upsertPlayer({
            accountId: item.accountId,
            pubgName: item.pubgName,
            platform: item.platform,
            displayName: item.displayName ?? null,
          });
          if (isNew) {
            added.push(player);
          }
        }
        await baselineNewlyAddedPlayers(added, matchIdsByAccountId);
        logger.error(
          {
            mode: 'push_only',
            resolvedCount: resolved.length,
            addedCount: added.length,
            hadTransientError: true,
          },
          'Transient PUBG API error during Mode A roster sync; aborting startup without deactivating existing players',
        );
        throw new Error(
          'Mode A startup roster sync failed due to a transient PUBG API error; aborting startup for retry',
        );
      }

      const { added, deactivatedCount } = rosterStore.syncDeclarativeModeA(resolved);
      logger.info(
        {
          mode: 'push_only',
          resolvedCount: resolved.length,
          addedCount: added.length,
          deactivatedCount,
        },
        'Synchronized Mode A declarative roster',
      );
      await baselineNewlyAddedPlayers(added, matchIdsByAccountId);
      return;
    }

    // Mode B (interactive): check initial_seed_completed BEFORE resolving seeds
    // so subsequent boots make zero PUBG name-lookup API calls.
    if (rosterStore.isInitialSeedCompleted()) {
      logger.info(
        { mode: 'interactive' },
        'Initial Mode B seed already completed; skipping seed resolution',
      );
      return;
    }

    const { resolved, matchIdsByAccountId, hadTransientError } = await resolveSeedPlayers(
      config.seedPlayers,
      config.pubgPlatform,
      rosterStore,
      pubgClient,
      logger,
    );
    if (stopRequested) {
      return;
    }

    if (hadTransientError) {
      const added: TrackedPlayer[] = [];
      for (const item of resolved) {
        const existing = rosterStore.findByAccountId(item.accountId);
        if (!existing || !existing.isActive) {
          const { player, isNew } = rosterStore.upsertPlayer({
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
      logger.warn(
        { mode: 'interactive', addedCount: added.length },
        'Transient PUBG API error during initial Mode B seed; deferring initial_seed_completed flag until next restart',
      );
      await baselineNewlyAddedPlayers(added, matchIdsByAccountId);
      return;
    }

    const { seeded, added } = rosterStore.seedOnceModeB(resolved);
    logger.info(
      { mode: 'interactive', seeded, addedCount: added.length },
      'Completed initial Mode B roster seed',
    );
    await baselineNewlyAddedPlayers(added, matchIdsByAccountId);
  }

  async function start(): Promise<void> {
    if (stopRequested || stopPromise !== null) {
      throw new Error('Cannot start KookPUBGBot after stop() has been called');
    }
    if (started) {
      return;
    }
    if (startPromise !== null) {
      return startPromise;
    }

    const runStart = (async (): Promise<void> => {
      let pollerStarted = false;
      let wsStarted = false;
      let updateCheckerStarted = false;

      try {
        await syncRosterOnStartup();
        if (stopRequested) {
          return;
        }

        const recovered = matchStore.recoverStaleProcessing(0);
        if (recovered > 0) {
          logger.info(
            { recoveredCount: recovered },
            'Recovered stale processing match rows back to retry_pending',
          );
        }

        poller.start();
        pollerStarted = true;

        if (wsClient !== null) {
          wsStarted = true;
          await wsClient.start();
          if (stopRequested) {
            return;
          }
        }

        if (updateChecker !== null) {
          updateChecker.start();
          updateCheckerStarted = true;
        }

        started = true;
        startedAtMs = nowMs();
        const activePlayers = rosterStore.listActive().length;
        const scheduleStatus = poller.getScheduleStatus();
        const llmEnabled = Boolean(config.adviceMode === 'llm' && config.llm);
        const effectiveLlm =
          llmEnabled && config.llm
            ? llmSettingsStore.getEffectiveSettings({
                scope: config.llm.scope,
                style: config.llm.style,
              })
            : null;
        let llmBaseHost: string | undefined;
        if (llmEnabled && config.llm) {
          try {
            llmBaseHost = new URL(config.llm.baseUrl).host;
          } catch {
            llmBaseHost = undefined;
          }
        }
        logger.info(
          {
            version: currentVersion,
            interactionMode: config.interactionMode,
            pubgPlatform: config.pubgPlatform,
            adviceMode: config.adviceMode,
            llmEnabled,
            ...(llmEnabled && config.llm && effectiveLlm
              ? {
                  llmModel: config.llm.model,
                  llmScope: effectiveLlm.scope,
                  llmStyle: effectiveLlm.style,
                  ...(llmBaseHost ? { llmBaseHost } : {}),
                }
              : {}),
            pollIntervalSec: config.pollIntervalSec,
            pollScheduleRules: config.pollSchedule.length,
            activePlayers,
            proxyEnabled: Boolean(config.pubgHttpProxy),
            startupNotifyEnabled: config.startupNotifyEnabled,
            dailySummaryEnabled: config.dailySummaryEnabled,
            updateCheckEnabled: config.updateCheckEnabled,
          },
          'KookPUBGBot started',
        );

        if (config.startupNotifyEnabled && !stopRequested) {
          const onlineMessage = buildStartupOnlineMessage({
            version: currentVersion,
            interactionMode: config.interactionMode,
            pubgPlatform: config.pubgPlatform,
            activePlayers,
            includeIbr: config.includeIbr,
            scheduleStatus,
            startedAtIso: new Date(startedAtMs).toISOString(),
            timezone: config.timezone,
            adviceMode: config.adviceMode,
            ...(llmEnabled && config.llm && effectiveLlm
              ? {
                  llm: {
                    model: config.llm.model,
                    scope: effectiveLlm.scope,
                    style: effectiveLlm.style,
                  },
                }
              : {}),
          });
          try {
            await kookClient.sendChannelMessage(config.kookChannelId, onlineMessage);
          } catch (notifyErr) {
            logger.warn(
              { err: formatError(notifyErr), channelId: config.kookChannelId },
              'Failed to send startup online notification to KOOK channel',
            );
          }
        }
      } catch (err) {
        if (updateCheckerStarted && updateChecker !== null) {
          await updateChecker.stop().catch(() => undefined);
        }
        if (wsStarted && wsClient !== null) {
          await wsClient.stop().catch(() => undefined);
        }
        if (pollerStarted) {
          await poller.stop().catch(() => undefined);
        }
        throw err;
      }
    })();

    startPromise = runStart;
    try {
      await runStart;
    } catch (err) {
      startPromise = null;
      throw err;
    }
  }

  async function stop(): Promise<void> {
    stopRequested = true;
    if (stopPromise !== null) {
      return stopPromise;
    }

    stopPromise = (async (): Promise<void> => {
      if (startPromise !== null) {
        await startPromise.catch(() => undefined);
      }

      if (updateChecker !== null) {
        try {
          await updateChecker.stop();
        } catch (err) {
          logger.warn({ err: formatError(err) }, 'Error while stopping UpdateChecker');
        }
      }

      if (wsClient !== null) {
        try {
          await wsClient.stop();
        } catch (err) {
          logger.warn({ err: formatError(err) }, 'Error while stopping KookWsClient');
        }
      }

      if (inFlightCommandTasks.size > 0) {
        await Promise.allSettled(Array.from(inFlightCommandTasks));
      }

      try {
        await poller.stop();
      } catch (err) {
        logger.warn({ err: formatError(err) }, 'Error while stopping MatchPoller');
      }

      try {
        await cardRenderer.close();
      } catch (err) {
        logger.warn({ err: formatError(err) }, 'Error while closing PlaywrightCardRenderer');
      }

      if (typeof pubgClient.close === 'function') {
        try {
          await pubgClient.close();
        } catch (err) {
          logger.warn({ err: formatError(err) }, 'Error while closing PubgClient');
        }
      }

      if (llmClient !== null && typeof llmClient.close === 'function') {
        try {
          await llmClient.close();
        } catch (err) {
          logger.warn({ err: formatError(err) }, 'Error while closing OpenAiCompatLlmClient');
        }
      }

      if (!dbClosed) {
        dbClosed = true;
        try {
          db.close();
        } catch (err) {
          logger.warn({ err: formatError(err) }, 'Error while closing SQLite database');
        }
      }

      started = false;
    })();

    return stopPromise;
  }

  return { start, stop };
}

function isMainModule(): boolean {
  const entryArg = process.argv[1];
  if (!entryArg) {
    return false;
  }
  try {
    const currentFile = realpathSync(fileURLToPath(import.meta.url));
    const entryFile = realpathSync(resolve(entryArg));
    return currentFile === entryFile;
  } catch {
    return resolve(fileURLToPath(import.meta.url)) === resolve(entryArg);
  }
}

export async function main(): Promise<void> {
  const config = loadConfig();
  const logger = pino({ level: config.logLevel });
  const app = await createApp(config, { logger });

  let shuttingDown = false;
  const handleSignal = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Received shutdown signal; shutting down gracefully');
    void app
      .stop()
      .then(() => {
        logger.info({ signal }, 'Graceful shutdown complete');
      })
      .catch((err: unknown) => {
        logger.error({ err: formatError(err), signal }, 'Graceful shutdown encountered an error');
        process.exitCode = 1;
      })
      .finally(() => {
        process.off('SIGINT', onSigInt);
        process.off('SIGTERM', onSigTerm);
      });
  };

  const onSigInt = (): void => handleSignal('SIGINT');
  const onSigTerm = (): void => handleSignal('SIGTERM');

  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  try {
    await app.start();
  } catch (err) {
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
    await app.stop().catch(() => undefined);
    throw err;
  }
}

if (isMainModule()) {
  main().catch((err: unknown) => {
    const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
    process.stderr.write(`Fatal error in KookPUBGBot: ${detail}\n`);
    process.exitCode = 1;
  });
}
