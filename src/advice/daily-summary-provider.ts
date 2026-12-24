import type {
  LlmConfigWithPrivacy,
  LlmProviderRuntimeOptions,
} from './llm-advice-provider.js';
import { LlmDailySummaryReviewProvider } from './llm-daily-summary-provider.js';
import type {
  AdviceLogger,
  AdviceMode,
  DailyPlayerReview,
  DailyPlayerStats,
  DailySummaryReviewContext,
  DailySummaryReviewProvider,
  DailySummaryReviewResult,
} from './daily-summary-types.js';

export { LlmDailySummaryReviewProvider, type LlmConfigWithPrivacy, type LlmProviderRuntimeOptions };

export const DAILY_REVIEW_THRESHOLDS = {
  FIREPOWER_MIN_TOTAL_DAMAGE: 400,
  FIREPOWER_HIGH_AVG_DAMAGE: 350,
  FIREPOWER_HIGH_KDA: 2.0,
  MEDIC_MIN_REVIVES: 3,
  MEDIC_LEADER_MIN_REVIVES: 2,
  HEAVY_HEALER_MIN_HP: 450,
  HEAVY_HEALER_MIN_ITEMS: 10,
  THROWABLE_MASTER_MIN_DAMAGE: 150,
  THROWABLE_MASTER_MIN_KILLS: 2,
  HOARDER_MIN_PICKUPS: 6,
  HOARDER_MAX_USAGE_RATIO: 0.3,
  EARLY_BOX_MIN_COUNT: 2,
  BLUEZONE_MIN_COUNT: 2,
  FRIENDLY_FIRE_MIN_DAMAGE: 40,
} as const;

export const DAILY_REVIEW_TAGS = {
  FIREPOWER_CORE: '火力核心',
  BATTLE_MEDIC: '战地神医',
  THROWABLE_MASTER: '道具大师',
  GRENADE_HOARDER: '仓鼠屯雷',
  HEAVY_HEALER: '重伤常客',
  EARLY_BOX: '光速成盒',
  BLUEZONE_RUNNER: '毒圈常客',
  FRIENDLY_FIRE_ALERT: '友伤警戒',
  STEADY: '稳定发挥',
} as const;

interface ReviewClause {
  tag: string;
  clause: string;
}

function findMaxMetric(
  players: readonly DailyPlayerStats[],
  selector: (player: DailyPlayerStats) => number,
): number {
  let max = -Infinity;
  for (const player of players) {
    const val = selector(player);
    if (Number.isFinite(val) && val > max) {
      max = val;
    }
  }
  return max;
}

function buildOverallHeadline(context: DailySummaryReviewContext): string | null {
  if (context.totalMatches <= 0) {
    return null;
  }

  const totalDamageRounded = Math.round(context.squadTotalDamage);
  const bestRank = context.matches.reduce(
    (best, match) => (match.rank > 0 && match.rank < best ? match.rank : best),
    Number.POSITIVE_INFINITY,
  );

  if (context.totalWins >= 2) {
    return `今日共战 ${context.totalMatches} 局豪取 ${context.totalWins} 鸡，全队合计 ${context.squadTotalKills} 淘汰 / ${totalDamageRounded} 总伤害，状态火热！`;
  }
  if (context.totalWins === 1) {
    return `今日共战 ${context.totalMatches} 局成功吃鸡 1 次，全队合力拿下 ${context.squadTotalKills} 淘汰与 ${totalDamageRounded} 总伤害。`;
  }
  if (bestRank === 2) {
    return `今日共战 ${context.totalMatches} 局距离吃鸡仅差一步（最高第 2 名），全队共贡献 ${context.squadTotalKills} 淘汰与 ${totalDamageRounded} 总伤害。`;
  }
  return `今日共战 ${context.totalMatches} 局，全队合计 ${context.squadTotalKills} 淘汰、${totalDamageRounded} 总伤害，整备后再战！`;
}

function composePlayerComment(
  player: DailyPlayerStats,
  positive: readonly ReviewClause[],
  notable: readonly ReviewClause[],
): string {
  if (positive.length > 0 && notable.length > 0) {
    return `${positive[0].clause}${notable[0].clause}`;
  }
  if (positive.length > 0) {
    return positive
      .slice(0, 2)
      .map((item) => item.clause)
      .join('');
  }
  if (notable.length > 0) {
    return notable
      .slice(0, 2)
      .map((item) => item.clause)
      .join('');
  }

  const avgDamageRounded = Math.round(player.avgDamage);
  if (player.wins > 0) {
    return `今日出战 ${player.matchesPlayed} 局收获 ${player.wins} 鸡，场均 ${avgDamageRounded} 伤害、KDA ${player.kda.toFixed(2)}，攻防节奏稳健。`;
  }
  return `今日出战 ${player.matchesPlayed} 局，场均 ${avgDamageRounded} 伤害、KDA ${player.kda.toFixed(2)}，整体节奏稳定，继续保持协同配合。`;
}

