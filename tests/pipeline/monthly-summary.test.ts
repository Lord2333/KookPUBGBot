import { describe, expect, it, vi } from 'vitest';
import type { DailyMatchPlayerRecord } from '../../src/storage/daily-stats-store.js';
import type { MonthlySummaryReviewProvider } from '../../src/advice/monthly-summary-types.js';
import {
  MonthlySummaryService,
  aggregateMonthlyRecords,
} from '../../src/pipeline/monthly-summary.js';

function makeRecord(overrides: Partial<DailyMatchPlayerRecord> = {}): DailyMatchPlayerRecord {
  return {
    matchId: 'match-1',
    accountId: 'account.alpha',
    gamingDate: '2026-12-01',
    pubgName: 'Alpha_PUBG',
    displayName: '阿强',
    rosterId: 'roster-1',
    rank: 1,
    totalTeams: 25,
    won: true,
    mapZh: '艾伦格',
    modeLabel: '四排 TPP',
    startedAtMs: Date.parse('2026-12-01T12:00:00.000Z'),
    finishedAtMs: Date.parse('2026-12-01T12:28:00.000Z'),
    durationSec: 1680,
    kills: 4,
    assists: 2,
    deaths: 0,
    dbnos: 3,
    damageDealt: 520,
    revives: 1,
    survivalTimeSec: 1680,
    headshotKills: 1,
    longestKill: 185,
    heals: 3,
    boosts: 4,
    healAmount: 140,
    throwablePickups: 5,
    throwablesUsed: 3,
    throwableDamage: 90,
    throwableKills: 1,
    friendlyFireDamage: 0,
    diedOutsideSafeZone: false,
    selfKilled: false,
    telemetryDegraded: false,
    weaponsAcquired: 4,
    walkDistance: 2100,
    rideDistance: 1200,
    swimDistance: 0,
    roadKills: 0,
    vehicleDestroys: 0,
    meleeKills: 0,
    meleeDamage: 0,
    crossbowKills: 0,
    crossbowDamage: 0,
    vehicleImpactKills: 0,
    vehicleImpactDamage: 0,
    vehicleExplosionKills: 0,
    vehicleExplosionDamage: 0,
    medPickups: 3,
    boostPickups: 4,
    smokePickups: 2,
    lv3GearPickups: 1,
    endgameThrowablesUsed: 1,
    nearestTeammateAtDeathM: null,
    nonGunBreakdownJson: null,
    ...overrides,
  };
}

function makeFakeDeps(initialRecords: DailyMatchPlayerRecord[] = [], nowMsRef = { value: Date.parse('2027-01-01T02:00:00.000Z') }) {
  const sentMap = new Map<string, string>();
  let paused = false;
  const recordsByMonth = new Map<string, DailyMatchPlayerRecord[]>();
  for (const r of initialRecords) {
    const ym = r.gamingDate.slice(0, 7);
    const list = recordsByMonth.get(ym) ?? [];
    list.push(r);
    recordsByMonth.set(ym, list);
  }

  const dailyStatsStore = {
    listByMonth: vi.fn((ym: string) => recordsByMonth.get(ym) ?? []),
    getMonthlySummarySent: vi.fn((ym: string) => sentMap.get(ym) ?? null),
    markMonthlySummarySent: vi.fn((ym: string, val: string) => {
      sentMap.set(ym, val);
    }),
  };

  const matchStore = {
    isAutoPushPaused: vi.fn(() => paused),
  };

  const rosterStore = {
    listActive: vi.fn(() => [
      { accountId: 'account.alpha', pubgName: 'Alpha_PUBG', displayName: '阿强' },
    ]),
  };

  const cardRenderer = {
    renderMonthlySummary: vi.fn(async () => Buffer.from('fake-png')),
  };

  const kookClient = {
    uploadAsset: vi.fn(async () => 'https://img.kookapp.cn/assets/monthly.png'),
    sendChannelImage: vi.fn(async () => ({ msgId: 'msg-monthly-1' })),
  };

  const reviewProvider: MonthlySummaryReviewProvider = {
    name: 'rules',
    generate: vi.fn(async () => ({
      playerReviews: [
        {
          accountId: 'account.alpha',
          roleTag: '火力核心',
          badge: '吃鸡主力',
          loot: '物资收集良好',
          fight: '战斗思路稳健',
          advice: '继续保持配合',
        },
      ],
      source: 'rules' as const,
    })),
  };

  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };

  return {
    sentMap,
    setPaused: (v: boolean) => {
      paused = v;
    },
    setRecords: (ym: string, rows: DailyMatchPlayerRecord[]) => {
      recordsByMonth.set(ym, rows);
    },
    dailyStatsStore,
    matchStore,
    rosterStore,
    cardRenderer,
    kookClient,
    reviewProvider,
    logger,
    nowMs: () => nowMsRef.value,
  };
}

