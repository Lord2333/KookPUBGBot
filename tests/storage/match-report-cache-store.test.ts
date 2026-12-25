import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type { MatchReportViewModel } from '../../src/render/card-html.js';
import { openDatabase } from '../../src/storage/db.js';
import {
  DEFAULT_MATCH_REPORT_CACHE_MAX_GLOBAL_ROWS,
  MatchReportCacheStore,
} from '../../src/storage/match-report-cache-store.js';

function makeViewModel(matchId: string, accountIds: string[], mapZh = '艾伦格'): MatchReportViewModel {
  return {
    matchId,
    rank: 1,
    totalTeams: 25,
    mapZh,
    mapEn: 'Erangel',
    modeLabel: '经典四排 FPP',
    durationSec: 1800,
    finishedAtText: '2026-12-24 22:00',
    members: accountIds.map((accountId, idx) => ({
      accountId,
      pubgName: `Player_${accountId}`,
      isTracked: true,
      isMvp: idx === 0,
      kills: 4,
      assists: 2,
      dbnos: 3,
      damageDealt: 512,
      revives: 1,
      survivalTimeSec: 1750,
      headshotKills: 1,
      longestKill: 180,
    })),
    highlights: [],
    advices: [],
    telemetryDegraded: false,
  };
}

describe('MatchReportCacheStore (RF-4)', () => {
  const openDbs: DatabaseSync[] = [];

  function createDb(): DatabaseSync {
    const db = openDatabase(':memory:');
    openDbs.push(db);
    return db;
  }

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop()!.close();
    }
  });

  it('stores, updates (upsert), isolates by channel, filters by member accountId, and respects TTL expiry', () => {
    let nowMs = Date.parse('2026-12-24T12:00:00.000Z');
    const db = createDb();
    const storeA = new MatchReportCacheStore(db, 'ch-a', () => nowMs);
    const storeB = new MatchReportCacheStore(db, 'ch-b', () => nowMs);

    const vmA1 = makeViewModel('match-1', ['acc-1', 'acc-2'], '艾伦格');
    const vmA2 = makeViewModel('match-1', ['acc-3'], '米拉玛');
    storeA.put({
      matchId: 'match-1',
      rosterId: 'roster-1',
      viewModel: vmA1,
      finishedAtMs: nowMs - 60_000,
      ttlDays: 1,
    });
    storeA.put({
      matchId: 'match-1',
      rosterId: 'roster-2',
      viewModel: vmA2,
      finishedAtMs: nowMs - 60_000,
      ttlDays: 1,
    });

    // Hit matching member in ch-a
    expect(storeA.findValidByMatchAndAccount('match-1', 'acc-1')).toEqual(vmA1);
    expect(storeA.findValidByMatchAndAccount('match-1', 'acc-2')).toEqual(vmA1);
    expect(storeA.findValidByMatchAndAccount('match-1', 'acc-3')).toEqual(vmA2);

    // Miss for unknown member must NOT delete valid cached rosters
    expect(storeA.findValidByMatchAndAccount('match-1', 'acc-unknown')).toBeNull();
    expect(storeA.findValidByMatchAndAccount('match-1', 'acc-1')).toEqual(vmA1);

    // Strict channel isolation
    expect(storeB.findValidByMatchAndAccount('match-1', 'acc-1')).toBeNull();

    // Upsert refreshes cached payload and TTL
    nowMs += 3_600_000;
    const vmA1Updated = makeViewModel('match-1', ['acc-1', 'acc-2'], '泰戈');
    storeA.put({
      matchId: 'match-1',
      rosterId: 'roster-1',
      viewModel: vmA1Updated,
      finishedAtMs: nowMs - 60_000,
      ttlDays: 1,
    });
    expect(storeA.findValidByMatchAndAccount('match-1', 'acc-1')).toEqual(vmA1Updated);

    // roster-2 expires at T+24h exactly (expires_at > nowIso)
    nowMs = Date.parse('2026-12-25T12:00:00.000Z');
    expect(storeA.findValidByMatchAndAccount('match-1', 'acc-3')).toBeNull();
    // roster-1 was refreshed at T+1h so it is still valid
    expect(storeA.findValidByMatchAndAccount('match-1', 'acc-1')).toEqual(vmA1Updated);

    // After T+25h roster-1 also expires
    nowMs = Date.parse('2026-12-25T13:00:00.000Z');
    expect(storeA.findValidByMatchAndAccount('match-1', 'acc-1')).toBeNull();
  });

  it('silently deletes corrupt JSON or invalid shape rows and treats them as cache miss', () => {
    const nowMs = Date.parse('2026-12-24T12:00:00.000Z');
    const db = createDb();
    const store = new MatchReportCacheStore(db, 'ch-a', () => nowMs);
    const expiresAt = new Date(nowMs + 86_400_000).toISOString();
    const createdAt = new Date(nowMs).toISOString();

    const insertRaw = db.prepare(
      `INSERT INTO match_report_cache (channel_id, match_id, roster_id, view_model_json, finished_at_ms, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    insertRaw.run('ch-a', 'm-corrupt', 'r-bad-json', '{broken json', nowMs, createdAt, expiresAt);
    insertRaw.run('ch-a', 'm-corrupt', 'r-bad-shape', JSON.stringify({ notMembers: [] }), nowMs, createdAt, expiresAt);

    expect(store.findValidByMatchAndAccount('m-corrupt', 'acc-1')).toBeNull();

    const remaining = db
      .prepare('SELECT COUNT(*) AS cnt FROM match_report_cache WHERE match_id = ?')
      .get('m-corrupt') as { cnt: number };
    expect(Number(remaining.cnt)).toBe(0);
  });

  it('falls through past a corrupt row to return a valid older row for the same match', () => {
    const nowMs = Date.parse('2026-12-24T12:00:00.000Z');
    const db = createDb();
    const store = new MatchReportCacheStore(db, 'ch-a', () => nowMs);
    const validVm = makeViewModel('m-mixed', ['acc-1']);

    store.put({
      matchId: 'm-mixed',
      rosterId: 'r-valid',
      viewModel: validVm,
      finishedAtMs: nowMs,
      ttlDays: 1,
    });
    db.prepare(
      `INSERT INTO match_report_cache (channel_id, match_id, roster_id, view_model_json, finished_at_ms, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'ch-a',
      'm-mixed',
      'r-corrupt-newer',
      'not-json',
      nowMs,
      new Date(nowMs + 1000).toISOString(),
      new Date(nowMs + 86_400_000).toISOString(),
    );

    expect(store.findValidByMatchAndAccount('m-mixed', 'acc-1')).toEqual(validVm);
    const corruptRow = db
      .prepare('SELECT 1 FROM match_report_cache WHERE roster_id = ?')
      .get('r-corrupt-newer');
    expect(corruptRow).toBeUndefined();
  });

  it('evicts oldest rows globally when exceeding maxGlobalRows (default 500)', () => {
    let nowMs = Date.parse('2026-12-24T00:00:00.000Z');
    const db = createDb();
    const storeA = new MatchReportCacheStore(db, 'ch-a', () => nowMs);
    const storeB = new MatchReportCacheStore(db, 'ch-b', () => nowMs);

    expect(DEFAULT_MATCH_REPORT_CACHE_MAX_GLOBAL_ROWS).toBe(500);

    // Custom small cap test across channels
    storeA.put({ matchId: 'm-1', rosterId: 'r-1', viewModel: makeViewModel('m-1', ['a']), finishedAtMs: nowMs, ttlDays: 1, maxGlobalRows: 3 });
    nowMs += 1000;
    storeB.put({ matchId: 'm-2', rosterId: 'r-2', viewModel: makeViewModel('m-2', ['a']), finishedAtMs: nowMs, ttlDays: 1, maxGlobalRows: 3 });
    nowMs += 1000;
    storeA.put({ matchId: 'm-3', rosterId: 'r-3', viewModel: makeViewModel('m-3', ['a']), finishedAtMs: nowMs, ttlDays: 1, maxGlobalRows: 3 });
    nowMs += 1000;
    storeB.put({ matchId: 'm-4', rosterId: 'r-4', viewModel: makeViewModel('m-4', ['a']), finishedAtMs: nowMs, ttlDays: 1, maxGlobalRows: 3 });

    expect(storeA.findValidByMatchAndAccount('m-1', 'a')).toBeNull();
    expect(storeB.findValidByMatchAndAccount('m-2', 'a')).not.toBeNull();
    expect(storeA.findValidByMatchAndAccount('m-3', 'a')).not.toBeNull();
    expect(storeB.findValidByMatchAndAccount('m-4', 'a')).not.toBeNull();

    // Default 500 global cap
    const db500 = createDb();
    const s = new MatchReportCacheStore(db500, 'ch-cap', () => nowMs);
    for (let i = 0; i < 505; i += 1) {
      nowMs += 10;
      s.put({
        matchId: `m-${i}`,
        rosterId: 'r-1',
        viewModel: makeViewModel(`m-${i}`, ['acc-1']),
        finishedAtMs: nowMs,
        ttlDays: 1,
      });
    }
    const countRow = db500.prepare('SELECT COUNT(*) AS cnt FROM match_report_cache').get() as { cnt: number };
    expect(Number(countRow.cnt)).toBe(500);
    expect(s.findValidByMatchAndAccount('m-0', 'acc-1')).toBeNull();
    expect(s.findValidByMatchAndAccount('m-4', 'acc-1')).toBeNull();
    expect(s.findValidByMatchAndAccount('m-5', 'acc-1')).not.toBeNull();
    expect(s.findValidByMatchAndAccount('m-504', 'acc-1')).not.toBeNull();
  });

  it('purges expired rows globally in batches using rowid subquery syntax compatible with node:sqlite', () => {
    const baseMs = Date.parse('2026-12-24T00:00:00.000Z');
    const db = createDb();
    const storeA = new MatchReportCacheStore(db, 'ch-a', () => baseMs);
    const storeB = new MatchReportCacheStore(db, 'ch-b', () => baseMs + 10 * 3_600_000);

    // 7 expired rows across 2 channels (expires at baseMs + 86_400_000)
    for (let i = 0; i < 7; i += 1) {
      storeA.put({
        matchId: `exp-${i}`,
        rosterId: 'r-1',
        viewModel: makeViewModel(`exp-${i}`, ['acc-1']),
        finishedAtMs: baseMs,
        ttlDays: 1,
      });
    }
    // 2 valid rows (expires at baseMs + 34h)
    storeB.put({
      matchId: 'keep-1',
      rosterId: 'r-1',
      viewModel: makeViewModel('keep-1', ['acc-2']),
      finishedAtMs: baseMs,
      ttlDays: 1,
    });
    storeB.put({
      matchId: 'keep-2',
      rosterId: 'r-1',
      viewModel: makeViewModel('keep-2', ['acc-2']),
      finishedAtMs: baseMs,
      ttlDays: 1,
    });

    const cutoffIso = new Date(baseMs + 86_400_000).toISOString();
    const deleted = storeA.purgeExpiredGlobal(cutoffIso, 3);
    expect(deleted).toBe(7);

    const remaining = db
      .prepare('SELECT channel_id, match_id FROM match_report_cache ORDER BY match_id')
      .all() as Array<{ channel_id: string; match_id: string }>;
    expect(remaining).toEqual([
      { channel_id: 'ch-b', match_id: 'keep-1' },
      { channel_id: 'ch-b', match_id: 'keep-2' },
    ]);
  });
});
