import type { LlmCircuitBreakerState } from '../advice/llm-circuit-breaker.js';
import type { ChannelSource } from '../config/channels-config.js';
import type { AppConfig, LlmScope, LlmStyle } from '../config/env.js';
import type { DailySummaryService } from '../pipeline/daily-summary.js';
import type { MatchProcessor } from '../pipeline/match-processor.js';
import { isValidYearMonth, type MonthlySummaryService } from '../pipeline/monthly-summary.js';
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
import { formatDisplayVersion } from '../version/version.js';
import type {
  ChannelHealthSnapshot,
  ChannelHealthStatus,
  ChannelManagerLike,
  ChannelRuntimeLike,
  GlobalHealthChannelSummary,
  GlobalHealthSummary,
  OnboardingWizard,
} from './onboarding-wizard.js';
import {
  KookApiError,
  type KookRestClient,
  type SendChannelMessageOptions,
} from './rest-client.js';
import type { KookEventPayload, LoggerLike } from './ws-client.js';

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
  monthlySummaryEnabled?: boolean;
  superAdminKookIds?: readonly string[];
  pubgKeyFingerprint?: string;
  getLlmCircuitState?: () => LlmCircuitBreakerState | undefined;
  resetHealthError?: () => void;
  llm?: {
    model: string;
    scope: LlmScope;
    style: LlmStyle;
  };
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
  >;
  matchStore: Pick<MatchStore, 'isAutoPushPaused' | 'setAutoPushPaused' | 'getStats'>;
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
  dailySummaryService?: Pick<DailySummaryService, 'pushDailySummary'>;
  monthlySummaryService?: Pick<MonthlySummaryService, 'pushMonthlySummary'> &
    Partial<Pick<MonthlySummaryService, 'getLastSentStatus'>>;
  monthlySummaryEnabled?: boolean;
  poller: Pick<MatchPoller, 'bootstrapPlayerMatches'> & {
    getScheduleStatus?: () => PollScheduleStatus;
    activateFastPolling?: () => ActivateFastPollingResult;
  };
  config: KookCommandHandlerConfig;
  logger?: LoggerLike;
  startedAtMs?: () => number | null;
  nowMs?: () => number;
  appVersion?: string;
  isUserAwaitingKey?: (userId: string) => boolean;
}

export interface MultiChannelCommandRouterOptions {
  channelManager: ChannelManagerLike;
  restClient: Pick<KookRestClient, 'sendChannelMessage' | 'deleteChannelMessage'>;
  onboardingWizard?: Pick<
    OnboardingWizard,
    | 'handleGuildJoined'
    | 'handleSetupCommand'
    | 'handleDirectMessage'
    | 'handleButtonClick'
    | 'handleAdminCommand'
    | 'isUserAwaitingKey'
  >;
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

export class KookCommandHandler {
  private readonly rosterStore: KookCommandHandlerOptions['rosterStore'];
  private readonly matchStore: KookCommandHandlerOptions['matchStore'];
  private readonly llmSettingsStore?: KookCommandHandlerOptions['llmSettingsStore'];
  private readonly pubgClient: KookCommandHandlerOptions['pubgClient'];
  private readonly kookClient: KookCommandHandlerOptions['kookClient'];
  private readonly matchProcessor: KookCommandHandlerOptions['matchProcessor'];
  private readonly dailySummaryService?: KookCommandHandlerOptions['dailySummaryService'];
  private readonly monthlySummaryService?: KookCommandHandlerOptions['monthlySummaryService'];
  private readonly monthlySummaryEnabled: boolean;
  private readonly poller: KookCommandHandlerOptions['poller'];
  private readonly config: KookCommandHandlerConfig;
  private readonly logger: LoggerLike;
  private readonly nowMs: () => number;
  private readonly startedAtMs: () => number | null;
  private readonly fallbackStartedAtMs: number;
  private readonly appVersion?: string;
  private readonly isUserAwaitingKey?: (userId: string) => boolean;