describe('aggregateMonthlyRecords (RF-5 & RF-6)', () => {
  it('computes dynamic 4/5/6 week calendars including 2027-02 (28 cells) and leap Feb 2028', () => {
    const feb2027 = aggregateMonthlyRecords([], {
      yearMonth: '2027-02',
      timezone: 'Asia/Shanghai',
      channelName: '测试队',
    });
    expect(feb2027.calendarWeeks).toBe(4);
    expect(feb2027.calendarCells).toHaveLength(28);
    expect(feb2027.calendarCells.every((c) => c.inCurrentMonth)).toBe(true);
    expect(feb2027.calendarCells[0]!.date).toBe('2027-02-01');
    expect(feb2027.calendarCells[27]!.date).toBe('2027-02-28');

    const dec2026 = aggregateMonthlyRecords([], {
      yearMonth: '2026-12',
      timezone: 'Asia/Shanghai',
      channelName: '测试队',
    });
    expect(dec2026.calendarWeeks).toBe(5);
    expect(dec2026.calendarCells).toHaveLength(35);

    const nov2026 = aggregateMonthlyRecords([], {
      yearMonth: '2026-11',
      timezone: 'Asia/Shanghai',
      channelName: '测试队',
    });
    expect(nov2026.calendarWeeks).toBe(6);
    expect(nov2026.calendarCells).toHaveLength(42);

    const feb2028 = aggregateMonthlyRecords([], {
      yearMonth: '2028-02',
      timezone: 'Asia/Shanghai',
      channelName: '测试队',
    });
    expect(feb2028.calendarCells.filter((c) => c.inCurrentMonth)).toHaveLength(29);
    expect(feb2028.calendarWeeks).toBe(5);
    expect(feb2028.calendarCells).toHaveLength(35);
  });

  it('deduplicates 4-player same match win as 1/1 and marks future dates without counting restDays', () => {
    const records = ['a', 'b', 'c', 'd'].map((id) =>
      makeRecord({
        matchId: 'squad-win-1',
        rosterId: 'roster-1',
        accountId: `account.${id}`,
        pubgName: `P_${id}`,
        displayName: `队员${id}`,
        gamingDate: '2026-12-03',
        won: true,
        kills: 2,
        damageDealt: 300,
      }),
    );

    const summary = aggregateMonthlyRecords(records, {
      yearMonth: '2026-12',
      timezone: 'Asia/Shanghai',
      channelName: '测试队',
      currentGamingDate: '2026-12-05',
    });

    expect(summary.isRealtime).toBe(true);
    expect(summary.asOfDate).toBe('2026-12-05');
    expect(summary.periodEndDate).toBe('2026-12-05');
    expect(summary.totalMatches).toBe(1);
    expect(summary.totalWins).toBe(1);
    expect(summary.winRate).toBe(100);
    expect(summary.activeDays).toBe(1);
    expect(summary.restDays).toBe(4); // Dec 1,2,4,5 (future Dec 6..31 excluded)

    const dec3 = summary.calendarCells.find((c) => c.date === '2026-12-03')!;
    expect(dec3.matches).toBe(1);
    expect(dec3.wins).toBe(1);
    expect(dec3.heatLevel).toBe('win1');

    const dec6 = summary.calendarCells.find((c) => c.date === '2026-12-06')!;
    expect(dec6.isFuture).toBe(true);
    expect(dec6.heatLevel).toBe('future');
  });

  it('computes per-match Math.max(vehicleImpactKills, roadKills) across mixed degraded/non-degraded rows and survives corrupt JSON', () => {
    const records = [
      // Non-degraded match where vehicleImpactKills (2) > roadKills (1) -> contributes 2
      makeRecord({
        matchId: 'm-1',
        gamingDate: '2026-12-02',
        telemetryDegraded: false,
        vehicleImpactKills: 2,
        roadKills: 1,
        vehicleImpactDamage: 200,
        vehicleExplosionKills: 1,
        vehicleExplosionDamage: 120,
        vehicleDestroys: 1,
        throwableKills: 2,
        throwableDamage: 180,
        meleeKills: 1,
        meleeDamage: 90,
        crossbowKills: 1,
        crossbowDamage: 105,
        nonGunBreakdownJson: JSON.stringify({
          throwableKills: { 破片手雷: 2 },
          meleeKills: { 平底锅: 1, 十字弩: 1 },
          vehicleKills: { impact: 2, explosion: 1 },
        }),
      }),
      // Degraded match where roadKills (2) is the only signal (vehicleImpactKills=0) -> contributes 2
      makeRecord({
        matchId: 'm-2',
        gamingDate: '2026-12-03',
        telemetryDegraded: true,
        vehicleImpactKills: 0,
        roadKills: 2,
        vehicleImpactDamage: 500, // ignored because telemetryDegraded
        vehicleExplosionKills: 3, // ignored because telemetryDegraded
        throwableKills: 5, // ignored because telemetryDegraded
        vehicleDestroys: 2,
        nonGunBreakdownJson: '{corrupt-json!!!',
      }),
      // Non-degraded match where roadKills (1) > vehicleImpactKills (0) -> contributes 1
      makeRecord({
        matchId: 'm-3',
        gamingDate: '2026-12-04',
        telemetryDegraded: false,
        throwableKills: 0,
        throwableDamage: 0,
        vehicleImpactKills: 0,
        roadKills: 1,
        vehicleImpactDamage: 80,
        nonGunBreakdownJson: JSON.stringify(['not-an-object']),
      }),
    ];

    const summary = aggregateMonthlyRecords(records, {
      yearMonth: '2026-12',
      timezone: 'Asia/Shanghai',
      channelName: '测试队',
    });

    // If done naively by summing first: Math.max(2, 4) = 4 (WRONG!).
    // Per-match Math.max then sum: 2 + 2 + 1 = 5 (RIGHT!).
    const impactChip = summary.nonGun.vehicle.chips.find((c) => c.label === '碾压撞杀');
    const expChip = summary.nonGun.vehicle.chips.find((c) => c.label === '扫爆载具');
    const destroyChip = summary.nonGun.vehicle.chips.find((c) => c.label === '炸毁载具');
    expect(impactChip?.value).toBe(5);
    expect(expChip?.value).toBe(1);
    expect(destroyChip?.value).toBe(3);
    expect(summary.nonGun.vehicle.kills).toBe(6);
    expect(summary.nonGun.vehicle.damage).toBe(400);

    expect(summary.nonGun.throwable.kills).toBe(2);
    expect(summary.nonGun.throwable.damage).toBe(180);
    expect(summary.nonGun.throwable.chips).toEqual([{ label: '破片手雷', value: 2 }]);

    expect(summary.nonGun.melee.kills).toBe(2);
    expect(summary.nonGun.melee.damage).toBe(195);
    expect(summary.nonGun.melee.chips).toEqual([
      { label: '十字弩', value: 1 },
      { label: '平底锅', value: 1 },
    ]);
  });

  it('fills empty non-gun placeholder chips and handles all 3 radar card empty states', () => {
    const zeroWinRecords = [
      makeRecord({
        matchId: 'm-1',
        gamingDate: '2026-12-01',
        won: false,
        rank: 12,
        kills: 6,
        damageDealt: 700,
        throwableKills: 0,
        throwableDamage: 0,
        meleeKills: 0,
        meleeDamage: 0,
        crossbowKills: 0,
        crossbowDamage: 0,
        vehicleImpactKills: 0,
        vehicleImpactDamage: 0,
        vehicleExplosionKills: 0,
        vehicleExplosionDamage: 0,
        roadKills: 0,
        vehicleDestroys: 0,
      }),
      makeRecord({
        matchId: 'm-2',
        gamingDate: '2026-12-02',
        won: false,
        rank: 8,
        kills: 3,
        damageDealt: 450,
        throwableKills: 0,
        throwableDamage: 0,
      }),
    ];

    const zeroSummary = aggregateMonthlyRecords(zeroWinRecords, {
      yearMonth: '2026-12',
      timezone: 'Asia/Shanghai',
      channelName: '测试队',
    });

    expect(zeroSummary.nonGun.throwable.chips).toEqual([{ label: '本月暂无入账' }]);
    expect(zeroSummary.nonGun.melee.chips).toEqual([{ label: '本月暂无入账' }]);
    expect(zeroSummary.nonGun.vehicle.chips).toEqual([{ label: '本月暂无入账' }]);

    expect(zeroSummary.radarCards.find((c) => c.kind === 'peak')?.title).toBe('本月火力巅峰夜');
    expect(zeroSummary.radarCards.find((c) => c.kind === 'streak')?.headline).toBe('连战 2 天');
    expect(zeroSummary.radarCards.find((c) => c.kind === 'worst')?.headline).toBe('12/01 0鸡/1局');

    // Single win across entire month, winning every active day
    const singleWin = aggregateMonthlyRecords(
      [makeRecord({ matchId: 'm-win', gamingDate: '2026-12-05', won: true })],
      {
        yearMonth: '2026-12',
        timezone: 'Asia/Shanghai',
        channelName: '测试队',
      },
    );
    expect(singleWin.radarCards.find((c) => c.kind === 'streak')?.headline).toBe('单鸡收官');
    expect(singleWin.radarCards.find((c) => c.kind === 'worst')?.headline).toBe('出战必吃鸡');

    // Multi-win streak across consecutive matches
    const multiWin = aggregateMonthlyRecords(
      [
        makeRecord({ matchId: 'm-w1', gamingDate: '2026-12-05', won: true, finishedAtMs: 1000 }),
        makeRecord({ matchId: 'm-w2', gamingDate: '2026-12-06', won: true, finishedAtMs: 2000 }),
        makeRecord({ matchId: 'm-w3', gamingDate: '2026-12-06', won: true, finishedAtMs: 3000 }),
      ],
      {
        yearMonth: '2026-12',
        timezone: 'Asia/Shanghai',
        channelName: '测试队',
      },
    );
    const streakCard = multiWin.radarCards.find((c) => c.kind === 'streak')!;
    expect(streakCard.headline).toBe('3 连鸡');
    expect(streakCard.subtitle).toContain('12/05–12/06');
  });

  it('enforces 25% match MVP eligibility threshold and falls back to #1 if nobody qualifies', () => {
    const records: DailyMatchPlayerRecord[] = [];
    // 8 total matches; 25% threshold = ceil(8 * 0.25) = 2 matches
    for (let i = 1; i <= 8; i++) {
      records.push(
        makeRecord({
          matchId: `m-${i}`,
          gamingDate: `2026-12-0${i}`,
          accountId: 'account.regular',
          pubgName: 'Regular',
          displayName: '主力',
          kills: 2,
          assists: 1,
          deaths: 1,
          damageDealt: 300,
          won: i === 1,
        }),
      );
    }
    // Guest plays 1 insane game (higher composite score, but < 2 matches!)
    records.push(
      makeRecord({
        matchId: 'm-1',
        gamingDate: '2026-12-01',
        accountId: 'account.guest',
        pubgName: 'Guest',
        displayName: '客串',
        kills: 15,
        assists: 5,
        deaths: 0,
        damageDealt: 1800,
        won: true,
      }),
    );

    const summary = aggregateMonthlyRecords(records, {
      yearMonth: '2026-12',
      timezone: 'Asia/Shanghai',
      channelName: '测试队',
    });

    // Guest is ranked #1 by composite score, but Regular wins MVP via 25% threshold
    expect(summary.players[0]!.accountId).toBe('account.guest');
    expect(summary.players[0]!.isMvp).toBe(false);
    expect(summary.players[1]!.accountId).toBe('account.regular');
    expect(summary.players[1]!.isMvp).toBe(true);
    expect(summary.players[0]!.kda).toBe(20);
    expect(summary.players[1]!.kda).toBe(3);

    // Fallback: 5 matches (threshold = 2), 5 distinct players each playing 1 match -> #1 gets MVP
    const oneEach = Array.from({ length: 5 }, (_, idx) =>
      makeRecord({
        matchId: `solo-${idx}`,
        gamingDate: `2026-12-0${idx + 1}`,
        accountId: `account.u${idx}`,
        pubgName: `U${idx}`,
        kills: idx === 4 ? 10 : 1,
        damageDealt: idx === 4 ? 1000 : 100,
      }),
    );
    const fallbackSummary = aggregateMonthlyRecords(oneEach, {
      yearMonth: '2026-12',
      timezone: 'Asia/Shanghai',
      channelName: '测试队',
    });
    expect(fallbackSummary.players[0]!.accountId).toBe('account.u4');
    expect(fallbackSummary.players[0]!.isMvp).toBe(true);
  });

  it('prefers active roster display name and computes v3 enhancedStatsCoverage accurately', () => {
    const legacyRow = makeRecord({
      matchId: 'legacy-1',
      weaponsAcquired: 0,
      walkDistance: 0,
      rideDistance: 0,
      swimDistance: 0,
      roadKills: 0,
      vehicleDestroys: 0,
      meleeKills: 0,
      meleeDamage: 0,
      crossbowKills: 0,
      crossbowDamage: 0,
      vehicleImpactKills: 0,
      vehicleImpactDamage: 0,
      vehicleExplosionKills: 0,
      vehicleExplosionDamage: 0,
      medPickups: 0,
      boostPickups: 0,
      smokePickups: 0,
      lv3GearPickups: 0,
      endgameThrowablesUsed: 0,
      nearestTeammateAtDeathM: null,
      nonGunBreakdownJson: null,
      displayName: '旧昵称',
    });
    const v3Row = makeRecord({
      matchId: 'v3-1',
      walkDistance: 1200,
      weaponsAcquired: 3,
      displayName: '旧昵称',
    });

    const summary = aggregateMonthlyRecords([legacyRow, v3Row], {
      yearMonth: '2026-12',
      timezone: 'Asia/Shanghai',
      channelName: '测试队',
      activeRosterById: new Map([
        ['account.alpha', { pubgName: 'Alpha_New', displayName: '最新昵称' }],
      ]),
    });

    expect(summary.enhancedStatsCoverage).toBe(0.5);
    expect(summary.players[0]!.displayName).toBe('最新昵称');
    expect(summary.players[0]!.pubgName).toBe('Alpha_New');
  });
});