function evaluatePlayer(
  player: DailyPlayerStats,
  maxTotalDamage: number,
  maxTotalRevives: number,
): DailyPlayerReview {
  const positive: ReviewClause[] = [];
  const notable: ReviewClause[] = [];
  const hasTelemetry = player.telemetryMatchesCount > 0;

  // 1. Firepower core
  const isDamageLeader =
    player.totalDamage >= DAILY_REVIEW_THRESHOLDS.FIREPOWER_MIN_TOTAL_DAMAGE &&
    player.totalDamage === maxTotalDamage;
  const isHighEfficiency =
    player.avgDamage >= DAILY_REVIEW_THRESHOLDS.FIREPOWER_HIGH_AVG_DAMAGE &&
    player.kda >= DAILY_REVIEW_THRESHOLDS.FIREPOWER_HIGH_KDA;

  if (isDamageLeader || isHighEfficiency) {
    positive.push({
      tag: DAILY_REVIEW_TAGS.FIREPOWER_CORE,
      clause: `今日合计打出 ${Math.round(player.totalDamage)} 伤害（KDA ${player.kda.toFixed(2)}），稳居全队火力中坚。`,
    });
  }

  // 2. Battle medic (revives)
  if (
    player.totalRevives >= DAILY_REVIEW_THRESHOLDS.MEDIC_MIN_REVIVES ||
    (player.totalRevives >= DAILY_REVIEW_THRESHOLDS.MEDIC_LEADER_MIN_REVIVES &&
      player.totalRevives === maxTotalRevives)
  ) {
    positive.push({
      tag: DAILY_REVIEW_TAGS.BATTLE_MEDIC,
      clause: `全天完成 ${player.totalRevives} 次救援，关键时刻稳住小队续航。`,
    });
  }

  // 3. Throwable master (telemetry-backed)
  if (
    hasTelemetry &&
    (player.totalThrowableDamage >= DAILY_REVIEW_THRESHOLDS.THROWABLE_MASTER_MIN_DAMAGE ||
      player.totalThrowableKills >= DAILY_REVIEW_THRESHOLDS.THROWABLE_MASTER_MIN_KILLS)
  ) {
    const killPart =
      player.totalThrowableKills > 0 ? `并拿下 ${player.totalThrowableKills} 个道具淘汰` : '';
    positive.push({
      tag: DAILY_REVIEW_TAGS.THROWABLE_MASTER,
      clause: `道具运用犀利，投掷物打出 ${Math.round(player.totalThrowableDamage)} 伤害${killPart}。`,
    });
  }

  // 4. Grenade hoarder (telemetry-backed)
  if (
    hasTelemetry &&
    player.totalThrowablePickups >= DAILY_REVIEW_THRESHOLDS.HOARDER_MIN_PICKUPS &&
    player.totalThrowablesUsed / player.totalThrowablePickups <=
      DAILY_REVIEW_THRESHOLDS.HOARDER_MAX_USAGE_RATIO
  ) {
    notable.push({
      tag: DAILY_REVIEW_TAGS.GRENADE_HOARDER,
      clause: `捡了 ${player.totalThrowablePickups} 件投掷物但只用了 ${player.totalThrowablesUsed} 件，接战与决赛圈不妨果断交道具。`,
    });
  }

  // 5. Heavy self-healer / absorbing lots of damage
  const totalMedicalItems = player.totalHeals + player.totalBoosts;
  if (
    (hasTelemetry && player.totalHealAmount >= DAILY_REVIEW_THRESHOLDS.HEAVY_HEALER_MIN_HP) ||
    (!hasTelemetry && totalMedicalItems >= DAILY_REVIEW_THRESHOLDS.HEAVY_HEALER_MIN_ITEMS)
  ) {
    const healDesc = hasTelemetry
      ? `累计回血 ${Math.round(player.totalHealAmount)} HP（消耗 ${totalMedicalItems} 份药/能量）`
      : `消耗了 ${totalMedicalItems} 份药品与能量`;
    notable.push({
      tag: DAILY_REVIEW_TAGS.HEAVY_HEALER,
      clause: `今日${healDesc}，抗压承伤较多，对枪时可多借掩体拉扯。`,
    });
  }

  // 6. Early exits (< 5 min deaths)
  if (
    player.earlyDeathCount >= DAILY_REVIEW_THRESHOLDS.EARLY_BOX_MIN_COUNT ||
    (player.matchesPlayed === 1 && player.earlyDeathCount === 1)
  ) {
    notable.push({
      tag: DAILY_REVIEW_TAGS.EARLY_BOX,
      clause: `有 ${player.earlyDeathCount} 局落地 5 分钟内遗憾出局，前期跳点搜装节奏可以再稳一点。`,
    });
  }

  // 7. Bluezone deaths (telemetry-backed)
  if (hasTelemetry && player.bluezoneDeathCount >= DAILY_REVIEW_THRESHOLDS.BLUEZONE_MIN_COUNT) {
    notable.push({
      tag: DAILY_REVIEW_TAGS.BLUEZONE_RUNNER,
      clause: `有 ${player.bluezoneDeathCount} 局倒在安全区外，中后期记得提前找车转点进圈。`,
    });
  }

  // 8. Friendly fire alert (telemetry-backed)
  if (
    hasTelemetry &&
    player.totalFriendlyFireDamage >= DAILY_REVIEW_THRESHOLDS.FRIENDLY_FIRE_MIN_DAMAGE
  ) {
    notable.push({
      tag: DAILY_REVIEW_TAGS.FRIENDLY_FIRE_ALERT,
      clause: `今日误伤队友累计 ${Math.round(player.totalFriendlyFireDamage)} 伤害，扔雷和交叉火力前记得先报点。`,
    });
  }

  const tags = [
    ...positive.map((item) => item.tag),
    ...notable.map((item) => item.tag),
  ].slice(0, 3);

  if (tags.length === 0) {
    tags.push(DAILY_REVIEW_TAGS.STEADY);
  }

  return {
    accountId: player.accountId,
    playerName: player.displayName?.trim() || player.pubgName,
    tags,
    comment: composePlayerComment(player, positive, notable),
  };
}

