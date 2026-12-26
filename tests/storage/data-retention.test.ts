import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SecretBox } from '../../src/security/secret-box.js';
import { AuditLogStore } from '../../src/storage/audit-log-store.js';
import { BroadcastStore } from '../../src/storage/broadcast-store.js';
import { ChannelStore } from '../../src/storage/channel-store.js';
import { DailySummaryPushStore } from '../../src/storage/daily-summary-push-store.js';
import {
  DataRetentionService,
  RetentionAlreadyRunningError,
  canPurgeChannelMonth,
  shiftYearMonth,
  type ChannelRetentionPolicy,
} from '../../src/storage/data-retention.js';
import { DailyStatsStore, type DailyMatchPlayerRecord } from '../../src/storage/daily-stats-store.js';
import { openDatabase } from '../../src/storage/db.js';
import { GuildStore } from '../../src/storage/guild-store.js';
import { MatchReportCacheStore } from '../../src/storage/match-report-cache-store.js';
import { runMigrations } from '../../src/storage/migrations.js';
import type { MatchReportViewModel } from '../../src/render/card-html.js';

function makeViewModel(matchId: string, accountId = 'acc-1'): MatchReportViewModel {
  return {
    matchId,
    rank: 1,
    totalTeams: 25,
    mapZh: '艾伦格',
    mapEn: 'Erangel',
    modeLabel: '四排 FPP',
    durationSec: 1800,
    finishedAtText: '12-01 03:30',
    members: [
      {
        accountId,
        pubgName: 'Alice',
        isTracked: true,
        isMvp: true,
        kills: 4,
        assists: 1,
        dbnos: 2,
        damageDealt: 520,
        revives: 1,
        survivalTimeSec: 1750,
        headshotKills: 2,
        longestKill: 180,
      },
    ],
    highlights: [],
    advices: [],
    telemetryDegraded: false,
  };
}

function makeDailyRecord(
  overrides: Partial<DailyMatchPlayerRecord> & Pick<DailyMatchPlayerRecord, 'matchId' | 'accountId' | 'gamingDate'>,
): DailyMatchPlayerRecord {
  const finishedAtMs = Date.parse(`${overrides.gamingDate}T12:00:00.000Z`);
  return {
    pubgName: 'Alice',
    displayName: '阿丽',
    rosterId: 'roster-1',
    rank: 2,
    totalTeams: 25,
    won: false,
    mapZh: '艾伦格',
    modeLabel: '四排 FPP',
    startedAtMs: finishedAtMs - 1500_000,
    finishedAtMs,
    durationSec: 1500,
    kills: 2,
    assists: 1,
    deaths: 1,
    dbnos: 1,
    damageDealt: 300,
    revives: 0,
    survivalTimeSec: 1400,
    headshotKills: 1,
    longestKill: 95,
    heals: 2,
    boosts: 3,
    healAmount: 100,
    throwablePickups: 3,
    throwablesUsed: 2,
    throwableDamage: 40,
    throwableKills: 0,
    friendlyFireDamage: 0,
    diedOutsideSafeZone: false,
    selfKilled: false,
    telemetryDegraded: false,
    ...overrides,
  };
}

function insertProcessedMatch(
  db: DatabaseSync,
  params: {
    channelId: string;
    matchId: string;
    rosterId: string;
    status: string;
    lastError: string | null;
    updatedAt: string;
  },
): void {
  db.prepare(
    `INSERT INTO processed_matches (channel_id, match_id, roster_id, status, retry_count, last_error, updated_at)
     VALUES (?, ?, ?, ?, 0, ?, ?)`,
  ).run(params.channelId, params.matchId, params.rosterId, params.status, params.lastError, params.updatedAt);
}

