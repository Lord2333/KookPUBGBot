import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import {
  createAdviceProvider,
  NoopAdviceProvider,
  ReservedLlmAdviceProvider,
} from '../../src/advice/factory.js';
import {
  ADVICE_TAGS,
  RULE_THRESHOLDS,
  RuleBasedAdviceProvider,
} from '../../src/advice/rule-provider.js';
import type {
  MatchAdviceContext,
  MatchOverview,
  PlayerAdvice,
  PlayerRuleFinding,
  SquadMemberMetrics,
} from '../../src/advice/types.js';
import type { PlayerTelemetrySignals } from '../../src/pubg/types.js';

const BANNED_WORDS = ['开挂', '外挂', '作弊', '封禁'] as const;

function makeMatch(overrides: Partial<MatchOverview> = {}): MatchOverview {
  return {
    matchId: 'match-001',
    mapZh: '艾伦格',
    mapEn: 'Erangel',
    modeLabel: '四排 TPP',
    rank: 8,
    totalTeams: 25,
    durationSec: 1500,
    ...overrides,
  };
}

function makeMember(overrides: Partial<SquadMemberMetrics> = {}): SquadMemberMetrics {
  return {
    accountId: 'account.alice',
    playerName: 'Alice',
    isTracked: true,
    kills: 2,
    assists: 1,
    dbnos: 2,
    damageDealt: 260,
    revives: 1,
    survivalTimeSec: 950,
    headshotKills: 1,
    longestKill: 85,
    ...overrides,
  };
}

function makeSignals(
  accountId: string,
  overrides: Partial<PlayerTelemetrySignals> = {},
): PlayerTelemetrySignals {
  return {
    accountId,
    throwableDamage: 0,
    throwableKills: 0,
    throwablePickups: 0,
    throwablesUsed: 0,
    healAmount: 0,
    vehicleKills: 0,
    meleeKills: 0,
    crossbowKills: 0,
    friendlyFireDamageDealt: 0,
    friendlyFireKnocks: 0,
    friendlyFireKills: 0,
    endgameThrowablesUsed: 2,
    deathTimeSec: 950,
    deathCauseCategory: 'gun',
    selfKilled: false,
    nearestAliveTeammateAtDeathM: 35,
    diedOutsideSafeZone: false,
    ...overrides,
  };
}

function makeContext(overrides: Partial<MatchAdviceContext> = {}): MatchAdviceContext {
  const defaultMember = makeMember();
  return {
    match: makeMatch(),
    squad: [defaultMember],
    highlights: [],
    ruleFindings: [
      {
        accountId: defaultMember.accountId,
        signals: makeSignals(defaultMember.accountId),
      },
    ],
    telemetryDegraded: false,
    ...overrides,
  };
}

function assertNoBannedWords(advices: PlayerAdvice[], extraTexts: string[] = []): void {
  const texts: string[] = [...extraTexts];
  for (const advice of advices) {
    texts.push(advice.playerName, advice.summary, ...advice.tags);
  }
  for (const text of texts) {
    for (const banned of BANNED_WORDS) {
      expect(text).not.toContain(banned);
    }
  }
}