export class RuleBasedDailySummaryProvider implements DailySummaryReviewProvider {
  readonly name = 'rules';

  async generate(context: DailySummaryReviewContext): Promise<DailySummaryReviewResult> {
    if (context.players.length === 0) {
      return {
        provider: this.name,
        overallHeadline: buildOverallHeadline(context),
        playerReviews: [],
      };
    }

    const maxTotalDamage = findMaxMetric(context.players, (player) => player.totalDamage);
    const maxTotalRevives = findMaxMetric(context.players, (player) => player.totalRevives);

    return {
      provider: this.name,
      overallHeadline: buildOverallHeadline(context),
      playerReviews: context.players.map((player) =>
        evaluatePlayer(player, maxTotalDamage, maxTotalRevives),
      ),
    };
  }
}

export class NoopDailySummaryProvider implements DailySummaryReviewProvider {
  readonly name = 'off';

  async generate(_context: DailySummaryReviewContext): Promise<DailySummaryReviewResult> {
    return {
      provider: this.name,
      overallHeadline: null,
      playerReviews: [],
    };
  }
}

/**
 * Placeholder daily-summary review provider reserved for future LLM integration.
 *
 * When ADVICE_MODE=llm is configured without LLM connection settings, this
 * provider intentionally makes zero external network calls and delegates review
 * generation to `RuleBasedDailySummaryProvider` so daily battle summaries keep
 * working seamlessly.
 */
export class ReservedLlmDailySummaryProvider implements DailySummaryReviewProvider {
  readonly name = 'llm-reserved';
  private readonly fallback: DailySummaryReviewProvider;

  constructor(fallback: DailySummaryReviewProvider = new RuleBasedDailySummaryProvider()) {
    this.fallback = fallback;
  }

  async generate(context: DailySummaryReviewContext): Promise<DailySummaryReviewResult> {
    const fallbackResult = await this.fallback.generate(context);
    return {
      ...fallbackResult,
      provider: this.name,
    };
  }
}

export function createDailySummaryReviewProvider(
  mode: AdviceMode,
  logger: AdviceLogger,
  llmConfig?: LlmConfigWithPrivacy,
  options?: LlmProviderRuntimeOptions,
): DailySummaryReviewProvider {
  switch (mode) {
    case 'rules':
      return new RuleBasedDailySummaryProvider();
    case 'off':
      return new NoopDailySummaryProvider();
    case 'llm':
      if (!llmConfig) {
        logger.warn(
          'ADVICE_MODE=llm is configured without LLM settings for daily summary reviews; falling back to built-in rule-based daily summary reviewer.',
        );
        return new ReservedLlmDailySummaryProvider();
      }
      if (!options?.getRuntimeSettings && llmConfig.scope === 'match') {
        return new RuleBasedDailySummaryProvider();
      }
      return new LlmDailySummaryReviewProvider({
        llmConfig,
        logger,
        fallback: new RuleBasedDailySummaryProvider(),
        ...(options ?? {}),
      });
    default: {
      const unexpected: never = mode;
      throw new Error(`Unsupported advice mode: ${String(unexpected)}`);
    }
  }
}
