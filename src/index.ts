import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import pino from 'pino';
import type {
  LlmChatMessage,
  LlmJsonCompletionRequest,
  LlmJsonCompletionResult,
} from './advice/llm-client.js';
import type { AdviceLogger } from './advice/types.js';
import { loadFileChannelsConfig, type LoadedChannelsResult } from './config/channels-config.js';
import {
  DEFAULT_MONTHLY_SUMMARY_ENABLED,
  DEFAULT_MONTHLY_SUMMARY_HOUR,
  DEFAULT_RETENTION_CONFIG,
  loadConfig,
  resolveLegacyPrimaryChannelId,
  type AppConfig,
  type LlmScope,
  type LlmStyle,
} from './config/env.js';
import {
  formatScheduleStatusSummary,
  formatTimestamp,
  MultiChannelCommandRouter,
} from './kook/command-handler.js';
import {
  OnboardingWizard,
  type OnboardingWizardOptions,
  type ReloadFileChannelsResult,
} from './kook/onboarding-wizard.js';
import { KookRestClient } from './kook/rest-client.js';
import {
  KookWsClient,
  type KookWsClientOptions,
  type LoggerLike,
  type TimerOverrides,
  type WsLike,
} from './kook/ws-client.js';
import type { PipelineLogger } from './pipeline/match-processor.js';
import type { PollScheduleStatus } from './pipeline/poller.js';
import { TelemetrySemaphore } from './pipeline/telemetry-semaphore.js';
import type { PubgClient } from './pubg/client.js';
import {
  PubgKeyPool,
  type AcquirePubgClientParams,
  type PooledPubgClientHandle,
} from './pubg/key-pool.js';
import { PubgReadCache } from './pubg/match-cache.js';
import { PlaywrightCardRenderer } from './render/card-renderer.js';
import {
  ChannelManager,
  type ReconcileFileChannelsResult,
} from './runtime/channel-manager.js';
import {
  fingerprintSecret,
  redactSecretTokens,
  SecretBox,
} from './security/secret-box.js';
import type { SafeDnsLookupFn } from './security/ssrf-guard.js';
import { ChannelStore } from './storage/channel-store.js';
import { DataRetentionService } from './storage/data-retention.js';
import { openDatabase } from './storage/db.js';
import { GlobalMetaStore } from './storage/global-meta-store.js';
import { InviteCodeStore } from './storage/invite-code-store.js';
import { UpdateChecker, type UpdateCheckerFetch } from './version/update-checker.js';
import { formatDisplayVersion, readLocalVersion } from './version/version.js';

export const PINO_REDACT_PATHS = [
  'apiKey',
  'pubgApiKey',
  'llmApiKey',
  'botToken',
  'masterKey',
  'authorization',
  'pubg_api_key_enc',
  'llm_api_key_enc',
  '*.apiKey',
  '*.pubgApiKey',
  '*.llmApiKey',
  '*.botToken',
  '*.masterKey',
  '*.authorization',
  '*.pubg_api_key_enc',
  '*.llm_api_key_enc',
  'headers.authorization',
  'req.headers.authorization',
] as const;

const DEFAULT_MAX_STARTUP_JITTER_MS = 15_000;
const WIZARD_CLEANUP_INTERVAL_MS = 60_000;

export type AppLogger = LoggerLike & PipelineLogger & AdviceLogger;

export type AppPubgClient = Pick<
  PubgClient,
  'fetchPlayersByNames' | 'fetchPlayersByIds' | 'fetchMatch' | 'openTelemetryStream'
> & {
  checkApiStatus?: PubgClient['checkApiStatus'];
  close?: () => Promise<void>;
};

export type AppPubgKeyPool = Pick<PubgKeyPool, 'acquireClient' | 'closeAll'>;

export interface AppLlmClient {
  completeJson(request: LlmJsonCompletionRequest): Promise<LlmJsonCompletionResult>;
  close?: () => Promise<void>;
}

export type AppKookRestClient = Pick<
  KookRestClient,
  'uploadAsset' | 'sendChannelImage' | 'sendChannelMessage' | 'getGatewayUrl'
> &
  Partial<
    Pick<
      KookRestClient,
      | 'deleteChannelMessage'
      | 'createUserChat'
      | 'sendDirectMessage'
      | 'getGuildView'
      | 'getChannelView'
      | 'getUserView'
    >
  >;

type FullKookRestClient = Pick<
  KookRestClient,
  | 'uploadAsset'
  | 'sendChannelImage'
  | 'sendChannelMessage'
  | 'getGatewayUrl'
  | 'deleteChannelMessage'
  | 'createUserChat'
  | 'sendDirectMessage'
  | 'getGuildView'
  | 'getChannelView'
  | 'getUserView'
>;

