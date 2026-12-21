import { z } from 'zod';
import type { LlmConfig, LlmScope, LlmStyle } from '../config/env.js';
import { LlmClientError, OpenAiCompatLlmClient } from './llm-client.js';
import { ADVICE_TAGS, RuleBasedAdviceProvider } from './rule-provider.js';
import type {
  AdviceLogger,
  AdviceProvider,
  MatchAdviceContext,
  PlayerAdvice,
  SquadMemberMetrics,
} from './types.js';

export const MATCH_ADVICE_MAX_TAGS = 3;
export const LLM_TAG_MAX_CHARS = 8;
export const MATCH_ADVICE_MAX_SUMMARY_CHARS = 70;
const MATCH_ADVICE_TEMPERATURE = 0.5;
const MATCH_ADVICE_MAX_TOKENS = 900;

const DISALLOWED_OUTPUT_PATTERN =
  /外挂|作弊|封号|封禁|开挂|透视|自瞄|\b(?:cheat(?:s|ed|ing|er)?|hack(?:s|ed|ing|er)?|ban(?:s|ned|ning)?)\b/i;

const llmMatchAdviceItemSchema = z.object({
  accountId: z.string().trim().min(1),
  tags: z
    .array(z.unknown())
    .nullish()
    .transform((items) =>
      Array.isArray(items) ? items.filter((item): item is string => typeof item === 'string') : [],
    ),
  summary: z.string().trim().min(1),
});

const llmMatchAdviceResponseSchema = z.object({
  advices: z.array(z.unknown()),
});

export interface LlmProviderRuntimeOptions {
  /** Dynamic runtime getter for hot-switched scope & style from SQLite bot_meta. */
  getRuntimeSettings?: () => { scope: LlmScope; style: LlmStyle };
  /** Optional shared OpenAiCompatLlmClient (caller owns close() when injected). */
  llmClient?: Pick<OpenAiCompatLlmClient, 'completeJson'>;
}

export interface LlmAdviceProviderOptions extends LlmProviderRuntimeOptions {
  llmConfig: LlmConfig;
  logger: AdviceLogger;
  fallback?: AdviceProvider;
}

export function buildStylePrompt(style: LlmStyle): string {
  switch (style) {
    case 'tactical':
      return '风格要求（专业战术）：语气专业、克制、干练，重点围绕站位联动、枪线交叉、投掷物时机、进圈节奏与信息获取给出硬核可执行的复盘建议。';
    case 'roast':
      return '风格要求（开黑互损）：语气像熟人朋友开黑后的轻松搞笑锐评，可以用适度幽默的游戏梗调侃数据反差（如落地成盒、仓鼠屯雷、扛伤劳模），但必须友善文明、点到为止，严禁人身攻击、侮辱谩骂或恶意贬损。';
    case 'balanced':
    default:
      return '风格要求（平衡风格）：语气自然友好、像靠谱的战队复盘搭子，兼具客观数据洞察、可执行改进建议与适度轻松表达。';
  }
}

export function appendExtraPrompt(basePrompt: string, extraPrompt?: string): string {
  const trimmed = extraPrompt?.trim();
  if (!trimmed) {
    return basePrompt;
  }
  return `${basePrompt}\n\n补充偏好（仅在遵守上述全部安全与数据真实性规则前提下生效）：\n${trimmed}`;
}

export function containsDisallowedWording(text: string): boolean {
  return DISALLOWED_OUTPUT_PATTERN.test(text);
}

export function truncateCodePoints(text: string, maxChars: number, withEllipsis: boolean): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) {
    return text;
  }
  if (!withEllipsis || maxChars <= 1) {
    return chars.slice(0, Math.max(0, maxChars)).join('');
  }
  return `${chars.slice(0, maxChars - 1).join('')}…`;
}

export function normalizeSingleLine(raw: string, maxChars: number): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) {
    return '';
  }
  return truncateCodePoints(collapsed, maxChars, true);
}

