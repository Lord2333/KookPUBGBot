import { randomBytes } from 'node:crypto';
import { statSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  CHANNEL_SIZE_TIERS,
  CHANNEL_TIERS,
  type ChannelSizeTier,
  type ChannelSource,
  type ChannelTier,
} from '../config/channels-config.js';
import {
  type AdviceMode,
  type DeploymentProfile,
  type LlmScope,
  type LlmStyle,
  type PubgPlatform,
} from '../config/env.js';
import { computeKookQuotaWindow, type KookQuotaGuard } from '../kook/quota-guard.js';
import type { KookRestClient } from '../kook/rest-client.js';
import type { KookWsClient } from '../kook/ws-client.js';
import { PubgClient, type PubgVerifyApiKeyResult } from '../pubg/client.js';
import type { PubgKeyPool } from '../pubg/key-pool.js';
import { buildSharedKeyAad, type SharedPubgKeyManager } from '../pubg/shared-key-pool.js';
import type { PlaywrightCardRenderer } from '../render/card-renderer.js';
import { fingerprintSecret, type SecretBox } from '../security/secret-box.js';
import type { AuditLogStore, AuditResult, AuditSource } from '../storage/audit-log-store.js';
import {
  BotInviteDuplicateStateTagError,
  type BotInviteStore,
} from '../storage/bot-invite-store.js';
import type {
  BroadcastDeliveryStatus,
  BroadcastStatus,
  BroadcastStore,
} from '../storage/broadcast-store.js';
import type { ChannelStore, DynamicChannelRecord } from '../storage/channel-store.js';
import {
  RetentionAlreadyRunningError,
  type RetentionRunReport,
} from '../storage/data-retention.js';
import {
  GuildAlreadyBlacklistedError,
  type GuildStore,
} from '../storage/guild-store.js';
import type {
  InviteCodeSource,
  InviteCodeStatus,
  InviteCodeStore,
} from '../storage/invite-code-store.js';
import {
  SharedKeyDuplicateError,
  type SharedKeyStore,
} from '../storage/shared-key-store.js';
import {
  SYSTEM_SETTING_KEYS,
  type DynamicSystemSettings,
  type DynamicSystemSettingsEnvDefaults,
  type SystemSettingsStore,
} from '../storage/system-settings-store.js';
import type { UserBindingStore } from '../storage/user-binding-store.js';
import {
  BroadcastServiceError,
  type BroadcastService,
} from './broadcast-service.js';
import {
  BOT_INVITE_PERMISSION_PRESETS,
  buildPaginationMeta,
  buildSecretSummary,
  deriveChannelHealthStatus,
  mapAuditLogItem,
  mapBlacklistGuildItem,
  mapBotInviteLinkItem,
  mapBroadcastDeliveryItem,
  mapBroadcastJobSummary,
  mapInviteCodeItem,
  mapSharedKeyItem,
  redactText,
  toIsoOrNull,
  type AdminCapability,
  type ApiErrorCode,
  type BotInviteListResponse,
  type BroadcastDetailResponse,
  type ChannelDetailResponse,
  type ChannelHealthStatus,
  type ChannelListItem,
  type GuildDetailResponse,
  type GuildListItem,
  type LookupResponse,
  type MetaResponse,
  type OverviewResponse,
  type PaginationMeta,
  type PubgBucketMetric,
  type SharedPubgKeyItem,
  type SystemSettingsResponse,
} from './dto-mappers.js';

const MS_PER_DAY = 86_400_000;
const GUILD_REFRESH_COOLDOWN_MS = 30_000;
const MAX_GUILD_LIST_PAGES = 50;
const DEFAULT_MIN_POLL_INTERVAL_SEC = 30;
const CLI_ONLY_NOTICE = '管理接口启停、端口、随机路径前缀与密钥仅可通过宿主机 CLI 配置。';
const RETENTION_READONLY_NOTE =
  '数据保留期 4 项配置为宿主机 .env 独占只读项，仅可在服务器端修改并重启生效。';

const HOST_ONLY_FORBIDDEN_SETTINGS = new Set([
  'retentionPolicy',
  'retention_policy',
  'matchCacheRetentionDays',
  'match_cache_retention_days',
  'processedMatchRetentionDays',
  'processed_match_retention_days',
  'dailyStatsRetentionMonths',
  'daily_stats_retention_months',
  'dataCleanupHour',
  'data_cleanup_hour',
  'adminApi',
  'admin_api',
  'pathPrefix',
  'secret',
  'secretHash',
  'secretSalt',
  'corsOrigins',
  'trustProxy',
  'kookBotToken',
  'configMasterKey',
  'deploymentProfile',
]);

const CHANNEL_TIER_MAX_AUTO_WATCH: Record<ChannelTier, number> = {
  shared_trial: 10,
  byok_standard: 100,
  vip: 100,
};

const READ_ONLY_CHANNEL_ALLOWED_PATCH_KEYS = new Set(['autoPushPaused', 'wake']);

export class AdminApiError extends Error {
  readonly code: ApiErrorCode;
  readonly statusCode: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: ApiErrorCode,
    statusCode: number,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AdminApiError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export interface AdminChannelRuntimeView {
  status: 'running' | 'paused' | 'auth_error' | 'kook_error';
  llmCircuitState?: 'closed' | 'open' | 'half_open' | null;
  pushedCount?: number;
  lastError?: string | null;
  consecutiveFailures?: number;
  autoPushPaused?: boolean;
}

export interface AdminChannelConfigView {
  channelId: string;
  guildId: string;
  channelName: string | null;
  source: ChannelSource;
  enabled: boolean;
  autoPushPaused: boolean;
  tier: ChannelTier;
  sizeTier: ChannelSizeTier;
  maxAutoWatch: number;
  useSharedPubgPool: boolean;
  sharedPubgKeyId: string | null;
  pubgPlatform: PubgPlatform;
  pubgApiKey: string | null;
  useDefaultPubgKey: boolean;
  llmApiKey: string | null;
  useDefaultLlm: boolean;
  adviceMode: AdviceMode;
  dailySummaryEnabled: boolean;
  monthlySummaryEnabled: boolean;
  pollIntervalSec: number;
  pollActiveIdleMinutes: number;
  maxMatchAgeMinutes: number;
  includeIbr: boolean;
  includeArcade: boolean;
  includeCustom: boolean;
  timezone: string;
  llmBaseUrl: string | null;
  llmModel: string | null;
  llmScope: LlmScope;
  llmStyle: LlmStyle;
  allowPrivateLlmUrl: boolean;
  dailyMsgCap: number;
  ownerKookId: string | null;
  adminKookIds: string[];
  inviteCodeUsed: string | null;
  hibernatedAt: string | null;
  lastMatchAt: string | null;
  lastCommandAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AdminApiDeps {
  db: DatabaseSync;
  deploymentProfile: DeploymentProfile;
  botVersion: string;
  timezone: string;
  bindMode: 'loopback' | 'custom';
  getBindMode?: () => 'loopback' | 'custom';
  kookAppIdConfigured: boolean;
  /** Optional raw KOOK_APP_ID solely used to assemble OAuth2 Bot invite URLs (never returned directly in /meta). */
  kookAppId?: string | null;
  retentionPolicy: {
    matchCacheRetentionDays: number;
    processedMatchRetentionDays: number;
    dailyStatsRetentionMonths: number;
    dataCleanupHour: number;
  };
  minPollIntervalSec?: number;
  systemNotifyChannelId?: string | null;
  extraSecretsToRedact?: () => readonly string[];
  systemSettingsEnvDefaults?: DynamicSystemSettingsEnvDefaults;
  dbPath?: string | null;
  memoryLimitBytes?: number | null;
  getUptimeSec?: () => number;
  nowMs?: () => number;
  telemetryConcurrency?: number;

  // Stores
  channelStore: ChannelStore;
  sharedKeyStore: SharedKeyStore;
  systemSettingsStore: SystemSettingsStore;
  botInviteStore: BotInviteStore;
  guildStore: GuildStore;
  inviteCodeStore: InviteCodeStore;
  userBindingStore: UserBindingStore;
  broadcastStore: BroadcastStore;
  auditLogStore: AuditLogStore;

  // Services / Runtime hooks
  secretBox: Pick<SecretBox, 'encrypt' | 'decrypt'> | null;
  sharedKeyManager?: Pick<
    SharedPubgKeyManager,
    | 'decryptApiKey'
    | 'getBoundCount'
    | 'assignKeyForChannel'
    | 'verifySharedKey'
    | 'setSharedPoolPaused'
    | 'isSharedPoolPaused'
  >;
  pubgKeyPool?: Pick<PubgKeyPool, 'getBucketMetric' | 'getBucketMetrics' | 'updateBucketMeta'>;
  quotaGuard?: Pick<KookQuotaGuard, 'getSnapshot'> & {
    getChannelUsedToday?: (channelId: string) => number;
  };
  cardRenderer?: Pick<PlaywrightCardRenderer, 'getMetrics'>;
  wsClient?: Pick<KookWsClient, 'getMetrics'>;
  kookClient?: Pick<
    KookRestClient,
    'getGuildList' | 'getGuildView' | 'leaveGuild' | 'sendChannelMessage' | 'deleteChannelMessage'
  >;
  getBotIdentity?: () => {
    userId: string | null;
    username: string | null;
    clientId: string | null;
  };
  verifyPubgApiKey?: (apiKey: string) => Promise<PubgVerifyApiKeyResult>;
  dataRetentionService?: {
    runOnce: (options?: { throwIfRunning?: boolean }) => RetentionRunReport;
    getLastRunAtUtc?: () => string | null;
  };
  archiveBackupService?: {
    getLastBackupAt?: () => string | null;
  };
  broadcastService: BroadcastService;

  // Channel / Guild lifecycle hooks (decoupled from ChannelManager & GuildLifecycleService)
  listAllChannels?: () => AdminChannelConfigView[];
  getChannelById?: (channelId: string) => AdminChannelConfigView | null;
  getChannelRuntimeSnapshot?: (channelId: string) => AdminChannelRuntimeView | null;
  setChannelAutoPushPaused?: (channelId: string, paused: boolean) => Promise<void> | void;
  wakeChannel?: (channelId: string) => Promise<void> | void;
  reloadDynamicChannel?: (channelId: string) => Promise<void> | void;
  stopChannel?: (channelId: string) => Promise<void> | void;
  resetChannelHealth?: (channelId: string) => Promise<void> | void;
  reloadFileChannels?: () => Promise<{
    added: string[];
    updated: string[];
    removed: string[];
    unchanged: string[];
    skippedOverCapacity: string[];
    totalFileChannels: number;
  }>;
  onGuildLeft?: (
    guildId: string,
    options: { purgeLocalData: boolean; addToBlacklist: boolean; reason?: string },
  ) => Promise<{ stoppedChannels: number }>;
  onSettingsUpdated?: (settings: DynamicSystemSettings) => Promise<void> | void;
  onSharedKeyChanged?: () => Promise<void> | void;
  getSharedPoolPaused?: () => boolean;
}

export interface RouteContext {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
  clientIp: string;
  requestId: string;
}

export interface RouteResult {
  statusCode: number;
  data: unknown;
  meta?: PaginationMeta;
}

const JOIN_POLICY_VALUES = ['open', 'token_only', 'closed'] as const;
const ONBOARDING_MODE_VALUES = ['auto_dm_code', 'manual_group_guide', 'silent'] as const;
const CHANNEL_HEALTH_VALUES = [
  'running',
  'paused',
  'hibernated',
  'auth_error',
  'kook_error',
  'exited',
] as const;
const CHANNEL_SOURCE_VALUES = ['file', 'legacy_env', 'dynamic'] as const;
const ADVICE_MODE_VALUES = ['rules', 'off', 'llm'] as const;
const INVITE_STATUS_VALUES = ['active', 'used_up', 'expired', 'revoked'] as const;
const INVITE_SOURCE_VALUES = ['manual', 'auto_guild_join'] as const;
const BROADCAST_CONTENT_TYPE_VALUES = ['kmarkdown', 'card'] as const;
const BROADCAST_SCOPE_VALUES = ['all_active', 'by_tier', 'by_status', 'channel_ids'] as const;
const BROADCAST_STATUS_VALUES = ['queued', 'running', 'completed', 'cancelled', 'failed'] as const;
const BROADCAST_DELIVERY_STATUS_VALUES = ['pending', 'sent', 'failed', 'recalled'] as const;
const AUDIT_SOURCE_VALUES = ['admin_api', 'kook_dm', 'system_security'] as const;
const AUDIT_RESULT_VALUES = ['ok', 'failed'] as const;
const STATE_TAG_RE = /^[A-Za-z0-9_-]{3,32}$/;

const patchSystemSettingsSchema = z
  .object({
    maintenanceMode: z.boolean().optional(),
    maintenanceNotice: z.string().max(500).optional(),
    sharedPoolPaused: z.boolean().optional(),
    joinPolicy: z.enum(JOIN_POLICY_VALUES).optional(),
    onboardingInviteMode: z.enum(ONBOARDING_MODE_VALUES).optional(),
    inviteCodeRequired: z.boolean().optional(),
    autoDmInvite: z
      .object({
        defaultTier: z.enum(CHANNEL_TIERS).optional(),
        expireHours: z.number().int().min(1).max(720).optional(),
        maxPerOwner30d: z.number().int().min(1).max(20).optional(),
        dailyGlobalCap: z.number().int().min(1).max(1000).optional(),
        bindToGuild: z.boolean().optional(),
      })
      .strict()
      .optional(),
    manualGuideTemplate: z
      .object({
        groupInviteUrl: z.string().max(300).optional(),
        messageTemplate: z.string().max(1000).optional(),
      })
      .strict()
      .optional(),
    limits: z
      .object({
        maxActiveChannels: z.number().int().min(1).max(500).optional(),
        sharedChannelDailyMsgCap: z.number().int().min(20).max(2000).optional(),
        byokChannelDailyMsgCap: z.number().int().min(50).max(5000).optional(),
        zombieUnconfiguredGuildDays: z.number().int().min(1).max(90).optional(),
        idleHibernateDays: z.number().int().min(7).max(180).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const pauseSharedPoolSchema = z
  .object({
    paused: z.boolean(),
    reason: z.string().max(200).optional(),
  })
  .strict();

const createBotInviteSchema = z
  .object({
    label: z.string().trim().min(1).max(64),
    permissions: z.number().int().min(0).optional(),
    stateTag: z.string().trim().regex(STATE_TAG_RE).optional(),
    maxJoins: z.number().int().min(1).nullable().optional(),
    expiresInHours: z.number().finite().min(1).max(8760).nullable().optional(),
    defaultTier: z.enum(CHANNEL_TIERS).nullable().optional(),
    bypassInviteCode: z.boolean().optional(),
  })
  .strict();

const patchBotInviteSchema = z
  .object({
    label: z.string().trim().min(1).max(64).optional(),
    enabled: z.boolean().optional(),
    maxJoins: z.number().int().min(1).nullable().optional(),
    expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
    defaultTier: z.enum(CHANNEL_TIERS).nullable().optional(),
    bypassInviteCode: z.boolean().optional(),
  })
  .strict();

const leaveGuildSchema = z
  .object({
    confirmGuildId: z.string().trim().min(1),
    purgeLocalData: z.boolean().optional(),
    addToBlacklist: z.boolean().optional(),
    reason: z.string().max(200).optional(),
  })
  .strict();

const addBlacklistSchema = z
  .object({
    guildId: z.string().trim().min(1),
    reason: z.string().max(200).optional(),
    leaveNow: z.boolean().optional(),
  })
  .strict();

const secretWritePatchSchema = z
  .union([
    z.string().min(1, 'API key cannot be an empty string; use null to clear'),
    z.null(),
  ])
  .optional();

const patchChannelSchema = z
  .object({
    enabled: z.boolean().optional(),
    autoPushPaused: z.boolean().optional(),
    wake: z.boolean().optional(),
    tier: z.enum(CHANNEL_TIERS).optional(),
    sizeTier: z.enum(CHANNEL_SIZE_TIERS).optional(),
    maxAutoWatch: z.number().int().min(1).max(100).optional(),
    dailySummaryEnabled: z.boolean().optional(),
    monthlySummaryEnabled: z.boolean().optional(),
    pollIntervalSec: z.number().int().min(1).optional(),
    dailyMsgCap: z.number().int().min(10).max(5000).optional(),
    useSharedPubgPool: z.boolean().optional(),
    pubgApiKey: secretWritePatchSchema,
    adviceMode: z.enum(ADVICE_MODE_VALUES).optional(),
    llmBaseUrl: z.string().trim().min(1).nullable().optional(),
    llmApiKey: secretWritePatchSchema,
    llmModel: z.string().trim().min(1).max(120).nullable().optional(),
    allowPrivateLlmUrl: z.boolean().optional(),
  })
  .strict();

const deleteChannelSchema = z
  .object({
    confirmChannelId: z.string().trim().min(1),
    purgeData: z.boolean().optional(),
  })
  .strict();

const createSharedKeySchema = z
  .object({
    label: z.string().trim().min(1).max(64),
    apiKey: z.string().trim().min(1),
    configuredRpm: z.number().int().min(1).max(1000).optional(),
    verifyBeforeSave: z.boolean().optional(),
  })
  .strict();

const patchSharedKeySchema = z
  .object({
    label: z.string().trim().min(1).max(64).optional(),
    enabled: z.boolean().optional(),
    configuredRpm: z.number().int().min(1).max(1000).optional(),
    apiKey: secretWritePatchSchema,
  })
  .strict();

const createInviteCodesSchema = z
  .object({
    count: z.number().int().min(1).max(100).optional(),
    tier: z.enum(CHANNEL_TIERS).optional(),
    maxUses: z.number().int().min(1).max(1000).optional(),
    expireHours: z.number().finite().min(1).max(8760).nullable().optional(),
    boundGuildId: z.string().trim().min(1).nullable().optional(),
    note: z.string().max(120).nullable().optional(),
  })
  .strict();

const revokeInviteCodeSchema = z
  .object({
    disableBoundChannels: z.boolean().optional(),
    reason: z.string().max(200).optional(),
  })
  .strict();

const createBroadcastSchema = z
  .object({
    title: z.string().trim().min(1).max(80),
    contentType: z.enum(BROADCAST_CONTENT_TYPE_VALUES),
    content: z.string().min(1).max(8000),
    target: z
      .object({
        scope: z.enum(BROADCAST_SCOPE_VALUES),
        tiers: z.array(z.enum(CHANNEL_TIERS)).optional(),
        statuses: z.array(z.enum(CHANNEL_HEALTH_VALUES)).optional(),
        channelIds: z.array(z.string().trim().min(1)).optional(),
      })
      .strict(),
    dryRun: z.boolean().optional(),
    testToSystemChannel: z.boolean().optional(),
    confirmSend: z.boolean().optional(),
    ratePerSec: z.number().finite().min(0.5).max(3).optional(),
    forceUnderQuotaWarn: z.boolean().optional(),
  })
  .strict();

const recallBroadcastSchema = z
  .object({
    confirmRecall: z.literal(true),
  })
  .strict();

function decodePathParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new AdminApiError('INVALID_PARAMS', 400, 'Malformed URL path parameter');
  }
}

function parsePositiveIntQuery(
  query: URLSearchParams,
  key: string,
  fallback: number,
  max: number,
): number {
  const raw = query.get(key);
  if (raw === null || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || String(parsed) !== raw.trim() || parsed < 1) {
    throw new AdminApiError('INVALID_PARAMS', 400, `Query parameter "${key}" must be a positive integer`);
  }
  return Math.min(max, parsed);
}

function parseOptionalEnum<T extends string>(
  query: URLSearchParams,
  key: string,
  allowed: readonly T[],
): T | undefined {
  const raw = query.get(key);
  if (raw === null || raw.trim() === '') {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!(allowed as readonly string[]).includes(trimmed)) {
    throw new AdminApiError(
      'INVALID_PARAMS',
      400,
      `Query parameter "${key}" must be one of: ${allowed.join(', ')}`,
    );
  }
  return trimmed as T;
}

function parseOptionalIsoQuery(query: URLSearchParams, key: string): string | undefined {
  const raw = query.get(key);
  if (raw === null || raw.trim() === '') {
    return undefined;
  }
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) {
    throw new AdminApiError('INVALID_PARAMS', 400, `Query parameter "${key}" must be a valid ISO timestamp`);
  }
  return new Date(parsed).toISOString();
}

function parseBody<T>(schema: z.ZodType<T>, raw: unknown): T {
  const normalized = raw === undefined ? {} : raw;
  const result = schema.safeParse(normalized);
  if (!result.success) {
    throw new AdminApiError('INVALID_PARAMS', 400, 'Request body validation failed', {
      issues: result.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        code: issue.code,
        message: issue.message,
      })),
    });
  }
  return result.data;
}

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, '\\$&');
}

