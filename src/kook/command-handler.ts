import type { LlmCircuitBreakerState } from '../advice/llm-circuit-breaker.js';
import {
  DEFAULT_CHANNEL_SIZE_TIER,
  DEFAULT_CHANNEL_TIER,
  DEFAULT_DAILY_MSG_CAP,
  defaultMaxAutoWatchForTier,
  type ChannelSizeTier,
  type ChannelSource,
  type ChannelTier,
} from '../config/channels-config.js';
import type { AppConfig, LlmScope, LlmStyle } from '../config/env.js';
import type {
  DailySummaryService,
  PushDailySummaryOptions,
} from '../pipeline/daily-summary.js';
import type { MatchProcessor } from '../pipeline/match-processor.js';
import {
  isValidYearMonth,
  type MonthlySummaryService,
  type PushMonthlySummaryOptions,
} from '../pipeline/monthly-summary.js';
import { formatIntervalChinese } from '../pipeline/poll-schedule.js';
import type {
  ActivateFastPollingResult,
  MatchPoller,
  PollScheduleStatus,
} from '../pipeline/poller.js';
import {
  PubgApiError,
  PubgNotFoundError,
  type PubgApiHealthResult,
  type PubgClient,
} from '../pubg/client.js';
import type { PubgPlatform, PubgPlayerSummary } from '../pubg/types.js';
import { getGamingDateKey } from '../storage/daily-stats-store.js';
import type { LlmSettingsStore } from '../storage/llm-settings-store.js';
import type { MatchStore } from '../storage/match-store.js';
import type { RosterStore, TrackedPlayer } from '../storage/roster-store.js';
import type { UserBindingStore } from '../storage/user-binding-store.js';
import { formatDisplayVersion } from '../version/version.js';
import type { GuildLifecycleService } from './guild-lifecycle.js';
import { extractTargetUserAndArgs, sanitizeDisplayName } from './mention-parser.js';
import type {
  ChannelHealthSnapshot,
  ChannelHealthStatus,
  ChannelManagerLike,
  ChannelRuntimeLike,
  GlobalHealthChannelSummary,
  GlobalHealthSummary,
  OnboardingWizard,
} from './onboarding-wizard.js';
import type { KookQuotaGuard } from './quota-guard.js';
import {
  KookApiError,
  type KookRestClient,
  type SendChannelMessageOptions,
} from './rest-client.js';
import {
  extractGuildLifecycleEvent,
  type KookEventPayload,
  type LoggerLike,
} from './ws-client.js';

export type {
  ChannelHealthSnapshot,
  ChannelHealthStatus,
  ChannelManagerLike,
  ChannelRuntimeLike,
  GlobalHealthChannelSummary,
  GlobalHealthSummary,
};

export type KookCommandHandlerConfig = Pick<
  AppConfig,
  'kookChannelId' | 'pubgPlatform' | 'adminKookIds' | 'interactionMode' | 'adviceMode'
> & {
  timezone?: string;
  source?: ChannelSource;
  tier?: ChannelTier;
  sizeTier?: ChannelSizeTier;
  maxAutoWatch?: number;
  dailyMsgCap?: number;
  monthlySummaryEnabled?: boolean;
  superAdminKookIds?: readonly string[];
  pubgKeyFingerprint?: string;
  getLlmCircuitState?: () => LlmCircuitBreakerState | undefined;
  getActiveGroupCount?: () => number | undefined;
  resetHealthError?: () => void;
  llm?: {
    model: string;
    scope: LlmScope;
    style: LlmStyle;
  };
};

export type CommandUserBindingStoreLike = Pick<
  UserBindingStore,
  'upsert' | 'getByKookUserId' | 'deleteByKookUserId'
> &
  Partial<Pick<UserBindingStore, 'findByPubgName'>>;

export type CommandQuotaGuardLike = Pick<
  KookQuotaGuard,
  'checkAndRecordHeavyCommandCooldown'
> &
  Partial<Pick<KookQuotaGuard, 'getSnapshot'>> & {
    getChannelUsedToday?: (channelId: string) => number;
  };

export interface KookCommandHandlerOptions {
  rosterStore: Pick<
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
  matchStore: Pick<MatchStore, 'isAutoPushPaused' | 'setAutoPushPaused' | 'getStats'>;
  userBindingStore?: CommandUserBindingStoreLike;
  llmSettingsStore?: Pick<
    LlmSettingsStore,
    'getEffectiveSettings' | 'setScopeOverride' | 'setStyleOverride' | 'clearOverrides'
  >;
  pubgClient: Pick<PubgClient, 'fetchPlayersByNames' | 'fetchPlayersByIds'> & {
    checkApiStatus?: (timeoutMs?: number) => Promise<PubgApiHealthResult>;
  };
  kookClient: Pick<KookRestClient, 'sendChannelMessage'> & {
    deleteChannelMessage?: (msgId: string) => Promise<void>;
  };
  matchProcessor: Pick<MatchProcessor, 'processMatch'>;
  dailySummaryService?: Pick<DailySummaryService, 'pushDailySummary'> &
    Partial<Pick<DailySummaryService, 'getActiveGroupCount'>>;
  monthlySummaryService?: Pick<MonthlySummaryService, 'pushMonthlySummary'> &
    Partial<Pick<MonthlySummaryService, 'getLastSentStatus'>>;
  monthlySummaryEnabled?: boolean;
  poller: Pick<MatchPoller, 'bootstrapPlayerMatches'> & {
    getScheduleStatus?: () => PollScheduleStatus;
    activateFastPolling?: () => ActivateFastPollingResult;
  };
  config: KookCommandHandlerConfig;
  botUserId?: string | null;
  quotaGuard?: CommandQuotaGuardLike;
  onCommandActivity?: (channelId: string) => void;
  wakeChannelIfHibernated?: (channelId: string) => Promise<unknown>;
  handleClaimDm?: (authorId: string, guildId: string) => Promise<{ ok: boolean; message: string }>;
  logger?: LoggerLike;
  startedAtMs?: () => number | null;
  nowMs?: () => number;
  appVersion?: string;
  isUserAwaitingKey?: (userId: string) => boolean;
}

export interface MultiChannelCommandRouterOptions {
  channelManager: ChannelManagerLike;
  restClient: Pick<KookRestClient, 'sendChannelMessage' | 'deleteChannelMessage'> &
    Partial<Pick<KookRestClient, 'createUserChat' | 'sendDirectMessage'>>;
  onboardingWizard?: Pick<
    OnboardingWizard,
    | 'handleGuildJoined'
    | 'handleSetupCommand'
    | 'handleDirectMessage'
    | 'handleButtonClick'
    | 'handleAdminCommand'
    | 'isUserAwaitingKey'
  >;
  guildLifecycleService?: Pick<
    GuildLifecycleService,
    'handleSelfJoinedGuild' | 'handleSelfExitedGuild' | 'handleDeletedChannel' | 'handleClaimCommand'
  >;
  userBindingStore?: CommandUserBindingStoreLike;
  botUserId?: string | null;
  quotaGuard?: CommandQuotaGuardLike;
  onCommandActivity?: (channelId: string) => void;
  wakeChannelIfHibernated?: (channelId: string) => Promise<unknown>;
  handleClaimDm?: (authorId: string, guildId: string) => Promise<{ ok: boolean; message: string }>;
  superAdminKookIds?: readonly string[];
  logger?: LoggerLike;
  startedAtMs?: () => number | null;
  nowMs?: () => number;
  appVersion?: string;
}

export type KeyLeakDetectionReason = 'pubg_key_subcommand' | 'pubg_secret_token' | 'wizard_bare_secret';

export const PUBLIC_KEY_LEAK_WARNING =
  '⚠️ **安全警告**：请勿在公共频道发送 API Key！请立即前往对应平台**吊销并轮换**刚刚暴露的密钥，配置请在与我的**私聊窗口**内完成。';

const KEY_LIKE_SUBCOMMAND_RE = /^(?:set-key|setkey|apikey|key)$/i;
const JWT_TOKEN_RE = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/;
const SK_TOKEN_RE = /\bsk-[A-Za-z0-9_-]{16,}/;

export function detectPublicKeyLeak(
  content: string,
  isUserAwaitingKey: boolean,
): KeyLeakDetectionReason | null {
  const hasSecretToken = JWT_TOKEN_RE.test(content) || SK_TOKEN_RE.test(content);
  const parsed = parseCommand(content);
  if (parsed) {
    if (KEY_LIKE_SUBCOMMAND_RE.test(parsed.subcommand)) {
      return 'pubg_key_subcommand';
    }
    if (hasSecretToken) {
      return 'pubg_secret_token';
    }
  }
  if (isUserAwaitingKey && hasSecretToken) {
    return 'wizard_bare_secret';
  }
  return null;
}

interface ParsedCommand {
  subcommand: string;
  argsRaw: string;
}

const DEFAULT_TIMEZONE = 'Asia/Shanghai';

const NOOP_LOGGER: LoggerLike = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

const LLM_SCOPE_LABELS: Record<LlmScope, string> = {
  both: '每局 + 每日',
  match: '仅每局点评',
  daily: '仅每日点评',
};

const LLM_STYLE_LABELS: Record<LlmStyle, string> = {
  tactical: '专业战术',
  balanced: '平衡风格',
  roast: '开黑互损',
};

const LLM_SCOPE_ALIASES: Readonly<Record<string, LlmScope>> = {
  both: 'both',
  all: 'both',
  全部: 'both',
  全部点评: 'both',
  '每局+每日': 'both',
  双开: 'both',
  match: 'match',
  single: 'match',
  每局: 'match',
  单局: 'match',
  每局点评: 'match',
  单局点评: 'match',
  daily: 'daily',
  today: 'daily',
  每日: 'daily',
  日汇总: 'daily',
  今日: 'daily',
  每日点评: 'daily',
  今日战况: 'daily',
};

const LLM_STYLE_ALIASES: Readonly<Record<string, LlmStyle>> = {
  tactical: 'tactical',
  pro: 'tactical',
  专业: 'tactical',
  战术: 'tactical',
  专业战术: 'tactical',
  balanced: 'balanced',
  normal: 'balanced',
  default: 'balanced',
  平衡: 'balanced',
  平衡风格: 'balanced',
  均衡: 'balanced',
  roast: 'roast',
  fun: 'roast',
  banter: 'roast',
  互损: 'roast',
  开黑互损: 'roast',
  锐评: 'roast',
  吐槽: 'roast',
};

function parseLlmScope(value: string): LlmScope | null {
  const key = value.trim().toLowerCase();
  return Object.hasOwn(LLM_SCOPE_ALIASES, key) ? LLM_SCOPE_ALIASES[key]! : null;
}

function parseLlmStyle(value: string): LlmStyle | null {
  const key = value.trim().toLowerCase();
  return Object.hasOwn(LLM_STYLE_ALIASES, key) ? LLM_STYLE_ALIASES[key]! : null;
}

function formatLlmSourceLabel(source: 'override' | 'env'): string {
  return source === 'override' ? '热切换' : '默认配置';
}

function buildAiUsageLines(): string[] {
  return [
    '- `!pubg ai` / `!pubg ai status`：查看当前 AI 配置与生效来源',
    '- `!pubg ai scope <both|match|daily>`：切换点评范围（支持 `全部`/`每局`/`每日`，可简写 `!pubg ai 每日`）',
    '- `!pubg ai style <tactical|balanced|roast>`：切换点评风格（支持 `专业战术`/`平衡风格`/`开黑互损`，可简写 `!pubg ai 互损`）',
    '- `!pubg ai reset`：恢复为 `.env` 默认范围与风格',
  ];
}