export type AppCardRenderer = Pick<
  PlaywrightCardRenderer,
  'render' | 'renderDailySummary' | 'renderMonthlySummary' | 'close'
>;

export type AppKookWsClient = Pick<KookWsClient, 'start' | 'stop'>;

export interface AppOverrides {
  db?: DatabaseSync;
  logger?: AppLogger;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  pubgKeyPool?: AppPubgKeyPool;
  pubgClient?: AppPubgClient;
  llmFetchImpl?: typeof fetch;
  llmLookupImpl?: SafeDnsLookupFn;
  llmClient?: AppLlmClient;
  kookClient?: AppKookRestClient;
  cardRenderer?: AppCardRenderer;
  dataRetentionService?: Pick<DataRetentionService, 'start' | 'stop'>;
  wizardCreatePubgClient?: OnboardingWizardOptions['createPubgClient'];
  wizardCreateLlmClient?: OnboardingWizardOptions['createLlmClient'];
  assertPublicLlmUrl?: OnboardingWizardOptions['assertPublicLlmUrl'];
  createWebSocket?: (url: string) => WsLike;
  wsTimers?: TimerOverrides;
  createKookWsClient?: (options: KookWsClientOptions) => AppKookWsClient;
  nowMs?: () => number;
  maxStartupJitterMs?: number;
  runPollerImmediatelyOnStart?: boolean;
  updateCheckFetch?: UpdateCheckerFetch;
  currentVersion?: string;
}

export interface BotApp {
  start(): Promise<void>;
  stop(): Promise<void>;
  reloadFileChannels(): Promise<ReconcileFileChannelsResult>;
}

export interface StartupOnlineNoticeInput {
  version: string;
  startedAtIso: string;
  timezone: string;
  // Legacy single-channel fields
  interactionMode?: AppConfig['interactionMode'];
  pubgPlatform?: AppConfig['pubgPlatform'];
  activePlayers?: number;
  includeIbr?: boolean;
  scheduleStatus?: PollScheduleStatus;
  adviceMode?: AppConfig['adviceMode'];
  llm?: {
    model: string;
    scope: LlmScope;
    style: LlmStyle;
  };
  // Multi-channel global summary fields
  activeChannels?: number;
  maxActiveChannels?: number;
  totalTrackedPlayers?: number;
  selfServeOnboardingEnabled?: boolean;
  inviteCodeRequired?: boolean;
}

export function createAppLogger(
  level: AppConfig['logLevel'],
  destination?: pino.DestinationStream,
): pino.Logger {
  const options: pino.LoggerOptions = {
    level,
    redact: {
      paths: [...PINO_REDACT_PATHS],
      censor: '[REDACTED]',
    },
  };
  return destination ? pino(options, destination) : pino(options);
}

export function buildStartupOnlineMessage(input: StartupOnlineNoticeInput): string {
  const startedText = formatTimestamp(input.startedAtIso, input.timezone);

  if (
    input.activeChannels !== undefined &&
    input.maxActiveChannels !== undefined &&
    input.scheduleStatus === undefined
  ) {
    const onboardingDesc = input.selfServeOnboardingEnabled
      ? '已开启（支持 `!pubg setup` 私信向导）'
      : '已关闭';
    const inviteDesc = input.inviteCodeRequired ? '已开启' : '已关闭';
    const lines = [
      `**🚀 KookPUBGBot 已上线运行** \`${formatDisplayVersion(input.version)}\``,
      '---',
      `- **活跃频道**：${input.activeChannels} / ${input.maxActiveChannels}`,
      `- **监控玩家总数**：${input.totalTrackedPlayers ?? input.activePlayers ?? 0} 人`,
      `- **自助开通**：${onboardingDesc}`,
      `- **邀请码校验**：${inviteDesc}`,
      `- **上线时间**：\`${startedText}\``,
    ];
    if (input.selfServeOnboardingEnabled) {
      lines.push(
        '> 管理员在目标文字频道发送 `!pubg setup` 即可通过私信完成频道接入，超管可在私信使用 `!pubg admin` 查看全局状态。',
      );
    }
    return lines.join('\n');
  }

  const modeDesc =
    input.interactionMode === 'interactive'
      ? '`interactive`（频道交互 + 自动推送）'
      : '`push_only`（纯自动推送）';
  const lines = [
    `**🚀 KookPUBGBot 已上线运行** \`${formatDisplayVersion(input.version)}\``,
    '---',
    `- **运行模式**：${modeDesc}`,
    `- **默认平台**：\`${input.pubgPlatform ?? 'steam'}\``,
    `- **监控玩家**：${input.activePlayers ?? input.totalTrackedPlayers ?? 0} 人`,
    ...(input.scheduleStatus
      ? [`- **检测频率**：${formatScheduleStatusSummary(input.scheduleStatus)}`]
      : []),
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

function formatError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactSecretTokens(raw);
}

function createSinglePubgClientPoolAdapter(pubgClient: AppPubgClient): AppPubgKeyPool {
  let closed = false;
  return {
    acquireClient(params: AcquirePubgClientParams): PooledPubgClientHandle {
      return {
        client: pubgClient as unknown as PubgClient,
        fingerprint: fingerprintSecret(params.apiKey),
        release: () => {
          // Lifecycle is owned by closeAll() on app shutdown so shared override mocks close once.
        },
      };
    },
    async closeAll(): Promise<void> {
      if (closed) {
        return;
      }
      closed = true;
      if (typeof pubgClient.close === 'function') {
        await pubgClient.close();
      }
    },
  };
}

function createLlmClientFetchAdapter(llmClient: AppLlmClient): typeof fetch {
  return (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const rawBody = typeof init?.body === 'string' ? init.body : '{}';
    const parsed = JSON.parse(rawBody) as {
      messages?: LlmChatMessage[];
      temperature?: number;
      max_tokens?: number;
    };
    const result = await llmClient.completeJson({
      messages: Array.isArray(parsed.messages) ? parsed.messages : [],
      ...(parsed.temperature !== undefined ? { temperature: parsed.temperature } : {}),
      ...(parsed.max_tokens !== undefined ? { maxTokens: parsed.max_tokens } : {}),
    });
    return new Response(
      JSON.stringify({
        model: result.model,
        choices: [{ message: { content: JSON.stringify(result.data) } }],
      }),
      {
        status: 200,
        headers: { 'content-type': 'application/json' },
      },
    );
  }) as unknown as typeof fetch;
}