function safeFileSize(path: string | null | undefined): number | null {
  if (!path) {
    return null;
  }
  try {
    return statSync(path).size;
  } catch {
    return null;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateHttpUrlOrNull(value: string | null | undefined): void {
  if (value === undefined || value === null) {
    return;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new AdminApiError('INVALID_PARAMS', 400, 'llmBaseUrl must be a valid http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AdminApiError('INVALID_PARAMS', 400, 'llmBaseUrl protocol must be http: or https:');
  }
}

export class AdminApiRouter {
  private readonly deps: AdminApiDeps;
  private lastGuildSyncAttemptMs = 0;
  private lastGuildSyncAtUtc: string | null = null;

  constructor(deps: AdminApiDeps) {
    this.deps = deps;
  }

  async dispatch(ctx: RouteContext): Promise<RouteResult> {
    const { method, path } = ctx;

    // Module 1: Meta
    if (method === 'GET' && path === '/meta') {
      return { statusCode: 200, data: this.handleGetMeta() };
    }

    // Module 2: Overview, Settings & System Actions
    if (method === 'GET' && path === '/overview') {
      return { statusCode: 200, data: this.handleGetOverview() };
    }
    if (method === 'GET' && path === '/system/settings') {
      return { statusCode: 200, data: this.handleGetSystemSettings() };
    }
    if (method === 'PATCH' && path === '/system/settings') {
      return { statusCode: 200, data: await this.handlePatchSystemSettings(ctx) };
    }
    if (method === 'POST' && path === '/system/actions/reload-channels') {
      return { statusCode: 200, data: await this.handleReloadChannels(ctx) };
    }
    if (method === 'POST' && path === '/system/actions/run-retention') {
      return { statusCode: 200, data: this.handleRunRetention(ctx) };
    }
    if (method === 'POST' && path === '/system/actions/pause-shared-pool') {
      return { statusCode: 200, data: await this.handlePauseSharedPool(ctx) };
    }

    // Module 3: Bot Invites
    if (method === 'GET' && path === '/bot-invites') {
      return { statusCode: 200, data: this.handleListBotInvites() };
    }
    if (method === 'POST' && path === '/bot-invites') {
      return { statusCode: 201, data: this.handleCreateBotInvite(ctx) };
    }
    const botInviteMatch = /^\/bot-invites\/([^/]+)$/.exec(path);
    if (botInviteMatch) {
      const id = decodePathParam(botInviteMatch[1]!);
      if (method === 'PATCH') {
        return { statusCode: 200, data: this.handlePatchBotInvite(id, ctx) };
      }
      if (method === 'DELETE') {
        return { statusCode: 200, data: this.handleDeleteBotInvite(id, ctx) };
      }
    }

    // Module 4: Guilds & Blacklist
    if (method === 'GET' && path === '/guilds') {
      const result = await this.handleListGuilds(ctx);
      return { statusCode: 200, data: result.data, meta: result.meta };
    }
    const guildLeaveMatch = /^\/guilds\/([^/]+)\/leave$/.exec(path);
    if (method === 'POST' && guildLeaveMatch) {
      return { statusCode: 200, data: await this.handleLeaveGuild(decodePathParam(guildLeaveMatch[1]!), ctx) };
    }
    const guildDetailMatch = /^\/guilds\/([^/]+)$/.exec(path);
    if (method === 'GET' && guildDetailMatch) {
      return { statusCode: 200, data: await this.handleGetGuildDetail(decodePathParam(guildDetailMatch[1]!)) };
    }
    if (method === 'GET' && path === '/blacklist/guilds') {
      const result = this.handleListBlacklist(ctx);
      return { statusCode: 200, data: result.data, meta: result.meta };
    }
    if (method === 'POST' && path === '/blacklist/guilds') {
      return { statusCode: 201, data: await this.handleAddBlacklist(ctx) };
    }
    const blacklistDelMatch = /^\/blacklist\/guilds\/([^/]+)$/.exec(path);
    if (method === 'DELETE' && blacklistDelMatch) {
      return { statusCode: 200, data: this.handleDeleteBlacklist(decodePathParam(blacklistDelMatch[1]!), ctx) };
    }

    // Module 5: Channels
    if (method === 'GET' && path === '/channels') {
      const result = this.handleListChannels(ctx);
      return { statusCode: 200, data: result.data, meta: result.meta };
    }
    const channelResetMatch = /^\/channels\/([^/]+)\/reset-health$/.exec(path);
    if (method === 'POST' && channelResetMatch) {
      return {
        statusCode: 200,
        data: await this.handleResetChannelHealth(decodePathParam(channelResetMatch[1]!), ctx),
      };
    }
    const channelMatch = /^\/channels\/([^/]+)$/.exec(path);
    if (channelMatch) {
      const channelId = decodePathParam(channelMatch[1]!);
      if (method === 'GET') {
        return { statusCode: 200, data: this.handleGetChannelDetail(channelId) };
      }
      if (method === 'PATCH') {
        return { statusCode: 200, data: await this.handlePatchChannel(channelId, ctx) };
      }
      if (method === 'DELETE') {
        return { statusCode: 200, data: await this.handleDeleteChannel(channelId, ctx) };
      }
    }

    // Module 6: Shared PUBG Keys
    if (method === 'GET' && path === '/shared-keys') {
      return { statusCode: 200, data: this.handleListSharedKeys() };
    }
    if (method === 'POST' && path === '/shared-keys') {
      return { statusCode: 201, data: await this.handleCreateSharedKey(ctx) };
    }
    const sharedKeyVerifyMatch = /^\/shared-keys\/([^/]+)\/verify$/.exec(path);
    if (method === 'POST' && sharedKeyVerifyMatch) {
      return {
        statusCode: 200,
        data: await this.handleVerifySharedKey(decodePathParam(sharedKeyVerifyMatch[1]!), ctx),
      };
    }
    const sharedKeyMatch = /^\/shared-keys\/([^/]+)$/.exec(path);
    if (sharedKeyMatch) {
      const keyId = decodePathParam(sharedKeyMatch[1]!);
      if (method === 'PATCH') {
        return { statusCode: 200, data: await this.handlePatchSharedKey(keyId, ctx) };
      }
      if (method === 'DELETE') {
        // Strictly read ?force=true from query string, NEVER from body.
        return { statusCode: 200, data: await this.handleDeleteSharedKey(keyId, ctx) };
      }
    }

    // Module 7: Invite Codes
    if (method === 'GET' && path === '/invite-codes') {
      const result = this.handleListInviteCodes(ctx);
      return { statusCode: 200, data: result.data, meta: result.meta };
    }
    if (method === 'POST' && path === '/invite-codes') {
      return { statusCode: 201, data: this.handleCreateInviteCodes(ctx) };
    }
    const inviteRevokeMatch = /^\/invite-codes\/([^/]+)\/revoke$/.exec(path);
    if (method === 'POST' && inviteRevokeMatch) {
      return {
        statusCode: 200,
        data: await this.handleRevokeInviteCode(decodePathParam(inviteRevokeMatch[1]!), ctx),
      };
    }

    // Module 8: Broadcasts
    if (method === 'GET' && path === '/broadcasts') {
      const result = this.handleListBroadcasts(ctx);
      return { statusCode: 200, data: result.data, meta: result.meta };
    }
    if (method === 'POST' && path === '/broadcasts') {
      return this.handleCreateBroadcast(ctx);
    }
    const broadcastCancelMatch = /^\/broadcasts\/([^/]+)\/cancel$/.exec(path);
    if (method === 'POST' && broadcastCancelMatch) {
      return {
        statusCode: 200,
        data: this.handleCancelBroadcast(decodePathParam(broadcastCancelMatch[1]!), ctx),
      };
    }
    const broadcastRecallMatch = /^\/broadcasts\/([^/]+)\/recall$/.exec(path);
    if (method === 'POST' && broadcastRecallMatch) {
      return {
        statusCode: 202,
        data: this.handleRecallBroadcast(decodePathParam(broadcastRecallMatch[1]!), ctx),
      };
    }
    const broadcastDetailMatch = /^\/broadcasts\/([^/]+)$/.exec(path);
    if (method === 'GET' && broadcastDetailMatch) {
      return {
        statusCode: 200,
        data: this.handleGetBroadcastDetail(decodePathParam(broadcastDetailMatch[1]!), ctx),
      };
    }

    // Module 9: Audit Logs & Lookup
    if (method === 'GET' && path === '/audit-logs') {
      const result = this.handleListAuditLogs(ctx);
      return { statusCode: 200, data: result.data, meta: result.meta };
    }
    if (method === 'GET' && path === '/lookup') {
      return { statusCode: 200, data: this.handleLookup(ctx) };
    }

    throw new AdminApiError('NOT_FOUND', 404, `Route not found: ${method} ${path}`);
  }

  // ---- Helpers ----

  private nowMs(): number {
    return this.deps.nowMs ? this.deps.nowMs() : Date.now();
  }

  private nowIso(): string {
    return new Date(this.nowMs()).toISOString();
  }

  private extraSecrets(): readonly string[] {
    return this.deps.extraSecretsToRedact ? this.deps.extraSecretsToRedact() : [];
  }

  private audit(
    action: string,
    targetType: string | null,
    targetId: string | null,
    payloadSummary: Record<string, unknown> | null,
    ip: string,
    result: AuditResult = 'ok',
    errorMessage: string | null = null,
  ): void {
    this.deps.auditLogStore.append({
      source: 'admin_api',
      actor: 'admin_api',
      action,
      targetType,
      targetId,
      payloadSummary,
      ip,
      result,
      errorMessage: redactText(errorMessage, this.extraSecrets()),
      createdAt: this.nowIso(),
    });
  }

  private readAutoPushPausedMap(): Map<string, boolean> {
    const map = new Map<string, boolean>();
    const rows = this.deps.db
      .prepare("SELECT channel_id, value FROM channel_meta WHERE key = 'auto_push_paused'")
      .all() as Array<{ channel_id: string; value: string }>;
    for (const row of rows) {
      map.set(row.channel_id, row.value === '1');
    }
    return map;
  }

  private writeAutoPushPausedMeta(channelId: string, paused: boolean): void {
    this.deps.db
      .prepare(
        `INSERT INTO channel_meta (channel_id, key, value)
         VALUES (?, 'auto_push_paused', ?)
         ON CONFLICT(channel_id, key) DO UPDATE SET value = excluded.value`,
      )
      .run(channelId, paused ? '1' : '0');
  }

  private mapDynamicRecordToView(
    record: DynamicChannelRecord,
    autoPushPausedMap: Map<string, boolean>,
  ): AdminChannelConfigView {
    return {
      channelId: record.channelId,
      guildId: record.guildId,
      channelName: record.channelName,
      source: record.source,
      enabled: record.enabled,
      autoPushPaused: autoPushPausedMap.get(record.channelId) ?? false,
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

  private getAllChannelViews(): AdminChannelConfigView[] {
    if (this.deps.listAllChannels) {
      return this.deps.listAllChannels();
    }
    const pausedMap = this.readAutoPushPausedMap();
    return this.deps.channelStore.listAll().map((r) => this.mapDynamicRecordToView(r, pausedMap));
  }

  private getChannelView(channelId: string): AdminChannelConfigView | null {
    if (this.deps.getChannelById) {
      return this.deps.getChannelById(channelId);
    }
    if (this.deps.listAllChannels) {
      return this.deps.listAllChannels().find((c) => c.channelId === channelId) ?? null;
    }
    const row = this.deps.channelStore.findByChannelId(channelId);
    if (!row) {
      return null;
    }
    return this.mapDynamicRecordToView(row, this.readAutoPushPausedMap());
  }

  private loadChannelCounts(): Map<
    string,
    { autoWatchCount: number; boundUserCount: number; pushedMatchCount: number }
  > {
    const map = new Map<
      string,
      { autoWatchCount: number; boundUserCount: number; pushedMatchCount: number }
    >();
    const ensure = (chId: string) => {
      let entry = map.get(chId);
      if (!entry) {
        entry = { autoWatchCount: 0, boundUserCount: 0, pushedMatchCount: 0 };
        map.set(chId, entry);
      }
      return entry;
    };

    const playerRows = this.deps.db
      .prepare(
        `SELECT channel_id,
                SUM(CASE WHEN is_active = 1 AND auto_watch = 1 THEN 1 ELSE 0 END) AS auto_cnt,
                SUM(CASE WHEN is_active = 1 AND kook_user_id IS NOT NULL THEN 1 ELSE 0 END) AS bound_cnt
         FROM channel_players
         GROUP BY channel_id`,
      )
      .all() as Array<{ channel_id: string; auto_cnt: number; bound_cnt: number }>;
    for (const row of playerRows) {
      const entry = ensure(row.channel_id);
      entry.autoWatchCount = Number(row.auto_cnt ?? 0);
      entry.boundUserCount = Number(row.bound_cnt ?? 0);
    }

    const matchRows = this.deps.db
      .prepare(
        `SELECT channel_id, COUNT(*) AS cnt
         FROM processed_matches
         WHERE status = 'pushed'
         GROUP BY channel_id`,
      )
      .all() as Array<{ channel_id: string; cnt: number }>;
    for (const row of matchRows) {
      ensure(row.channel_id).pushedMatchCount = Number(row.cnt ?? 0);
    }

    return map;
  }

  private loadGuildExitedMap(): Map<string, string | null> {
    const rows = this.deps.db
      .prepare('SELECT guild_id, exited_at FROM guilds')
      .all() as Array<{ guild_id: string; exited_at: string | null }>;
    const map = new Map<string, string | null>();
    for (const r of rows) {
      map.set(r.guild_id, r.exited_at);
    }
    return map;
  }

  private loadSharedKeyFingerprints(): Map<string, string> {
    const map = new Map<string, string>();
    for (const key of this.deps.sharedKeyStore.listAll()) {
      map.set(key.id, key.keyFingerprint);
    }
    return map;
  }

  private getQuotaSnapshot(channels?: readonly AdminChannelConfigView[]) {
    const byId = new Map<string, AdminChannelConfigView>();
    if (channels) {
      for (const ch of channels) {
        byId.set(ch.channelId, ch);
      }
    }
    if (!this.deps.quotaGuard) {
      const win = computeKookQuotaWindow(this.nowMs());
      return {
        windowStartUtc: win.windowStartUtc,
        windowResetUtc: win.windowResetUtc,
        dailyLimit: 10_000,
        billedCount: 0,
        discountedReplyCount: 0,
        freeTempCount: 0,
        estimatedEffectiveUsed: 0,
        usageRatio: 0,
        guardLevel: 'normal' as const,
        topChannels: [],
      };
    }
    return this.deps.quotaGuard.getSnapshot((chId) => {
      const ch = byId.get(chId);
      if (!ch) {
        return undefined;
      }
      return {
        channelName: ch.channelName,
        guildId: ch.guildId,
        dailyCap: ch.dailyMsgCap,
      };
    });
  }

  private buildChannelListItem(
    ch: AdminChannelConfigView,
    counts: { autoWatchCount: number; boundUserCount: number; pushedMatchCount: number },
    guildExitedAt: string | null,
    sharedKeyFingerprints: Map<string, string>,
    dailyMsgUsedMap: Map<string, number>,
  ): ChannelListItem {
    const rt = this.deps.getChannelRuntimeSnapshot?.(ch.channelId) ?? null;
    const status = deriveChannelHealthStatus({
      guildExitedAt,
      hibernatedAt: ch.hibernatedAt,
      runtimeStatus: rt?.status ?? null,
      enabled: ch.enabled,
    });

    const pubgKey = ch.useSharedPubgPool
      ? buildSecretSummary({
          source: 'shared_pool',
          fingerprintOverride: ch.sharedPubgKeyId
            ? (sharedKeyFingerprints.get(ch.sharedPubgKeyId) ?? null)
            : null,
        })
      : ch.pubgApiKey
        ? buildSecretSummary({
            source: ch.useDefaultPubgKey ? 'env' : 'custom',
            plaintext: ch.pubgApiKey,
          })
        : ch.useDefaultPubgKey
          ? { configured: true, source: 'env' as const, fingerprint: null, maskedPreview: null }
          : buildSecretSummary({ source: 'none' });

    const llmKey = ch.llmApiKey
      ? buildSecretSummary({
          source: ch.useDefaultLlm ? 'env' : 'custom',
          plaintext: ch.llmApiKey,
        })
      : ch.adviceMode === 'llm' && ch.useDefaultLlm
        ? { configured: true, source: 'env' as const, fingerprint: null, maskedPreview: null }
        : buildSecretSummary({ source: 'none' });

    const dailyMsgUsedToday =
      typeof this.deps.quotaGuard?.getChannelUsedToday === 'function'
        ? this.deps.quotaGuard.getChannelUsedToday(ch.channelId)
        : (dailyMsgUsedMap.get(ch.channelId) ?? 0);

    return {
      channelId: ch.channelId,
      guildId: ch.guildId,
      channelName: ch.channelName,
      source: ch.source,
      readOnlyConfig: ch.source !== 'dynamic',
      enabled: ch.enabled,
      autoPushPaused: rt?.autoPushPaused ?? ch.autoPushPaused,
      status,
      tier: ch.tier,
      sizeTier: ch.sizeTier,
      pubgKey,
      llmKey,
      adviceMode: ch.adviceMode,
      llmCircuitState: rt?.llmCircuitState ?? null,
      dailySummaryEnabled: ch.dailySummaryEnabled,
      monthlySummaryEnabled: ch.monthlySummaryEnabled,
      autoWatchCount: counts.autoWatchCount,
      maxAutoWatch: ch.maxAutoWatch,
      boundUserCount: counts.boundUserCount,
      dailyMsgUsedToday,
      dailyMsgCap: ch.dailyMsgCap,
      lastMatchAt: toIsoOrNull(ch.lastMatchAt),
      lastCommandAt: toIsoOrNull(ch.lastCommandAt),
      lastError: redactText(rt?.lastError ?? null, this.extraSecrets()),
      updatedAt: ch.updatedAt,
    };
  }

  private buildChannelDetail(ch: AdminChannelConfigView): ChannelDetailResponse {
    const counts = this.loadChannelCounts().get(ch.channelId) ?? {
      autoWatchCount: 0,
      boundUserCount: 0,
      pushedMatchCount: 0,
    };
    const guildExitedAt = this.loadGuildExitedMap().get(ch.guildId) ?? null;
    const sharedKeyFingerprints = this.loadSharedKeyFingerprints();
    const dailyMsgUsedMap = new Map<string, number>();
    if (typeof this.deps.quotaGuard?.getChannelUsedToday !== 'function') {
      const quota = this.getQuotaSnapshot([ch]);
      for (const top of quota.topChannels) {
        dailyMsgUsedMap.set(top.channelId, top.usedToday);
      }
    }
    const base = this.buildChannelListItem(
      ch,
      counts,
      guildExitedAt,
      sharedKeyFingerprints,
      dailyMsgUsedMap,
    );
    const rt = this.deps.getChannelRuntimeSnapshot?.(ch.channelId) ?? null;

    return {
      ...base,
      pubgPlatform: ch.pubgPlatform,
      useSharedPubgPool: ch.useSharedPubgPool,
      sharedPubgKeyId: ch.sharedPubgKeyId,
      pollIntervalSec: ch.pollIntervalSec,
      pollActiveIdleMinutes: ch.pollActiveIdleMinutes,
      maxMatchAgeMinutes: ch.maxMatchAgeMinutes,
      includeIbr: ch.includeIbr,
      includeArcade: ch.includeArcade,
      includeCustom: ch.includeCustom,
      timezone: ch.timezone,
      llmBaseUrl: ch.llmBaseUrl,
      llmModel: ch.llmModel,
      llmScope: ch.llmScope,
      llmStyle: ch.llmStyle,
      allowPrivateLlmUrl: ch.allowPrivateLlmUrl,
      ownerKookId: ch.ownerKookId,
      adminKookIds: [...ch.adminKookIds],
      inviteCodeUsed: ch.inviteCodeUsed,
      pushedMatchCount: rt?.pushedCount ?? counts.pushedMatchCount,
      consecutiveFailures: rt?.consecutiveFailures ?? 0,
      createdAt: ch.createdAt,
    };
  }

  private getEffectiveSharedPoolPaused(): boolean {
    if (this.deps.sharedKeyManager) {
      return this.deps.sharedKeyManager.isSharedPoolPaused();
    }
    if (this.deps.getSharedPoolPaused) {
      return this.deps.getSharedPoolPaused();
    }
    return this.deps.systemSettingsStore.getMergedSettings(this.deps.systemSettingsEnvDefaults)
      .sharedPoolPaused;
  }

  private getEffectiveBotIdentity() {
    const id = this.deps.getBotIdentity?.();
    return {
      userId: id?.userId ?? null,
      username: id?.username ?? null,
      clientId: id?.clientId ?? null,
    };
  }

  private decryptSharedKeyPlaintextSafely(keyId: string, apiKeyEnc: string): string | null {
    if (this.deps.sharedKeyManager) {
      try {
        return this.deps.sharedKeyManager.decryptApiKey(keyId);
      } catch {
        return null;
      }
    }
    if (!this.deps.secretBox) {
      return null;
    }
    try {
      return this.deps.secretBox.decrypt(apiKeyEnc, buildSharedKeyAad(keyId));
    } catch {
      return null;
    }
  }

  private buildSharedKeyItems(): SharedPubgKeyItem[] {
    const records = this.deps.sharedKeyStore.listAll();
    const extra = this.extraSecrets();
    return records.map((record) => {
      const bucket = this.deps.pubgKeyPool?.getBucketMetric(record.keyFingerprint) ?? null;
      const boundCount = this.deps.sharedKeyManager
        ? this.deps.sharedKeyManager.getBoundCount(record.id)
        : this.deps.channelStore.listUsingSharedKey(record.id).length;
      const plaintext = this.decryptSharedKeyPlaintextSafely(record.id, record.apiKeyEnc);
      return mapSharedKeyItem(
        record,
        {
          recent1mRequests: bucket?.recent1mRequests ?? 0,
          rateLimit429Count24h: bucket?.rateLimit429Count24h ?? 0,
          authErrorCount24h: bucket?.authErrorCount24h ?? 0,
          boundChannelCount: boundCount,
        },
        plaintext,
        extra,
      );
    });
  }

  // ---- Module 1 ----

  private handleGetMeta(): MetaResponse {
    const now = this.nowMs();
    const capabilities: AdminCapability[] = [
      'overview',
      'system_settings',
      ...(this.deps.deploymentProfile === 'private' ? (['reload_file_channels'] as const) : []),
      'bot_invites',
      'guilds',
      'channels',
      'shared_keys',
      'invite_codes',
      'broadcasts',
      'audit_logs',
      'lookup',
    ];
    const botIdentity = this.getEffectiveBotIdentity();
    return {
      apiVersion: '1.0',
      botVersion: this.deps.botVersion,
      deploymentProfile: this.deps.deploymentProfile,
      capabilities,
      botIdentity: {
        ...botIdentity,
        appIdConfigured: this.deps.kookAppIdConfigured,
      },
      adminApi: {
        bindMode: this.deps.getBindMode?.() ?? this.deps.bindMode,
        cliOnlyNotice: CLI_ONLY_NOTICE,
      },
      serverTimeUtc: new Date(now).toISOString(),
      kookQuotaResetUtc: computeKookQuotaWindow(now).windowResetUtc,
      timezone: this.deps.timezone,
    };
  }

  // ---- Module 2 ----

  private handleGetOverview(): OverviewResponse {
    const settings = this.deps.systemSettingsStore.getMergedSettings(
      this.deps.systemSettingsEnvDefaults,
    );
    const channels = this.getAllChannelViews();
    const countsMap = this.loadChannelCounts();
    const guildExitedMap = this.loadGuildExitedMap();
    const quota = this.getQuotaSnapshot(channels);
    const buckets: PubgBucketMetric[] = this.deps.pubgKeyPool?.getBucketMetrics() ?? [];
    const sharedKeys = this.deps.sharedKeyStore.listAll();
    const healthySharedKeyCount = sharedKeys.filter(
      (k) => k.enabled && k.healthStatus === 'healthy',
    ).length;

    let active = 0;
    let paused = 0;
    let hibernated = 0;
    let authError = 0;
    let kookError = 0;
    let totalBoundUsers = 0;
    let totalAutoWatchPlayers = 0;
    const channelsByGuild = new Map<string, ChannelHealthStatus[]>();

    for (const ch of channels) {
      const counts = countsMap.get(ch.channelId);
      totalBoundUsers += counts?.boundUserCount ?? 0;
      totalAutoWatchPlayers += counts?.autoWatchCount ?? 0;
      const rt = this.deps.getChannelRuntimeSnapshot?.(ch.channelId) ?? null;
      const status = deriveChannelHealthStatus({
        guildExitedAt: guildExitedMap.get(ch.guildId) ?? null,
        hibernatedAt: ch.hibernatedAt,
        runtimeStatus: rt?.status ?? null,
        enabled: ch.enabled,
      });
      if (status === 'running') active += 1;
      else if (status === 'paused') paused += 1;
      else if (status === 'hibernated') hibernated += 1;
      else if (status === 'auth_error') authError += 1;
      else if (status === 'kook_error') kookError += 1;

      const list = channelsByGuild.get(ch.guildId) ?? [];
      list.push(status);
      channelsByGuild.set(ch.guildId, list);
    }

    const zombieDaysMs = settings.limits.zombieUnconfiguredGuildDays * MS_PER_DAY;
    const now = this.nowMs();
    const guilds = this.deps.guildStore.listFiltered({ page: 1, pageSize: 1000, includeExited: false }).items;
    let zombieGuildCount = 0;
    for (const g of guilds) {
      const statuses = channelsByGuild.get(g.guildId) ?? [];
      if (statuses.length === 0) {
        if (g.joinedAt && now - Date.parse(g.joinedAt) >= zombieDaysMs) {
          zombieGuildCount += 1;
        }
      } else if (statuses.every((s) => s === 'hibernated')) {
        zombieGuildCount += 1;
      }
    }

    const mem = process.memoryUsage();
    const pw = this.deps.cardRenderer?.getMetrics() ?? {
      browserAlive: false,
      concurrency: 1,
      activeRenders: 0,
      highQueueDepth: 0,
      normalQueueDepth: 0,
      maxQueueSize: 50,
      avgRenderMs: null,
      timeoutCount24h: 0,
    };
    const ws = this.deps.wsClient?.getMetrics() ?? {
      connected: false,
      lastHeartbeatLatencyMs: null,
      reconnectCount24h: 0,
    };
    const uvRow = this.deps.db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;

    return {
      uptimeSec: Math.max(
        0,
        Math.floor(this.deps.getUptimeSec ? this.deps.getUptimeSec() : process.uptime()),
      ),
      deploymentProfile: this.deps.deploymentProfile,
      maintenanceMode: settings.maintenanceMode,
      sharedPoolPaused: this.getEffectiveSharedPoolPaused(),
      joinPolicy: settings.joinPolicy,
      onboardingInviteMode: settings.onboardingInviteMode,
      kookQuota: quota,
      pubgKeyPool: {
        sharedKeyCount: sharedKeys.length,
        healthySharedKeyCount,
        totalBuckets: buckets.length,
        buckets,
      },
      channelsSummary: {
        total: channels.length,
        active,
        maxActive: settings.limits.maxActiveChannels,
        paused,
        hibernated,
        authError,
        kookError,
        zombieGuildCount,
        totalBoundUsers,
        totalAutoWatchPlayers,
      },
      system: {
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
        memoryLimitBytes: this.deps.memoryLimitBytes ?? null,
        playwright: pw,
        telemetryConcurrency: this.deps.telemetryConcurrency ?? 1,
        sqlite: {
          schemaVersion: Number(uvRow?.user_version ?? 0),
          dbSizeBytes: safeFileSize(this.deps.dbPath),
          walSizeBytes: this.deps.dbPath ? safeFileSize(`${this.deps.dbPath}-wal`) : null,
          lastRetentionRunAt: this.deps.dataRetentionService?.getLastRunAtUtc?.() ?? null,
          lastBackupAt: this.deps.archiveBackupService?.getLastBackupAt?.() ?? null,
        },
        ws,
      },
    };
  }

  private buildSystemSettingsResponse(): SystemSettingsResponse {
    const merged = this.deps.systemSettingsStore.getMergedSettings(
      this.deps.systemSettingsEnvDefaults,
    );
    const nowDate = new Date(this.nowMs());
    const startOfUtcDay = new Date(
      Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate()),
    ).toISOString();
    const dailyIssuedToday = this.deps.inviteCodeStore.countAutoIssuedSince(startOfUtcDay);

    return {
      maintenanceMode: merged.maintenanceMode,
      maintenanceNotice: merged.maintenanceNotice,
      sharedPoolPaused: this.getEffectiveSharedPoolPaused(),
      joinPolicy: merged.joinPolicy,
      onboardingInviteMode: merged.onboardingInviteMode,
      inviteCodeRequired: merged.inviteCodeRequired,
      autoDmInvite: {
        ...merged.autoDmInvite,
        dailyIssuedToday,
      },
      manualGuideTemplate: { ...merged.manualGuideTemplate },
      limits: { ...merged.limits },
      retentionPolicy: {
        ...this.deps.retentionPolicy,
        timezone: this.deps.timezone,
        envReadOnly: true,
        note: RETENTION_READONLY_NOTE,
      },
    };
  }

  private handleGetSystemSettings(): SystemSettingsResponse {
    return this.buildSystemSettingsResponse();
  }

  private async handlePatchSystemSettings(ctx: RouteContext): Promise<SystemSettingsResponse> {
    if (isPlainObject(ctx.body)) {
      for (const key of Object.keys(ctx.body)) {
        if (HOST_ONLY_FORBIDDEN_SETTINGS.has(key)) {
          throw new AdminApiError(
            'FORBIDDEN_ACTION',
            403,
            `Setting "${key}" is host-only (.env / CLI) and cannot be modified via Admin API`,
          );
        }
      }
    }

    const patch = parseBody(patchSystemSettingsSchema, ctx.body);
    const current = this.deps.systemSettingsStore.getMergedSettings(
      this.deps.systemSettingsEnvDefaults,
    );

    if (patch.maintenanceMode !== undefined) {
      this.deps.systemSettingsStore.set(SYSTEM_SETTING_KEYS.maintenanceMode, patch.maintenanceMode, 'admin_api');
    }
    if (patch.maintenanceNotice !== undefined) {
      this.deps.systemSettingsStore.set(SYSTEM_SETTING_KEYS.maintenanceNotice, patch.maintenanceNotice, 'admin_api');
    }
    if (patch.sharedPoolPaused !== undefined) {
      this.deps.systemSettingsStore.set(SYSTEM_SETTING_KEYS.sharedPoolPaused, patch.sharedPoolPaused, 'admin_api');
      await this.deps.sharedKeyManager?.setSharedPoolPaused(patch.sharedPoolPaused, 'system_settings');
    }
    if (patch.joinPolicy !== undefined) {
      this.deps.systemSettingsStore.set(SYSTEM_SETTING_KEYS.joinPolicy, patch.joinPolicy, 'admin_api');
    }
    if (patch.onboardingInviteMode !== undefined) {
      this.deps.systemSettingsStore.set(
        SYSTEM_SETTING_KEYS.onboardingInviteMode,
        patch.onboardingInviteMode,
        'admin_api',
      );
    }
    if (patch.inviteCodeRequired !== undefined) {
      this.deps.systemSettingsStore.set(
        SYSTEM_SETTING_KEYS.inviteCodeRequired,
        patch.inviteCodeRequired,
        'admin_api',
      );
    }
    if (patch.autoDmInvite !== undefined) {
      this.deps.systemSettingsStore.set(
        SYSTEM_SETTING_KEYS.autoDmInvite,
        { ...current.autoDmInvite, ...patch.autoDmInvite },
        'admin_api',
      );
    }
    if (patch.manualGuideTemplate !== undefined) {
      this.deps.systemSettingsStore.set(
        SYSTEM_SETTING_KEYS.manualGuideTemplate,
        { ...current.manualGuideTemplate, ...patch.manualGuideTemplate },
        'admin_api',
      );
    }
    if (patch.limits !== undefined) {
      this.deps.systemSettingsStore.set(
        SYSTEM_SETTING_KEYS.limits,
        { ...current.limits, ...patch.limits },
        'admin_api',
      );
    }

    const updatedMerged = this.deps.systemSettingsStore.getMergedSettings(
      this.deps.systemSettingsEnvDefaults,
    );
    await this.deps.onSettingsUpdated?.(updatedMerged);
    this.audit(
      'system.settings_update',
      'system',
      null,
      { changedKeys: Object.keys(patch) },
      ctx.clientIp,
    );
    return this.buildSystemSettingsResponse();
  }

  private async handleReloadChannels(ctx: RouteContext) {
    if (this.deps.deploymentProfile === 'public') {
      throw new AdminApiError(
        'CONFLICT',
        409,
        'reload-channels is unavailable in public profile (SQLite is the single source of truth)',
      );
    }
    if (!this.deps.reloadFileChannels) {
      throw new AdminApiError(
        'CONFLICT',
        409,
        'File channel reloader is not configured',
      );
    }
    const result = await this.deps.reloadFileChannels();
    this.audit('system.reload_channels', 'system', null, result, ctx.clientIp);
    return result;
  }

  private handleRunRetention(ctx: RouteContext) {
    if (!this.deps.dataRetentionService) {
      throw new AdminApiError('CONFLICT', 409, 'DataRetentionService is not available');
    }
    let report: RetentionRunReport;
    try {
      report = this.deps.dataRetentionService.runOnce({ throwIfRunning: true });
    } catch (err) {
      if (err instanceof RetentionAlreadyRunningError) {
        throw new AdminApiError(
          'CONFLICT',
          409,
          'A data retention cleanup run is already in progress',
        );
      }
      throw err;
    }
    const payload = {
      ranAtUtc: report.ranAtUtc,
      deletedMatchCache: report.deletedMatchCache,
      deletedProcessedMatches: report.deletedProcessedMatches,
      deletedDailyStats: report.deletedDailyStats,
      deletedDailySummaryPushes: report.deletedDailySummaryPushes,
      purgedExitedGuilds: report.purgedExitedGuilds,
      prunedAuditLogs: report.prunedAuditLogs,
    };
    this.audit('system.run_retention', 'system', null, payload, ctx.clientIp);
    return payload;
  }

  private async handlePauseSharedPool(ctx: RouteContext) {
    const body = parseBody(pauseSharedPoolSchema, ctx.body);
    this.deps.systemSettingsStore.set(
      SYSTEM_SETTING_KEYS.sharedPoolPaused,
      body.paused,
      'admin_api',
    );
    let affectedChannelCount: number;
    if (this.deps.sharedKeyManager) {
      const res = await this.deps.sharedKeyManager.setSharedPoolPaused(body.paused, body.reason);
      affectedChannelCount = res.affectedChannelCount;
    } else {
      affectedChannelCount = this.getAllChannelViews().filter((c) => c.useSharedPubgPool).length;
    }
    const result = { sharedPoolPaused: body.paused, affectedChannelCount };
    this.audit(
      body.paused ? 'shared_pool.pause' : 'shared_pool.resume',
      'system',
      null,
      { ...result, reason: body.reason ?? null },
      ctx.clientIp,
    );
    return result;
  }

  // ---- Module 3 ----

  private handleListBotInvites(): BotInviteListResponse {
    const settings = this.deps.systemSettingsStore.getMergedSettings(
      this.deps.systemSettingsEnvDefaults,
    );
    const clientId = this.getEffectiveBotIdentity().clientId;
    const appId = this.deps.kookAppId ?? null;
    return {
      joinPolicy: settings.joinPolicy,
      appIdConfigured: this.deps.kookAppIdConfigured,
      permissionPresets: [...BOT_INVITE_PERMISSION_PRESETS],
      items: this.deps.botInviteStore
        .listAll()
        .map((item) => mapBotInviteLinkItem(item, appId, clientId)),
    };
  }

  private handleCreateBotInvite(ctx: RouteContext) {
    const body = parseBody(createBotInviteSchema, ctx.body);
    let created;
    try {
      created = this.deps.botInviteStore.create({
        label: body.label,
        permissions: body.permissions,
        stateTag: body.stateTag,
        maxJoins: body.maxJoins,
        expiresInHours: body.expiresInHours,
        defaultTier: body.defaultTier,
        bypassInviteCode: body.bypassInviteCode,
      });
    } catch (err) {
      if (err instanceof BotInviteDuplicateStateTagError) {
        throw new AdminApiError('CONFLICT', 409, `stateTag already exists: ${body.stateTag}`);
      }
      throw new AdminApiError('INVALID_PARAMS', 400, err instanceof Error ? err.message : String(err));
    }
    const item = mapBotInviteLinkItem(
      created,
      this.deps.kookAppId ?? null,
      this.getEffectiveBotIdentity().clientId,
    );
    this.audit(
      'bot_invite.create',
      'system',
      created.id,
      { label: created.label, stateTag: created.stateTag, permissions: created.permissions },
      ctx.clientIp,
    );
    return item;
  }

  private handlePatchBotInvite(id: string, ctx: RouteContext) {
    const body = parseBody(patchBotInviteSchema, ctx.body);
    const updated = this.deps.botInviteStore.update(id, body);
    if (!updated) {
      throw new AdminApiError('NOT_FOUND', 404, `Bot invite link not found: ${id}`);
    }
    const item = mapBotInviteLinkItem(
      updated,
      this.deps.kookAppId ?? null,
      this.getEffectiveBotIdentity().clientId,
    );
    this.audit('bot_invite.update', 'system', id, { changedKeys: Object.keys(body) }, ctx.clientIp);
    return item;
  }

  private handleDeleteBotInvite(id: string, ctx: RouteContext) {
    const deleted = this.deps.botInviteStore.deleteById(id);
    if (!deleted) {
      throw new AdminApiError('NOT_FOUND', 404, `Bot invite link not found: ${id}`);
    }
    this.audit('bot_invite.delete', 'system', id, { deleted: true }, ctx.clientIp);
    return { deleted: true, id };
  }

  // ---- Module 4 ----

  private async syncGuildsFromKookIfEligible(): Promise<void> {
    if (!this.deps.kookClient) {
      return;
    }
    const now = this.nowMs();
    if (
      this.lastGuildSyncAttemptMs > 0 &&
      now - this.lastGuildSyncAttemptMs < GUILD_REFRESH_COOLDOWN_MS
    ) {
      return;
    }
    this.lastGuildSyncAttemptMs = now;
    const syncedAtIso = new Date(now).toISOString();

    try {
      for (let page = 1; page <= MAX_GUILD_LIST_PAGES; page += 1) {
        const res = await this.deps.kookClient.getGuildList(page, 50);
        for (const item of res.items) {
          this.deps.guildStore.upsertGuild({
            guildId: item.id,
            name: item.name || item.id,
            icon: item.icon ?? null,
            topic: item.topic ?? null,
            region: item.region ?? null,
            ownerKookId: item.userId || null,
            defaultChannelId: item.defaultChannelId ?? null,
            lastSyncedAt: syncedAtIso,
            clearExited: true,
          });
        }
        if (page >= res.meta.pageTotal || res.items.length === 0) {
          break;
        }
      }
      this.lastGuildSyncAtUtc = syncedAtIso;
    } catch (err) {
      const msg = redactText(err instanceof Error ? err.message : String(err), this.extraSecrets());
      throw new AdminApiError('KOOK_API_ERROR', 502, msg || 'Failed to sync guilds from KOOK API');
    }
  }

  private buildGuildListItems(): GuildListItem[] {
    const settings = this.deps.systemSettingsStore.getMergedSettings(
      this.deps.systemSettingsEnvDefaults,
    );
    const zombieDaysMs = settings.limits.zombieUnconfiguredGuildDays * MS_PER_DAY;
    const now = this.nowMs();
    const channels = this.getAllChannelViews();
    const countsMap = this.loadChannelCounts();
    const guildExitedMap = this.loadGuildExitedMap();
    const blacklistSet = new Set(
      this.deps.guildStore.listBlacklist({ page: 1, pageSize: 10_000 }).items.map((b) => b.guildId),
    );

    const channelsByGuild = new Map<
      string,
      Array<{ status: ChannelHealthStatus; autoWatchCount: number }>
    >();
    for (const ch of channels) {
      const rt = this.deps.getChannelRuntimeSnapshot?.(ch.channelId) ?? null;
      const status = deriveChannelHealthStatus({
        guildExitedAt: guildExitedMap.get(ch.guildId) ?? null,
        hibernatedAt: ch.hibernatedAt,
        runtimeStatus: rt?.status ?? null,
        enabled: ch.enabled,
      });
      const list = channelsByGuild.get(ch.guildId) ?? [];
      list.push({
        status,
        autoWatchCount: countsMap.get(ch.channelId)?.autoWatchCount ?? 0,
      });
      channelsByGuild.set(ch.guildId, list);
    }

    const rows = this.deps.guildStore.listFiltered({
      page: 1,
      pageSize: 100,
      includeExited: false,
    });
    const allGuildRecords =
      rows.total <= 100
        ? rows.items
        : this.loadAllActiveGuildRecords(rows.total);

    return allGuildRecords.map((g) => {
      const chList = channelsByGuild.get(g.guildId) ?? [];
      const configuredChannelCount = chList.length;
      const activeChannelCount = chList.filter((c) => c.status === 'running').length;
      const totalAutoWatchPlayers = chList.reduce((acc, c) => acc + c.autoWatchCount, 0);

      let isZombie = false;
      let zombieReason: 'unconfigured_timeout' | 'all_channels_hibernated' | null = null;
      if (configuredChannelCount === 0) {
        if (g.joinedAt && now - Date.parse(g.joinedAt) >= zombieDaysMs) {
          isZombie = true;
          zombieReason = 'unconfigured_timeout';
        }
      } else if (chList.every((c) => c.status === 'hibernated')) {
        isZombie = true;
        zombieReason = 'all_channels_hibernated';
      }

      return {
        guildId: g.guildId,
        name: g.name,
        icon: g.icon,
        ownerKookId: g.ownerKookId,
        joinedAt: toIsoOrNull(g.joinedAt),
        inviteStateTag: g.inviteStateTag,
        configuredChannelCount,
        activeChannelCount,
        totalAutoWatchPlayers,
        onboardingDmStatus: g.onboardingDmStatus,
        isBlacklisted: blacklistSet.has(g.guildId),
        isZombie,
        zombieReason,
      };
    });
  }

  private loadAllActiveGuildRecords(total: number) {
    const items = [];
    const pages = Math.ceil(total / 100);
    for (let p = 1; p <= pages; p += 1) {
      items.push(
        ...this.deps.guildStore.listFiltered({ page: p, pageSize: 100, includeExited: false }).items,
      );
    }
    return items;
  }

  private async handleListGuilds(ctx: RouteContext): Promise<{
    data: { syncedAtUtc: string | null; items: GuildListItem[] };
    meta: PaginationMeta;
  }> {
    const page = parsePositiveIntQuery(ctx.query, 'page', 1, 100_000);
    const pageSize = parsePositiveIntQuery(ctx.query, 'pageSize', 20, 100);
    const search = ctx.query.get('search')?.trim().toLowerCase() ?? '';
    const filter =
      parseOptionalEnum(ctx.query, 'filter', [
        'all',
        'configured',
        'unconfigured',
        'zombie',
        'dm_failed',
      ] as const) ?? 'all';
    const refresh = ctx.query.get('refresh') === 'true';

    if (refresh) {
      await this.syncGuildsFromKookIfEligible();
    }

    let items = this.buildGuildListItems();
    if (filter === 'configured') {
      items = items.filter((g) => g.configuredChannelCount > 0);
    } else if (filter === 'unconfigured') {
      items = items.filter((g) => g.configuredChannelCount === 0);
    } else if (filter === 'zombie') {
      items = items.filter((g) => g.isZombie);
    } else if (filter === 'dm_failed') {
      items = items.filter((g) => g.onboardingDmStatus === 'dm_failed');
    }

    if (search.length > 0) {
      items = items.filter(
        (g) =>
          g.guildId.toLowerCase().includes(search) ||
          g.name.toLowerCase().includes(search) ||
          (g.ownerKookId?.toLowerCase().includes(search) ?? false),
      );
    }

    const total = items.length;
    const start = (page - 1) * pageSize;
    const paged = items.slice(start, start + pageSize);

    return {
      data: {
        syncedAtUtc: this.lastGuildSyncAtUtc,
        items: paged,
      },
      meta: buildPaginationMeta(total, page, pageSize),
    };
  }

  private async handleGetGuildDetail(guildId: string): Promise<GuildDetailResponse> {
    let kookSyncError: string | null = null;
    if (this.deps.kookClient) {
      try {
        const view = await this.deps.kookClient.getGuildView(guildId);
        this.deps.guildStore.upsertGuild({
          guildId: view.id,
          name: view.name || view.id,
          ownerKookId: view.userId || null,
          defaultChannelId: view.defaultChannelId ?? null,
          lastSyncedAt: this.nowIso(),
          clearExited: true,
        });
      } catch (err) {
        kookSyncError =
          redactText(err instanceof Error ? err.message : String(err), this.extraSecrets()) ??
          'Failed to fetch guild view from KOOK';
      }
    }

    const guildRecord = this.deps.guildStore.getById(guildId);
    if (!guildRecord) {
      throw new AdminApiError('NOT_FOUND', 404, `Guild not found: ${guildId}`);
    }

    const settings = this.deps.systemSettingsStore.getMergedSettings(
      this.deps.systemSettingsEnvDefaults,
    );
    const zombieDaysMs = settings.limits.zombieUnconfiguredGuildDays * MS_PER_DAY;
    const countsMap = this.loadChannelCounts();
    const guildChannels = this.getAllChannelViews().filter((c) => c.guildId === guildId);
    const mappedChannels = guildChannels.map((ch) => {
      const rt = this.deps.getChannelRuntimeSnapshot?.(ch.channelId) ?? null;
      const status = deriveChannelHealthStatus({
        guildExitedAt: guildRecord.exitedAt,
        hibernatedAt: ch.hibernatedAt,
        runtimeStatus: rt?.status ?? null,
        enabled: ch.enabled,
      });
      return {
        channelId: ch.channelId,
        channelName: ch.channelName,
        source: ch.source,
        status,
        tier: ch.tier,
        sizeTier: ch.sizeTier,
        autoWatchCount: countsMap.get(ch.channelId)?.autoWatchCount ?? 0,
        maxAutoWatch: ch.maxAutoWatch,
      };
    });

    const configuredChannelCount = mappedChannels.length;
    const activeChannelCount = mappedChannels.filter((c) => c.status === 'running').length;
    const totalAutoWatchPlayers = mappedChannels.reduce((acc, c) => acc + c.autoWatchCount, 0);

    let isZombie = false;
    let zombieReason: 'unconfigured_timeout' | 'all_channels_hibernated' | null = null;
    if (configuredChannelCount === 0) {
      if (guildRecord.joinedAt && this.nowMs() - Date.parse(guildRecord.joinedAt) >= zombieDaysMs) {
        isZombie = true;
        zombieReason = 'unconfigured_timeout';
      }
    } else if (mappedChannels.every((c) => c.status === 'hibernated')) {
      isZombie = true;
      zombieReason = 'all_channels_hibernated';
    }

    const nowIso = this.nowIso();
    const issuedInviteCodes = this.deps.inviteCodeStore.listByGuildId(guildId).map((c) => ({
      code: c.code,
      status:
        c.revoked
          ? ('revoked' as const)
          : c.expiresAt && c.expiresAt <= nowIso
            ? ('expired' as const)
            : c.usedCount >= c.maxUses
              ? ('used_up' as const)
              : ('active' as const),
      tier: c.tier,
      createdAt: c.createdAt,
      expiresAt: toIsoOrNull(c.expiresAt),
    }));

    return {
      guildId: guildRecord.guildId,
      name: guildRecord.name,
      icon: guildRecord.icon,
      ownerKookId: guildRecord.ownerKookId,
      joinedAt: toIsoOrNull(guildRecord.joinedAt),
      inviteStateTag: guildRecord.inviteStateTag,
      configuredChannelCount,
      activeChannelCount,
      totalAutoWatchPlayers,
      onboardingDmStatus: guildRecord.onboardingDmStatus,
      isBlacklisted: this.deps.guildStore.isBlacklisted(guildId),
      isZombie,
      zombieReason,
      topic: guildRecord.topic,
      region: guildRecord.region,
      defaultChannelId: guildRecord.defaultChannelId,
      kookSyncError,
      channels: mappedChannels,
      issuedInviteCodes,
    };
  }

  private async handleLeaveGuild(guildId: string, ctx: RouteContext) {
    const body = parseBody(leaveGuildSchema, ctx.body);
    if (body.confirmGuildId !== guildId) {
      throw new AdminApiError(
        'INVALID_PARAMS',
        400,
        'confirmGuildId must match path parameter guildId',
      );
    }

    let leftKookGuild = false;
    if (this.deps.kookClient) {
      try {
        await this.deps.kookClient.leaveGuild(guildId);
        leftKookGuild = true;
      } catch (err) {
        const msg = redactText(err instanceof Error ? err.message : String(err), this.extraSecrets());
        throw new AdminApiError('KOOK_API_ERROR', 502, msg || 'Failed to leave KOOK guild');
      }
    }

    const now = this.nowMs();
    const nowIso = new Date(now).toISOString();
    const purgeAfterIso = new Date(now + 7 * MS_PER_DAY).toISOString();
    this.deps.guildStore.markExited(guildId, nowIso, purgeAfterIso);

    let stoppedChannels = 0;
    const purgeLocalData = body.purgeLocalData ?? false;
    const addToBlacklist = body.addToBlacklist ?? false;

    if (this.deps.onGuildLeft) {
      const res = await this.deps.onGuildLeft(guildId, {
        purgeLocalData,
        addToBlacklist,
        reason: body.reason,
      });
      stoppedChannels = res.stoppedChannels;
    } else {
      const guildChannels = this.deps.channelStore.listByGuildId(guildId);
      for (const ch of guildChannels) {
        await this.deps.stopChannel?.(ch.channelId);
        if (purgeLocalData) {
          this.deps.channelStore.deleteChannel(ch.channelId, { purgeData: true });
        } else {
          this.deps.channelStore.setEnabled(ch.channelId, false);
        }
        stoppedChannels += 1;
      }
      if (purgeLocalData) {
        this.deps.guildStore.clearPurgeAfter(guildId);
      }
    }

    let blacklisted = false;
    if (addToBlacklist) {
      const existingGuild = this.deps.guildStore.getById(guildId);
      try {
        this.deps.guildStore.addBlacklist({
          guildId,
          guildName: existingGuild?.name ?? null,
          reason: body.reason ?? null,
          blockedBy: 'admin_api',
        });
        blacklisted = true;
      } catch (err) {
        if (err instanceof GuildAlreadyBlacklistedError) {
          blacklisted = true;
        } else {
          throw err;
        }
      }
    }

    const result = {
      guildId,
      leftKookGuild,
      stoppedChannels,
      purgedLocalData: purgeLocalData,
      blacklisted,
    };
    this.audit('guild.leave', 'guild', guildId, { ...result, reason: body.reason ?? null }, ctx.clientIp);
    return result;
  }

  private handleListBlacklist(ctx: RouteContext) {
    const page = parsePositiveIntQuery(ctx.query, 'page', 1, 100_000);
    const pageSize = parsePositiveIntQuery(ctx.query, 'pageSize', 20, 100);
    const search = ctx.query.get('search')?.trim() || undefined;
    const result = this.deps.guildStore.listBlacklist({ page, pageSize, search });
    return {
      data: result.items.map(mapBlacklistGuildItem),
      meta: buildPaginationMeta(result.total, result.page, result.pageSize),
    };
  }

  private async handleAddBlacklist(ctx: RouteContext) {
    const body = parseBody(addBlacklistSchema, ctx.body);
    const existingGuild = this.deps.guildStore.getById(body.guildId);
    let record;
    try {
      record = this.deps.guildStore.addBlacklist({
        guildId: body.guildId,
        guildName: existingGuild?.name ?? null,
        reason: body.reason ?? null,
        blockedBy: 'admin_api',
      });
    } catch (err) {
      if (err instanceof GuildAlreadyBlacklistedError) {
        throw new AdminApiError('CONFLICT', 409, `Guild is already blacklisted: ${body.guildId}`);
      }
      throw err;
    }

    let leftKookGuild = false;
    if (body.leaveNow && this.deps.kookClient) {
      try {
        await this.deps.kookClient.leaveGuild(body.guildId);
        leftKookGuild = true;
      } catch {
        leftKookGuild = false;
      }
    }

    if (leftKookGuild) {
      const now = this.nowMs();
      this.deps.guildStore.markExited(
        body.guildId,
        new Date(now).toISOString(),
        new Date(now + 7 * MS_PER_DAY).toISOString(),
      );
      if (this.deps.onGuildLeft) {
        await this.deps.onGuildLeft(body.guildId, {
          purgeLocalData: false,
          addToBlacklist: false,
          reason: body.reason,
        });
      } else {
        const guildChannels = this.deps.channelStore.listByGuildId(body.guildId);
        for (const ch of guildChannels) {
          await this.deps.stopChannel?.(ch.channelId);
          this.deps.channelStore.setEnabled(ch.channelId, false);
        }
      }
    }

    this.audit(
      'blacklist.add',
      'guild',
      body.guildId,
      { reason: body.reason ?? null, leaveNow: body.leaveNow ?? false, leftKookGuild },
      ctx.clientIp,
    );
    return { ...mapBlacklistGuildItem(record), leftKookGuild };
  }

  private handleDeleteBlacklist(guildId: string, ctx: RouteContext) {
    const deleted = this.deps.guildStore.removeBlacklist(guildId);
    if (!deleted) {
      throw new AdminApiError('NOT_FOUND', 404, `Guild not found in blacklist: ${guildId}`);
    }
    this.audit('blacklist.remove', 'guild', guildId, { deleted: true }, ctx.clientIp);
    return { deleted: true, guildId };
  }

  // ---- Module 5 ----

  private handleListChannels(ctx: RouteContext): { data: ChannelListItem[]; meta: PaginationMeta } {
    const page = parsePositiveIntQuery(ctx.query, 'page', 1, 100_000);
    const pageSize = parsePositiveIntQuery(ctx.query, 'pageSize', 20, 100);
    const search = ctx.query.get('search')?.trim().toLowerCase() ?? '';
    const guildId = ctx.query.get('guildId')?.trim() || undefined;
    const source = parseOptionalEnum(ctx.query, 'source', CHANNEL_SOURCE_VALUES);
    const status = parseOptionalEnum(ctx.query, 'status', CHANNEL_HEALTH_VALUES);
    const tier = parseOptionalEnum(ctx.query, 'tier', CHANNEL_TIERS);
    const sizeTier = parseOptionalEnum(ctx.query, 'sizeTier', CHANNEL_SIZE_TIERS);

    const channels = this.getAllChannelViews();
    const countsMap = this.loadChannelCounts();
    const guildExitedMap = this.loadGuildExitedMap();
    const sharedKeyFingerprints = this.loadSharedKeyFingerprints();
    const dailyMsgUsedMap = new Map<string, number>();
    if (typeof this.deps.quotaGuard?.getChannelUsedToday !== 'function') {
      const quota = this.getQuotaSnapshot(channels);
      for (const top of quota.topChannels) {
        dailyMsgUsedMap.set(top.channelId, top.usedToday);
      }
    }

    let items = channels.map((ch) =>
      this.buildChannelListItem(
        ch,
        countsMap.get(ch.channelId) ?? {
          autoWatchCount: 0,
          boundUserCount: 0,
          pushedMatchCount: 0,
        },
        guildExitedMap.get(ch.guildId) ?? null,
        sharedKeyFingerprints,
        dailyMsgUsedMap,
      ),
    );

    if (guildId) items = items.filter((c) => c.guildId === guildId);
    if (source) items = items.filter((c) => c.source === source);
    if (status) items = items.filter((c) => c.status === status);
    if (tier) items = items.filter((c) => c.tier === tier);
    if (sizeTier) items = items.filter((c) => c.sizeTier === sizeTier);
    if (search.length > 0) {
      items = items.filter(
        (c) =>
          c.channelId.toLowerCase().includes(search) ||
          c.guildId.toLowerCase().includes(search) ||
          (c.channelName?.toLowerCase().includes(search) ?? false),
      );
    }

    const total = items.length;
    const start = (page - 1) * pageSize;
    return {
      data: items.slice(start, start + pageSize),
      meta: buildPaginationMeta(total, page, pageSize),
    };
  }

  private handleGetChannelDetail(channelId: string): ChannelDetailResponse {
    const ch = this.getChannelView(channelId);
    if (!ch) {
      throw new AdminApiError('NOT_FOUND', 404, `Channel not found: ${channelId}`);
    }
    return this.buildChannelDetail(ch);
  }

  private async handlePatchChannel(
    channelId: string,
    ctx: RouteContext,
  ): Promise<ChannelDetailResponse> {
    const existing = this.getChannelView(channelId);
    if (!existing) {
      throw new AdminApiError('NOT_FOUND', 404, `Channel not found: ${channelId}`);
    }

    // Check file-managed read-only boundary before applying any field updates.
    if (existing.source !== 'dynamic' && isPlainObject(ctx.body)) {
      const forbiddenKeys = Object.keys(ctx.body).filter(
        (k) => !READ_ONLY_CHANNEL_ALLOWED_PATCH_KEYS.has(k),
      );
      if (forbiddenKeys.length > 0) {
        throw new AdminApiError(
          'READ_ONLY_FILE_CHANNEL',
          409,
          `Channel "${channelId}" is managed by ${existing.source}; only autoPushPaused and wake can be modified via Admin API`,
          { readOnlyFields: forbiddenKeys },
        );
      }
    }

    const body = parseBody(patchChannelSchema, ctx.body);

    if (existing.source !== 'dynamic') {
      if (body.autoPushPaused !== undefined) {
        if (this.deps.setChannelAutoPushPaused) {
          await this.deps.setChannelAutoPushPaused(channelId, body.autoPushPaused);
        } else {
          this.writeAutoPushPausedMeta(channelId, body.autoPushPaused);
        }
      }
      if (body.wake === true) {
        await this.deps.wakeChannel?.(channelId);
      }
      this.audit(
        'channel.update_runtime',
        'channel',
        channelId,
        {
          ...(body.autoPushPaused !== undefined ? { autoPushPaused: body.autoPushPaused } : {}),
          ...(body.wake !== undefined ? { wake: body.wake } : {}),
        },
        ctx.clientIp,
      );
      const after = this.getChannelView(channelId) ?? existing;
      return this.buildChannelDetail(
        body.autoPushPaused !== undefined ? { ...after, autoPushPaused: body.autoPushPaused } : after,
      );
    }

    const minPollSec = this.deps.minPollIntervalSec ?? DEFAULT_MIN_POLL_INTERVAL_SEC;
    if (body.pollIntervalSec !== undefined && body.pollIntervalSec < minPollSec) {
      throw new AdminApiError(
        'INVALID_PARAMS',
        400,
        `pollIntervalSec must be >= ${minPollSec}`,
      );
    }

    const effectiveTier = body.tier ?? existing.tier;
    const tierCap = CHANNEL_TIER_MAX_AUTO_WATCH[effectiveTier];
    if (body.maxAutoWatch !== undefined && body.maxAutoWatch > tierCap) {
      throw new AdminApiError(
        'INVALID_PARAMS',
        400,
        `maxAutoWatch (${body.maxAutoWatch}) exceeds tier "${effectiveTier}" hard cap (${tierCap})`,
        { tier: effectiveTier, maxAllowed: tierCap },
      );
    }

    const effectiveUseSharedPool = body.useSharedPubgPool ?? existing.useSharedPubgPool;
    if (
      effectiveUseSharedPool &&
      body.pubgApiKey !== undefined &&
      body.pubgApiKey !== null
    ) {
      throw new AdminApiError(
        'INVALID_PARAMS',
        400,
        'Cannot supply pubgApiKey when useSharedPubgPool is true',
      );
    }

    if (body.llmBaseUrl !== undefined) {
      validateHttpUrlOrNull(body.llmBaseUrl);
    }

    const updatePatch: Parameters<ChannelStore['updateChannel']>[1] = {};
    if (body.enabled !== undefined) updatePatch.enabled = body.enabled;
    if (body.tier !== undefined) updatePatch.tier = body.tier;
    if (body.sizeTier !== undefined) updatePatch.sizeTier = body.sizeTier;
    if (body.maxAutoWatch !== undefined) updatePatch.maxAutoWatch = body.maxAutoWatch;
    if (body.dailySummaryEnabled !== undefined) {
      updatePatch.dailySummaryEnabled = body.dailySummaryEnabled;
    }
    if (body.monthlySummaryEnabled !== undefined) {
      updatePatch.monthlySummaryEnabled = body.monthlySummaryEnabled;
    }
    if (body.pollIntervalSec !== undefined) updatePatch.pollIntervalSec = body.pollIntervalSec;
    if (body.dailyMsgCap !== undefined) updatePatch.dailyMsgCap = body.dailyMsgCap;
    if (body.useSharedPubgPool !== undefined) {
      updatePatch.useSharedPubgPool = body.useSharedPubgPool;
      if (body.useSharedPubgPool && !existing.sharedPubgKeyId && this.deps.sharedKeyManager) {
        const assigned = this.deps.sharedKeyManager.assignKeyForChannel?.(channelId);
        if (assigned) {
          updatePatch.sharedPubgKeyId = assigned.id;
        }
      }
    }
    if (body.pubgApiKey !== undefined) {
      updatePatch.pubgApiKey = body.pubgApiKey;
      if (body.pubgApiKey !== null && existing.useDefaultPubgKey) {
        updatePatch.useDefaultPubgKey = false;
      }
    }
    if (body.adviceMode !== undefined) updatePatch.adviceMode = body.adviceMode;
    if (body.llmBaseUrl !== undefined) updatePatch.llmBaseUrl = body.llmBaseUrl;
    if (body.llmApiKey !== undefined) {
      updatePatch.llmApiKey = body.llmApiKey;
      if (body.llmApiKey !== null && existing.useDefaultLlm) {
        updatePatch.useDefaultLlm = false;
      }
    }
    if (body.llmModel !== undefined) updatePatch.llmModel = body.llmModel;
    if (body.allowPrivateLlmUrl !== undefined) {
      updatePatch.allowPrivateLlmUrl = body.allowPrivateLlmUrl;
    }
    if (body.wake === true) {
      updatePatch.hibernatedAt = null;
    }

    if (Object.keys(updatePatch).length > 0) {
      this.deps.channelStore.updateChannel(channelId, updatePatch);
    }

    if (body.autoPushPaused !== undefined) {
      if (this.deps.setChannelAutoPushPaused) {
        await this.deps.setChannelAutoPushPaused(channelId, body.autoPushPaused);
      } else {
        this.writeAutoPushPausedMeta(channelId, body.autoPushPaused);
      }
    }
    if (body.wake === true) {
      await this.deps.wakeChannel?.(channelId);
    }
    await this.deps.reloadDynamicChannel?.(channelId);

    // Strictly sanitize audit summary (never record raw API keys).
    const safeAuditSummary: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(body)) {
      if (k === 'pubgApiKey' || k === 'llmApiKey') {
        safeAuditSummary[k] = v === null ? 'cleared' : 'updated';
      } else {
        safeAuditSummary[k] = v;
      }
    }
    this.audit('channel.update', 'channel', channelId, safeAuditSummary, ctx.clientIp);

    const updated = this.getChannelView(channelId)!;
    return this.buildChannelDetail(updated);
  }

  private async handleResetChannelHealth(
    channelId: string,
    ctx: RouteContext,
  ): Promise<ChannelDetailResponse> {
    const existing = this.getChannelView(channelId);
    if (!existing) {
      throw new AdminApiError('NOT_FOUND', 404, `Channel not found: ${channelId}`);
    }
    await this.deps.resetChannelHealth?.(channelId);
    this.audit('channel.reset_health', 'channel', channelId, { reset: true }, ctx.clientIp);
    return this.buildChannelDetail(this.getChannelView(channelId) ?? existing);
  }

  private async handleDeleteChannel(channelId: string, ctx: RouteContext) {
    const existing = this.getChannelView(channelId);
    if (!existing) {
      throw new AdminApiError('NOT_FOUND', 404, `Channel not found: ${channelId}`);
    }
    if (existing.source !== 'dynamic') {
      throw new AdminApiError(
        'READ_ONLY_FILE_CHANNEL',
        409,
        `Channel "${channelId}" is managed by ${existing.source} and cannot be deleted via Admin API`,
      );
    }
    const body = parseBody(deleteChannelSchema, ctx.body);
    if (body.confirmChannelId !== channelId) {
      throw new AdminApiError(
        'INVALID_PARAMS',
        400,
        'confirmChannelId must match path parameter channelId',
      );
    }
    const purgeData = body.purgeData ?? true;
    await this.deps.stopChannel?.(channelId);
    this.deps.channelStore.deleteChannel(channelId, { purgeData });
    this.audit('channel.delete', 'channel', channelId, { purgeData }, ctx.clientIp);
    return { deleted: true, channelId, purgedData: purgeData };
  }

  // ---- Module 6 ----

  private async probePubgKey(apiKey: string): Promise<PubgVerifyApiKeyResult> {
    if (this.deps.verifyPubgApiKey) {
      return this.deps.verifyPubgApiKey(apiKey);
    }
    const client = new PubgClient({ apiKey });
    try {
      return await client.verifyApiKey();
    } finally {
      await client.close();
    }
  }

  private handleListSharedKeys(): SharedPubgKeyItem[] {
    return this.buildSharedKeyItems();
  }

  private async handleCreateSharedKey(ctx: RouteContext): Promise<SharedPubgKeyItem> {
    const body = parseBody(createSharedKeySchema, ctx.body);
    if (!this.deps.secretBox) {
      throw new AdminApiError(
        'INTERNAL_ERROR',
        500,
        'CONFIG_MASTER_KEY is required to store encrypted shared PUBG API keys',
      );
    }
    const fingerprint = fingerprintSecret(body.apiKey);
    if (this.deps.sharedKeyStore.getByFingerprint(fingerprint)) {
      throw new AdminApiError('CONFLICT', 409, 'Shared PUBG API key already exists');
    }

    let observedRpmLimit: number | null = null;
    let lastVerifiedAt: string | null = null;
    if (body.verifyBeforeSave !== false) {
      const probe = await this.probePubgKey(body.apiKey);
      if (probe.status === 401 || probe.status === 403) {
        throw new AdminApiError(
          'INVALID_PARAMS',
          400,
          'PUBG API key verification failed (unauthorized)',
          { pubgStatus: probe.status },
        );
      }
      if (!probe.ok) {
        const safeErr = redactText(probe.error ?? 'PUBG API probe failed', [
          ...this.extraSecrets(),
          body.apiKey,
        ]);
        throw new AdminApiError('PUBG_API_ERROR', 502, safeErr || 'PUBG API probe failed');
      }
      observedRpmLimit =
        probe.rateLimitRpm !== undefined && Number.isFinite(probe.rateLimitRpm)
          ? Math.floor(probe.rateLimitRpm)
          : null;
      lastVerifiedAt = this.nowIso();
    }

    const id = `sk_${randomBytes(6).toString('hex')}`;
    const apiKeyEnc = this.deps.secretBox.encrypt(body.apiKey, buildSharedKeyAad(id));
    let created;
    try {
      created = this.deps.sharedKeyStore.create({
        id,
        label: body.label,
        apiKeyEnc,
        keyFingerprint: fingerprint,
        configuredRpm: body.configuredRpm ?? 10,
        observedRpmLimit,
        enabled: true,
        healthStatus: 'healthy',
        lastVerifiedAt,
      });
    } catch (err) {
      if (err instanceof SharedKeyDuplicateError) {
        throw new AdminApiError('CONFLICT', 409, 'Shared PUBG API key already exists');
      }
      throw err;
    }

    await this.deps.onSharedKeyChanged?.();
    this.audit(
      'shared_key.create',
      'shared_key',
      id,
      { label: created.label, fingerprint, configuredRpm: created.configuredRpm },
      ctx.clientIp,
    );

    return mapSharedKeyItem(
      created,
      {
        recent1mRequests: 0,
        rateLimit429Count24h: 0,
        authErrorCount24h: 0,
        boundChannelCount: 0,
      },
      body.apiKey,
      this.extraSecrets(),
    );
  }

  private async handlePatchSharedKey(id: string, ctx: RouteContext): Promise<SharedPubgKeyItem> {
    const existing = this.deps.sharedKeyStore.getById(id);
    if (!existing) {
      throw new AdminApiError('NOT_FOUND', 404, `Shared PUBG key not found: ${id}`);
    }
    const body = parseBody(patchSharedKeySchema, ctx.body);
    if (body.apiKey === null) {
      throw new AdminApiError(
        'INVALID_PARAMS',
        400,
        'apiKey cannot be cleared to null on a shared key; delete the key instead',
      );
    }

    const updatePatch: Parameters<SharedKeyStore['update']>[1] = {};
    if (body.label !== undefined) updatePatch.label = body.label;
    if (body.enabled !== undefined) {
      updatePatch.enabled = body.enabled;
      if (!body.enabled) {
        updatePatch.healthStatus = 'disabled';
      } else if (existing.healthStatus === 'disabled') {
        updatePatch.healthStatus = 'healthy';
      }
    }
    if (body.configuredRpm !== undefined) updatePatch.configuredRpm = body.configuredRpm;

    let newPlaintext: string | null = null;
    if (body.apiKey !== undefined) {
      if (!this.deps.secretBox) {
        throw new AdminApiError(
          'INTERNAL_ERROR',
          500,
          'CONFIG_MASTER_KEY is required to update shared PUBG API key',
        );
      }
      newPlaintext = body.apiKey;
      updatePatch.apiKeyEnc = this.deps.secretBox.encrypt(body.apiKey, buildSharedKeyAad(id));
      updatePatch.keyFingerprint = fingerprintSecret(body.apiKey);
    }

    let updated;
    try {
      updated = this.deps.sharedKeyStore.update(id, updatePatch);
    } catch (err) {
      if (err instanceof SharedKeyDuplicateError) {
        throw new AdminApiError('CONFLICT', 409, 'Shared PUBG API key fingerprint already exists');
      }
      throw err;
    }
    if (!updated) {
      throw new AdminApiError('NOT_FOUND', 404, `Shared PUBG key not found: ${id}`);
    }

    if (updatePatch.configuredRpm !== undefined || updatePatch.healthStatus !== undefined) {
      this.deps.pubgKeyPool?.updateBucketMeta(updated.keyFingerprint, {
        ...(updatePatch.label !== undefined ? { label: updated.label } : {}),
        ...(updatePatch.healthStatus !== undefined ? { healthStatus: updated.healthStatus } : {}),
        ...(updatePatch.configuredRpm !== undefined ? { rateLimitRpm: updated.configuredRpm } : {}),
      });
    }
    await this.deps.onSharedKeyChanged?.();

    const safeSummary: Record<string, unknown> = {
      ...(body.label !== undefined ? { label: body.label } : {}),
      ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
      ...(body.configuredRpm !== undefined ? { configuredRpm: body.configuredRpm } : {}),
      ...(body.apiKey !== undefined ? { apiKey: 'updated' } : {}),
    };
    this.audit('shared_key.update', 'shared_key', id, safeSummary, ctx.clientIp);

    const plaintext = newPlaintext ?? this.decryptSharedKeyPlaintextSafely(updated.id, updated.apiKeyEnc);
    const bucket = this.deps.pubgKeyPool?.getBucketMetric(updated.keyFingerprint) ?? null;
    const boundCount = this.deps.sharedKeyManager
      ? this.deps.sharedKeyManager.getBoundCount(updated.id)
      : this.deps.channelStore.listUsingSharedKey(updated.id).length;

    return mapSharedKeyItem(
      updated,
      {
        recent1mRequests: bucket?.recent1mRequests ?? 0,
        rateLimit429Count24h: bucket?.rateLimit429Count24h ?? 0,
        authErrorCount24h: bucket?.authErrorCount24h ?? 0,
        boundChannelCount: boundCount,
      },
      plaintext,
      this.extraSecrets(),
    );
  }

  private async handleDeleteSharedKey(id: string, ctx: RouteContext) {
    const existing = this.deps.sharedKeyStore.getById(id);
    if (!existing) {
      throw new AdminApiError('NOT_FOUND', 404, `Shared PUBG key not found: ${id}`);
    }
    // Strictly read ?force=true from query string only; never inspect body.
    const force = ctx.query.get('force') === 'true';
    const boundChannels = this.deps.channelStore.listUsingSharedKey(id);
    let migratedChannels = 0;

    if (boundChannels.length > 0) {
      const fallbacks = this.deps.sharedKeyStore
        .listAssignable()
        .filter((k) => k.id !== id);

      if (fallbacks.length === 0) {
        if (!force) {
          throw new AdminApiError(
            'CONFLICT',
            409,
            `Shared key "${id}" is still mounted by ${boundChannels.length} channel(s) and no healthy fallback key exists; pass ?force=true to delete`,
            { boundChannelCount: boundChannels.length },
          );
        }
        this.deps.channelStore.reassignSharedKey(id, null);
      } else {
        const counts = new Map<string, number>();
        for (const f of fallbacks) {
          counts.set(f.id, this.deps.channelStore.listUsingSharedKey(f.id).length);
        }
        for (const ch of boundChannels) {
          let best = fallbacks[0]!;
          let bestCount = counts.get(best.id) ?? 0;
          for (const candidate of fallbacks.slice(1)) {
            const c = counts.get(candidate.id) ?? 0;
            if (c < bestCount) {
              best = candidate;
              bestCount = c;
            }
          }
          this.deps.channelStore.updateChannel(ch.channelId, { sharedPubgKeyId: best.id });
          counts.set(best.id, bestCount + 1);
          await this.deps.reloadDynamicChannel?.(ch.channelId);
          migratedChannels += 1;
        }
      }
    }

    this.deps.sharedKeyStore.deleteById(id);
    await this.deps.onSharedKeyChanged?.();
    this.audit(
      'shared_key.delete',
      'shared_key',
      id,
      { force, migratedChannels, previousBoundCount: boundChannels.length },
      ctx.clientIp,
    );
    return { deleted: true, id, migratedChannels };
  }

  private async handleVerifySharedKey(id: string, ctx: RouteContext) {
    const existing = this.deps.sharedKeyStore.getById(id);
    if (!existing) {
      throw new AdminApiError('NOT_FOUND', 404, `Shared PUBG key not found: ${id}`);
    }

    const startedAt = this.nowMs();
    let ok: boolean;
    let httpStatus: number | null;
    let latencyMs: number;
    let observedRpmLimit: number | null;
    let error: string | null;

    if (this.deps.sharedKeyManager) {
      const res = await this.deps.sharedKeyManager.verifySharedKey(id);
      ok = res.ok;
      httpStatus = res.httpStatus;
      latencyMs = res.latencyMs;
      observedRpmLimit = res.observedRpmLimit;
      error = res.error;
    } else {
      const plaintext = this.decryptSharedKeyPlaintextSafely(id, existing.apiKeyEnc);
      if (!plaintext) {
        throw new AdminApiError('INTERNAL_ERROR', 500, 'Unable to decrypt shared PUBG key');
      }
      const probe = await this.probePubgKey(plaintext);
      latencyMs = Math.max(0, Math.round(this.nowMs() - startedAt));
      ok = probe.ok;
      httpStatus = probe.status ?? null;
      observedRpmLimit =
        probe.rateLimitRpm !== undefined && Number.isFinite(probe.rateLimitRpm)
          ? Math.floor(probe.rateLimitRpm)
          : existing.observedRpmLimit;
      error = probe.ok
        ? null
        : redactText(probe.error ?? (httpStatus ? `HTTP ${httpStatus}` : 'verify failed'), [
            ...this.extraSecrets(),
            plaintext,
          ]);
      if (observedRpmLimit !== null) {
        this.deps.sharedKeyStore.updateObservedRpm(id, observedRpmLimit);
      }
      const nextStatus = probe.ok
        ? existing.enabled
          ? httpStatus === 429
            ? 'rate_limited'
            : 'healthy'
          : 'disabled'
        : httpStatus === 401 || httpStatus === 403
          ? 'auth_error'
          : existing.healthStatus;
      this.deps.sharedKeyStore.markHealth(id, nextStatus, error, this.nowIso());
    }

    const refreshed = this.buildSharedKeyItems().find((k) => k.id === id)!;
    this.audit(
      'shared_key.verify',
      'shared_key',
      id,
      { ok, httpStatus, latencyMs, observedRpmLimit },
      ctx.clientIp,
      ok ? 'ok' : 'failed',
      error,
    );
    return {
      ok,
      httpStatus,
      latencyMs,
      observedRpmLimit,
      error,
      item: refreshed,
    };
  }

  // ---- Module 7 ----

  private handleListInviteCodes(ctx: RouteContext) {
    const page = parsePositiveIntQuery(ctx.query, 'page', 1, 100_000);
    const pageSize = parsePositiveIntQuery(ctx.query, 'pageSize', 20, 100);
    const search = ctx.query.get('search')?.trim() || undefined;
    const status = parseOptionalEnum<InviteCodeStatus>(ctx.query, 'status', INVITE_STATUS_VALUES);
    const tier = parseOptionalEnum<ChannelTier>(ctx.query, 'tier', CHANNEL_TIERS);
    const source = parseOptionalEnum<InviteCodeSource>(ctx.query, 'source', INVITE_SOURCE_VALUES);
    const nowIso = this.nowIso();

    const paged = this.deps.inviteCodeStore.listFiltered({
      page,
      pageSize,
      search,
      status,
      tier,
      source,
      nowIso,
    });
    const items = paged.items.map((record) => {
      const usedChannels = this.deps.channelStore.listByInviteCode(record.code).map((c) => ({
        channelId: c.channelId,
        guildId: c.guildId,
        channelName: c.channelName,
      }));
      return mapInviteCodeItem(record, usedChannels, nowIso);
    });

    return {
      data: items,
      meta: buildPaginationMeta(paged.total, paged.page, paged.pageSize),
    };
  }

  private handleCreateInviteCodes(ctx: RouteContext) {
    const body = parseBody(createInviteCodesSchema, ctx.body);
    const count = body.count ?? 1;
    const boundGuildId = body.boundGuildId ?? null;
    if (count > 1 && boundGuildId !== null) {
      throw new AdminApiError(
        'INVALID_PARAMS',
        400,
        'boundGuildId must be null when count > 1',
      );
    }

    const created = this.deps.inviteCodeStore.batchCreate({
      count,
      tier: body.tier ?? 'shared_trial',
      source: 'manual',
      maxUses: body.maxUses ?? 1,
      expireHours: body.expireHours === undefined ? 72 : body.expireHours,
      boundGuildId,
      createdBy: 'admin_api',
      note: body.note ?? null,
    });
    const nowIso = this.nowIso();
    const items = created.map((r) => mapInviteCodeItem(r, [], nowIso));

    this.audit(
      'invite_code.create',
      'invite_code',
      created.length === 1 ? created[0]!.code : null,
      {
        count: created.length,
        tier: body.tier ?? 'shared_trial',
        maxUses: body.maxUses ?? 1,
        boundGuildId,
      },
      ctx.clientIp,
    );
    return { count: items.length, items };
  }

  private async handleRevokeInviteCode(code: string, ctx: RouteContext) {
    const existing = this.deps.inviteCodeStore.getCode(code);
    if (!existing) {
      throw new AdminApiError('NOT_FOUND', 404, `Invite code not found: ${code}`);
    }
    const body = parseBody(revokeInviteCodeSchema, ctx.body);
    this.deps.inviteCodeStore.revokeCode(existing.code);

    const disabledChannelIds: string[] = [];
    const boundChannels = this.deps.channelStore.listByInviteCode(existing.code);
    if (body.disableBoundChannels === true) {
      for (const ch of boundChannels) {
        this.deps.channelStore.setEnabled(ch.channelId, false);
        await this.deps.stopChannel?.(ch.channelId);
        disabledChannelIds.push(ch.channelId);
      }
    }

    const updated = this.deps.inviteCodeStore.getCode(existing.code)!;
    const item = mapInviteCodeItem(
      updated,
      boundChannels.map((c) => ({
        channelId: c.channelId,
        guildId: c.guildId,
        channelName: c.channelName,
      })),
      this.nowIso(),
    );

    this.audit(
      'invite_code.revoke',
      'invite_code',
      existing.code,
      {
        disableBoundChannels: body.disableBoundChannels ?? false,
        disabledChannelCount: disabledChannelIds.length,
        reason: body.reason ?? null,
      },
      ctx.clientIp,
    );
    return { item, disabledChannelIds };
  }

  // ---- Module 8 ----

  private handleListBroadcasts(ctx: RouteContext) {
    const page = parsePositiveIntQuery(ctx.query, 'page', 1, 100_000);
    const pageSize = parsePositiveIntQuery(ctx.query, 'pageSize', 20, 100);
    const status = parseOptionalEnum<BroadcastStatus>(ctx.query, 'status', BROADCAST_STATUS_VALUES);
    const paged = this.deps.broadcastStore.listJobs({ page, pageSize, status });
    return {
      data: paged.items.map(mapBroadcastJobSummary),
      meta: buildPaginationMeta(paged.total, paged.page, paged.pageSize),
    };
  }

  private async handleCreateBroadcast(ctx: RouteContext): Promise<RouteResult> {
    const body = parseBody(createBroadcastSchema, ctx.body);
    if (body.contentType === 'card') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(body.content);
      } catch {
        throw new AdminApiError(
          'INVALID_PARAMS',
          400,
          'Broadcast card content must be valid JSON array',
        );
      }
      if (!Array.isArray(parsed)) {
        throw new AdminApiError(
          'INVALID_PARAMS',
          400,
          'Broadcast card content must be a JSON array',
        );
      }
    }

    try {
      if (body.dryRun === true) {
        const res = this.deps.broadcastService.dryRun({ target: body.target });
        return { statusCode: 200, data: res };
      }
      if (body.testToSystemChannel === true) {
        const res = await this.deps.broadcastService.testToSystemChannel({
          contentType: body.contentType,
          content: body.content,
        });
        this.audit(
          'broadcast.test_send',
          'broadcast',
          res.msgId,
          { channelId: res.channelId, contentType: body.contentType },
          ctx.clientIp,
        );
        return { statusCode: 200, data: res };
      }

      const job = this.deps.broadcastService.createAndStartJob({
        title: body.title,
        contentType: body.contentType,
        content: body.content,
        target: body.target,
        confirmSend: body.confirmSend,
        ratePerSec: body.ratePerSec,
        forceUnderQuotaWarn: body.forceUnderQuotaWarn,
        createdBy: 'admin_api',
      });
      this.audit(
        'broadcast.send',
        'broadcast',
        job.id,
        {
          title: job.title,
          contentType: job.contentType,
          totalTargets: job.totalTargets,
          ratePerSec: job.ratePerSec,
          scope: job.target.scope,
        },
        ctx.clientIp,
      );
      return { statusCode: 202, data: job };
    } catch (err) {
      if (err instanceof BroadcastServiceError) {
        throw new AdminApiError(err.code, err.statusCode, err.message, err.details);
      }
      throw err;
    }
  }

  private handleGetBroadcastDetail(id: string, ctx: RouteContext): BroadcastDetailResponse {
    const job = this.deps.broadcastStore.getJob(id);
    if (!job) {
      throw new AdminApiError('NOT_FOUND', 404, `Broadcast job not found: ${id}`);
    }
    const includeDeliveries = ctx.query.get('includeDeliveries') !== 'false';
    const page = parsePositiveIntQuery(ctx.query, 'page', 1, 100_000);
    const pageSize = parsePositiveIntQuery(ctx.query, 'pageSize', 20, 100);
    const deliveryStatus = parseOptionalEnum<BroadcastDeliveryStatus>(
      ctx.query,
      'deliveryStatus',
      BROADCAST_DELIVERY_STATUS_VALUES,
    );

    const summary = mapBroadcastJobSummary(job);
    if (!includeDeliveries) {
      return {
        ...summary,
        content: job.content,
        deliveries: [],
        deliveriesMeta: buildPaginationMeta(0, page, pageSize),
      };
    }

    const paged = this.deps.broadcastStore.listDeliveries(id, {
      page,
      pageSize,
      status: deliveryStatus,
    });
    const extra = this.extraSecrets();
    return {
      ...summary,
      content: job.content,
      deliveries: paged.items.map((d) => mapBroadcastDeliveryItem(d, extra)),
      deliveriesMeta: buildPaginationMeta(paged.total, paged.page, paged.pageSize),
    };
  }

  private handleCancelBroadcast(id: string, ctx: RouteContext) {
    const cancelled = this.deps.broadcastService.cancelJob(id);
    if (!cancelled) {
      throw new AdminApiError('NOT_FOUND', 404, `Broadcast job not found: ${id}`);
    }
    this.audit('broadcast.cancel', 'broadcast', id, { status: cancelled.status }, ctx.clientIp);
    return mapBroadcastJobSummary(cancelled);
  }

  private handleRecallBroadcast(id: string, ctx: RouteContext) {
    const body = parseBody(recallBroadcastSchema, ctx.body);
    try {
      const res = this.deps.broadcastService.recallJob(id, { confirmRecall: body.confirmRecall });
      this.audit(
        'broadcast.recall',
        'broadcast',
        id,
        { recallQueuedCount: res.recallQueuedCount },
        ctx.clientIp,
      );
      return res;
    } catch (err) {
      if (err instanceof BroadcastServiceError) {
        throw new AdminApiError(err.code, err.statusCode, err.message, err.details);
      }
      throw err;
    }
  }

  // ---- Module 9 ----

  private handleListAuditLogs(ctx: RouteContext) {
    const page = parsePositiveIntQuery(ctx.query, 'page', 1, 100_000);
    const pageSize = parsePositiveIntQuery(ctx.query, 'pageSize', 20, 100);
    const source = parseOptionalEnum<AuditSource>(ctx.query, 'source', AUDIT_SOURCE_VALUES);
    const result = parseOptionalEnum<AuditResult>(ctx.query, 'result', AUDIT_RESULT_VALUES);
    const action = ctx.query.get('action')?.trim() || undefined;
    const actor = ctx.query.get('actor')?.trim() || undefined;
    const targetId = ctx.query.get('targetId')?.trim() || undefined;
    const fromUtc = parseOptionalIsoQuery(ctx.query, 'fromUtc');
    const toUtc = parseOptionalIsoQuery(ctx.query, 'toUtc');

    const paged = this.deps.auditLogStore.listFiltered({
      page,
      pageSize,
      source,
      result,
      action,
      actor,
      targetId,
      fromUtc,
      toUtc,
    });
    const extra = this.extraSecrets();
    return {
      data: paged.items.map((item) => mapAuditLogItem(item, extra)),
      meta: buildPaginationMeta(paged.total, paged.page, paged.pageSize),
    };
  }

  private handleLookup(ctx: RouteContext): LookupResponse {
    const rawQ = ctx.query.get('q');
    const q = rawQ?.trim() ?? '';
    if (q.length < 1 || q.length > 64) {
      throw new AdminApiError(
        'INVALID_PARAMS',
        400,
        'Query parameter "q" is required and must be 1..64 characters',
      );
    }

    const extra = this.extraSecrets();
    const pattern = `%${escapeLikePattern(q)}%`;
    const qLower = q.toLowerCase();

    const globalBindings = this.deps.userBindingStore.search(q, 50).map((b) => ({
      kookUserId: b.kookUserId,
      accountId: b.accountId,
      pubgName: b.pubgName,
      platform: b.platform,
      displayName: b.displayName,
      updatedAt: b.updatedAt,
    }));

    const playerRows = this.deps.db
      .prepare(
        `SELECT p.channel_id,
                COALESCE(c.guild_id, '') AS guild_id,
                c.channel_name,
                p.account_id,
                p.pubg_name,
                p.display_name,
                p.kook_user_id,
                p.auto_watch,
                p.is_active
         FROM channel_players p
         LEFT JOIN channels c ON c.channel_id = p.channel_id
         WHERE p.channel_id = ?
            OR p.account_id = ?
            OR p.kook_user_id = ?
            OR p.pubg_name LIKE ? COLLATE NOCASE ESCAPE '\\'
            OR COALESCE(p.display_name, '') LIKE ? ESCAPE '\\'
         ORDER BY p.updated_at DESC
         LIMIT 50`,
      )
      .all(q, q, q, pattern, pattern) as Array<{
      channel_id: string;
      guild_id: string;
      channel_name: string | null;
      account_id: string;
      pubg_name: string;
      display_name: string | null;
      kook_user_id: string | null;
      auto_watch: number;
      is_active: number;
    }>;

    const allChannels = this.getAllChannelViews();
    const channelMap = new Map(allChannels.map((c) => [c.channelId, c]));
    const guildExitedMap = this.loadGuildExitedMap();

    const channelPlayers = playerRows.map((row) => {
      const ch = channelMap.get(row.channel_id);
      return {
        channelId: row.channel_id,
        guildId: ch?.guildId ?? row.guild_id,
        channelName: ch?.channelName ?? row.channel_name,
        accountId: row.account_id,
        pubgName: row.pubg_name,
        displayName: row.display_name,
        kookUserId: row.kook_user_id,
        autoWatch: row.auto_watch === 1,
        isActive: row.is_active === 1,
      };
    });

    const matchedChannels = allChannels
      .filter(
        (c) =>
          c.channelId === q ||
          c.guildId === q ||
          (c.channelName?.toLowerCase().includes(qLower) ?? false),
      )
      .slice(0, 50)
      .map((c) => {
        const rt = this.deps.getChannelRuntimeSnapshot?.(c.channelId) ?? null;
        return {
          channelId: c.channelId,
          guildId: c.guildId,
          channelName: c.channelName,
          status: deriveChannelHealthStatus({
            guildExitedAt: guildExitedMap.get(c.guildId) ?? null,
            hibernatedAt: c.hibernatedAt,
            runtimeStatus: rt?.status ?? null,
            enabled: c.enabled,
          }),
          tier: c.tier,
          lastError: redactText(rt?.lastError ?? null, extra),
        };
      });

    const matchedChannelIds = matchedChannels.map((c) => c.channelId);
    const recentMatchConditions = ['channel_id = ?', 'match_id = ?'];
    const recentMatchParams: Array<string | number> = [q, q];
    if (matchedChannelIds.length > 0) {
      const placeholders = matchedChannelIds.map(() => '?').join(', ');
      recentMatchConditions.push(`channel_id IN (${placeholders})`);
      recentMatchParams.push(...matchedChannelIds);
    }

    const matchRows = this.deps.db
      .prepare(
        `SELECT channel_id, match_id, roster_id, status, retry_count, last_error, updated_at
         FROM processed_matches
         WHERE ${recentMatchConditions.join(' OR ')}
         ORDER BY updated_at DESC
         LIMIT 50`,
      )
      .all(...recentMatchParams) as Array<{
      channel_id: string;
      match_id: string;
      roster_id: string;
      status: string;
      retry_count: number;
      last_error: string | null;
      updated_at: string;
    }>;

    return {
      query: q,
      globalBindings,
      channelPlayers,
      matchedChannels,
      recentMatches: matchRows.map((m) => ({
        channelId: m.channel_id,
        matchId: m.match_id,
        rosterId: m.roster_id,
        status: m.status,
        retryCount: Number(m.retry_count),
        lastError: redactText(m.last_error, extra),
        updatedAt: m.updated_at,
      })),
    };
  }
}
