import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RuleBasedDailySummaryProvider } from '../../src/advice/daily-summary-provider.js';
import type { DailySummaryReviewProvider } from '../../src/advice/daily-summary-types.js';
import {
  aggregateDailyRecords,
  DailySummaryService,
  formatSessionRange,
} from '../../src/pipeline/daily-summary.js';
import {
  buildDailySummaryCardHtml,
  type DailySummaryCardViewModel,
} from '../../src/render/daily-card-html.js';
import {
  DailyStatsStore,
  type DailyMatchPlayerRecord,
} from '../../src/storage/daily-stats-store.js';
import { DailySummaryPushStore } from '../../src/storage/daily-summary-push-store.js';
import { openDatabase } from '../../src/storage/db.js';

function makeRecord(
  overrides: Partial<DailyMatchPlayerRecord> &
    Pick<DailyMatchPlayerRecord, 'matchId' | 'accountId'>,
): DailyMatchPlayerRecord {
  return {
    gamingDate: '2026-12-15',
    pubgName: 'Alice',
    displayName: '阿丽',
    rosterId: 'roster-1',
    rank: 2,
    totalTeams: 26,
    won: false,
    mapZh: '艾伦格',
    modeLabel: '四排 TPP',
    startedAtMs: Date.parse('2026-12-15T12:00:00.000Z'), // 20:00 CST
    finishedAtMs: Date.parse('2026-12-15T12:25:00.000Z'), // 20:25 CST
    durationSec: 1500,
    kills: 4,
    assists: 2,
    deaths: 1,
    dbnos: 3,
    damageDealt: 510,
    revives: 1,
    survivalTimeSec: 1450,
    headshotKills: 1,
    longestKill: 185,
    heals: 5,
    boosts: 6,
    healAmount: 210.5,
    throwablePickups: 7,
    throwablesUsed: 4,
    throwableDamage: 95,
    throwableKills: 1,
    friendlyFireDamage: 0,
    diedOutsideSafeZone: false,
    selfKilled: false,
    telemetryDegraded: false,
    ...overrides,
  };
}

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('DailySummaryService & aggregation', () => {
  const openDbs: DatabaseSync[] = [];

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop()!.close();
    }
  });

  it('formats same-day and cross-midnight session ranges cleanly in local timezone', () => {
    expect(
      formatSessionRange(
        Date.parse('2026-12-15T11:30:00.000Z'), // 19:30 CST
        Date.parse('2026-12-15T15:15:00.000Z'), // 23:15 CST
        'Asia/Shanghai',
      ),
    ).toBe('19:30 ~ 23:15');

    expect(
      formatSessionRange(
        Date.parse('2026-12-15T13:15:00.000Z'), // 21:15 CST
        Date.parse('2026-12-15T17:40:00.000Z'), // next day 01:40 CST
        'Asia/Shanghai',
      ),
    ).toBe('21:15 ~ 次日 01:40');
  });

  it('aggregates KDA, damage, heals, throwable pickups, throwable damage, and handles degraded matches accurately', () => {
    const records: DailyMatchPlayerRecord[] = [
      makeRecord({
        matchId: 'm-1',
        accountId: 'acc-alice',
        pubgName: 'Alice',
        displayName: '阿丽',
        rank: 1,
        won: true,
        deaths: 0,
        kills: 6,
        assists: 2,
        damageDealt: 780,
        heals: 4,
        boosts: 5,
        healAmount: 180.4,
        throwablePickups: 8,
        throwablesUsed: 5,
        throwableDamage: 160,
        throwableKills: 1,
        startedAtMs: Date.parse('2026-12-15T12:00:00.000Z'),
        finishedAtMs: Date.parse('2026-12-15T12:28:00.000Z'),
      }),
      makeRecord({
        matchId: 'm-1',
        accountId: 'acc-bob',
        pubgName: 'Bob',
        displayName: '老鲍',
        rank: 1,
        won: true,
        deaths: 0,
        kills: 3,
        assists: 4,
        damageDealt: 410,
        revives: 3,
        heals: 6,
        boosts: 5,
        healAmount: 290,
        throwablePickups: 10,
        throwablesUsed: 2,
        throwableDamage: 20,
        throwableKills: 0,
        startedAtMs: Date.parse('2026-12-15T12:00:00.000Z'),
        finishedAtMs: Date.parse('2026-12-15T12:28:00.000Z'),
      }),
      makeRecord({
        matchId: 'm-2',
        accountId: 'acc-alice',
        pubgName: 'AliceRenamed',
        displayName: '阿丽',
        rank: 12,
        won: false,
        deaths: 1,
        kills: 2,
        assists: 1,
        damageDealt: 220,
        survivalTimeSec: 180,
        heals: 2,
        boosts: 1,
        healAmount: 999, // ignored because telemetryDegraded = true
        throwablePickups: 99,
        throwablesUsed: 99,
        throwableDamage: 999,
        telemetryDegraded: true,
        startedAtMs: Date.parse('2026-12-15T12:40:00.000Z'),
        finishedAtMs: Date.parse('2026-12-15T12:45:00.000Z'),
      }),
    ];

    const { context, sessionRangeText } = aggregateDailyRecords(
      records,
      '2026-12-15',
      'Asia/Shanghai',
    );

    expect(sessionRangeText).toBe('20:00 ~ 20:45');
    expect(context.totalMatches).toBe(2);
    expect(context.totalWins).toBe(1);
    expect(context.squadTotalKills).toBe(11);
    expect(context.squadTotalDamage).toBe(1410);
    expect(context.anyTelemetryDegraded).toBe(true);
    expect(context.players).toHaveLength(2);

    // Sorted by totalDamage desc -> Alice (1000) before Bob (410)
    const alice = context.players[0]!;
    expect(alice.accountId).toBe('acc-alice');
    expect(alice.pubgName).toBe('AliceRenamed');
    expect(alice.matchesPlayed).toBe(2);
    expect(alice.wins).toBe(1);
    expect(alice.totalKills).toBe(8);
    expect(alice.totalAssists).toBe(3);
    expect(alice.totalDeaths).toBe(1);
    expect(alice.kda).toBe(11);
    expect(alice.totalDamage).toBe(1000);
    expect(alice.avgDamage).toBe(500);
    expect(alice.totalHeals).toBe(6);
    expect(alice.totalBoosts).toBe(6);
    expect(alice.totalHealAmount).toBe(180.4);
    expect(alice.totalThrowablePickups).toBe(8);
    expect(alice.totalThrowablesUsed).toBe(5);
    expect(alice.totalThrowableDamage).toBe(160);
    expect(alice.earlyDeathCount).toBe(1);
    expect(alice.telemetryMatchesCount).toBe(1);
    expect(alice.telemetryDegradedMatchesCount).toBe(1);

    const bob = context.players[1]!;
    expect(bob.accountId).toBe('acc-bob');
    expect(bob.totalDeaths).toBe(0);
    expect(bob.kda).toBe(7); // (3 + 4) / max(1, 0) = 7
    expect(bob.totalRevives).toBe(3);
  });

  it('pushes daily summary once per unsummarized watermark, re-pushes on newer evening match, and supports force bypass', async () => {
    const db = openDatabase(':memory:');
    openDbs.push(db);
    const dailyStatsStore = new DailyStatsStore(db, 'chan-1');

    const renderedViewModels: DailySummaryCardViewModel[] = [];
    const cardRenderer = {
      renderDailySummary: vi.fn(async (vm: DailySummaryCardViewModel) => {
        renderedViewModels.push(vm);
        return Buffer.from('daily-png');
      }),
    };
    const kookClient = {
      uploadAsset: vi.fn(async () => 'https://img.kookapp.cn/daily.png'),
      sendChannelImage: vi.fn(async () => ({ msgId: 'msg-daily-1' })),
    };

    const service = new DailySummaryService({
      dailyStatsStore,
      reviewProvider: new RuleBasedDailySummaryProvider(),
      cardRenderer,
      kookClient,
      kookChannelId: 'chan-1',
      timezone: 'Asia/Shanghai',
      nowMs: () => Date.parse('2026-12-15T13:00:00.000Z'),
    });

    // Empty day -> no_matches
    const emptyRes = await service.pushDailySummary();
    expect(emptyRes).toMatchObject({
      sent: false,
      gamingDate: '2026-12-15',
      matchCount: 0,
      playerCount: 0,
      skippedReason: 'no_matches',
    });

    // Record afternoon match
    dailyStatsStore.recordMatchPlayerStats([
      makeRecord({
        matchId: 'm-1',
        accountId: 'acc-alice',
        finishedAtMs: Date.parse('2026-12-15T07:30:00.000Z'),
      }),
    ]);

    const firstPush = await service.pushDailySummary();
    expect(firstPush).toMatchObject({
      sent: true,
      gamingDate: '2026-12-15',
      matchCount: 1,
      playerCount: 1,
    });
    expect(kookClient.sendChannelImage).toHaveBeenCalledTimes(1);
    expect(renderedViewModels[0]?.reviews).toHaveLength(1);
    expect(cardRenderer.renderDailySummary).toHaveBeenNthCalledWith(
      1,
      expect.any(Object),
      { priority: 'normal', channelId: 'chan-1' },
    );

    // Repeating without new matches is deduplicated
    const dupRes = await service.pushDailySummary();
    expect(dupRes.sent).toBe(false);
    expect(dupRes.skippedReason).toBe('already_summarized');
    expect(kookClient.sendChannelImage).toHaveBeenCalledTimes(1);

    // Manual force: true bypasses deduplication and renders with high priority
    const forcedRes = await service.pushDailySummary({ force: true });
    expect(forcedRes.sent).toBe(true);
    expect(kookClient.sendChannelImage).toHaveBeenCalledTimes(2);
    expect(cardRenderer.renderDailySummary).toHaveBeenNthCalledWith(
      2,
      expect.any(Object),
      { priority: 'high', channelId: 'chan-1' },
    );

    // Evening match arrives -> auto-push sends updated full-day summary (2 matches)
    dailyStatsStore.recordMatchPlayerStats([
      makeRecord({
        matchId: 'm-2',
        accountId: 'acc-alice',
        finishedAtMs: Date.parse('2026-12-15T14:20:00.000Z'),
      }),
    ]);
    const eveningPush = await service.pushDailySummary();
    expect(eveningPush).toMatchObject({
      sent: true,
      gamingDate: '2026-12-15',
      matchCount: 2,
      playerCount: 1,
    });
    expect(kookClient.sendChannelImage).toHaveBeenCalledTimes(3);
  });

  it('degrades gracefully when reviewProvider throws and still sends the stats summary card', async () => {
    const db = openDatabase(':memory:');
    openDbs.push(db);
    const dailyStatsStore = new DailyStatsStore(db, 'chan-1');
    dailyStatsStore.recordMatchPlayerStats([
      makeRecord({ matchId: 'm-1', accountId: 'acc-alice' }),
    ]);

    const failingProvider: DailySummaryReviewProvider = {
      name: 'custom-llm',
      generate: vi.fn(async () => {
        throw new Error('LLM timeout');
      }),
    };
    const warn = vi.fn();
    const cardRenderer = {
      renderDailySummary: vi.fn(async () => Buffer.from('daily-png')),
    };
    const kookClient = {
      uploadAsset: vi.fn(async () => 'https://img.kookapp.cn/daily.png'),
      sendChannelImage: vi.fn(async () => ({ msgId: 'msg-daily-2' })),
    };

    const service = new DailySummaryService({
      dailyStatsStore,
      reviewProvider: failingProvider,
      cardRenderer,
      kookClient,
      kookChannelId: 'chan-1',
      timezone: 'Asia/Shanghai',
      logger: { info: () => {}, warn, error: () => {}, debug: () => {} },
      nowMs: () => Date.parse('2026-12-15T13:00:00.000Z'),
    });

    const res = await service.pushDailySummary();
    expect(res.sent).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(cardRenderer.renderDailySummary).toHaveBeenCalledWith(
      expect.objectContaining({
        overallHeadline: null,
        reviews: [],
      }),
      { priority: 'normal', channelId: 'chan-1' },
    );
  });

  it('triggers group-level 26m idle push independently, suppresses covered groups after manual today (0 LLM), and re-pushes after new match m5', async () => {
    const db = openDatabase(':memory:');
    openDbs.push(db);
    let now = Date.parse('2026-12-15T20:00:00+08:00');
    const dailyStatsStore = new DailyStatsStore(db, 'chan-1', () => new Date(now).toISOString());
    const pushStore = new DailySummaryPushStore(db, () => now);

    // Group 1: {A,B} play m1 (19:30), m2 (19:55)
    // Group 2: {C,D} play m3 (19:35), m4 (20:00)
    // Solo: S plays s1 (19:40) -> must NEVER auto-push
    dailyStatsStore.recordMatchPlayerStats([
      makeRecord({ matchId: 'm1', rosterId: 'r1', accountId: 'A', pubgName: 'A', displayName: '阿杰', finishedAtMs: now - 30 * 60_000 }),
      makeRecord({ matchId: 'm1', rosterId: 'r1', accountId: 'B', pubgName: 'B', displayName: '老K', finishedAtMs: now - 30 * 60_000 }),
      makeRecord({ matchId: 'm2', rosterId: 'r1', accountId: 'A', pubgName: 'A', displayName: '阿杰', finishedAtMs: now - 5 * 60_000 }),
      makeRecord({ matchId: 'm2', rosterId: 'r1', accountId: 'B', pubgName: 'B', displayName: '老K', finishedAtMs: now - 5 * 60_000 }),
      makeRecord({ matchId: 'm3', rosterId: 'r2', accountId: 'C', pubgName: 'C', displayName: '小雨', finishedAtMs: now - 25 * 60_000 }),
      makeRecord({ matchId: 'm3', rosterId: 'r2', accountId: 'D', pubgName: 'D', displayName: '老王', finishedAtMs: now - 25 * 60_000 }),
      makeRecord({ matchId: 'm4', rosterId: 'r2', accountId: 'C', pubgName: 'C', displayName: '小雨', finishedAtMs: now }),
      makeRecord({ matchId: 'm4', rosterId: 'r2', accountId: 'D', pubgName: 'D', displayName: '老王', finishedAtMs: now }),
      makeRecord({ matchId: 's1', rosterId: 'rs', accountId: 'S', pubgName: 'Solo', displayName: '独狼', finishedAtMs: now - 20 * 60_000 }),
    ]);

    const reviewGenerate = vi.fn(async () => ({
      provider: 'llm',
      overallHeadline: '战况火热',
      playerReviews: [],
    }));
    const renderedVms: DailySummaryCardViewModel[] = [];
    const cardRenderer = {
      renderDailySummary: vi.fn(async (vm: DailySummaryCardViewModel) => {
        renderedVms.push(vm);
        return Buffer.from(`png-${renderedVms.length}`);
      }),
    };
    let uploadSeq = 0;
    const kookClient = {
      uploadAsset: vi.fn(async () => `https://img.kookapp.cn/daily-${++uploadSeq}.png`),
      sendChannelImage: vi.fn(async () => ({ msgId: 'msg-1' })),
    };

    const service = new DailySummaryService({
      dailyStatsStore,
      dailySummaryPushStore: pushStore,
      reviewProvider: { name: 'llm', generate: reviewGenerate },
      cardRenderer,
      kookClient,
      kookChannelId: 'chan-1',
      timezone: 'Asia/Shanghai',
      pollActiveIdleMinutes: 26,
      nowMs: () => now,
    });

    expect(service.getActiveGroupCount()).toBe(2);

    // Manual !pubg today for A -> pushes G1, writes manual_today watermark
    const manualG1 = await service.pushDailySummary({
      scope: 'auto',
      targetAccountId: 'A',
      force: true,
      triggerType: 'manual_today',
      replyMsgId: 'reply-123',
    });
    expect(manualG1.sent).toBe(true);
    expect(manualG1.status).toBe('sent');
    expect(manualG1.scope).toBe('group');
    expect(manualG1.matchCount).toBe(2);
    expect(renderedVms[0]?.groupLabel).toBe('车队战况 · 阿杰 / 老K');
    expect(kookClient.sendChannelImage).toHaveBeenCalledWith(
      'chan-1',
      'https://img.kookapp.cn/daily-1.png',
      { replyMsgId: 'reply-123' },
    );

    // 26m later: G1 must be skipped (0 LLM/render/send), G2 must be pushed, Solo S ignored!
    now += 26 * 60_000;
    reviewGenerate.mockClear();
    cardRenderer.renderDailySummary.mockClear();
    kookClient.sendChannelImage.mockClear();

    const idleRes = await service.checkIdleGroupsAndPush();
    expect(idleRes.pushedGroups).toHaveLength(1);
    expect(idleRes.pushedGroups[0]?.matchCount).toBe(2);
    expect(reviewGenerate).toHaveBeenCalledTimes(1);
    expect(cardRenderer.renderDailySummary).toHaveBeenCalledTimes(1);
    expect(renderedVms[1]?.groupLabel).toBe('车队战况 · 小雨 / 老王');
    expect(kookClient.sendChannelImage).toHaveBeenCalledTimes(1);

    // Re-running idle check skips both G1 and G2 with 0 LLM calls
    reviewGenerate.mockClear();
    const idleRes2 = await service.checkIdleGroupsAndPush();
    expect(idleRes2.pushedGroups).toHaveLength(0);
    expect(reviewGenerate).not.toHaveBeenCalled();

    // G1 plays a new match m5 within 60m -> m5 is not covered -> 26m later auto-pushes updated G1 (3 matches)
    const m5Finish = now + 5 * 60_000;
    dailyStatsStore.recordMatchPlayerStats([
      makeRecord({ matchId: 'm5', rosterId: 'r1', accountId: 'A', pubgName: 'A', displayName: '阿杰', finishedAtMs: m5Finish }),
      makeRecord({ matchId: 'm5', rosterId: 'r1', accountId: 'B', pubgName: 'B', displayName: '老K', finishedAtMs: m5Finish }),
    ]);
    now = m5Finish + 25 * 60_000;
    const beforeIdle = await service.checkIdleGroupsAndPush();
    expect(beforeIdle.pushedGroups).toHaveLength(0);

    now = m5Finish + 26 * 60_000;
    const afterM5 = await service.checkIdleGroupsAndPush();
    expect(afterM5.pushedGroups).toHaveLength(1);
    expect(afterM5.pushedGroups[0]?.matchCount).toBe(3);
  });

  it('does not suppress individual groups when scope="all" was pushed on a multi-group day, but suppresses on a single-group day', async () => {
    const db = openDatabase(':memory:');
    openDbs.push(db);
    let now = Date.parse('2026-12-15T20:00:00+08:00');
    const dailyStatsStore = new DailyStatsStore(db, 'chan-1', () => new Date(now).toISOString());
    const pushStore = new DailySummaryPushStore(db, () => now);

    // Single group initially: {A,B}
    dailyStatsStore.recordMatchPlayerStats([
      makeRecord({ matchId: 'm1', rosterId: 'r1', accountId: 'A', pubgName: 'A', finishedAtMs: now - 55 * 60_000 }),
      makeRecord({ matchId: 'm1', rosterId: 'r1', accountId: 'B', pubgName: 'B', finishedAtMs: now - 55 * 60_000 }),
      makeRecord({ matchId: 'm2', rosterId: 'r1', accountId: 'A', pubgName: 'A', finishedAtMs: now - 30 * 60_000 }),
      makeRecord({ matchId: 'm2', rosterId: 'r1', accountId: 'B', pubgName: 'B', finishedAtMs: now - 30 * 60_000 }),
    ]);

    const kookClient = {
      uploadAsset: vi.fn(async () => 'https://img.kookapp.cn/all.png'),
      sendChannelImage: vi.fn(async () => ({ msgId: 'msg-all' })),
    };
    const cardRenderer = {
      renderDailySummary: vi.fn(async () => Buffer.from('png')),
    };
    const service = new DailySummaryService({
      dailyStatsStore,
      dailySummaryPushStore: pushStore,
      reviewProvider: new RuleBasedDailySummaryProvider(),
      cardRenderer,
      kookClient,
      kookChannelId: 'chan-1',
      timezone: 'Asia/Shanghai',
      pollActiveIdleMinutes: 26,
      nowMs: () => now,
    });

    // Manual scope='all' on single-group day
    const allSingle = await service.pushDailySummary({ scope: 'all', force: true, triggerType: 'manual_today' });
    expect(allSingle.sent).toBe(true);
    expect(cardRenderer.renderDailySummary).toHaveBeenLastCalledWith(
      expect.objectContaining({ groupLabel: '全频道今日总览' }),
      expect.any(Object),
    );

    const idleSingle = await service.checkIdleGroupsAndPush();
    expect(idleSingle.pushedGroups).toHaveLength(0);

    // Add second group {C,D} -> now multi-group day (>= 2) -> scope='all' must NOT suppress G1 or G2
    dailyStatsStore.recordMatchPlayerStats([
      makeRecord({ matchId: 'm3', rosterId: 'r2', accountId: 'C', pubgName: 'C', finishedAtMs: now - 55 * 60_000 }),
      makeRecord({ matchId: 'm3', rosterId: 'r2', accountId: 'D', pubgName: 'D', finishedAtMs: now - 55 * 60_000 }),
      makeRecord({ matchId: 'm4', rosterId: 'r2', accountId: 'C', pubgName: 'C', finishedAtMs: now - 30 * 60_000 }),
      makeRecord({ matchId: 'm4', rosterId: 'r2', accountId: 'D', pubgName: 'D', finishedAtMs: now - 30 * 60_000 }),
    ]);

    const idleMulti = await service.checkIdleGroupsAndPush();
    expect(idleMulti.pushedGroups).toHaveLength(2);
  });

  it('scans across 06:00 gaming-day rollover for 05:45 matches at 06:11 and skips stale >6h groups', async () => {
    const db = openDatabase(':memory:');
    openDbs.push(db);
    const finish0545 = Date.parse('2026-12-16T05:45:00+08:00');
    const now0611 = Date.parse('2026-12-16T06:11:00+08:00');
    let now = now0611;

    const dailyStatsStore = new DailyStatsStore(db, 'chan-1', () => new Date(now).toISOString());
    const pushStore = new DailySummaryPushStore(db, () => now);

    // Both matches belong to gamingDate '2026-12-15' (before 06:00 reset)
    dailyStatsStore.recordMatchPlayerStats([
      makeRecord({ gamingDate: '2026-12-15', matchId: 'm1', rosterId: 'r1', accountId: 'A', finishedAtMs: finish0545 - 25 * 60_000 }),
      makeRecord({ gamingDate: '2026-12-15', matchId: 'm1', rosterId: 'r1', accountId: 'B', finishedAtMs: finish0545 - 25 * 60_000 }),
      makeRecord({ gamingDate: '2026-12-15', matchId: 'm2', rosterId: 'r1', accountId: 'A', finishedAtMs: finish0545 }),
      makeRecord({ gamingDate: '2026-12-15', matchId: 'm2', rosterId: 'r1', accountId: 'B', finishedAtMs: finish0545 }),
    ]);

    // Stale group on 2026-12-16 finished 7h ago (tested later)
    const kookClient = {
      uploadAsset: vi.fn(async () => 'https://img.kookapp.cn/rollover.png'),
      sendChannelImage: vi.fn(async () => ({ msgId: 'msg-rollover' })),
    };
    const service = new DailySummaryService({
      dailyStatsStore,
      dailySummaryPushStore: pushStore,
      reviewProvider: new RuleBasedDailySummaryProvider(),
      cardRenderer: { renderDailySummary: vi.fn(async () => Buffer.from('png')) },
      kookClient,
      kookChannelId: 'chan-1',
      timezone: 'Asia/Shanghai',
      pollActiveIdleMinutes: 26,
      staleGroupMaxAgeMs: 6 * 3_600_000,
      nowMs: () => now,
    });

    const rolloverRes = await service.checkIdleGroupsAndPush(now0611);
    expect(rolloverRes.checkedDates).toEqual(['2026-12-15', '2026-12-16']);
    expect(rolloverRes.pushedGroups).toHaveLength(1);
    expect(rolloverRes.pushedGroups[0]?.gamingDate).toBe('2026-12-15');
    expect(kookClient.sendChannelImage).toHaveBeenCalledTimes(1);

    // Stale group > 6h old must be skipped
    const nowLate = Date.parse('2026-12-16T15:00:00+08:00');
    const staleFinish = nowLate - (6 * 60 + 5) * 60_000;
    dailyStatsStore.recordMatchPlayerStats([
      makeRecord({ gamingDate: '2026-12-16', matchId: 'st1', rosterId: 'r2', accountId: 'C', finishedAtMs: staleFinish - 25 * 60_000 }),
      makeRecord({ gamingDate: '2026-12-16', matchId: 'st1', rosterId: 'r2', accountId: 'D', finishedAtMs: staleFinish - 25 * 60_000 }),
      makeRecord({ gamingDate: '2026-12-16', matchId: 'st2', rosterId: 'r2', accountId: 'C', finishedAtMs: staleFinish }),
      makeRecord({ gamingDate: '2026-12-16', matchId: 'st2', rosterId: 'r2', accountId: 'D', finishedAtMs: staleFinish }),
    ]);

    const staleRes = await service.checkIdleGroupsAndPush(nowLate);
    expect(staleRes.pushedGroups).toHaveLength(0);
    expect(staleRes.skippedGroups).toContainEqual(
      expect.objectContaining({ gamingDate: '2026-12-16', reason: 'stale' }),
    );
    expect(kookClient.sendChannelImage).toHaveBeenCalledTimes(1);
  });

  it('prevents concurrent manual and auto double-send via inFlightByGroup single-flight lock', async () => {
    const db = openDatabase(':memory:');
    openDbs.push(db);
    const finish = Date.parse('2026-12-15T20:00:00+08:00');
    const now = finish + 30 * 60_000;

    const dailyStatsStore = new DailyStatsStore(db, 'chan-1', () => new Date(now).toISOString());
    const pushStore = new DailySummaryPushStore(db, () => now);
    dailyStatsStore.recordMatchPlayerStats([
      makeRecord({ matchId: 'm1', rosterId: 'r1', accountId: 'A', finishedAtMs: finish - 20 * 60_000 }),
      makeRecord({ matchId: 'm1', rosterId: 'r1', accountId: 'B', finishedAtMs: finish - 20 * 60_000 }),
      makeRecord({ matchId: 'm2', rosterId: 'r1', accountId: 'A', finishedAtMs: finish }),
      makeRecord({ matchId: 'm2', rosterId: 'r1', accountId: 'B', finishedAtMs: finish }),
    ]);

    const renderGate = createDeferred<Buffer>();
    const renderDailySummary = vi.fn(() => renderGate.promise);
    const kookClient = {
      uploadAsset: vi.fn(async () => 'https://img.kookapp.cn/sf.png'),
      sendChannelImage: vi.fn(async () => ({ msgId: 'msg-sf' })),
    };

    const service = new DailySummaryService({
      dailyStatsStore,
      dailySummaryPushStore: pushStore,
      reviewProvider: new RuleBasedDailySummaryProvider(),
      cardRenderer: { renderDailySummary },
      kookClient,
      kookChannelId: 'chan-1',
      timezone: 'Asia/Shanghai',
      pollActiveIdleMinutes: 26,
      nowMs: () => now,
    });

    const manualPromise = service.pushDailySummary({
      scope: 'auto',
      targetAccountId: 'A',
      force: true,
      triggerType: 'manual_today',
    });
    const autoPromise = service.checkIdleGroupsAndPush(now);

    await Promise.resolve();
    await Promise.resolve();
    renderGate.resolve(Buffer.from('png'));

    const [manualRes, autoRes] = await Promise.all([manualPromise, autoPromise]);
    expect(manualRes.sent).toBe(true);
    expect(autoRes.pushedGroups).toHaveLength(0);
    expect(renderDailySummary).toHaveBeenCalledTimes(1);
    expect(kookClient.uploadAsset).toHaveBeenCalledTimes(1);
    expect(kookClient.sendChannelImage).toHaveBeenCalledTimes(1);
  });

  it('reuses uploaded_asset_url within 10 minutes on repeated manual !pubg today (0 LLM/render/upload), and respects ambiguous_groups / solo / paused / canAutoPush', async () => {
    const db = openDatabase(':memory:');
    openDbs.push(db);
    let now = Date.parse('2026-12-15T20:30:00+08:00');
    const dailyStatsStore = new DailyStatsStore(db, 'chan-1', () => new Date(now).toISOString());
    const pushStore = new DailySummaryPushStore(db, () => now);

    dailyStatsStore.recordMatchPlayerStats([
      makeRecord({ matchId: 'm1', rosterId: 'r1', accountId: 'A', pubgName: 'A', displayName: '阿杰', finishedAtMs: now - 55 * 60_000 }),
      makeRecord({ matchId: 'm1', rosterId: 'r1', accountId: 'B', pubgName: 'B', displayName: '老K', finishedAtMs: now - 55 * 60_000 }),
      makeRecord({ matchId: 'm2', rosterId: 'r1', accountId: 'A', pubgName: 'A', displayName: '阿杰', finishedAtMs: now - 30 * 60_000 }),
      makeRecord({ matchId: 'm2', rosterId: 'r1', accountId: 'B', pubgName: 'B', displayName: '老K', finishedAtMs: now - 30 * 60_000 }),
      makeRecord({ matchId: 'm3', rosterId: 'r2', accountId: 'C', pubgName: 'C', displayName: '小雨', finishedAtMs: now - 50 * 60_000 }),
      makeRecord({ matchId: 'm3', rosterId: 'r2', accountId: 'D', pubgName: 'D', displayName: '阿豪', finishedAtMs: now - 50 * 60_000 }),
      makeRecord({ matchId: 'm4', rosterId: 'r2', accountId: 'C', pubgName: 'C', displayName: '小雨', finishedAtMs: now - 28 * 60_000 }),
      makeRecord({ matchId: 'm4', rosterId: 'r2', accountId: 'D', pubgName: 'D', displayName: '阿豪', finishedAtMs: now - 28 * 60_000 }),
      makeRecord({ matchId: 's1', rosterId: 'rs', accountId: 'S', pubgName: 'SoloMan', displayName: '独狼', finishedAtMs: now - 20 * 60_000 }),
    ]);

    let paused = false;
    let quotaOk = true;
    const reviewGenerate = vi.fn(async () => ({ provider: 'llm', overallHeadline: 'ok', playerReviews: [] }));
    const renderDailySummary = vi.fn(async () => Buffer.from('png'));
    const uploadAsset = vi.fn(async () => 'https://img.kookapp.cn/cached.png');
    const sendChannelImage = vi.fn(async () => ({ msgId: 'msg-1' }));

    const service = new DailySummaryService({
      dailyStatsStore,
      dailySummaryPushStore: pushStore,
      reviewProvider: { name: 'llm', generate: reviewGenerate },
      cardRenderer: { renderDailySummary },
      kookClient: { uploadAsset, sendChannelImage },
      kookChannelId: 'chan-1',
      timezone: 'Asia/Shanghai',
      pollActiveIdleMinutes: 26,
      matchStore: { isAutoPushPaused: () => paused },
      canAutoPush: () => quotaOk,
      nowMs: () => now,
    });

    // No targetAccountId with 2 groups -> ambiguous_groups
    const ambig = await service.pushDailySummary({ scope: 'auto', force: true });
    expect(ambig.sent).toBe(false);
    expect(ambig.status).toBe('ambiguous_groups');
    expect(ambig.groups).toHaveLength(2);

    // Solo target -> solo scope with personal label
    const soloRes = await service.pushDailySummary({ scope: 'auto', targetAccountId: 'S', force: true });
    expect(soloRes.sent).toBe(true);
    expect(soloRes.scope).toBe('solo');
    expect(renderDailySummary).toHaveBeenLastCalledWith(
      expect.objectContaining({ groupLabel: '个人今日战况 · 独狼' }),
      expect.any(Object),
    );

    // First manual push for group A/B uploads once
    reviewGenerate.mockClear();
    renderDailySummary.mockClear();
    uploadAsset.mockClear();
    sendChannelImage.mockClear();

    const first = await service.pushDailySummary({
      scope: 'auto',
      targetAccountId: 'A',
      force: true,
      replyMsgId: 'r-1',
    });
    expect(first.sent).toBe(true);
    expect(first.reusedAssetUrl).toBeUndefined();
    expect(reviewGenerate).toHaveBeenCalledTimes(1);
    expect(renderDailySummary).toHaveBeenCalledTimes(1);
    expect(uploadAsset).toHaveBeenCalledTimes(1);

    // Second manual push 5 minutes later reuses uploaded_asset_url (0 LLM/render/upload)
    now += 5 * 60_000;
    reviewGenerate.mockClear();
    renderDailySummary.mockClear();
    uploadAsset.mockClear();

    const reused = await service.pushDailySummary({
      scope: 'auto',
      targetAccountId: 'A',
      force: true,
      replyMsgId: 'r-2',
    });
    expect(reused.sent).toBe(true);
    expect(reused.status).toBe('sent');
    expect(reused.reusedAssetUrl).toBe(true);
    expect(reviewGenerate).not.toHaveBeenCalled();
    expect(renderDailySummary).not.toHaveBeenCalled();
    expect(uploadAsset).not.toHaveBeenCalled();
    expect(sendChannelImage).toHaveBeenLastCalledWith(
      'chan-1',
      'https://img.kookapp.cn/cached.png',
      { replyMsgId: 'r-2' },
    );

    // Paused / quota gates block auto-push of G2
    paused = true;
    const pausedRes = await service.checkIdleGroupsAndPush(now);
    expect(pausedRes.pushedGroups).toHaveLength(0);
    expect(pausedRes.skippedGroups).toContainEqual(expect.objectContaining({ reason: 'paused' }));

    paused = false;
    quotaOk = false;
    const quotaRes = await service.checkIdleGroupsAndPush(now);
    expect(quotaRes.pushedGroups).toHaveLength(0);
    expect(quotaRes.skippedGroups).toContainEqual(expect.objectContaining({ reason: 'quota' }));
  });

  it('renders escaped groupLabel cleanly in daily-card-html and omits it when absent', () => {
    const baseVm: DailySummaryCardViewModel = {
      gamingDate: '2026-12-15',
      sessionRangeText: '20:00 ~ 22:00',
      timezone: 'Asia/Shanghai',
      totalMatches: 2,
      totalWins: 0,
      squadTotalKills: 10,
      squadTotalDamage: 1200,
      players: [],
      matches: [],
      overallHeadline: null,
      reviews: [],
      anyTelemetryDegraded: false,
    };

    const htmlWithout = buildDailySummaryCardHtml(baseVm);
    expect(htmlWithout).not.toContain('data-group-label');

    const htmlWith = buildDailySummaryCardHtml({
      ...baseVm,
      groupLabel: '车队战况 · <script>alert(1)</script> / 老K',
    });
    expect(htmlWith).toContain('data-group-label');
    expect(htmlWith).toContain('meta-pill-group');
    expect(htmlWith).toContain('text-overflow: ellipsis');
    expect(htmlWith).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(htmlWith).not.toContain('<script>alert(1)</script>');
  });

  it('continues forced manual push instead of returning already_summarized when colliding with an in-flight skipped auto push', async () => {
    const db = openDatabase(':memory:');
    openDbs.push(db);
    const finish = Date.parse('2026-12-15T20:00:00+08:00');
    const now = finish + 30 * 60_000;

    const dailyStatsStore = new DailyStatsStore(db, 'chan-1', () => new Date(now).toISOString());
    const pushStore = new DailySummaryPushStore(db, () => now);
    dailyStatsStore.recordMatchPlayerStats([
      makeRecord({ matchId: 'm1', rosterId: 'r1', accountId: 'A', finishedAtMs: finish - 20 * 60_000 }),
      makeRecord({ matchId: 'm1', rosterId: 'r1', accountId: 'B', finishedAtMs: finish - 20 * 60_000 }),
      makeRecord({ matchId: 'm2', rosterId: 'r1', accountId: 'A', finishedAtMs: finish }),
      makeRecord({ matchId: 'm2', rosterId: 'r1', accountId: 'B', finishedAtMs: finish }),
    ]);

    const sendChannelImage = vi.fn(async () => ({ msgId: 'msg-1' }));
    const service = new DailySummaryService({
      dailyStatsStore,
      dailySummaryPushStore: pushStore,
      reviewProvider: new RuleBasedDailySummaryProvider(),
      cardRenderer: { renderDailySummary: vi.fn(async () => Buffer.from('png')) },
      kookClient: {
        uploadAsset: vi.fn(async () => 'https://img.kookapp.cn/covered.png'),
        sendChannelImage,
      },
      kookChannelId: 'chan-1',
      timezone: 'Asia/Shanghai',
      pollActiveIdleMinutes: 26,
      nowMs: () => now,
    });

    // Seed prior push watermark so non-force auto push returns already_summarized in-flight
    const seed = await service.pushDailySummary({
      scope: 'group',
      targetAccountId: 'A',
      force: true,
      triggerType: 'manual_today',
    });
    expect(seed.sent).toBe(true);
    sendChannelImage.mockClear();

    const autoPromise = service.pushDailySummary({
      scope: 'group',
      targetAccountId: 'A',
      force: false,
      triggerType: 'auto_idle',
    });
    const manualPromise = service.pushDailySummary({
      scope: 'group',
      targetAccountId: 'A',
      force: true,
      triggerType: 'manual_today',
    });

    const [autoRes, manualRes] = await Promise.all([autoPromise, manualPromise]);
    expect(autoRes.sent).toBe(false);
    expect(autoRes.status).toBe('already_summarized');
    expect(manualRes.sent).toBe(true);
    expect(manualRes.status).toBe('sent');
    expect(manualRes.reusedAssetUrl).toBe(true);
    expect(sendChannelImage).toHaveBeenCalledTimes(1);
  });
});