describe('RuleBasedAdviceProvider', () => {
  const provider = new RuleBasedAdviceProvider();

  it('exports explicit rule thresholds for maintainability', () => {
    expect(RULE_THRESHOLDS.EARLY_EXIT_MAX_SURVIVAL_SEC).toBe(180);
    expect(RULE_THRESHOLDS.ISOLATED_DEATH_MIN_DISTANCE_M).toBe(150);
    expect(RULE_THRESHOLDS.ENDGAME_MAX_WIN_PLACE).toBe(5);
    expect(RULE_THRESHOLDS.ENDGAME_MIN_SURVIVAL_SEC).toBe(900);
    expect(RULE_THRESHOLDS.CARRY_MIN_DAMAGE).toBe(400);
    expect(RULE_THRESHOLDS.CARRY_MIN_KILLS).toBe(3);
    expect(RULE_THRESHOLDS.MEDIC_MIN_REVIVES).toBe(2);
    expect(RULE_THRESHOLDS.LOW_DAMAGE_MIN_SURVIVAL_SEC).toBe(600);
    expect(RULE_THRESHOLDS.LOW_DAMAGE_MAX_DAMAGE).toBe(100);
  });

  it('produces advice only for tracked friends and skips random teammates', async () => {
    const squad: SquadMemberMetrics[] = [
      makeMember({
        accountId: 'account.alice',
        playerName: 'AlicePUBG',
        displayName: '阿丽',
        isTracked: true,
        kills: 4,
        damageDealt: 520,
      }),
      makeMember({
        accountId: 'account.bob',
        playerName: 'BobPUBG',
        isTracked: true,
        kills: 1,
        damageDealt: 210,
        revives: 2,
      }),
      makeMember({
        accountId: 'account.random1',
        playerName: 'RandomCarry',
        isTracked: false,
        kills: 0,
        damageDealt: 50,
        survivalTimeSec: 120,
      }),
      makeMember({
        accountId: 'account.random2',
        playerName: 'RandomMedic',
        isTracked: false,
        kills: 1,
        damageDealt: 180,
        revives: 4,
      }),
    ];

    const ruleFindings: PlayerRuleFinding[] = squad.map((m) => ({
      accountId: m.accountId,
      signals: makeSignals(m.accountId, {
        nearestAliveTeammateAtDeathM: m.isTracked ? 25 : 400,
      }),
    }));

    const advices = await provider.generate(makeContext({ squad, ruleFindings }));

    expect(advices).toHaveLength(2);
    expect(advices.map((a) => a.accountId)).toEqual(['account.alice', 'account.bob']);
    expect(advices.map((a) => a.playerName)).toEqual(['AlicePUBG', 'BobPUBG']);
    expect(advices[0].tags).toContain(ADVICE_TAGS.SQUAD_CARRY);
    expect(advices[1].tags).toContain(ADVICE_TAGS.MEDIC);
    assertNoBannedWords(advices);
  });

  it('returns an empty array when there are no tracked players', async () => {
    const advices = await provider.generate(
      makeContext({
        squad: [makeMember({ isTracked: false })],
      }),
    );
    expect(advices).toEqual([]);
  });

  it('triggers 前期出局 only when survivalTimeSec < 180 and kills === 0', async () => {
    const early = makeMember({
      accountId: 'account.early',
      playerName: 'EarlyOut',
      survivalTimeSec: 179,
      kills: 0,
      damageDealt: 45,
    });
    const exactBoundary = makeMember({
      accountId: 'account.boundary',
      playerName: 'Boundary180',
      survivalTimeSec: 180,
      kills: 0,
      damageDealt: 110,
    });
    const earlyWithKill = makeMember({
      accountId: 'account.withkill',
      playerName: 'EarlyKill',
      survivalTimeSec: 120,
      kills: 1,
      damageDealt: 120,
    });

    const advices = await provider.generate(
      makeContext({
        squad: [early, exactBoundary, earlyWithKill],
        ruleFindings: [early, exactBoundary, earlyWithKill].map((m) => ({
          accountId: m.accountId,
          signals: makeSignals(m.accountId),
        })),
      }),
    );

    const byId = new Map(advices.map((a) => [a.accountId, a]));
    expect(byId.get('account.early')?.tags).toContain('前期出局');
    expect(byId.get('account.early')?.summary).toMatch(/前期|落地|出局/);
    expect(byId.get('account.boundary')?.tags).not.toContain('前期出局');
    expect(byId.get('account.withkill')?.tags).not.toContain('前期出局');
    assertNoBannedWords(advices);
  });

  it('triggers 脱离队伍 when nearestAliveTeammateAtDeathM >= 150', async () => {
    const isolated = makeMember({ accountId: 'account.iso', playerName: 'SoloRunner' });
    const close = makeMember({ accountId: 'account.close', playerName: 'TeamPlayer' });
    const lastAlive = makeMember({ accountId: 'account.last', playerName: 'LastSurvivor' });

    const advices = await provider.generate(
      makeContext({
        squad: [isolated, close, lastAlive],
        ruleFindings: [
          {
            accountId: isolated.accountId,
            signals: makeSignals(isolated.accountId, { nearestAliveTeammateAtDeathM: 150 }),
          },
          {
            accountId: close.accountId,
            signals: makeSignals(close.accountId, { nearestAliveTeammateAtDeathM: 149.9 }),
          },
          {
            accountId: lastAlive.accountId,
            signals: makeSignals(lastAlive.accountId, { nearestAliveTeammateAtDeathM: null }),
          },
        ],
      }),
    );

    const byId = new Map(advices.map((a) => [a.accountId, a]));
    expect(byId.get('account.iso')?.tags).toContain('脱离队伍');
    expect(byId.get('account.iso')?.summary).toContain('150m');
    expect(byId.get('account.close')?.tags).not.toContain('脱离队伍');
    expect(byId.get('account.last')?.tags).not.toContain('脱离队伍');
    assertNoBannedWords(advices);
  });

  it('triggers 收边偏晚 when diedOutsideSafeZone is true or deathCauseCategory is bluezone', async () => {
    const outsideZone = makeMember({ accountId: 'account.out', playerName: 'LateRotator' });
    const bluezoneDeath = makeMember({ accountId: 'account.bz', playerName: 'BluezoneVictim' });
    const insideZone = makeMember({ accountId: 'account.in', playerName: 'SafeRotator' });

    const advices = await provider.generate(
      makeContext({
        squad: [outsideZone, bluezoneDeath, insideZone],
        ruleFindings: [
          {
            accountId: outsideZone.accountId,
            signals: makeSignals(outsideZone.accountId, {
              diedOutsideSafeZone: true,
              deathCauseCategory: 'gun',
            }),
          },
          {
            accountId: bluezoneDeath.accountId,
            signals: makeSignals(bluezoneDeath.accountId, {
              diedOutsideSafeZone: false,
              deathCauseCategory: 'bluezone',
            }),
          },
          {
            accountId: insideZone.accountId,
            signals: makeSignals(insideZone.accountId, {
              diedOutsideSafeZone: false,
              deathCauseCategory: 'gun',
            }),
          },
        ],
      }),
    );

    const byId = new Map(advices.map((a) => [a.accountId, a]));
    expect(byId.get('account.out')?.tags).toContain('收边偏晚');
    expect(byId.get('account.out')?.summary).toMatch(/安全区|进圈|转点/);
    expect(byId.get('account.bz')?.tags).toContain('收边偏晚');
    expect(byId.get('account.bz')?.summary).toMatch(/蓝圈|进圈|毒/);
    expect(byId.get('account.in')?.tags).not.toContain('收边偏晚');
    assertNoBannedWords(advices);
  });

  it('triggers 决赛圈缺投掷 when rank <= 5, survivalTimeSec >= 900, and endgameThrowablesUsed === 0', async () => {
    const noThrow = makeMember({
      accountId: 'account.nothrow',
      playerName: 'NoNade',
      survivalTimeSec: 900,
    });
    const usedThrow = makeMember({
      accountId: 'account.used',
      playerName: 'NadeUser',
      survivalTimeSec: 1200,
    });
    const shortSurvival = makeMember({
      accountId: 'account.short',
      playerName: 'ShortEnd',
      survivalTimeSec: 899,
    });

    const top5Advices = await provider.generate(
      makeContext({
        match: makeMatch({ rank: 5 }),
        squad: [noThrow, usedThrow, shortSurvival],
        ruleFindings: [
          {
            accountId: noThrow.accountId,
            signals: makeSignals(noThrow.accountId, { endgameThrowablesUsed: 0 }),
          },
          {
            accountId: usedThrow.accountId,
            signals: makeSignals(usedThrow.accountId, { endgameThrowablesUsed: 1 }),
          },
          {
            accountId: shortSurvival.accountId,
            signals: makeSignals(shortSurvival.accountId, { endgameThrowablesUsed: 0 }),
          },
        ],
      }),
    );

    const top5ById = new Map(top5Advices.map((a) => [a.accountId, a]));
    expect(top5ById.get('account.nothrow')?.tags).toContain('决赛圈缺投掷');
    expect(top5ById.get('account.nothrow')?.summary).toMatch(/投掷|烟雾|手雷/);
    expect(top5ById.get('account.used')?.tags).not.toContain('决赛圈缺投掷');
    expect(top5ById.get('account.short')?.tags).not.toContain('决赛圈缺投掷');

    // Rank 6 should NOT trigger endgame low throwables
    const rank6Advices = await provider.generate(
      makeContext({
        match: makeMatch({ rank: 6 }),
        squad: [noThrow],
        ruleFindings: [
          {
            accountId: noThrow.accountId,
            signals: makeSignals(noThrow.accountId, { endgameThrowablesUsed: 0 }),
          },
        ],
      }),
    );
    expect(rank6Advices[0].tags).not.toContain('决赛圈缺投掷');
    assertNoBannedWords([...top5Advices, ...rank6Advices]);
  });

  it('triggers 输出核心 only for highest squad damage >= 400 and kills >= 3', async () => {
    const carry = makeMember({
      accountId: 'account.carry',
      playerName: 'TopFragger',
      damageDealt: 580,
      kills: 4,
    });
    const runnerUp = makeMember({
      accountId: 'account.second',
      playerName: 'SecondFragger',
      damageDealt: 450,
      kills: 3,
    });

    const advices = await provider.generate(
      makeContext({
        squad: [carry, runnerUp],
        ruleFindings: [carry, runnerUp].map((m) => ({
          accountId: m.accountId,
          signals: makeSignals(m.accountId),
        })),
      }),
    );

    const byId = new Map(advices.map((a) => [a.accountId, a]));
    expect(byId.get('account.carry')?.tags).toContain('输出核心');
    expect(byId.get('account.carry')?.summary).toContain('580');
    expect(byId.get('account.second')?.tags).not.toContain('输出核心');

    // Random teammate out-damaging tracked friend prevents tracked friend from getting 输出核心
    const randomTop = makeMember({
      accountId: 'account.randtop',
      playerName: 'RandomGod',
      isTracked: false,
      damageDealt: 850,
      kills: 7,
    });
    const outdamagedAdvices = await provider.generate(
      makeContext({
        squad: [carry, randomTop],
        ruleFindings: [carry, randomTop].map((m) => ({
          accountId: m.accountId,
          signals: makeSignals(m.accountId),
        })),
      }),
    );
    expect(outdamagedAdvices).toHaveLength(1);
    expect(outdamagedAdvices[0].tags).not.toContain('输出核心');

    // High damage with only 2 kills should NOT trigger 输出核心
    const lowKillHighDmg = makeMember({
      accountId: 'account.lowkill',
      playerName: 'Poker',
      damageDealt: 600,
      kills: 2,
    });
    const lowKillAdvices = await provider.generate(
      makeContext({
        squad: [lowKillHighDmg],
        ruleFindings: [
          {
            accountId: lowKillHighDmg.accountId,
            signals: makeSignals(lowKillHighDmg.accountId),
          },
        ],
      }),
    );
    expect(lowKillAdvices[0].tags).not.toContain('输出核心');
    assertNoBannedWords([...advices, ...outdamagedAdvices, ...lowKillAdvices]);
  });

  it('awards 输出核心 to both players when tied for highest squad damage >= 400 and kills >= 3', async () => {
    const p1 = makeMember({
      accountId: 'account.tie1',
      playerName: 'TieOne',
      damageDealt: 480,
      kills: 3,
    });
    const p2 = makeMember({
      accountId: 'account.tie2',
      playerName: 'TieTwo',
      damageDealt: 480,
      kills: 4,
    });

    const advices = await provider.generate(
      makeContext({
        squad: [p1, p2],
        ruleFindings: [p1, p2].map((m) => ({
          accountId: m.accountId,
          signals: makeSignals(m.accountId),
        })),
      }),
    );

    expect(advices.map((a) => a.tags)).toEqual([['输出核心'], ['输出核心']]);
    assertNoBannedWords(advices);
  });

  it('triggers 救人先锋 when revives >= 2', async () => {
    const medic = makeMember({ accountId: 'account.medic', playerName: 'Doc', revives: 2 });
    const oneRevive = makeMember({ accountId: 'account.one', playerName: 'Helper', revives: 1 });

    const advices = await provider.generate(
      makeContext({
        squad: [medic, oneRevive],
        ruleFindings: [medic, oneRevive].map((m) => ({
          accountId: m.accountId,
          signals: makeSignals(m.accountId),
        })),
      }),
    );

    const byId = new Map(advices.map((a) => [a.accountId, a]));
    expect(byId.get('account.medic')?.tags).toContain('救人先锋');
    expect(byId.get('account.medic')?.summary).toContain('2');
    expect(byId.get('account.one')?.tags).not.toContain('救人先锋');
    assertNoBannedWords(advices);
  });

  it('triggers 输出偏低 when survivalTimeSec >= 600 and damageDealt < 100', async () => {
    const lowDmg = makeMember({
      accountId: 'account.low',
      playerName: 'Looter',
      survivalTimeSec: 600,
      damageDealt: 99.6,
      kills: 0,
    });
    const okDmg = makeMember({
      accountId: 'account.ok',
      playerName: 'Fighter',
      survivalTimeSec: 800,
      damageDealt: 100,
      kills: 1,
    });
    const shortGame = makeMember({
      accountId: 'account.short',
      playerName: 'ShortGame',
      survivalTimeSec: 599,
      damageDealt: 50,
      kills: 0,
    });

    const advices = await provider.generate(
      makeContext({
        squad: [lowDmg, okDmg, shortGame],
        ruleFindings: [lowDmg, okDmg, shortGame].map((m) => ({
          accountId: m.accountId,
          signals: makeSignals(m.accountId),
        })),
      }),
    );

    const byId = new Map(advices.map((a) => [a.accountId, a]));
    expect(byId.get('account.low')?.tags).toContain('输出偏低');
    expect(byId.get('account.low')?.summary).toContain('99');
    expect(byId.get('account.low')?.summary).not.toContain('100');
    expect(byId.get('account.ok')?.tags).not.toContain('输出偏低');
    expect(byId.get('account.short')?.tags).not.toContain('输出偏低');
    assertNoBannedWords(advices);
  });

  it('falls back to 发挥稳定 on a balanced/good game when no other rule triggers', async () => {
    const balanced = makeMember({
      accountId: 'account.bal',
      playerName: 'SteadyPlayer',
      kills: 2,
      damageDealt: 280,
      revives: 1,
      survivalTimeSec: 1100,
    });

    const normalAdvices = await provider.generate(
      makeContext({
        match: makeMatch({ rank: 7 }),
        squad: [balanced],
        ruleFindings: [
          {
            accountId: balanced.accountId,
            signals: makeSignals(balanced.accountId, { endgameThrowablesUsed: 2 }),
          },
        ],
      }),
    );
    expect(normalAdvices[0].tags).toEqual(['发挥稳定']);
    expect(normalAdvices[0].summary.length).toBeGreaterThan(0);

    const chickenAdvices = await provider.generate(
      makeContext({
        match: makeMatch({ rank: 1 }),
        squad: [balanced],
        ruleFindings: [
          {
            accountId: balanced.accountId,
            signals: makeSignals(balanced.accountId, {
              endgameThrowablesUsed: 3,
              deathTimeSec: null,
              deathCauseCategory: null,
              nearestAliveTeammateAtDeathM: null,
            }),
          },
        ],
      }),
    );
    expect(chickenAdvices[0].tags).toEqual(['发挥稳定']);
    expect(chickenAdvices[0].summary).toContain('吃鸡');
    assertNoBannedWords([...normalAdvices, ...chickenAdvices]);
  });

  it('combines positive and actionable tags cleanly (e.g. 输出核心 + 决赛圈缺投掷)', async () => {
    const carryNoNade = makeMember({
      accountId: 'account.combo',
      playerName: 'CarryNoNade',
      damageDealt: 620,
      kills: 5,
      survivalTimeSec: 1400,
    });

    const advices = await provider.generate(
      makeContext({
        match: makeMatch({ rank: 2 }),
        squad: [carryNoNade],
        ruleFindings: [
          {
            accountId: carryNoNade.accountId,
            signals: makeSignals(carryNoNade.accountId, { endgameThrowablesUsed: 0 }),
          },
        ],
      }),
    );

    expect(advices[0].tags).toEqual(['输出核心', '决赛圈缺投掷']);
    expect(advices[0].summary).toContain('620');
    expect(advices[0].summary).toMatch(/投掷|烟雾|手雷/);
    assertNoBannedWords(advices);
  });

  it('gracefully degrades when telemetryDegraded is true without triggering telemetry-only tags', async () => {
    const carry = makeMember({
      accountId: 'account.carry',
      playerName: 'CarryDegraded',
      damageDealt: 510,
      kills: 4,
      revives: 2,
      survivalTimeSec: 1300,
    });
    const earlyOut = makeMember({
      accountId: 'account.early',
      playerName: 'EarlyDegraded',
      damageDealt: 20,
      kills: 0,
      revives: 0,
      survivalTimeSec: 110,
    });
    const lowDmg = makeMember({
      accountId: 'account.low',
      playerName: 'LowDegraded',
      damageDealt: 40,
      kills: 0,
      revives: 0,
      survivalTimeSec: 950,
    });
    const steady = makeMember({
      accountId: 'account.steady',
      playerName: 'SteadyDegraded',
      damageDealt: 250,
      kills: 2,
      revives: 0,
      survivalTimeSec: 1200,
    });

    // Case 1: ruleFindings has no signals
    const degradedNoSignals = await provider.generate(
      makeContext({
        match: makeMatch({ rank: 2 }),
        squad: [carry, earlyOut, lowDmg, steady],
        ruleFindings: [
          { accountId: carry.accountId },
          { accountId: earlyOut.accountId },
          { accountId: lowDmg.accountId },
        ],
        telemetryDegraded: true,
      }),
    );

    const byId = new Map(degradedNoSignals.map((a) => [a.accountId, a]));
    expect(byId.get('account.carry')?.tags).toEqual(['输出核心', '救人先锋']);
    expect(byId.get('account.early')?.tags).toEqual(['前期出局']);
    expect(byId.get('account.low')?.tags).toEqual(['输出偏低']);
    expect(byId.get('account.steady')?.tags).toEqual(['发挥稳定']);

    for (const advice of degradedNoSignals) {
      expect(advice.tags).not.toContain('脱离队伍');
      expect(advice.tags).not.toContain('收边偏晚');
      expect(advice.tags).not.toContain('决赛圈缺投掷');
    }

    // Case 2: even if stale signals were passed alongside telemetryDegraded: true,
    // telemetry-only rules must still be suppressed
    const degradedWithStaleSignals = await provider.generate(
      makeContext({
        match: makeMatch({ rank: 2 }),
        squad: [steady],
        ruleFindings: [
          {
            accountId: steady.accountId,
            signals: makeSignals(steady.accountId, {
              nearestAliveTeammateAtDeathM: 400,
              diedOutsideSafeZone: true,
              deathCauseCategory: 'bluezone',
              endgameThrowablesUsed: 0,
            }),
          },
        ],
        telemetryDegraded: true,
      }),
    );

    expect(degradedWithStaleSignals[0].tags).toEqual(['发挥稳定']);
    assertNoBannedWords([...degradedNoSignals, ...degradedWithStaleSignals]);
  });

  it('handles missing player signals cleanly even when telemetryDegraded is false', async () => {
    const member = makeMember({
      accountId: 'account.nosig',
      playerName: 'NoSignalPlayer',
      survivalTimeSec: 1200,
      damageDealt: 240,
      kills: 2,
    });

    const advices = await provider.generate(
      makeContext({
        match: makeMatch({ rank: 2 }),
        squad: [member],
        ruleFindings: [],
        telemetryDegraded: false,
      }),
    );

    expect(advices).toHaveLength(1);
    expect(advices[0].tags).toEqual(['发挥稳定']);
    expect(advices[0].tags).not.toContain('脱离队伍');
    expect(advices[0].tags).not.toContain('收边偏晚');
    expect(advices[0].tags).not.toContain('决赛圈缺投掷');
    assertNoBannedWords(advices);
  });
});