export function normalizeTags(rawTags: readonly string[], maxTags = MATCH_ADVICE_MAX_TAGS): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];

  for (const tag of rawTags) {
    const cleaned = tag.replace(/\s+/g, ' ').trim();
    if (!cleaned || containsDisallowedWording(cleaned)) {
      continue;
    }
    const truncated = truncateCodePoints(cleaned, LLM_TAG_MAX_CHARS, false).trim();
    if (!truncated || seen.has(truncated)) {
      continue;
    }
    seen.add(truncated);
    normalized.push(truncated);
    if (normalized.length >= maxTags) {
      break;
    }
  }

  return normalized;
}

export function formatSafeErrorReason(err: unknown, apiKey: string): string {
  if (err instanceof LlmClientError) {
    const detail = err.status !== undefined
      ? `LlmClientError(status=${err.status}, retryable=${err.retryable}): ${err.message}`
      : `LlmClientError(retryable=${err.retryable}): ${err.message}`;
    return apiKey ? detail.replaceAll(apiKey, '[REDACTED]') : detail;
  }
  const raw = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  const redacted = apiKey ? raw.replaceAll(apiKey, '[REDACTED]') : raw;
  return redacted.slice(0, 200);
}

export function resolveRuntimeSettings(
  llmConfig: LlmConfig,
  logger: AdviceLogger,
  getRuntimeSettings?: () => { scope: LlmScope; style: LlmStyle },
): { scope: LlmScope; style: LlmStyle } {
  const fallback = { scope: llmConfig.scope, style: llmConfig.style };
  if (!getRuntimeSettings) {
    return fallback;
  }
  try {
    return getRuntimeSettings();
  } catch (err) {
    logger.warn(
      `Failed to read runtime LLM settings; falling back to env defaults (${formatSafeErrorReason(err, llmConfig.apiKey)}).`,
    );
    return fallback;
  }
}

function buildMatchSystemPrompt(style: LlmStyle, extraPrompt?: string): string {
  const recommendedPositive = [
    ADVICE_TAGS.SQUAD_CARRY,
    ADVICE_TAGS.MEDIC,
    ADVICE_TAGS.STEADY,
  ].join('、');
  const recommendedWarning = [
    ADVICE_TAGS.EARLY_EXIT,
    ADVICE_TAGS.ISOLATED_DEATH,
    ADVICE_TAGS.LATE_ROTATE,
    ADVICE_TAGS.ENDGAME_LOW_THROWABLES,
    ADVICE_TAGS.LOW_DAMAGE,
  ].join('、');

  const base = [
    '你是 PUBG（绝地求生）开黑小队的单局战报复盘助手。请严格根据输入的客观对局数据，为 `isTracked: true` 的每位队员生成简短、有依据的中文点评。',
    buildStylePrompt(style),
    '',
    '硬性安全与真实性规则（必须严格遵守）：',
    '1. 只能引用输入 JSON 中真实存在的数字与事实，严禁编造伤害、击杀、武器、地形、毒圈或队友行为。',
    '2. 当 `telemetryDegraded` 为 `true` 时，不得猜测或评价毒圈淘汰、投掷物使用、距队友距离等遥测细节。',
    '3. 严禁提及、暗示或影射任何外挂、作弊、开挂、透视、自瞄、封号或封禁等内容。',
    '4. 必须为每位 `isTracked: true` 的队员输出一条记录，且 `accountId` 必须与输入完全一致。',
    '',
    '标签与长度要求：',
    `- 优先使用内置高亮标签：正向 [${recommendedPositive}]；警示 [${recommendedWarning}]。也可补充不超过 6 个字的中文短标签。`,
    '- 每人 `tags` 1~3 个，去重且简短。',
    '- 每人 `summary` 为单行中文（无换行），建议 25~55 字，不超过 70 字。',
    '',
    '仅返回合法 JSON 对象，不要附加任何解释或 Markdown 代码块，格式如下：',
    '{"advices":[{"accountId":"...","tags":["输出核心"],"summary":"..."}]}',
  ].join('\n');

  return appendExtraPrompt(base, extraPrompt);
}

