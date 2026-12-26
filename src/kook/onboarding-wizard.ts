import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { LlmProbeConnectionResult } from '../advice/llm-client.js';
import { OpenAiCompatLlmClient } from '../advice/llm-client.js';
import type { LlmCircuitBreakerSnapshot, LlmCircuitBreakerState } from '../advice/llm-circuit-breaker.js';
import {
  DEFAULT_CHANNEL_SIZE_TIER,
  DEFAULT_CHANNEL_TIER,
  DEFAULT_SMART_POLL_SCHEDULE,
  defaultMaxAutoWatchForTier,
  type ChannelConfig,
  type ChannelDefaultsConfig,
  type ChannelSizeTier,
  type ChannelSource,
  type ChannelTier,
} from '../config/channels-config.js';
import type { AdviceMode, LlmScope, LlmStyle, PollScheduleEntry, PubgPlatform } from '../config/env.js';
import type { DailySummaryService } from '../pipeline/daily-summary.js';
import type { MatchProcessor } from '../pipeline/match-processor.js';
import type { MonthlySummaryService } from '../pipeline/monthly-summary.js';
import { formatIntervalChinese } from '../pipeline/poll-schedule.js';
import type {
  ActivateFastPollingResult,
  MatchPoller,
  PollScheduleStatus,
} from '../pipeline/poller.js';
import {
  PubgClient,
  PubgNotFoundError,
  type PubgApiHealthResult,
  type PubgVerifyApiKeyResult,
} from '../pubg/client.js';
import type { PubgPlayerSummary } from '../pubg/types.js';
import {
  fingerprintSecret,
  maskSecret,
  redactSecretTokens,
} from '../security/secret-box.js';
import { assertSafePublicLlmUrl, SsrfBlockedError } from '../security/ssrf-guard.js';
import {
  ChannelAlreadyExistsError,
  type ChannelStore,
  type DynamicChannelRecord,
} from '../storage/channel-store.js';
import { withTransaction } from '../storage/db.js';
import type { InviteCodeStore } from '../storage/invite-code-store.js';
import type { LlmSettingsStore } from '../storage/llm-settings-store.js';
import { MatchStore } from '../storage/match-store.js';
import { RosterStore } from '../storage/roster-store.js';
import type { GuildLifecycleService } from './guild-lifecycle.js';
import { verifyChannelSetupPermission } from './permissions.js';
import type { KookRestClient } from './rest-client.js';
import {
  extractButtonClickEvent,
  extractGuildLifecycleEvent,
  type KookEventPayload,
  type LoggerLike,
} from './ws-client.js';

export type ChannelHealthStatus = 'running' | 'paused' | 'auth_error' | 'kook_error';

export interface ChannelHealthSnapshot {
  status: ChannelHealthStatus;
  source: ChannelSource;
  activePlayers: number;
  pushedCount: number;
  pubgKeyFingerprint: string;
  adviceMode: AdviceMode;
  llmModel?: string;
  llmCircuitState?: LlmCircuitBreakerState;
  activeGroupCount?: number;
  lastError: string | null;
}

export interface ChannelRuntimeLike {
  readonly channelId: string;
  readonly config: ChannelConfig;
  readonly pubgKeyFingerprint: string;
  readonly tier?: ChannelTier;
  readonly sizeTier?: ChannelSizeTier;
  readonly maxAutoWatch?: number;
  readonly dailyMsgCap?: number;
  readonly useSharedPubgPool?: boolean;
  readonly sharedPubgKeyId?: string | null;
  readonly rosterStore: Pick<
    RosterStore,
    | 'listActive'
    | 'findByPubgName'
    | 'findByAccountId'
    | 'findByKookUserId'
    | 'upsertPlayer'
    | 'bindKookUser'
    | 'unbindKookUser'
    | 'deactivateByPubgName'
    | 'updatePubgName'
  > &
    Partial<
      Pick<
        RosterStore,
        | 'setAutoWatch'
        | 'activateTempWatch'
        | 'countAutoWatch'
        | 'countActiveTempWatch'
        | 'getByKookUserId'
        | 'unbindByKookUserId'
      >
    >;
  readonly matchStore: Pick<MatchStore, 'isAutoPushPaused' | 'setAutoPushPaused' | 'getStats'>;
  readonly dailyStatsStore: unknown;
  readonly llmSettingsStore?: Pick<
    LlmSettingsStore,
    'getEffectiveSettings' | 'setScopeOverride' | 'setStyleOverride' | 'clearOverrides'
  >;
  readonly pubgClient: Pick<PubgClient, 'fetchPlayersByNames' | 'fetchPlayersByIds'> & {
    checkApiStatus?: (timeoutMs?: number) => Promise<PubgApiHealthResult>;
  };
  readonly matchProcessor: Pick<MatchProcessor, 'processMatch'>;
  readonly dailySummaryService?: Pick<DailySummaryService, 'pushDailySummary'> &
    Partial<Pick<DailySummaryService, 'getActiveGroupCount'>>;
  readonly monthlySummaryService?: Pick<MonthlySummaryService, 'pushMonthlySummary'> &
    Partial<Pick<MonthlySummaryService, 'getLastSentStatus'>>;
  readonly monthlySummaryEnabled?: boolean;
  readonly poller: Pick<MatchPoller, 'bootstrapPlayerMatches'> & {
    getScheduleStatus?: () => PollScheduleStatus;
    activateFastPolling?: () => ActivateFastPollingResult;
  };
  readonly llmCircuitBreaker?: {
    getState(): LlmCircuitBreakerSnapshot;
    reset(): void;
  } | null;
  getHealthSnapshot(): ChannelHealthSnapshot;
  resetHealthError(): void;
}

export interface GlobalHealthChannelSummary {
  channelId: string;
  name?: string;
  source: ChannelSource;
  status: string;
  activePlayers: number;
  pubgKeyFingerprint: string;
  adviceMode: AdviceMode;
  llmModel?: string;
}

export interface GlobalHealthSummary {
  activeChannels: number;
  maxActiveChannels: number;
  totalTrackedPlayers: number;
  channels: GlobalHealthChannelSummary[];
}

export interface ChannelManagerLike {
  getChannel(channelId: string): ChannelRuntimeLike | undefined;
  listChannels(): ChannelRuntimeLike[];
  getActiveChannelCount(): number;
  getMaxActiveChannels(): number;
  isFileManagedChannel(channelId: string): boolean;
  getChannelSource(channelId: string): ChannelSource | null;
  upsertDynamicChannel(record: DynamicChannelRecord): Promise<ChannelRuntimeLike | null>;
  disableDynamicChannel(channelId: string): Promise<void>;
  removeDynamicChannel(channelId: string): Promise<void>;
  getGlobalHealthSummary(): GlobalHealthSummary;
}

export interface ReloadFileChannelsResult {
  added: string[];
  updated: string[];
  removed: string[];
  totalFileChannels?: number;
}

export interface OnboardingWizardConfig {
  selfServeOnboardingEnabled: boolean;
  inviteCodeRequired: boolean;
  hasMasterKey: boolean;
  superAdminKookIds: readonly string[];
  dynamicAllowDefaultPubgKey: boolean;
  dynamicAllowDefaultLlm: boolean;
  sharedPubgPoolAvailable?: boolean;
  defaultPubgApiKey?: string;
  defaultPubgHttpProxy?: string;
  defaultLlm?: {
    baseUrl: string;
    apiKey: string;
    model: string;
    scope?: LlmScope;
    style?: LlmStyle;
    extraPrompt?: string;
    timeoutMs?: number;
    maxRetries?: number;
  };
  defaults: Pick<
    ChannelDefaultsConfig,
    | 'pubgPlatform'
    | 'interactionMode'
    | 'pubgRateLimitRpm'
    | 'pollIntervalSec'
    | 'pollSchedule'
    | 'pollActiveIdleMinutes'
    | 'maxMatchAgeMinutes'
    | 'includeIbr'
    | 'includeArcade'
    | 'includeCustom'
    | 'dailySummaryEnabled'
    | 'timezone'
  > & {
    monthlySummaryEnabled?: boolean;
    tier?: ChannelTier;
    sizeTier?: ChannelSizeTier;
    maxAutoWatch?: number;
    dailyMsgCap?: number;
  };
  minPollIntervalSec: number;
}

export interface OnboardingWizardPubgClientLike {
  verifyApiKey(timeoutMs?: number): Promise<PubgVerifyApiKeyResult>;
  fetchPlayersByNames(
    platform: PubgPlatform,
    names: string[],
    options?: { priority?: 'interactive' | 'background' },
  ): Promise<PubgPlayerSummary[]>;
  close?: () => Promise<void>;
}

export interface OnboardingWizardLlmClientLike {
  probeConnection(timeoutMs?: number): Promise<LlmProbeConnectionResult>;
  close?: () => Promise<void>;
}

export interface OnboardingWizardOptions {
  db: DatabaseSync;
  restClient: Pick<
    KookRestClient,
    | 'createUserChat'
    | 'sendDirectMessage'
    | 'sendChannelMessage'
    | 'getGuildView'
    | 'getChannelView'
    | 'getUserView'
  >;
  channelStore: Pick<
    ChannelStore,
    | 'listAll'
    | 'findByChannelId'
    | 'insertChannel'
    | 'updateChannel'
    | 'updateAdmins'
    | 'setEnabled'
    | 'deleteChannel'
  >;
  inviteCodeStore: Pick<
    InviteCodeStore,
    'createCode' | 'listCodes' | 'revokeCode' | 'validateCode' | 'consumeCodeAtomically'
  > &
    Partial<Pick<InviteCodeStore, 'getCode'>>;
  channelManager: ChannelManagerLike;
  config: OnboardingWizardConfig;
  createPubgClient?: (params: {
    apiKey: string;
    proxyUrl?: string;
  }) => OnboardingWizardPubgClientLike;
  sharedPubgPoolClient?: OnboardingWizardPubgClientLike;
  createLlmClient?: (params: {
    baseUrl: string;
    apiKey: string;
    model: string;
    timeoutMs?: number;
    maxRetries?: number;
    allowPrivateUrl: false;
  }) => OnboardingWizardLlmClientLike;
  assertPublicLlmUrl?: (rawUrl: string) => Promise<URL>;
  onReloadFileChannels?: () => Promise<ReloadFileChannelsResult>;
  handleClaimDm?: (authorId: string, guildId: string) => Promise<{ ok: boolean; message: string }>;
  guildLifecycleService?: Pick<GuildLifecycleService, 'handleSelfJoinedGuild' | 'handleClaimCommand'>;
  isInviteCodeRequired?: () => boolean;
  sessionTtlMs?: number;
  nowMs?: () => number;
  logger?: LoggerLike;
}

type WizardStep =
  | 's0' // AWAIT_INVITE_CODE
  | 's1' // AWAIT_PUBG_KEY
  | 's2' // AWAIT_PLATFORM_AND_PLAYERS
  | 'sz' // AWAIT_CHANNEL_SIZE_TIER
  | 'sd' // CONFIG_SIZE_SYNC_DAILY_PROMPT
  | 's3' // AWAIT_POLL_POLICY
  | 's4' // AWAIT_LLM_CONFIG
  | 's4u' // AWAIT_LLM_BASE_URL
  | 's4k' // AWAIT_LLM_API_KEY
  | 's4m' // AWAIT_LLM_MODEL
  | 's4s' // AWAIT_LLM_STYLE
  | 'cp' // CONFIG_PICK_CHANNEL
  | 'cm' // CONFIG_MENU
  | 'ca' // CONFIG_ADMINS
  | 'caa' // CONFIG_ADMIN_ADD_ID
  | 'cd'; // CONFIG_DELETE_CONFIRM

type ChannelGovernanceRole = 'high' | 'routine' | 'none';

interface ResolvedWizardPlayer {
  accountId: string;
  pubgName: string;
  platform: PubgPlatform;
  matchIds: string[];
}

interface WizardSession {
  sessionId: string;
  userId: string;
  chatCode: string;
  mode: 'create' | 'update' | 'pick_config';
  channelId: string;
  guildId: string;
  channelName?: string;
  step: WizardStep;
  expiresAtMs: number;
  inviteCode?: string;
  tier: ChannelTier;
  sizeTier: ChannelSizeTier;
  dailySummaryEnabled: boolean;
  useSharedPubgPool: boolean;
  useDefaultPubgKey: boolean;
  pubgApiKey?: string;
  pubgRateLimitRpm: number;
  pubgPlatform: PubgPlatform;
  initialPlayers: ResolvedWizardPlayer[];
  pollIntervalSec: number;
  pollSchedule: PollScheduleEntry[];
  adviceMode: AdviceMode;
  useDefaultLlm: boolean;
  llmBaseUrl?: string;
  llmApiKey?: string;
  llmModel?: string;
  llmStyle: LlmStyle;
}

interface ChannelLockEntry {
  userId: string;
  sessionId: string;
  expiresAtMs: number;
}

interface CardButton {
  type: 'button';
  theme: 'primary' | 'secondary' | 'info' | 'warning' | 'danger' | 'success';
  value: string;
  click: 'return-val';
  text: { type: 'plain-text'; content: string };
}

type CardModule =
  | { type: 'header'; text: { type: 'plain-text'; content: string } }
  | { type: 'section'; text: { type: 'kmarkdown'; content: string } }
  | { type: 'divider' }
  | { type: 'action-group'; elements: CardButton[] }
  | { type: 'context'; elements: Array<{ type: 'kmarkdown' | 'plain-text'; content: string }> };

const DEFAULT_SESSION_TTL_MS = 15 * 60_000;
const PUBG_KEY_PROBE_TIMEOUT_MS = 10_000;
const LLM_PROBE_TIMEOUT_MS = 10_000;
const MAX_WELCOME_CHANNELS = 8;
const BUTTONS_PER_ACTION_GROUP = 4;
const PUBG_BATCH_SIZE = 10;
const MAX_CUSTOM_POLL_SEC = 86_400;

const NOOP_LOGGER: LoggerLike = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

const DM_BLOCKED_GUIDE =
  '无法向你发送私信（可能开启了隐私拒收）。请先点击我的头像主动发一条 `hi`，再回到本频道重新输入 `!pubg setup`。';

const MANUAL_DELETE_PUBG_KEY_WARNING =
  '🔒 **安全提醒**：PUBG API Key 探活通过（仅暂存加密准备，绝不回显）。请**立即长按/右键手动删除你刚才发出的那条含 Key 私聊消息**，避免留在 KOOK 聊天记录中。';

const MANUAL_DELETE_LLM_KEY_WARNING =
  '🔒 **安全提醒**：LLM API Key 探活通过（绝不回显）。请**立即长按/右键手动删除你刚才发出的那条含 LLM Key 私聊消息**，避免留在 KOOK 聊天记录中。';

const FILE_MANAGED_MESSAGE =
  '该频道由宿主机配置文件（`channels.json` / `.env`）托管，禁止通过私信向导覆写。如需修改请联系宿主机运维。';

class CapacityReachedError extends Error {
  constructor() {
    super('Active channel capacity reached');
    this.name = 'CapacityReachedError';
  }
}

class InviteCodeRaceError extends Error {
  constructor() {
    super('Invite code could not be consumed atomically');
    this.name = 'InviteCodeRaceError';
  }
}

function generateSessionId8(): string {
  return randomBytes(4).toString('hex');
}

