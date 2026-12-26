import { existsSync, readFileSync, realpathSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import pino from 'pino';
import {
  AdminApiConfigWatcher,
  loadAdminApiConfig,
  removeBotPidFile,
  writeBotPidFile,
  type AdminApiFileConfig,
} from './admin/admin-config.js';
import { BroadcastService, type BroadcastCandidateChannel } from './admin/broadcast-service.js';
import { deriveChannelHealthStatus } from './admin/dto-mappers.js';
import { AdminHttpServer } from './admin/http-server.js';
import type {
  AdminApiDeps,
  AdminChannelConfigView,
  AdminChannelRuntimeView,
} from './admin/routes.js';
import type {
  LlmChatMessage,
  LlmJsonCompletionRequest,
  LlmJsonCompletionResult,
} from './advice/llm-client.js';
import type { AdviceLogger } from './advice/types.js';
import {
  DEFAULT_CHANNEL_SIZE_TIER,
  DEFAULT_CHANNEL_TIER,
  DEFAULT_DAILY_MSG_CAP,
  defaultMaxAutoWatchForTier,
  loadFileChannelsConfig,
  type ChannelConfig,
  type ChannelDefaultsConfig,
  type LoadedChannelsResult,
} from './config/channels-config.js';
import {
  DEFAULT_MONTHLY_SUMMARY_ENABLED,
  DEFAULT_MONTHLY_SUMMARY_HOUR,
  DEFAULT_RETENTION_CONFIG,
  loadConfig,
  resolveLegacyPrimaryChannelId,
  type AppConfig,
  type DeploymentProfile,
  type LlmScope,
  type LlmStyle,
} from './config/env.js';
import {
  formatScheduleStatusSummary,
  formatTimestamp,
  MultiChannelCommandRouter,
} from './kook/command-handler.js';
import { GuildLifecycleService } from './kook/guild-lifecycle.js';
import {
  OnboardingWizard,
  type OnboardingWizardOptions,
  type OnboardingWizardPubgClientLike,
  type ReloadFileChannelsResult,
} from './kook/onboarding-wizard.js';
import { KookQuotaGuard } from './kook/quota-guard.js';
import { KookRestClient, type KookGuildView } from './kook/rest-client.js';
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
import { PubgClient, type PubgVerifyApiKeyResult } from './pubg/client.js';
import {
  PubgKeyPool,
  type AcquirePubgClientParams,
  type PooledPubgClientHandle,
} from './pubg/key-pool.js';
import { PubgReadCache } from './pubg/match-cache.js';
import { SharedPubgKeyManager } from './pubg/shared-key-pool.js';
import { AssetUrlCache } from './render/asset-url-cache.js';
import { PlaywrightCardRenderer } from './render/card-renderer.js';
import {
  ChannelManager,
  PublicModeReloadNotSupportedError,
  type ReconcileFileChannelsResult,
} from './runtime/channel-manager.js';
import {
  fingerprintSecret,
  redactSecretTokens,
  SecretBox,
} from './security/secret-box.js';
import type { SafeDnsLookupFn } from './security/ssrf-guard.js';
import { ArchiveBackupService } from './storage/archive-backup.js';
import { AuditLogStore } from './storage/audit-log-store.js';
import { BotInviteStore } from './storage/bot-invite-store.js';
import { BroadcastStore } from './storage/broadcast-store.js';
import { ChannelStore, type DynamicChannelRecord } from './storage/channel-store.js';
import { DataRetentionService } from './storage/data-retention.js';
import { openDatabase } from './storage/db.js';
import { GlobalMetaStore } from './storage/global-meta-store.js';
import { GuildStore } from './storage/guild-store.js';
import { InviteCodeStore } from './storage/invite-code-store.js';
import { SharedKeyStore } from './storage/shared-key-store.js';
import {
  SYSTEM_SETTING_KEYS,
  SystemSettingsStore,
  type DynamicSystemSettingsEnvDefaults,
} from './storage/system-settings-store.js';
import { UserBindingStore } from './storage/user-binding-store.js';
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
  'secret',
  'secretHash',
  'secretSalt',
  'adminSecret',
  'apiKeyEnc',
  'api_key_enc',
  'pathPrefix',
  '*.apiKey',
  '*.pubgApiKey',
  '*.llmApiKey',
  '*.botToken',
  '*.masterKey',
  '*.authorization',
  '*.pubg_api_key_enc',
  '*.llm_api_key_enc',
  '*.secret',
  '*.secretHash',
  '*.secretSalt',
  '*.adminSecret',
  '*.apiKeyEnc',
  '*.api_key_enc',
  '*.pathPrefix',
  'headers.authorization',
  'req.headers.authorization',
] as const;

const DEFAULT_MAX_STARTUP_JITTER_MS = 15_000;
const WIZARD_CLEANUP_INTERVAL_MS = 60_000;
const DEFAULT_ADMIN_API_WATCH_INTERVAL_MS = 2_000;
const DEFAULT_DAILY_MAINTENANCE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const MAX_WELCOME_CHANNELS = 8;

export type AppLogger = LoggerLike & PipelineLogger & AdviceLogger;

export type AppPubgClient = Pick<
  PubgClient,
  'fetchPlayersByNames' | 'fetchPlayersByIds' | 'fetchMatch' | 'openTelemetryStream'
> & {
  checkApiStatus?: PubgClient['checkApiStatus'];
  close?: () => Promise<void>;
};

export type AppPubgKeyPool = Pick<PubgKeyPool, 'acquireClient' | 'closeAll'> &
  Partial<
    Pick<
      PubgKeyPool,
      'getBucketMetric' | 'getBucketMetrics' | 'updateBucketMeta' | 'recordAuthError' | 'record429'
    >
  >;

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
      | 'getGuildList'
      | 'leaveGuild'
      | 'getCurrentUser'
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
  | 'getGuildList'
  | 'leaveGuild'
  | 'getCurrentUser'
  | 'getChannelView'
  | 'getUserView'
>;

export type AppCardRenderer = Pick<
  PlaywrightCardRenderer,
  'render' | 'renderDailySummary' | 'renderMonthlySummary' | 'close'
> &
  Partial<Pick<PlaywrightCardRenderer, 'getMetrics'>>;

export type AppKookWsClient = Pick<KookWsClient, 'start' | 'stop'> &
  Partial<Pick<KookWsClient, 'getMetrics'>>;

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
  dataRetentionService?: Pick<DataRetentionService, 'start' | 'stop'> &
    Partial<Pick<DataRetentionService, 'runOnce' | 'getLastRunAtUtc'>>;
  archiveBackupService?: Pick<ArchiveBackupService, 'start' | 'stop'> &
    Partial<Pick<ArchiveBackupService, 'getLastBackupAt'>>;
  quotaGuard?: KookQuotaGuard;
  adminApiConfigPath?: string;
  adminApiWatcherPollMs?: number;
  botPidFilePath?: string;
  dailyMaintenanceIntervalMs?: number;
  verifyPubgApiKey?: (apiKey: string) => Promise<PubgVerifyApiKeyResult>;
  broadcastSleepMs?: (ms: number) => Promise<void>;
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
  reloadAdminApiConfig(): Promise<void>;
  getAdminApiAddress(): AddressInfo | null;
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

function isLoopbackHost(host: string | undefined): boolean {
  if (!host) {
    return true;
  }
  const normalized = host.trim().toLowerCase();
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost';
}