describe('createAdviceProvider factory and reserved LLM fallback', () => {
  it('returns RuleBasedAdviceProvider for mode "rules" without warnings', async () => {
    const logger = { warn: vi.fn() };
    const provider = createAdviceProvider('rules', logger);

    expect(provider).toBeInstanceOf(RuleBasedAdviceProvider);
    expect(provider.name).toBe('rules');
    expect(logger.warn).not.toHaveBeenCalled();

    const advices = await provider.generate(makeContext());
    expect(advices).toHaveLength(1);
    assertNoBannedWords(advices, [provider.name]);
  });

  it('returns NoopAdviceProvider for mode "off" that always returns []', async () => {
    const logger = { warn: vi.fn() };
    const provider = createAdviceProvider('off', logger);

    expect(provider).toBeInstanceOf(NoopAdviceProvider);
    expect(provider.name).toBe('off');
    expect(logger.warn).not.toHaveBeenCalled();

    const advices = await provider.generate(makeContext());
    expect(advices).toEqual([]);
  });

  it('logs a warning once for mode "llm" and returns ReservedLlmAdviceProvider delegating to RuleBasedAdviceProvider with zero network calls', async () => {
    const logger = { warn: vi.fn() };
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    try {
      const provider = createAdviceProvider('llm', logger);

      expect(provider).toBeInstanceOf(ReservedLlmAdviceProvider);
      expect(logger.warn).toHaveBeenCalledTimes(1);

      const warnMessage = String(logger.warn.mock.calls[0]?.[0] ?? '');
      expect(warnMessage.length).toBeGreaterThan(0);
      expect(warnMessage.toLowerCase()).toContain('llm');

      const ctx = makeContext({
        match: makeMatch({ rank: 3 }),
        squad: [
          makeMember({
            accountId: 'account.alice',
            playerName: 'Alice',
            damageDealt: 550,
            kills: 4,
            survivalTimeSec: 1200,
          }),
        ],
        ruleFindings: [
          {
            accountId: 'account.alice',
            signals: makeSignals('account.alice', { endgameThrowablesUsed: 0 }),
          },
        ],
      });

      const expected = await new RuleBasedAdviceProvider().generate(ctx);
      const actual1 = await provider.generate(ctx);
      const actual2 = await provider.generate(ctx);

      expect(actual1).toEqual(expected);
      expect(actual2).toEqual(expected);
      // Warning was emitted strictly once at factory creation, never repeated per generate()
      expect(logger.warn).toHaveBeenCalledTimes(1);
      // Strictly zero external HTTP calls in v1
      expect(fetchSpy).not.toHaveBeenCalled();
      assertNoBannedWords(actual1, [provider.name, warnMessage]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('accepts a real pino logger instance directly', async () => {
    const pinoLogger = pino({ level: 'silent' });
    const provider = createAdviceProvider('llm', pinoLogger);
    expect(provider).toBeInstanceOf(ReservedLlmAdviceProvider);
    const advices = await provider.generate(makeContext());
    expect(advices).toHaveLength(1);
    assertNoBannedWords(advices);
  });
});