  constructor(options: KookCommandHandlerOptions) {
    this.rosterStore = options.rosterStore;
    this.matchStore = options.matchStore;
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
        await this.handleUnbind(event, authorId);
        return;
      case 'remove':
        await this.handleRemove(event, authorId, parsed.argsRaw);
        return;
      case 'list':
        await this.handleList(event);
        return;
      case 'last':
        await this.handleLast(event, authorId, parsed.argsRaw);
        return;
      case 'today':
        await this.handleToday(event);
        return;
      case 'month':
        await this.handleMonth(event, parsed.argsRaw);
        return;
      case 'start':
        await this.handleStart(event);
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

    const { player, isNew } = this.rosterStore.upsertPlayer({
      accountId: summary.accountId,
      pubgName: summary.name || parsedArgs.pubgName,
      platform: summary.platform,
      ...(parsedArgs.alias !== undefined ? { displayName: parsedArgs.alias } : {}),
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

    const aliasUpdatedNote = parsedArgs.alias !== undefined ? '，已更新备注名' : '';
    await this.replySafely(
      event,
      `玩家 ${safePlayerName}${aliasText}（平台：${player.platform}）已在监控名单中${aliasUpdatedNote}。`,
      'add_existing',
    );
  }

  private async handleBind(
    event: KookEventPayload,
    authorId: string,
    argsRaw: string,
  ): Promise<void> {
    const parsedArgs = parseNameAndAlias(argsRaw);
    if (!parsedArgs) {
      await this.replySafely(event, '用法：`!pubg bind <PUBG_ID> [备注名]`', 'bind_usage', 'temp');
      return;
    }

    const platform = this.config.pubgPlatform;
    const prevBound = this.rosterStore.findByKookUserId(authorId);

    const existing =
      this.rosterStore.findByPubgName(parsedArgs.pubgName, platform, true) ??
      this.rosterStore.findByPubgName(parsedArgs.pubgName, undefined, true);

    if (existing) {
      if (existing.kookUserId !== null && existing.kookUserId !== authorId) {
        await this.replySafely(
          event,
          `绑定失败：玩家「${escapeKMarkdown(existing.pubgName)}」已被其他 KOOK 用户绑定，无法抢占（如需转移请先由原用户执行 \`!pubg unbind\`）。`,
          'bind_claimed_by_other',
        );
        return;
      }

      if (existing.isActive) {
        const bindResult = this.rosterStore.bindKookUser(existing.accountId, authorId);
        if (!bindResult.ok) {
          await this.replySafely(
            event,
            `绑定失败：玩家「${escapeKMarkdown(existing.pubgName)}」已被其他 KOOK 用户绑定，无法抢占。`,
            'bind_claimed_by_other',
          );
          return;
        }

        let finalPlayer: TrackedPlayer = bindResult.player;
        if (parsedArgs.alias !== undefined) {
          finalPlayer = this.rosterStore.upsertPlayer({
            accountId: finalPlayer.accountId,
            pubgName: finalPlayer.pubgName,
            platform: finalPlayer.platform,
            displayName: parsedArgs.alias,
          }).player;
        }

        await this.replyBindSuccess(event, finalPlayer, prevBound, {
          aliasProvided: parsedArgs.alias !== undefined,
          baselinedCount: null,
        });
        return;
      }
    }

    const lookupPlatform = existing?.platform ?? platform;
    const summary = existing
      ? ((await this.fetchPlayerSummaryById(existing.platform, existing.accountId)) ??
        (await this.fetchPlayerSummaryByName(existing.platform, parsedArgs.pubgName)))
      : await this.fetchPlayerSummaryByName(platform, parsedArgs.pubgName);
    if (!summary) {
      await this.replySafely(
        event,
        `未在 ${lookupPlatform} 平台找到玩家「${escapeKMarkdown(parsedArgs.pubgName)}」，请检查 PUBG ID 拼写（区分大小写）后重试。`,
        'bind_not_found',
      );
      return;
    }

    // Check by accountId before mutating to prevent hijacking a renamed/reassigned player's row
    const existingById = this.rosterStore.findByAccountId(summary.accountId);
    if (existingById && existingById.kookUserId !== null && existingById.kookUserId !== authorId) {
      await this.replySafely(
        event,
        `绑定失败：玩家「${escapeKMarkdown(summary.name || parsedArgs.pubgName)}」已被其他 KOOK 用户绑定，无法抢占（如需转移请先由原用户执行 \`!pubg unbind\`）。`,
        'bind_claimed_by_other',
      );
      return;
    }

    const { player, isNew } = this.rosterStore.upsertPlayer({
      accountId: summary.accountId,
      pubgName: summary.name || parsedArgs.pubgName,
      platform: summary.platform,
      ...(parsedArgs.alias !== undefined ? { displayName: parsedArgs.alias } : {}),
    });

    let baselinedCount: number | null = null;
    if (isNew) {
      baselinedCount = this.poller.bootstrapPlayerMatches(summary.matchIds);
    }

    const bindResult = this.rosterStore.bindKookUser(player.accountId, authorId);
    if (!bindResult.ok) {
      await this.replySafely(
        event,
        `绑定失败：玩家「${escapeKMarkdown(player.pubgName)}」已被其他 KOOK 用户绑定，无法抢占。`,
        'bind_claimed_by_other',
      );
      return;
    }

    await this.replyBindSuccess(event, bindResult.player, prevBound, {
      aliasProvided: parsedArgs.alias !== undefined,
      baselinedCount,
    });
  }

  private async replyBindSuccess(
    event: KookEventPayload,
    player: TrackedPlayer,
    prevBound: TrackedPlayer | null,
    details: { aliasProvided: boolean; baselinedCount: number | null },
  ): Promise<void> {
    const aliasText = formatAliasSuffix(player.displayName);
    const safePlayerName = escapeKMarkdown(player.pubgName);
    const baselineNote =
      details.baselinedCount !== null ? `，已基线化 ${details.baselinedCount} 场历史对局` : '';

    if (prevBound && prevBound.accountId !== player.accountId) {
      await this.replySafely(
        event,
        `已将你的 KOOK 账号绑定从「${escapeKMarkdown(prevBound.pubgName)}」迁移至「${safePlayerName}」${aliasText}（平台：${player.platform}${baselineNote}）。`,
        'bind_migrated',
      );
      return;
    }

    if (prevBound && prevBound.accountId === player.accountId) {
      const aliasUpdated = details.aliasProvided ? '，已更新备注名' : '';
      await this.replySafely(
        event,
        `你的 KOOK 账号已绑定至「${safePlayerName}」${aliasText}（平台：${player.platform}）${aliasUpdated}。`,
        'bind_unchanged',
      );
      return;
    }

    await this.replySafely(
      event,
      `绑定成功：你的 KOOK 账号已绑定至 PUBG 玩家「${safePlayerName}」${aliasText}（平台：${player.platform}${baselineNote}）。`,
      'bind_created',
    );
  }

  private async handleUnbind(event: KookEventPayload, authorId: string): Promise<void> {
    const bound = this.rosterStore.findByKookUserId(authorId);
    const unbound = this.rosterStore.unbindKookUser(authorId);

    if (!unbound) {
      await this.replySafely(event, '你当前尚未绑定任何 PUBG 账号。', 'unbind_none');
      return;
    }

    if (bound) {
      await this.replySafely(
        event,
        `已解除你与 PUBG 玩家「${escapeKMarkdown(bound.pubgName)}」的绑定（该玩家仍保留在监控名单中）。`,
        'unbind_ok',
      );
      return;
    }

    await this.replySafely(event, '已解除你的 KOOK 账号绑定。', 'unbind_ok');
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

    const lines = [
      `当前监控玩家（共 ${players.length} 人）｜自动推送：${pushState}`,
      ...players.map((player, index) => {
        const aliasText = formatAliasSuffix(player.displayName);
        const bindLabel = player.kookUserId ? '已绑定' : '未绑定';
        return `${index + 1}. ${escapeKMarkdown(player.pubgName)}${aliasText} [${player.platform}] · ${bindLabel}`;
      }),
    ];

    await this.replySafely(event, lines.join('\n'), 'list_ok');
  }

  private async handleLast(
    event: KookEventPayload,
    authorId: string,
    argsRaw: string,
  ): Promise<void> {
    const pubgNameArg = parseFirstToken(argsRaw);
    let targetAccountId: string;
    let targetName: string;
    let targetPlatform: PubgPlatform;
    let matchIds: string[];

    if (!pubgNameArg) {
      const bound = this.rosterStore.findByKookUserId(authorId);
      if (!bound) {
        await this.replySafely(
          event,
          '你尚未绑定 PUBG 账号，请使用 `!pubg last <PUBG_ID>` 指定玩家，或先执行 `!pubg bind <PUBG_ID>` 绑定自己的账号。',
          'last_unbound',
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

      if (summary.name && summary.name !== bound.pubgName) {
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

    const result = await this.matchProcessor.processMatch(latestMatchId, targetPlatform, {
      force: true,
      focusAccountId: targetAccountId,
    });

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
    const activeCount = this.rosterStore.listActive().length;
    const paused = this.matchStore.isAutoPushPaused();
    const timezone = this.config.timezone ?? DEFAULT_TIMEZONE;
    const lastPollText = stats.lastPollAt ? formatTimestamp(stats.lastPollAt, timezone) : '尚未轮询';

    const bootAt = this.startedAtMs() ?? this.fallbackStartedAtMs;
    const uptimeText = formatUptimeChinese(this.nowMs() - bootAt);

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
      `- **本次运行时长**：\`${uptimeText}\``,
      pubgApiLine,
      ...(keyFpLine ? [keyFpLine] : []),
      `- **交互模式**：\`${this.config.interactionMode}\``,
      `- **自动推送**：${paused ? '⏸️ 已暂停' : '🟢 运行中'}`,
      ...(scheduleLine ? [scheduleLine] : []),
      `- **监控玩家**：${activeCount} 人`,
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

  private async handleStart(event: KookEventPayload): Promise<void> {
    const paused = this.matchStore.isAutoPushPaused();
    const pausedWarning = paused
      ? '\n> ⚠️ 注意：当前自动推送处于暂停状态，请先执行 `!pubg resume` 恢复推送。'
      : '';

    if (!this.poller.activateFastPolling) {
      await this.replySafely(
        event,
        `⚡ 当前已处于默认高频检测模式。${pausedWarning}`,
        'start_fixed',
      );
      return;
    }

    const result = this.poller.activateFastPolling();
    const currentText = formatIntervalChinese(result.status.currentIntervalSec);
    if (!result.activated) {
      await this.replySafely(
        event,
        `⚡ 当前未启用分时段计划表，机器人已处于固定 \`${currentText}\` 高频检测模式。${pausedWarning}`,
        'start_fixed',
      );
      return;
    }

    const idleMins = result.status.activeIdleMinutes;
    const scheduledText = formatIntervalChinese(
      result.status.scheduledIntervalSec ?? result.status.currentIntervalSec,
    );
    const headline = result.alreadyActive
      ? `🔥 已刷新高频检测窗口：保持每 \`${currentText}\` 检测一次（若连续 \`${idleMins}\` 分钟无新对局结束，将自动恢复当前时段计划 \`${scheduledText}\`）。`
      : `🔥 已切换至高频检测模式：每 \`${currentText}\` 检测一次（若连续 \`${idleMins}\` 分钟无新对局结束，将自动恢复当前时段计划 \`${scheduledText}\`）。`;

    await this.replySafely(event, `${headline}${pausedWarning}`, 'start_ok');
  }

  private async handleToday(event: KookEventPayload): Promise<void> {
    if (!this.dailySummaryService) {
      await this.replySafely(event, '今日战况统计功能暂未启用。', 'today_disabled');
      return;
    }

    const result = await this.dailySummaryService.pushDailySummary({ force: true });
    if (result.sent) {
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

  private async handleMonth(event: KookEventPayload, argsRaw: string): Promise<void> {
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

    const result = await this.monthlySummaryService.pushMonthlySummary({
      yearMonth: targetYearMonth,
      force: true,
      markAsSent: false,
      priority: 'high',
    });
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
      '- `!pubg add <PUBG_ID> [备注名]`：添加玩家到监控名单（不绑定发送者）',
      '- `!pubg bind <PUBG_ID> [备注名]`：绑定你的 KOOK 账号到该 PUBG 玩家（1:1）',
      '- `!pubg unbind`：解除你的 KOOK 账号绑定（保留监控）',
      '- `!pubg remove <PUBG_ID>`：将玩家移出监控名单',
      '- `!pubg list`：查看当前监控名单与推送状态',
      '- `!pubg last [PUBG_ID]`：手动查询并推送最新一局战绩图（不填 ID 使用已绑定账号）',
      '- `!pubg today`：立即生成并推送今日战况汇总图与表现简评',
      '- `!pubg month [YYYY-MM]`：生成并推送月度战术战报长图（不填默认上月，支持查询当月实时进度）',
      '- `!pubg start`：开打时手动切换至高频检测模式（2 分钟/次，连续无新对局后自动恢复计划频率）',
      '- `!pubg pause`：暂停定时自动推送',
      '- `!pubg resume`：恢复定时自动推送',
      '- `!pubg status`：查看机器人运行状态（运行时长、PUBG API 延迟与当前检测频率）',
      '- `!pubg ai`：查看或热切换 AI 点评范围与风格（别名 `!pubg llm`，支持 `scope` / `style` / `reset`）',
      '- `!pubg help`：显示本帮助信息',
    ];
    if (this.config.adminKookIds.length > 0) {
      lines.push('注：`remove` / `pause` / `resume` / `ai`（修改操作）仅限管理员执行。');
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
    this.superAdminKookIds = options.superAdminKookIds ?? [];
    this.logger = options.logger ?? NOOP_LOGGER;
    this.startedAtMs = options.startedAtMs;
    this.nowMs = options.nowMs;
    this.appVersion = options.appVersion;
  }

  async handleEvent(event: KookEventPayload): Promise<void> {
    if (event.type === 255 && event.extra?.type === 'self_joined_guild') {
      await this.onboardingWizard?.handleGuildJoined(event);
      return;
    }

    if (event.type === 255 && event.extra?.type === 'message_btn_click') {
      await this.onboardingWizard?.handleButtonClick(event);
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

    const runtime = this.channelManager.getChannel(event.target_id);
    if (!runtime || runtime.config.interactionMode !== 'interactive') {
      return;
    }

    await this.getOrCreateHandler(runtime).handleEvent(event);
  }

  private getOrCreateHandler(runtime: ChannelRuntimeLike): KookCommandHandler {
    const cached = this.handlerCache.get(runtime);
    if (cached) {
      return cached;
    }

    const handler = new KookCommandHandler({
      rosterStore: runtime.rosterStore,
      matchStore: runtime.matchStore,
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
        ...(runtime.monthlySummaryEnabled !== undefined
          ? { monthlySummaryEnabled: runtime.monthlySummaryEnabled }
          : {}),
        pubgKeyFingerprint: runtime.pubgKeyFingerprint,
        getLlmCircuitState: () => runtime.llmCircuitBreaker?.getState().state,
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
      logger: this.logger,
      ...(this.startedAtMs ? { startedAtMs: this.startedAtMs } : {}),
      ...(this.nowMs ? { nowMs: this.nowMs } : {}),
      ...(this.appVersion ? { appVersion: this.appVersion } : {}),
    });

    this.handlerCache.set(runtime, handler);
    return handler;
  }
}