describe('MonthlySummaryService scheduling & manual push (RF-8)', () => {
  it('triggers on day 1 at 10:00 (not 09:59), recovers on days 1-3, skips day 4+, and marks skipped_empty for 0 matches', async () => {
    const clock = { value: Date.parse('2027-01-01T01:59:00.000Z') }; // 2027-01-01 09:59 CST
    const deps = makeFakeDeps([makeRecord({ gamingDate: '2026-12-15' })], clock);
    const svc = new MonthlySummaryService({
      ...deps,
      channelId: 'ch-1',
      channelName: '测试队',
      timezone: 'Asia/Shanghai',
      adviceMode: 'rules',
      monthlySummaryEnabled: true,
      monthlySummaryHour: 10,
    });

    // 09:59 -> skip
    expect(await svc.checkAndTriggerScheduledPush()).toBeNull();
    expect(deps.kookClient.sendChannelImage).not.toHaveBeenCalled();

    // 10:00 -> push & mark sent
    clock.value = Date.parse('2027-01-01T02:00:00.000Z');
    const pushed = await svc.checkAndTriggerScheduledPush();
    expect(pushed?.sent).toBe(true);
    expect(pushed?.yearMonth).toBe('2026-12');
    expect(deps.cardRenderer.renderMonthlySummary).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ priority: 'normal', channelId: 'ch-1' }),
    );
    expect(deps.sentMap.get('2026-12')).toBeTruthy();

    // Second check same month -> idempotent skip
    expect(await svc.checkAndTriggerScheduledPush()).toBeNull();

    // Day 2 recovery for empty month -> skipped_empty
    clock.value = Date.parse('2027-02-02T00:10:00.000Z'); // 08:10 CST on day 2
    const emptyRes = await svc.checkAndTriggerScheduledPush();
    expect(emptyRes?.sent).toBe(false);
    expect(emptyRes?.skippedReason).toBe('no_matches');
    expect(deps.sentMap.get('2027-01')).toBe('skipped_empty');

    // Day 4 -> never auto-backfill
    clock.value = Date.parse('2027-03-04T03:00:00.000Z');
    deps.setRecords('2027-02', [makeRecord({ gamingDate: '2027-02-10' })]);
    expect(await svc.checkAndTriggerScheduledPush()).toBeNull();
    expect(deps.sentMap.has('2027-02')).toBe(false);
  });

  it('isolates failure retry counters by yearMonth so failed previous month never locks next month', async () => {
    const clock = { value: Date.parse('2027-01-01T02:00:00.000Z') }; // 2027-01-01 10:00 CST
    const deps = makeFakeDeps([makeRecord({ gamingDate: '2026-12-10' })], clock);
    deps.kookClient.sendChannelImage.mockRejectedValue(new Error('network down'));

    const svc = new MonthlySummaryService({
      ...deps,
      channelId: 'ch-1',
      channelName: '测试队',
      timezone: 'Asia/Shanghai',
      adviceMode: 'rules',
      monthlySummaryEnabled: true,
      monthlySummaryHour: 10,
    });

    // Fail 3 times for 2026-12
    await svc.checkAndTriggerScheduledPush();
    await svc.checkAndTriggerScheduledPush();
    await svc.checkAndTriggerScheduledPush();
    expect(deps.kookClient.sendChannelImage).toHaveBeenCalledTimes(3);
    expect(deps.sentMap.has('2026-12')).toBe(false);

    // 4th attempt for 2026-12 blocked by per-month retry cap
    await svc.checkAndTriggerScheduledPush();
    expect(deps.kookClient.sendChannelImage).toHaveBeenCalledTimes(3);

    // Next month (2027-02-01 10:00 CST -> target 2027-01) proceeds cleanly!
    clock.value = Date.parse('2027-02-01T02:00:00.000Z');
    deps.setRecords('2027-01', [makeRecord({ gamingDate: '2027-01-12' })]);
    deps.kookClient.sendChannelImage.mockResolvedValueOnce({ msgId: 'msg-monthly-2' });
    const nextRes = await svc.checkAndTriggerScheduledPush();
    expect(nextRes?.sent).toBe(true);
    expect(nextRes?.yearMonth).toBe('2027-01');
    expect(deps.sentMap.get('2027-01')).toBeTruthy();
  });

  it('deduplicates concurrent scheduled pushes and waitForInFlight awaits completion', async () => {
    const clock = { value: Date.parse('2027-01-01T02:00:00.000Z') };
    const deps = makeFakeDeps([makeRecord({ gamingDate: '2026-12-10' })], clock);

    let releaseRender!: () => void;
    let renderFinished = false;
    deps.cardRenderer.renderMonthlySummary.mockImplementation(
      () =>
        new Promise<Buffer<ArrayBuffer>>((resolve) => {
          releaseRender = () => {
            renderFinished = true;
            resolve(Buffer.from('png'));
          };
        }),
    );

    const svc = new MonthlySummaryService({
      ...deps,
      channelId: 'ch-1',
      channelName: '测试队',
      timezone: 'Asia/Shanghai',
      adviceMode: 'rules',
      monthlySummaryEnabled: true,
      monthlySummaryHour: 10,
    });

    const p1 = svc.checkAndTriggerScheduledPush();
    const p2 = svc.checkAndTriggerScheduledPush();

    let waitResolved = false;
    const waitPromise = svc.waitForInFlight().then(() => {
      waitResolved = true;
    });

    await Promise.resolve();
    expect(waitResolved).toBe(false);
    releaseRender();

    const [r1, r2] = await Promise.all([p1, p2]);
    await waitPromise;

    expect(renderFinished).toBe(true);
    expect(waitResolved).toBe(true);
    expect(r1?.sent).toBe(true);
    expect(r2?.sent).toBe(true);
    expect(deps.cardRenderer.renderMonthlySummary).toHaveBeenCalledTimes(1);
    expect(deps.kookClient.sendChannelImage).toHaveBeenCalledTimes(1);
  });

  it('runs manual query with high priority, rejects future months, never mutates monthly_summary_sent, and exposes getLastSentStatus', async () => {
    const clock = { value: Date.parse('2026-12-15T12:00:00.000Z') };
    const deps = makeFakeDeps(
      [
        makeRecord({ gamingDate: '2026-11-20' }),
        makeRecord({ gamingDate: '2026-12-10' }),
      ],
      clock,
    );
    const svc = new MonthlySummaryService({
      ...deps,
      channelId: 'ch-1',
      channelName: '测试队',
      timezone: 'Asia/Shanghai',
      adviceMode: 'rules',
      monthlySummaryEnabled: true,
      monthlySummaryHour: 10,
    });

    const future = await svc.pushMonthlySummary({ yearMonth: '2027-01', markAsSent: false });
    expect(future.sent).toBe(false);
    expect(future.skippedReason).toBe('future_month');

    const invalid = await svc.pushMonthlySummary({ yearMonth: '2026-13', markAsSent: false });
    expect(invalid.sent).toBe(false);
    expect(invalid.skippedReason).toBe('invalid_month');

    const realtime = await svc.pushMonthlySummary({ yearMonth: '2026-12', markAsSent: false });
    expect(realtime.sent).toBe(true);
    expect(realtime.isRealtime).toBe(true);
    expect(deps.cardRenderer.renderMonthlySummary).toHaveBeenCalledWith(
      expect.objectContaining({
        summary: expect.objectContaining({ isRealtime: true, asOfDate: '2026-12-15' }),
      }),
      expect.objectContaining({ priority: 'high', channelId: 'ch-1' }),
    );
    expect(deps.sentMap.size).toBe(0);

    const status = svc.getLastSentStatus();
    expect(status).toEqual({ lastTargetMonth: '2026-11', sentValue: null });
  });

  it('respects monthlySummaryEnabled=false and isAutoPushPaused() during scheduled pushes', async () => {
    const clock = { value: Date.parse('2027-01-01T02:00:00.000Z') };
    const deps = makeFakeDeps([makeRecord({ gamingDate: '2026-12-10' })], clock);

    const disabledSvc = new MonthlySummaryService({
      ...deps,
      channelId: 'ch-1',
      channelName: '测试队',
      timezone: 'Asia/Shanghai',
      adviceMode: 'off',
      monthlySummaryEnabled: false,
      monthlySummaryHour: 10,
    });
    expect(await disabledSvc.checkAndTriggerScheduledPush()).toBeNull();

    deps.setPaused(true);
    const pausedSvc = new MonthlySummaryService({
      ...deps,
      channelId: 'ch-1',
      channelName: '测试队',
      timezone: 'Asia/Shanghai',
      adviceMode: 'off',
      monthlySummaryEnabled: true,
      monthlySummaryHour: 10,
    });
    expect(await pausedSvc.checkAndTriggerScheduledPush()).toBeNull();
  });
});