function adaptKookRestClient(client: AppKookRestClient): FullKookRestClient {
  return {
    uploadAsset: (png, filename) => client.uploadAsset(png, filename),
    sendChannelImage: (channelId, url) => client.sendChannelImage(channelId, url),
    sendChannelMessage: (channelId, content, options) =>
      options !== undefined
        ? client.sendChannelMessage(channelId, content, options)
        : client.sendChannelMessage(channelId, content),
    getGatewayUrl: () => client.getGatewayUrl(),
    deleteChannelMessage: client.deleteChannelMessage
      ? (msgId) => client.deleteChannelMessage!(msgId)
      : async () => {},
    createUserChat: client.createUserChat
      ? (targetUserId) => client.createUserChat!(targetUserId)
      : async () => {
          throw new Error('KookRestClient.createUserChat is not available on the provided override');
        },
    sendDirectMessage: client.sendDirectMessage
      ? (chatCode, content, options) =>
          options !== undefined
            ? client.sendDirectMessage!(chatCode, content, options)
            : client.sendDirectMessage!(chatCode, content)
      : async () => {
          throw new Error('KookRestClient.sendDirectMessage is not available on the provided override');
        },
    getGuildView: client.getGuildView
      ? (guildId) => client.getGuildView!(guildId)
      : async () => {
          throw new Error('KookRestClient.getGuildView is not available on the provided override');
        },
    getChannelView: client.getChannelView
      ? (channelId) => client.getChannelView!(channelId)
      : async () => {
          throw new Error('KookRestClient.getChannelView is not available on the provided override');
        },
    getUserView: client.getUserView
      ? (userId, guildId) => client.getUserView!(userId, guildId)
      : async () => {
          throw new Error('KookRestClient.getUserView is not available on the provided override');
        },
  };
}

function resolveDefaultLlmForWizard(
  config: AppConfig,
  loaded: LoadedChannelsResult,
): OnboardingWizardOptions['config']['defaultLlm'] {
  const fromDefaults = loaded.defaults.llm;
  if (fromDefaults?.baseUrl && fromDefaults.apiKey && fromDefaults.model) {
    return {
      baseUrl: fromDefaults.baseUrl,
      apiKey: fromDefaults.apiKey,
      model: fromDefaults.model,
      ...(fromDefaults.scope !== undefined ? { scope: fromDefaults.scope } : {}),
      ...(fromDefaults.style !== undefined ? { style: fromDefaults.style } : {}),
      ...(fromDefaults.extraPrompt !== undefined ? { extraPrompt: fromDefaults.extraPrompt } : {}),
      ...(fromDefaults.timeoutMs !== undefined ? { timeoutMs: fromDefaults.timeoutMs } : {}),
      ...(fromDefaults.maxRetries !== undefined ? { maxRetries: fromDefaults.maxRetries } : {}),
    };
  }
  if (config.llm) {
    return {
      baseUrl: config.llm.baseUrl,
      apiKey: config.llm.apiKey,
      model: config.llm.model,
      scope: config.llm.scope,
      style: config.llm.style,
      timeoutMs: config.llm.timeoutMs,
      maxRetries: config.llm.maxRetries,
      ...(config.llm.extraPrompt !== undefined ? { extraPrompt: config.llm.extraPrompt } : {}),
    };
  }
  return undefined;
}

