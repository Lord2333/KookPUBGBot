import type { PlayerTelemetrySignals } from '../pubg/types.js';
import type {
  AdviceProvider,
  MatchAdviceContext,
  PlayerAdvice,
  SquadMemberMetrics,
} from './types.js';

export const RULE_THRESHOLDS = {
  EARLY_EXIT_MAX_SURVIVAL_SEC: 180,
  EARLY_EXIT_MAX_KILLS: 0,
  ISOLATED_DEATH_MIN_DISTANCE_M: 150,
  ENDGAME_MAX_WIN_PLACE: 5,
  ENDGAME_MIN_SURVIVAL_SEC: 900,
  ENDGAME_MAX_THROWABLES_USED: 0,
  CARRY_MIN_DAMAGE: 400,
  CARRY_MIN_KILLS: 3,
  MEDIC_MIN_REVIVES: 2,
  LOW_DAMAGE_MIN_SURVIVAL_SEC: 600,
  LOW_DAMAGE_MAX_DAMAGE: 100,
} as const;

export const ADVICE_TAGS = {
  EARLY_EXIT: '前期出局',
  ISOLATED_DEATH: '脱离队伍',
  LATE_ROTATE: '收边偏晚',
  ENDGAME_LOW_THROWABLES: '决赛圈缺投掷',
  SQUAD_CARRY: '输出核心',
  MEDIC: '救人先锋',
  LOW_DAMAGE: '输出偏低',
  STEADY: '发挥稳定',
} as const;

interface RuleEvaluation {
  tag: string;
  clause: string;
}

function findMaxSquadDamage(squad: readonly SquadMemberMetrics[]): number {
  let maxDamage = -Infinity;
  for (const member of squad) {
    if (Number.isFinite(member.damageDealt) && member.damageDealt > maxDamage) {
      maxDamage = member.damageDealt;
    }
  }
  return maxDamage;
}

function buildSignalsMap(context: MatchAdviceContext): Map<string, PlayerTelemetrySignals> {
  const map = new Map<string, PlayerTelemetrySignals>();
  if (context.telemetryDegraded) {
    return map;
  }
  for (const finding of context.ruleFindings) {
    if (finding.signals !== undefined) {
      map.set(finding.accountId, finding.signals);
    }
  }
  return map;
}

function composeSummary(
  positiveFindings: readonly RuleEvaluation[],
  improvementFindings: readonly RuleEvaluation[],
  rank: number,
): string {
  if (positiveFindings.length > 0 && improvementFindings.length > 0) {
    return `${positiveFindings[0].clause}${improvementFindings[0].clause}`;
  }
  if (positiveFindings.length > 0) {
    return positiveFindings
      .slice(0, 2)
      .map((item) => item.clause)
      .join('');
  }
  if (improvementFindings.length > 0) {
    return improvementFindings
      .slice(0, 2)
      .map((item) => item.clause)
      .join('');
  }
  if (rank === 1) {
    return '本局配合稳健成功吃鸡，输出与存活节奏均衡，继续保持这份团队默契。';
  }
  return '本局节奏把控稳健，输出与存活表现均衡，继续保持与队友的协同配合。';
}