function readContainerMemoryLimitBytes(): number | null {
  for (const cgroupPath of [
    '/sys/fs/cgroup/memory.max',
    '/sys/fs/cgroup/memory/memory.limit_in_bytes',
  ]) {
    try {
      const raw = readFileSync(cgroupPath, 'utf8').trim();
      if (!raw || raw === 'max') {
        continue;
      }
      const parsed = Number.parseInt(raw, 10);
      // Ignore unset sentinel values (~2^63) reported by cgroup v1.
      if (Number.isSafeInteger(parsed) && parsed > 0 && parsed < 1024 ** 5) {
        return parsed;
      }
    } catch {
      // Ignore missing cgroup files on non-Linux/non-container hosts.
    }
  }
  return null;
}

function escapeKMarkdownBasic(text: string): string {
  return text.replace(/([\\*_~`[\]()>-])/g, '\\$1');
}

function buildWelcomeCardJson(guild: KookGuildView): string {
  const textChannels = guild.channels.filter((ch) => ch.type === 1 && !ch.isCategory);
  const buttons = textChannels.slice(0, MAX_WELCOME_CHANNELS).map((ch) => ({
    type: 'button',
    theme: 'primary',
    value: `w:pick:${guild.id}:${ch.id}`,
    click: 'return-val',
    text: { type: 'plain-text', content: (ch.name || ch.id).slice(0, 20) },
  }));
  const bodyLines = [
    `感谢将 Bot 加入服务器「**${escapeKMarkdownBasic(guild.name || guild.id)}**」！`,
    buttons.length > 0
      ? '请点击下方需要开启战绩播报的文字频道，开始私信配置向导：'
      : '暂未检测到可用的文字频道，请前往目标文字频道发送 `!pubg setup` 开始配置。',
  ];
  if (textChannels.length > MAX_WELCOME_CHANNELS) {
    bodyLines.push(`（当前仅展示前 ${MAX_WELCOME_CHANNELS} 个文字频道）`);
  }
  const modules: Record<string, unknown>[] = [
    {
      type: 'header',
      text: { type: 'plain-text', content: '🎮 欢迎使用 KookPUBGBot' },
    },
    {
      type: 'section',
      text: { type: 'kmarkdown', content: bodyLines.join('\n') },
    },
  ];
  if (buttons.length > 0) {
    for (let i = 0; i < buttons.length; i += 4) {
      modules.push({
        type: 'action-group',
        elements: buttons.slice(i, i + 4),
      });
    }
  }
  modules.push({
    type: 'context',
    elements: [
      {
        type: 'kmarkdown',
        content: '也可直接前往任意目标文字频道发送 `!pubg setup` 立即启动配置并成为该频道管理员。',
      },
    ],
  });
  return JSON.stringify([{ type: 'card', theme: 'primary', size: 'lg', modules }]);
}

function buildPublicModeDefaults(config: AppConfig): ChannelDefaultsConfig {
  return {
    pubgPlatform: config.pubgPlatform,
    interactionMode: config.interactionMode,
    pubgRateLimitRpm: 10,
    ...(config.pubgHttpProxy ? { pubgHttpProxy: config.pubgHttpProxy } : {}),
    adminKookIds: [...config.superAdminKookIds],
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
    tier: DEFAULT_CHANNEL_TIER,
    sizeTier: DEFAULT_CHANNEL_SIZE_TIER,
    maxAutoWatch: defaultMaxAutoWatchForTier('shared_trial'),
    useSharedPubgPool: false,
    sharedPubgKeyId: null,
    dailyMsgCap: 150,
    timezone: config.timezone,
    adviceMode: config.adviceMode,
    ...(config.llm
      ? {
          llm: {
            baseUrl: config.llm.baseUrl,
            apiKey: config.llm.apiKey,
            model: config.llm.model,
            scope: config.llm.scope,
            style: config.llm.style,
            timeoutMs: config.llm.timeoutMs,
            maxRetries: config.llm.maxRetries,
            allowPrivateUrl: false,
            ...(config.llm.extraPrompt !== undefined ? { extraPrompt: config.llm.extraPrompt } : {}),
            ...(config.llm.httpProxy !== undefined ? { httpProxy: config.llm.httpProxy } : {}),
          },
        }
      : {}),
    allowPrivateLlmUrl: false,
  };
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
    sendChannelImage: (channelId, url, options) =>
      options !== undefined
        ? client.sendChannelImage(channelId, url, options)
        : client.sendChannelImage(channelId, url),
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
    getGuildList: client.getGuildList
      ? (page, pageSize) => client.getGuildList!(page, pageSize)
      : async (page, pageSize) => ({
          items: [],
          meta: { page: page ?? 1, pageTotal: 0, pageSize: pageSize ?? 50, total: 0 },
        }),
    leaveGuild: client.leaveGuild
      ? (guildId) => client.leaveGuild!(guildId)
      : async () => {
          throw new Error('KookRestClient.leaveGuild is not available on the provided override');
        },
    getCurrentUser: client.getCurrentUser
      ? () => client.getCurrentUser!()
      : async () => {
          throw new Error('KookRestClient.getCurrentUser is not available on the provided override');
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

function mapFileConfigToAdminView(
  cfg: ChannelConfig,
  autoPushPaused: boolean,
  fallbackIso: string,
): AdminChannelConfigView {
  const tier = cfg.tier ?? DEFAULT_CHANNEL_TIER;
  return {
    channelId: cfg.channelId,
    guildId: cfg.guildId ?? '',
    channelName: cfg.name ?? null,
    source: cfg.source,
    enabled: cfg.enabled,
    autoPushPaused,
    tier,
    sizeTier: cfg.sizeTier ?? DEFAULT_CHANNEL_SIZE_TIER,
    maxAutoWatch: cfg.maxAutoWatch ?? defaultMaxAutoWatchForTier(tier),
    useSharedPubgPool: cfg.useSharedPubgPool ?? false,
    sharedPubgKeyId: cfg.sharedPubgKeyId ?? null,
    pubgPlatform: cfg.pubgPlatform,
    pubgApiKey: cfg.pubgApiKey || null,
    useDefaultPubgKey: false,
    llmApiKey: cfg.llm?.apiKey ?? null,
    useDefaultLlm: false,
    adviceMode: cfg.adviceMode,
    dailySummaryEnabled: cfg.dailySummaryEnabled,
    monthlySummaryEnabled: cfg.monthlySummaryEnabled ?? DEFAULT_MONTHLY_SUMMARY_ENABLED,
    pollIntervalSec: cfg.pollIntervalSec,
    pollActiveIdleMinutes: cfg.pollActiveIdleMinutes,
    maxMatchAgeMinutes: cfg.maxMatchAgeMinutes,
    includeIbr: cfg.includeIbr,
    includeArcade: cfg.includeArcade,
    includeCustom: cfg.includeCustom,
    timezone: cfg.timezone,
    llmBaseUrl: cfg.llm?.baseUrl ?? null,
    llmModel: cfg.llm?.model ?? null,
    llmScope: cfg.llm?.scope ?? 'both',
    llmStyle: cfg.llm?.style ?? 'balanced',
    allowPrivateLlmUrl: cfg.llm?.allowPrivateUrl ?? false,
    dailyMsgCap: cfg.dailyMsgCap ?? DEFAULT_DAILY_MSG_CAP,
    ownerKookId: null,
    adminKookIds: [...cfg.adminKookIds],
    inviteCodeUsed: null,
    hibernatedAt: null,
    lastMatchAt: null,
    lastCommandAt: null,
    createdAt: fallbackIso,
    updatedAt: fallbackIso,
  };
}

function mapDynamicRecordToAdminView(
  record: DynamicChannelRecord,
  autoPushPaused: boolean,
): AdminChannelConfigView {
  return {
    channelId: record.channelId,
    guildId: record.guildId,
    channelName: record.channelName,
    source: 'dynamic',
    enabled: record.enabled,
    autoPushPaused,
    tier: record.tier,
    sizeTier: record.sizeTier,
    maxAutoWatch: record.maxAutoWatch,
    useSharedPubgPool: record.useSharedPubgPool,
    sharedPubgKeyId: record.sharedPubgKeyId,
    pubgPlatform: record.pubgPlatform,
    pubgApiKey: record.pubgApiKey,
    useDefaultPubgKey: record.useDefaultPubgKey,
    llmApiKey: record.llmApiKey,
    useDefaultLlm: record.useDefaultLlm,
    adviceMode: record.adviceMode,
    dailySummaryEnabled: record.dailySummaryEnabled,
    monthlySummaryEnabled: record.monthlySummaryEnabled,
    pollIntervalSec: record.pollIntervalSec,
    pollActiveIdleMinutes: record.pollActiveIdleMinutes,
    maxMatchAgeMinutes: record.maxMatchAgeMinutes,
    includeIbr: record.includeIbr,
    includeArcade: record.includeArcade,
    includeCustom: record.includeCustom,
    timezone: record.timezone,
    llmBaseUrl: record.llmBaseUrl,
    llmModel: record.llmModel,
    llmScope: record.llmScope,
    llmStyle: record.llmStyle,
    allowPrivateLlmUrl: record.allowPrivateLlmUrl,
    dailyMsgCap: record.dailyMsgCap,
    ownerKookId: record.ownerKookId,
    adminKookIds: [...record.adminKookIds],
    inviteCodeUsed: record.inviteCodeUsed,
    hibernatedAt: record.hibernatedAt,
    lastMatchAt: record.lastMatchAt,
    lastCommandAt: record.lastCommandAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export async function createApp(
  config: AppConfig,
  overrides?: AppOverrides,
): Promise<BotApp> {
  const logger: AppLogger = overrides?.logger ?? createAppLogger(config.logLevel);
  const nowMs = overrides?.nowMs ?? (() => Date.now());
  const nowIso = (): string => new Date(nowMs()).toISOString();
  const bootIso = nowIso();
  const env = overrides?.env ?? process.env;
  const cwd = overrides?.cwd ?? process.cwd();
  const currentVersion = overrides?.currentVersion ?? readLocalVersion();
  const deploymentProfile: DeploymentProfile = config.deploymentProfile ?? 'private';

  const resolvedAdminApiConfigPath = overrides?.adminApiConfigPath
    ? resolve(overrides.adminApiConfigPath)
    : config.adminApiConfigPath
      ? resolve(cwd, config.adminApiConfigPath)
      : undefined;
  const resolvedBotPidFilePath = overrides?.botPidFilePath
    ? resolve(overrides.botPidFilePath)
    : config.botPidFilePath
      ? resolve(cwd, config.botPidFilePath)
      : undefined;

  // 1. Load file / legacy single-channel configuration ONLY in private mode.
  let loaded: LoadedChannelsResult;
  if (deploymentProfile === 'public') {
    const channelsPath = resolve(cwd, config.channelsFilePath);
    const fileExists = existsSync(channelsPath);
    if (fileExists) {
      logger.warn(
        { channelsFilePath: channelsPath },
        'DEPLOYMENT_PROFILE=public ignores data/channels.json and legacy single-channel .env config; migrate existing channels to SQLite via npm run init',
      );
    }
    const defaults = buildPublicModeDefaults(config);
    loaded = {
      fileExists,
      filePath: channelsPath,
      channels: [],
      defaults: {
        ...defaults,
        monthlySummaryEnabled: defaults.monthlySummaryEnabled ?? DEFAULT_MONTHLY_SUMMARY_ENABLED,
        tier: defaults.tier ?? DEFAULT_CHANNEL_TIER,
        sizeTier: defaults.sizeTier ?? DEFAULT_CHANNEL_SIZE_TIER,
        maxAutoWatch: defaults.maxAutoWatch ?? 10,
        useSharedPubgPool: defaults.useSharedPubgPool ?? false,
        sharedPubgKeyId: defaults.sharedPubgKeyId ?? null,
        dailyMsgCap: defaults.dailyMsgCap ?? 150,
      },
      warnings: [],
      legacyPrimaryChannelId: undefined,
    };
  } else {
    loaded = loadFileChannelsConfig(config, env, cwd);
    for (const warning of loaded.warnings) {
      logger.warn(redactSecretTokens(warning));
    }
  }

  let currentFileChannels: ChannelConfig[] = [...loaded.channels];

  // 2. Determine legacy primary channel attribution for v1 -> v2 lossless migration (private mode only).
  const legacyPrimaryChannelId =
    deploymentProfile === 'public'
      ? undefined
      : (loaded.legacyPrimaryChannelId ?? resolveLegacyPrimaryChannelId(config, loaded.channels));

  // 3. Open SQLite database (runs chain migrations up to v4).
  const db = overrides?.db ?? openDatabase(config.dbPath, { legacyPrimaryChannelId, logger });
  const ownsDb = overrides?.db === undefined;

  const retention = config.retention ?? DEFAULT_RETENTION_CONFIG;
  const monthlySummaryEnabled = config.monthlySummaryEnabled ?? DEFAULT_MONTHLY_SUMMARY_ENABLED;
  const monthlySummaryHour = config.monthlySummaryHour ?? DEFAULT_MONTHLY_SUMMARY_HOUR;
  const defaultPubgHttpProxy = loaded.defaults.pubgHttpProxy ?? config.pubgHttpProxy;

  const systemSettingsEnvDefaults: DynamicSystemSettingsEnvDefaults = {
    inviteCodeRequired: config.inviteCodeRequired,
    limits: {
      maxActiveChannels: config.maxActiveChannels,
    },
  };

  let secretBox: SecretBox | null = null;
  let channelStore: ChannelStore;
  let globalMetaStore: GlobalMetaStore;
  let inviteCodeStore: InviteCodeStore;
  let userBindingStore: UserBindingStore;
  let sharedKeyStore: SharedKeyStore;
  let systemSettingsStore: SystemSettingsStore;
  let botInviteStore: BotInviteStore;
  let guildStore: GuildStore;
  let broadcastStore: BroadcastStore;
  let auditLogStore: AuditLogStore;
  let pubgKeyPool: AppPubgKeyPool;
  let sharedPubgKeyManager: SharedPubgKeyManager | undefined;
  let assetUrlCache: AssetUrlCache;
  let quotaGuard: KookQuotaGuard;
  let cardRenderer: AppCardRenderer;
  let kookClient: FullKookRestClient;
  let channelManager!: ChannelManager;
  let dataRetentionService: Pick<DataRetentionService, 'start' | 'stop'> &
    Partial<Pick<DataRetentionService, 'runOnce' | 'getLastRunAtUtc'>>;
  let archiveBackupService: Pick<ArchiveBackupService, 'start' | 'stop'> &
    Partial<Pick<ArchiveBackupService, 'getLastBackupAt'>>;
  let guildLifecycleService!: GuildLifecycleService;
  let onboardingWizard!: OnboardingWizard;
  let commandRouter!: MultiChannelCommandRouter;
  let broadcastService!: BroadcastService;
  let adminHttpServer: AdminHttpServer | null = null;
  let adminApiWatcher: AdminApiConfigWatcher | null = null;
  let currentAdminApiConfig: AdminApiFileConfig | null = null;
  let wsClient: AppKookWsClient | null = null;
  let updateChecker: UpdateChecker | null = null;
  let shouldStartWs = false;
  let enabledDynamicCount = 0;
  let wrotePidFile = false;

  const botIdentity: { userId: string | null; username: string | null; clientId: string | null } = {
    userId: null,
    username: null,
    clientId: null,
  };

  const inFlightCommandTasks = new Set<Promise<void>>();
  let startedAtMs: number | null = null;
  let wizardCleanupTimer: ReturnType<typeof setInterval> | null = null;
  let dailyMaintenanceTimer: ReturnType<typeof setInterval> | null = null;
  let inFlightMaintenance: Promise<void> | null = null;

  let started = false;
  let stopRequested = false;
  let startPromise: Promise<void> | null = null;
  let stopPromise: Promise<void> | null = null;
  let dbClosed = false;
  let llmOverrideClosed = false;

  const readAutoPushPausedMap = (): Map<string, boolean> => {
    const map = new Map<string, boolean>();
    try {
      const rows = db
        .prepare("SELECT channel_id, value FROM channel_meta WHERE key = 'auto_push_paused'")
        .all() as Array<{ channel_id: string; value: string }>;
      for (const row of rows) {
        map.set(row.channel_id, row.value === '1' || row.value === 'true');
      }
    } catch {
      // Ignore if table unavailable during teardown.
    }
    return map;
  };

  const readAutoPushPausedForChannel = (channelId: string): boolean => {
    const runtime = channelManager.getChannel(channelId);
    if (runtime) {
      return runtime.matchStore.isAutoPushPaused();
    }
    try {
      const row = db
        .prepare("SELECT value FROM channel_meta WHERE channel_id = ? AND key = 'auto_push_paused'")
        .get(channelId) as { value: string } | undefined;
      return row?.value === '1' || row?.value === 'true';
    } catch {
      return false;
    }
  };

  const collectSecretsToRedact = (): string[] => {
    const secrets: string[] = [config.kookBotToken];
    if (config.pubgApiKey) secrets.push(config.pubgApiKey);
    if (config.llm?.apiKey) secrets.push(config.llm.apiKey);
    for (const ch of currentFileChannels) {
      if (ch.pubgApiKey) secrets.push(ch.pubgApiKey);
      if (ch.llm?.apiKey) secrets.push(ch.llm.apiKey);
    }
    return secrets;
  };

  const sendSystemAlertBestEffort = async (text: string): Promise<void> => {
    if (!config.systemNotifyChannelId || stopRequested) {
      return;
    }
    try {
      await kookClient.sendChannelMessage(config.systemNotifyChannelId, text);
    } catch (err) {
      logger.warn(
        { err: formatError(err), channelId: config.systemNotifyChannelId },
        'Failed to deliver system alert notification',
      );
    }
  };

  const listAllChannelViews = (): AdminChannelConfigView[] => {
    const pausedMap = readAutoPushPausedMap();
    const byId = new Map<string, AdminChannelConfigView>();

    if (deploymentProfile !== 'public') {
      for (const cfg of currentFileChannels) {
        const rt = channelManager.getChannel(cfg.channelId);
        const paused = rt ? rt.matchStore.isAutoPushPaused() : (pausedMap.get(cfg.channelId) ?? false);
        byId.set(cfg.channelId, mapFileConfigToAdminView(cfg, paused, bootIso));
      }
    }

    for (const rec of channelStore.listAll()) {
      if (byId.has(rec.channelId)) {
        continue;
      }
      const rt = channelManager.getChannel(rec.channelId);
      const paused = rt ? rt.matchStore.isAutoPushPaused() : (pausedMap.get(rec.channelId) ?? false);
      byId.set(rec.channelId, mapDynamicRecordToAdminView(rec, paused));
    }

    return Array.from(byId.values());
  };

  const getChannelConfigViewById = (channelId: string): AdminChannelConfigView | null => {
    if (deploymentProfile !== 'public') {
      const fileCfg = currentFileChannels.find((c) => c.channelId === channelId);
      if (fileCfg) {
        return mapFileConfigToAdminView(fileCfg, readAutoPushPausedForChannel(channelId), bootIso);
      }
    }
    const rec = channelStore.findByChannelId(channelId);
    if (!rec) {
      return null;
    }
    return mapDynamicRecordToAdminView(rec, readAutoPushPausedForChannel(channelId));
  };

  const getChannelRuntimeView = (channelId: string): AdminChannelRuntimeView | null => {
    const rt = channelManager.getChannel(channelId);
    if (!rt) {
      return null;
    }
    const snap = rt.getHealthSnapshot();
    return {
      status: snap.status,
      llmCircuitState: snap.llmCircuitState ?? null,
      pushedCount: snap.pushedMatchCount,
      lastError: snap.lastError,
      consecutiveFailures: snap.consecutiveFailures,
      autoPushPaused: rt.matchStore.isAutoPushPaused(),
    };
  };

  const buildBroadcastCandidates = (): BroadcastCandidateChannel[] => {
    const channels = listAllChannelViews();
    const guildExitedMap = new Map<string, string | null>();
    try {
      const rows = db
        .prepare('SELECT guild_id, exited_at FROM guilds')
        .all() as Array<{ guild_id: string; exited_at: string | null }>;
      for (const row of rows) {
        guildExitedMap.set(row.guild_id, row.exited_at);
      }
    } catch {
      // Ignore if unavailable.
    }
    return channels.map((ch) => {
      const rt = getChannelRuntimeView(ch.channelId);
      return {
        channelId: ch.channelId,
        guildId: ch.guildId,
        channelName: ch.channelName,
        tier: ch.tier,
        status: deriveChannelHealthStatus({
          guildExitedAt: guildExitedMap.get(ch.guildId) ?? null,
          hibernatedAt: ch.hibernatedAt,
          runtimeStatus: rt?.status ?? null,
          enabled: ch.enabled,
        }),
        enabled: ch.enabled,
      };
    });
  };

  const buildCommandRouter = (): MultiChannelCommandRouter =>
    new MultiChannelCommandRouter({
      channelManager,
      restClient: kookClient,
      onboardingWizard,
      guildLifecycleService,
      userBindingStore,
      botUserId: botIdentity.userId,
      quotaGuard,
      onCommandActivity: (channelId) => channelManager.recordCommandActivity(channelId),
      wakeChannelIfHibernated: (channelId) => channelManager.wakeChannel(channelId),
      handleClaimDm: (authorId, guildId) =>
        guildLifecycleService.handleClaimCommand(authorId, guildId),
      superAdminKookIds: config.superAdminKookIds,
      logger,
      startedAtMs: () => startedAtMs,
      nowMs,
      appVersion: currentVersion,
    });

  async function reloadFileChannelsOrThrow(): Promise<
    ReconcileFileChannelsResult & { totalFileChannels: number }
  > {
    if (deploymentProfile === 'public') {
      throw new PublicModeReloadNotSupportedError();
    }
    const next = loadFileChannelsConfig(config, env, cwd);
    for (const warning of next.warnings) {
      logger.warn(redactSecretTokens(warning));
    }
    const reconciled = await channelManager.reconcileFileChannels(next.channels, next.defaults);
    currentFileChannels = [...next.channels];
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
    if (deploymentProfile === 'public') {
      logger.warn(
        'Ignoring reloadFileChannels() in DEPLOYMENT_PROFILE=public; SQLite is the single source of truth',
      );
      return {
        added: [],
        updated: [],
        removed: [],
        unchanged: [],
        skippedOverCapacity: [],
      };
    }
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

  async function reloadAdminApiConfig(): Promise<void> {
    if (adminApiWatcher !== null) {
      await adminApiWatcher.triggerReload();
      return;
    }
    if (!resolvedAdminApiConfigPath || adminHttpServer === null) {
      return;
    }
    const nextConfig = loadAdminApiConfig(resolvedAdminApiConfigPath);
    await adminHttpServer.applyConfig(nextConfig);
    currentAdminApiConfig = nextConfig;
  }

  function getAdminApiAddress(): AddressInfo | null {
    return adminHttpServer?.getAddress() ?? null;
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

  const clearWizardCleanupTimer = (): void => {
    if (wizardCleanupTimer !== null) {
      clearInterval(wizardCleanupTimer);
      wizardCleanupTimer = null;
    }
  };

  const clearDailyMaintenanceTimer = (): void => {
    if (dailyMaintenanceTimer !== null) {
      clearInterval(dailyMaintenanceTimer);
      dailyMaintenanceTimer = null;
    }
  };

  const runDailyMaintenance = async (): Promise<void> => {
    if (stopRequested || inFlightMaintenance !== null) {
      return;
    }
    const task = (async (): Promise<void> => {
      try {
        await channelManager.runIdleHibernationCheck();
      } catch (err) {
        logger.warn({ err: formatError(err) }, 'Daily idle hibernation check encountered an error');
      }
      if (stopRequested) {
        return;
      }
      try {
        await guildLifecycleService.reconcileGuildsWithKook();
      } catch (err) {
        logger.warn({ err: formatError(err) }, 'Daily guild reconciliation encountered an error');
      }
    })().finally(() => {
      inFlightMaintenance = null;
    });
    inFlightMaintenance = task;
    await task;
  };

  try {
    // 4. SecretBox & encrypted record fail-fast verification.
    secretBox = config.configMasterKey ? new SecretBox(config.configMasterKey) : null;
    channelStore = new ChannelStore(db, secretBox, nowIso);
    userBindingStore = new UserBindingStore(db, nowIso);
    sharedKeyStore = new SharedKeyStore(db, nowIso);
    systemSettingsStore = new SystemSettingsStore(db, nowIso);
    botInviteStore = new BotInviteStore(db, nowIso);
    guildStore = new GuildStore(db, nowIso);
    broadcastStore = new BroadcastStore(db, nowIso);
    auditLogStore = new AuditLogStore(db, nowIso);
    globalMetaStore = new GlobalMetaStore(db);
    inviteCodeStore = new InviteCodeStore(db, nowIso);

    const hasEncryptedChannelRecords = channelStore.hasEncryptedRecords();
    const hasSharedKeyRecords = Boolean(
      db.prepare('SELECT 1 FROM shared_pubg_keys LIMIT 1').get(),
    );

    if (!secretBox) {
      if (hasEncryptedChannelRecords) {
        throw new Error(
          'Encrypted channel secrets exist in SQLite, but CONFIG_MASTER_KEY is not configured. Please restore CONFIG_MASTER_KEY before starting.',
        );
      }
      if (hasSharedKeyRecords) {
        throw new Error(
          'Encrypted shared PUBG API keys exist in SQLite, but CONFIG_MASTER_KEY is not configured. Please restore CONFIG_MASTER_KEY before starting.',
        );
      }
      logger.warn(
        'CONFIG_MASTER_KEY not configured; dynamic channels and shared PUBG key pool cannot persist encrypted keys',
      );
    } else if (hasEncryptedChannelRecords) {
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
    pubgKeyPool =
      overrides?.pubgKeyPool ??
      (overrides?.pubgClient
        ? createSinglePubgClientPoolAdapter(overrides.pubgClient)
        : new PubgKeyPool({
            defaultRateLimitRpm: loaded.defaults.pubgRateLimitRpm,
            nowMs,
          }));

    assetUrlCache = new AssetUrlCache({ nowMs });

    quotaGuard =
      overrides?.quotaGuard ??
      new KookQuotaGuard({
        nowMs,
        onGuardLevelChange: async (event) => {
          logger.warn(
            {
              previousLevel: event.previousLevel,
              level: event.level,
              estimatedEffectiveUsed: event.estimatedEffectiveUsed,
              dailyLimit: event.dailyLimit,
              usageRatio: event.usageRatio,
            },
            'KOOK daily quota guard level changed',
          );
          try {
            auditLogStore.append({
              source: 'system_security',
              actor: 'system',
              action: 'kook_quota.guard_level_change',
              targetType: 'system',
              targetId: null,
              payloadSummary: {
                previousLevel: event.previousLevel,
                level: event.level,
                estimatedEffectiveUsed: event.estimatedEffectiveUsed,
                dailyLimit: event.dailyLimit,
                usageRatio: event.usageRatio,
              },
              result: 'ok',
            });
          } catch {
            // Best-effort audit logging.
          }
          if (event.level !== 'normal') {
            const pct = (event.usageRatio * 100).toFixed(1);
            await sendSystemAlertBestEffort(
              `⚠️ **KOOK 日配额护栏告警**（级别：\`${event.level}\`）\n- 等效已用：\`${event.estimatedEffectiveUsed.toFixed(1)} / ${event.dailyLimit}\`（${pct}%）\n- 窗口重置 UTC：\`${event.windowResetUtc}\``,
            );
          }
        },
      });

    kookClient = overrides?.kookClient
      ? adaptKookRestClient(overrides.kookClient)
      : new KookRestClient({
          botToken: config.kookBotToken,
          nowMs,
          quotaGuard,
        });

    if (secretBox) {
      const initialSharedPoolPaused =
        systemSettingsStore.get<boolean>(SYSTEM_SETTING_KEYS.sharedPoolPaused) === true;
      const poolWithMetrics =
        typeof pubgKeyPool.getBucketMetric === 'function' &&
        typeof pubgKeyPool.updateBucketMeta === 'function' &&
        typeof pubgKeyPool.recordAuthError === 'function' &&
        typeof pubgKeyPool.record429 === 'function'
          ? {
              getBucketMetric: pubgKeyPool.getBucketMetric.bind(pubgKeyPool),
              updateBucketMeta: pubgKeyPool.updateBucketMeta.bind(pubgKeyPool),
              recordAuthError: pubgKeyPool.recordAuthError.bind(pubgKeyPool),
              record429: pubgKeyPool.record429.bind(pubgKeyPool),
            }
          : undefined;

      sharedPubgKeyManager = new SharedPubgKeyManager({
        store: sharedKeyStore,
        secretBox,
        ...(poolWithMetrics ? { keyPool: poolWithMetrics } : {}),
        listChannelsUsingKey: (keyId) =>
          channelStore.listUsingSharedKey(keyId).map((c) => c.channelId),
        getBoundChannelCount: (keyId) => channelStore.listUsingSharedKey(keyId).length,
        reassignChannelKey: async (channelId, toKeyId) => {
          const updated = channelStore.updateChannel(channelId, { sharedPubgKeyId: toKeyId });
          if (toKeyId === null) {
            await channelManager.disableDynamicChannel(channelId);
          } else {
            await channelManager.upsertDynamicChannel(updated);
          }
        },
        ...(defaultPubgHttpProxy ? { proxyUrl: defaultPubgHttpProxy } : {}),
        onAlert: async (event) => {
          logger.warn(
            { type: event.type, keyId: event.keyId, details: event.details },
            redactSecretTokens(event.message),
          );
          await sendSystemAlertBestEffort(`⚠️ ${redactSecretTokens(event.message)}`);
        },
        onAudit: (entry) => {
          try {
            auditLogStore.append({
              source: 'system_security',
              actor: 'system',
              action: entry.action,
              targetType: 'shared_key',
              targetId: entry.targetId,
              payloadSummary: entry.summary ?? null,
              result: entry.result,
              errorMessage: entry.errorMessage ?? null,
            });
          } catch {
            // Best-effort audit logging.
          }
        },
        onSharedPoolPausedChange: async (paused) => {
          await channelManager.setSharedPoolPaused(paused);
        },
        initialPaused: initialSharedPoolPaused,
        nowMs,
      });
    }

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
        concurrency: config.renderConcurrency ?? 1,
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
      ...(sharedPubgKeyManager ? { sharedPubgKeyManager } : {}),
      quotaGuard,
      systemSettingsStore,
      assetUrlCache,
      guildStore,
      logger,
      nowMs,
      maxStartupJitterMs: overrides?.maxStartupJitterMs ?? DEFAULT_MAX_STARTUP_JITTER_MS,
      runPollersImmediatelyOnStart: overrides?.runPollerImmediatelyOnStart ?? true,
      ...(llmFetchImpl ? { llmFetchImpl } : {}),
      ...(overrides?.llmLookupImpl ? { llmLookupImpl: overrides.llmLookupImpl } : {}),
      onSharedKeyAuthError: async (keyId, errorMessage) => {
        if (sharedPubgKeyManager) {
          await sharedPubgKeyManager.handleKeyAuthError(keyId, errorMessage);
        }
      },
    });

    dataRetentionService =
      overrides?.dataRetentionService ??
      new DataRetentionService({
        db,
        retention,
        globalTimezone: config.timezone,
        getChannelPolicy: (channelId) => channelManager.getChannelRetentionPolicy(channelId),
        ...(config.archiveDir ? { archiveDir: resolve(cwd, config.archiveDir) } : {}),
        logger,
        nowMs,
      });

    archiveBackupService =
      overrides?.archiveBackupService ??
      new ArchiveBackupService({
        db,
        archiveDir: config.archiveDir ? resolve(cwd, config.archiveDir) : null,
        timezone: config.timezone,
        logger,
        nowMs,
      });

    guildLifecycleService = new GuildLifecycleService({
      guildStore,
      inviteCodeStore,
      botInviteStore,
      systemSettingsStore,
      auditLogStore,
      kookClient,
      quotaGuard,
      onStopGuildChannels: (guildId) => channelManager.stopGuildChannels(guildId),
      onStopDeletedChannel: async (_guildId, channelId) => {
        await channelManager.stopDeletedChannel(channelId);
        if (!channelManager.isFileManagedChannel(channelId) && channelStore.findByChannelId(channelId)) {
          channelStore.setEnabled(channelId, false);
        }
      },
      onSendWelcomeCard: async (guild) => {
        const chat = await kookClient.createUserChat(guild.userId);
        if (chat.isTargetBlocked) {
          logger.info(
            { guildId: guild.id, ownerId: guild.userId },
            'Guild owner blocks direct messages; skipping welcome card',
          );
          return;
        }
        await kookClient.sendDirectMessage(chat.chatCode, buildWelcomeCardJson(guild), {
          type: 10,
        });
      },
      ...(config.systemNotifyChannelId
        ? { systemNotifyChannelId: config.systemNotifyChannelId }
        : {}),
      settingsEnvDefaults: systemSettingsEnvDefaults,
      nowMs,
      logger,
    });

    const defaultPubgApiKey = loaded.defaults.pubgApiKey ?? config.pubgApiKey;
    const defaultLlm = resolveDefaultLlmForWizard(config, loaded);

    const sharedPubgPoolClient: OnboardingWizardPubgClientLike | undefined = sharedPubgKeyManager
      ? {
          async verifyApiKey(timeoutMs?: number) {
            const assigned = sharedPubgKeyManager!.assignKeyForChannel('__wizard__');
            if (!assigned) {
              throw new Error('No healthy shared PUBG API key available');
            }
            const apiKey = sharedPubgKeyManager!.decryptApiKey(assigned);
            const handle = pubgKeyPool.acquireClient({
              apiKey,
              rateLimitRpm: assigned.configuredRpm,
              ...(defaultPubgHttpProxy ? { proxyUrl: defaultPubgHttpProxy } : {}),
              label: assigned.label,
              isSharedPool: true,
              healthStatus: assigned.healthStatus,
            });
            try {
              return await handle.client.verifyApiKey(timeoutMs);
            } finally {
              handle.release();
            }
          },
          async fetchPlayersByNames(platform, names, options) {
            const assigned = sharedPubgKeyManager!.assignKeyForChannel('__wizard__');
            if (!assigned) {
              throw new Error('No healthy shared PUBG API key available');
            }
            const apiKey = sharedPubgKeyManager!.decryptApiKey(assigned);
            const handle = pubgKeyPool.acquireClient({
              apiKey,
              rateLimitRpm: assigned.configuredRpm,
              ...(defaultPubgHttpProxy ? { proxyUrl: defaultPubgHttpProxy } : {}),
              label: assigned.label,
              isSharedPool: true,
              healthStatus: assigned.healthStatus,
            });
            try {
              return await handle.client.fetchPlayersByNames(platform, names, options);
            } finally {
              handle.release();
            }
          },
        }
      : undefined;

    onboardingWizard = new OnboardingWizard({
      db,
      restClient: kookClient,
      channelStore,
      inviteCodeStore,
      channelManager,
      guildLifecycleService,
      handleClaimDm: (authorId, guildId) =>
        guildLifecycleService.handleClaimCommand(authorId, guildId),
      isInviteCodeRequired: () =>
        systemSettingsStore.getMergedSettings(systemSettingsEnvDefaults).inviteCodeRequired,
      ...(sharedPubgPoolClient ? { sharedPubgPoolClient } : {}),
      config: {
        selfServeOnboardingEnabled: config.selfServeOnboardingEnabled,
        inviteCodeRequired: config.inviteCodeRequired,
        hasMasterKey: secretBox !== null,
        superAdminKookIds: config.superAdminKookIds,
        dynamicAllowDefaultPubgKey: config.dynamicAllowDefaultPubgKey,
        dynamicAllowDefaultLlm: config.dynamicAllowDefaultLlm,
        sharedPubgPoolAvailable: Boolean(sharedPubgKeyManager),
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
          tier: loaded.defaults.tier ?? DEFAULT_CHANNEL_TIER,
          sizeTier: loaded.defaults.sizeTier ?? DEFAULT_CHANNEL_SIZE_TIER,
          maxAutoWatch:
            loaded.defaults.maxAutoWatch ??
            defaultMaxAutoWatchForTier(loaded.defaults.tier ?? DEFAULT_CHANNEL_TIER),
          dailyMsgCap: loaded.defaults.dailyMsgCap ?? DEFAULT_DAILY_MSG_CAP,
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

    commandRouter = buildCommandRouter();

    broadcastService = new BroadcastService({
      broadcastStore,
      kookClient,
      listCandidateChannels: buildBroadcastCandidates,
      getQuotaSnapshot: () => quotaGuard.getSnapshot(),
      systemNotifyChannelId: config.systemNotifyChannelId ?? null,
      nowMs,
      ...(overrides?.broadcastSleepMs ? { sleepMs: overrides.broadcastSleepMs } : {}),
      auditLogStore,
      extraSecretsToRedact: collectSecretsToRedact,
      logger,
    });

    // 7. Admin API server & config watcher (always constructed cleanly; only binds when enabled: true).
    const initialAdminConfig: AdminApiFileConfig | null = resolvedAdminApiConfigPath
      ? loadAdminApiConfig(resolvedAdminApiConfigPath)
      : null;
    currentAdminApiConfig = initialAdminConfig;

    const adminPubgPool =
      typeof pubgKeyPool.getBucketMetric === 'function' &&
      typeof pubgKeyPool.getBucketMetrics === 'function' &&
      typeof pubgKeyPool.updateBucketMeta === 'function'
        ? {
            getBucketMetric: pubgKeyPool.getBucketMetric.bind(pubgKeyPool),
            getBucketMetrics: pubgKeyPool.getBucketMetrics.bind(pubgKeyPool),
            updateBucketMeta: pubgKeyPool.updateBucketMeta.bind(pubgKeyPool),
          }
        : undefined;

    const adminRetentionHook =
      typeof dataRetentionService.runOnce === 'function'
        ? {
            runOnce: (options?: { throwIfRunning?: boolean }) =>
              dataRetentionService.runOnce!(options),
            getLastRunAtUtc: () => dataRetentionService.getLastRunAtUtc?.() ?? null,
          }
        : undefined;

    const adminApiDeps: AdminApiDeps = {
      db,
      deploymentProfile,
      botVersion: currentVersion,
      timezone: config.timezone,
      bindMode: isLoopbackHost(initialAdminConfig?.host) ? 'loopback' : 'custom',
      getBindMode: () => (isLoopbackHost(currentAdminApiConfig?.host) ? 'loopback' : 'custom'),
      kookAppIdConfigured: Boolean(config.kookAppId?.trim()),
      kookAppId: config.kookAppId?.trim() || null,
      retentionPolicy: {
        matchCacheRetentionDays: retention.matchCacheDays,
        processedMatchRetentionDays: retention.processedMatchDays,
        dailyStatsRetentionMonths: retention.dailyStatsMonths,
        dataCleanupHour: retention.cleanupHour,
      },
      minPollIntervalSec: config.minPollIntervalSec,
      systemNotifyChannelId: config.systemNotifyChannelId ?? null,
      extraSecretsToRedact: collectSecretsToRedact,
      systemSettingsEnvDefaults,
      dbPath: config.dbPath === ':memory:' ? null : resolve(cwd, config.dbPath),
      memoryLimitBytes: readContainerMemoryLimitBytes(),
      getUptimeSec: () =>
        startedAtMs === null ? 0 : Math.max(0, Math.floor((nowMs() - startedAtMs) / 1000)),
      nowMs,
      telemetryConcurrency: config.telemetryConcurrency,
      channelStore,
      sharedKeyStore,
      systemSettingsStore,
      botInviteStore,
      guildStore,
      inviteCodeStore,
      userBindingStore,
      broadcastStore,
      auditLogStore,
      secretBox,
      ...(sharedPubgKeyManager ? { sharedKeyManager: sharedPubgKeyManager } : {}),
      ...(adminPubgPool ? { pubgKeyPool: adminPubgPool } : {}),
      quotaGuard,
      ...(typeof cardRenderer.getMetrics === 'function'
        ? { cardRenderer: { getMetrics: () => cardRenderer.getMetrics!() } }
        : {}),
      wsClient: {
        getMetrics: () =>
          wsClient?.getMetrics?.() ?? {
            connected: false,
            lastHeartbeatLatencyMs: null,
            reconnectCount24h: 0,
          },
      },
      kookClient,
      getBotIdentity: () => ({ ...botIdentity }),
      verifyPubgApiKey:
        overrides?.verifyPubgApiKey ??
        (async (apiKey: string) => {
          const probeClient = new PubgClient({
            apiKey,
            ...(defaultPubgHttpProxy ? { proxyUrl: defaultPubgHttpProxy } : {}),
          });
          try {
            return await probeClient.verifyApiKey();
          } finally {
            await probeClient.close();
          }
        }),
      ...(adminRetentionHook ? { dataRetentionService: adminRetentionHook } : {}),
      archiveBackupService: {
        getLastBackupAt: () => archiveBackupService.getLastBackupAt?.() ?? null,
      },
      broadcastService,
      listAllChannels: listAllChannelViews,
      getChannelById: getChannelConfigViewById,
      getChannelRuntimeSnapshot: getChannelRuntimeView,
      setChannelAutoPushPaused: (channelId, paused) => {
        const rt = channelManager.getChannel(channelId);
        if (rt) {
          rt.matchStore.setAutoPushPaused(paused);
          return;
        }
        db.prepare(
          `INSERT INTO channel_meta (channel_id, key, value)
           VALUES (?, 'auto_push_paused', ?)
           ON CONFLICT(channel_id, key) DO UPDATE SET value = excluded.value`,
        ).run(channelId, paused ? '1' : '0');
      },
      wakeChannel: async (channelId) => {
        await channelManager.wakeChannel(channelId);
      },
      reloadDynamicChannel: async (channelId) => {
        const record = channelStore.findByChannelId(channelId);
        if (record) {
          await channelManager.upsertDynamicChannel(record);
        } else {
          await channelManager.removeDynamicChannel(channelId);
        }
      },
      stopChannel: async (channelId) => {
        await channelManager.stopDeletedChannel(channelId);
      },
      resetChannelHealth: async (channelId) => {
        channelManager.resetChannelHealth(channelId);
      },
      reloadFileChannels: reloadFileChannelsOrThrow,
      onGuildLeft: async (guildId, options) => {
        const stoppedChannels = await channelManager.stopGuildChannels(guildId);
        const guildChannels = channelStore.listByGuildId(guildId);
        for (const ch of guildChannels) {
          if (options.purgeLocalData) {
            channelStore.deleteChannel(ch.channelId, { purgeData: true });
          } else {
            channelStore.setEnabled(ch.channelId, false);
          }
        }
        if (options.purgeLocalData) {
          guildStore.clearPurgeAfter(guildId);
        }
        return { stoppedChannels };
      },
      onSettingsUpdated: async (settings) => {
        await channelManager.setSharedPoolPaused(settings.sharedPoolPaused);
      },
      onSharedKeyChanged: async () => {
        const keyById = new Map(sharedKeyStore.listAll().map((k) => [k.id, k]));
        const records = channelStore.listAll();
        for (const rec of records) {
          if (!rec.useSharedPubgPool || !rec.enabled) {
            continue;
          }
          const rt = channelManager.getChannel(rec.channelId);
          if (!rt) {
            if (rec.hibernatedAt == null) {
              await channelManager.upsertDynamicChannel(rec);
            }
            continue;
          }
          const activeKeyId = rt.sharedPubgKeyId;
          const activeKey = activeKeyId ? keyById.get(activeKeyId) : undefined;
          const keyMismatch = activeKeyId !== rec.sharedPubgKeyId;
          const keyDisabledOrMissing = !activeKey || !activeKey.enabled;
          const keyRotated =
            activeKey !== undefined && activeKey.keyFingerprint !== rt.pubgKeyFingerprint;
          if (keyMismatch || keyDisabledOrMissing || keyRotated) {
            await channelManager.upsertDynamicChannel(rec);
          }
        }
      },
      getSharedPoolPaused: () => channelManager.isSharedPoolPaused(),
    };

    adminHttpServer = new AdminHttpServer({
      config: initialAdminConfig,
      deps: adminApiDeps,
      logger,
      nowMs,
    });

    if (resolvedAdminApiConfigPath) {
      adminApiWatcher = new AdminApiConfigWatcher({
        configPath: resolvedAdminApiConfigPath,
        pollIntervalMs: overrides?.adminApiWatcherPollMs ?? DEFAULT_ADMIN_API_WATCH_INTERVAL_MS,
        onChange: async (nextConfig) => {
          try {
            await adminHttpServer?.applyConfig(nextConfig);
            currentAdminApiConfig = nextConfig;
            logger.info(
              {
                enabled: Boolean(nextConfig?.enabled),
                host: nextConfig?.host ?? null,
                port: nextConfig?.port ?? null,
              },
              'Reloaded Admin API configuration',
            );
          } catch (err) {
            logger.error(
              { err: formatError(err) },
              'Failed to apply reloaded Admin API configuration',
            );
          }
        },
        onError: (err) => {
          logger.warn(
            { err: formatError(err) },
            'Failed to inspect or parse admin-api.json during reload check',
          );
        },
      });
    }

    // 8. Consolidated UpdateChecker (only notifies SYSTEM_NOTIFY_CHANNEL_ID when configured).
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

    // 9. Conditional KookWsClient construction: preserve zero-WS legacy Mode A behavior.
    shouldStartWs =
      deploymentProfile === 'public' ||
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
      let archiveBackupStarted = false;
      let wsStarted = false;
      let updateCheckerStarted = false;
      let adminServerStarted = false;
      let adminWatcherStarted = false;

      try {
        await channelManager.startAll();
        managerStarted = true;
        if (stopRequested) {
          return;
        }

        dataRetentionService.start();
        dataRetentionStarted = true;

        archiveBackupService.start();
        archiveBackupStarted = true;

        // Fetch bot identity best-effort so mention-parser excludes botUserId & /meta exposes identity.
        if (shouldStartWs || overrides?.kookClient?.getCurrentUser) {
          try {
            const me = await kookClient.getCurrentUser();
            botIdentity.userId = me.id;
            botIdentity.username = me.username;
            botIdentity.clientId = me.clientId ?? null;
            commandRouter = buildCommandRouter();
          } catch (err) {
            logger.warn(
              { err: formatError(err) },
              'Failed to fetch bot identity via KOOK user/me; continuing startup',
            );
          }
        }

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

        dailyMaintenanceTimer = setInterval(
          () => {
            void runDailyMaintenance();
          },
          overrides?.dailyMaintenanceIntervalMs ?? DEFAULT_DAILY_MAINTENANCE_INTERVAL_MS,
        );
        dailyMaintenanceTimer.unref?.();

        if (adminHttpServer !== null) {
          if (resolvedAdminApiConfigPath) {
            const latestConfig = loadAdminApiConfig(resolvedAdminApiConfigPath);
            await adminHttpServer.applyConfig(latestConfig);
            currentAdminApiConfig = latestConfig;
          } else {
            await adminHttpServer.start();
          }
          adminServerStarted = true;
        }

        if (adminApiWatcher !== null) {
          adminApiWatcher.start();
          adminWatcherStarted = true;
        }

        if (resolvedBotPidFilePath) {
          writeBotPidFile(resolvedBotPidFilePath);
          wrotePidFile = true;
        }

        started = true;
        startedAtMs = nowMs();

        const healthSummary = channelManager.getGlobalHealthSummary();
        const isLegacySingleChannel =
          deploymentProfile !== 'public' &&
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
            deploymentProfile,
            renderConcurrency: config.renderConcurrency ?? 1,
            archiveEnabled: Boolean(config.archiveDir),
            activeChannels: healthSummary.activeChannels,
            maxActiveChannels: healthSummary.maxActiveChannels,
            totalTrackedPlayers: healthSummary.totalTrackedPlayers,
            fileChannelsCount: loaded.channels.length,
            dynamicChannelsCount: enabledDynamicCount,
            selfServeOnboardingEnabled: config.selfServeOnboardingEnabled,
            inviteCodeRequired: config.inviteCodeRequired,
            wsStarted: shouldStartWs,
            adminApiListening: adminHttpServer?.isListening() ?? false,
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
                  proxyEnabled: Boolean(defaultPubgHttpProxy),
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
        clearDailyMaintenanceTimer();
        if (adminWatcherStarted && adminApiWatcher !== null) {
          adminApiWatcher.stop();
        }
        if (adminServerStarted && adminHttpServer !== null) {
          await adminHttpServer.stop().catch(() => undefined);
        }
        if (updateCheckerStarted && updateChecker !== null) {
          await updateChecker.stop().catch(() => undefined);
        }
        if (wsStarted && wsClient !== null) {
          await wsClient.stop().catch(() => undefined);
        }
        if (managerStarted) {
          await channelManager.stopAll().catch(() => undefined);
        }
        if (archiveBackupStarted) {
          await archiveBackupService.stop().catch(() => undefined);
        }
        if (dataRetentionStarted) {
          await dataRetentionService.stop().catch(() => undefined);
        }
        if (wrotePidFile && resolvedBotPidFilePath) {
          removeBotPidFile(resolvedBotPidFilePath);
          wrotePidFile = false;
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

      // Strict shutdown order:
      // 1. adminApiWatcher -> adminHttpServer -> WS (+ wizard timer + in-flight commands)
      // 2. broadcastService -> dailyMaintenanceTimer -> updateChecker -> channelManager.stopAll()
      // 3. archiveBackupService.stop() -> dataRetentionService.stop() (strictly before db.close())
      // 4. pubgKeyPool.closeAll() -> llm override -> cardRenderer.close()
      // 5. db.close() (only if ownsDb)
      // 6. removeBotPidFile (only if written by this instance)
      clearWizardCleanupTimer();

      if (adminApiWatcher !== null) {
        adminApiWatcher.stop();
      }

      if (adminHttpServer !== null) {
        try {
          await adminHttpServer.stop();
        } catch (err) {
          logger.warn({ err: formatError(err) }, 'Error while stopping AdminHttpServer');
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
        await broadcastService.stop();
      } catch (err) {
        logger.warn({ err: formatError(err) }, 'Error while stopping BroadcastService');
      }

      clearDailyMaintenanceTimer();
      if (inFlightMaintenance !== null) {
        await inFlightMaintenance.catch(() => undefined);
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
        await archiveBackupService.stop();
      } catch (err) {
        logger.warn({ err: formatError(err) }, 'Error while stopping ArchiveBackupService');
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

      if (wrotePidFile && resolvedBotPidFilePath) {
        removeBotPidFile(resolvedBotPidFilePath);
        wrotePidFile = false;
      }

      started = false;
    })();

    return stopPromise;
  }

  return {
    start,
    stop,
    reloadFileChannels,
    reloadAdminApiConfig,
    getAdminApiAddress,
  };
}

export function createSigHupHandler(options: {
  deploymentProfile: DeploymentProfile;
  app: Pick<BotApp, 'reloadFileChannels' | 'reloadAdminApiConfig'>;
  logger: Pick<AppLogger, 'info' | 'error'>;
  isShuttingDown?: () => boolean;
}): () => void {
  let reloading = false;
  return () => {
    if (options.isShuttingDown?.() || reloading) {
      return;
    }
    reloading = true;
    const tasks: Array<Promise<unknown>> = [];
    if (options.deploymentProfile === 'public') {
      options.logger.info(
        { signal: 'SIGHUP', deploymentProfile: 'public' },
        'Received SIGHUP in public mode; reloading Admin API config only',
      );
    } else {
      options.logger.info(
        { signal: 'SIGHUP', deploymentProfile: 'private' },
        'Received SIGHUP in private mode; reloading file channels and Admin API config',
      );
      tasks.push(
        options.app.reloadFileChannels().catch((err: unknown) => {
          options.logger.error(
            { err: formatError(err), signal: 'SIGHUP' },
            'Unexpected error while reloading file channels configuration',
          );
        }),
      );
    }
    tasks.push(
      options.app.reloadAdminApiConfig().catch((err: unknown) => {
        options.logger.error(
          { err: formatError(err), signal: 'SIGHUP' },
          'Unexpected error while reloading Admin API configuration',
        );
      }),
    );
    void Promise.allSettled(tasks).finally(() => {
      reloading = false;
    });
  };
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
  const onSigHup = createSigHupHandler({
    deploymentProfile: config.deploymentProfile ?? 'private',
    app,
    logger,
    isShuttingDown: () => shuttingDown,
  });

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
