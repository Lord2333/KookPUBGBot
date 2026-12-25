import type { LlmStyle } from '../config/env.js';
import {
  normalizeSingleLine,
  truncateCodePoints,
  type LlmConfigWithPrivacy,
  type LlmProviderRuntimeOptions,
} from './llm-advice-provider.js';
import { LlmMonthlySummaryReviewProvider } from './llm-monthly-summary-provider.js';
import type { AdviceLogger, AdviceMode } from './types.js';
import {
  MONTHLY_ANALYSIS_MAX_PLAYERS,
  type MonthlyFunStories,
  type MonthlyPlayerAggregate,
  type MonthlyPlayerReview,
  type MonthlySummaryData,
  type MonthlySummaryReviewProvider,
  type MonthlySummaryReviewResult,
} from './monthly-summary-types.js';

export {
  LlmMonthlySummaryReviewProvider,
  type LlmConfigWithPrivacy,
  type LlmProviderRuntimeOptions,
};

export const MONTHLY_REVIEW_MAX_ROLE_TAG_CHARS = 6;
export const MONTHLY_REVIEW_MAX_BADGE_CHARS = 6;
export const MONTHLY_REVIEW_MAX_DIM_CHARS = 85;
export const MONTHLY_REVIEW_MAX_FUN_STORY_CHARS = 75;
export const LOW_ENHANCED_COVERAGE_THRESHOLD = 0.5;

export interface RuleBasedMonthlySummaryProviderOptions {
  style?: LlmStyle;
  getStyle?: () => LlmStyle;
}

function clampTag(raw: string, maxChars: number): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  return truncateCodePoints(cleaned, maxChars, false).trim();
}

