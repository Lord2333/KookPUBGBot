import type { ChannelSizeTier, ChannelSource, ChannelTier } from '../config/channels-config.js';
import type { AdviceMode, DeploymentProfile, LlmScope, LlmStyle, PubgPlatform } from '../config/env.js';
import type { KookQuotaGuardLevel, KookQuotaSnapshot } from '../kook/quota-guard.js';
import type { PubgBucketMetric } from '../pubg/key-pool.js';
import {
  fingerprintSecret,
  maskSecret,
  redactSecretTokens,
} from '../security/secret-box.js';
import { sanitizeAuditPayload, type AuditLogRecord, type AuditResult, type AuditSource } from '../storage/audit-log-store.js';
import type { BotInviteLinkRecord } from '../storage/bot-invite-store.js';
import type {
  BroadcastContentType,
  BroadcastDeliveryRecord,
  BroadcastDeliveryStatus,
  BroadcastJobRecord,
  BroadcastStatus,
  BroadcastTargetFilter,
  BroadcastTargetScope,
  ChannelHealthStatus,
} from '../storage/broadcast-store.js';
import type { BlacklistGuildRecord, OnboardingDmStatus } from '../storage/guild-store.js';
import {
  deriveInviteCodeStatus,
  type InviteCodeRecord,
  type InviteCodeSource,
  type InviteCodeStatus,
} from '../storage/invite-code-store.js';
import type { SharedKeyHealthStatus, SharedPubgKeyRecord } from '../storage/shared-key-store.js';
import type { JoinPolicy, OnboardingInviteMode } from '../storage/system-settings-store.js';

export type {
  AdviceMode,
  AuditResult,
  AuditSource,
  BroadcastContentType,
  BroadcastDeliveryStatus,
  BroadcastStatus,
  BroadcastTargetFilter,
  BroadcastTargetScope,
  ChannelHealthStatus,
  ChannelSizeTier,
  ChannelSource,
  ChannelTier,
  DeploymentProfile,
  InviteCodeSource,
  InviteCodeStatus,
  JoinPolicy,
  KookQuotaGuardLevel,
  LlmScope,
  LlmStyle,
  OnboardingDmStatus,
  OnboardingInviteMode,
  PubgBucketMetric,
  PubgPlatform,
  SharedKeyHealthStatus,
};

export type ApiErrorCode =
  | 'UNAUTHORIZED'
  | 'FORBIDDEN_ACTION'
  | 'NOT_FOUND'
  | 'INVALID_PARAMS'
  | 'CONFLICT'
  | 'READ_ONLY_FILE_CHANNEL'
  | 'IDEMPOTENCY_CONFLICT'
  | 'MAINTENANCE_ACTIVE'
  | 'RATE_LIMITED'
  | 'KOOK_API_ERROR'
  | 'PUBG_API_ERROR'
  | 'INTERNAL_ERROR';

export interface PaginationMeta {
  page: number;
  pageSize: number;
  total: number;
  pageTotal: number;
}

export interface ApiSuccess<T, M = undefined> {
  ok: true;
  data: T;
  meta?: M;
  requestId: string;
}