describe('shiftYearMonth & canPurgeChannelMonth (RF-3)', () => {
  it('shifts YYYY-MM across year boundaries and rejects invalid formats', () => {
    expect(shiftYearMonth('2026-12', -1)).toBe('2026-11');
    expect(shiftYearMonth('2026-01', -1)).toBe('2025-12');
    expect(shiftYearMonth('2026-12', 1)).toBe('2027-01');
    expect(shiftYearMonth('2026-11', -24)).toBe('2024-11');
    expect(shiftYearMonth('2026-05', 0)).toBe('2026-05');
    expect(() => shiftYearMonth('2026-13', -1)).toThrow(/Invalid year-month/);
    expect(() => shiftYearMonth('2026/12', -1)).toThrow(/Invalid year-month/);
  });

  it('enforces the 4-step purge policy order including the monthly report safety lock', () => {
    // 1. Current or future month is always forbidden
    expect(
      canPurgeChannelMonth('2026-12', {
        currentGamingMonth: '2026-12',
        retentionMonths: 0,
        monthlySummaryEnabled: false,
        hasMonthlySummarySent: true,
      }),
    ).toEqual({ allowed: false, reason: 'current_or_future_month' });
    expect(
      canPurgeChannelMonth('2027-01', {
        currentGamingMonth: '2026-12',
        retentionMonths: 0,
        monthlySummaryEnabled: false,
        hasMonthlySummarySent: true,
      }),
    ).toEqual({ allowed: false, reason: 'current_or_future_month' });

    // 2. Within retention window (default 1 keeps full previous month even for 31-day months)
    expect(
      canPurgeChannelMonth('2026-11', {
        currentGamingMonth: '2026-12',
        retentionMonths: 1,
        monthlySummaryEnabled: true,
        hasMonthlySummarySent: true,
      }),
    ).toEqual({ allowed: false, reason: 'within_retention_window' });
    expect(
      canPurgeChannelMonth('2026-12', {
        currentGamingMonth: '2027-01',
        retentionMonths: 1,
        monthlySummaryEnabled: false,
        hasMonthlySummarySent: true,
      }),
    ).toEqual({ allowed: false, reason: 'within_retention_window' });

    // 3. Monthly report safety lock blocks purging prevGamingMonth when retentionMonths=0 and report not sent
    expect(
      canPurgeChannelMonth('2026-11', {
        currentGamingMonth: '2026-12',
        retentionMonths: 0,
        monthlySummaryEnabled: true,
        hasMonthlySummarySent: false,
      }),
    ).toEqual({ allowed: false, reason: 'monthly_report_not_sent' });

    // Allowed when report IS sent or monthly summary is disabled
    expect(
      canPurgeChannelMonth('2026-11', {
        currentGamingMonth: '2026-12',
        retentionMonths: 0,
        monthlySummaryEnabled: true,
        hasMonthlySummarySent: true,
      }),
    ).toEqual({ allowed: true, reason: 'eligible' });
    expect(
      canPurgeChannelMonth('2026-11', {
        currentGamingMonth: '2026-12',
        retentionMonths: 0,
        monthlySummaryEnabled: false,
        hasMonthlySummarySent: false,
      }),
    ).toEqual({ allowed: true, reason: 'eligible' });

    // 4. Older than prevGamingMonth and retention window is always eligible (prevents stale buildup)
    expect(
      canPurgeChannelMonth('2026-10', {
        currentGamingMonth: '2026-12',
        retentionMonths: 1,
        monthlySummaryEnabled: true,
        hasMonthlySummarySent: false,
      }),
    ).toEqual({ allowed: true, reason: 'eligible' });
  });
});

