import { describe, expect, it, vi } from 'vitest';
import {
  createDailySummaryReviewProvider,
  DAILY_REVIEW_TAGS,
  NoopDailySummaryProvider,
  ReservedLlmDailySummaryProvider,
  RuleBasedDailySummaryProvider,
} from '../../src/advice/daily-summary-provider.js';
import type {
  DailyPlayerStats,
  DailySummaryReviewContext,
} from '../../src/advice/daily-summary-types.js';

function makePlayer(overrides: Partial<DailyPlayerStats> = {}): DailyPlayerStats {
  return {
    accountId: 'acc-1',
    pubgName: 'PlayerOne',
    displayName: '一号位',
    matchesPlayed: 4,
    wins: 1,
    top5Count: 2,
    avgRank: 5.5,
    bestRank: 1,
    totalKills: 8,
    totalAssists: 4,
    totalDeaths: 3,
    kda: 4.0,
    totalDbnos: 6,
    totalDamage: 1200,
    avgDamage: 300,
    totalRevives: 1,
    totalSurvivalTimeSec: 4200,
    avgSurvivalTimeSec: 1050,
    headshotKills: 2,
    longestKill: 182,
    totalHeals: 4,
    totalBoosts: 5,
    totalHealAmount: 210,
    totalThrowablePickups: 8,
    totalThrowablesUsed: 5,
    totalThrowableDamage: 80,
    totalThrowableKills: 0,
    totalFriendlyFireDamage: 0,
    earlyDeathCount: 0,
    bluezoneDeathCount: 0,
    selfKillCount: 0,
    telemetryMatchesCount: 4,
    telemetryDegradedMatchesCount: 0,
    ...overrides,
  };
}

function makeContext(
  players: DailyPlayerStats[],
  overrides: Partial<DailySummaryReviewContext> = {},
): DailySummaryReviewContext {
  const totalWins = overrides.totalWins ?? 1;
  return {
    gamingDate: '2026-12-15',
    timezone: 'Asia/Shanghai',
    sessionStartMs: Date.parse('2026-12-15T11:30:00.000Z'),
    sessionEndMs: Date.parse('2026-12-15T14:40:00.000Z'),
    totalMatches: 4,
    totalWins,
    squadTotalKills: 18,
    squadTotalDamage: 2850,
    anyTelemetryDegraded: false,
    matches: [
      {
        matchId: 'm-1',
        mapZh: '艾伦格',
        modeLabel: '经典四排 FPP',
        rank: 1,
        totalTeams: 25,
        won: true,
        startedAtMs: Date.parse('2026-12-15T11:30:00.000Z'),
        finishedAtMs: Date.parse('2026-12-15T12:00:00.000Z'),
        durationSec: 1800,
        squadKills: 10,
        squadDamage: 1450,
        telemetryDegraded: false,
      },
    ],
    players,
    ...overrides,
  };
}

