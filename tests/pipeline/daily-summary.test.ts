import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RuleBasedDailySummaryProvider } from '../../src/advice/daily-summary-provider.js';
import type { DailySummaryReviewProvider } from '../../src/advice/daily-summary-types.js';
import {
  aggregateDailyRecords,
  DailySummaryService,
  formatSessionRange,
} from '../../src/pipeline/daily-summary.js';
import type { DailySummaryCardViewModel } from '../../src/render/daily-card-html.js';
import {
  DailyStatsStore,
  type DailyMatchPlayerRecord,
} from '../../src/storage/daily-stats-store.js';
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
    expect(emptyRes).toEqual({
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
    expect(firstPush).toEqual({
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
    expect(eveningPush).toEqual({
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
});