describe('DataRetentionService (RF-2 & RF-3)', () => {
  const openDbs: DatabaseSync[] = [];
  const tempDirs: string[] = [];
  const services: DataRetentionService[] = [];

  function createMemoryDb(): DatabaseSync {
    const db = openDatabase(':memory:');
    openDbs.push(db);
    return db;
  }

  afterEach(async () => {
    vi.useRealTimers();
    while (services.length > 0) {
      await services.pop()!.stop();
    }
    while (openDbs.length > 0) {
      openDbs.pop()!.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('purges expired cache, clears 1-day terminal errors, and batch-deletes 15-day terminal matches while protecting processing/retry_pending', () => {
    const nowMs = Date.parse('2026-12-20T04:00:00.000Z');
    const db = createMemoryDb();

    // Seed 5 expired + 1 valid match_report_cache rows
    const oldCache = new MatchReportCacheStore(db, 'ch-a', () => nowMs - 2 * 86_400_000);
    for (let i = 0; i < 5; i += 1) {
      oldCache.put({
        matchId: `expired-${i}`,
        rosterId: 'r-1',
        viewModel: makeViewModel(`expired-${i}`),
        finishedAtMs: nowMs - 2 * 86_400_000,
        ttlDays: 1,
      });
    }
    const freshCache = new MatchReportCacheStore(db, 'ch-a', () => nowMs - 60_000);
    freshCache.put({
      matchId: 'fresh-1',
      rosterId: 'r-1',
      viewModel: makeViewModel('fresh-1'),
      finishedAtMs: nowMs - 60_000,
      ttlDays: 1,
    });

    const olderThan15d = new Date(nowMs - 16 * 86_400_000).toISOString();
    const olderThan1d = new Date(nowMs - 2 * 86_400_000).toISOString();
    const freshIso = new Date(nowMs - 3_600_000).toISOString();

    // 5 terminal rows > 15 days old (covers all 5 terminal statuses)
    insertProcessedMatch(db, { channelId: 'ch-a', matchId: 't-pushed', rosterId: 'r1', status: 'pushed', lastError: null, updatedAt: olderThan15d });
    insertProcessedMatch(db, { channelId: 'ch-a', matchId: 't-failed', rosterId: 'r1', status: 'failed', lastError: 'old err', updatedAt: olderThan15d });
    insertProcessedMatch(db, { channelId: 'ch-a', matchId: 't-base', rosterId: '*', status: 'baselined', lastError: null, updatedAt: olderThan15d });
    insertProcessedMatch(db, { channelId: 'ch-a', matchId: 't-old', rosterId: '*', status: 'skipped_old', lastError: null, updatedAt: olderThan15d });
    insertProcessedMatch(db, { channelId: 'ch-a', matchId: 't-mode', rosterId: '*', status: 'skipped_mode', lastError: null, updatedAt: olderThan15d });

    // Non-terminal rows > 15 days old MUST survive and keep last_error
    insertProcessedMatch(db, { channelId: 'ch-a', matchId: 'active-proc', rosterId: 'r1', status: 'processing', lastError: 'in-flight', updatedAt: olderThan15d });
    insertProcessedMatch(db, { channelId: 'ch-a', matchId: 'active-retry', rosterId: 'r1', status: 'retry_pending', lastError: 'will retry', updatedAt: olderThan15d });

    // Terminal row > 1 day & < 15 days => last_error cleared, row preserved
    insertProcessedMatch(db, { channelId: 'ch-a', matchId: 'err-old', rosterId: 'r1', status: 'failed', lastError: 'stale err', updatedAt: olderThan1d });
    // Terminal row < 1 day => last_error preserved
    insertProcessedMatch(db, { channelId: 'ch-a', matchId: 'err-fresh', rosterId: 'r1', status: 'failed', lastError: 'recent err', updatedAt: freshIso });

    const service = new DataRetentionService({
      db,
      retention: { matchCacheDays: 1, processedMatchDays: 15, dailyStatsMonths: 1, cleanupHour: 4 },
      globalTimezone: 'Asia/Shanghai',
      getChannelPolicy: () => ({ timezone: 'Asia/Shanghai', monthlySummaryEnabled: true, enabled: true }),
      nowMs: () => nowMs,
      batchSize: 2,
    });

    const report = service.runOnce();
    expect(report.matchReportCacheDeleted).toBe(5);
    expect(report.processedMatchesDeleted).toBe(5);
    // err-old + t-failed (wait: terminalErrorsCleared runs BEFORE purgeOldTerminalMatchesGlobal, so both t-failed and err-old get cleared)
    expect(report.terminalErrorsCleared).toBe(2);

    const remainingCache = db.prepare('SELECT match_id FROM match_report_cache').all() as Array<{ match_id: string }>;
    expect(remainingCache.map((r) => r.match_id)).toEqual(['fresh-1']);

    const remainingMatches = db
      .prepare('SELECT match_id, status, last_error FROM processed_matches ORDER BY match_id ASC')
      .all() as Array<{ match_id: string; status: string; last_error: string | null }>;
    expect(remainingMatches).toEqual([
      { match_id: 'active-proc', status: 'processing', last_error: 'in-flight' },
      { match_id: 'active-retry', status: 'retry_pending', last_error: 'will retry' },
      { match_id: 'err-fresh', status: 'failed', last_error: 'recent err' },
      { match_id: 'err-old', status: 'failed', last_error: null },
    ]);
  });

  it('uses 06:00 gaming month boundary (12-01 04:00 => 2026-11), preserves 31-day prev month, cleans orphan daily meta & >24m monthly sent meta', () => {
    // 2026-12-01 04:00 Asia/Shanghai === 2026-11-30T20:00:00Z => gaming month MUST be 2026-11!
    const nowMs = Date.parse('2026-11-30T20:00:00.000Z');
    const db = createMemoryDb();

    const chA = new DailyStatsStore(db, 'ch-a');
    chA.recordMatchPlayerStats([
      // 2026-09 (2 months before 2026-11) => PURGE
      makeDailyRecord({ matchId: 'm-sep-1', accountId: 'acc-1', gamingDate: '2026-09-01' }),
      makeDailyRecord({ matchId: 'm-sep-2', accountId: 'acc-1', gamingDate: '2026-09-15' }),
      makeDailyRecord({ matchId: 'm-sep-3', accountId: 'acc-1', gamingDate: '2026-09-30' }),
      // 2026-10 (prevGamingMonth relative to 2026-11, 31-day month!) => KEEP
      makeDailyRecord({ matchId: 'm-oct-1', accountId: 'acc-1', gamingDate: '2026-10-01' }),
      makeDailyRecord({ matchId: 'm-oct-31', accountId: 'acc-1', gamingDate: '2026-10-31' }),
      // 2026-11 (currentGamingMonth) => KEEP
      makeDailyRecord({ matchId: 'm-nov-30', accountId: 'acc-1', gamingDate: '2026-11-30' }),
    ]);
    chA.markDailySummarySent('2026-09-15', 1000);
    chA.markDailySummarySent('2026-10-01', 2000);

    // Orphan channel with ONLY channel_meta (no daily_match_stats rows)
    const chOrphan = new DailyStatsStore(db, 'ch-orphan');
    chOrphan.markDailySummarySent('2026-09-20', 3000);
    chOrphan.markDailySummarySent('2026-10-20', 4000);
    // Unrelated channel_meta must never be touched
    db.prepare('INSERT INTO channel_meta (channel_id, key, value) VALUES (?, ?, ?)').run(
      'ch-orphan',
      'auto_push_paused',
      '1',
    );
    // Monthly sent meta: current gaming month is 2026-11, cutoff is 2024-11
    chOrphan.markMonthlySummarySent('2024-10', '2024-11-01T02:00:00.000Z'); // PURGE
    chOrphan.markMonthlySummarySent('2024-11', '2024-12-01T02:00:00.000Z'); // KEEP (exact boundary)
    chOrphan.markMonthlySummarySent('2026-10', '2026-11-01T02:00:00.000Z'); // KEEP

    const policies: Record<string, ChannelRetentionPolicy> = {
      'ch-a': { timezone: 'Asia/Shanghai', monthlySummaryEnabled: true, enabled: true },
    };

    const service = new DataRetentionService({
      db,
      retention: { matchCacheDays: 1, processedMatchDays: 15, dailyStatsMonths: 1, cleanupHour: 4 },
      globalTimezone: 'Asia/Shanghai',
      getChannelPolicy: (id) => policies[id],
      nowMs: () => nowMs,
      batchSize: 2,
    });

    const report = service.runOnce();
    expect(report.dailyStatsDeleted).toBe(3);
    expect(report.dailySummaryMetaDeleted).toBe(2); // ch-a 2026-09-15 + ch-orphan 2026-09-20
    expect(report.monthlySentMetaDeleted).toBe(1); // ch-orphan 2024-10

    expect(chA.listByMonth('2026-09')).toHaveLength(0);
    expect(chA.listByMonth('2026-10').map((r) => r.gamingDate)).toEqual(['2026-10-01', '2026-10-31']);
    expect(chA.listByMonth('2026-11')).toHaveLength(1);
    expect(chA.getLastSummarizedFinishedAtMs('2026-09-15')).toBeNull();
    expect(chA.getLastSummarizedFinishedAtMs('2026-10-01')).toBe(2000);

    expect(chOrphan.getLastSummarizedFinishedAtMs('2026-09-20')).toBeNull();
    expect(chOrphan.getLastSummarizedFinishedAtMs('2026-10-20')).toBe(4000);
    expect(chOrphan.getMonthlySummarySent('2024-10')).toBeNull();
    expect(chOrphan.getMonthlySummarySent('2024-11')).toBe('2024-12-01T02:00:00.000Z');
    expect(chOrphan.getMonthlySummarySent('2026-10')).toBe('2026-11-01T02:00:00.000Z');

    const paused = db
      .prepare("SELECT value FROM channel_meta WHERE channel_id = 'ch-orphan' AND key = 'auto_push_paused'")
      .get() as { value: string } | undefined;
    expect(paused?.value).toBe('1');
  });

  it('runs incremental_vacuum(200) on fresh INCREMENTAL file DB when freelist > 100 and never runs full VACUUM on NONE DB', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kook-pubg-retention-'));
    tempDirs.push(dir);

    // 1) Fresh file DB created by openDatabase has auto_vacuum = 2 (INCREMENTAL)
    const incPath = join(dir, 'inc.sqlite');
    const incDb = openDatabase(incPath);
    openDbs.push(incDb);
    const incMode = (incDb.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum;
    expect(incMode).toBe(2);

    const nowMs = Date.parse('2026-12-20T04:00:00.000Z');
    const cache = new MatchReportCacheStore(incDb, 'ch-a', () => nowMs - 2 * 86_400_000);
    const pad = 'x'.repeat(8000);
    for (let i = 0; i < 80; i += 1) {
      cache.put({
        matchId: `big-${i}`,
        rosterId: 'r-1',
        viewModel: { ...makeViewModel(`big-${i}`), mapZh: pad },
        finishedAtMs: nowMs - 2 * 86_400_000,
        ttlDays: 1,
      });
    }

    const incService = new DataRetentionService({
      db: incDb,
      retention: { matchCacheDays: 1, processedMatchDays: 15, dailyStatsMonths: 1, cleanupHour: 4 },
      globalTimezone: 'Asia/Shanghai',
      getChannelPolicy: () => undefined,
      nowMs: () => nowMs,
    });
    const incReport = incService.runOnce();
    expect(incReport.matchReportCacheDeleted).toBe(80);
    expect(incReport.autoVacuumMode).toBe(2);
    expect(incReport.freelistCountBeforeVacuum).toBeGreaterThan(100);
    expect(incReport.incrementalVacuumRan).toBe(true);
    expect(incReport.walCheckpointed).toBe(true);
    expect(incReport.optimized).toBe(true);

    // 2) Legacy NONE DB (auto_vacuum = 0) MUST never execute VACUUM or switch mode
    const nonePath = join(dir, 'none.sqlite');
    const noneDb = new DatabaseSync(nonePath);
    openDbs.push(noneDb);
    noneDb.exec('PRAGMA journal_mode = WAL;');
    runMigrations(noneDb, nonePath);
    expect((noneDb.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum).toBe(0);

    const execSpy = vi.spyOn(noneDb, 'exec');
    const noneCache = new MatchReportCacheStore(noneDb, 'ch-a', () => nowMs - 2 * 86_400_000);
    for (let i = 0; i < 80; i += 1) {
      noneCache.put({
        matchId: `big-${i}`,
        rosterId: 'r-1',
        viewModel: { ...makeViewModel(`big-${i}`), mapZh: pad },
        finishedAtMs: nowMs - 2 * 86_400_000,
        ttlDays: 1,
      });
    }

    const noneService = new DataRetentionService({
      db: noneDb,
      retention: { matchCacheDays: 1, processedMatchDays: 15, dailyStatsMonths: 1, cleanupHour: 4 },
      globalTimezone: 'Asia/Shanghai',
      getChannelPolicy: () => undefined,
      nowMs: () => nowMs,
    });
    const noneReport = noneService.runOnce();
    expect(noneReport.matchReportCacheDeleted).toBe(80);
    expect(noneReport.autoVacuumMode).toBe(0);
    expect(noneReport.incrementalVacuumRan).toBe(false);
    expect(noneReport.walCheckpointed).toBe(true);
    expect(noneReport.optimized).toBe(true);
    expect(execSpy.mock.calls.some(([sql]) => /^\s*VACUUM\b/i.test(sql))).toBe(false);
    expect((noneDb.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum).toBe(0);
  });

  it('schedules initial delayed run, guards DST fall-back double-run via lastCleanupLocalDate, handles spring-forward, and awaits stop()', async () => {
    vi.useFakeTimers();
    const db = createMemoryDb();

    // DST fall-back in America/New_York: 2026-11-01 02:00 EDT -> 01:00 EST
    // Start at 00:55 EDT (04:55Z), initialDelayMs = 60_000 => runs at 00:56 EDT (sets lastCleanupLocalDate = 2026-11-01)
    let nowMs = Date.parse('2026-11-01T04:55:00.000Z');
    const service = new DataRetentionService({
      db,
      retention: { matchCacheDays: 1, processedMatchDays: 15, dailyStatsMonths: 1, cleanupHour: 1 },
      globalTimezone: 'America/New_York',
      getChannelPolicy: () => undefined,
      nowMs: () => nowMs,
      initialDelayMs: 60_000,
    });
    services.push(service);

    const runSpy = vi.spyOn(service, 'runOnce');
    service.start();
    expect(runSpy).toHaveBeenCalledTimes(0);

    // Advance 60s => initial run fires on 2026-11-01 00:56 EDT
    nowMs += 60_000;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runSpy).toHaveBeenCalledTimes(1);

    // Advance across BOTH 01:00 EDT and 01:00 EST (3 hours total) => MUST NOT re-run on 2026-11-01!
    for (let step = 0; step < 3; step += 1) {
      nowMs += 3_600_000;
      await vi.advanceTimersByTimeAsync(3_600_000);
    }
    expect(runSpy).toHaveBeenCalledTimes(1);

    // Advance to 2026-11-02 01:00 EST (06:00Z) => 22h 04m later => next run fires exactly once
    const nextRunMs = Date.parse('2026-11-02T06:00:00.000Z') - nowMs;
    nowMs += nextRunMs;
    await vi.advanceTimersByTimeAsync(nextRunMs);
    expect(runSpy).toHaveBeenCalledTimes(2);

    await service.stop();
    expect(vi.getTimerCount()).toBe(0);

    // Test spring-forward from 2026-03-07 02:30 EST (07:30Z): initial runs at 02:31 EST (2026-03-07), next MUST be 2026-03-08 03:00 EDT (07:00Z)!
    let springNow = Date.parse('2026-03-07T07:30:00.000Z');
    const springService = new DataRetentionService({
      db,
      retention: { matchCacheDays: 1, processedMatchDays: 15, dailyStatsMonths: 1, cleanupHour: 2 },
      globalTimezone: 'America/New_York',
      getChannelPolicy: () => undefined,
      nowMs: () => springNow,
      initialDelayMs: 60_000,
    });
    services.push(springService);
    const springRunSpy = vi.spyOn(springService, 'runOnce');
    springService.start();
    springNow += 60_000;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(springRunSpy).toHaveBeenCalledTimes(1);

    const deltaToSpring3Am = Date.parse('2026-03-08T07:00:00.000Z') - springNow;
    springNow += deltaToSpring3Am - 1_000;
    await vi.advanceTimersByTimeAsync(deltaToSpring3Am - 1_000);
    expect(springRunSpy).toHaveBeenCalledTimes(1);

    springNow += 1_000;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(springRunSpy).toHaveBeenCalledTimes(2);
    await springService.stop();
  });

  it('purges monthly daily_summary_pushes, purges exited guilds past 7d grace period with key wipe & audit log, spares rejoined guilds, archives 180d audit logs, and prunes 90d broadcast jobs (RF-1)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kook-pubg-v4-ret-'));
    tempDirs.push(dir);
    const db = createMemoryDb();
    const box = new SecretBox(randomBytes(32));
    const nowMs = Date.parse('2026-12-26T04:00:00.000Z');
    const nowIso = new Date(nowMs).toISOString();

    const channelStore = new ChannelStore(db, box, () => nowIso);
    const guildStore = new GuildStore(db, () => nowIso);
    const pushStore = new DailySummaryPushStore(db, () => nowMs);
    const auditStore = new AuditLogStore(db, () => nowIso);
    const broadcastStore = new BroadcastStore(db, () => nowIso);

    // 1. Seed monthly daily_summary_pushes (2026-10 eligible, 2026-11 retained)
    pushStore.recordPush({
      channelId: 'ch-keep',
      gamingDate: '2026-10-15',
      scope: 'group',
      groupKey: 'g1',
      coveredMatchIds: ['m-old'],
      latestFinishedAtMs: 1000,
      triggerType: 'auto_idle',
    });
    pushStore.recordPush({
      channelId: 'ch-keep',
      gamingDate: '2026-11-15',
      scope: 'group',
      groupKey: 'g1',
      coveredMatchIds: ['m-nov'],
      latestFinishedAtMs: 2000,
      triggerType: 'auto_idle',
    });

    // 2. Exited guild past 7-day grace period (must be purged + enc keys wiped + audit logged)
    guildStore.upsertGuild({ guildId: 'g-expired', name: 'Gone Server' });
    guildStore.markExited('g-expired', '2026-12-18T00:00:00.000Z', '2026-12-25T00:00:00.000Z');
    channelStore.insertChannel({
      channelId: 'ch-exp-1',
      guildId: 'g-expired',
      ownerKookId: 'owner-exp',
      pubgApiKey: 'pubg-exp-secret',
      llmApiKey: 'llm-exp-secret',
    });
    db.prepare(
      `INSERT INTO channel_players (channel_id, account_id, pubg_name, created_at, updated_at)
       VALUES ('ch-exp-1', 'acc-exp', 'ExpPlayer', ?, ?)`,
    ).run(nowIso, nowIso);
    pushStore.recordPush({
      channelId: 'ch-exp-1',
      gamingDate: '2026-12-10',
      scope: 'all',
      groupKey: 'all',
      coveredMatchIds: ['m-exp'],
      latestFinishedAtMs: 1000,
      triggerType: 'auto_idle',
    });

    // 3. Guild exited then rejoined within 7 days (MUST NOT be purged)
    guildStore.upsertGuild({ guildId: 'g-rejoined', name: 'Back Server' });
    guildStore.markExited('g-rejoined', '2026-12-18T00:00:00.000Z', '2026-12-25T00:00:00.000Z');
    channelStore.insertChannel({
      channelId: 'ch-rej-1',
      guildId: 'g-rejoined',
      ownerKookId: 'owner-rej',
      pubgApiKey: 'pubg-rej-secret',
    });
    // Re-join clears exited_at & purge_after_at
    guildStore.clearExited('g-rejoined');

    // 4. Guild exited but still inside 7-day window (MUST NOT be purged)
    guildStore.upsertGuild({ guildId: 'g-grace', name: 'Grace Server' });
    guildStore.markExited('g-grace', '2026-12-24T00:00:00.000Z', '2026-12-31T00:00:00.000Z');
    channelStore.insertChannel({
      channelId: 'ch-grace-1',
      guildId: 'g-grace',
      ownerKookId: 'owner-grace',
      pubgApiKey: 'pubg-grace-secret',
    });

    // 5. Audit logs > 180 days (archived to NDJSON.gz and deleted)
    auditStore.append({
      source: 'admin_api',
      actor: 'admin_api',
      action: 'old.event',
      result: 'ok',
      createdAt: '2026-06-01T00:00:00.000Z',
    });
    auditStore.append({
      source: 'admin_api',
      actor: 'admin_api',
      action: 'recent.event',
      result: 'ok',
      createdAt: '2026-12-20T00:00:00.000Z',
    });

    // 6. Broadcast job completed > 90 days ago
    broadcastStore.createJob({
      id: 'bc-old',
      title: 'Old BC',
      contentType: 'kmarkdown',
      content: 'old',
      targetFilter: { scope: 'all_active' },
      status: 'completed',
      createdBy: 'admin_api',
      createdAt: '2026-09-01T00:00:00.000Z',
    });
    broadcastStore.updateJobStatus('bc-old', 'completed', {
      finishedAt: '2026-09-01T00:05:00.000Z',
    });
    broadcastStore.insertDeliveries('bc-old', [{ channelId: 'ch-1', guildId: 'g-1' }]);

    const service = new DataRetentionService({
      db,
      retention: { matchCacheDays: 1, processedMatchDays: 15, dailyStatsMonths: 1, cleanupHour: 4 },
      globalTimezone: 'Asia/Shanghai',
      archiveDir: dir,
      getChannelPolicy: (id) =>
        id === 'ch-keep'
          ? { timezone: 'Asia/Shanghai', monthlySummaryEnabled: true, enabled: true }
          : undefined,
      nowMs: () => nowMs,
      batchSize: 100,
    });

    const report = service.runOnce();
    expect(report).toMatchObject({
      ranAtUtc: nowIso,
      deletedMatchCache: 0,
      deletedProcessedMatches: 0,
      deletedDailyStats: 0,
      deletedDailySummaryPushes: 1,
      purgedExitedGuilds: 1,
      prunedAuditLogs: 1,
      prunedBroadcastJobs: 1,
    });

    // Expired guild channel & all business tables purged, purge_after_at cleared
    expect(channelStore.findByChannelId('ch-exp-1')).toBeNull();
    expect(
      (db.prepare("SELECT COUNT(*) AS cnt FROM channel_players WHERE channel_id = 'ch-exp-1'").get() as { cnt: number }).cnt,
    ).toBe(0);
    expect(
      (db.prepare("SELECT COUNT(*) AS cnt FROM daily_summary_pushes WHERE channel_id = 'ch-exp-1'").get() as { cnt: number }).cnt,
    ).toBe(0);
    expect(guildStore.getById('g-expired')).toMatchObject({
      exitedAt: '2026-12-18T00:00:00.000Z',
      purgeAfterAt: null,
    });

    // Rejoined and grace-period guilds untouched
    expect(channelStore.findByChannelId('ch-rej-1')?.pubgApiKey).toBe('pubg-rej-secret');
    expect(channelStore.findByChannelId('ch-grace-1')?.pubgApiKey).toBe('pubg-grace-secret');

    // Audit log archived to disk and system_security purge entry recorded
    const archivePath = join(dir, 'audit', 'audit-logs-202606.ndjson.gz');
    expect(existsSync(archivePath)).toBe(true);
    const archivedLines = gunzipSync(readFileSync(archivePath)).toString('utf8').trim().split('\n');
    expect(archivedLines).toHaveLength(1);
    expect(JSON.parse(archivedLines[0]!).action).toBe('old.event');

    const remainingAudits = auditStore.listFiltered({});
    expect(remainingAudits.items.map((a) => a.action).sort()).toEqual([
      'guild.grace_period_purged',
      'recent.event',
    ]);
    expect(remainingAudits.items.find((a) => a.action === 'guild.grace_period_purged')?.source).toBe(
      'system_security',
    );

    // Broadcast job & delivery pruned
    expect(broadcastStore.getJob('bc-old')).toBeNull();
    expect(broadcastStore.listDeliveries('bc-old').total).toBe(0);

    // ch-keep 2026-11 push survived
    expect(pushStore.listByGamingDate('ch-keep', '2026-10-15')).toHaveLength(0);
    expect(pushStore.listByGamingDate('ch-keep', '2026-11-15')).toHaveLength(1);
  });

  it('guards runOnce() against concurrent/re-entrant execution with RetentionAlreadyRunningError (RF-1)', () => {
    const db = createMemoryDb();
    new DailyStatsStore(db, 'ch-lock').recordMatchPlayerStats([
      makeDailyRecord({ matchId: 'm-1', accountId: 'acc-1', gamingDate: '2026-10-01' }),
    ]);

    let threwConflict = false;
    const service = new DataRetentionService({
      db,
      retention: { matchCacheDays: 1, processedMatchDays: 15, dailyStatsMonths: 1, cleanupHour: 4 },
      globalTimezone: 'Asia/Shanghai',
      getChannelPolicy: () => {
        try {
          service.runOnce({ throwIfRunning: true });
        } catch (err) {
          if (err instanceof RetentionAlreadyRunningError) {
            threwConflict = true;
          } else {
            throw err;
          }
        }
        return undefined;
      },
      nowMs: () => Date.parse('2026-12-26T04:00:00.000Z'),
    });

    service.runOnce();
    expect(threwConflict).toBe(true);

    // Lock must be released after completion so subsequent calls succeed
    expect(() => service.runOnce({ throwIfRunning: true })).not.toThrow();
  });
});