export async function createApp(
  config: AppConfig,
  overrides?: AppOverrides,
): Promise<BotApp> {
  const logger: AppLogger = overrides?.logger ?? createAppLogger(config.logLevel);
  const nowMs = overrides?.nowMs ?? (() => Date.now());
  const nowIso = (): string => new Date(nowMs()).toISOString();
  const env = overrides?.env ?? process.env;
  const cwd = overrides?.cwd ?? process.cwd();
  const currentVersion = overrides?.currentVersion ?? readLocalVersion();

  // 1. Load file / legacy single-channel configuration before opening SQLite so
  // v1 -> v2 migration receives the resolved legacyPrimaryChannelId.
  const loaded = loadFileChannelsConfig(config, env, cwd);
  for (const warning of loaded.warnings) {
    logger.warn(redactSecretTokens(warning));
  }

  // 2. Determine legacy primary channel attribution for v1 -> v2 lossless migration.
  const legacyPrimaryChannelId =
    loaded.legacyPrimaryChannelId ?? resolveLegacyPrimaryChannelId(config, loaded.channels);

  // 3. Open SQLite database (runs automatic VACUUM INTO cold backup + v1 -> v2 migration).
  const db = overrides?.db ?? openDatabase(config.dbPath, { legacyPrimaryChannelId, logger });
  const ownsDb = overrides?.db === undefined;

  const retention = config.retention ?? DEFAULT_RETENTION_CONFIG;
  const monthlySummaryEnabled = config.monthlySummaryEnabled ?? DEFAULT_MONTHLY_SUMMARY_ENABLED;
  const monthlySummaryHour = config.monthlySummaryHour ?? DEFAULT_MONTHLY_SUMMARY_HOUR;

  let secretBox: SecretBox | null = null;
  let channelStore: ChannelStore;
  let globalMetaStore: GlobalMetaStore;
  let inviteCodeStore: InviteCodeStore;
  let pubgKeyPool: AppPubgKeyPool;
  let cardRenderer: AppCardRenderer;
  let kookClient: FullKookRestClient;
  let channelManager: ChannelManager;
  let dataRetentionService: Pick<DataRetentionService, 'start' | 'stop'>;
  let onboardingWizard: OnboardingWizard;
  let commandRouter: MultiChannelCommandRouter;
  let wsClient: AppKookWsClient | null = null;
  let updateChecker: UpdateChecker | null = null;
  let shouldStartWs = false;
  let enabledDynamicCount = 0;

  const inFlightCommandTasks = new Set<Promise<void>>();
  let startedAtMs: number | null = null;
  let wizardCleanupTimer: ReturnType<typeof setInterval> | null = null;

  let started = false;
  let stopRequested = false;
  let startPromise: Promise<void> | null = null;
  let stopPromise: Promise<void> | null = null;
  let dbClosed = false;
  let llmOverrideClosed = false;

  async function reloadFileChannelsOrThrow(): Promise<
    ReconcileFileChannelsResult & Pick<ReloadFileChannelsResult, 'totalFileChannels'>
  > {
    const next = loadFileChannelsConfig(config, env, cwd);
    for (const warning of next.warnings) {
      logger.warn(redactSecretTokens(warning));
    }
    const reconciled = await channelManager.reconcileFileChannels(next.channels, next.defaults);
    logger.info(
      {
        added: reconciled.added.length,
        updated: reconciled.updated.length,
        removed: reconciled.removed.length,
        unchanged: reconciled.unchanged.length,
        skippedOverCapacity: reconciled.skippedOverCapacity.length,
        totalFileChannels: next.channels.length,
      },
      'Reloaded file channels configuration',
    );
    return {
      ...reconciled,
      totalFileChannels: next.channels.length,
    };
  }

  async function reloadFileChannels(): Promise<ReconcileFileChannelsResult> {
    try {
      const result = await reloadFileChannelsOrThrow();
      return {
        added: result.added,
        updated: result.updated,
        removed: result.removed,
        unchanged: result.unchanged,
        skippedOverCapacity: result.skippedOverCapacity,
      };
    } catch (err) {
      logger.error(
        {
          err: formatError(err),
          channelsFilePath: config.channelsFilePath,
        },
        'Failed to reload channels config file; preserving currently running channels',
      );
      return {
        added: [],
        updated: [],
        removed: [],
        unchanged: [],
        skippedOverCapacity: [],
      };
    }
  }

  async function closeLlmOverride(): Promise<void> {
    if (llmOverrideClosed) {
      return;
    }
    llmOverrideClosed = true;
    if (overrides?.llmClient && typeof overrides.llmClient.close === 'function') {
      await overrides.llmClient.close();
    }
  }

  try {
    // 4. SecretBox & encrypted record fail-fast verification.
    secretBox = config.configMasterKey ? new SecretBox(config.configMasterKey) : null;
    channelStore = new ChannelStore(db, secretBox, nowIso);
    const hasEncryptedRecords = channelStore.hasEncryptedRecords();

    if (!secretBox) {
      if (hasEncryptedRecords) {
        throw new Error(
          'Encrypted channel secrets exist in SQLite, but CONFIG_MASTER_KEY is not configured. Please restore CONFIG_MASTER_KEY before starting.',
        );
      }
      logger.warn(
        'CONFIG_MASTER_KEY not configured; dynamic channels cannot persist custom encrypted keys',
      );
    } else if (hasEncryptedRecords) {
      try {
        channelStore.listAll();
      } catch (err) {
        throw new Error(
          `Failed to decrypt stored channel secrets with the configured CONFIG_MASTER_KEY (${formatError(err)}). Please verify CONFIG_MASTER_KEY matches the key used to encrypt the database.`,
        );
      }
    }

    // 5. Dynamic-only empty check.
    enabledDynamicCount = channelStore.countEnabledDynamic();
    if (
      loaded.channels.length === 0 &&
      enabledDynamicCount === 0 &&
      !config.selfServeOnboardingEnabled
    ) {
      throw new Error(
        'No channels are configured (file/legacy or enabled dynamic channels) and SELF_SERVE_ONBOARDING_ENABLED is disabled.',
      );
    }

    // 6. Shared process-wide singletons.
    globalMetaStore = new GlobalMetaStore(db);
    inviteCodeStore = new InviteCodeStore(db, nowIso);

    pubgKeyPool =
      overrides?.pubgKeyPool ??
      (overrides?.pubgClient
        ? createSinglePubgClientPoolAdapter(overrides.pubgClient)
        : new PubgKeyPool({
            defaultRateLimitRpm: loaded.defaults.pubgRateLimitRpm,
            nowMs,
          }));

    const matchCacheTtlCapMs = retention.matchCacheDays * 86_400_000;
    const matchCache = new PubgReadCache({
      matchTtlMs: Math.min(1_200_000, matchCacheTtlCapMs),
      telemetryTtlMs: Math.min(900_000, matchCacheTtlCapMs),
      nowMs,
    });
    const telemetrySemaphore = new TelemetrySemaphore(config.telemetryConcurrency);

    cardRenderer =
      overrides?.cardRenderer ??
      new PlaywrightCardRenderer({
        idleTimeoutMs: config.browserIdleTimeoutSec * 1000,
        renderTimeoutMs: config.renderTimeoutMs,
        maxQueueSize: config.renderMaxQueueSize,
        maxRendersBeforeRecycle: config.browserMaxRendersBeforeRecycle,
      });

    kookClient = overrides?.kookClient
      ? adaptKookRestClient(overrides.kookClient)
      : new KookRestClient({
          botToken: config.kookBotToken,
          nowMs,
        });

    const llmFetchImpl =
      overrides?.llmFetchImpl ??
      (overrides?.llmClient ? createLlmClientFetchAdapter(overrides.llmClient) : undefined);

    channelManager = new ChannelManager({
      db,
      appConfig: config,
      defaults: loaded.defaults,
      fileChannels: loaded.channels,
      channelStore,
      pubgKeyPool,
      matchCache,
      telemetrySemaphore,
      cardRenderer,
      kookClient,
      logger,
      nowMs,
      maxStartupJitterMs: overrides?.maxStartupJitterMs ?? DEFAULT_MAX_STARTUP_JITTER_MS,
      runPollersImmediatelyOnStart: overrides?.runPollerImmediatelyOnStart ?? true,
      ...(llmFetchImpl ? { llmFetchImpl } : {}),
      ...(overrides?.llmLookupImpl ? { llmLookupImpl: overrides.llmLookupImpl } : {}),
    });

    dataRetentionService =
      overrides?.dataRetentionService ??
      new DataRetentionService({
        db,
        retention,
        globalTimezone: config.timezone,
        getChannelPolicy: (channelId) => channelManager.getChannelRetentionPolicy(channelId),
        logger,
        nowMs,
      });

    const defaultPubgApiKey = loaded.defaults.pubgApiKey ?? config.pubgApiKey;
    const defaultPubgHttpProxy = loaded.defaults.pubgHttpProxy ?? config.pubgHttpProxy;
    const defaultLlm = resolveDefaultLlmForWizard(config, loaded);

    onboardingWizard = new OnboardingWizard({
      db,
      restClient: kookClient,
      channelStore,
      inviteCodeStore,
      channelManager,
      config: {
        selfServeOnboardingEnabled: config.selfServeOnboardingEnabled,
        inviteCodeRequired: config.inviteCodeRequired,
        hasMasterKey: secretBox !== null,
        superAdminKookIds: config.superAdminKookIds,
        dynamicAllowDefaultPubgKey: config.dynamicAllowDefaultPubgKey,
        dynamicAllowDefaultLlm: config.dynamicAllowDefaultLlm,
        ...(defaultPubgApiKey !== undefined ? { defaultPubgApiKey } : {}),
        ...(defaultPubgHttpProxy !== undefined ? { defaultPubgHttpProxy } : {}),
        ...(defaultLlm !== undefined ? { defaultLlm } : {}),
        defaults: {
          pubgPlatform: loaded.defaults.pubgPlatform,
          interactionMode: loaded.defaults.interactionMode,
          pubgRateLimitRpm: loaded.defaults.pubgRateLimitRpm,
          pollIntervalSec: loaded.defaults.pollIntervalSec,
          pollSchedule: loaded.defaults.pollSchedule,
          pollActiveIdleMinutes: loaded.defaults.pollActiveIdleMinutes,
          maxMatchAgeMinutes: loaded.defaults.maxMatchAgeMinutes,
          includeIbr: loaded.defaults.includeIbr,
          includeArcade: loaded.defaults.includeArcade,
          includeCustom: loaded.defaults.includeCustom,
          dailySummaryEnabled: loaded.defaults.dailySummaryEnabled,
          monthlySummaryEnabled: loaded.defaults.monthlySummaryEnabled ?? monthlySummaryEnabled,
          timezone: loaded.defaults.timezone,
        },
        minPollIntervalSec: config.minPollIntervalSec,
      },
      ...(overrides?.wizardCreatePubgClient
        ? { createPubgClient: overrides.wizardCreatePubgClient }
        : {}),
      ...(overrides?.wizardCreateLlmClient
        ? { createLlmClient: overrides.wizardCreateLlmClient }
        : {}),
      ...(overrides?.assertPublicLlmUrl
        ? { assertPublicLlmUrl: overrides.assertPublicLlmUrl }
        : {}),
      onReloadFileChannels: reloadFileChannelsOrThrow,
      nowMs,
      logger,
    });

    commandRouter = new MultiChannelCommandRouter({
      channelManager,
      restClient: kookClient,
      onboardingWizard,
      superAdminKookIds: config.superAdminKookIds,
      logger,
      startedAtMs: () => startedAtMs,
      nowMs,
      appVersion: currentVersion,
    });

    // 7. Consolidated UpdateChecker (only notifies SYSTEM_NOTIFY_CHANNEL_ID when configured).
    if (config.updateCheckEnabled) {
      updateChecker = new UpdateChecker({
        currentVersion,
        repo: config.updateCheckRepo,
        branch: config.updateCheckBranch,
        ...(config.systemNotifyChannelId
          ? { systemNotifyChannelId: config.systemNotifyChannelId }
          : {}),
        kookClient,
        globalMetaStore,
        logger,
        intervalMs: config.updateCheckIntervalHours * 60 * 60 * 1000,
        proxyUrl: defaultPubgHttpProxy,
        ...(overrides?.updateCheckFetch ? { fetchImpl: overrides.updateCheckFetch } : {}),
      });
    }

    // 8. Conditional KookWsClient construction: preserve zero-WS legacy Mode A behavior.
    shouldStartWs =
      config.selfServeOnboardingEnabled ||
      config.superAdminKookIds.length > 0 ||
      loaded.channels.some((c) => c.enabled && c.interactionMode === 'interactive') ||
      enabledDynamicCount > 0 ||
      (loaded.channels.length === 0 && enabledDynamicCount === 0);

    if (shouldStartWs) {
      const wsOptions: KookWsClientOptions = {
        restClient: kookClient,
        onEvent: (event) => {
          const task = Promise.resolve(commandRouter.handleEvent(event)).finally(() => {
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
    await closeLlmOverride().catch(() => undefined);
    if (ownsDb) {
      try {
        db.close();
      } catch {
        // Ignore cleanup failure when aborting createApp
      }
    }
    throw err;
  }

  function clearWizardCleanupTimer(): void {
    if (wizardCleanupTimer !== null) {
      clearInterval(wizardCleanupTimer);
      wizardCleanupTimer = null;
    }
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
      let managerStarted = false;
      let dataRetentionStarted = false;
      let wsStarted = false;
      let updateCheckerStarted = false;

      try {
        await channelManager.startAll();
        managerStarted = true;
        if (stopRequested) {
          return;
        }

        dataRetentionService.start();
        dataRetentionStarted = true;

        if (wsClient !== null) {
          wsStarted = true;
          await wsClient.start();
          if (stopRequested) {
            return;
          }

          wizardCleanupTimer = setInterval(() => {
            onboardingWizard.cleanupExpiredSessions();
          }, WIZARD_CLEANUP_INTERVAL_MS);
          wizardCleanupTimer.unref?.();
        }

        if (updateChecker !== null) {
          updateChecker.start();
          updateCheckerStarted = true;
        }

        started = true;
        startedAtMs = nowMs();

        const healthSummary = channelManager.getGlobalHealthSummary();
        const isLegacySingleChannel =
          loaded.channels.length === 1 &&
          loaded.channels[0]?.source === 'legacy_env' &&
          healthSummary.activeChannels === 1;
        const primaryRuntime = isLegacySingleChannel
          ? channelManager.getChannel(loaded.channels[0]!.channelId)
          : undefined;
        const primaryConfig = primaryRuntime?.config;
        const primaryLlmEnabled = Boolean(
          primaryConfig?.adviceMode === 'llm' && primaryConfig.llm,
        );
        const primaryEffectiveLlm =
          primaryLlmEnabled && primaryRuntime && primaryConfig?.llm
            ? primaryRuntime.llmSettingsStore.getEffectiveSettings({
                scope: primaryConfig.llm.scope,
                style: primaryConfig.llm.style,
              })
            : null;
        let primaryLlmBaseHost: string | undefined;
        if (primaryLlmEnabled && primaryConfig?.llm) {
          try {
            primaryLlmBaseHost = new URL(primaryConfig.llm.baseUrl).host;
          } catch {
            primaryLlmBaseHost = undefined;
          }
        }

        logger.info(
          {
            version: currentVersion,
            activeChannels: healthSummary.activeChannels,
            maxActiveChannels: healthSummary.maxActiveChannels,
            totalTrackedPlayers: healthSummary.totalTrackedPlayers,
            fileChannelsCount: loaded.channels.length,
            dynamicChannelsCount: enabledDynamicCount,
            selfServeOnboardingEnabled: config.selfServeOnboardingEnabled,
            inviteCodeRequired: config.inviteCodeRequired,
            wsStarted: shouldStartWs,
            systemNotifyConfigured: Boolean(config.systemNotifyChannelId),
            startupNotifyEnabled: config.startupNotifyEnabled,
            dailySummaryEnabled: config.dailySummaryEnabled,
            monthlySummaryEnabled,
            monthlySummaryHour,
            retention: {
              matchCacheDays: retention.matchCacheDays,
              processedMatchDays: retention.processedMatchDays,
              dailyStatsMonths: retention.dailyStatsMonths,
              cleanupHour: retention.cleanupHour,
            },
            updateCheckEnabled: config.updateCheckEnabled,
            ...(primaryConfig
              ? {
                  interactionMode: primaryConfig.interactionMode,
                  pubgPlatform: primaryConfig.pubgPlatform,
                  adviceMode: primaryConfig.adviceMode,
                  llmEnabled: primaryLlmEnabled,
                  ...(primaryLlmEnabled && primaryConfig.llm && primaryEffectiveLlm
                    ? {
                        llmModel: primaryConfig.llm.model,
                        llmScope: primaryEffectiveLlm.scope,
                        llmStyle: primaryEffectiveLlm.style,
                        ...(primaryLlmBaseHost ? { llmBaseHost: primaryLlmBaseHost } : {}),
                      }
                    : {}),
                  pollIntervalSec: primaryConfig.pollIntervalSec,
                  pollScheduleRules: primaryConfig.pollSchedule.length,
                  activePlayers: healthSummary.totalTrackedPlayers,
                  proxyEnabled: Boolean(primaryConfig.pubgHttpProxy),
                }
              : {
                  adviceMode: config.adviceMode,
                  llmEnabled: Boolean(config.adviceMode === 'llm' && config.llm),
                  proxyEnabled: Boolean(config.pubgHttpProxy ?? loaded.defaults.pubgHttpProxy),
                }),
          },
          'KookPUBGBot started',
        );

        if (config.startupNotifyEnabled && !stopRequested) {
          if (!config.systemNotifyChannelId) {
            logger.info(
              'Skipping startup online notification because SYSTEM_NOTIFY_CHANNEL_ID is not configured',
            );
          } else {
            const onlineMessage =
              primaryRuntime && primaryConfig
                ? buildStartupOnlineMessage({
                    version: currentVersion,
                    interactionMode: primaryConfig.interactionMode,
                    pubgPlatform: primaryConfig.pubgPlatform,
                    activePlayers: primaryRuntime.rosterStore.listActive().length,
                    includeIbr: primaryConfig.includeIbr,
                    scheduleStatus: primaryRuntime.poller.getScheduleStatus(),
                    startedAtIso: new Date(startedAtMs).toISOString(),
                    timezone: primaryConfig.timezone,
                    adviceMode: primaryConfig.adviceMode,
                    ...(primaryLlmEnabled && primaryConfig.llm && primaryEffectiveLlm
                      ? {
                          llm: {
                            model: primaryConfig.llm.model,
                            scope: primaryEffectiveLlm.scope,
                            style: primaryEffectiveLlm.style,
                          },
                        }
                      : {}),
                  })
                : buildStartupOnlineMessage({
                    version: currentVersion,
                    startedAtIso: new Date(startedAtMs).toISOString(),
                    timezone: config.timezone,
                    activeChannels: healthSummary.activeChannels,
                    maxActiveChannels: healthSummary.maxActiveChannels,
                    totalTrackedPlayers: healthSummary.totalTrackedPlayers,
                    selfServeOnboardingEnabled: config.selfServeOnboardingEnabled,
                    inviteCodeRequired: config.inviteCodeRequired,
                  });
            try {
              await kookClient.sendChannelMessage(config.systemNotifyChannelId, onlineMessage);
            } catch (notifyErr) {
              logger.warn(
                { err: formatError(notifyErr), channelId: config.systemNotifyChannelId },
                'Failed to send startup online notification to KOOK channel',
              );
            }
          }
        }
      } catch (err) {
        clearWizardCleanupTimer();
        if (updateCheckerStarted && updateChecker !== null) {
          await updateChecker.stop().catch(() => undefined);
        }
        if (wsStarted && wsClient !== null) {
          await wsClient.stop().catch(() => undefined);
        }
        if (managerStarted) {
          await channelManager.stopAll().catch(() => undefined);
        }
        if (dataRetentionStarted) {
          await dataRetentionService.stop().catch(() => undefined);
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

      // Shutdown order: wizard timer -> WS -> in-flight commands -> updateChecker ->
      // channelManager -> dataRetentionService -> pubgKeyPool (+ llm override) ->
      // cardRenderer -> SQLite DB.
      clearWizardCleanupTimer();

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

      if (updateChecker !== null) {
        try {
          await updateChecker.stop();
        } catch (err) {
          logger.warn({ err: formatError(err) }, 'Error while stopping UpdateChecker');
        }
      }

      try {
        await channelManager.stopAll();
      } catch (err) {
        logger.warn({ err: formatError(err) }, 'Error while stopping ChannelManager');
      }

      try {
        await dataRetentionService.stop();
      } catch (err) {
        logger.warn({ err: formatError(err) }, 'Error while stopping DataRetentionService');
      }

      try {
        await pubgKeyPool.closeAll();
      } catch (err) {
        logger.warn({ err: formatError(err) }, 'Error while closing PubgKeyPool');
      }

      try {
        await closeLlmOverride();
      } catch (err) {
        logger.warn({ err: formatError(err) }, 'Error while closing LLM override client');
      }

      try {
        await cardRenderer.close();
      } catch (err) {
        logger.warn({ err: formatError(err) }, 'Error while closing PlaywrightCardRenderer');
      }

      if (ownsDb && !dbClosed) {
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

  return { start, stop, reloadFileChannels };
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
  const logger = createAppLogger(config.logLevel);
  const app = await createApp(config, { logger });

  let shuttingDown = false;
  let reloading = false;

  const removeSignalHandlers = (): void => {
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
    process.off('SIGHUP', onSigHup);
  };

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
      .finally(removeSignalHandlers);
  };

  const onSigInt = (): void => handleSignal('SIGINT');
  const onSigTerm = (): void => handleSignal('SIGTERM');
  const onSigHup = (): void => {
    if (shuttingDown || reloading) {
      return;
    }
    reloading = true;
    logger.info({ signal: 'SIGHUP' }, 'Received SIGHUP; reloading file channels configuration');
    void app
      .reloadFileChannels()
      .catch((err: unknown) => {
        logger.error(
          { err: formatError(err), signal: 'SIGHUP' },
          'Unexpected error while reloading file channels configuration',
        );
      })
      .finally(() => {
        reloading = false;
      });
  };

  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);
  process.on('SIGHUP', onSigHup);

  try {
    await app.start();
  } catch (err) {
    removeSignalHandlers();
    await app.stop().catch(() => undefined);
    throw err;
  }
}

if (isMainModule()) {
  main().catch((err: unknown) => {
    const detail = redactSecretTokens(err instanceof Error ? (err.stack ?? err.message) : String(err));
    process.stderr.write(`Fatal error in KookPUBGBot: ${detail}\n`);
    process.exitCode = 1;
  });
}