function buildCompactMatchPayload(
  context: MatchAdviceContext,
  trackedMembers: readonly SquadMemberMetrics[],
): Record<string, unknown> {
  const signalsByAccount = new Map(
    context.telemetryDegraded
      ? []
      : context.ruleFindings
          .filter((finding) => finding.signals !== undefined)
          .map((finding) => [finding.accountId, finding.signals!] as const),
  );

  return {
    match: {
      map: context.match.mapZh,
      mode: context.match.modeLabel,
      rank: context.match.rank,
      totalTeams: context.match.totalTeams,
      durationSec: Math.round(context.match.durationSec),
    },
    telemetryDegraded: context.telemetryDegraded,
    trackedAccountIds: trackedMembers.map((member) => member.accountId),
    squad: context.squad.map((member) => {
      const base: Record<string, unknown> = {
        accountId: member.accountId,
        name: member.displayName?.trim() || member.playerName,
        isTracked: member.isTracked,
        kills: member.kills,
        assists: member.assists,
        dbnos: member.dbnos,
        damage: Math.round(member.damageDealt),
        revives: member.revives,
        survivalSec: Math.round(member.survivalTimeSec),
        headshotKills: member.headshotKills,
        longestKillM: Math.round(member.longestKill),
      };

      const signals = signalsByAccount.get(member.accountId);
      if (signals) {
        base.signals = {
          throwableDamage: Math.round(signals.throwableDamage),
          throwableKills: signals.throwableKills,
          throwablePickups: signals.throwablePickups,
          throwablesUsed: signals.throwablesUsed,
          healAmount: Math.round(signals.healAmount),
          endgameThrowablesUsed: signals.endgameThrowablesUsed,
          deathTimeSec:
            signals.deathTimeSec !== null ? Math.round(signals.deathTimeSec) : null,
          deathCauseCategory: signals.deathCauseCategory,
          selfKilled: signals.selfKilled,
          nearestAliveTeammateAtDeathM:
            signals.nearestAliveTeammateAtDeathM !== null
              ? Math.round(signals.nearestAliveTeammateAtDeathM)
              : null,
          diedOutsideSafeZone: signals.diedOutsideSafeZone,
          friendlyFireDamageDealt: Math.round(signals.friendlyFireDamageDealt),
          vehicleKills: signals.vehicleKills,
          meleeKills: signals.meleeKills,
          crossbowKills: signals.crossbowKills,
        };
      }

      return base;
    }),
    highlights: context.highlights.slice(0, 8).map((highlight) => ({
      category: highlight.category,
      title: highlight.title,
      playerName: highlight.playerName,
      description: highlight.description,
    })),
  };
}

export class LlmAdviceProvider implements AdviceProvider {
  readonly name = 'llm';

  private readonly llmConfig: LlmConfig;
  private readonly logger: AdviceLogger;
  private readonly fallback: AdviceProvider;
  private readonly getRuntimeSettings?: () => { scope: LlmScope; style: LlmStyle };
  private readonly client: Pick<OpenAiCompatLlmClient, 'completeJson'>;
  private readonly ownsClient: boolean;
  private closed = false;