function parseCommand(content: string): ParsedCommand | null {
  const trimmed = content.trim();
  const prefixMatch = /^!pubg(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (!prefixMatch) {
    return null;
  }

  const rest = (prefixMatch[1] ?? '').trim();
  if (rest.length === 0) {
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

function parseNameAndAlias(argsRaw: string): { pubgName: string; alias?: string } | null {
  const trimmed = argsRaw.trim();
  if (trimmed.length === 0) {
    return null;
  }

  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) {
    return null;
  }

  const pubgName = match[1]!;
  const rawAlias = (match[2] ?? '').replace(/\s+/g, ' ').trim();
  return rawAlias.length > 0 ? { pubgName, alias: rawAlias } : { pubgName };
}

function parseFirstToken(argsRaw: string): string | null {
  const trimmed = argsRaw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const match = /^(\S+)/.exec(trimmed);
  return match ? match[1]! : null;
}

function findSummaryByName(
  summaries: PubgPlayerSummary[],
  targetName: string,
): PubgPlayerSummary | null {
  const lower = targetName.toLowerCase();
  return summaries.find((s) => s.name.toLowerCase() === lower) ?? summaries[0] ?? null;
}

function findSummaryByAccountId(
  summaries: PubgPlayerSummary[],
  accountId: string,
): PubgPlayerSummary | null {
  return summaries.find((s) => s.accountId === accountId) ?? null;
}

function escapeKMarkdown(text: string): string {
  return text.replace(/[\\*~`[\]()>]/g, '\\$&');
}

function formatAliasSuffix(displayName: string | null | undefined): string {
  const trimmed = displayName?.trim();
  return trimmed ? `（备注：${escapeKMarkdown(trimmed)}）` : '';
}

export function formatTimestamp(iso: string, timezone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }

  try {
    const formatter = new Intl.DateTimeFormat('zh-CN', {
      timeZone: timezone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    const parts = formatter.formatToParts(date);
    const year = parts.find((p) => p.type === 'year')?.value;
    const month = parts.find((p) => p.type === 'month')?.value;
    const day = parts.find((p) => p.type === 'day')?.value;
    const rawHour = parts.find((p) => p.type === 'hour')?.value;
    const minute = parts.find((p) => p.type === 'minute')?.value;
    const second = parts.find((p) => p.type === 'second')?.value;

    if (year && month && day && rawHour && minute && second) {
      const hour = rawHour === '24' ? '00' : rawHour;
      return `${year}-${month}-${day} ${hour}:${minute}:${second}`;
    }
    return formatter.format(date);
  } catch {
    return iso;
  }
}

export function formatUptimeChinese(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  const days = Math.floor(totalSec / 86_400);
  const hours = Math.floor((totalSec % 86_400) / 3_600);
  const minutes = Math.floor((totalSec % 3_600) / 60);
  const seconds = totalSec % 60;

  if (days > 0) {
    return `${days} 天 ${hours} 小时 ${minutes} 分 ${seconds} 秒`;
  }
  if (hours > 0) {
    return `${hours} 小时 ${minutes} 分 ${seconds} 秒`;
  }
  if (minutes > 0) {
    return `${minutes} 分 ${seconds} 秒`;
  }
  return `${seconds} 秒`;
}

export function formatScheduleStatusSummary(status: PollScheduleStatus): string {
  const currentText = formatIntervalChinese(status.currentIntervalSec);
  if (status.mode === 'active_boost') {
    const remainMins = Math.max(1, Math.ceil((status.boostRemainingSec ?? 60) / 60));
    const scheduledText = formatIntervalChinese(
      status.scheduledIntervalSec ?? status.currentIntervalSec,
    );
    return `\`${currentText}\`（🔥 对局活跃加速，约 ${remainMins} 分钟后恢复计划 \`${scheduledText}\`）`;
  }
  if (status.mode === 'scheduled') {
    const cronText = status.activeCron ? `\`${status.activeCron}\`` : '计划表';
    const fastText = formatIntervalChinese(status.fastIntervalSec);
    return `\`${currentText}\`（定时计划 ${cronText}，完局加速 \`${fastText}\` / 空闲 ${status.activeIdleMinutes} 分钟恢复）`;
  }
  return `\`${currentText}\`（固定间隔）`;
}

function formatUserFacingError(err: unknown): string {
  if (err instanceof PubgApiError) {
    return `指令执行失败：PUBG API 请求异常（HTTP ${err.status}），请稍后重试。`;
  }
  if (err instanceof PubgNotFoundError) {
    return '指令执行失败：未找到对应的 PUBG 数据。';
  }
  if (err instanceof KookApiError) {
    return '指令执行失败：KOOK 接口请求异常，请稍后重试。';
  }
  return '指令执行失败：内部处理出现异常，请稍后重试。';
}

const MAX_TEMP_WATCH_SLOTS = 10;
const DEFAULT_TEMP_WATCH_DURATION_MINUTES = 26;

interface ResolvedBoundIdentity {
  source: 'channel' | 'global';
  accountId: string;
  pubgName: string;
  platform: PubgPlatform;
  displayName: string | null;
  channelPlayer: TrackedPlayer | null;
}

export class KookCommandHandler {
  private readonly rosterStore: KookCommandHandlerOptions['rosterStore'];
  private readonly matchStore: KookCommandHandlerOptions['matchStore'];
  private readonly userBindingStore?: CommandUserBindingStoreLike;
  private readonly llmSettingsStore?: KookCommandHandlerOptions['llmSettingsStore'];
  private readonly pubgClient: KookCommandHandlerOptions['pubgClient'];
  private readonly kookClient: KookCommandHandlerOptions['kookClient'];
  private readonly matchProcessor: KookCommandHandlerOptions['matchProcessor'];
  private readonly dailySummaryService?: KookCommandHandlerOptions['dailySummaryService'];
  private readonly monthlySummaryService?: KookCommandHandlerOptions['monthlySummaryService'];
  private readonly monthlySummaryEnabled: boolean;
  private readonly poller: KookCommandHandlerOptions['poller'];
  private readonly config: KookCommandHandlerConfig;
  private readonly botUserId?: string | null;
  private readonly quotaGuard?: CommandQuotaGuardLike;
  private readonly onCommandActivity?: (channelId: string) => void;
  private readonly logger: LoggerLike;
  private readonly nowMs: () => number;
  private readonly startedAtMs: () => number | null;
  private readonly fallbackStartedAtMs: number;
  private readonly appVersion?: string;
  private readonly isUserAwaitingKey?: (userId: string) => boolean;

  constructor(options: KookCommandHandlerOptions) {
    this.rosterStore = options.rosterStore;
    this.matchStore = options.matchStore;
    this.userBindingStore = options.userBindingStore;
    this.llmSettingsStore = options.llmSettingsStore;
    this.pubgClient = options.pubgClient;
    this.kookClient = options.kookClient;
    this.matchProcessor = options.matchProcessor;
    this.dailySummaryService = options.dailySummaryService;
    this.monthlySummaryService = options.monthlySummaryService;
    this.monthlySummaryEnabled =
      options.monthlySummaryEnabled ??
      options.config.monthlySummaryEnabled ??
      Boolean(options.monthlySummaryService);
    this.poller = options.poller;
    this.config = options.config;
    this.botUserId = options.botUserId;
    this.quotaGuard = options.quotaGuard;
    this.onCommandActivity = options.onCommandActivity;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.fallbackStartedAtMs = this.nowMs();
    this.startedAtMs = options.startedAtMs ?? (() => this.fallbackStartedAtMs);
    this.appVersion = options.appVersion;
    this.isUserAwaitingKey = options.isUserAwaitingKey;
  }

  async handleEvent(event: KookEventPayload): Promise<void> {
    if (this.isEligibleGroupMessage(event)) {
      const authorId = event.author_id.trim();
      const leakReason = detectPublicKeyLeak(
        event.content,
        this.isUserAwaitingKey?.(authorId) ?? false,
      );
      if (leakReason !== null) {
        await handlePublicKeyLeak(this.kookClient, event, authorId, leakReason, this.logger);
        return;
      }
    }

    if (!this.shouldHandleEvent(event)) {
      return;
    }

    const parsed = parseCommand(event.content);
    if (!parsed) {
      return;
    }

    const authorId = event.author_id.trim();
    const channelId = this.config.kookChannelId ?? event.target_id;
    try {
      this.onCommandActivity?.(channelId);
    } catch {
      // Activity tracking errors must never interrupt command handling.
    }

    try {
      await this.dispatchCommand(event, authorId, parsed);
    } catch (err) {
      this.logger.error(
        {
          err,
          subcommand: parsed.subcommand,
          authorId,
          msgId: event.msg_id,
        },
        'Failed to handle KOOK !pubg command',
      );
      await this.replySafely(event, formatUserFacingError(err), 'error_reply', 'reply');
    }
  }

  private resolveBoundAccount(kookUserId: string): ResolvedBoundIdentity | null {
    const channelPlayer = this.rosterStore.getByKookUserId
      ? this.rosterStore.getByKookUserId(kookUserId)
      : this.rosterStore.findByKookUserId(kookUserId);
    if (channelPlayer) {
      return {
        source: 'channel',
        accountId: channelPlayer.accountId,
        pubgName: channelPlayer.pubgName,
        platform: channelPlayer.platform,
        displayName: channelPlayer.displayName,
        channelPlayer,
      };
    }

    const globalBinding = this.userBindingStore?.getByKookUserId(kookUserId);
    if (globalBinding) {
      return {
        source: 'global',
        accountId: globalBinding.accountId,
        pubgName: globalBinding.pubgName,
        platform: globalBinding.platform,
        displayName: globalBinding.displayName,
        channelPlayer: null,
      };
    }

    return null;
  }

  private async checkHeavyCommandCooldown(
    event: KookEventPayload,
    authorId: string,
  ): Promise<boolean> {
    if (!this.quotaGuard) {
      return true;
    }
    const channelId = this.config.kookChannelId ?? event.target_id;
    const res = this.quotaGuard.checkAndRecordHeavyCommandCooldown(channelId, authorId);
    if (res.allowed) {
      return true;
    }
    if (res.shouldNotify) {
      await this.replySafely(
        event,
        `查询过于频繁，请在 ${res.retryAfterSec} 秒后再试。`,
        'heavy_cmd_cooldown',
        'temp',
      );
    }
    return false;
  }

  private getEffectiveTier(): ChannelTier {
    return this.config.tier ?? DEFAULT_CHANNEL_TIER;
  }

  private getEffectiveSizeTier(): ChannelSizeTier {
    return this.config.sizeTier ?? DEFAULT_CHANNEL_SIZE_TIER;
  }

  private getEffectiveMaxAutoWatch(): number {
    return this.config.maxAutoWatch ?? defaultMaxAutoWatchForTier(this.getEffectiveTier());
  }

  private getEffectiveDailyMsgCap(): number {
    return this.config.dailyMsgCap ?? DEFAULT_DAILY_MSG_CAP;
  }

  private getAutoWatchCount(players?: TrackedPlayer[]): number {
    if (this.rosterStore.countAutoWatch) {
      return this.rosterStore.countAutoWatch();
    }
    const list = players ?? this.rosterStore.listActive();
    return list.filter((p) => p.autoWatch !== false).length;
  }

  private getActiveTempWatchCount(now: number, players?: TrackedPlayer[]): number {
    if (this.rosterStore.countActiveTempWatch) {
      return this.rosterStore.countActiveTempWatch(now);
    }
    const list = players ?? this.rosterStore.listActive();
    return list.filter(
      (p) =>
        p.autoWatch === false &&
        p.tempWatchExpiresAtMs !== null &&
        p.tempWatchExpiresAtMs > now,
    ).length;
  }

  private isEligibleGroupMessage(event: KookEventPayload): boolean {
    if (event.channel_type !== 'GROUP') {
      return false;
    }
    if (event.extra?.author?.bot === true) {
      return false;
    }
    if (event.type !== 1 && event.type !== 9) {
      return false;
    }
    if (typeof event.author_id !== 'string' || event.author_id.trim().length === 0) {
      return false;
    }
    if (typeof event.content !== 'string') {
      return false;
    }
    return true;
  }

  private shouldHandleEvent(event: KookEventPayload): boolean {
    if (!this.isEligibleGroupMessage(event)) {
      return false;
    }
    if (
      this.config.kookChannelId !== undefined &&
      event.target_id !== this.config.kookChannelId
    ) {
      return false;
    }
    return true;
  }

  private isAdminAllowed(authorId: string): boolean {
    if (this.config.superAdminKookIds?.includes(authorId)) {
      return true;
    }
    if (this.config.adminKookIds.length === 0) {
      return true;
    }
    return this.config.adminKookIds.includes(authorId);
  }

  private async dispatchCommand(
    event: KookEventPayload,
    authorId: string,
    parsed: ParsedCommand,
  ): Promise<void> {
    switch (parsed.subcommand) {
      case 'add':
        await this.handleAdd(event, parsed.argsRaw);
        return;
      case 'bind':
        await this.handleBind(event, authorId, parsed.argsRaw);
        return;
      case 'unbind':
        await this.handleUnbind(event, authorId, parsed.argsRaw);
        return;
      case 'remove':
        await this.handleRemove(event, authorId, parsed.argsRaw);
        return;
      case 'list':
        await this.handleList(event);
        return;
      case 'watch':
        await this.handleWatch(event, authorId, parsed.argsRaw);
        return;
      case 'last':
        await this.handleLast(event, authorId, parsed.argsRaw);
        return;
      case 'today':
        await this.handleToday(event, authorId, parsed.argsRaw);
        return;
      case 'month':
        await this.handleMonth(event, authorId, parsed.argsRaw);
        return;
      case 'start':
        await this.handleStart(event, authorId);
        return;
      case 'pause':
        await this.handlePause(event, authorId);
        return;
      case 'resume':
        await this.handleResume(event, authorId);
        return;
      case 'status':
        await this.handleStatus(event);
        return;
      case 'ai':
      case 'llm':
        await this.handleAi(event, authorId, parsed.argsRaw);
        return;
      case 'help':
        await this.handleHelp(event);
        return;
      default:
        await this.replySafely(
          event,
          `未知指令「${escapeKMarkdown(parsed.subcommand)}」，请使用 \`!pubg help\` 查看可用指令。`,
          'unknown_command',
          'temp',
        );
    }
  }

  private async handleAdd(event: KookEventPayload, argsRaw: string): Promise<void> {
    const parsedArgs = parseNameAndAlias(argsRaw);
    if (!parsedArgs) {
      await this.replySafely(event, '用法：`!pubg add <PUBG_ID> [备注名]`', 'add_usage', 'temp');
      return;
    }

    let safeAlias: string | undefined;
    if (parsedArgs.alias !== undefined) {
      const sanitized = sanitizeDisplayName(parsedArgs.alias, { mode: 'reject' });
      if (!sanitized.ok) {
        await this.replySafely(event, `备注名不合规：${sanitized.reason}。`, 'add_bad_alias', 'temp');
        return;
      }
      safeAlias = sanitized.value;
    }

    const platform = this.config.pubgPlatform;
    const summary = await this.fetchPlayerSummaryByName(platform, parsedArgs.pubgName);
    if (!summary) {
      await this.replySafely(
        event,
        `未在 ${platform} 平台找到玩家「${escapeKMarkdown(parsedArgs.pubgName)}」，请检查 PUBG ID 拼写（区分大小写）后重试。`,
        'add_not_found',
      );
      return;
    }

    const existing = this.rosterStore.findByAccountId(summary.accountId);
    const maxAutoWatch = this.getEffectiveMaxAutoWatch();
    const alreadyAutoWatched = existing !== null && existing.isActive && existing.autoWatch !== false;
    if (!alreadyAutoWatched) {
      const currentAutoWatch = this.getAutoWatchCount();
      if (currentAutoWatch >= maxAutoWatch) {
        await this.replySafely(
          event,
          `无法添加：本频道常驻自动监控名额已满（${currentAutoWatch}/${maxAutoWatch}）。可先用 \`!pubg watch remove\` 移出其他玩家，或让玩家使用 \`!pubg bind\` 后打团执行 \`!pubg start\` 临时激活。`,
          'add_auto_watch_full',
          'temp',
        );
        return;
      }
    }

    const { player, isNew } = this.rosterStore.upsertPlayer({
      accountId: summary.accountId,
      pubgName: summary.name || parsedArgs.pubgName,
      platform: summary.platform,
      autoWatch: true,
      ...(safeAlias !== undefined ? { displayName: safeAlias } : {}),
    });

    const aliasText = formatAliasSuffix(player.displayName);
    const safePlayerName = escapeKMarkdown(player.pubgName);
    if (isNew) {
      const baselined = this.poller.bootstrapPlayerMatches(summary.matchIds);
      await this.replySafely(
        event,
        `已添加监控玩家：${safePlayerName}${aliasText}（平台：${player.platform}），已基线化 ${baselined} 场历史对局，后续新对局将自动播报。`,
        'add_created',
      );
      return;
    }

    const upgradedNote = !alreadyAutoWatched ? '，已开启常驻自动监控' : '';
    const aliasUpdatedNote = safeAlias !== undefined ? '，已更新备注名' : '';
    await this.replySafely(
      event,
      `玩家 ${safePlayerName}${aliasText}（平台：${player.platform}）已在监控名单中${upgradedNote}${aliasUpdatedNote}。`,
      'add_existing',
    );
  }

  private async handleBind(
    event: KookEventPayload,
    authorId: string,
    argsRaw: string,
  ): Promise<void> {
    const extracted = extractTargetUserAndArgs(
      argsRaw,
      event.extra?.mention,
      this.botUserId,
      { mode: 'any', explicitIdStartIndex: 1, allowExplicitId: true },
    );
    const pubgName = extracted.remainingTokens[0]?.trim() ?? '';
    if (!pubgName) {
      await this.replySafely(
        event,
        '用法：`!pubg bind <PUBG_ID> [@用户|KOOK_ID] [备注名]`',
        'bind_usage',
        'temp',
      );
      return;
    }

    let targetUserId = authorId;
    let isProxyBind = false;
    if (extracted.targetUserId !== null && extracted.targetUserId !== authorId) {
      if (!this.isAdminAllowed(authorId)) {
        await this.replySafely(
          event,
          '权限不足：仅管理员可代其他用户绑定 PUBG 账号。',
          'bind_proxy_denied',
          'temp',
        );
        return;
      }
      targetUserId = extracted.targetUserId;
      isProxyBind = true;
    }

    const rawAlias = extracted.remainingTokens.slice(1).join(' ').trim();
    let safeAlias: string | undefined;
    if (rawAlias.length > 0) {
      const sanitized = sanitizeDisplayName(rawAlias, { mode: 'reject' });
      if (!sanitized.ok) {
        await this.replySafely(event, `备注名不合规：${sanitized.reason}。`, 'bind_bad_alias', 'temp');
        return;
      }
      safeAlias = sanitized.value;
    }

    const platform = this.config.pubgPlatform;
    const prevBound = this.rosterStore.findByKookUserId(targetUserId);

    const existing =
      this.rosterStore.findByPubgName(pubgName, platform, true) ??
      this.rosterStore.findByPubgName(pubgName, undefined, true);

    if (existing) {
      if (existing.kookUserId !== null && existing.kookUserId !== targetUserId) {
        await this.replySafely(
          event,
          `绑定失败：玩家「${escapeKMarkdown(existing.pubgName)}」已被其他 KOOK 用户绑定，无法抢占（如需转移请先由原用户执行 \`!pubg unbind\`）。`,
          'bind_claimed_by_other',
        );
        return;
      }

      if (existing.isActive) {
        const bindResult = this.rosterStore.bindKookUser(existing.accountId, targetUserId);
        if (!bindResult.ok) {
          await this.replySafely(
            event,
            `绑定失败：玩家「${escapeKMarkdown(existing.pubgName)}」已被其他 KOOK 用户绑定，无法抢占。`,
            'bind_claimed_by_other',
          );
          return;
        }

        let finalPlayer: TrackedPlayer = bindResult.player;
        if (safeAlias !== undefined) {
          finalPlayer = this.rosterStore.upsertPlayer({
            accountId: finalPlayer.accountId,
            pubgName: finalPlayer.pubgName,
            platform: finalPlayer.platform,
            displayName: safeAlias,
          }).player;
        }

        this.userBindingStore?.upsert({
          kookUserId: targetUserId,
          accountId: finalPlayer.accountId,
          pubgName: finalPlayer.pubgName,
          platform: finalPlayer.platform,
          ...(safeAlias !== undefined ? { displayName: safeAlias } : {}),
        });

        await this.replyBindSuccess(event, finalPlayer, prevBound, {
          aliasProvided: safeAlias !== undefined,
          baselinedCount: null,
          isProxyBind,
          targetUserId,
        });
        return;
      }
    }

    const lookupPlatform = existing?.platform ?? platform;
    const summary = existing
      ? ((await this.fetchPlayerSummaryById(existing.platform, existing.accountId)) ??
        (await this.fetchPlayerSummaryByName(existing.platform, pubgName)))
      : await this.fetchPlayerSummaryByName(platform, pubgName);
    if (!summary) {
      await this.replySafely(
        event,
        `未在 ${lookupPlatform} 平台找到玩家「${escapeKMarkdown(pubgName)}」，请检查 PUBG ID 拼写（区分大小写）后重试。`,
        'bind_not_found',
      );
      return;
    }

    // Check by accountId before mutating to prevent hijacking a renamed/reassigned player's row
    const existingById = this.rosterStore.findByAccountId(summary.accountId);
    if (existingById && existingById.kookUserId !== null && existingById.kookUserId !== targetUserId) {
      await this.replySafely(
        event,
        `绑定失败：玩家「${escapeKMarkdown(summary.name || pubgName)}」已被其他 KOOK 用户绑定，无法抢占（如需转移请先由原用户执行 \`!pubg unbind\`）。`,
        'bind_claimed_by_other',
      );
      return;
    }

    const sizeTier = this.getEffectiveSizeTier();
    const maxAutoWatch = this.getEffectiveMaxAutoWatch();
    const currentAutoWatch = this.getAutoWatchCount();
    const shouldAutoWatch = sizeTier === 'small' && currentAutoWatch < maxAutoWatch;

    const { player, isNew } = this.rosterStore.upsertPlayer({
      accountId: summary.accountId,
      pubgName: summary.name || pubgName,
      platform: summary.platform,
      autoWatch: shouldAutoWatch,
      ...(safeAlias !== undefined ? { displayName: safeAlias } : {}),
    });

    let baselinedCount: number | null = null;
    if (isNew) {
      baselinedCount = this.poller.bootstrapPlayerMatches(summary.matchIds);
    }

    const bindResult = this.rosterStore.bindKookUser(player.accountId, targetUserId);
    if (!bindResult.ok) {
      await this.replySafely(
        event,
        `绑定失败：玩家「${escapeKMarkdown(player.pubgName)}」已被其他 KOOK 用户绑定，无法抢占。`,
        'bind_claimed_by_other',
      );
      return;
    }

    this.userBindingStore?.upsert({
      kookUserId: targetUserId,
      accountId: bindResult.player.accountId,
      pubgName: bindResult.player.pubgName,
      platform: bindResult.player.platform,
      ...(safeAlias !== undefined ? { displayName: safeAlias } : {}),
    });

    await this.replyBindSuccess(event, bindResult.player, prevBound, {
      aliasProvided: safeAlias !== undefined,
      baselinedCount,
      isProxyBind,
      targetUserId,
    });
  }

  private async replyBindSuccess(
    event: KookEventPayload,
    player: TrackedPlayer,
    prevBound: TrackedPlayer | null,
    details: {
      aliasProvided: boolean;
      baselinedCount: number | null;
      isProxyBind: boolean;
      targetUserId: string;
    },
  ): Promise<void> {
    const aliasText = formatAliasSuffix(player.displayName);
    const safePlayerName = escapeKMarkdown(player.pubgName);
    const baselineNote =
      details.baselinedCount !== null ? `，已基线化 ${details.baselinedCount} 场历史对局` : '';
    const autoWatchHint =
      player.autoWatch === false
        ? '\n> 当前频道为仅身份绑定自查模式（或常驻监控名额已满）：打团时可发送 `!pubg start` 临时激活自动推图，或联系管理员执行 `!pubg watch add`。'
        : '';

    if (details.isProxyBind) {
      await this.replySafely(
        event,
        `绑定成功：已代用户 \`${details.targetUserId}\` 绑定至 PUBG 玩家「${safePlayerName}」${aliasText}（平台：${player.platform}${baselineNote}）。${autoWatchHint}`,
        'bind_proxy_ok',
      );
      return;
    }

    if (prevBound && prevBound.accountId !== player.accountId) {
      await this.replySafely(
        event,
        `已将你的 KOOK 账号绑定从「${escapeKMarkdown(prevBound.pubgName)}」迁移至「${safePlayerName}」${aliasText}（平台：${player.platform}${baselineNote}）。${autoWatchHint}`,
        'bind_migrated',
      );
      return;
    }

    if (prevBound && prevBound.accountId === player.accountId) {
      const aliasUpdated = details.aliasProvided ? '，已更新备注名' : '';
      await this.replySafely(
        event,
        `你的 KOOK 账号已绑定至「${safePlayerName}」${aliasText}（平台：${player.platform}）${aliasUpdated}。${autoWatchHint}`,
        'bind_unchanged',
      );
      return;
    }

    await this.replySafely(
      event,
      `绑定成功：你的 KOOK 账号已绑定至 PUBG 玩家「${safePlayerName}」${aliasText}（平台：${player.platform}${baselineNote}）。${autoWatchHint}`,
      'bind_created',
    );
  }

  private async handleUnbind(
    event: KookEventPayload,
    authorId: string,
    argsRaw = '',
  ): Promise<void> {
    const tokens = argsRaw.trim().length > 0 ? argsRaw.trim().split(/\s+/) : [];
    const isGlobal = tokens.some((t) => t.toLowerCase() === '--global');
    const filteredArgs = tokens.filter((t) => t.toLowerCase() !== '--global').join(' ');

    const extracted = extractTargetUserAndArgs(
      filteredArgs,
      event.extra?.mention,
      this.botUserId,
      { mode: 'leading', allowExplicitId: true },
    );

    let targetUserId = authorId;
    let isProxyUnbind = false;
    if (extracted.targetUserId !== null && extracted.targetUserId !== authorId) {
      if (!this.isAdminAllowed(authorId)) {
        await this.replySafely(
          event,
          '权限不足：仅管理员可解除其他用户的账号绑定。',
          'unbind_proxy_denied',
          'temp',
        );
        return;
      }
      if (isGlobal) {
        await this.replySafely(
          event,
          '安全限制：`--global` 仅限本人解绑时使用，不能代他人清除全局绑定。',
          'unbind_global_proxy_denied',
          'temp',
        );
        return;
      }
      targetUserId = extracted.targetUserId;
      isProxyUnbind = true;
    }

    const bound = this.rosterStore.findByKookUserId(targetUserId);
    const unbound = this.rosterStore.unbindKookUser(targetUserId);
    const globalUnbound = isGlobal
      ? (this.userBindingStore?.deleteByKookUserId(targetUserId) ?? false)
      : false;

    if (!unbound && !globalUnbound) {
      await this.replySafely(
        event,
        isProxyUnbind
          ? `用户 \`${targetUserId}\` 当前在本频道尚未绑定任何 PUBG 账号。`
          : '你当前尚未绑定任何 PUBG 账号。',
        'unbind_none',
      );
      return;
    }

    const globalNote = isGlobal ? (globalUnbound ? '（已同步清除全局绑定）' : '（无全局绑定记录）') : '';
    if (isProxyUnbind) {
      await this.replySafely(
        event,
        bound
          ? `已解除用户 \`${targetUserId}\` 与 PUBG 玩家「${escapeKMarkdown(bound.pubgName)}」的本频道绑定。`
          : `已解除用户 \`${targetUserId}\` 的本频道绑定。`,
        'unbind_proxy_ok',
      );
      return;
    }

    if (bound) {
      await this.replySafely(
        event,
        `已解除你与 PUBG 玩家「${escapeKMarkdown(bound.pubgName)}」的绑定（该玩家仍保留在监控名单中）${globalNote}。`,
        'unbind_ok',
      );
      return;
    }

    await this.replySafely(event, `已解除你的 KOOK 账号绑定${globalNote}。`, 'unbind_ok');
  }

  private async handleWatch(
    event: KookEventPayload,
    authorId: string,
    argsRaw: string,
  ): Promise<void> {
    const subMatch = /^(\S+)(?:\s+([\s\S]*))?$/.exec(argsRaw.trim());
    const action = subMatch?.[1]?.toLowerCase();
    const rest = (subMatch?.[2] ?? '').trim();

    if (!action || action === 'list') {
      await this.handleList(event);
      return;
    }

    if (action === 'add') {
      if (!this.isAdminAllowed(authorId)) {
        await this.replySafely(
          event,
          '权限不足：`!pubg watch add` 仅限管理员使用。',
          'watch_add_denied',
          'temp',
        );
        return;
      }

      const extracted = extractTargetUserAndArgs(
        rest,
        event.extra?.mention,
        this.botUserId,
        { mode: 'leading', allowExplicitId: false },
      );

      let targetAccountId: string | undefined;
      let targetPubgName: string | undefined;
      let targetPlatform: PubgPlatform = this.config.pubgPlatform;
      let rawAlias = '';
      let summary: PubgPlayerSummary | null = null;

      if (extracted.targetUserId !== null) {
        const resolved = this.resolveBoundAccount(extracted.targetUserId);
        if (!resolved) {
          await this.replySafely(
            event,
            '该用户尚未绑定 PUBG 账号，请先让其执行 `!pubg bind <PUBG_ID>`，或直接传 PUBG ID。',
            'watch_add_target_unbound',
            'temp',
          );
          return;
        }
        targetAccountId = resolved.accountId;
        targetPubgName = resolved.pubgName;
        targetPlatform = resolved.platform;
        rawAlias = extracted.remainingArgs.trim();
      } else {
        const parsedArgs = parseNameAndAlias(extracted.remainingArgs);
        if (!parsedArgs) {
          await this.replySafely(
            event,
            '用法：`!pubg watch add <@用户|PUBG_ID> [备注名]`',
            'watch_add_usage',
            'temp',
          );
          return;
        }
        rawAlias = parsedArgs.alias ?? '';
        const existingByName =
          this.rosterStore.findByPubgName(parsedArgs.pubgName, targetPlatform, true) ??
          this.rosterStore.findByPubgName(parsedArgs.pubgName, undefined, true);
        if (existingByName && existingByName.isActive) {
          targetAccountId = existingByName.accountId;
          targetPubgName = existingByName.pubgName;
          targetPlatform = existingByName.platform;
        } else {
          summary = await this.fetchPlayerSummaryByName(targetPlatform, parsedArgs.pubgName);
          if (!summary) {
            await this.replySafely(
              event,
              `未在 ${targetPlatform} 平台找到玩家「${escapeKMarkdown(parsedArgs.pubgName)}」。`,
              'watch_add_not_found',
            );
            return;
          }
          targetAccountId = summary.accountId;
          targetPubgName = summary.name || parsedArgs.pubgName;
          targetPlatform = summary.platform;
        }
      }

      let safeAlias: string | undefined;
      if (rawAlias.length > 0) {
        const sanitized = sanitizeDisplayName(rawAlias, { mode: 'reject' });
        if (!sanitized.ok) {
          await this.replySafely(
            event,
            `备注名不合规：${sanitized.reason}。`,
            'watch_add_bad_alias',
            'temp',
          );
          return;
        }
        safeAlias = sanitized.value;
      }

      const existing = this.rosterStore.findByAccountId(targetAccountId);
      const alreadyAutoWatched = existing !== null && existing.isActive && existing.autoWatch !== false;
      const maxAutoWatch = this.getEffectiveMaxAutoWatch();
      if (!alreadyAutoWatched) {
        const currentAutoWatch = this.getAutoWatchCount();
        if (currentAutoWatch >= maxAutoWatch) {
          await this.replySafely(
            event,
            `已达本频道常驻自动监控上限（${currentAutoWatch}/${maxAutoWatch}），请先使用 \`!pubg watch remove\` 释放名额。`,
            'watch_add_full',
            'temp',
          );
          return;
        }
      }

      let player: TrackedPlayer;
      let isNew = false;
      if (existing && existing.isActive) {
        this.rosterStore.setAutoWatch?.(existing.accountId, true);
        player = this.rosterStore.upsertPlayer({
          accountId: existing.accountId,
          pubgName: targetPubgName,
          platform: targetPlatform,
          autoWatch: true,
          ...(safeAlias !== undefined ? { displayName: safeAlias } : {}),
        }).player;
      } else {
        if (!summary) {
          summary = await this.fetchPlayerSummaryById(targetPlatform, targetAccountId);
        }
        const upserted = this.rosterStore.upsertPlayer({
          accountId: targetAccountId,
          pubgName: summary?.name || targetPubgName,
          platform: summary?.platform ?? targetPlatform,
          autoWatch: true,
          ...(safeAlias !== undefined ? { displayName: safeAlias } : {}),
        });
        player = upserted.player;
        isNew = upserted.isNew;
        if (isNew && summary) {
          this.poller.bootstrapPlayerMatches(summary.matchIds);
        }
      }

      const countAfter = this.getAutoWatchCount();
      await this.replySafely(
        event,
        `已将「${escapeKMarkdown(player.pubgName)}」${formatAliasSuffix(player.displayName)}加入常驻自动监控（当前 ${countAfter}/${maxAutoWatch}）。`,
        'watch_add_ok',
      );
      return;
    }

    if (action === 'remove') {
      if (!this.isAdminAllowed(authorId)) {
        await this.replySafely(
          event,
          '权限不足：`!pubg watch remove` 仅限管理员使用。',
          'watch_remove_denied',
          'temp',
        );
        return;
      }

      const extracted = extractTargetUserAndArgs(
        rest,
        event.extra?.mention,
        this.botUserId,
        { mode: 'leading', allowExplicitId: false },
      );

      let targetPlayer: TrackedPlayer | null = null;
      if (extracted.targetUserId !== null) {
        targetPlayer = this.rosterStore.findByKookUserId(extracted.targetUserId);
      } else {
        const pubgName = parseFirstToken(extracted.remainingArgs);
        if (!pubgName) {
          await this.replySafely(
            event,
            '用法：`!pubg watch remove <@用户|PUBG_ID>`',
            'watch_remove_usage',
            'temp',
          );
          return;
        }
        targetPlayer =
          this.rosterStore.findByPubgName(pubgName, this.config.pubgPlatform) ??
          this.rosterStore.findByPubgName(pubgName);
      }

      if (!targetPlayer) {
        await this.replySafely(event, '未在当前频道名单中找到该玩家。', 'watch_remove_not_found');
        return;
      }

      if (this.rosterStore.setAutoWatch) {
        this.rosterStore.setAutoWatch(targetPlayer.accountId, false);
      } else {
        this.rosterStore.deactivateByPubgName(targetPlayer.pubgName, targetPlayer.platform);
      }

      await this.replySafely(
        event,
        `已将「${escapeKMarkdown(targetPlayer.pubgName)}」移出常驻自动监控（身份绑定仍保留，可继续手动 \`!pubg last\` / \`!pubg today\` 或 \`!pubg start\` 临时激活）。`,
        'watch_remove_ok',
      );
      return;
    }

    await this.replySafely(
      event,
      '用法：`!pubg watch <add|remove|list> [@用户|PUBG_ID] [备注名]`',
      'watch_usage',
      'temp',
    );
  }

  private async handleRemove(
    event: KookEventPayload,
    authorId: string,
    argsRaw: string,
  ): Promise<void> {
    if (!this.isAdminAllowed(authorId)) {
      await this.replySafely(
        event,
        '权限不足：`!pubg remove` 仅限管理员使用。',
        'remove_denied',
        'temp',
      );
      return;
    }

    const pubgName = parseFirstToken(argsRaw);
    if (!pubgName) {
      await this.replySafely(event, '用法：`!pubg remove <PUBG_ID>`', 'remove_usage', 'temp');
      return;
    }

    const existing =
      this.rosterStore.findByPubgName(pubgName, this.config.pubgPlatform) ??
      this.rosterStore.findByPubgName(pubgName);
    const removed = existing
      ? this.rosterStore.deactivateByPubgName(existing.pubgName, existing.platform)
      : this.rosterStore.deactivateByPubgName(pubgName, this.config.pubgPlatform);

    if (!removed) {
      await this.replySafely(
        event,
        `监控名单中未找到活跃玩家「${escapeKMarkdown(pubgName)}」。`,
        'remove_not_found',
      );
      return;
    }

    const removedName = existing?.pubgName ?? pubgName;
    await this.replySafely(
      event,
      `已将玩家「${escapeKMarkdown(removedName)}」移出监控名单。`,
      'remove_ok',
    );
  }

  private async handleList(event: KookEventPayload): Promise<void> {
    const players = this.rosterStore.listActive();
    const paused = this.matchStore.isAutoPushPaused();
    const pushState = paused ? '已暂停' : '运行中';
    const maxAutoWatch = this.getEffectiveMaxAutoWatch();
    const now = this.nowMs();

    if (players.length === 0) {
      await this.replySafely(
        event,
        [
          '当前暂无监控中的 PUBG 玩家。',
          `自动推送状态：${pushState}`,
          '可使用 `!pubg add <PUBG_ID> [备注名]` 或 `!pubg bind <PUBG_ID> [备注名]` 添加玩家。',
        ].join('\n'),
        'list_empty',
      );
      return;
    }

    const autoWatched = players.filter((p) => p.autoWatch !== false);
    const tempWatched = players.filter(
      (p) =>
        p.autoWatch === false &&
        p.tempWatchExpiresAtMs !== null &&
        p.tempWatchExpiresAtMs > now,
    );
    const lookupOnly = players.filter(
      (p) =>
        p.autoWatch === false &&
        (p.tempWatchExpiresAtMs === null || p.tempWatchExpiresAtMs <= now),
    );

    const formatRow = (player: TrackedPlayer, index: number): string => {
      const aliasText = formatAliasSuffix(player.displayName);
      const bindLabel = player.kookUserId ? '已绑定' : '未绑定';
      return `${index + 1}. ${escapeKMarkdown(player.pubgName)}${aliasText} [${player.platform}] · ${bindLabel}`;
    };

    const lines: string[] = [
      `当前监控玩家（共 ${players.length} 人）｜自动推送：${pushState}`,
      `**常驻自动监控 (${autoWatched.length}/${maxAutoWatch})**`,
      ...(autoWatched.length > 0
        ? autoWatched.map((p, idx) => formatRow(p, idx))
        : ['（暂无）']),
    ];

    if (tempWatched.length > 0) {
      lines.push(`**本轮 \`!pubg start\` 临时激活 (${tempWatched.length}/${MAX_TEMP_WATCH_SLOTS})**`);
      lines.push(
        ...tempWatched.map((p, idx) => {
          const remainMin = Math.max(1, Math.ceil(((p.tempWatchExpiresAtMs ?? now) - now) / 60_000));
          return `${formatRow(p, idx)} · 约 ${remainMin} 分钟后到期`;
        }),
      );
    }

    if (lookupOnly.length > 0) {
      lines.push(`**已绑定仅自查 (${lookupOnly.length})**`);
      lines.push(...lookupOnly.map((p, idx) => formatRow(p, idx)));
    }

    await this.replySafely(event, lines.join('\n'), 'list_ok');
  }

  private async handleLast(
    event: KookEventPayload,
    authorId: string,
    argsRaw: string,
  ): Promise<void> {
    if (!(await this.checkHeavyCommandCooldown(event, authorId))) {
      return;
    }

    const extracted = extractTargetUserAndArgs(
      argsRaw,
      event.extra?.mention,
      this.botUserId,
      { mode: 'leading', allowExplicitId: false },
    );
    const pubgNameArg = parseFirstToken(extracted.remainingArgs);
    let targetAccountId: string;
    let targetName: string;
    let targetPlatform: PubgPlatform;
    let matchIds: string[];

    if (extracted.targetUserId !== null || !pubgNameArg) {
      const lookupUserId = extracted.targetUserId ?? authorId;
      const bound = this.resolveBoundAccount(lookupUserId);
      if (!bound) {
        await this.replySafely(
          event,
          extracted.targetUserId !== null
            ? '该用户尚未绑定 PUBG 账号，请使用 `!pubg last <PUBG_ID>` 指定玩家。'
            : '你尚未绑定 PUBG 账号，请使用 `!pubg last <PUBG_ID>` 指定玩家，或先执行 `!pubg bind <PUBG_ID>` 绑定自己的账号。',
          'last_unbound',
          'temp',
        );
        return;
      }

      const summary = await this.fetchPlayerSummaryById(bound.platform, bound.accountId);
      if (!summary) {
        await this.replySafely(
          event,
          `未能在 ${bound.platform} 平台查询到玩家「${escapeKMarkdown(bound.pubgName)}」的数据，请稍后重试。`,
          'last_bound_not_found',
        );
        return;
      }

      if (bound.source === 'channel' && summary.name && summary.name !== bound.pubgName) {
        this.rosterStore.updatePubgName(bound.accountId, summary.name);
      }

      targetAccountId = summary.accountId;
      targetName = summary.name || bound.pubgName;
      targetPlatform = bound.platform;
      matchIds = summary.matchIds;
    } else {
      const tracked =
        this.rosterStore.findByPubgName(pubgNameArg, this.config.pubgPlatform) ??
        this.rosterStore.findByPubgName(pubgNameArg);

      let summary: PubgPlayerSummary | null;
      if (tracked) {
        targetPlatform = tracked.platform;
        summary = await this.fetchPlayerSummaryById(tracked.platform, tracked.accountId);
        if (!summary) {
          summary = await this.fetchPlayerSummaryByName(tracked.platform, pubgNameArg);
        }
        if (
          summary &&
          summary.accountId === tracked.accountId &&
          summary.name &&
          summary.name !== tracked.pubgName
        ) {
          this.rosterStore.updatePubgName(tracked.accountId, summary.name);
        }
      } else {
        targetPlatform = this.config.pubgPlatform;
        summary = await this.fetchPlayerSummaryByName(targetPlatform, pubgNameArg);
      }

      if (!summary) {
        await this.replySafely(
          event,
          `未在 ${targetPlatform} 平台找到玩家「${escapeKMarkdown(pubgNameArg)}」，请检查 PUBG ID 拼写（区分大小写）后重试。`,
          'last_not_found',
        );
        return;
      }

      targetAccountId = summary.accountId;
      targetName = summary.name || pubgNameArg;
      matchIds = summary.matchIds;
    }

    const safeTargetName = escapeKMarkdown(targetName);
    const latestMatchId = matchIds.map((id) => id.trim()).find((id) => id.length > 0);
    if (!latestMatchId) {
      await this.replySafely(
        event,
        `玩家「${safeTargetName}」近期暂无可查询的对局记录（PUBG API 仅保留近 14 天对局）。`,
        'last_no_matches',
      );
      return;
    }

    const replyMsgId = event.msg_id && event.msg_id.trim().length > 0 ? event.msg_id.trim() : undefined;
    const processOpts = {
      force: true,
      focusAccountId: targetAccountId,
      ...(replyMsgId ? { replyMsgId } : {}),
    };
    const result = await this.matchProcessor.processMatch(
      latestMatchId,
      targetPlatform,
      processOpts,
    );

    if (result.pushedRosters > 0) {
      return;
    }

    if (result.skippedReason === 'no_matching_roster') {
      await this.replySafely(
        event,
        `未在最近一局（${escapeKMarkdown(latestMatchId)}）中找到玩家「${safeTargetName}」的小队数据。`,
        'last_no_roster',
      );
      return;
    }

    if (result.failedRosters > 0) {
      await this.replySafely(
        event,
        `生成或发送玩家「${safeTargetName}」最近一局战绩图失败，请稍后重试。`,
        'last_failed',
      );
      return;
    }

    await this.replySafely(
      event,
      `未能推送玩家「${safeTargetName}」的最近一局战绩（原因：${result.skippedReason ?? '未知'}）。`,
      'last_skipped',
    );
  }

  private async handlePause(event: KookEventPayload, authorId: string): Promise<void> {
    if (!this.isAdminAllowed(authorId)) {
      await this.replySafely(
        event,
        '权限不足：`!pubg pause` 仅限管理员使用。',
        'pause_denied',
        'temp',
      );
      return;
    }

    const alreadyPaused = this.matchStore.isAutoPushPaused();
    this.matchStore.setAutoPushPaused(true);

    const text = alreadyPaused
      ? '自动推送已处于暂停状态（使用 `!pubg resume` 可恢复）。'
      : '已暂停自动战绩推送（使用 `!pubg resume` 可恢复，手动 `!pubg last` 仍可正常使用）。';
    await this.replySafely(event, text, 'pause_ok');
  }

  private async handleResume(event: KookEventPayload, authorId: string): Promise<void> {
    if (!this.isAdminAllowed(authorId)) {
      await this.replySafely(
        event,
        '权限不足：`!pubg resume` 仅限管理员使用。',
        'resume_denied',
        'temp',
      );
      return;
    }

    const wasPaused = this.matchStore.isAutoPushPaused();
    this.matchStore.setAutoPushPaused(false);
    this.config.resetHealthError?.();

    const text = wasPaused ? '已恢复自动战绩推送。' : '自动推送已在运行中，无需重复恢复。';
    await this.replySafely(event, text, 'resume_ok');
  }

  private async handleStatus(event: KookEventPayload): Promise<void> {
    const stats = this.matchStore.getStats();
    const activePlayers = this.rosterStore.listActive();
    const activeCount = activePlayers.length;
    const paused = this.matchStore.isAutoPushPaused();
    const timezone = this.config.timezone ?? DEFAULT_TIMEZONE;
    const lastPollText = stats.lastPollAt ? formatTimestamp(stats.lastPollAt, timezone) : '尚未轮询';
    const now = this.nowMs();

    const bootAt = this.startedAtMs() ?? this.fallbackStartedAtMs;
    const uptimeText = formatUptimeChinese(now - bootAt);

    let pubgApiLine = '- **PUBG API 连通性**：`未启用探测`';
    if (this.pubgClient.checkApiStatus) {
      let health: PubgApiHealthResult;
      try {
        health = await this.pubgClient.checkApiStatus();
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        health = {
          ok: false,
          latencyMs: 0,
          proxyEnabled: false,
          error: detail || 'probe error',
        };
      }

      const routeLabel = health.proxyEnabled ? '代理' : '直连';
      if (health.ok) {
        pubgApiLine = `- **PUBG API 连通性**：✅ 正常 · 延迟 \`${health.latencyMs} ms\`（${routeLabel}）`;
      } else {
        const reason = health.error ? ` · ${escapeKMarkdown(health.error)}` : '';
        pubgApiLine = `- **PUBG API 连通性**：❌ 异常 · 耗时 \`${health.latencyMs} ms\`（${routeLabel}${reason}）`;
      }
    }

    const scheduleStatus = this.poller.getScheduleStatus?.();
    const scheduleLine = scheduleStatus
      ? `- **当前检测频率**：${formatScheduleStatusSummary(scheduleStatus)}`
      : null;

    const versionBadge = this.appVersion ? ` \`${formatDisplayVersion(this.appVersion)}\`` : '';

    const sourceLine = this.config.source
      ? `- **配置来源**：\`${this.config.source}\``
      : null;
    const keyFpLine = this.config.pubgKeyFingerprint
      ? `- **PUBG Key 指纹**：\`fp:${escapeKMarkdown(this.config.pubgKeyFingerprint)}\``
      : null;

    const sizeTier = this.getEffectiveSizeTier();
    const tier = this.getEffectiveTier();
    const maxAutoWatch = this.getEffectiveMaxAutoWatch();
    const autoWatchCount = this.getAutoWatchCount(activePlayers);
    const tempWatchCount = this.getActiveTempWatchCount(now, activePlayers);
    const sizeTierLine = `- **频道规模与等级**：\`${sizeTier}\`（${sizeTier === 'large' ? '中大型社区' : '小型熟人'} · 等级 \`${tier}\`）`;
    const watchSlotLine = `- **自动关注名额**：${autoWatchCount}/${maxAutoWatch}${tempWatchCount > 0 ? `（临时激活：${tempWatchCount}/${MAX_TEMP_WATCH_SLOTS}）` : ''}`;

    const activeGroupCount =
      this.dailySummaryService?.getActiveGroupCount?.() ?? this.config.getActiveGroupCount?.();
    const activeGroupLine =
      activeGroupCount !== undefined ? `- **今日活跃车队**：${activeGroupCount} 组` : null;

    let quotaLine: string | null = null;
    if (this.quotaGuard?.getSnapshot) {
      const channelId = this.config.kookChannelId ?? event.target_id;
      const dailyCap = this.getEffectiveDailyMsgCap();
      const snapshot = this.quotaGuard.getSnapshot();
      const usedToday =
        typeof this.quotaGuard.getChannelUsedToday === 'function'
          ? this.quotaGuard.getChannelUsedToday(channelId)
          : (snapshot.topChannels.find((c) => c.channelId === channelId)?.usedToday ?? 0);
      quotaLine = `- **今日消息配额**：本频道 ${usedToday}/${dailyCap}（全局状态：\`${snapshot.guardLevel}\`）`;
    }

    let adviceLine = `- **复盘建议模式**：\`${this.config.adviceMode}\``;
    if (this.config.adviceMode === 'llm' && this.config.llm) {
      const effective = this.llmSettingsStore
        ? this.llmSettingsStore.getEffectiveSettings({
            scope: this.config.llm.scope,
            style: this.config.llm.style,
          })
        : {
            scope: this.config.llm.scope,
            style: this.config.llm.style,
            scopeSource: 'env' as const,
            styleSource: 'env' as const,
          };
      const circuitState = this.config.getLlmCircuitState?.();
      const circuitNote = circuitState ? ` · 熔断器：\`${circuitState}\`` : '';
      adviceLine = `- **复盘建议模式**：\`${this.config.adviceMode}\`（模型 \`${escapeKMarkdown(this.config.llm.model)}\` · 范围：${LLM_SCOPE_LABELS[effective.scope]} \`${effective.scope}\` · 风格：${LLM_STYLE_LABELS[effective.style]} \`${effective.style}\`${circuitNote}）`;
    }

    let monthlyLine: string;
    if (!this.monthlySummaryEnabled || !this.monthlySummaryService) {
      monthlyLine = '- **月度战报**：⚪ 已关闭';
    } else if (typeof this.monthlySummaryService.getLastSentStatus === 'function') {
      const lastStatus = this.monthlySummaryService.getLastSentStatus();
      let statusDesc: string;
      if (lastStatus.sentValue === null) {
        statusDesc = `\`${lastStatus.lastTargetMonth}\` 待推送`;
      } else if (lastStatus.sentValue === 'skipped_empty') {
        statusDesc = `\`${lastStatus.lastTargetMonth}\` 无对局已跳过`;
      } else {
        const sentTime = formatTimestamp(lastStatus.sentValue, timezone);
        statusDesc = `\`${lastStatus.lastTargetMonth}\` 已推送（\`${sentTime}\`）`;
      }
      monthlyLine = `- **月度战报**：🟢 已开启（上月：${statusDesc}）`;
    } else {
      monthlyLine = '- **月度战报**：🟢 已开启';
    }

    const lines = [
      `**📊 PUBG 战绩机器人运行状态**${versionBadge}`,
      '---',
      ...(sourceLine ? [sourceLine] : []),
      sizeTierLine,
      `- **本次运行时长**：\`${uptimeText}\``,
      pubgApiLine,
      ...(keyFpLine ? [keyFpLine] : []),
      `- **交互模式**：\`${this.config.interactionMode}\``,
      `- **自动推送**：${paused ? '⏸️ 已暂停' : '🟢 运行中'}`,
      ...(scheduleLine ? [scheduleLine] : []),
      `- **监控玩家**：${activeCount} 人`,
      watchSlotLine,
      ...(activeGroupLine ? [activeGroupLine] : []),
      ...(quotaLine ? [quotaLine] : []),
      `- **已推送战报**：${stats.pushedCount} 场`,
      monthlyLine,
      adviceLine,
      `- **上次轮询**：\`${lastPollText}\``,
    ];

    await this.replySafely(event, lines.join('\n'), 'status_ok', 'temp');
  }

  private async handleAi(
    event: KookEventPayload,
    authorId: string,
    argsRaw: string,
  ): Promise<void> {
    const trimmed = argsRaw.trim();
    const tokens = trimmed.length > 0 ? trimmed.split(/\s+/) : [];
    const action = tokens[0]?.toLowerCase();

    if (tokens.length === 0 || (tokens.length === 1 && action === 'status')) {
      await this.replyAiStatus(event);
      return;
    }

    if (action === 'scope') {
      if (!(await this.guardAiMutation(event, authorId))) {
        return;
      }
      if (tokens.length !== 2) {
        await this.replySafely(
          event,
          [
            '用法：`!pubg ai scope <both|match|daily>`（支持 `全部` / `每局` / `每日`）。',
            '也可以简写为：`!pubg ai 每日`、`!pubg ai 每局`、`!pubg ai 全部`。',
          ].join('\n'),
          'ai_scope_usage',
          'temp',
        );
        return;
      }
      const scope = parseLlmScope(tokens[1]!);
      if (!scope) {
        await this.replySafely(
          event,
          `未识别的点评范围「${escapeKMarkdown(tokens[1]!)}」，可选值：\`both\`（全部 / 每局+每日）、\`match\`（每局）、\`daily\`（每日）。`,
          'ai_scope_invalid',
          'temp',
        );
        return;
      }
      await this.applyAiScopeChange(event, scope);
      return;
    }

    if (action === 'style') {
      if (!(await this.guardAiMutation(event, authorId))) {
        return;
      }
      if (tokens.length !== 2) {
        await this.replySafely(
          event,
          [
            '用法：`!pubg ai style <tactical|balanced|roast>`（支持 `专业战术` / `平衡风格` / `开黑互损`）。',
            '也可以简写为：`!pubg ai 专业`、`!pubg ai 平衡`、`!pubg ai 互损`。',
          ].join('\n'),
          'ai_style_usage',
          'temp',
        );
        return;
      }
      const style = parseLlmStyle(tokens[1]!);
      if (!style) {
        await this.replySafely(
          event,
          `未识别的点评风格「${escapeKMarkdown(tokens[1]!)}」，可选值：\`tactical\`（专业战术）、\`balanced\`（平衡风格）、\`roast\`（开黑互损）。`,
          'ai_style_invalid',
          'temp',
        );
        return;
      }
      await this.applyAiStyleChange(event, style);
      return;
    }

    if (action === 'reset') {
      if (!(await this.guardAiMutation(event, authorId))) {
        return;
      }
      if (tokens.length !== 1) {
        await this.replySafely(event, '用法：`!pubg ai reset`', 'ai_reset_usage', 'temp');
        return;
      }
      this.llmSettingsStore!.clearOverrides();
      const effective = this.llmSettingsStore!.getEffectiveSettings({
        scope: this.config.llm!.scope,
        style: this.config.llm!.style,
      });
      await this.replySafely(
        event,
        [
          '已清除 AI 热切换覆盖，恢复为默认配置（立即生效）：',
          `- **点评范围**：${LLM_SCOPE_LABELS[effective.scope]}（\`${effective.scope}\` · ${formatLlmSourceLabel(effective.scopeSource)}）`,
          `- **点评风格**：${LLM_STYLE_LABELS[effective.style]}（\`${effective.style}\` · ${formatLlmSourceLabel(effective.styleSource)}）`,
        ].join('\n'),
        'ai_reset_ok',
      );
      return;
    }

    if (tokens.length === 1) {
      const shorthandScope = parseLlmScope(tokens[0]!);
      if (shorthandScope !== null) {
        if (!(await this.guardAiMutation(event, authorId))) {
          return;
        }
        await this.applyAiScopeChange(event, shorthandScope);
        return;
      }

      const shorthandStyle = parseLlmStyle(tokens[0]!);
      if (shorthandStyle !== null) {
        if (!(await this.guardAiMutation(event, authorId))) {
          return;
        }
        await this.applyAiStyleChange(event, shorthandStyle);
        return;
      }
    }

    await this.replySafely(
      event,
      [
        `未识别的 AI 子指令「${escapeKMarkdown(trimmed)}」。`,
        ...buildAiUsageLines(),
      ].join('\n'),
      'ai_unknown',
      'temp',
    );
  }

  private async guardAiMutation(event: KookEventPayload, authorId: string): Promise<boolean> {
    if (!this.isAdminAllowed(authorId)) {
      await this.replySafely(
        event,
        '权限不足：修改 `!pubg ai` 设置仅限管理员使用。',
        'ai_denied',
        'temp',
      );
      return false;
    }

    if (this.config.adviceMode !== 'llm' || !this.config.llm || !this.llmSettingsStore) {
      let hint: string;
      if (this.config.adviceMode !== 'llm' || !this.config.llm) {
        if (this.config.source === 'dynamic') {
          const channelArg = this.config.kookChannelId ? ` ${this.config.kookChannelId}` : '';
          hint = `当前为 \`ADVICE_MODE=${this.config.adviceMode}\`，请向我发送私信 \`!pubg config${channelArg}\` 在线配置 AI 中转站后再使用热切换。`;
        } else if (this.config.source === 'file') {
          hint = `当前为 \`ADVICE_MODE=${this.config.adviceMode}\`，请在宿主机 \`channels.json\` 中为本频道启用 \`adviceMode: "llm"\` 并重载配置后使用热切换。`;
        } else {
          hint = `当前为 \`ADVICE_MODE=${this.config.adviceMode}\`，请先在 \`.env\` 中启用 \`ADVICE_MODE=llm\` 并配置 \`LLM_BASE_URL\`、\`LLM_API_KEY\`、\`LLM_MODEL\` 后再重启使用热切换。`;
        }
      } else {
        hint = '当前未挂载 AI 热切换存储，无法动态修改设置。';
      }
      await this.replySafely(event, hint, 'ai_disabled');
      return false;
    }

    return true;
  }

  private async replyAiStatus(event: KookEventPayload): Promise<void> {
    if (this.config.adviceMode !== 'llm' || !this.config.llm || !this.llmSettingsStore) {
      let enableLine: string;
      if (this.config.source === 'dynamic') {
        const channelArg = this.config.kookChannelId ? ` ${this.config.kookChannelId}` : '';
        enableLine = `- **启用方式**：请向我发送私信 \`!pubg config${channelArg}\`，在线配置自定义 OpenAI 兼容中转站并立即生效。`;
      } else if (this.config.source === 'file') {
        enableLine =
          '- **启用方式**：请在宿主机 `channels.json` 中为本频道配置 `adviceMode: "llm"` 与 `llm` 块并执行重载。';
      } else {
        enableLine =
          '- **启用方式**：在 `.env` 中配置 `ADVICE_MODE=llm`、`LLM_BASE_URL`、`LLM_API_KEY` 与 `LLM_MODEL` 后重启即可生效。';
      }
      const lines = [
        '**🤖 AI 复盘点评设置**',
        '---',
        `- **当前模式**：\`ADVICE_MODE=${this.config.adviceMode}\`（${this.config.adviceMode === 'llm' && this.config.llm ? '热切换存储未启用' : 'AI 点评未启用'}）`,
        ...(this.config.adviceMode === 'llm' && this.config.llm
          ? [`- **模型**：\`${escapeKMarkdown(this.config.llm.model)}\``]
          : []),
        enableLine,
        '- **默认参数**：可选配置 `LLM_SCOPE`（`both`/`match`/`daily`）与 `LLM_STYLE`（`tactical`/`balanced`/`roast`），启用后支持频道热切换。',
      ];
      await this.replySafely(event, lines.join('\n'), 'ai_status_disabled');
      return;
    }

    const effective = this.llmSettingsStore.getEffectiveSettings({
      scope: this.config.llm.scope,
      style: this.config.llm.style,
    });
    const circuitState = this.config.getLlmCircuitState?.();
    const lines = [
      '**🤖 AI 复盘点评设置**',
      '---',
      `- **当前模式**：\`${this.config.adviceMode}\`（已启用${circuitState ? ` · 熔断器：\`${circuitState}\`` : ''}）`,
      `- **模型**：\`${escapeKMarkdown(this.config.llm.model)}\``,
      `- **点评范围**：${LLM_SCOPE_LABELS[effective.scope]}（\`${effective.scope}\` · ${formatLlmSourceLabel(effective.scopeSource)}）`,
      `- **点评风格**：${LLM_STYLE_LABELS[effective.style]}（\`${effective.style}\` · ${formatLlmSourceLabel(effective.styleSource)}）`,
      '',
      '指令用法（别名 `!pubg llm`，热切换即时生效并持久化至 SQLite）：',
      ...buildAiUsageLines(),
    ];
    if (this.config.adminKookIds.length > 0) {
      lines.push('注：修改范围 / 风格与 `reset` 仅限管理员执行。');
    }

    await this.replySafely(event, lines.join('\n'), 'ai_status_ok');
  }

  private async applyAiScopeChange(event: KookEventPayload, scope: LlmScope): Promise<void> {
    this.llmSettingsStore!.setScopeOverride(scope);
    const effective = this.llmSettingsStore!.getEffectiveSettings({
      scope: this.config.llm!.scope,
      style: this.config.llm!.style,
    });
    await this.replySafely(
      event,
      [
        `已切换 AI 点评范围：**${LLM_SCOPE_LABELS[effective.scope]}**（\`${effective.scope}\` · ${formatLlmSourceLabel(effective.scopeSource)}，立即生效并已持久化）。`,
        `- 当前点评风格：${LLM_STYLE_LABELS[effective.style]}（\`${effective.style}\` · ${formatLlmSourceLabel(effective.styleSource)}）`,
      ].join('\n'),
      'ai_scope_ok',
    );
  }

  private async applyAiStyleChange(event: KookEventPayload, style: LlmStyle): Promise<void> {
    this.llmSettingsStore!.setStyleOverride(style);
    const effective = this.llmSettingsStore!.getEffectiveSettings({
      scope: this.config.llm!.scope,
      style: this.config.llm!.style,
    });
    await this.replySafely(
      event,
      [
        `已切换 AI 点评风格：**${LLM_STYLE_LABELS[effective.style]}**（\`${effective.style}\` · ${formatLlmSourceLabel(effective.styleSource)}，立即生效并已持久化）。`,
        `- 当前点评范围：${LLM_SCOPE_LABELS[effective.scope]}（\`${effective.scope}\` · ${formatLlmSourceLabel(effective.scopeSource)}）`,
      ].join('\n'),
      'ai_style_ok',
    );
  }

  private async handleStart(event: KookEventPayload, authorId: string): Promise<void> {
    const paused = this.matchStore.isAutoPushPaused();
    const pausedWarning = paused
      ? '\n> ⚠️ 注意：当前自动推送处于暂停状态，请先执行 `!pubg resume` 恢复推送。'
      : '';

    const result = this.poller.activateFastPolling?.();
    const idleMins = result?.status.activeIdleMinutes ?? DEFAULT_TEMP_WATCH_DURATION_MINUTES;
    const tempWatchNote = await this.tryActivateTempWatchForStart(authorId, idleMins);

    if (!result) {
      await this.replySafely(
        event,
        `⚡ 当前已处于默认高频检测模式。${tempWatchNote}${pausedWarning}`,
        'start_fixed',
      );
      return;
    }

    const currentText = formatIntervalChinese(result.status.currentIntervalSec);
    if (!result.activated) {
      await this.replySafely(
        event,
        `⚡ 当前未启用分时段计划表，机器人已处于固定 \`${currentText}\` 高频检测模式。${tempWatchNote}${pausedWarning}`,
        'start_fixed',
      );
      return;
    }

    const scheduledText = formatIntervalChinese(
      result.status.scheduledIntervalSec ?? result.status.currentIntervalSec,
    );
    const headline = result.alreadyActive
      ? `🔥 已刷新高频检测窗口：保持每 \`${currentText}\` 检测一次（若连续 \`${idleMins}\` 分钟无新对局结束，将自动恢复当前时段计划 \`${scheduledText}\`）。`
      : `🔥 已切换至高频检测模式：每 \`${currentText}\` 检测一次（若连续 \`${idleMins}\` 分钟无新对局结束，将自动恢复当前时段计划 \`${scheduledText}\`）。`;

    await this.replySafely(event, `${headline}${tempWatchNote}${pausedWarning}`, 'start_ok');
  }

  private async tryActivateTempWatchForStart(
    authorId: string,
    idleMins: number,
  ): Promise<string> {
    const bound = this.resolveBoundAccount(authorId);
    if (!bound) {
      return '';
    }

    const existing = this.rosterStore.findByAccountId(bound.accountId);
    if (existing && existing.isActive && existing.autoWatch !== false) {
      return '';
    }

    const now = this.nowMs();
    const expiresAtMs = now + idleMins * 60_000;
    const tempCount = this.getActiveTempWatchCount(now);
    const alreadyTempActive =
      existing !== null &&
      existing.isActive &&
      existing.autoWatch === false &&
      existing.tempWatchExpiresAtMs !== null &&
      existing.tempWatchExpiresAtMs > now;

    if (!alreadyTempActive && tempCount >= MAX_TEMP_WATCH_SLOTS) {
      return `\n> ⚠️ 本轮临时自动推图名额已满（${tempCount}/${MAX_TEMP_WATCH_SLOTS}），你仍可使用 \`!pubg last\` / \`!pubg today\` 手动查询。`;
    }

    if (existing && existing.isActive) {
      if (this.rosterStore.activateTempWatch) {
        this.rosterStore.activateTempWatch(existing.accountId, expiresAtMs);
      } else {
        this.rosterStore.upsertPlayer({
          accountId: existing.accountId,
          pubgName: existing.pubgName,
          platform: existing.platform,
          autoWatch: false,
          tempWatchExpiresAtMs: expiresAtMs,
        });
      }
    } else {
      let summary: PubgPlayerSummary | null = null;
      try {
        summary = await this.fetchPlayerSummaryById(bound.platform, bound.accountId);
      } catch {
        // Best-effort baseline fetch; still activate temp watch using bound identity.
      }
      const upserted = this.rosterStore.upsertPlayer({
        accountId: bound.accountId,
        pubgName: summary?.name || bound.pubgName,
        platform: summary?.platform ?? bound.platform,
        autoWatch: false,
        tempWatchExpiresAtMs: expiresAtMs,
        ...(bound.displayName !== null ? { displayName: bound.displayName } : {}),
      });
      if (upserted.isNew && summary) {
        this.poller.bootstrapPlayerMatches(summary.matchIds);
      }
      if (this.rosterStore.activateTempWatch) {
        this.rosterStore.activateTempWatch(bound.accountId, expiresAtMs);
      }
      try {
        this.rosterStore.bindKookUser(bound.accountId, authorId);
      } catch {
        // Keep temp watch active even if binding conflicted unexpectedly.
      }
    }

    const nextCount = alreadyTempActive ? tempCount : tempCount + 1;
    return `\n🎯 已为你临时激活自动战绩推图（连续 \`${idleMins}\` 分钟无新局后自动过期释放名额，当前临时位 ${nextCount}/${MAX_TEMP_WATCH_SLOTS}）。`;
  }

  private async handleToday(
    event: KookEventPayload,
    authorId: string,
    argsRaw = '',
  ): Promise<void> {
    if (!this.dailySummaryService) {
      await this.replySafely(event, '今日战况统计功能暂未启用。', 'today_disabled');
      return;
    }

    if (!(await this.checkHeavyCommandCooldown(event, authorId))) {
      return;
    }

    const extracted = extractTargetUserAndArgs(
      argsRaw,
      event.extra?.mention,
      this.botUserId,
      { mode: 'leading', allowExplicitId: false },
    );
    const argToken = parseFirstToken(extracted.remainingArgs);
    const replyMsgId =
      event.msg_id && event.msg_id.trim().length > 0 ? event.msg_id.trim() : undefined;

    let pushOpts: PushDailySummaryOptions;
    if (extracted.targetUserId !== null) {
      const bound = this.resolveBoundAccount(extracted.targetUserId);
      if (!bound) {
        await this.replySafely(
          event,
          '该用户尚未绑定 PUBG 账号，请使用 `!pubg today <PUBG_ID>` 或 `!pubg today all`。',
          'today_target_unbound',
          'temp',
        );
        return;
      }
      pushOpts = {
        force: true,
        scope: 'auto',
        targetAccountId: bound.accountId,
        triggerType: 'manual_today',
        ...(replyMsgId ? { replyMsgId } : {}),
      };
    } else if (argToken && argToken.toLowerCase() === 'all') {
      pushOpts = {
        force: true,
        scope: 'all',
        triggerType: 'manual_today',
        ...(replyMsgId ? { replyMsgId } : {}),
      };
    } else if (argToken) {
      const tracked =
        this.rosterStore.findByPubgName(argToken, this.config.pubgPlatform) ??
        this.rosterStore.findByPubgName(argToken);
      let targetAccountId: string | undefined = tracked?.accountId;
      if (!targetAccountId && this.userBindingStore?.findByPubgName) {
        const globalMatches = this.userBindingStore.findByPubgName(
          argToken,
          this.config.pubgPlatform,
        );
        targetAccountId = globalMatches[0]?.accountId;
      }
      if (!targetAccountId) {
        const summary = await this.fetchPlayerSummaryByName(this.config.pubgPlatform, argToken);
        targetAccountId = summary?.accountId;
      }
      if (!targetAccountId) {
        await this.replySafely(
          event,
          `未在 ${this.config.pubgPlatform} 平台找到玩家「${escapeKMarkdown(argToken)}」。`,
          'today_target_not_found',
          'temp',
        );
        return;
      }
      pushOpts = {
        force: true,
        scope: 'auto',
        targetAccountId,
        triggerType: 'manual_today',
        ...(replyMsgId ? { replyMsgId } : {}),
      };
    } else {
      const bound = this.resolveBoundAccount(authorId);
      pushOpts = {
        force: true,
        scope: 'auto',
        ...(bound ? { targetAccountId: bound.accountId } : {}),
        triggerType: 'manual_today',
        ...(replyMsgId ? { replyMsgId } : {}),
      };
    }

    const result = await this.dailySummaryService.pushDailySummary(pushOpts);
    if (result.sent) {
      return;
    }

    if (result.skippedReason === 'ambiguous_groups' || result.status === 'ambiguous_groups') {
      const groups = result.groups ?? [];
      const lines = [
        `今日（\`${escapeKMarkdown(result.gamingDate)}\`）存在多个活跃车队，请指定要查看的车队或使用 \`!pubg today all\`：`,
        ...groups.map(
          (g, idx) => `${idx + 1}. ${escapeKMarkdown(g.label)}（${g.matchCount} 局）`,
        ),
        '可使用 `!pubg today @队友`、`!pubg today <PUBG_ID>` 或 `!pubg today all` 查看总览。',
      ];
      await this.replySafely(event, lines.join('\n'), 'today_ambiguous_groups', 'temp');
      return;
    }

    if (result.skippedReason === 'no_matches') {
      await this.replySafely(
        event,
        `今日（\`${escapeKMarkdown(result.gamingDate)}\`）暂无已统计的对局记录，打完一局后再来查看吧！`,
        'today_no_matches',
      );
      return;
    }

    await this.replySafely(
      event,
      `暂未能生成今日战况（原因：${result.skippedReason ?? '未知'}）。`,
      'today_skipped',
    );
  }

  private async handleMonth(
    event: KookEventPayload,
    authorId: string,
    argsRaw: string,
  ): Promise<void> {
    if (!this.monthlySummaryEnabled || !this.monthlySummaryService) {
      await this.replySafely(
        event,
        '本频道未启用月度战报功能。',
        'month_disabled',
        'temp',
      );
      return;
    }

    const timezone = this.config.timezone ?? DEFAULT_TIMEZONE;
    const currentGamingDate = getGamingDateKey(this.nowMs(), timezone);
    const currentGamingMonth = currentGamingDate.slice(0, 7);
    const trimmed = argsRaw.trim();

    let targetYearMonth: string;
    if (trimmed.length === 0) {
      const [yStr, mStr] = currentGamingMonth.split('-');
      const total = Number.parseInt(yStr!, 10) * 12 + (Number.parseInt(mStr!, 10) - 1) - 1;
      const prevYear = Math.floor(total / 12);
      const prevMonth = (((total % 12) + 12) % 12) + 1;
      targetYearMonth = `${prevYear}-${String(prevMonth).padStart(2, '0')}`;
    } else if (!isValidYearMonth(trimmed)) {
      await this.replySafely(
        event,
        `月份格式无效：「${escapeKMarkdown(trimmed)}」，请使用 \`YYYY-MM\` 格式（例如 \`!pubg month 2026-11\`），不填参数默认查询上个自然月。`,
        'month_invalid',
        'temp',
      );
      return;
    } else if (trimmed > currentGamingMonth) {
      await this.replySafely(
        event,
        `无法查询未来月份（\`${escapeKMarkdown(trimmed)}\`），当前最新可选月份为 \`${currentGamingMonth}\`（实时进度）。`,
        'month_future',
        'temp',
      );
      return;
    } else {
      targetYearMonth = trimmed;
    }

    if (!(await this.checkHeavyCommandCooldown(event, authorId))) {
      return;
    }

    const replyMsgId =
      event.msg_id && event.msg_id.trim().length > 0 ? event.msg_id.trim() : undefined;
    const monthOpts: PushMonthlySummaryOptions & { replyMsgId?: string } = {
      yearMonth: targetYearMonth,
      force: true,
      markAsSent: false,
      priority: 'high',
      ...(replyMsgId ? { replyMsgId } : {}),
    };
    const result = await this.monthlySummaryService.pushMonthlySummary(monthOpts);
    if (result.sent) {
      return;
    }

    if (result.skippedReason === 'invalid_month') {
      await this.replySafely(
        event,
        `月份格式无效：「${escapeKMarkdown(result.yearMonth)}」，请使用 \`YYYY-MM\` 格式（例如 \`!pubg month 2026-11\`）。`,
        'month_invalid',
        'temp',
      );
      return;
    }

    if (result.skippedReason === 'future_month') {
      await this.replySafely(
        event,
        `无法查询未来月份（\`${escapeKMarkdown(result.yearMonth)}\`），当前最新可选月份为 \`${currentGamingMonth}\`（实时进度）。`,
        'month_future',
        'temp',
      );
      return;
    }

    if (result.skippedReason === 'no_matches') {
      const msg = result.isRealtime
        ? `本月（\`${escapeKMarkdown(result.yearMonth)}\`）截至当前暂无已统计的对局记录，打完一局后再来查看吧！`
        : `\`${escapeKMarkdown(result.yearMonth)}\` 月暂无已统计的对局记录。`;
      await this.replySafely(event, msg, 'month_no_matches', 'temp');
      return;
    }

    await this.replySafely(
      event,
      `暂未能生成 \`${escapeKMarkdown(result.yearMonth)}\` 月度战报（原因：${result.skippedReason ?? '未知'}）。`,
      'month_skipped',
      'temp',
    );
  }

  private async handleHelp(event: KookEventPayload): Promise<void> {
    const lines = [
      'PUBG 战绩机器人指令说明：',
      '- `!pubg bind <PUBG_ID> [@用户|KOOK_ID] [备注名]`：绑定游戏账号（全员可用；代绑限管理员；同步全局跨频道生效）',
      '- `!pubg unbind [@用户|KOOK_ID] [--global]`：解除账号绑定（`--global` 仅限本人同步清全局绑定）',
      '- `!pubg watch <add|remove|list> [@用户|PUBG_ID] [备注]`：管理本频道常驻自动监控名单（旧别名 `add`/`remove`/`list` 仍可用）',
      '- `!pubg add <PUBG_ID> [备注名]`：`watch add` 等价别名',
      '- `!pubg remove <PUBG_ID>`：将玩家移出监控名单',
      '- `!pubg list`：`watch list` 等价别名（分区展示常驻/临时/仅自查）',
      '- `!pubg last [@用户|PUBG_ID]`：查询最新一局战绩图（省略查已绑定账号，支持 `@用户`）',
      '- `!pubg today [@用户|PUBG_ID|all]`：查询今日车队战况（默认查所在车队组；`all` 全频道总览）',
      '- `!pubg month [YYYY-MM]`：生成并推送月度战术战报长图（不填默认上月，支持查询当月实时进度）',
      '- `!pubg start`：开打时激活高频检测（大频道/未常驻玩家自动临时激活 26 分钟自动推图）',
      '- `!pubg pause`：暂停定时自动推送',
      '- `!pubg resume`：恢复定时自动推送',
      '- `!pubg status`：查看运行状态（规模等级、关注名额、车队数、配额与检测频率）',
      '- `!pubg ai`：查看或热切换 AI 点评范围与风格（别名 `!pubg llm`，支持 `scope` / `style` / `reset`）',
      '- `!pubg help`：显示本帮助信息',
    ];
    if (this.config.adminKookIds.length > 0) {
      lines.push('注：代绑 / `watch add|remove` / `remove` / `pause` / `resume` / `ai`（修改操作）仅限管理员执行。');
    }

    await this.replySafely(event, lines.join('\n'), 'help_ok', 'temp');
  }

  private async fetchPlayerSummaryByName(
    platform: PubgPlatform,
    pubgName: string,
  ): Promise<PubgPlayerSummary | null> {
    try {
      const summaries = await this.pubgClient.fetchPlayersByNames(platform, [pubgName], {
        priority: 'interactive',
      });
      return findSummaryByName(summaries, pubgName);
    } catch (err) {
      if (err instanceof PubgNotFoundError) {
        return null;
      }
      throw err;
    }
  }

  private async fetchPlayerSummaryById(
    platform: PubgPlatform,
    accountId: string,
  ): Promise<PubgPlayerSummary | null> {
    try {
      const summaries = await this.pubgClient.fetchPlayersByIds(platform, [accountId], {
        priority: 'interactive',
      });
      return findSummaryByAccountId(summaries, accountId);
    } catch (err) {
      if (err instanceof PubgNotFoundError) {
        return null;
      }
      throw err;
    }
  }

  private async replySafely(
    event: KookEventPayload,
    content: string,
    context: string,
    mode: 'temp' | 'reply' = 'reply',
  ): Promise<boolean> {
    const channelId = this.config.kookChannelId ?? event.target_id;
    let options: SendChannelMessageOptions | undefined;
    if (mode === 'temp') {
      options = { tempTargetId: event.author_id.trim() };
    } else if (event.msg_id && event.msg_id.trim().length > 0) {
      options = { replyMsgId: event.msg_id.trim() };
    }
    try {
      await this.kookClient.sendChannelMessage(channelId, content, options);
      return true;
    } catch (err) {
      this.logger.error(
        {
          err,
          msgId: event.msg_id,
          authorId: event.author_id,
          context,
        },
        'Failed to send KOOK command reply',
      );
      return false;
    }
  }
}

async function handlePublicKeyLeak(
  restClient: Pick<KookRestClient, 'sendChannelMessage'> & {
    deleteChannelMessage?: (msgId: string) => Promise<void>;
  },
  event: KookEventPayload,
  authorId: string,
  reason: KeyLeakDetectionReason,
  logger: LoggerLike,
): Promise<void> {
  // Never log event.content or any secret material.
  logger.warn(
    {
      channelId: event.target_id,
      authorId,
      msgId: event.msg_id,
      reason,
    },
    'Intercepted potential API key leak in public channel',
  );

  if (event.msg_id && event.msg_id.trim().length > 0 && restClient.deleteChannelMessage) {
    try {
      await restClient.deleteChannelMessage(event.msg_id.trim());
    } catch {
      // Missing delete permission or already removed must not block the warning.
    }
  }

  try {
    await restClient.sendChannelMessage(event.target_id, PUBLIC_KEY_LEAK_WARNING, {
      tempTargetId: authorId,
    });
  } catch (err) {
    logger.error(
      {
        err,
        channelId: event.target_id,
        authorId,
        msgId: event.msg_id,
        context: 'key_leak_warning',
      },
      'Failed to send public key leak warning',
    );
  }
}

export class MultiChannelCommandRouter {
  private readonly channelManager: ChannelManagerLike;
  private readonly restClient: MultiChannelCommandRouterOptions['restClient'];
  private readonly onboardingWizard?: MultiChannelCommandRouterOptions['onboardingWizard'];
  private readonly guildLifecycleService?: MultiChannelCommandRouterOptions['guildLifecycleService'];
  private readonly userBindingStore?: CommandUserBindingStoreLike;
  private readonly botUserId?: string | null;
  private readonly quotaGuard?: CommandQuotaGuardLike;
  private readonly onCommandActivity?: (channelId: string) => void;
  private readonly wakeChannelIfHibernated?: (channelId: string) => Promise<unknown>;
  private readonly handleClaimDm?: MultiChannelCommandRouterOptions['handleClaimDm'];
  private readonly superAdminKookIds: readonly string[];
  private readonly logger: LoggerLike;
  private readonly startedAtMs?: () => number | null;
  private readonly nowMs?: () => number;
  private readonly appVersion?: string;
  private readonly handlerCache = new WeakMap<ChannelRuntimeLike, KookCommandHandler>();

  constructor(options: MultiChannelCommandRouterOptions) {
    this.channelManager = options.channelManager;
    this.restClient = options.restClient;
    this.onboardingWizard = options.onboardingWizard;
    this.guildLifecycleService = options.guildLifecycleService;
    this.userBindingStore = options.userBindingStore;
    this.botUserId = options.botUserId;
    this.quotaGuard = options.quotaGuard;
    this.onCommandActivity = options.onCommandActivity;
    this.wakeChannelIfHibernated = options.wakeChannelIfHibernated;
    this.handleClaimDm = options.handleClaimDm;
    this.superAdminKookIds = options.superAdminKookIds ?? [];
    this.logger = options.logger ?? NOOP_LOGGER;
    this.startedAtMs = options.startedAtMs;
    this.nowMs = options.nowMs;
    this.appVersion = options.appVersion;
  }

  async handleEvent(event: KookEventPayload): Promise<void> {
    if (event.type === 255) {
      const lifecycle = extractGuildLifecycleEvent(event);
      if (lifecycle && this.guildLifecycleService) {
        if (lifecycle.type === 'self_joined_guild') {
          await this.guildLifecycleService.handleSelfJoinedGuild({
            guildId: lifecycle.guildId,
            ...(lifecycle.state !== undefined ? { state: lifecycle.state } : {}),
          });
          return;
        }
        if (lifecycle.type === 'self_exited_guild') {
          await this.guildLifecycleService.handleSelfExitedGuild(lifecycle.guildId);
          return;
        }
        if (lifecycle.type === 'deleted_channel') {
          await this.guildLifecycleService.handleDeletedChannel(
            lifecycle.guildId,
            lifecycle.channelId,
          );
          return;
        }
      }

      if (event.extra?.type === 'self_joined_guild') {
        await this.onboardingWizard?.handleGuildJoined(event);
        return;
      }

      if (event.extra?.type === 'message_btn_click') {
        await this.onboardingWizard?.handleButtonClick(event);
        return;
      }
      return;
    }

    if (event.extra?.author?.bot === true) {
      return;
    }
    if (event.type !== 1 && event.type !== 9) {
      return;
    }
    if (typeof event.author_id !== 'string' || event.author_id.trim().length === 0) {
      return;
    }
    if (typeof event.content !== 'string') {
      return;
    }

    const authorId = event.author_id.trim();

    if (event.channel_type === 'PERSON') {
      const parsed = parseCommand(event.content);
      if (parsed?.subcommand === 'admin') {
        await this.onboardingWizard?.handleAdminCommand(event);
        return;
      }
      if (parsed?.subcommand === 'claim') {
        const claimFn =
          this.handleClaimDm ??
          (this.guildLifecycleService
            ? (uid: string, gid: string) => this.guildLifecycleService!.handleClaimCommand(uid, gid)
            : null);
        if (claimFn) {
          const guildId = parsed.argsRaw.trim().split(/\s+/)[0] ?? '';
          const result = await claimFn(authorId, guildId);
          await this.sendDirectMessageReplySafely(event, authorId, result.message);
          return;
        }
      }
      await this.onboardingWizard?.handleDirectMessage(event);
      return;
    }

    if (event.channel_type !== 'GROUP') {
      return;
    }
    if (typeof event.target_id !== 'string' || event.target_id.trim().length === 0) {
      return;
    }

    // Key-leak guard executes BEFORE channel registration lookup to protect all guild channels.
    const isAwaitingKey = this.onboardingWizard?.isUserAwaitingKey(authorId) ?? false;
    const leakReason = detectPublicKeyLeak(event.content, isAwaitingKey);
    if (leakReason !== null) {
      await handlePublicKeyLeak(this.restClient, event, authorId, leakReason, this.logger);
      return;
    }

    const parsed = parseCommand(event.content);
    if (!parsed) {
      return;
    }

    if (parsed.subcommand === 'setup') {
      await this.onboardingWizard?.handleSetupCommand(event);
      return;
    }

    let runtime = this.channelManager.getChannel(event.target_id);
    if (!runtime && this.wakeChannelIfHibernated) {
      try {
        await this.wakeChannelIfHibernated(event.target_id);
      } catch (err) {
        this.logger.warn(
          { channelId: event.target_id, err },
          'Failed to wake hibernated channel on !pubg command',
        );
      }
      runtime = this.channelManager.getChannel(event.target_id);
    }

    if (!runtime || runtime.config.interactionMode !== 'interactive') {
      return;
    }

    await this.getOrCreateHandler(runtime).handleEvent(event);
  }

  private async sendDirectMessageReplySafely(
    event: KookEventPayload,
    authorId: string,
    text: string,
  ): Promise<void> {
    if (!this.restClient.sendDirectMessage) {
      return;
    }
    let chatCode =
      typeof event.extra?.code === 'string' && event.extra.code.trim().length > 0
        ? event.extra.code.trim()
        : undefined;
    try {
      if (!chatCode && this.restClient.createUserChat) {
        const chat = await this.restClient.createUserChat(authorId);
        if (chat.isTargetBlocked || chat.isBlocked) {
          return;
        }
        chatCode = chat.chatCode;
      }
      if (chatCode) {
        await this.restClient.sendDirectMessage(chatCode, text, { type: 9 });
      }
    } catch (err) {
      this.logger.warn({ authorId, err }, 'Failed to send DM reply for !pubg claim');
    }
  }

  private getOrCreateHandler(runtime: ChannelRuntimeLike): KookCommandHandler {
    const cached = this.handlerCache.get(runtime);
    if (cached) {
      return cached;
    }

    const tier = runtime.tier ?? runtime.config.tier;
    const sizeTier = runtime.sizeTier ?? runtime.config.sizeTier;
    const maxAutoWatch = runtime.maxAutoWatch ?? runtime.config.maxAutoWatch;
    const dailyMsgCap = runtime.dailyMsgCap ?? runtime.config.dailyMsgCap;

    const handler = new KookCommandHandler({
      rosterStore: runtime.rosterStore,
      matchStore: runtime.matchStore,
      ...(this.userBindingStore ? { userBindingStore: this.userBindingStore } : {}),
      ...(runtime.llmSettingsStore ? { llmSettingsStore: runtime.llmSettingsStore } : {}),
      pubgClient: runtime.pubgClient,
      kookClient: this.restClient,
      matchProcessor: runtime.matchProcessor,
      ...(runtime.dailySummaryService
        ? { dailySummaryService: runtime.dailySummaryService }
        : {}),
      ...(runtime.monthlySummaryService
        ? { monthlySummaryService: runtime.monthlySummaryService }
        : {}),
      ...(runtime.monthlySummaryEnabled !== undefined
        ? { monthlySummaryEnabled: runtime.monthlySummaryEnabled }
        : {}),
      poller: runtime.poller,
      config: {
        kookChannelId: runtime.channelId,
        pubgPlatform: runtime.config.pubgPlatform,
        adminKookIds: runtime.config.adminKookIds,
        superAdminKookIds: this.superAdminKookIds,
        interactionMode: runtime.config.interactionMode,
        adviceMode: runtime.config.adviceMode,
        source: runtime.config.source,
        timezone: runtime.config.timezone,
        ...(tier !== undefined ? { tier } : {}),
        ...(sizeTier !== undefined ? { sizeTier } : {}),
        ...(maxAutoWatch !== undefined ? { maxAutoWatch } : {}),
        ...(dailyMsgCap !== undefined ? { dailyMsgCap } : {}),
        ...(runtime.monthlySummaryEnabled !== undefined
          ? { monthlySummaryEnabled: runtime.monthlySummaryEnabled }
          : {}),
        pubgKeyFingerprint: runtime.pubgKeyFingerprint,
        getLlmCircuitState: () => runtime.llmCircuitBreaker?.getState().state,
        getActiveGroupCount: () =>
          runtime.dailySummaryService?.getActiveGroupCount?.() ??
          runtime.getHealthSnapshot?.().activeGroupCount,
        resetHealthError: () => runtime.resetHealthError(),
        ...(runtime.config.llm
          ? {
              llm: {
                model: runtime.config.llm.model,
                scope: runtime.config.llm.scope,
                style: runtime.config.llm.style,
              },
            }
          : {}),
      },
      ...(this.botUserId !== undefined ? { botUserId: this.botUserId } : {}),
      ...(this.quotaGuard ? { quotaGuard: this.quotaGuard } : {}),
      ...(this.onCommandActivity ? { onCommandActivity: this.onCommandActivity } : {}),
      logger: this.logger,
      ...(this.startedAtMs ? { startedAtMs: this.startedAtMs } : {}),
      ...(this.nowMs ? { nowMs: this.nowMs } : {}),
      ...(this.appVersion ? { appVersion: this.appVersion } : {}),
    });

    this.handlerCache.set(runtime, handler);
    return handler;
  }
}