function clampProse(raw: string, maxChars = MONTHLY_REVIEW_MAX_DIM_CHARS): string {
  return normalizeSingleLine(raw, maxChars);
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function formatPct01(ratio: number): string {
  const safe = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0;
  return `${Math.round(safe * 100)}%`;
}

/**
 * Selects up to `MONTHLY_ANALYSIS_MAX_PLAYERS` (8) players for deep 3-dimension
 * review, always retaining the MVP even if ranked outside the top 8, and keeping
 * leaderboard order among the selected slice.
 */
export function selectPlayersForMonthlyAnalysis(
  players: readonly MonthlyPlayerAggregate[],
  maxPlayers = MONTHLY_ANALYSIS_MAX_PLAYERS,
): MonthlyPlayerAggregate[] {
  if (players.length <= maxPlayers) {
    return [...players];
  }
  const selectedIds = new Set<string>();
  const mvp = players.find((p) => p.isMvp);
  if (mvp) {
    selectedIds.add(mvp.accountId);
  }
  for (const player of players) {
    if (selectedIds.size >= maxPlayers) {
      break;
    }
    selectedIds.add(player.accountId);
  }
  return players.filter((player) => selectedIds.has(player.accountId));
}

export function buildRuleBasedFunStories(data: MonthlySummaryData): MonthlyFunStories {
  const normalizeStory = (story: string, fallback: string): string => {
    const trimmed = normalizeSingleLine(story, MONTHLY_REVIEW_MAX_FUN_STORY_CHARS);
    return trimmed || normalizeSingleLine(fallback, MONTHLY_REVIEW_MAX_FUN_STORY_CHARS);
  };

  return {
    throwable: normalizeStory(
      data.nonGun.throwable.defaultStory,
      data.nonGun.throwable.kills === 0 && data.nonGun.throwable.damage === 0
        ? '本月全员专注枪线对抗，暂无投掷物淘汰或伤害入账。'
        : `本月道具淘汰 ${data.nonGun.throwable.kills} 人，累计造成 ${Math.round(data.nonGun.throwable.damage)} 伤害。`,
    ),
    melee: normalizeStory(
      data.nonGun.melee.defaultStory,
      data.nonGun.melee.kills === 0 && data.nonGun.melee.damage === 0
        ? '本月全员老实对枪，未触发冷兵器与十字弩整活。'
        : `本月冷兵器与十字弩淘汰 ${data.nonGun.melee.kills} 人，累计伤害 ${Math.round(data.nonGun.melee.damage)}。`,
    ),
    vehicle: normalizeStory(
      data.nonGun.vehicle.defaultStory,
      data.nonGun.vehicle.kills === 0 && data.nonGun.vehicle.damage === 0
        ? '本月载具专心跑毒转移，未留下撞击或爆炸淘汰记录。'
        : `本月载具淘汰 ${data.nonGun.vehicle.kills} 人，累计造成 ${Math.round(data.nonGun.vehicle.damage)} 伤害。`,
    ),
  };
}

function classifyRoleAndBadge(
  player: MonthlyPlayerAggregate,
  maxAvgDamage: number,
  maxRevives: number,
  lowCoverage: boolean,
  style: LlmStyle,
): { roleTag: string; badge: string } {
  const isFirepower =
    player.isMvp || (maxAvgDamage > 0 && player.avgDamage >= maxAvgDamage * 0.9 && player.kda >= 2.0);
  const isMedic = player.totalRevives >= 5 && player.totalRevives === maxRevives;
  const isHoarder = player.avgThrowablePickups >= 4 && player.throwableUseRatio < 0.35;
  const isEarlyExit = player.earlyDeathRate >= 0.25 && player.matchesPlayed >= 2;
  const isIsolated =
    !lowCoverage &&
    player.enhancedStatsMatches > 0 &&
    player.avgNearestTeammateAtDeathM !== null &&
    player.avgNearestTeammateAtDeathM >= 130;

  let roleTag = '全能补位';
  if (player.isMvp) {
    roleTag = style === 'tactical' ? '突击核心' : style === 'roast' ? '大腿担当' : '火力核心';
  } else if (isMedic) {
    roleTag = style === 'roast' ? '救护专员' : '战地神医';
  } else if (isFirepower) {
    roleTag = style === 'tactical' ? '主战尖兵' : '输出主力';
  } else if (player.nonGunKills >= 3) {
    roleTag = '道具整活';
  } else if (player.totalAssists >= Math.max(4, player.totalKills * 0.8)) {
    roleTag = '协防支援';
  }

  let badge = style === 'tactical' ? '稳态执行' : style === 'roast' ? '淡定老铁' : '稳健发挥';
  if (player.isMvp && isHoarder) {
    badge = style === 'roast' ? '屯雷大佬' : '高伤重雷';
  } else if (isHoarder) {
    badge = style === 'roast' ? '仓鼠屯雷' : '投掷偏少';
  } else if (isEarlyExit) {
    badge = style === 'roast' ? '前期常客' : '前期承压';
  } else if (isIsolated) {
    badge = style === 'roast' ? '独狼逛街' : '侧翼单走';
  } else if (isMedic) {
    badge = style === 'roast' ? '拉人劳模' : '续航支柱';
  } else if (player.throwableUseRatio >= 0.6 && player.avgThrowablesUsed >= 2) {
    badge = '道具积极';
  } else if (player.winRate >= 25 && player.matchesPlayed >= 3) {
    badge = '福星体质';
  }

  return {
    roleTag: clampTag(roleTag, MONTHLY_REVIEW_MAX_ROLE_TAG_CHARS),
    badge: clampTag(badge, MONTHLY_REVIEW_MAX_BADGE_CHARS),
  };
}

function buildLootText(
  player: MonthlyPlayerAggregate,
  useEnhanced: boolean,
  style: LlmStyle,
): string {
  const ratioPct = formatPct01(player.throwableUseRatio);
  const heals = round1(player.avgHeals);
  const boosts = round1(player.avgBoosts);
  const healHp = Math.round(player.avgHealAmount);
  const tp = round1(player.avgThrowablePickups);
  const tu = round1(player.avgThrowablesUsed);

  if (!useEnhanced) {
    // Low v3 coverage: strictly only cite heals / boosts / healAmount / throwables.
    if (player.avgThrowablePickups >= 4 && player.throwableUseRatio < 0.35) {
      if (style === 'roast') {
        return `场均囤投掷 ${tp} 件只扔 ${tu} 件（转化率 ${ratioPct}），药/能量 ${heals}/${boosts}、回血 ${healHp}，妥妥仓鼠选手。`;
      }
      if (style === 'tactical') {
        return `场均药/能量 ${heals}/${boosts}（回血 ${healHp}），投掷物拾 ${tp} 用 ${tu}（转化率 ${ratioPct}），道具消耗偏低。`;
      }
      return `场均药/能量 ${heals}/${boosts}、回血 ${healHp}；投掷物场均拾 ${tp} 用 ${tu}（转化率 ${ratioPct}），可更果断出手。`;
    }
    if (style === 'tactical') {
      return `场均药/能量 ${heals}/${boosts}（回血 ${healHp}），投掷物拾 ${tp} 用 ${tu}（转化率 ${ratioPct}），基础补给节奏平稳。`;
    }
    if (style === 'roast') {
      return `场均吃药 ${heals} 次、喝能量 ${boosts} 次（回血 ${healHp}），投掷物拾 ${tp} 用 ${tu}，补给算得门儿清。`;
    }
    return `场均药/能量 ${heals}/${boosts}（回血 ${healHp}），投掷物场均拾 ${tp} 用 ${tu}（转化率 ${ratioPct}），补给分配均衡。`;
  }

  const smoke = round1(player.avgSmokePickups);
  const wpn = round1(player.avgWeaponsAcquired);
  const lv3 = Math.round(player.lv3GearPickups);
  const med = round1(player.avgMedPickups);
  const bst = round1(player.avgBoostPickups);

  const gearPart = lv3 > 0 ? `拾取三级甲/头/包 ${lv3} 次` : `场均武器 ${wpn} 把`;
  if (player.avgThrowablePickups >= 4 && player.throwableUseRatio < 0.35) {
    if (style === 'roast') {
      return `场均搜武器 ${wpn} 把、${gearPart}，药/能量拾 ${med}/${bst}；投掷物拾 ${tp} 扔 ${tu}（${ratioPct}），舍不得交雷呀。`;
    }
    if (style === 'tactical') {
      return `场均武器 ${wpn} 把、${gearPart}，烟雾 ${smoke} 颗；投掷转化率 ${ratioPct}（拾 ${tp} 用 ${tu}），末圈储备待激活。`;
    }
    return `场均药/能量拾 ${med}/${bst}、烟雾 ${smoke} 颗、${gearPart}；投掷物拾 ${tp} 用 ${tu}（转化率 ${ratioPct}）。`;
  }

  if (style === 'tactical') {
    return `场均药/能量拾 ${med}/${bst}、烟雾 ${smoke} 颗、${gearPart}；投掷转化率 ${ratioPct}，决赛圈投掷 ${round1(player.avgEndgameThrowablesUsed)} 件。`;
  }
  if (style === 'roast') {
    return `场均武器 ${wpn} 把、烟雾 ${smoke} 颗、${gearPart}，药/能量拾 ${med}/${bst}；投掷转化率 ${ratioPct}，物资利用很勤快。`;
  }
  return `场均药/能量拾 ${med}/${bst}、烟雾 ${smoke} 颗、${gearPart}；投掷物拾 ${tp} 用 ${tu}（转化率 ${ratioPct}）。`;
}

function buildFightText(
  player: MonthlyPlayerAggregate,
  useEnhanced: boolean,
  style: LlmStyle,
): string {
  const avgDmg = Math.round(player.avgDamage);
  const kda = player.kda.toFixed(2);
  const hsPct = formatPct01(player.headshotRate);
  const earlyPct = formatPct01(player.earlyDeathRate);
  const distPart =
    useEnhanced && player.avgNearestTeammateAtDeathM !== null
      ? `阵亡距队友均距 ${Math.round(player.avgNearestTeammateAtDeathM)}m`
      : `补枪率 ${Math.round(player.killToDbnoRatio * 100)}%`;
  const movePart =
    useEnhanced && (player.avgWalkDistance > 0 || player.avgRideDistance > 0)
      ? `，转点均行 ${(player.avgRideDistance / 1000).toFixed(1)}km`
      : '';
  const extraIssues: string[] = [];
  if (player.bluezoneDeathCount >= 2) {
    extraIssues.push(`毒圈倒地 ${player.bluezoneDeathCount} 次`);
  }
  if (player.totalFriendlyFireDamage >= 30) {
    extraIssues.push(`友伤 ${Math.round(player.totalFriendlyFireDamage)}`);
  }
  const issueSuffix = extraIssues.length > 0 ? `，${extraIssues.join('、')}` : '';

  if (style === 'tactical') {
    return `出战 ${player.matchesPlayed} 局 ${player.wins} 鸡（KDA ${kda}、场均 ${avgDmg}、爆头 ${hsPct}），早死 ${earlyPct}、${distPart}${movePart}${issueSuffix}。`;
  }
  if (style === 'roast') {
    if (player.earlyDeathRate >= 0.25) {
      return `战绩 ${player.wins} 鸡/KDA ${kda}、场均 ${avgDmg}，不过早死率 ${earlyPct}、${distPart}，前期容易变快递${issueSuffix}。`;
    }
    return `拿下 ${player.wins} 鸡、KDA ${kda}（场均 ${avgDmg}、救援 ${player.totalRevives} 次），${distPart}，团战很靠谱${issueSuffix}。`;
  }
  return `出战 ${player.matchesPlayed} 局赢 ${player.wins} 鸡，场均 ${avgDmg} 伤、KDA ${kda}（爆头 ${hsPct}），早死率 ${earlyPct}、${distPart}${issueSuffix}。`;
}

function buildAdviceText(
  player: MonthlyPlayerAggregate,
  useEnhanced: boolean,
  style: LlmStyle,
): string {
  const tips: string[] = [];

  if (player.avgThrowablePickups >= 4 && player.throwableUseRatio < 0.35) {
    tips.push(
      style === 'roast'
        ? `投掷物转化率仅 ${formatPct01(player.throwableUseRatio)}，别留着过年，进圈交火先甩烟雷`
        : `投掷物转化率仅 ${formatPct01(player.throwableUseRatio)}，接战与决赛圈主动封烟压雷`,
    );
  } else if (useEnhanced && player.avgSmokePickups < 1.2 && player.matchesPlayed >= 2) {
    tips.push('烟雾弹储备偏少，中后期转点与扶人建议常备 2 颗以上');
  }

  if (
    useEnhanced &&
    player.avgNearestTeammateAtDeathM !== null &&
    player.avgNearestTeammateAtDeathM >= 130
  ) {
    tips.push(
      style === 'tactical'
        ? `阵亡距队友均距 ${Math.round(player.avgNearestTeammateAtDeathM)}m，收紧协同半径至 80m 内互架`
        : `阵亡距队友 ${Math.round(player.avgNearestTeammateAtDeathM)}m 略远，转点别单飞尽量抱团互保`,
    );
  } else if (player.earlyDeathRate >= 0.25 && player.matchesPlayed >= 2) {
    tips.push(
      style === 'roast'
        ? `早死率 ${formatPct01(player.earlyDeathRate)} 有点烫手，落地先稳住防具再找人刚枪`
        : `前期阵亡率 ${formatPct01(player.earlyDeathRate)} 偏高，跳点搜齐基础防具后再提速接团`,
    );
  }

  if (player.bluezoneDeathCount >= 2) {
    tips.push(`本月 ${player.bluezoneDeathCount} 次倒在毒圈外，中期提前规划载具进圈时间`);
  }

  if (player.totalFriendlyFireDamage >= 30) {
    tips.push(`友伤累计 ${Math.round(player.totalFriendlyFireDamage)}，近战扔雷和交叉火力先报点`);
  }

  if (tips.length === 0) {
    if (style === 'roast') {
      return `本月数据挺扎实，下月继续保持手感，顺手帮队里多带一颗烟雷就稳了。`;
    }
    if (style === 'tactical') {
      return `基础指标均衡，下月聚焦末圈信息位与投掷物协同，进一步提升吃鸡转化率。`;
    }
    return `整体攻防节奏稳定，下月保持与队友的交叉架枪和道具沟通，冲击更高胜率。`;
  }

  const joined = `${tips.slice(0, 2).join('；')}。`;
  return clampProse(joined, MONTHLY_REVIEW_MAX_DIM_CHARS);
}

export class NoopMonthlySummaryProvider implements MonthlySummaryReviewProvider {
  readonly name = 'off';

  async generate(_data: MonthlySummaryData): Promise<MonthlySummaryReviewResult> {
    return {
      playerReviews: [],
      source: 'off',
    };
  }
}

export class RuleBasedMonthlySummaryProvider implements MonthlySummaryReviewProvider {
  readonly name = 'rules';
  private readonly defaultStyle: LlmStyle;
  private readonly getStyle?: () => LlmStyle;

  constructor(options: RuleBasedMonthlySummaryProviderOptions = {}) {
    this.defaultStyle = options.style ?? 'balanced';
    this.getStyle = options.getStyle;
  }

  private resolveStyle(): LlmStyle {
    if (!this.getStyle) {
      return this.defaultStyle;
    }
    try {
      return this.getStyle();
    } catch {
      return this.defaultStyle;
    }
  }

  async generate(data: MonthlySummaryData): Promise<MonthlySummaryReviewResult> {
    const style = this.resolveStyle();
    const funStories = buildRuleBasedFunStories(data);

    if (data.players.length === 0) {
      return {
        playerReviews: [],
        funStories,
        source: 'rules',
        llmStyle: style,
      };
    }

    const lowCoverage = data.enhancedStatsCoverage < LOW_ENHANCED_COVERAGE_THRESHOLD;
    const targetPlayers = selectPlayersForMonthlyAnalysis(data.players);

    let maxAvgDamage = 0;
    let maxRevives = 0;
    for (const p of data.players) {
      if (p.avgDamage > maxAvgDamage) {
        maxAvgDamage = p.avgDamage;
      }
      if (p.totalRevives > maxRevives) {
        maxRevives = p.totalRevives;
      }
    }

    const playerReviews: MonthlyPlayerReview[] = targetPlayers.map((player) => {
      const useEnhanced = !lowCoverage && player.enhancedStatsMatches > 0;
      const { roleTag, badge } = classifyRoleAndBadge(
        player,
        maxAvgDamage,
        maxRevives,
        lowCoverage,
        style,
      );
      return {
        accountId: player.accountId,
        roleTag,
        badge,
        loot: clampProse(buildLootText(player, useEnhanced, style)),
        fight: clampProse(buildFightText(player, useEnhanced, style)),
        advice: clampProse(buildAdviceText(player, useEnhanced, style)),
      };
    });

    return {
      playerReviews,
      funStories,
      source: 'rules',
      llmStyle: style,
    };
  }
}

export function createMonthlySummaryReviewProvider(
  mode: AdviceMode,
  logger: AdviceLogger,
  llmConfig?: LlmConfigWithPrivacy,
  options?: LlmProviderRuntimeOptions,
): MonthlySummaryReviewProvider {
  switch (mode) {
    case 'off':
      return new NoopMonthlySummaryProvider();
    case 'rules':
      return new RuleBasedMonthlySummaryProvider({ style: llmConfig?.style });
    case 'llm': {
      const ruleFallback = new RuleBasedMonthlySummaryProvider({
        style: llmConfig?.style,
        ...(options?.getRuntimeSettings
          ? { getStyle: () => options.getRuntimeSettings!().style }
          : {}),
      });
      if (!llmConfig) {
        logger.warn(
          'ADVICE_MODE=llm is configured without LLM settings for monthly summary reviews; falling back to built-in rule-based monthly reviewer.',
        );
        return ruleFallback;
      }
      if (!options?.getRuntimeSettings && llmConfig.scope === 'match') {
        return ruleFallback;
      }
      return new LlmMonthlySummaryReviewProvider({
        llmConfig,
        logger,
        fallback: ruleFallback,
        ...(options ?? {}),
      });
    }
    default: {
      const unexpected: never = mode;
      throw new Error(`Unsupported advice mode: ${String(unexpected)}`);
    }
  }
}