describe('DailySummaryReviewProvider', () => {
  it('assigns firepower, medic, throwable master, hoarder, heavy healer, early box, bluezone, and friendly fire tags accurately', async () => {
    const provider = new RuleBasedDailySummaryProvider();
    const ctx = makeContext([
      makePlayer({
        accountId: 'acc-carry',
        pubgName: 'Carry',
        displayName: '枪神',
        totalDamage: 2150,
        avgDamage: 537.5,
        kda: 5.5,
        totalThrowableDamage: 240,
        totalThrowableKills: 2,
      }),
      makePlayer({
        accountId: 'acc-medic',
        pubgName: 'Medic',
        displayName: '奶妈',
        totalDamage: 620,
        avgDamage: 155,
        kda: 1.5,
        totalRevives: 4,
        totalHealAmount: 520,
        totalHeals: 8,
        totalBoosts: 7,
      }),
      makePlayer({
        accountId: 'acc-hoarder',
        pubgName: 'Hoarder',
        displayName: null,
        totalDamage: 380,
        avgDamage: 95,
        kda: 0.75,
        totalThrowablePickups: 10,
        totalThrowablesUsed: 2,
        earlyDeathCount: 2,
        bluezoneDeathCount: 2,
        totalFriendlyFireDamage: 65,
      }),
      makePlayer({
        accountId: 'acc-steady',
        pubgName: 'Steady',
        displayName: '稳健哥',
        totalDamage: 880,
        avgDamage: 220,
        kda: 1.8,
        totalRevives: 1,
        totalHealAmount: 190,
        totalThrowablePickups: 5,
        totalThrowablesUsed: 4,
        totalThrowableDamage: 45,
      }),
    ]);

    const result = await provider.generate(ctx);

    expect(result.provider).toBe('rules');
    expect(result.overallHeadline).toContain('吃鸡 1 次');
    expect(result.playerReviews).toHaveLength(4);

    const byId = new Map(result.playerReviews.map((r) => [r.accountId, r]));

    expect(byId.get('acc-carry')?.tags).toContain(DAILY_REVIEW_TAGS.FIREPOWER_CORE);
    expect(byId.get('acc-carry')?.tags).toContain(DAILY_REVIEW_TAGS.THROWABLE_MASTER);
    expect(byId.get('acc-carry')?.comment).toContain('2150');
    expect(byId.get('acc-carry')?.comment).toContain('240');

    expect(byId.get('acc-medic')?.tags).toContain(DAILY_REVIEW_TAGS.BATTLE_MEDIC);
    expect(byId.get('acc-medic')?.tags).toContain(DAILY_REVIEW_TAGS.HEAVY_HEALER);
    expect(byId.get('acc-medic')?.comment).toContain('4 次救援');

    // Hoarder hits 4 notable conditions; tags are capped at 3 and displayName falls back to pubgName
    const hoarder = byId.get('acc-hoarder')!;
    expect(hoarder.playerName).toBe('Hoarder');
    expect(hoarder.tags.length).toBeLessThanOrEqual(3);
    expect(hoarder.tags).toContain(DAILY_REVIEW_TAGS.GRENADE_HOARDER);
    expect(hoarder.tags).toContain(DAILY_REVIEW_TAGS.EARLY_BOX);
    expect(hoarder.tags).toContain(DAILY_REVIEW_TAGS.BLUEZONE_RUNNER);

    expect(byId.get('acc-steady')?.tags).toEqual([DAILY_REVIEW_TAGS.STEADY]);
    expect(byId.get('acc-steady')?.comment).toContain('稳健');

    // Verify friendly fire tag separately when not capped
    const ffCtx = makeContext([
      makePlayer({
        accountId: 'acc-ff',
        totalDamage: 300,
        avgDamage: 100,
        kda: 1.0,
        totalFriendlyFireDamage: 55,
      }),
    ]);
    const ffRes = await provider.generate(ffCtx);
    expect(ffRes.playerReviews[0].tags).toContain(DAILY_REVIEW_TAGS.FRIENDLY_FIRE_ALERT);
    expect(ffRes.playerReviews[0].comment).toContain('55');

    // Ensure zero cheat/ban wording anywhere in output
    const combinedText = [
      result.overallHeadline ?? '',
      ...result.playerReviews.flatMap((r) => [...r.tags, r.comment]),
      ...ffRes.playerReviews.flatMap((r) => [...r.tags, r.comment]),
    ].join(' ');
    expect(combinedText).not.toMatch(/外挂|作弊|封号|开挂|透视|自瞄|cheat|hack|ban/i);
  });

  it('skips telemetry-only tags gracefully when all player matches have degraded telemetry', async () => {
    const provider = new RuleBasedDailySummaryProvider();
    const ctx = makeContext(
      [
        makePlayer({
          accountId: 'acc-deg',
          totalDamage: 320,
          avgDamage: 160,
          kda: 1.2,
          totalHeals: 6,
          totalBoosts: 6,
          totalHealAmount: 0,
          totalThrowablePickups: 12,
          totalThrowablesUsed: 0,
          totalThrowableDamage: 300,
          totalFriendlyFireDamage: 100,
          bluezoneDeathCount: 3,
          telemetryMatchesCount: 0,
          telemetryDegradedMatchesCount: 2,
        }),
      ],
      { anyTelemetryDegraded: true },
    );

    const result = await provider.generate(ctx);
    const review = result.playerReviews[0];
    expect(review.tags).not.toContain(DAILY_REVIEW_TAGS.THROWABLE_MASTER);
    expect(review.tags).not.toContain(DAILY_REVIEW_TAGS.GRENADE_HOARDER);
    expect(review.tags).not.toContain(DAILY_REVIEW_TAGS.FRIENDLY_FIRE_ALERT);
    expect(review.tags).not.toContain(DAILY_REVIEW_TAGS.BLUEZONE_RUNNER);
    // Non-telemetry fallback heavy healer via heals + boosts >= 10 still works
    expect(review.tags).toContain(DAILY_REVIEW_TAGS.HEAVY_HEALER);
    expect(review.comment).toContain('12 份药品与能量');
  });

  it('supports off mode (Noop) and reserved LLM mode with zero external network calls', async () => {
    const warn = vi.fn();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    try {
      const offProvider = createDailySummaryReviewProvider('off', { warn });
      expect(offProvider).toBeInstanceOf(NoopDailySummaryProvider);
      expect(await offProvider.generate(makeContext([makePlayer()]))).toEqual({
        provider: 'off',
        overallHeadline: null,
        playerReviews: [],
      });

      const llmProvider = createDailySummaryReviewProvider('llm', { warn });
      expect(llmProvider).toBeInstanceOf(ReservedLlmDailySummaryProvider);
      expect(warn).toHaveBeenCalledTimes(1);

      const llmResult = await llmProvider.generate(makeContext([makePlayer()]));
      expect(llmResult.provider).toBe('llm-reserved');
      expect(llmResult.playerReviews).toHaveLength(1);
      expect(fetchSpy).not.toHaveBeenCalled();

      const rulesProvider = createDailySummaryReviewProvider('rules', { warn });
      expect(rulesProvider).toBeInstanceOf(RuleBasedDailySummaryProvider);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