export interface ApiErrorBody {
  code: ApiErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export interface ApiError {
  ok: false;
  error: ApiErrorBody;
  requestId: string;
}

export type ApiResponse<T, M = undefined> = ApiSuccess<T, M> | ApiError;

export type SecretSource = 'shared_pool' | 'custom' | 'env' | 'none';

export interface SecretSummary {
  configured: boolean;
  source: SecretSource;
  fingerprint: string | null;
  maskedPreview: string | null;
}

export type SecretWritePatch = string | null | undefined;

export type AdminCapability =
  | 'overview'
  | 'system_settings'
  | 'reload_file_channels'
  | 'bot_invites'
  | 'guilds'
  | 'channels'
  | 'shared_keys'
  | 'invite_codes'
  | 'broadcasts'
  | 'audit_logs'
  | 'lookup';

export interface MetaResponse {
  apiVersion: '1.0';
  botVersion: string;
  deploymentProfile: DeploymentProfile;
  capabilities: AdminCapability[];
  botIdentity: {
    userId: string | null;
    username: string | null;
    clientId: string | null;
    appIdConfigured: boolean;
  };
  adminApi: {
    bindMode: 'loopback' | 'custom';
    cliOnlyNotice: string;
  };
  serverTimeUtc: string;
  kookQuotaResetUtc: string;
  timezone: string;
}

export interface OverviewResponse {
  uptimeSec: number;
  deploymentProfile: DeploymentProfile;
  maintenanceMode: boolean;
  sharedPoolPaused: boolean;
  joinPolicy: JoinPolicy;
  onboardingInviteMode: OnboardingInviteMode;
  kookQuota: KookQuotaSnapshot;
  pubgKeyPool: {
    sharedKeyCount: number;
    healthySharedKeyCount: number;
    totalBuckets: number;
    buckets: PubgBucketMetric[];
  };
  channelsSummary: {
    total: number;
    active: number;
    maxActive: number;
    paused: number;
    hibernated: number;
    authError: number;
    kookError: number;
    zombieGuildCount: number;
    totalBoundUsers: number;
    totalAutoWatchPlayers: number;
  };
  system: {
    rssBytes: number;
    heapUsedBytes: number;
    memoryLimitBytes: number | null;
    playwright: {
      browserAlive: boolean;
      concurrency: number;
      activeRenders: number;
      highQueueDepth: number;
      normalQueueDepth: number;
      maxQueueSize: number;
      avgRenderMs: number | null;
      timeoutCount24h: number;
    };
    telemetryConcurrency: number;
    sqlite: {
      schemaVersion: number;
      dbSizeBytes: number | null;
      walSizeBytes: number | null;
      lastRetentionRunAt: string | null;
      lastBackupAt: string | null;
    };
    ws: {
      connected: boolean;
      lastHeartbeatLatencyMs: number | null;
      reconnectCount24h: number;
    };
  };
}

export interface SystemSettingsResponse {
  maintenanceMode: boolean;
  maintenanceNotice: string;
  sharedPoolPaused: boolean;
  joinPolicy: JoinPolicy;
  onboardingInviteMode: OnboardingInviteMode;
  inviteCodeRequired: boolean;
  autoDmInvite: {
    defaultTier: ChannelTier;
    expireHours: number;
    maxPerOwner30d: number;
    dailyGlobalCap: number;
    dailyIssuedToday: number;
    bindToGuild: boolean;
  };
  manualGuideTemplate: {
    groupInviteUrl: string;
    messageTemplate: string;
  };
  limits: {
    maxActiveChannels: number;
    sharedChannelDailyMsgCap: number;
    byokChannelDailyMsgCap: number;
    zombieUnconfiguredGuildDays: number;
    idleHibernateDays: number;
  };
  retentionPolicy: {
    matchCacheRetentionDays: number;
    processedMatchRetentionDays: number;
    dailyStatsRetentionMonths: number;
    dataCleanupHour: number;
    timezone: string;
    envReadOnly: true;
    note: string;
  };
}

export interface BotInvitePermissionPreset {
  key: 'minimal' | 'recommended' | 'with_reactions';
  label: string;
  permissions: number;
  description: string;
}

export interface BotInviteLinkItem {
  id: string;
  label: string;
  permissions: number;
  stateTag: string;
  inviteUrl: string | null;
  enabled: boolean;
  maxJoins: number | null;
  usedJoins: number;
  expiresAt: string | null;
  defaultTier: ChannelTier | null;
  bypassInviteCode: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface BotInviteListResponse {
  joinPolicy: JoinPolicy;
  appIdConfigured: boolean;
  permissionPresets: BotInvitePermissionPreset[];
  items: BotInviteLinkItem[];
}

export interface GuildListItem {
  guildId: string;
  name: string;
  icon: string | null;
  ownerKookId: string | null;
  joinedAt: string | null;
  inviteStateTag: string | null;
  configuredChannelCount: number;
  activeChannelCount: number;
  totalAutoWatchPlayers: number;
  onboardingDmStatus: OnboardingDmStatus;
  isBlacklisted: boolean;
  isZombie: boolean;
  zombieReason: 'unconfigured_timeout' | 'all_channels_hibernated' | null;
}

export interface GuildDetailResponse extends GuildListItem {
  topic: string | null;
  region: string | null;
  defaultChannelId: string | null;
  kookSyncError: string | null;
  channels: Array<{
    channelId: string;
    channelName: string | null;
    source: ChannelSource;
    status: ChannelHealthStatus;
    tier: ChannelTier;
    sizeTier: ChannelSizeTier;
    autoWatchCount: number;
    maxAutoWatch: number;
  }>;
  issuedInviteCodes: Array<{
    code: string;
    status: InviteCodeStatus;
    tier: ChannelTier;
    createdAt: string;
    expiresAt: string | null;
  }>;
}

export interface BlacklistGuildItem {
  guildId: string;
  guildName: string | null;
  reason: string | null;
  blockedBy: string;
  createdAt: string;
  autoRejectedCount: number;
}

export interface ChannelListItem {
  channelId: string;
  guildId: string;
  channelName: string | null;
  source: ChannelSource;
  readOnlyConfig: boolean;
  enabled: boolean;
  autoPushPaused: boolean;
  status: ChannelHealthStatus;
  tier: ChannelTier;
  sizeTier: ChannelSizeTier;
  pubgKey: SecretSummary;
  llmKey: SecretSummary;
  adviceMode: AdviceMode;
  llmCircuitState: 'closed' | 'open' | 'half_open' | null;
  dailySummaryEnabled: boolean;
  monthlySummaryEnabled: boolean;
  autoWatchCount: number;
  maxAutoWatch: number;
  boundUserCount: number;
  dailyMsgUsedToday: number;
  dailyMsgCap: number;
  lastMatchAt: string | null;
  lastCommandAt: string | null;
  lastError: string | null;
  updatedAt: string;
}

export interface ChannelDetailResponse extends ChannelListItem {
  pubgPlatform: PubgPlatform;
  useSharedPubgPool: boolean;
  sharedPubgKeyId: string | null;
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
  ownerKookId: string | null;
  adminKookIds: string[];
  inviteCodeUsed: string | null;
  pushedMatchCount: number;
  consecutiveFailures: number;
  createdAt: string;
}

export interface SharedPubgKeyItem {
  id: string;
  label: string;
  keySummary: SecretSummary;
  enabled: boolean;
  healthStatus: SharedKeyHealthStatus;
  configuredRpm: number;
  observedRpmLimit: number | null;
  recent1mRequests: number;
  rateLimit429Count24h: number;
  authErrorCount24h: number;
  boundChannelCount: number;
  lastVerifiedAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface InviteCodeItem {
  code: string;
  tier: ChannelTier;
  source: InviteCodeSource;
  status: InviteCodeStatus;
  maxUses: number;
  usedCount: number;
  expiresAt: string | null;
  revoked: boolean;
  boundGuildId: string | null;
  issuedForOwnerId: string | null;
  createdBy: string;
  note: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  usedChannels: Array<{
    channelId: string;
    guildId: string;
    channelName: string | null;
  }>;
}

export interface BroadcastJobSummary {
  id: string;
  title: string;
  contentType: BroadcastContentType;
  contentPreview: string;
  target: BroadcastTargetFilter;
  status: BroadcastStatus;
  totalTargets: number;
  sentCount: number;
  failedCount: number;
  recalledCount: number;
  ratePerSec: number;
  createdBy: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface BroadcastDeliveryItem {
  channelId: string;
  guildId: string;
  channelName: string | null;
  status: BroadcastDeliveryStatus;
  msgId: string | null;
  error: string | null;
  sentAt: string | null;
  recalledAt: string | null;
}

export interface BroadcastDetailResponse extends BroadcastJobSummary {
  content: string;
  deliveries: BroadcastDeliveryItem[];
  deliveriesMeta: PaginationMeta;
}

export interface AuditLogItem {
  id: number;
  source: AuditSource;
  actor: string;
  action: string;
  targetType: string | null;
  targetId: string | null;
  payloadSummary: Record<string, unknown> | null;
  ip: string | null;
  result: AuditResult;
  errorMessage: string | null;
  createdAt: string;
}

export interface LookupResponse {
  query: string;
  globalBindings: Array<{
    kookUserId: string;
    accountId: string;
    pubgName: string;
    platform: string;
    displayName: string | null;
    updatedAt: string;
  }>;
  channelPlayers: Array<{
    channelId: string;
    guildId: string;
    channelName: string | null;
    accountId: string;
    pubgName: string;
    displayName: string | null;
    kookUserId: string | null;
    autoWatch: boolean;
    isActive: boolean;
  }>;
  matchedChannels: Array<{
    channelId: string;
    guildId: string;
    channelName: string | null;
    status: ChannelHealthStatus;
    tier: ChannelTier;
    lastError: string | null;
  }>;
  recentMatches: Array<{
    channelId: string;
    matchId: string;
    rosterId: string;
    status: string;
    retryCount: number;
    lastError: string | null;
    updatedAt: string;
  }>;
}

export const BOT_INVITE_PERMISSION_PRESETS: readonly BotInvitePermissionPreset[] = Object.freeze([
  Object.freeze({
    key: 'minimal',
    label: '最小权限',
    permissions: 22528, // 2048 (send msg) | 4096 (manage msg) | 16384 (attach files)
    description: '发送消息、管理消息与上传图片（不含链接/提及等扩展权限）',
  }),
  Object.freeze({
    key: 'recommended',
    label: '推荐权限',
    permissions: 30720, // 2048 | 4096 | 8192 | 16384
    description: '在最小权限基础上支持嵌入链接，适合绝大多数战绩群',
  }),
  Object.freeze({
    key: 'with_reactions',
    label: '含表情回应',
    permissions: 292864, // 30720 | 262144
    description: '推荐权限 + 添加消息表情回应（用于交互反馈）',
  }),
]);

export function buildPaginationMeta(total: number, page: number, pageSize: number): PaginationMeta {
  const safeTotal = Math.max(0, Math.floor(total));
  const safePageSize = Math.max(1, Math.floor(pageSize));
  const safePage = Math.max(1, Math.floor(page));
  return {
    page: safePage,
    pageSize: safePageSize,
    total: safeTotal,
    pageTotal: safeTotal === 0 ? 0 : Math.ceil(safeTotal / safePageSize),
  };
}

export function toIsoOrNull(value: string | number | null | undefined): string | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  const ms = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms)) {
    return null;
  }
  return new Date(ms).toISOString();
}

export function redactText(
  text: string | null | undefined,
  extraSecrets?: readonly string[],
): string | null {
  if (text === null || text === undefined) {
    return null;
  }
  let cleaned = text;
  if (extraSecrets) {
    for (const secret of extraSecrets) {
      if (secret && secret.length >= 4) {
        cleaned = cleaned.replaceAll(secret, '[REDACTED]');
      }
    }
  }
  return redactSecretTokens(cleaned);
}

/**
 * Builds a SecretSummary reusing SecretBox.fingerprintSecret (12-char lowercase hex)
 * and maskSecret (`****XXXX` / `****`). Plaintext is never returned.
 */
export function buildSecretSummary(options: {
  source: SecretSource;
  plaintext?: string | null;
  fingerprintOverride?: string | null;
}): SecretSummary {
  if (options.source === 'none') {
    return {
      configured: false,
      source: 'none',
      fingerprint: null,
      maskedPreview: null,
    };
  }
  if (options.source === 'shared_pool') {
    return {
      configured: true,
      source: 'shared_pool',
      fingerprint: options.fingerprintOverride ?? null,
      maskedPreview: null,
    };
  }
  const plaintext = options.plaintext;
  if (typeof plaintext === 'string' && plaintext.length > 0) {
    return {
      configured: true,
      source: options.source,
      fingerprint: fingerprintSecret(plaintext),
      maskedPreview: maskSecret(plaintext),
    };
  }
  if (options.fingerprintOverride) {
    return {
      configured: true,
      source: options.source,
      fingerprint: options.fingerprintOverride,
      maskedPreview: null,
    };
  }
  return {
    configured: false,
    source: 'none',
    fingerprint: null,
    maskedPreview: null,
  };
}

/**
 * Canonical ChannelListItem.status priority:
 * exited > hibernated > runtime health snapshot > paused
 */
export function deriveChannelHealthStatus(params: {
  guildExitedAt?: string | null;
  hibernatedAt?: string | null;
  runtimeStatus?: 'running' | 'paused' | 'auth_error' | 'kook_error' | null;
  enabled: boolean;
}): ChannelHealthStatus {
  if (params.guildExitedAt != null) {
    return 'exited';
  }
  if (params.hibernatedAt != null) {
    return 'hibernated';
  }
  if (
    params.runtimeStatus === 'auth_error' ||
    params.runtimeStatus === 'kook_error' ||
    params.runtimeStatus === 'running' ||
    params.runtimeStatus === 'paused'
  ) {
    return params.runtimeStatus;
  }
  if (!params.enabled) {
    return 'paused';
  }
  return 'paused';
}

export function buildBotInviteUrl(params: {
  appId: string | null | undefined;
  clientId: string | null | undefined;
  permissions: number;
  stateTag: string;
}): string | null {
  const appId = params.appId?.trim();
  const clientId = params.clientId?.trim();
  if (!appId || !clientId) {
    return null;
  }
  return (
    `https://www.kookapp.cn/app/oauth2/authorize` +
    `?id=${encodeURIComponent(appId)}` +
    `&permissions=${encodeURIComponent(String(params.permissions))}` +
    `&client_id=${encodeURIComponent(clientId)}` +
    `&redirect_uri=&scope=bot` +
    `&state=${encodeURIComponent(params.stateTag)}`
  );
}

export function mapBotInviteLinkItem(
  record: BotInviteLinkRecord,
  appId: string | null | undefined,
  clientId: string | null | undefined,
): BotInviteLinkItem {
  return {
    id: record.id,
    label: record.label,
    permissions: record.permissions,
    stateTag: record.stateTag,
    inviteUrl: buildBotInviteUrl({
      appId,
      clientId,
      permissions: record.permissions,
      stateTag: record.stateTag,
    }),
    enabled: record.enabled,
    maxJoins: record.maxJoins,
    usedJoins: record.usedJoins,
    expiresAt: toIsoOrNull(record.expiresAt),
    defaultTier: record.defaultTier,
    bypassInviteCode: record.bypassInviteCode,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export function mapBlacklistGuildItem(record: BlacklistGuildRecord): BlacklistGuildItem {
  return {
    guildId: record.guildId,
    guildName: record.guildName,
    reason: record.reason,
    blockedBy: record.blockedBy,
    createdAt: record.createdAt,
    autoRejectedCount: record.autoRejectedCount,
  };
}

export function mapSharedKeyItem(
  record: SharedPubgKeyRecord,
  metrics: {
    recent1mRequests: number;
    rateLimit429Count24h: number;
    authErrorCount24h: number;
    boundChannelCount: number;
  },
  plaintextKey: string | null,
  extraSecrets?: readonly string[],
): SharedPubgKeyItem {
  return {
    id: record.id,
    label: record.label,
    keySummary: buildSecretSummary({
      source: 'custom',
      plaintext: plaintextKey,
      fingerprintOverride: record.keyFingerprint,
    }),
    enabled: record.enabled,
    healthStatus: record.healthStatus,
    configuredRpm: record.configuredRpm,
    observedRpmLimit: record.observedRpmLimit,
    recent1mRequests: metrics.recent1mRequests,
    rateLimit429Count24h: metrics.rateLimit429Count24h,
    authErrorCount24h: metrics.authErrorCount24h,
    boundChannelCount: metrics.boundChannelCount,
    lastVerifiedAt: toIsoOrNull(record.lastVerifiedAt),
    lastError: redactText(record.lastError, extraSecrets),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export function mapInviteCodeItem(
  record: InviteCodeRecord,
  usedChannels: Array<{ channelId: string; guildId: string; channelName: string | null }>,
  nowIso?: string,
): InviteCodeItem {
  return {
    code: record.code,
    tier: record.tier,
    source: record.source,
    status: deriveInviteCodeStatus(record, nowIso),
    maxUses: record.maxUses,
    usedCount: record.usedCount,
    expiresAt: toIsoOrNull(record.expiresAt),
    revoked: record.revoked,
    boundGuildId: record.boundGuildId,
    issuedForOwnerId: record.issuedForOwnerId,
    createdBy: record.createdBy,
    note: record.note,
    createdAt: record.createdAt,
    lastUsedAt: toIsoOrNull(record.lastUsedAt),
    usedChannels,
  };
}

export function mapBroadcastJobSummary(job: BroadcastJobRecord): BroadcastJobSummary {
  return {
    id: job.id,
    title: job.title,
    contentType: job.contentType,
    contentPreview: job.content.length <= 160 ? job.content : job.content.slice(0, 160),
    target: job.targetFilter,
    status: job.status,
    totalTargets: job.totalTargets,
    sentCount: job.sentCount,
    failedCount: job.failedCount,
    recalledCount: job.recalledCount,
    ratePerSec: job.ratePerSec,
    createdBy: job.createdBy,
    createdAt: job.createdAt,
    startedAt: toIsoOrNull(job.startedAt),
    finishedAt: toIsoOrNull(job.finishedAt),
  };
}

export function mapBroadcastDeliveryItem(
  delivery: BroadcastDeliveryRecord,
  extraSecrets?: readonly string[],
): BroadcastDeliveryItem {
  return {
    channelId: delivery.channelId,
    guildId: delivery.guildId,
    channelName: delivery.channelName,
    status: delivery.status,
    msgId: delivery.msgId,
    error: redactText(delivery.error, extraSecrets),
    sentAt: toIsoOrNull(delivery.sentAt),
    recalledAt: toIsoOrNull(delivery.recalledAt),
  };
}

export function mapAuditLogItem(
  record: AuditLogRecord,
  extraSecrets?: readonly string[],
): AuditLogItem {
  const sanitizedPayload = sanitizeAuditPayload(record.payloadSummary);
  let safePayload: Record<string, unknown> | null = sanitizedPayload;
  if (sanitizedPayload && extraSecrets && extraSecrets.length > 0) {
    let rawJson = JSON.stringify(sanitizedPayload);
    for (const secret of extraSecrets) {
      if (secret && secret.length >= 4) {
        rawJson = rawJson.replaceAll(secret, '[REDACTED]');
      }
    }
    try {
      safePayload = JSON.parse(rawJson) as Record<string, unknown>;
    } catch {
      safePayload = sanitizedPayload;
    }
  }
  return {
    id: record.id,
    source: record.source,
    actor: record.actor,
    action: record.action,
    targetType: record.targetType,
    targetId: record.targetId,
    payloadSummary: safePayload,
    ip: record.ip,
    result: record.result,
    errorMessage: redactText(record.errorMessage, extraSecrets),
    createdAt: record.createdAt,
  };
}