function evaluateMember(
  member: SquadMemberMetrics,
  signals: PlayerTelemetrySignals | undefined,
  maxSquadDamage: number,
  rank: number,
): PlayerAdvice {
  const positiveFindings: RuleEvaluation[] = [];
  const improvementFindings: RuleEvaluation[] = [];

  // 1. Positive highlights (Match API metrics)
  if (
    member.damageDealt >= RULE_THRESHOLDS.CARRY_MIN_DAMAGE &&
    member.damageDealt === maxSquadDamage &&
    member.kills >= RULE_THRESHOLDS.CARRY_MIN_KILLS
  ) {
    positiveFindings.push({
      tag: ADVICE_TAGS.SQUAD_CARRY,
      clause: `全场打出 ${Math.round(member.damageDealt)} 伤害并拿下 ${member.kills} 个淘汰，火力拉满，继续保持这份压制力。`,
    });
  }

  if (member.revives >= RULE_THRESHOLDS.MEDIC_MIN_REVIVES) {
    positiveFindings.push({
      tag: ADVICE_TAGS.MEDIC,
      clause: `本局完成 ${member.revives} 次救援，关键时刻稳住了小队续航，拉人前记得先封烟掩护。`,
    });
  }

  // 2. Actionable improvements (Match API metrics)
  if (
    member.survivalTimeSec < RULE_THRESHOLDS.EARLY_EXIT_MAX_SURVIVAL_SEC &&
    member.kills <= RULE_THRESHOLDS.EARLY_EXIT_MAX_KILLS
  ) {
    improvementFindings.push({
      tag: ADVICE_TAGS.EARLY_EXIT,
      clause: '落地前期过早出局，建议优先稳妥搜齐防具与主武器，结合队友站位再选择接战时机。',
    });
  }

  // 3. Telemetry-only rules (skipped whenever telemetry is degraded or signals are absent)
  if (signals !== undefined) {
    const nearestDist = signals.nearestAliveTeammateAtDeathM;
    if (
      nearestDist !== null &&
      Number.isFinite(nearestDist) &&
      nearestDist >= RULE_THRESHOLDS.ISOLATED_DEATH_MIN_DISTANCE_M
    ) {
      improvementFindings.push({
        tag: ADVICE_TAGS.ISOLATED_DEATH,
        clause: `阵亡时距最近存活队友约 ${Math.round(nearestDist)}m，推进和转点时建议保持补枪与救援距离。`,
      });
    }

    const diedToBluezone = signals.deathCauseCategory?.toLowerCase() === 'bluezone';
    if (signals.diedOutsideSafeZone || diedToBluezone) {
      improvementFindings.push({
        tag: ADVICE_TAGS.LATE_ROTATE,
        clause: diedToBluezone
          ? '本局因蓝圈淘汰，建议提前规划进圈路线与载具，避免卡毒边被迫接战。'
          : '阵亡时位于安全区外，建议适当提前缩圈转点节奏，抢先占领圈内掩体。',
      });
    }

    if (
      rank >= 1 &&
      rank <= RULE_THRESHOLDS.ENDGAME_MAX_WIN_PLACE &&
      member.survivalTimeSec >= RULE_THRESHOLDS.ENDGAME_MIN_SURVIVAL_SEC &&
      signals.endgameThrowablesUsed <= RULE_THRESHOLDS.ENDGAME_MAX_THROWABLES_USED
    ) {
      improvementFindings.push({
        tag: ADVICE_TAGS.ENDGAME_LOW_THROWABLES,
        clause: '打进前五决赛圈但后期未投掷道具，多备烟雾弹与手雷能显著提升拉扯和清点容错率。',
      });
    }
  }

  // 4. Low damage over a long survival span (Match API metrics)
  if (
    member.survivalTimeSec >= RULE_THRESHOLDS.LOW_DAMAGE_MIN_SURVIVAL_SEC &&
    member.damageDealt < RULE_THRESHOLDS.LOW_DAMAGE_MAX_DAMAGE
  ) {
    const displayedDamage = Math.max(0, Math.floor(member.damageDealt));
    improvementFindings.push({
      tag: ADVICE_TAGS.LOW_DAMAGE,
      clause: `存活时间较长但仅打出 ${displayedDamage} 伤害，中后期可多帮队友架枪、拉枪线参与交火。`,
    });
  }

  const tags = [
    ...positiveFindings.map((item) => item.tag),
    ...improvementFindings.map((item) => item.tag),
  ];

  if (tags.length === 0) {
    tags.push(ADVICE_TAGS.STEADY);
  }

  return {
    accountId: member.accountId,
    playerName: member.playerName,
    tags,
    summary: composeSummary(positiveFindings, improvementFindings, rank),
  };
}

export class RuleBasedAdviceProvider implements AdviceProvider {
  readonly name = 'rules';

  async generate(context: MatchAdviceContext): Promise<PlayerAdvice[]> {
    const trackedMembers = context.squad.filter((member) => member.isTracked);
    if (trackedMembers.length === 0) {
      return [];
    }

    const maxSquadDamage = findMaxSquadDamage(context.squad);
    const signalsByAccountId = buildSignalsMap(context);

    return trackedMembers.map((member) =>
      evaluateMember(
        member,
        signalsByAccountId.get(member.accountId),
        maxSquadDamage,
        context.match.rank,
      ),
    );
  }
}