function escapeKMarkdown(text: string): string {
  return text.replace(/[\\*~`[\]()>]/g, '\\$&');
}

function sanitizeErrorText(raw: string, secrets: readonly (string | undefined)[]): string {
  let out = raw;
  for (const secret of secrets) {
    if (secret && secret.length > 0) {
      out = out.replaceAll(secret, '[REDACTED]');
    }
  }
  return redactSecretTokens(out).slice(0, 200);
}

function formatMaskedSecretSummary(secret: string): string {
  return `fp:${fingerprintSecret(secret)} · ${maskSecret(secret)}`;
}

function makeButton(
  content: string,
  value: string,
  theme: CardButton['theme'] = 'primary',
): CardButton {
  return {
    type: 'button',
    theme,
    value,
    click: 'return-val',
    text: { type: 'plain-text', content },
  };
}

function buildActionGroups(buttons: CardButton[]): CardModule[] {
  const groups: CardModule[] = [];
  for (let i = 0; i < buttons.length; i += BUTTONS_PER_ACTION_GROUP) {
    groups.push({
      type: 'action-group',
      elements: buttons.slice(i, i + BUTTONS_PER_ACTION_GROUP),
    });
  }
  return groups;
}

function buildCardMessageJson(
  title: string,
  body: string,
  buttons: CardButton[],
  footer?: string,
  theme: 'primary' | 'secondary' | 'warning' | 'danger' | 'success' = 'secondary',
): string {
  const modules: CardModule[] = [
    { type: 'header', text: { type: 'plain-text', content: title } },
    { type: 'section', text: { type: 'kmarkdown', content: body } },
    ...buildActionGroups(buttons),
  ];
  if (footer) {
    modules.push({
      type: 'context',
      elements: [{ type: 'kmarkdown', content: footer }],
    });
  }
  return JSON.stringify([
    {
      type: 'card',
      theme,
      size: 'lg',
      modules,
    },
  ]);
}

function buttonValue(sid8: string, step: WizardStep, action: string): string {
  return `w:${sid8}:${step}:${action}`;
}

function parsePlayerNamesList(raw: string): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const token of raw.split(/[\s,，;；]+/)) {
    const trimmed = token.trim();
    if (!trimmed) {
      continue;
    }
    const lower = trimmed.toLowerCase();
    if (seen.has(lower)) {
      continue;
    }
    seen.add(lower);
    names.push(trimmed);
  }
  return names;
}

function formatPollPolicyLabel(intervalSec: number, schedule: readonly PollScheduleEntry[]): string {
  if (schedule.length > 0) {
    return `智能分时段计划表（${schedule.length} 段，活跃基础 ${formatIntervalChinese(intervalSec)}）`;
  }
  return `固定间隔 ${formatIntervalChinese(intervalSec)}`;
}

function formatInviteReason(reason: string | undefined): string {
  switch (reason) {
    case 'revoked':
      return '该邀请码已被吊销';
    case 'expired':
      return '该邀请码已过期';
    case 'exhausted':
      return '该邀请码使用次数已耗尽';
    case 'guild_mismatch':
      return '该邀请码已绑定其他服务器，仅限指定服务器核销';
    default:
      return '未找到该邀请码';
  }
}

function formatSizeTierLabel(sizeTier: ChannelSizeTier): string {
  return sizeTier === 'large' ? '中大型社区频道 (> 10人)' : '小型熟人频道 (<= 10人)';
}

function formatLlmStyleLabel(style: LlmStyle): string {
  switch (style) {
    case 'tactical':
      return '专业战术';
    case 'roast':
      return '开黑互损';
    default:
      return '平衡风格';
  }
}

function formatAdviceModeSummary(record: {
  adviceMode: AdviceMode;
  useDefaultLlm: boolean;
  llmModel?: string | null;
  llmStyle?: LlmStyle;
}): string {
  if (record.adviceMode === 'off') {
    return '已关闭复盘';
  }
  if (record.adviceMode === 'rules') {
    return '内置免费规则引擎';
  }
  if (record.useDefaultLlm) {
    return `复用宿主机默认 AI（${formatLlmStyleLabel(record.llmStyle ?? 'balanced')}）`;
  }
  const modelText = record.llmModel ? `\`${escapeKMarkdown(record.llmModel)}\`` : '未配置模型';
  return `自定义 LLM（${modelText} · ${formatLlmStyleLabel(record.llmStyle ?? 'balanced')}）`;
}

function parseDmPubgCommand(content: string): { subcommand: string; argsRaw: string } | null {
  const trimmed = content.trim();
  const match = /^!pubg(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (!match) {
    return null;
  }
  const rest = (match[1] ?? '').trim();
  if (!rest) {
    return { subcommand: 'help', argsRaw: '' };
  }
  const subMatch = /^(\S+)(?:\s+([\s\S]*))?$/.exec(rest);
  if (!subMatch) {
    return { subcommand: 'help', argsRaw: '' };
  }
  return {
    subcommand: subMatch[1]!.toLowerCase(),
    argsRaw: (subMatch[2] ?? '').trim(),
  };
}

function wipeSessionSecrets(session: WizardSession): void {
  session.pubgApiKey = undefined;
  session.llmApiKey = undefined;
}

export class OnboardingWizard {
  private readonly db: DatabaseSync;
  private readonly restClient: OnboardingWizardOptions['restClient'];
  private readonly channelStore: OnboardingWizardOptions['channelStore'];
  private readonly inviteCodeStore: OnboardingWizardOptions['inviteCodeStore'];
  private readonly channelManager: ChannelManagerLike;
  private readonly config: OnboardingWizardConfig;
  private readonly createPubgClient: NonNullable<OnboardingWizardOptions['createPubgClient']>;
  private readonly sharedPubgPoolClient?: OnboardingWizardPubgClientLike;
  private readonly createLlmClient: NonNullable<OnboardingWizardOptions['createLlmClient']>;
  private readonly assertPublicLlmUrl: NonNullable<OnboardingWizardOptions['assertPublicLlmUrl']>;
  private readonly onReloadFileChannels?: OnboardingWizardOptions['onReloadFileChannels'];
  private readonly handleClaimDm?: OnboardingWizardOptions['handleClaimDm'];
  private readonly guildLifecycleService?: OnboardingWizardOptions['guildLifecycleService'];
  private readonly isInviteCodeRequired?: OnboardingWizardOptions['isInviteCodeRequired'];
  private readonly sessionTtlMs: number;
  private readonly nowMs: () => number;
  private readonly logger: LoggerLike;

  private readonly sessions = new Map<string, WizardSession>();
  private readonly activeChannelLocks = new Map<string, ChannelLockEntry>();

  constructor(options: OnboardingWizardOptions) {
    this.db = options.db;
    this.restClient = options.restClient;
    this.channelStore = options.channelStore;
    this.inviteCodeStore = options.inviteCodeStore;
    this.channelManager = options.channelManager;
    this.config = options.config;
    this.createPubgClient =
      options.createPubgClient ??
      (({ apiKey, proxyUrl }) =>
        new PubgClient({
          apiKey,
          ...(proxyUrl ? { proxyUrl } : {}),
        }));
    this.sharedPubgPoolClient = options.sharedPubgPoolClient;
    this.createLlmClient =
      options.createLlmClient ??
      (({ baseUrl, apiKey, model, timeoutMs, maxRetries }) =>
        new OpenAiCompatLlmClient({
          baseUrl,
          apiKey,
          model,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(maxRetries !== undefined ? { maxRetries } : {}),
          allowPrivateUrl: false,
        }));
    this.assertPublicLlmUrl =
      options.assertPublicLlmUrl ??
      ((rawUrl: string) => assertSafePublicLlmUrl(rawUrl, { allowPrivateUrl: false }));
    this.onReloadFileChannels = options.onReloadFileChannels;
    this.handleClaimDm = options.handleClaimDm;
    this.guildLifecycleService = options.guildLifecycleService;
    this.isInviteCodeRequired = options.isInviteCodeRequired;
    this.sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.logger = options.logger ?? NOOP_LOGGER;
  }

  isUserAwaitingKey(userId: string): boolean {
    this.cleanupExpiredSessions();
    const session = this.sessions.get(userId.trim());
    return session !== undefined && (session.step === 's1' || session.step === 's4k');
  }

  cleanupExpiredSessions(): number {
    const now = this.nowMs();
    let removed = 0;

    for (const [userId, session] of this.sessions.entries()) {
      if (session.expiresAtMs <= now) {
        wipeSessionSecrets(session);
        this.sessions.delete(userId);
        const lock = this.activeChannelLocks.get(session.channelId);
        if (lock && lock.sessionId === session.sessionId) {
          this.activeChannelLocks.delete(session.channelId);
        }
        removed += 1;
      }
    }

    for (const [channelId, lock] of this.activeChannelLocks.entries()) {
      if (lock.expiresAtMs <= now) {
        this.activeChannelLocks.delete(channelId);
        removed += 1;
      }
    }

    return removed;
  }

  async handleGuildJoined(event: KookEventPayload): Promise<void> {
    if (this.guildLifecycleService) {
      const lifecycle = extractGuildLifecycleEvent(event);
      const guildId =
        lifecycle?.type === 'self_joined_guild'
          ? lifecycle.guildId
          : (typeof event.extra?.body?.guild_id === 'string' ? event.extra.body.guild_id.trim() : '') ||
            (typeof event.extra?.guild_id === 'string' ? event.extra.guild_id.trim() : '');
      const state =
        lifecycle?.type === 'self_joined_guild'
          ? lifecycle.state
          : typeof event.extra?.body?.state === 'string' && event.extra.body.state.trim().length > 0
            ? event.extra.body.state.trim()
            : undefined;
      if (!guildId) {
        this.logger.warn({ msgId: event.msg_id }, 'self_joined_guild missing guild_id');
        return;
      }
      await this.guildLifecycleService.handleSelfJoinedGuild({
        guildId,
        ...(state !== undefined ? { state } : {}),
      });
      return;
    }

    if (!this.config.selfServeOnboardingEnabled) {
      this.logger.info('Self-serve onboarding disabled; ignoring self_joined_guild');
      return;
    }

    const bodyGuildId =
      typeof event.extra?.body?.guild_id === 'string' ? event.extra.body.guild_id.trim() : '';
    const extraGuildId =
      typeof event.extra?.guild_id === 'string' ? event.extra.guild_id.trim() : '';
    const guildId = bodyGuildId || extraGuildId;
    if (!guildId) {
      this.logger.warn({ msgId: event.msg_id }, 'self_joined_guild missing guild_id');
      return;
    }

    try {
      const guild = await this.restClient.getGuildView(guildId);
      const textChannels = guild.channels.filter((ch) => ch.type === 1 && !ch.isCategory);
      const buttons = textChannels
        .slice(0, MAX_WELCOME_CHANNELS)
        .map((ch) =>
          makeButton(
            (ch.name || ch.id).slice(0, 20),
            `w:pick:${guild.id}:${ch.id}`,
            'primary',
          ),
        );

      const chat = await this.restClient.createUserChat(guild.userId);
      if (chat.isTargetBlocked) {
        this.logger.info(
          { guildId: guild.id, ownerId: guild.userId },
          'Guild owner blocks direct messages; skipping welcome card',
        );
        return;
      }

      const bodyLines = [
        `感谢将 Bot 加入服务器「**${escapeKMarkdown(guild.name || guild.id)}**」！`,
        buttons.length > 0
          ? '请点击下方需要开启战绩播报的文字频道，开始私信配置向导：'
          : '暂未检测到可用的文字频道，请前往目标文字频道发送 `!pubg setup` 开始配置。',
      ];
      if (textChannels.length > MAX_WELCOME_CHANNELS) {
        bodyLines.push(`（当前仅展示前 ${MAX_WELCOME_CHANNELS} 个文字频道）`);
      }

      const cardJson = buildCardMessageJson(
        '🎮 欢迎使用 KookPUBGBot',
        bodyLines.join('\n'),
        buttons,
        '也可直接前往任意目标文字频道发送 `!pubg setup` 立即启动配置并成为该频道管理员。',
        'primary',
      );
      await this.restClient.sendDirectMessage(chat.chatCode, cardJson, { type: 10 });
    } catch (err) {
      // Never fall back to posting onboarding cards in the guild's default channel.
      this.logger.warn(
        { guildId, err: sanitizeErrorText(err instanceof Error ? err.message : String(err), []) },
        'Failed to deliver self_joined_guild welcome DM',
      );
    }
  }

  async handleSetupCommand(event: KookEventPayload): Promise<void> {
    this.cleanupExpiredSessions();

    const channelId = typeof event.target_id === 'string' ? event.target_id.trim() : '';
    const authorId = typeof event.author_id === 'string' ? event.author_id.trim() : '';
    if (!channelId || !authorId) {
      return;
    }

    if (!this.config.selfServeOnboardingEnabled) {
      await this.sendChannelTempSafely(
        channelId,
        authorId,
        '当前未开启 KOOK 私信自助开通，请联系宿主机运维配置频道。',
      );
      return;
    }

    if (this.channelManager.isFileManagedChannel(channelId)) {
      await this.sendChannelTempSafely(channelId, authorId, FILE_MANAGED_MESSAGE);
      return;
    }

    const existingLock = this.activeChannelLocks.get(channelId);
    if (existingLock && existingLock.userId !== authorId) {
      await this.sendChannelTempSafely(
        channelId,
        authorId,
        '另一位管理员正在配置该频道，请稍后再试。',
      );
      return;
    }

    const existingRecord = this.channelStore.findByChannelId(channelId);
    let mode: 'create' | 'update';
    let existingRole: ChannelGovernanceRole = 'none';
    let guildId = typeof event.extra?.guild_id === 'string' ? event.extra.guild_id.trim() : '';
    let channelName =
      typeof event.extra?.channel_name === 'string' && event.extra.channel_name.trim().length > 0
        ? event.extra.channel_name.trim()
        : undefined;

    if (existingRecord) {
      existingRole = await this.resolveChannelGovernanceRole(existingRecord, authorId);
      if (existingRole === 'none') {
        await this.sendChannelTempSafely(
          channelId,
          authorId,
          '权限不足：仅该频道已登记管理员、服务器主或超级管理员可修改配置。',
        );
        return;
      }
      mode = 'update';
      guildId = existingRecord.guildId;
      channelName = existingRecord.channelName ?? channelName;
    } else {
      if (this.channelManager.getActiveChannelCount() >= this.channelManager.getMaxActiveChannels()) {
        await this.sendChannelTempSafely(
          channelId,
          authorId,
          `当前活跃频道数量已达上限（${this.channelManager.getActiveChannelCount()}/${this.channelManager.getMaxActiveChannels()}），暂无法开通新频道，请联系宿主机运维扩容。`,
        );
        return;
      }

      if (!guildId) {
        try {
          const channelView = await this.restClient.getChannelView(channelId);
          guildId = channelView.guildId;
          channelName = channelName ?? (channelView.name || undefined);
        } catch (err) {
          this.logger.warn(
            {
              channelId,
              err: sanitizeErrorText(err instanceof Error ? err.message : String(err), []),
            },
            'Failed to resolve guildId for !pubg setup',
          );
          await this.sendChannelTempSafely(
            channelId,
            authorId,
            '获取频道信息失败，请稍后重试。',
          );
          return;
        }
      }

      let permAllowed = false;
      try {
        const perm = await verifyChannelSetupPermission(this.restClient, {
          guildId,
          channelId,
          userId: authorId,
          eventRoles: event.extra?.author?.roles,
          superAdminKookIds: this.config.superAdminKookIds,
        });
        permAllowed = perm.allowed;
        channelName = channelName ?? perm.channelName;
      } catch (err) {
        this.logger.warn(
          {
            channelId,
            guildId,
            authorId,
            err: sanitizeErrorText(err instanceof Error ? err.message : String(err), []),
          },
          'Failed to verify channel setup permission',
        );
        await this.sendChannelTempSafely(
          channelId,
          authorId,
          '校验频道管理权限失败，请稍后重试。',
        );
        return;
      }

      if (!permAllowed) {
        await this.sendChannelTempSafely(
          channelId,
          authorId,
          '仅服务器主、服务器管理员或本频道管理员可初始化 Bot 配置。',
        );
        return;
      }
      mode = 'create';
    }

    // Reserve lock synchronously before awaiting DM creation to close concurrent setup race.
    const lockCheckAfterAwait = this.activeChannelLocks.get(channelId);
    if (lockCheckAfterAwait && lockCheckAfterAwait.userId !== authorId) {
      await this.sendChannelTempSafely(
        channelId,
        authorId,
        '另一位管理员正在配置该频道，请稍后再试。',
      );
      return;
    }

    this.releaseUserPreviousSession(authorId);

    const sessionId = generateSessionId8();
    const expiresAtMs = this.nowMs() + this.sessionTtlMs;
    this.activeChannelLocks.set(channelId, { userId: authorId, sessionId, expiresAtMs });

    let chatCode: string;
    try {
      const chat = await this.restClient.createUserChat(authorId);
      if (chat.isTargetBlocked) {
        this.releaseLockIfOwned(channelId, sessionId);
        await this.sendChannelTempSafely(channelId, authorId, DM_BLOCKED_GUIDE);
        return;
      }
      chatCode = chat.chatCode;
    } catch (err) {
      this.releaseLockIfOwned(channelId, sessionId);
      this.logger.warn(
        {
          channelId,
          authorId,
          err: sanitizeErrorText(err instanceof Error ? err.message : String(err), []),
        },
        'Failed to create DM chat for !pubg setup',
      );
      await this.sendChannelTempSafely(channelId, authorId, DM_BLOCKED_GUIDE);
      return;
    }

    const session = this.createBaseSession({
      sessionId,
      userId: authorId,
      chatCode,
      mode,
      channelId,
      guildId,
      channelName,
      step:
        mode === 'update'
          ? 'cm'
          : this.needsInviteCode(authorId, 'create')
            ? 's0'
            : 's1',
      expiresAtMs,
    });
    if (mode === 'update' && existingRecord) {
      this.hydrateSessionFromRecord(session, existingRecord);
    }
    this.sessions.set(authorId, session);

    try {
      if (mode === 'update' && existingRecord) {
        await this.sendConfigMenuCard(session, existingRecord, existingRole);
      } else if (session.step === 's0') {
        await this.sendInviteCodeStepCard(session);
      } else {
        await this.sendPubgKeyStepCard(session);
      }
    } catch (err) {
      this.clearSessionAndLock(authorId, session);
      this.logger.warn(
        {
          channelId,
          authorId,
          err: sanitizeErrorText(err instanceof Error ? err.message : String(err), []),
        },
        'Failed to send onboarding DM card',
      );
      await this.sendChannelTempSafely(channelId, authorId, DM_BLOCKED_GUIDE);
      return;
    }

    const ackText =
      mode === 'update'
        ? '已向你发送频道管理菜单私信，请前往私聊窗口操作。'
        : '已向你发送私信配置向导，请前往私聊窗口完成频道初始化。';
    await this.sendChannelTempSafely(channelId, authorId, ackText);
  }

  async handleButtonClick(event: KookEventPayload): Promise<void> {
    this.cleanupExpiredSessions();

    const click = extractButtonClickEvent(event);
    if (!click) {
      return;
    }

    const parts = click.value.split(':');
    if (parts[0] !== 'w' || parts.length < 4) {
      return;
    }

    if (parts[1] === 'pick' && parts.length === 4) {
      const guildId = parts[2]!.trim();
      const channelId = parts[3]!.trim();
      await this.handleWelcomeChannelPick(click.userId, guildId, channelId);
      return;
    }

    const sid8 = parts[1]!;
    const step = parts[2]! as WizardStep;
    const action = parts.slice(3).join(':');

    const session = this.sessions.get(click.userId);
    if (!session || session.sessionId !== sid8 || session.step !== step || session.userId !== click.userId) {
      this.logger.debug(
        { userId: click.userId, sid8, step },
        'Ignoring stale or mismatched wizard button click',
      );
      return;
    }

    this.touchSession(session);

    if (action === 'cancel') {
      this.clearSessionAndLock(click.userId, session);
      await this.sendDmTextSafely(session.chatCode, '已取消当前配置向导并释放频道锁。');
      return;
    }

    try {
      await this.dispatchSessionButton(session, action);
    } catch (err) {
      this.logger.error(
        {
          userId: click.userId,
          channelId: session.channelId,
          step: session.step,
          err: sanitizeErrorText(err instanceof Error ? err.message : String(err), [
            session.pubgApiKey,
            session.llmApiKey,
          ]),
        },
        'Failed to handle wizard button click',
      );
      await this.sendDmTextSafely(session.chatCode, '处理按钮操作时发生异常，请稍后重试或发送 `!pubg cancel` 退出。');
    }
  }

  async handleDirectMessage(event: KookEventPayload): Promise<void> {
    this.cleanupExpiredSessions();

    if (event.channel_type !== 'PERSON') {
      return;
    }
    if (event.extra?.author?.bot === true) {
      return;
    }
    if (event.type !== 1 && event.type !== 9) {
      return;
    }
    const userId = typeof event.author_id === 'string' ? event.author_id.trim() : '';
    if (!userId || typeof event.content !== 'string') {
      return;
    }

    const extraChatCode =
      typeof event.extra?.code === 'string' && event.extra.code.trim().length > 0
        ? event.extra.code.trim()
        : undefined;

    const parsed = parseDmPubgCommand(event.content);
    if (parsed) {
      if (parsed.subcommand === 'admin') {
        await this.handleAdminCommand(event);
        return;
      }
      if (parsed.subcommand === 'cancel') {
        const session = this.sessions.get(userId);
        if (session) {
          const chatCode = extraChatCode ?? session.chatCode;
          this.clearSessionAndLock(userId, session);
          await this.sendDmTextSafely(chatCode, '已取消当前配置向导并释放频道锁。');
        } else {
          const chatCode = await this.resolveChatCodeForUser(userId, extraChatCode);
          if (chatCode) {
            await this.sendDmTextSafely(chatCode, '当前没有进行中的配置向导。');
          }
        }
        return;
      }
      if (parsed.subcommand === 'config') {
        await this.handleConfigCommand(userId, parsed.argsRaw, extraChatCode);
        return;
      }
      if (parsed.subcommand === 'setup') {
        const chatCode = await this.resolveChatCodeForUser(userId, extraChatCode);
        if (chatCode) {
          await this.sendDmTextSafely(
            chatCode,
            '请前往目标服务器文字频道内发送 `!pubg setup` 启动频道配置向导。',
          );
        }
        return;
      }
      if (parsed.subcommand === 'claim') {
        const chatCode = await this.resolveChatCodeForUser(userId, extraChatCode);
        if (!chatCode) {
          return;
        }
        const guildId = parsed.argsRaw.trim().split(/\s+/)[0] ?? '';
        if (!guildId) {
          await this.sendDmTextSafely(chatCode, '用法：`!pubg claim <guild_id>`（请填写服务器 ID）。');
          return;
        }
        const claimFn =
          this.handleClaimDm ??
          (this.guildLifecycleService
            ? (uid: string, gid: string) => this.guildLifecycleService!.handleClaimCommand(uid, gid)
            : null);
        if (!claimFn) {
          await this.sendDmTextSafely(chatCode, '当前未启用自助领取邀请码功能，请联系管理员获取。');
          return;
        }
        const result = await claimFn(userId, guildId);
        await this.sendDmTextSafely(chatCode, result.message);
        return;
      }
    }

    const session = this.sessions.get(userId);
    if (!session) {
      return;
    }

    if (extraChatCode) {
      session.chatCode = extraChatCode;
    }
    this.touchSession(session);

    try {
      await this.dispatchSessionText(session, event.content.trim());
    } catch (err) {
      this.logger.error(
        {
          userId,
          channelId: session.channelId,
          step: session.step,
          err: sanitizeErrorText(err instanceof Error ? err.message : String(err), [
            session.pubgApiKey,
            session.llmApiKey,
          ]),
        },
        'Failed to handle wizard DM input',
      );
      await this.sendDmTextSafely(session.chatCode, '处理输入时发生异常，请稍后重试或发送 `!pubg cancel` 取消。');
    }
  }

  async handleAdminCommand(event: KookEventPayload): Promise<void> {
    if (event.channel_type !== 'PERSON') {
      return;
    }
    if (event.extra?.author?.bot === true) {
      return;
    }
    const userId = typeof event.author_id === 'string' ? event.author_id.trim() : '';
    if (!userId || typeof event.content !== 'string') {
      return;
    }

    const extraChatCode =
      typeof event.extra?.code === 'string' && event.extra.code.trim().length > 0
        ? event.extra.code.trim()
        : undefined;
    const chatCode = await this.resolveChatCodeForUser(userId, extraChatCode);
    if (!chatCode) {
      return;
    }

    if (!this.isSuperAdmin(userId)) {
      await this.sendDmTextSafely(chatCode, '权限不足：`!pubg admin` 仅限全局超级管理员使用。');
      return;
    }

    const parsed = parseDmPubgCommand(event.content);
    if (!parsed || parsed.subcommand !== 'admin') {
      return;
    }

    const tokens = parsed.argsRaw.length > 0 ? parsed.argsRaw.split(/\s+/) : [];
    const group = tokens[0]?.toLowerCase();

    if (group === 'invite') {
      const sub = tokens[1]?.toLowerCase();
      if (sub === 'create') {
        const usesRaw = tokens[2];
        const hoursRaw = tokens[3];
        const maxUses = usesRaw !== undefined ? Number(usesRaw) : 1;
        const expiresInHours = hoursRaw !== undefined ? Number(hoursRaw) : 72;
        if (!Number.isInteger(maxUses) || maxUses < 1) {
          await this.sendDmTextSafely(
            chatCode,
            '用法：`!pubg admin invite create [uses=1] [hours=72] [note...]`（uses 须为正整数）。',
          );
          return;
        }
        if (!Number.isFinite(expiresInHours) || expiresInHours <= 0) {
          await this.sendDmTextSafely(
            chatCode,
            '用法：`!pubg admin invite create [uses=1] [hours=72] [note...]`（hours 须为正数）。',
          );
          return;
        }
        const note = tokens.slice(4).join(' ').trim() || null;
        const record = this.inviteCodeStore.createCode({
          maxUses,
          expiresInHours,
          createdBy: userId,
          note,
        });
        await this.sendDmTextSafely(
          chatCode,
          [
            '**✅ 已创建邀请码**',
            `- 邀请码：\`${record.code}\``,
            `- 可用次数：\`${record.usedCount}/${record.maxUses}\``,
            `- 过期时间：\`${record.expiresAt ?? '永不过期'}\``,
            ...(record.note ? [`- 备注：${escapeKMarkdown(record.note)}`] : []),
          ].join('\n'),
        );
        return;
      }

      if (sub === 'list') {
        const codes = this.inviteCodeStore.listCodes();
        if (codes.length === 0) {
          await this.sendDmTextSafely(chatCode, '当前暂无邀请码记录。');
          return;
        }
        const nowIso = new Date(this.nowMs()).toISOString();
        const lines = [
          `**🎟️ 邀请码列表（共 ${codes.length} 条）**`,
          ...codes.map((c) => {
            let status = '有效';
            if (c.revoked) {
              status = '已吊销';
            } else if (c.expiresAt !== null && c.expiresAt <= nowIso) {
              status = '已过期';
            } else if (c.usedCount >= c.maxUses) {
              status = '已用完';
            }
            const notePart = c.note ? ` · ${escapeKMarkdown(c.note)}` : '';
            return `- \`${c.code}\` [${status}] ${c.usedCount}/${c.maxUses} · 过期: \`${c.expiresAt ?? '永久'}\`${notePart}`;
          }),
        ];
        await this.sendDmTextSafely(chatCode, lines.join('\n'));
        return;
      }

      if (sub === 'revoke') {
        const code = tokens[2]?.trim();
        if (!code) {
          await this.sendDmTextSafely(chatCode, '用法：`!pubg admin invite revoke <code>`');
          return;
        }
        const revoked = this.inviteCodeStore.revokeCode(code);
        await this.sendDmTextSafely(
          chatCode,
          revoked
            ? `已吊销邀请码：\`${escapeKMarkdown(code.toUpperCase())}\``
            : `未找到有效邀请码或已吊销：\`${escapeKMarkdown(code.toUpperCase())}\``,
        );
        return;
      }

      await this.sendDmTextSafely(
        chatCode,
        [
          '邀请码管理用法：',
          '- `!pubg admin invite create [uses=1] [hours=72] [note...]`',
          '- `!pubg admin invite list`',
          '- `!pubg admin invite revoke <code>`',
        ].join('\n'),
      );
      return;
    }

    if (group === 'channels') {
      const summary = this.channelManager.getGlobalHealthSummary();
      const lines = [
        `**📡 全局频道概览（活跃 ${summary.activeChannels} / ${summary.maxActiveChannels} · 总监控玩家 ${summary.totalTrackedPlayers} 人）**`,
      ];
      if (summary.channels.length === 0) {
        lines.push('当前暂无活跃频道。');
      } else {
        for (const ch of summary.channels) {
          const namePart = ch.name ? `「${escapeKMarkdown(ch.name)}」` : '';
          const modelPart = ch.llmModel ? `(${escapeKMarkdown(ch.llmModel)})` : '';
          lines.push(
            `- \`${ch.channelId}\`${namePart} [${ch.source}] · 状态: \`${ch.status}\` · 玩家: ${ch.activePlayers} · Key: \`fp:${ch.pubgKeyFingerprint}\` · AI: \`${ch.adviceMode}\`${modelPart}`,
          );
        }
      }
      await this.sendDmTextSafely(chatCode, lines.join('\n'));
      return;
    }

    if (group === 'reload') {
      if (!this.onReloadFileChannels) {
        await this.sendDmTextSafely(chatCode, '当前实例未挂载配置文件热重载回调。');
        return;
      }
      try {
        const result = await this.onReloadFileChannels();
        await this.sendDmTextSafely(
          chatCode,
          [
            '**🔄 配置文件热重载完成**',
            `- 新增：${result.added.length}（${result.added.join(', ') || '无'}）`,
            `- 更新：${result.updated.length}（${result.updated.join(', ') || '无'}）`,
            `- 移除：${result.removed.length}（${result.removed.join(', ') || '无'}）`,
            ...(result.totalFileChannels !== undefined
              ? [`- 当前文件托管总数：${result.totalFileChannels}`]
              : []),
          ].join('\n'),
        );
      } catch (err) {
        const detail = sanitizeErrorText(err instanceof Error ? err.message : String(err), []);
        await this.sendDmTextSafely(
          chatCode,
          `❌ 配置文件热重载失败（已保留旧配置继续运行）：${escapeKMarkdown(detail)}`,
        );
      }
      return;
    }

    await this.sendDmTextSafely(
      chatCode,
      [
        '超级管理员运维指令：',
        '- `!pubg admin invite create [uses=1] [hours=72] [note...]`',
        '- `!pubg admin invite list`',
        '- `!pubg admin invite revoke <code>`',
        '- `!pubg admin channels`',
        '- `!pubg admin reload`',
      ].join('\n'),
    );
  }

  private async handleWelcomeChannelPick(
    userId: string,
    guildId: string,
    channelId: string,
  ): Promise<void> {
    if (!guildId || !channelId) {
      return;
    }

    if (!this.config.selfServeOnboardingEnabled) {
      await this.notifyUserByDmSafely(userId, '当前未开启私信自助开通，请联系宿主机运维。');
      return;
    }

    // 1. Verify channel belongs to guild and is a text channel (type === 1).
    let channelName: string | undefined;
    try {
      const channelView = await this.restClient.getChannelView(channelId);
      if (channelView.guildId !== guildId || channelView.type !== 1) {
        await this.notifyUserByDmSafely(userId, '所选频道校验失败（非当前服务器文字频道），请重新选择。');
        return;
      }
      channelName = channelView.name || undefined;
    } catch (err) {
      this.logger.warn(
        {
          guildId,
          channelId,
          userId,
          err: sanitizeErrorText(err instanceof Error ? err.message : String(err), []),
        },
        'Failed to verify picked channel in welcome card',
      );
      await this.notifyUserByDmSafely(userId, '读取频道信息失败，请稍后重试或直接在频道发 `!pubg setup`。');
      return;
    }

    // 2. Re-verify setup permission.
    let permAllowed = false;
    try {
      const perm = await verifyChannelSetupPermission(this.restClient, {
        guildId,
        channelId,
        userId,
        superAdminKookIds: this.config.superAdminKookIds,
      });
      permAllowed = perm.allowed;
      channelName = channelName ?? perm.channelName;
    } catch {
      await this.notifyUserByDmSafely(userId, '校验频道管理权限失败，请稍后重试。');
      return;
    }
    if (!permAllowed) {
      await this.notifyUserByDmSafely(userId, '仅服务器主、服务器管理员或本频道管理员可初始化 Bot 配置。');
      return;
    }

    // 3. Reject file / legacy_env managed channels.
    if (this.channelManager.isFileManagedChannel(channelId)) {
      await this.notifyUserByDmSafely(userId, FILE_MANAGED_MESSAGE);
      return;
    }

    // 4. Reject already registered channel or concurrent lock.
    if (this.channelStore.findByChannelId(channelId)) {
      await this.notifyUserByDmSafely(
        userId,
        `该频道（\`${channelId}\`）已完成注册，如需修改请发送 \`!pubg config ${channelId}\`。`,
      );
      return;
    }
    const existingLock = this.activeChannelLocks.get(channelId);
    if (existingLock && existingLock.userId !== userId) {
      await this.notifyUserByDmSafely(userId, '另一位管理员正在配置该频道，请稍后再试。');
      return;
    }

    // 5. Enforce global active channel cap (uniformly for super admins too).
    if (this.channelManager.getActiveChannelCount() >= this.channelManager.getMaxActiveChannels()) {
      await this.notifyUserByDmSafely(
        userId,
        `当前活跃频道数量已达上限（${this.channelManager.getActiveChannelCount()}/${this.channelManager.getMaxActiveChannels()}），暂无法开通新频道。`,
      );
      return;
    }

    this.releaseUserPreviousSession(userId);
    const sessionId = generateSessionId8();
    const expiresAtMs = this.nowMs() + this.sessionTtlMs;
    this.activeChannelLocks.set(channelId, { userId, sessionId, expiresAtMs });

    let chatCode: string;
    try {
      const chat = await this.restClient.createUserChat(userId);
      if (chat.isTargetBlocked) {
        this.releaseLockIfOwned(channelId, sessionId);
        return;
      }
      chatCode = chat.chatCode;
    } catch {
      this.releaseLockIfOwned(channelId, sessionId);
      return;
    }

    const session = this.createBaseSession({
      sessionId,
      userId,
      chatCode,
      mode: 'create',
      channelId,
      guildId,
      channelName,
      step: this.needsInviteCode(userId, 'create') ? 's0' : 's1',
      expiresAtMs,
    });
    this.sessions.set(userId, session);

    try {
      if (session.step === 's0') {
        await this.sendInviteCodeStepCard(session);
      } else {
        await this.sendPubgKeyStepCard(session);
      }
    } catch {
      this.clearSessionAndLock(userId, session);
    }
  }

  private async handleConfigCommand(
    userId: string,
    argsRaw: string,
    extraChatCode?: string,
  ): Promise<void> {
    const chatCode = await this.resolveChatCodeForUser(userId, extraChatCode);
    if (!chatCode) {
      return;
    }

    const targetChannelId = argsRaw.trim().split(/\s+/)[0] || '';
    if (targetChannelId) {
      await this.openConfigForChannel(userId, targetChannelId, chatCode);
      return;
    }

    const allDynamic = this.channelStore.listAll();
    const manageable: DynamicChannelRecord[] = [];
    for (const record of allDynamic) {
      if (this.channelManager.isFileManagedChannel(record.channelId)) {
        continue;
      }
      const role = await this.resolveChannelGovernanceRole(record, userId);
      if (role !== 'none') {
        manageable.push(record);
      }
    }

    if (manageable.length === 0) {
      await this.sendDmTextSafely(
        chatCode,
        '当前没有可通过私信管理的动态频道。（注：由宿主机 `channels.json` / `.env` 托管的频道不支持私信修改）',
      );
      return;
    }

    this.releaseUserPreviousSession(userId);
    const session = this.createBaseSession({
      sessionId: generateSessionId8(),
      userId,
      chatCode,
      mode: 'pick_config',
      channelId: '',
      guildId: '',
      step: 'cp',
      expiresAtMs: this.nowMs() + this.sessionTtlMs,
    });
    this.sessions.set(userId, session);

    const buttons = manageable.slice(0, 8).map((ch) =>
      makeButton(
        (ch.channelName || ch.channelId).slice(0, 20),
        buttonValue(session.sessionId, 'cp', ch.channelId),
        ch.enabled ? 'primary' : 'secondary',
      ),
    );
    buttons.push(makeButton('取消', buttonValue(session.sessionId, 'cp', 'cancel'), 'danger'));

    const card = buildCardMessageJson(
      '⚙️ 选择要管理的动态频道',
      manageable
        .slice(0, 8)
        .map(
          (ch) =>
            `- \`${ch.channelId}\` ${escapeKMarkdown(ch.channelName ?? '')}（${ch.enabled ? '已启用' : '已停用'}）`,
        )
        .join('\n'),
      buttons,
      '也可直接发送 `!pubg config <channelId>` 打开指定频道。',
    );
    await this.restClient.sendDirectMessage(chatCode, card, { type: 10 });
  }

  private async openConfigForChannel(
    userId: string,
    channelId: string,
    chatCode: string,
  ): Promise<void> {
    if (this.channelManager.isFileManagedChannel(channelId)) {
      await this.sendDmTextSafely(chatCode, FILE_MANAGED_MESSAGE);
      return;
    }
    const source = this.channelManager.getChannelSource(channelId);
    if (source === 'file' || source === 'legacy_env') {
      await this.sendDmTextSafely(chatCode, FILE_MANAGED_MESSAGE);
      return;
    }

    const record = this.channelStore.findByChannelId(channelId);
    if (!record) {
      await this.sendDmTextSafely(chatCode, `未找到动态频道 \`${escapeKMarkdown(channelId)}\`。`);
      return;
    }

    const role = await this.resolveChannelGovernanceRole(record, userId);
    if (role === 'none') {
      await this.sendDmTextSafely(chatCode, '权限不足：你无权管理该频道配置。');
      return;
    }

    const existingLock = this.activeChannelLocks.get(channelId);
    if (existingLock && existingLock.userId !== userId) {
      await this.sendDmTextSafely(chatCode, '另一位管理员正在配置该频道，请稍后再试。');
      return;
    }

    this.releaseUserPreviousSession(userId);
    const sessionId = generateSessionId8();
    const expiresAtMs = this.nowMs() + this.sessionTtlMs;
    this.activeChannelLocks.set(channelId, { userId, sessionId, expiresAtMs });

    const session = this.createBaseSession({
      sessionId,
      userId,
      chatCode,
      mode: 'update',
      channelId: record.channelId,
      guildId: record.guildId,
      channelName: record.channelName ?? undefined,
      step: 'cm',
      expiresAtMs,
    });
    this.hydrateSessionFromRecord(session, record);
    this.sessions.set(userId, session);

    await this.sendConfigMenuCard(session, record, role);
  }

  private async dispatchSessionButton(session: WizardSession, action: string): Promise<void> {
    switch (session.step) {
      case 'cp': {
        await this.openConfigForChannel(session.userId, action, session.chatCode);
        return;
      }
      case 'cm': {
        await this.handleConfigMenuButton(session, action);
        return;
      }
      case 'ca': {
        await this.handleConfigAdminsButton(session, action);
        return;
      }
      case 'cd': {
        await this.handleDeleteConfirmButton(session, action);
        return;
      }
      case 's1': {
        if (action === 'shared_pool' && session.tier === 'shared_trial' && this.hasSharedPubgPool()) {
          session.useSharedPubgPool = true;
          session.useDefaultPubgKey = false;
          session.pubgApiKey = undefined;
          session.pubgRateLimitRpm = this.config.defaults.pubgRateLimitRpm;
          if (session.mode === 'update') {
            await this.commitUpdate(
              session,
              {
                useSharedPubgPool: true,
                useDefaultPubgKey: false,
                pubgApiKey: null,
              },
              { resetHealth: true },
            );
            return;
          }
          session.step = 's2';
          await this.sendPlatformAndPlayersStepCard(session);
          return;
        }
        if (action === 'default' && this.hasDefaultPubgKey() && session.tier !== 'shared_trial') {
          session.useSharedPubgPool = false;
          session.useDefaultPubgKey = true;
          session.pubgApiKey = undefined;
          session.pubgRateLimitRpm = this.config.defaults.pubgRateLimitRpm;
          if (session.mode === 'update') {
            await this.commitUpdate(
              session,
              {
                useSharedPubgPool: false,
                useDefaultPubgKey: true,
                pubgApiKey: null,
                pubgRateLimitRpm: this.config.defaults.pubgRateLimitRpm,
              },
              { resetHealth: true },
            );
            return;
          }
          session.step = 's2';
          await this.sendPlatformAndPlayersStepCard(session);
        }
        return;
      }
      case 's2': {
        if (action === 'steam' || action === 'kakao' || action === 'xbox' || action === 'psn') {
          session.pubgPlatform = action;
          await this.sendPlatformAndPlayersStepCard(session, `已选择平台：\`${action}\``);
          return;
        }
        if (action === 'skip') {
          session.initialPlayers = [];
          session.step = 'sz';
          await this.sendSizeTierStepCard(session);
        }
        return;
      }
      case 'sz': {
        if (action === 'small' || action === 'large') {
          await this.applySizeTierChoice(session, action);
        }
        return;
      }
      case 'sd': {
        if (action === 'daily_on') {
          await this.commitUpdate(session, { dailySummaryEnabled: true });
          return;
        }
        if (action === 'daily_off') {
          await this.commitUpdate(session, { dailySummaryEnabled: false });
          return;
        }
        if (action === 'keep') {
          this.clearSessionAndLock(session.userId, session);
          await this.sendDmTextSafely(
            session.chatCode,
            '已保持原有自动日报开关与老玩家常驻关注设置不变。',
          );
        }
        return;
      }
      case 's3': {
        const minPoll = this.getEffectiveMinPollSec(session.tier);
        let intervalSec: number;
        let schedule: PollScheduleEntry[];
        if (action === 'smart') {
          intervalSec = Math.max(minPoll, this.config.defaults.pollIntervalSec);
          schedule = this.getDefaultSmartSchedule(minPoll);
        } else if (action === '120') {
          intervalSec = Math.max(minPoll, 120);
          schedule = [];
        } else if (action === '300') {
          intervalSec = Math.max(minPoll, 300);
          schedule = [];
        } else {
          return;
        }
        session.pollIntervalSec = intervalSec;
        session.pollSchedule = schedule;
        if (session.mode === 'update') {
          await this.commitUpdate(session, { pollIntervalSec: intervalSec, pollSchedule: schedule });
          return;
        }
        session.step = 's4';
        await this.sendLlmConfigStepCard(session);
        return;
      }
      case 's4': {
        if (action === 'rules' || action === 'off') {
          session.adviceMode = action;
          session.useDefaultLlm = false;
          session.llmBaseUrl = undefined;
          session.llmApiKey = undefined;
          session.llmModel = undefined;
          if (session.mode === 'update') {
            await this.commitUpdate(
              session,
              {
                adviceMode: action,
                useDefaultLlm: false,
                llmBaseUrl: null,
                llmApiKey: null,
                llmModel: null,
                allowPrivateLlmUrl: false,
                llmExtraPrompt: null,
              },
              { resetCircuitBreaker: true },
            );
            return;
          }
          await this.commitAndActivateNewChannel(session);
          return;
        }
        if (action === 'default' && this.hasDefaultLlm() && session.tier !== 'shared_trial') {
          session.adviceMode = 'llm';
          session.useDefaultLlm = true;
          session.llmBaseUrl = undefined;
          session.llmApiKey = undefined;
          session.llmModel = undefined;
          if (session.mode === 'update') {
            await this.commitUpdate(
              session,
              {
                adviceMode: 'llm',
                useDefaultLlm: true,
                llmBaseUrl: null,
                llmApiKey: null,
                llmModel: null,
                allowPrivateLlmUrl: false,
                llmExtraPrompt: null,
              },
              { resetCircuitBreaker: true },
            );
            return;
          }
          await this.commitAndActivateNewChannel(session);
          return;
        }
        if (action === 'custom') {
          if (!this.config.hasMasterKey) {
            await this.sendDmTextSafely(
              session.chatCode,
              '宿主机尚未配置 `CONFIG_MASTER_KEY`，暂无法保存自定义 LLM Key。请联系运维配置，或选择内置免费规则引擎 / 关闭复盘。',
            );
            return;
          }
          session.adviceMode = 'llm';
          session.useDefaultLlm = false;
          session.step = 's4u';
          await this.sendDmTextSafely(
            session.chatCode,
            '请输入自定义 OpenAI 兼容中转站的 **HTTPS Base URL**（例如 `https://api.openai.com/v1`；严禁使用内网/回环地址）：',
          );
        }
        return;
      }
      case 's4m': {
        if (action === 'rules') {
          session.adviceMode = 'rules';
          session.useDefaultLlm = false;
          session.llmBaseUrl = undefined;
          session.llmApiKey = undefined;
          session.llmModel = undefined;
          if (session.mode === 'update') {
            await this.commitUpdate(
              session,
              {
                adviceMode: 'rules',
                useDefaultLlm: false,
                llmBaseUrl: null,
                llmApiKey: null,
                llmModel: null,
                allowPrivateLlmUrl: false,
                llmExtraPrompt: null,
              },
              { resetCircuitBreaker: true },
            );
            return;
          }
          await this.commitAndActivateNewChannel(session);
          return;
        }
        if (action === 'retry_url') {
          session.step = 's4u';
          await this.sendDmTextSafely(session.chatCode, '请重新输入 **HTTPS Base URL**：');
          return;
        }
        if (action === 'retry_key') {
          session.llmApiKey = undefined;
          session.step = 's4k';
          await this.sendDmTextSafely(session.chatCode, '请重新输入 LLM API Key（仅内存探活与加密保存，绝不回显）：');
        }
        return;
      }
      case 's4s': {
        if (action === 'balanced' || action === 'tactical' || action === 'roast') {
          session.llmStyle = action;
          session.adviceMode = 'llm';
          session.useDefaultLlm = false;
          if (session.mode === 'update') {
            await this.commitUpdate(
              session,
              {
                adviceMode: 'llm',
                useDefaultLlm: false,
                llmBaseUrl: session.llmBaseUrl ?? null,
                llmApiKey: session.llmApiKey ?? null,
                llmModel: session.llmModel ?? null,
                llmStyle: action,
                allowPrivateLlmUrl: false,
                llmExtraPrompt: null,
              },
              { resetCircuitBreaker: true },
            );
            return;
          }
          await this.commitAndActivateNewChannel(session);
        }
        return;
      }
      default:
        return;
    }
  }

  private async handleConfigMenuButton(session: WizardSession, action: string): Promise<void> {
    const record = this.channelStore.findByChannelId(session.channelId);
    if (!record) {
      this.clearSessionAndLock(session.userId, session);
      await this.sendDmTextSafely(session.chatCode, '该动态频道已不存在。');
      return;
    }

    const role = await this.resolveChannelGovernanceRole(record, session.userId);
    if (role === 'none') {
      this.clearSessionAndLock(session.userId, session);
      await this.sendDmTextSafely(session.chatCode, '权限不足：你已无权管理该频道。');
      return;
    }

    switch (action) {
      case 'pubg':
        session.step = 's1';
        await this.sendPubgKeyStepCard(session);
        return;
      case 'size':
        session.step = 'sz';
        await this.sendSizeTierStepCard(session);
        return;
      case 'poll':
        session.step = 's3';
        await this.sendPollPolicyStepCard(session);
        return;
      case 'llm':
        session.step = 's4';
        await this.sendLlmConfigStepCard(session);
        return;
      case 'monthly_on': {
        await this.commitUpdate(session, { monthlySummaryEnabled: true });
        return;
      }
      case 'monthly_off': {
        await this.commitUpdate(session, { monthlySummaryEnabled: false });
        return;
      }
      case 'pause': {
        const matchStore = new MatchStore(this.db, record.channelId, this.nowMs);
        matchStore.setAutoPushPaused(true);
        this.clearSessionAndLock(session.userId, session);
        await this.sendDmTextSafely(session.chatCode, `已暂停频道 \`${record.channelId}\` 的自动推送。`);
        return;
      }
      case 'resume': {
        const matchStore = new MatchStore(this.db, record.channelId, this.nowMs);
        matchStore.setAutoPushPaused(false);
        this.channelManager.getChannel(record.channelId)?.resetHealthError();
        this.clearSessionAndLock(session.userId, session);
        await this.sendDmTextSafely(
          session.chatCode,
          `已恢复频道 \`${record.channelId}\` 的自动推送并重置故障状态。`,
        );
        return;
      }
      case 'admins': {
        if (role !== 'high') {
          await this.sendDmTextSafely(session.chatCode, '权限不足：仅频道所有者、服务器主或超管可管理协管员。');
          return;
        }
        session.step = 'ca';
        await this.sendConfigAdminsCard(session, record);
        return;
      }
      case 'disable': {
        if (role !== 'high') {
          await this.sendDmTextSafely(session.chatCode, '权限不足：仅频道所有者、服务器主或超管可停用频道。');
          return;
        }
        this.channelStore.setEnabled(record.channelId, false);
        await this.channelManager.disableDynamicChannel(record.channelId);
        this.clearSessionAndLock(session.userId, session);
        await this.sendDmTextSafely(
          session.chatCode,
          `已停用频道 \`${record.channelId}\`（历史玩家/对局/战况数据已保留，可随时重新启用）。`,
        );
        return;
      }
      case 'enable': {
        if (role !== 'high') {
          await this.sendDmTextSafely(session.chatCode, '权限不足：仅频道所有者、服务器主或超管可启用频道。');
          return;
        }
        if (this.channelManager.getActiveChannelCount() >= this.channelManager.getMaxActiveChannels()) {
          await this.sendDmTextSafely(
            session.chatCode,
            `当前活跃频道数量已达上限（${this.channelManager.getActiveChannelCount()}/${this.channelManager.getMaxActiveChannels()}），无法启用。`,
          );
          return;
        }
        this.channelStore.setEnabled(record.channelId, true);
        const updated = this.channelStore.findByChannelId(record.channelId);
        const runtime = updated ? await this.channelManager.upsertDynamicChannel(updated) : null;
        if (!runtime) {
          this.channelStore.setEnabled(record.channelId, false);
          this.clearSessionAndLock(session.userId, session);
          await this.sendDmTextSafely(
            session.chatCode,
            `启用频道 \`${record.channelId}\` 失败：运行时未能启动（可能已达活跃上限或默认 Key 复用已关闭），已保持停用状态。`,
          );
          return;
        }
        this.clearSessionAndLock(session.userId, session);
        await this.sendDmTextSafely(session.chatCode, `已重新启用频道 \`${record.channelId}\`。`);
        return;
      }
      case 'del': {
        if (role !== 'high') {
          await this.sendDmTextSafely(session.chatCode, '权限不足：仅频道所有者、服务器主或超管可删除频道。');
          return;
        }
        session.step = 'cd';
        const card = buildCardMessageJson(
          '⚠️ 确认永久删除频道',
          [
            `确定要**永久删除**动态频道 \`${record.channelId}\`（${escapeKMarkdown(record.channelName ?? '未命名')}）吗？`,
            '删除后将在单事务内**清空该频道全部玩家名单、对局去重记录、今日战况与元数据**，且不可恢复！',
          ].join('\n'),
          [
            makeButton('确认永久删除', buttonValue(session.sessionId, 'cd', 'confirm'), 'danger'),
            makeButton('返回', buttonValue(session.sessionId, 'cd', 'back'), 'secondary'),
            makeButton('取消', buttonValue(session.sessionId, 'cd', 'cancel'), 'info'),
          ],
          '若仅需临时暂停，建议选择「停用频道」以保留历史数据。',
          'danger',
        );
        await this.restClient.sendDirectMessage(session.chatCode, card, { type: 10 });
        return;
      }
      default:
        return;
    }
  }

  private async handleConfigAdminsButton(session: WizardSession, action: string): Promise<void> {
    const record = this.channelStore.findByChannelId(session.channelId);
    if (!record) {
      this.clearSessionAndLock(session.userId, session);
      await this.sendDmTextSafely(session.chatCode, '该动态频道已不存在。');
      return;
    }

    const role = await this.resolveChannelGovernanceRole(record, session.userId);
    if (role !== 'high') {
      await this.sendDmTextSafely(session.chatCode, '权限不足：仅频道所有者、服务器主或超管可修改协管员。');
      return;
    }

    if (action === 'back') {
      session.step = 'cm';
      await this.sendConfigMenuCard(session, record, role);
      return;
    }

    if (action === 'add') {
      session.step = 'caa';
      await this.sendDmTextSafely(
        session.chatCode,
        '请输入要添加为协管员的 **KOOK User ID**（发送 `!pubg cancel` 可取消）：',
      );
      return;
    }

    if (action.startsWith('rm:')) {
      const targetId = action.slice(3).trim();
      if (!targetId) {
        return;
      }
      if (targetId === record.ownerKookId) {
        await this.sendDmTextSafely(session.chatCode, '安全限制：禁止移出频道所有者（owner）。');
        return;
      }
      const nextAdmins = record.adminKookIds.filter((id) => id !== targetId);
      if (nextAdmins.length === 0) {
        await this.sendDmTextSafely(session.chatCode, '安全限制：管理员列表不能为空。');
        return;
      }
      const updated = this.channelStore.updateAdmins(record.channelId, nextAdmins);
      await this.channelManager.upsertDynamicChannel(updated);
      await this.sendConfigAdminsCard(session, updated, `已移除协管员 \`${escapeKMarkdown(targetId)}\``);
    }
  }

  private async handleDeleteConfirmButton(session: WizardSession, action: string): Promise<void> {
    const record = this.channelStore.findByChannelId(session.channelId);
    if (!record) {
      this.clearSessionAndLock(session.userId, session);
      await this.sendDmTextSafely(session.chatCode, '该动态频道已不存在。');
      return;
    }

    const role = await this.resolveChannelGovernanceRole(record, session.userId);
    if (role !== 'high') {
      this.clearSessionAndLock(session.userId, session);
      await this.sendDmTextSafely(session.chatCode, '权限不足：仅频道所有者、服务器主或超管可删除频道。');
      return;
    }

    if (action === 'back') {
      session.step = 'cm';
      await this.sendConfigMenuCard(session, record, role);
      return;
    }

    if (action === 'confirm') {
      this.channelStore.deleteChannel(record.channelId, { purgeData: true });
      await this.channelManager.removeDynamicChannel(record.channelId);
      this.clearSessionAndLock(session.userId, session);
      await this.sendDmTextSafely(
        session.chatCode,
        `已永久删除频道 \`${record.channelId}\` 并清空其全部业务数据。`,
      );
    }
  }

  private async dispatchSessionText(session: WizardSession, text: string): Promise<void> {
    if (!text) {
      return;
    }

    switch (session.step) {
      case 's0': {
        const normalizedCode = text.trim().toUpperCase();
        const check = this.inviteCodeStore.validateCode(normalizedCode, {
          guildId: session.guildId,
        });
        if (!check.valid) {
          await this.sendDmTextSafely(
            session.chatCode,
            `邀请码无效（${formatInviteReason(check.reason)}），请重新输入或发送 \`!pubg cancel\` 退出。`,
          );
          return;
        }
        session.inviteCode = normalizedCode;
        const inheritedTier: ChannelTier = check.record?.tier ?? 'shared_trial';
        session.tier = inheritedTier;
        if (inheritedTier === 'shared_trial') {
          const minPoll = this.getEffectiveMinPollSec('shared_trial');
          session.pollIntervalSec = Math.max(minPoll, session.pollIntervalSec);
          session.pollSchedule = session.pollSchedule.map((entry) => ({
            ...entry,
            intervalSec: Math.max(minPoll, entry.intervalSec),
          }));
          if (session.useDefaultLlm) {
            session.adviceMode = 'rules';
            session.useDefaultLlm = false;
          }
        }
        // If we looped back from an invite-code race during commit, retry commit right away!
        if (session.useSharedPubgPool || session.useDefaultPubgKey || session.pubgApiKey) {
          await this.commitAndActivateNewChannel(session);
          return;
        }
        session.step = 's1';
        await this.sendPubgKeyStepCard(session);
        return;
      }
      case 's1': {
        await this.handlePubgKeyTextInput(session, text);
        return;
      }
      case 's2': {
        await this.handlePlayersTextInput(session, text);
        return;
      }
      case 'sz': {
        await this.handleSizeTierTextInput(session, text);
        return;
      }
      case 's3': {
        await this.handleCustomPollIntervalInput(session, text);
        return;
      }
      case 's4u': {
        await this.handleLlmBaseUrlInput(session, text);
        return;
      }
      case 's4k': {
        if (!this.config.hasMasterKey) {
          this.clearSessionAndLock(session.userId, session);
          await this.sendDmTextSafely(
            session.chatCode,
            '宿主机尚未配置 `CONFIG_MASTER_KEY`，无法加密保存自定义 LLM Key，向导已中止并释放锁。请联系运维配置。',
          );
          return;
        }
        session.llmApiKey = text;
        session.step = 's4m';
        await this.sendDmTextSafely(
          session.chatCode,
          '已暂存 LLM API Key（不会回显）。请输入 **模型名称**（例如 `gpt-4o-mini`、`deepseek-chat`）：',
        );
        return;
      }
      case 's4m': {
        await this.handleLlmModelInput(session, text);
        return;
      }
      case 'caa': {
        await this.handleAddAdminTextInput(session, text);
        return;
      }
      default:
        return;
    }
  }

  private async handlePubgKeyTextInput(session: WizardSession, candidateKey: string): Promise<void> {
    if (!this.config.hasMasterKey) {
      this.clearSessionAndLock(session.userId, session);
      await this.sendDmTextSafely(
        session.chatCode,
        [
          '⚠️ 宿主机尚未配置 `CONFIG_MASTER_KEY`，无法加密落盘自定义 PUBG API Key。向导已中止并释放频道锁，请联系宿主机运维配置加密主密钥。',
          '（若你刚才发送了真实 Key，请立即手动删除该条私聊消息。）',
        ].join('\n'),
      );
      return;
    }

    const client = this.createPubgClient({
      apiKey: candidateKey,
      ...(this.config.defaultPubgHttpProxy ? { proxyUrl: this.config.defaultPubgHttpProxy } : {}),
    });

    let probe: PubgVerifyApiKeyResult;
    try {
      probe = await client.verifyApiKey(PUBG_KEY_PROBE_TIMEOUT_MS);
    } finally {
      await client.close?.().catch(() => {});
    }

    if (!probe.ok) {
      const safeErr = sanitizeErrorText(probe.error ?? '探活失败', [candidateKey]);
      await this.sendDmTextSafely(
        session.chatCode,
        `❌ PUBG API Key 探活未通过（${escapeKMarkdown(safeErr)}），请检查 Key 是否有效后重新发送，或发送 \`!pubg cancel\` 取消。`,
      );
      return;
    }

    session.useSharedPubgPool = false;
    session.useDefaultPubgKey = false;
    session.pubgApiKey = candidateKey;
    session.pubgRateLimitRpm = probe.rateLimitRpm ?? this.config.defaults.pubgRateLimitRpm;

    const maskedInfo = formatMaskedSecretSummary(candidateKey);
    await this.sendDmTextSafely(
      session.chatCode,
      `${MANUAL_DELETE_PUBG_KEY_WARNING}\n当前已校验：\`${maskedInfo}\` · 限流上限：\`${session.pubgRateLimitRpm} req/min\``,
    );

    if (session.mode === 'update') {
      await this.commitUpdate(
        session,
        {
          useSharedPubgPool: false,
          sharedPubgKeyId: null,
          useDefaultPubgKey: false,
          pubgApiKey: candidateKey,
          pubgRateLimitRpm: session.pubgRateLimitRpm,
        },
        { resetHealth: true },
      );
      return;
    }

    session.step = 's2';
    await this.sendPlatformAndPlayersStepCard(session);
  }

  private async handlePlayersTextInput(session: WizardSession, rawText: string): Promise<void> {
    const names = parsePlayerNamesList(rawText);
    if (names.length === 0) {
      await this.sendDmTextSafely(session.chatCode, '未识别到有效 PUBG ID，请重新输入或点击「跳过稍后添加」。');
      return;
    }

    let client: OnboardingWizardPubgClientLike;
    let shouldCloseClient = true;
    let redactKey: string | undefined;

    if (session.useSharedPubgPool) {
      if (!this.sharedPubgPoolClient) {
        await this.sendDmTextSafely(
          session.chatCode,
          '共享 PUBG Key 池暂未在初始化向导中挂载查询客户端，请点击「跳过稍后添加」，开通后在频道内使用 `!pubg bind <PUBG_ID>` 绑定即可。',
        );
        return;
      }
      client = this.sharedPubgPoolClient;
      shouldCloseClient = false;
    } else {
      const apiKey = session.useDefaultPubgKey ? this.config.defaultPubgApiKey : session.pubgApiKey;
      if (!apiKey) {
        await this.sendDmTextSafely(session.chatCode, '缺少可用 PUBG API Key，请发送 `!pubg cancel` 后重试。');
        return;
      }
      redactKey = apiKey;
      client = this.createPubgClient({
        apiKey,
        ...(this.config.defaultPubgHttpProxy ? { proxyUrl: this.config.defaultPubgHttpProxy } : {}),
      });
    }

    const resolved: ResolvedWizardPlayer[] = [];
    const notFound: string[] = [];
    try {
      for (let i = 0; i < names.length; i += PUBG_BATCH_SIZE) {
        const chunk = names.slice(i, i + PUBG_BATCH_SIZE);
        let summaries: PubgPlayerSummary[] = [];
        try {
          summaries = await client.fetchPlayersByNames(session.pubgPlatform, chunk, {
            priority: 'interactive',
          });
        } catch (err) {
          if (err instanceof PubgNotFoundError) {
            notFound.push(...chunk);
            continue;
          }
          const safeErr = sanitizeErrorText(
            err instanceof Error ? err.message : String(err),
            redactKey ? [redactKey] : [],
          );
          await this.sendDmTextSafely(
            session.chatCode,
            `查询 PUBG 玩家失败（${escapeKMarkdown(safeErr)}），请稍后重试或点击「跳过稍后添加」。`,
          );
          return;
        }
        const byLower = new Map<string, PubgPlayerSummary>();
        for (const s of summaries) {
          byLower.set(s.name.toLowerCase(), s);
        }
        for (const name of chunk) {
          const hit = byLower.get(name.toLowerCase());
          if (!hit) {
            notFound.push(name);
            continue;
          }
          resolved.push({
            accountId: hit.accountId,
            pubgName: hit.name || name,
            platform: hit.platform,
            matchIds: [...hit.matchIds],
          });
        }
      }
    } finally {
      if (shouldCloseClient) {
        await client.close?.().catch(() => {});
      }
    }

    if (resolved.length === 0) {
      await this.sendDmTextSafely(
        session.chatCode,
        `未在 \`${session.pubgPlatform}\` 平台找到任何玩家（${escapeKMarkdown(notFound.join(', '))}），请核对大小写后重发，或点击「跳过稍后添加」。`,
      );
      return;
    }

    session.initialPlayers = resolved;
    const summaryParts = [`已解析 ${resolved.length} 名玩家（激活时将自动基线化历史对局防刷屏）`];
    if (notFound.length > 0) {
      summaryParts.push(`未找到：${escapeKMarkdown(notFound.join(', '))}`);
    }
    await this.sendDmTextSafely(session.chatCode, summaryParts.join('；'));

    session.step = 'sz';
    await this.sendSizeTierStepCard(session);
  }

  private async handleSizeTierTextInput(session: WizardSession, text: string): Promise<void> {
    if (!/^\d+$/.test(text)) {
      await this.sendDmTextSafely(
        session.chatCode,
        '请输入预计常用人数（正整数，如 `6` 或 `30`），或直接点击上方规模按钮。',
      );
      return;
    }
    const count = Number(text);
    if (!Number.isInteger(count) || count < 1 || count > 10_000) {
      await this.sendDmTextSafely(
        session.chatCode,
        '预计人数须为 `1` ~ `10000` 之间的正整数。',
      );
      return;
    }
    const sizeTier: ChannelSizeTier = count <= 10 ? 'small' : 'large';
    await this.applySizeTierChoice(session, sizeTier);
  }

  private async applySizeTierChoice(
    session: WizardSession,
    sizeTier: ChannelSizeTier,
  ): Promise<void> {
    session.sizeTier = sizeTier;

    if (session.mode === 'update') {
      // Never silently overwrite dailySummaryEnabled or existing players' auto_watch flags.
      const updated = this.channelStore.updateChannel(session.channelId, { sizeTier });
      await this.channelManager.upsertDynamicChannel(updated);
      session.step = 'sd';
      const suggestedDaily = sizeTier === 'small';
      const card = buildCardMessageJson(
        '✅ 频道规模已更新',
        [
          `已将频道 \`${session.channelId}\` 规模修改为：**${formatSizeTierLabel(sizeTier)}**（\`${sizeTier}\`）。`,
          `> 为避免误伤现有配置，当前**自动日报开关（${updated.dailySummaryEnabled ? '已开启' : '已关闭'}）与老玩家常驻关注（auto_watch）均保持原状未改动**。`,
          '',
          `是否同步将自动日报切换为「**${suggestedDaily ? '开启' : '关闭'}**」？`,
        ].join('\n'),
        [
          makeButton('同步开启自动日报', buttonValue(session.sessionId, 'sd', 'daily_on'), suggestedDaily ? 'primary' : 'secondary'),
          makeButton('同步关闭自动日报', buttonValue(session.sessionId, 'sd', 'daily_off'), !suggestedDaily ? 'primary' : 'secondary'),
          makeButton('保持原状', buttonValue(session.sessionId, 'sd', 'keep'), 'info'),
          makeButton('取消', buttonValue(session.sessionId, 'sd', 'cancel'), 'danger'),
        ],
      );
      await this.restClient.sendDirectMessage(session.chatCode, card, { type: 10 });
      return;
    }

    session.dailySummaryEnabled = sizeTier === 'small';
    session.step = 's3';
    await this.sendPollPolicyStepCard(session);
  }

  private async handleCustomPollIntervalInput(session: WizardSession, text: string): Promise<void> {
    const minPoll = this.getEffectiveMinPollSec(session.tier);
    if (!/^\d+$/.test(text)) {
      await this.sendDmTextSafely(
        session.chatCode,
        `请输入有效的正整数秒数（>= \`${minPoll}\`），或直接点击上方按钮。`,
      );
      return;
    }
    const sec = Number(text);
    if (!Number.isInteger(sec) || sec < minPoll || sec > MAX_CUSTOM_POLL_SEC) {
      await this.sendDmTextSafely(
        session.chatCode,
        `自定义轮询间隔须介于 \`${minPoll}\` ~ \`${MAX_CUSTOM_POLL_SEC}\` 秒之间。`,
      );
      return;
    }

    session.pollIntervalSec = sec;
    session.pollSchedule = [];

    if (session.mode === 'update') {
      await this.commitUpdate(session, { pollIntervalSec: sec, pollSchedule: [] });
      return;
    }

    session.step = 's4';
    await this.sendLlmConfigStepCard(session);
  }

  private async handleLlmBaseUrlInput(session: WizardSession, rawUrl: string): Promise<void> {
    try {
      await this.assertPublicLlmUrl(rawUrl);
    } catch (err) {
      const reason =
        err instanceof SsrfBlockedError
          ? `安全拦截：不允许使用内网/回环或非 HTTPS 地址（${err.message}）`
          : err instanceof Error
            ? err.message
            : String(err);
      await this.sendDmTextSafely(
        session.chatCode,
        `❌ Base URL 校验失败：${escapeKMarkdown(sanitizeErrorText(reason, []))}\n请重新输入公网 HTTPS 地址（或发送 \`!pubg cancel\` 取消）。`,
      );
      return;
    }

    session.llmBaseUrl = rawUrl;
    session.step = 's4k';
    await this.sendDmTextSafely(
      session.chatCode,
      '✅ Base URL 校验通过。请发送该中转站的 **LLM API Key**（仅内存探活与加密保存，绝不回显）：',
    );
  }

  private async handleLlmModelInput(session: WizardSession, model: string): Promise<void> {
    const baseUrl = session.llmBaseUrl;
    const apiKey = session.llmApiKey;
    if (!baseUrl || !apiKey) {
      session.step = 's4u';
      await this.sendDmTextSafely(session.chatCode, '会话中缺少 Base URL 或 API Key，请重新输入 Base URL：');
      return;
    }

    try {
      await this.assertPublicLlmUrl(baseUrl);
    } catch (err) {
      session.step = 's4u';
      const reason = sanitizeErrorText(err instanceof Error ? err.message : String(err), [apiKey]);
      await this.sendDmTextSafely(
        session.chatCode,
        `❌ Base URL 未通过安全校验（${escapeKMarkdown(reason)}），请重新输入公网 HTTPS 地址：`,
      );
      return;
    }

    session.llmModel = model;

    // Never pass a custom or host PUBG proxy for dynamic channel LLM calls.
    const client = this.createLlmClient({
      baseUrl,
      apiKey,
      model,
      timeoutMs: LLM_PROBE_TIMEOUT_MS,
      maxRetries: 0,
      allowPrivateUrl: false,
    });

    let probe: LlmProbeConnectionResult;
    try {
      probe = await client.probeConnection(LLM_PROBE_TIMEOUT_MS);
    } finally {
      await client.close?.().catch(() => {});
    }

    if (!probe.ok) {
      const safeErr = sanitizeErrorText(probe.error ?? '探活失败', [apiKey]);
      const card = buildCardMessageJson(
        '❌ LLM 中转站探活失败',
        `连接或鉴权失败：${escapeKMarkdown(safeErr)}\n请重新输入模型名称，或选择下方操作：`,
        [
          makeButton('重填地址', buttonValue(session.sessionId, 's4m', 'retry_url'), 'secondary'),
          makeButton('重填 Key', buttonValue(session.sessionId, 's4m', 'retry_key'), 'secondary'),
          makeButton('改用免费规则引擎', buttonValue(session.sessionId, 's4m', 'rules'), 'primary'),
          makeButton('取消', buttonValue(session.sessionId, 's4m', 'cancel'), 'danger'),
        ],
        '为保护密钥安全，若旧 Key 无效请记得手动删除对应私聊消息。',
        'warning',
      );
      await this.restClient.sendDirectMessage(session.chatCode, card, { type: 10 });
      return;
    }

    const maskedInfo = formatMaskedSecretSummary(apiKey);
    await this.sendDmTextSafely(
      session.chatCode,
      `${MANUAL_DELETE_LLM_KEY_WARNING}\n模型 \`${escapeKMarkdown(model)}\` 探活成功（延迟 \`${probe.latencyMs} ms\` · \`${maskedInfo}\`）。`,
    );

    session.step = 's4s';
    const card = buildCardMessageJson(
      '🎨 选择 AI 点评风格',
      '请选择该频道默认的 AI 复盘点评风格（后续群内管理员也可通过 `!pubg ai style` 热切换）：',
      [
        makeButton('平衡风格（推荐）', buttonValue(session.sessionId, 's4s', 'balanced'), 'primary'),
        makeButton('专业战术', buttonValue(session.sessionId, 's4s', 'tactical'), 'info'),
        makeButton('开黑互损', buttonValue(session.sessionId, 's4s', 'roast'), 'warning'),
        makeButton('取消', buttonValue(session.sessionId, 's4s', 'cancel'), 'danger'),
      ],
    );
    await this.restClient.sendDirectMessage(session.chatCode, card, { type: 10 });
  }

  private async handleAddAdminTextInput(session: WizardSession, rawUserId: string): Promise<void> {
    const newAdminId = rawUserId.trim().split(/\s+/)[0] ?? '';
    if (!newAdminId) {
      await this.sendDmTextSafely(session.chatCode, '请输入有效的 KOOK User ID。');
      return;
    }

    const record = this.channelStore.findByChannelId(session.channelId);
    if (!record) {
      this.clearSessionAndLock(session.userId, session);
      await this.sendDmTextSafely(session.chatCode, '该动态频道已不存在。');
      return;
    }

    const role = await this.resolveChannelGovernanceRole(record, session.userId);
    if (role !== 'high') {
      this.clearSessionAndLock(session.userId, session);
      await this.sendDmTextSafely(session.chatCode, '权限不足：仅频道所有者、服务器主或超管可添加协管员。');
      return;
    }

    const nextAdmins = record.adminKookIds.includes(newAdminId)
      ? record.adminKookIds
      : [...record.adminKookIds, newAdminId];
    const updated = this.channelStore.updateAdmins(record.channelId, nextAdmins);
    await this.channelManager.upsertDynamicChannel(updated);

    session.step = 'ca';
    await this.sendConfigAdminsCard(
      session,
      updated,
      `已添加协管员 \`${escapeKMarkdown(newAdminId)}\``,
    );
  }

  private async commitAndActivateNewChannel(session: WizardSession): Promise<void> {
    const needInvite = this.needsInviteCode(session.userId, 'create');
    const pubgKeyPlaintext =
      session.useSharedPubgPool || session.useDefaultPubgKey ? null : (session.pubgApiKey ?? null);
    const llmKeyPlaintext =
      session.adviceMode === 'llm' && !session.useDefaultLlm ? (session.llmApiKey ?? null) : null;

    let inserted: DynamicChannelRecord;
    let baselinedCount = 0;

    try {
      inserted = withTransaction(this.db, () => {
        if (
          this.channelManager.getActiveChannelCount() >= this.channelManager.getMaxActiveChannels()
        ) {
          throw new CapacityReachedError();
        }

        let effectiveTier: ChannelTier = session.tier;
        if (needInvite) {
          const codeStr = session.inviteCode ?? '';
          const consumed = this.inviteCodeStore.consumeCodeAtomically(codeStr, {
            guildId: session.guildId,
          });
          if (!consumed) {
            throw new InviteCodeRaceError();
          }
          const consumedRecord = this.inviteCodeStore.getCode?.(codeStr);
          if (consumedRecord) {
            effectiveTier = consumedRecord.tier;
          }
        }

        const effectiveMinPoll = this.getEffectiveMinPollSec(effectiveTier);
        const effectivePollIntervalSec = Math.max(effectiveMinPoll, session.pollIntervalSec);
        const effectivePollSchedule =
          effectiveTier === 'shared_trial'
            ? session.pollSchedule.map((entry) => ({
                ...entry,
                intervalSec: Math.max(effectiveMinPoll, entry.intervalSec),
              }))
            : session.pollSchedule;
        const effectiveMaxAutoWatch =
          effectiveTier === 'shared_trial'
            ? Math.min(10, this.config.defaults.maxAutoWatch ?? 10)
            : (this.config.defaults.maxAutoWatch ?? defaultMaxAutoWatchForTier(effectiveTier));
        const effectiveUseDefaultLlm =
          effectiveTier === 'shared_trial' ? false : session.useDefaultLlm;
        const effectiveAdviceMode: AdviceMode =
          effectiveTier === 'shared_trial' && session.useDefaultLlm ? 'rules' : session.adviceMode;

        const record = this.channelStore.insertChannel({
          channelId: session.channelId,
          guildId: session.guildId,
          channelName: session.channelName ?? null,
          enabled: true,
          interactionMode: 'interactive',
          pubgPlatform: session.pubgPlatform,
          useDefaultPubgKey: session.useSharedPubgPool ? false : session.useDefaultPubgKey,
          useSharedPubgPool: session.useSharedPubgPool,
          pubgApiKey: pubgKeyPlaintext,
          pubgRateLimitRpm: session.pubgRateLimitRpm,
          pubgHttpProxy: null,
          pollIntervalSec: effectivePollIntervalSec,
          pollSchedule: effectivePollSchedule,
          pollActiveIdleMinutes: this.config.defaults.pollActiveIdleMinutes,
          maxMatchAgeMinutes: this.config.defaults.maxMatchAgeMinutes,
          includeIbr: this.config.defaults.includeIbr,
          includeArcade: this.config.defaults.includeArcade,
          includeCustom: this.config.defaults.includeCustom,
          dailySummaryEnabled: session.dailySummaryEnabled,
          monthlySummaryEnabled: this.config.defaults.monthlySummaryEnabled ?? true,
          timezone: this.config.defaults.timezone,
          adviceMode: effectiveAdviceMode,
          useDefaultLlm: effectiveUseDefaultLlm,
          llmBaseUrl:
            effectiveAdviceMode === 'llm' && !effectiveUseDefaultLlm
              ? (session.llmBaseUrl ?? null)
              : null,
          llmApiKey:
            effectiveAdviceMode === 'llm' && !effectiveUseDefaultLlm ? llmKeyPlaintext : null,
          llmModel:
            effectiveAdviceMode === 'llm' && !effectiveUseDefaultLlm
              ? (session.llmModel ?? null)
              : null,
          llmScope: 'both',
          llmStyle: session.llmStyle,
          llmExtraPrompt: null,
          allowPrivateLlmUrl: false,
          tier: effectiveTier,
          sizeTier: session.sizeTier,
          maxAutoWatch: effectiveMaxAutoWatch,
          ...(this.config.defaults.dailyMsgCap !== undefined
            ? { dailyMsgCap: this.config.defaults.dailyMsgCap }
            : {}),
          ownerKookId: session.userId,
          adminKookIds: [session.userId],
          inviteCodeUsed: needInvite ? (session.inviteCode ?? null) : null,
        });

        if (session.initialPlayers.length > 0) {
          const rosterStore = new RosterStore(
            this.db,
            session.channelId,
            () => new Date(this.nowMs()).toISOString(),
          );
          const matchStore = new MatchStore(this.db, session.channelId, this.nowMs);
          const matchIdsToBaseline: string[] = [];
          for (const p of session.initialPlayers) {
            rosterStore.upsertPlayer({
              accountId: p.accountId,
              pubgName: p.pubgName,
              platform: p.platform,
            });
            matchIdsToBaseline.push(...p.matchIds);
          }
          baselinedCount = matchStore.baselineMatches(matchIdsToBaseline);
        }

        return record;
      });
    } catch (err) {
      if (err instanceof InviteCodeRaceError) {
        // Keep Step 1-4 settings intact; only rewind to Step 0 for a new invite code.
        session.inviteCode = undefined;
        session.step = 's0';
        this.touchSession(session);
        await this.sendInviteCodeStepCard(
          session,
          '⚠️ 刚才的邀请码已被抢用、不匹配当前服务器或刚过期/吊销。**你在步骤 1–4 填写的配置已保留**，请重新输入一个新的有效邀请码即可立即完成开通：',
        );
        return;
      }

      this.clearSessionAndLock(session.userId, session);

      if (err instanceof CapacityReachedError) {
        await this.sendDmTextSafely(
          session.chatCode,
          `开通失败：当前活跃频道数量已达上限（${this.channelManager.getActiveChannelCount()}/${this.channelManager.getMaxActiveChannels()}）。`,
        );
        return;
      }

      if (err instanceof ChannelAlreadyExistsError) {
        await this.sendDmTextSafely(
          session.chatCode,
          `开通失败：频道 \`${session.channelId}\` 已被抢先注册（若使用了邀请码，未被扣减）。如需管理请发送 \`!pubg config ${session.channelId}\`。`,
        );
        return;
      }

      throw err;
    }

    const keySummary = inserted.useSharedPubgPool
      ? '共享 PUBG Key 池'
      : inserted.useDefaultPubgKey
        ? '复用宿主机默认 Key'
        : pubgKeyPlaintext
          ? formatMaskedSecretSummary(pubgKeyPlaintext)
          : '未配置';
    const llmKeySummary =
      inserted.adviceMode === 'llm' && !inserted.useDefaultLlm && llmKeyPlaintext
        ? `（Key: \`${formatMaskedSecretSummary(llmKeyPlaintext)}\`）`
        : '';
    const playerCount = session.initialPlayers.length;
    const chatCode = session.chatCode;

    this.clearSessionAndLock(session.userId, session);
    await this.channelManager.upsertDynamicChannel(inserted);

    const dmLines = [
      '**✅ 频道开通并激活成功！**',
      `- 频道：\`${inserted.channelId}\`${inserted.channelName ? `（${escapeKMarkdown(inserted.channelName)}）` : ''}`,
      `- 默认管理员：\`${inserted.ownerKookId}\``,
      `- 频道规模与等级：${formatSizeTierLabel(inserted.sizeTier)} · \`${inserted.tier}\`（自动关注上限 ${inserted.maxAutoWatch}）`,
      `- 平台：\`${inserted.pubgPlatform}\``,
      `- PUBG Key：\`${keySummary}\`（限流 \`${inserted.pubgRateLimitRpm} req/min\`）`,
      `- 初始监控玩家：${playerCount} 人（已基线化 ${baselinedCount} 场历史对局）`,
      `- 轮询策略：${formatPollPolicyLabel(inserted.pollIntervalSec, inserted.pollSchedule ?? [])}`,
      `- 自动日报：${inserted.dailySummaryEnabled ? '已开启' : '已关闭'}`,
      `- 月度战报：${inserted.monthlySummaryEnabled ? '已开启' : '已关闭'}`,
      `- AI 复盘：${formatAdviceModeSummary(inserted)}${llmKeySummary}`,
      `- 后续管理：随时私信我发送 \`!pubg config ${inserted.channelId}\` 修改配置。`,
    ];
    await this.sendDmTextSafely(chatCode, dmLines.join('\n'));

    try {
      await this.restClient.sendChannelMessage(
        inserted.channelId,
        [
          '🎉 **PUBG 战绩播报机器人已就绪！**',
          `- 当前平台：\`${inserted.pubgPlatform}\` · 初始玩家：${playerCount} 人`,
          '- 使用 `!pubg bind <PUBG_ID>` 绑定你的账号，或 `!pubg help` 查看全部指令。',
        ].join('\n'),
      );
    } catch (err) {
      this.logger.warn(
        {
          channelId: inserted.channelId,
          err: sanitizeErrorText(err instanceof Error ? err.message : String(err), []),
        },
        'Failed to post channel activation notice',
      );
    }
  }

  private async commitUpdate(
    session: WizardSession,
    patch: Parameters<OnboardingWizardOptions['channelStore']['updateChannel']>[1],
    effects: { resetHealth?: boolean; resetCircuitBreaker?: boolean } = {},
  ): Promise<void> {
    const channelId = session.channelId;
    const chatCode = session.chatCode;
    const pubgKeyPlaintext = patch.pubgApiKey ?? undefined;
    const llmKeyPlaintext = patch.llmApiKey ?? undefined;

    const existing = this.channelStore.findByChannelId(channelId);
    const effectiveTier = existing?.tier ?? session.tier;
    const minPoll = this.getEffectiveMinPollSec(effectiveTier);

    const safePatch: Parameters<OnboardingWizardOptions['channelStore']['updateChannel']>[1] = {
      ...patch,
      ...(patch.pollIntervalSec !== undefined
        ? { pollIntervalSec: Math.max(minPoll, patch.pollIntervalSec) }
        : {}),
      ...(patch.pollSchedule && effectiveTier === 'shared_trial'
        ? {
            pollSchedule: patch.pollSchedule.map((entry) => ({
              ...entry,
              intervalSec: Math.max(minPoll, entry.intervalSec),
            })),
          }
        : {}),
      ...(patch.adviceMode !== undefined ||
      patch.llmBaseUrl !== undefined ||
      patch.llmApiKey !== undefined ||
      patch.llmModel !== undefined
        ? { allowPrivateLlmUrl: false, llmExtraPrompt: null }
        : {}),
    };

    const updated = this.channelStore.updateChannel(channelId, safePatch);
    const existingRuntime = this.channelManager.getChannel(channelId);
    if (effects.resetHealth) {
      existingRuntime?.resetHealthError();
    }
    if (effects.resetCircuitBreaker) {
      existingRuntime?.llmCircuitBreaker?.reset();
    }

    this.clearSessionAndLock(session.userId, session);
    const nextRuntime = await this.channelManager.upsertDynamicChannel(updated);
    if (effects.resetHealth && nextRuntime && nextRuntime !== existingRuntime) {
      nextRuntime.resetHealthError();
    }
    if (effects.resetCircuitBreaker && nextRuntime && nextRuntime !== existingRuntime) {
      nextRuntime.llmCircuitBreaker?.reset();
    }

    const lines = [
      `**✅ 频道 \`${channelId}\` 配置已更新并热生效**`,
      ...(safePatch.useSharedPubgPool
        ? ['- PUBG Key：`共享 PUBG Key 池`']
        : safePatch.useDefaultPubgKey
          ? ['- PUBG Key：`复用宿主机默认 Key`']
          : pubgKeyPlaintext
            ? [`- PUBG Key：\`${formatMaskedSecretSummary(pubgKeyPlaintext)}\``]
            : []),
      ...(safePatch.sizeTier !== undefined
        ? [`- 频道规模：${formatSizeTierLabel(updated.sizeTier)}`]
        : []),
      ...(safePatch.dailySummaryEnabled !== undefined
        ? [`- 自动日报：${updated.dailySummaryEnabled ? '已开启' : '已关闭'}`]
        : []),
      ...(safePatch.pollIntervalSec !== undefined
        ? [
            `- 轮询策略：${formatPollPolicyLabel(updated.pollIntervalSec, updated.pollSchedule ?? [])}`,
          ]
        : []),
      ...(safePatch.monthlySummaryEnabled !== undefined
        ? [`- 月度战报：${updated.monthlySummaryEnabled ? '已开启' : '已关闭'}`]
        : []),
      ...(safePatch.adviceMode !== undefined
        ? [
            `- AI 复盘：${formatAdviceModeSummary(updated)}${llmKeyPlaintext ? `（Key: \`${formatMaskedSecretSummary(llmKeyPlaintext)}\`）` : ''}`,
          ]
        : []),
    ];
    await this.sendDmTextSafely(chatCode, lines.join('\n'));
  }

  private async sendInviteCodeStepCard(session: WizardSession, prefix?: string): Promise<void> {
    const body = [
      ...(prefix ? [prefix, ''] : []),
      '本机器人已开启邀请码准入。请直接在此私聊窗口回复**邀请码**（不区分大小写，激活成功时才会扣减次数，中途取消不浪费额度）：',
    ].join('\n');
    const card = buildCardMessageJson('步骤 0：验证邀请码', body, [
      makeButton('取消', buttonValue(session.sessionId, 's0', 'cancel'), 'danger'),
    ]);
    await this.restClient.sendDirectMessage(session.chatCode, card, { type: 10 });
  }

  private async sendPubgKeyStepCard(session: WizardSession): Promise<void> {
    const lines = [
      `目标频道：\`${session.channelId}\`${session.channelName ? `（${escapeKMarkdown(session.channelName)}）` : ''}`,
      session.tier === 'shared_trial' && this.hasSharedPubgPool()
        ? '当前为 `shared_trial` 体验等级：可直接点击「使用共享 PUBG Key 池」，或发送你自己的 **PUBG Developer API Key**（加密落盘，绝不回显）。'
        : '请直接在此私聊窗口发送你的 **PUBG Developer API Key**（仅在内存短暂暂存，探活通过后 AES-256-GCM 加密落盘，绝不回显）。',
    ];
    if (!this.config.hasMasterKey && !(session.tier === 'shared_trial' && this.hasSharedPubgPool())) {
      lines.push('> ⚠️ 提示：宿主机未配置 `CONFIG_MASTER_KEY`，暂不支持录入自定义 Key。');
    }
    const buttons: CardButton[] = [];
    if (session.tier === 'shared_trial' && this.hasSharedPubgPool()) {
      buttons.push(
        makeButton('使用共享 PUBG Key 池', buttonValue(session.sessionId, 's1', 'shared_pool'), 'success'),
      );
    }
    if (this.hasDefaultPubgKey() && session.tier !== 'shared_trial') {
      buttons.push(
        makeButton('复用宿主机默认 Key', buttonValue(session.sessionId, 's1', 'default'), 'primary'),
      );
    }
    buttons.push(makeButton('取消', buttonValue(session.sessionId, 's1', 'cancel'), 'danger'));
    const card = buildCardMessageJson(
      session.mode === 'update' ? '更换 PUBG API Key' : '步骤 1：配置 PUBG API Key',
      lines.join('\n'),
      buttons,
      '严禁在公共频道发送 Key！如需取消请发送 `!pubg cancel`。',
    );
    await this.restClient.sendDirectMessage(session.chatCode, card, { type: 10 });
  }

  private async sendPlatformAndPlayersStepCard(
    session: WizardSession,
    statusNote?: string,
  ): Promise<void> {
    const lines = [
      ...(statusNote ? [statusNote] : []),
      `当前平台：\`${session.pubgPlatform}\``,
      '可点击下方按钮切换平台，然后直接回复初始监控玩家 PUBG ID 列表（空格/逗号/换行分隔），或点击「跳过稍后在群内添加」：',
    ];
    const buttons: CardButton[] = [
      makeButton('steam', buttonValue(session.sessionId, 's2', 'steam'), session.pubgPlatform === 'steam' ? 'success' : 'secondary'),
      makeButton('kakao', buttonValue(session.sessionId, 's2', 'kakao'), session.pubgPlatform === 'kakao' ? 'success' : 'secondary'),
      makeButton('xbox', buttonValue(session.sessionId, 's2', 'xbox'), session.pubgPlatform === 'xbox' ? 'success' : 'secondary'),
      makeButton('psn', buttonValue(session.sessionId, 's2', 'psn'), session.pubgPlatform === 'psn' ? 'success' : 'secondary'),
      makeButton('跳过稍后添加', buttonValue(session.sessionId, 's2', 'skip'), 'primary'),
      makeButton('取消', buttonValue(session.sessionId, 's2', 'cancel'), 'danger'),
    ];
    const card = buildCardMessageJson('步骤 2：选择平台与初始玩家', lines.join('\n'), buttons);
    await this.restClient.sendDirectMessage(session.chatCode, card, { type: 10 });
  }

  private async sendSizeTierStepCard(session: WizardSession): Promise<void> {
    const lines =
      session.mode === 'update'
        ? [
            `当前频道规模：**${formatSizeTierLabel(session.sizeTier)}**（\`${session.sizeTier}\`）`,
            '- **小型熟人频道 (<= 10人)**：新 `!pubg bind` 默认开启自动监控',
            '- **中大型社区频道 (> 10人)**：新 `!pubg bind` 仅绑定自查，打团靠 `!pubg start` 临时激活',
            '> 修改规模**不会**悄悄覆盖已有自动日报开关或老玩家的 `auto_watch` 设置。',
            '请点击下方按钮，或直接回复预计常用人数（正整数，<= 10 归为 small，> 10 归为 large）：',
          ]
        : [
            '请选择本频道的预计规模（也可直接回复正整数人数，`<= 10` 为 small、`> 10` 为 large）：',
            '- **小型熟人频道 (<= 10人)**：默认开启自动日报；`!pubg bind` 自动开启 `auto_watch`',
            '- **中大型社区频道 (> 10人)**：默认关闭自动日报（随时可用 `!pubg today` 手动查）；`!pubg bind` 默认仅绑定自查，打团用 `!pubg start` 临时激活',
          ];
    const buttons: CardButton[] = [
      makeButton('小型熟人频道 (<= 10人)', buttonValue(session.sessionId, 'sz', 'small'), 'primary'),
      makeButton('中大型社区频道 (> 10人)', buttonValue(session.sessionId, 'sz', 'large'), 'info'),
      makeButton('取消', buttonValue(session.sessionId, 'sz', 'cancel'), 'danger'),
    ];
    const card = buildCardMessageJson(
      session.mode === 'update' ? '修改频道规模' : '步骤 3：选择频道规模',
      lines.join('\n'),
      buttons,
    );
    await this.restClient.sendDirectMessage(session.chatCode, card, { type: 10 });
  }

  private async sendPollPolicyStepCard(session: WizardSession): Promise<void> {
    const minPoll = this.getEffectiveMinPollSec(session.tier);
    const buttons: CardButton[] = [
      makeButton('智能分时段计划表（推荐）', buttonValue(session.sessionId, 's3', 'smart'), 'primary'),
    ];
    if (session.tier !== 'shared_trial') {
      buttons.push(makeButton('固定 2 分钟', buttonValue(session.sessionId, 's3', '120'), 'secondary'));
    }
    buttons.push(
      makeButton('固定 5 分钟', buttonValue(session.sessionId, 's3', '300'), 'secondary'),
      makeButton('取消', buttonValue(session.sessionId, 's3', 'cancel'), 'danger'),
    );
    const card = buildCardMessageJson(
      session.mode === 'update' ? '修改轮询策略' : '步骤 4：选择查询频率',
      [
        '请选择该频道的自动轮询策略：',
        `- **智能分时段计划表**：高峰高频、深夜低频，节省 API 配额`,
        `- **固定间隔**：也可直接回复自定义整数秒数（须 >= \`${minPoll}\` 秒，自动关闭计划表）`,
        ...(session.tier === 'shared_trial'
          ? ['- `shared_trial` 体验版常态轮询间隔最低 `300` 秒（`!pubg start` 期间临时高频）']
          : []),
      ].join('\n'),
      buttons,
    );
    await this.restClient.sendDirectMessage(session.chatCode, card, { type: 10 });
  }

  private async sendLlmConfigStepCard(session: WizardSession): Promise<void> {
    const buttons: CardButton[] = [
      makeButton('内置免费规则引擎（推荐）', buttonValue(session.sessionId, 's4', 'rules'), 'primary'),
      makeButton('关闭复盘', buttonValue(session.sessionId, 's4', 'off'), 'secondary'),
      makeButton('配置自定义 OpenAI 兼容中转站', buttonValue(session.sessionId, 's4', 'custom'), 'info'),
    ];
    if (this.hasDefaultLlm() && session.tier !== 'shared_trial') {
      buttons.push(
        makeButton('复用宿主机默认 AI', buttonValue(session.sessionId, 's4', 'default'), 'success'),
      );
    }
    buttons.push(makeButton('取消', buttonValue(session.sessionId, 's4', 'cancel'), 'danger'));

    const card = buildCardMessageJson(
      session.mode === 'update' ? '修改 AI 复盘配置' : '步骤 5：配置 AI 复盘模式',
      '请选择单局与每日战况的复盘点评方式（自定义中转站强制公网 HTTPS 并禁内网 SSRF，外部频道不支持自定义系统提示词）：',
      buttons,
    );
    await this.restClient.sendDirectMessage(session.chatCode, card, { type: 10 });
  }

  private async sendConfigMenuCard(
    session: WizardSession,
    record: DynamicChannelRecord,
    role: ChannelGovernanceRole,
  ): Promise<void> {
    const paused = new MatchStore(this.db, record.channelId, this.nowMs).isAutoPushPaused();
    const keyDesc = record.useSharedPubgPool
      ? '`共享 PUBG Key 池`'
      : record.useDefaultPubgKey
        ? '`复用宿主机默认 Key`'
        : record.pubgApiKey
          ? `\`${formatMaskedSecretSummary(record.pubgApiKey)}\``
          : '`未配置`';
    const lines = [
      `- 频道：\`${record.channelId}\`${record.channelName ? `（${escapeKMarkdown(record.channelName)}）` : ''}`,
      `- 运行状态：${record.enabled ? (paused ? '已暂停自动推送' : '运行中') : '已停用'}`,
      `- 规模与等级：${formatSizeTierLabel(record.sizeTier)} · \`${record.tier}\`（自动关注上限 ${record.maxAutoWatch}）`,
      `- PUBG Key：${keyDesc}`,
      `- 轮询策略：${formatPollPolicyLabel(record.pollIntervalSec, record.pollSchedule ?? [])}`,
      `- 自动日报：${record.dailySummaryEnabled ? '已开启' : '已关闭'}`,
      `- 月度战报：${record.monthlySummaryEnabled ? '已开启（每月 1 日推送）' : '已关闭'}`,
      `- AI 复盘：${formatAdviceModeSummary(record)}`,
      `- 管理员数：${record.adminKookIds.length} 人（所有者：\`${record.ownerKookId}\`）`,
    ];

    const buttons: CardButton[] = [
      makeButton('更换 PUBG Key', buttonValue(session.sessionId, 'cm', 'pubg'), 'primary'),
      makeButton('修改频道规模', buttonValue(session.sessionId, 'cm', 'size'), 'secondary'),
      makeButton('修改轮询策略', buttonValue(session.sessionId, 'cm', 'poll'), 'secondary'),
      makeButton('配置 AI', buttonValue(session.sessionId, 'cm', 'llm'), 'info'),
      makeButton(
        record.monthlySummaryEnabled ? '关闭月度战报' : '开启月度战报',
        buttonValue(session.sessionId, 'cm', record.monthlySummaryEnabled ? 'monthly_off' : 'monthly_on'),
        record.monthlySummaryEnabled ? 'secondary' : 'success',
      ),
      makeButton(
        paused ? '恢复自动推送' : '暂停自动推送',
        buttonValue(session.sessionId, 'cm', paused ? 'resume' : 'pause'),
        paused ? 'success' : 'warning',
      ),
    ];

    if (role === 'high') {
      buttons.push(
        makeButton('管理协管', buttonValue(session.sessionId, 'cm', 'admins'), 'secondary'),
        makeButton(
          record.enabled ? '停用频道' : '启用频道',
          buttonValue(session.sessionId, 'cm', record.enabled ? 'disable' : 'enable'),
          record.enabled ? 'warning' : 'success',
        ),
        makeButton('删除频道', buttonValue(session.sessionId, 'cm', 'del'), 'danger'),
      );
    }
    buttons.push(makeButton('关闭', buttonValue(session.sessionId, 'cm', 'cancel'), 'secondary'));

    const card = buildCardMessageJson('⚙️ 频道配置管理', lines.join('\n'), buttons);
    await this.restClient.sendDirectMessage(session.chatCode, card, { type: 10 });
  }

  private async sendConfigAdminsCard(
    session: WizardSession,
    record: DynamicChannelRecord,
    notice?: string,
  ): Promise<void> {
    const lines = [
      ...(notice ? [notice, ''] : []),
      `当前管理员列表（所有者 \`${record.ownerKookId}\` 不可移除，列表不可为空）：`,
      ...record.adminKookIds.map((id) =>
        id === record.ownerKookId ? `- \`${id}\`（所有者·不可移除）` : `- \`${id}\`（协管员）`,
      ),
    ];
    const buttons: CardButton[] = [
      makeButton('添加协管员', buttonValue(session.sessionId, 'ca', 'add'), 'primary'),
    ];
    for (const id of record.adminKookIds) {
      if (id !== record.ownerKookId) {
        buttons.push(
          makeButton(`移除 ${id.slice(-4)}`, buttonValue(session.sessionId, 'ca', `rm:${id}`), 'danger'),
        );
      }
    }
    buttons.push(
      makeButton('返回', buttonValue(session.sessionId, 'ca', 'back'), 'secondary'),
      makeButton('关闭', buttonValue(session.sessionId, 'ca', 'cancel'), 'info'),
    );

    const card = buildCardMessageJson('👥 管理频道协管员', lines.join('\n'), buttons);
    await this.restClient.sendDirectMessage(session.chatCode, card, { type: 10 });
  }

  private createBaseSession(params: {
    sessionId: string;
    userId: string;
    chatCode: string;
    mode: WizardSession['mode'];
    channelId: string;
    guildId: string;
    channelName?: string;
    step: WizardStep;
    expiresAtMs: number;
  }): WizardSession {
    const initialTier: ChannelTier = this.config.defaults.tier ?? DEFAULT_CHANNEL_TIER;
    const initialSizeTier: ChannelSizeTier =
      this.config.defaults.sizeTier ?? DEFAULT_CHANNEL_SIZE_TIER;
    const minPoll = this.getEffectiveMinPollSec(initialTier);
    return {
      sessionId: params.sessionId,
      userId: params.userId,
      chatCode: params.chatCode,
      mode: params.mode,
      channelId: params.channelId,
      guildId: params.guildId,
      ...(params.channelName !== undefined ? { channelName: params.channelName } : {}),
      step: params.step,
      expiresAtMs: params.expiresAtMs,
      tier: initialTier,
      sizeTier: initialSizeTier,
      dailySummaryEnabled: initialSizeTier === 'small',
      useSharedPubgPool: false,
      useDefaultPubgKey: false,
      pubgRateLimitRpm: this.config.defaults.pubgRateLimitRpm,
      pubgPlatform: this.config.defaults.pubgPlatform,
      initialPlayers: [],
      pollIntervalSec: Math.max(minPoll, this.config.defaults.pollIntervalSec),
      pollSchedule: this.getDefaultSmartSchedule(minPoll),
      adviceMode: 'rules',
      useDefaultLlm: false,
      llmStyle: 'balanced',
    };
  }

  private getEffectiveMinPollSec(tier: ChannelTier): number {
    return tier === 'shared_trial'
      ? Math.max(300, this.config.minPollIntervalSec)
      : this.config.minPollIntervalSec;
  }

  private getDefaultSmartSchedule(minPollSec = this.config.minPollIntervalSec): PollScheduleEntry[] {
    const source =
      this.config.defaults.pollSchedule.length > 0
        ? this.config.defaults.pollSchedule
        : DEFAULT_SMART_POLL_SCHEDULE;
    return source.map((entry) => ({
      ...entry,
      intervalSec: Math.max(minPollSec, entry.intervalSec),
    }));
  }

  private hasSharedPubgPool(): boolean {
    return this.config.sharedPubgPoolAvailable === true || this.sharedPubgPoolClient !== undefined;
  }

  private hasDefaultPubgKey(): boolean {
    return (
      this.config.dynamicAllowDefaultPubgKey &&
      typeof this.config.defaultPubgApiKey === 'string' &&
      this.config.defaultPubgApiKey.trim().length > 0
    );
  }

  private hasDefaultLlm(): boolean {
    return (
      this.config.dynamicAllowDefaultLlm &&
      Boolean(
        this.config.defaultLlm?.baseUrl.trim() &&
          this.config.defaultLlm?.apiKey.trim() &&
          this.config.defaultLlm?.model.trim(),
      )
    );
  }

  private isSuperAdmin(userId: string): boolean {
    return this.config.superAdminKookIds.includes(userId);
  }

  private hydrateSessionFromRecord(session: WizardSession, record: DynamicChannelRecord): void {
    session.tier = record.tier;
    session.sizeTier = record.sizeTier;
    session.dailySummaryEnabled = record.dailySummaryEnabled;
    session.useSharedPubgPool = record.useSharedPubgPool;
    session.pubgPlatform = record.pubgPlatform;
    session.pubgRateLimitRpm = record.pubgRateLimitRpm;
    session.pollIntervalSec = record.pollIntervalSec;
    session.pollSchedule = record.pollSchedule ?? [];
    session.adviceMode = record.adviceMode;
    session.useDefaultPubgKey = record.useDefaultPubgKey;
    session.useDefaultLlm = record.useDefaultLlm;
    session.llmStyle = record.llmStyle;
  }

  private needsInviteCode(userId: string, mode: 'create' | 'update'): boolean {
    const required = this.isInviteCodeRequired?.() ?? this.config.inviteCodeRequired;
    return mode === 'create' && required && !this.isSuperAdmin(userId);
  }

  private async resolveChannelGovernanceRole(
    record: DynamicChannelRecord,
    userId: string,
  ): Promise<ChannelGovernanceRole> {
    if (this.isSuperAdmin(userId) || record.ownerKookId === userId) {
      return 'high';
    }
    try {
      const guild = await this.restClient.getGuildView(record.guildId);
      if (guild.userId === userId) {
        return 'high';
      }
    } catch (err) {
      this.logger.debug(
        {
          guildId: record.guildId,
          channelId: record.channelId,
          err: sanitizeErrorText(err instanceof Error ? err.message : String(err), []),
        },
        'Could not query guild owner during governance check; falling back to stored admin list',
      );
    }
    if (record.adminKookIds.includes(userId)) {
      return 'routine';
    }
    return 'none';
  }

  private touchSession(session: WizardSession): void {
    const expiresAtMs = this.nowMs() + this.sessionTtlMs;
    session.expiresAtMs = expiresAtMs;
    if (session.channelId) {
      const lock = this.activeChannelLocks.get(session.channelId);
      if (lock && lock.sessionId === session.sessionId) {
        lock.expiresAtMs = expiresAtMs;
      }
    }
  }

  private releaseUserPreviousSession(userId: string): void {
    const existing = this.sessions.get(userId);
    if (existing) {
      this.clearSessionAndLock(userId, existing);
    }
  }

  private clearSessionAndLock(userId: string, session: WizardSession): void {
    wipeSessionSecrets(session);
    if (this.sessions.get(userId)?.sessionId === session.sessionId) {
      this.sessions.delete(userId);
    }
    this.releaseLockIfOwned(session.channelId, session.sessionId);
  }

  private releaseLockIfOwned(channelId: string, sessionId: string): void {
    if (!channelId) {
      return;
    }
    const lock = this.activeChannelLocks.get(channelId);
    if (lock && lock.sessionId === sessionId) {
      this.activeChannelLocks.delete(channelId);
    }
  }

  private async resolveChatCodeForUser(
    userId: string,
    extraChatCode?: string,
  ): Promise<string | null> {
    if (extraChatCode) {
      return extraChatCode;
    }
    try {
      const chat = await this.restClient.createUserChat(userId);
      return chat.isTargetBlocked ? null : chat.chatCode;
    } catch {
      return null;
    }
  }

  private async notifyUserByDmSafely(userId: string, text: string): Promise<void> {
    const chatCode = await this.resolveChatCodeForUser(userId);
    if (chatCode) {
      await this.sendDmTextSafely(chatCode, text);
    }
  }

  private async sendDmTextSafely(chatCode: string, text: string): Promise<void> {
    try {
      await this.restClient.sendDirectMessage(chatCode, text, { type: 9 });
    } catch (err) {
      this.logger.warn(
        { err: sanitizeErrorText(err instanceof Error ? err.message : String(err), []) },
        'Failed to send wizard direct message',
      );
    }
  }

  private async sendChannelTempSafely(
    channelId: string,
    tempTargetId: string,
    content: string,
  ): Promise<void> {
    try {
      await this.restClient.sendChannelMessage(channelId, content, { tempTargetId });
    } catch (err) {
      this.logger.warn(
        {
          channelId,
          tempTargetId,
          err: sanitizeErrorText(err instanceof Error ? err.message : String(err), []),
        },
        'Failed to send temp channel message',
      );
    }
  }
}