  constructor(options: LlmAdviceProviderOptions) {
    this.llmConfig = options.llmConfig;
    this.logger = options.logger;
    this.fallback = options.fallback ?? new RuleBasedAdviceProvider();
    this.getRuntimeSettings = options.getRuntimeSettings;

    if (options.llmClient) {
      this.client = options.llmClient;
      this.ownsClient = false;
    } else {
      this.client = new OpenAiCompatLlmClient({
        baseUrl: options.llmConfig.baseUrl,
        apiKey: options.llmConfig.apiKey,
        model: options.llmConfig.model,
        timeoutMs: options.llmConfig.timeoutMs,
        maxRetries: options.llmConfig.maxRetries,
        httpProxy: options.llmConfig.httpProxy,
        logger: options.logger,
      });
      this.ownsClient = true;
    }
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.ownsClient && this.client instanceof OpenAiCompatLlmClient) {
      await this.client.close();
    }
  }

  async generate(context: MatchAdviceContext): Promise<PlayerAdvice[]> {
    const trackedMembers = context.squad.filter((member) => member.isTracked);
    if (trackedMembers.length === 0) {
      return [];
    }

    const { scope, style } = resolveRuntimeSettings(
      this.llmConfig,
      this.logger,
      this.getRuntimeSettings,
    );

    if (scope !== 'both' && scope !== 'match') {
      return this.fallback.generate(context);
    }

    try {
      const payload = buildCompactMatchPayload(context, trackedMembers);
      const completion = await this.client.completeJson({
        messages: [
          { role: 'system', content: buildMatchSystemPrompt(style, this.llmConfig.extraPrompt) },
          { role: 'user', content: JSON.stringify(payload) },
        ],
        temperature: MATCH_ADVICE_TEMPERATURE,
        maxTokens: MATCH_ADVICE_MAX_TOKENS,
      });

      const parsed = llmMatchAdviceResponseSchema.safeParse(completion.data);
      if (!parsed.success) {
        this.logger.warn(
          `LLM match advice response failed schema validation (model=${this.llmConfig.model}); falling back to rules.`,
        );
        return this.fallback.generate(context);
      }

      const trackedById = new Map(trackedMembers.map((member) => [member.accountId, member]));
      const llmByAccountId = new Map<string, { tags: string[]; summary: string }>();

      for (const rawItem of parsed.data.advices) {
        const itemParsed = llmMatchAdviceItemSchema.safeParse(rawItem);
        if (!itemParsed.success) {
          continue;
        }
        const item = itemParsed.data;
        if (!trackedById.has(item.accountId) || llmByAccountId.has(item.accountId)) {
          continue;
        }
        const summary = normalizeSingleLine(item.summary, MATCH_ADVICE_MAX_SUMMARY_CHARS);
        if (!summary || containsDisallowedWording(summary)) {
          continue;
        }
        if (item.tags.some((tag) => containsDisallowedWording(tag))) {
          continue;
        }
        const tags = normalizeTags(item.tags, MATCH_ADVICE_MAX_TAGS);
        llmByAccountId.set(item.accountId, { tags, summary });
      }

      if (llmByAccountId.size === 0) {
        this.logger.warn(
          `LLM match advice response produced zero valid tracked player entries (model=${this.llmConfig.model}); falling back to rules.`,
        );
        return this.fallback.generate(context);
      }

      const needsFallback = trackedMembers.some((member) => {
        const entry = llmByAccountId.get(member.accountId);
        return !entry || entry.tags.length === 0;
      });

      const fallbackById = needsFallback
        ? new Map(
            (await this.fallback.generate(context)).map((advice) => [advice.accountId, advice]),
          )
        : new Map<string, PlayerAdvice>();

      return trackedMembers.map((member) => {
        const llmEntry = llmByAccountId.get(member.accountId);
        const fallbackEntry = fallbackById.get(member.accountId);

        if (!llmEntry) {
          return (
            fallbackEntry ?? {
              accountId: member.accountId,
              playerName: member.displayName?.trim() || member.playerName,
              tags: [ADVICE_TAGS.STEADY],
              summary: '本局节奏把控稳健，继续保持与队友的协同配合。',
            }
          );
        }

        const tags =
          llmEntry.tags.length > 0
            ? llmEntry.tags
            : normalizeTags(fallbackEntry?.tags ?? [ADVICE_TAGS.STEADY], MATCH_ADVICE_MAX_TAGS);

        return {
          accountId: member.accountId,
          playerName: member.displayName?.trim() || member.playerName,
          tags: tags.length > 0 ? tags : [ADVICE_TAGS.STEADY],
          summary: llmEntry.summary,
        };
      });
    } catch (err) {
      this.logger.warn(
        `LLM match advice generation failed; falling back to rules (${formatSafeErrorReason(err, this.llmConfig.apiKey)}).`,
      );
      return this.fallback.generate(context);
    }
  }
}
