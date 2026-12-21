import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase, withTransaction } from '../../src/storage/db.js';
import {
  DailyStatsStore,
  getGamingDateKey,
  type DailyMatchPlayerRecord,
} from '../../src/storage/daily-stats-store.js';
import { MatchStore } from '../../src/storage/match-store.js';
import { RosterStore } from '../../src/storage/roster-store.js';
import { LlmSettingsStore } from '../../src/storage/llm-settings-store.js';

describe('SQLite database, RosterStore, MatchStore, DailyStatsStore, and LlmSettingsStore', () => {
  const openDbs: DatabaseSync[] = [];
  const tempDirs: string[] = [];

  function createMemoryDb(): DatabaseSync {
    const db = openDatabase(':memory:');
    openDbs.push(db);
    return db;
  }

  afterEach(() => {
    while (openDbs.length > 0) {
      const db = openDbs.pop()!;
      db.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('openDatabase & withTransaction', () => {
    it('configures WAL mode and busy_timeout on file-backed SQLite database', () => {
      const dir = mkdtempSync(join(tmpdir(), 'kook-pubg-db-'));
      tempDirs.push(dir);
      const dbPath = join(dir, 'nested', 'bot.sqlite');

      const db = openDatabase(dbPath);
      openDbs.push(db);

      const journalRow = db.prepare('PRAGMA journal_mode').get() as {
        journal_mode: string;
      };
      const busyRow = db.prepare('PRAGMA busy_timeout').get() as {
        timeout: number;
      };

      expect(journalRow.journal_mode.toLowerCase()).toBe('wal');
      expect(busyRow.timeout).toBe(5000);
    });

    it('rolls back changes when withTransaction callback throws', () => {
      const db = createMemoryDb();
      const roster = new RosterStore(db);

      expect(() =>
        withTransaction(db, () => {
          roster.upsertPlayer({ accountId: 'acc-1', pubgName: 'Alice' });
          throw new Error('boom');
        }),
      ).toThrow('boom');

      expect(roster.findByAccountId('acc-1')).toBeNull();
    });

    it('supports nested withTransaction via savepoints', () => {
      const db = createMemoryDb();
      const roster = new RosterStore(db);

      withTransaction(db, () => {
        roster.upsertPlayer({ accountId: 'acc-outer', pubgName: 'Outer' });

        expect(() =>
          withTransaction(db, () => {
            roster.upsertPlayer({ accountId: 'acc-inner', pubgName: 'Inner' });
            throw new Error('inner-fail');
          }),
        ).toThrow('inner-fail');
      });

      expect(roster.findByAccountId('acc-outer')?.pubgName).toBe('Outer');
      expect(roster.findByAccountId('acc-inner')).toBeNull();
    });
  });

  describe('RosterStore Mode A declarative sync', () => {
    it('adds initial players, deactivates removed players, preserves surviving accountId and processed_matches, and reactivates returning players', () => {
      const db = createMemoryDb();
      const roster = new RosterStore(db);
      const matches = new MatchStore(db);

      const first = roster.syncDeclarativeModeA([
        { accountId: 'acc-alice', pubgName: 'Alice', displayName: '阿丽' },
        { accountId: 'acc-bob', pubgName: 'Bob' },
      ]);
      expect(first.added.map((p) => p.accountId)).toEqual(['acc-alice', 'acc-bob']);
      expect(first.deactivatedCount).toBe(0);
      expect(roster.listActive().map((p) => p.pubgName)).toEqual(['Alice', 'Bob']);

      // Persist match history that must survive Mode A syncs
      matches.baselineMatches(['match-history-1']);
      matches.markPushed('match-history-2', 'roster-1');

      const second = roster.syncDeclarativeModeA([
        { accountId: 'acc-alice', pubgName: 'Alice', displayName: '阿丽Pro' },
        { accountId: 'acc-charlie', pubgName: 'Charlie' },
      ]);

      expect(second.added.map((p) => p.accountId)).toEqual(['acc-charlie']);
      expect(second.deactivatedCount).toBe(1);
      expect(roster.listActive().map((p) => p.accountId)).toEqual([
        'acc-alice',
        'acc-charlie',
      ]);

      const alice = roster.findByAccountId('acc-alice');
      expect(alice?.isActive).toBe(true);
      expect(alice?.displayName).toBe('阿丽Pro');

      const bob = roster.findByAccountId('acc-bob');
      expect(bob?.isActive).toBe(false);
      expect(roster.findByPubgName('Bob')).toBeNull();
      expect(roster.findByPubgName('Bob', 'steam', true)?.accountId).toBe('acc-bob');

      // Existing processed_matches remain untouched
      expect(matches.isMatchFullyDone('match-history-1')).toBe(true);
      expect(matches.isMatchFullyDone('match-history-2')).toBe(true);

      // Re-adding Bob reactivates the cached account_id
      const third = roster.syncDeclarativeModeA([
        { accountId: 'acc-alice', pubgName: 'Alice' },
        { accountId: 'acc-bob', pubgName: 'BobRenamed', displayName: '老鲍' },
        { accountId: 'acc-charlie', pubgName: 'Charlie' },
      ]);
      expect(third.added.map((p) => p.accountId)).toEqual(['acc-bob']);
      expect(third.deactivatedCount).toBe(0);
      expect(roster.findByAccountId('acc-bob')).toMatchObject({
        isActive: true,
        pubgName: 'BobRenamed',
        displayName: '老鲍',
      });
    });
  });

  describe('RosterStore Mode B one-time seeding', () => {
    it('seeds once on fresh DB, records bot_meta flag, and never resurrects deactivated players on restart', () => {
      const db = createMemoryDb();
      const roster = new RosterStore(db);

      expect(roster.isInitialSeedCompleted()).toBe(false);

      const first = roster.seedOnceModeB([
        { accountId: 'acc-alice', pubgName: 'Alice' },
        { accountId: 'acc-bob', pubgName: 'Bob' },
      ]);

      expect(first.seeded).toBe(true);
      expect(first.added.map((p) => p.pubgName)).toEqual(['Alice', 'Bob']);
      expect(roster.isInitialSeedCompleted()).toBe(true);

      const metaRow = db
        .prepare("SELECT value FROM bot_meta WHERE key = 'initial_seed_completed'")
        .get() as { value: string } | undefined;
      expect(metaRow?.value).toBe('1');

      expect(roster.deactivateByPubgName('Bob')).toBe(true);
      expect(roster.listActive().map((p) => p.pubgName)).toEqual(['Alice']);

      const second = roster.seedOnceModeB([
        { accountId: 'acc-alice', pubgName: 'Alice' },
        { accountId: 'acc-bob', pubgName: 'Bob' },
        { accountId: 'acc-charlie', pubgName: 'Charlie' },
      ]);

      expect(second).toEqual({ seeded: false, added: [] });
      expect(roster.listActive().map((p) => p.pubgName)).toEqual(['Alice']);
      expect(roster.findByAccountId('acc-bob')?.isActive).toBe(false);
      expect(roster.findByAccountId('acc-charlie')).toBeNull();
    });
  });

  describe('RosterStore 1:1 KOOK user binding and player updates', () => {
    it('enforces 1:1 binding, rejects hijacking, supports migration, idempotent re-bind, and unbind', () => {
      const db = createMemoryDb();
      const roster = new RosterStore(db);

      const addedAlice = roster.upsertPlayer({
        accountId: 'acc-alice',
        pubgName: 'Alice',
        displayName: '阿丽',
      });
      const addedBob = roster.upsertPlayer({
        accountId: 'acc-bob',
        pubgName: 'Bob',
      });

      expect(addedAlice.isNew).toBe(true);
      expect(addedAlice.player.kookUserId).toBeNull();
      expect(addedBob.isNew).toBe(true);
      expect(addedBob.player.kookUserId).toBeNull();

      // User1 binds Alice
      const bind1 = roster.bindKookUser('acc-alice', 'kook-user-1');
      expect(bind1.ok).toBe(true);
      if (bind1.ok) {
        expect(bind1.player.kookUserId).toBe('kook-user-1');
      }
      expect(roster.findByKookUserId('kook-user-1')?.accountId).toBe('acc-alice');

      // Re-binding same user to same account is idempotent
      const bindSame = roster.bindKookUser('acc-alice', 'kook-user-1');
      expect(bindSame.ok).toBe(true);
      if (bindSame.ok) {
        expect(bindSame.player.accountId).toBe('acc-alice');
        expect(bindSame.player.kookUserId).toBe('kook-user-1');
      }

      // User2 trying to claim Alice is rejected
      const hijack = roster.bindKookUser('acc-alice', 'kook-user-2');
      expect(hijack).toEqual({
        ok: false,
        reason: 'already_claimed_by_other',
        claimedBy: 'kook-user-1',
      });

      // User1 binding Bob migrates kookUserId from Alice to Bob
      const migrate = roster.bindKookUser('acc-bob', 'kook-user-1');
      expect(migrate.ok).toBe(true);
      if (migrate.ok) {
        expect(migrate.player.accountId).toBe('acc-bob');
        expect(migrate.player.kookUserId).toBe('kook-user-1');
      }
      expect(roster.findByAccountId('acc-alice')?.kookUserId).toBeNull();
      expect(roster.findByAccountId('acc-bob')?.kookUserId).toBe('kook-user-1');
      expect(roster.findByKookUserId('kook-user-1')?.accountId).toBe('acc-bob');

      // Unbind clears binding while keeping Bob active
      expect(roster.unbindKookUser('kook-user-1')).toBe(true);
      expect(roster.unbindKookUser('kook-user-1')).toBe(false);
      expect(roster.findByKookUserId('kook-user-1')).toBeNull();
      expect(roster.findByAccountId('acc-bob')?.isActive).toBe(true);
      expect(roster.findByAccountId('acc-bob')?.kookUserId).toBeNull();
    });

    it('updates PUBG name and reactivates previously deactivated player on upsertPlayer', () => {
      const db = createMemoryDb();
      const roster = new RosterStore(db);

      roster.upsertPlayer({
        accountId: 'acc-1',
        pubgName: 'OldName',
        displayName: '老王',
      });
      roster.updatePubgName('acc-1', 'NewName');
      expect(roster.findByPubgName('newname')?.accountId).toBe('acc-1');

      expect(roster.deactivateByPubgName('NewName')).toBe(true);
      expect(roster.findByPubgName('NewName')).toBeNull();
      expect(roster.findByPubgName('NewName', undefined, true)?.accountId).toBe('acc-1');

      const reactivated = roster.upsertPlayer({
        accountId: 'acc-1',
        pubgName: 'ReturnedName',
      });
      expect(reactivated.isNew).toBe(true);
      expect(reactivated.player.isActive).toBe(true);
      expect(reactivated.player.pubgName).toBe('ReturnedName');
      expect(reactivated.player.displayName).toBe('老王');
    });
  });

  describe('MatchStore Review Focus #1: dedup lock, sentinels, retries, stale recovery', () => {
    it('deduplicates concurrent/repeat roster claims while allowing distinct rosters in the same match', () => {
      const db = createMemoryDb();
      const matches = new MatchStore(db);

      expect(matches.isMatchFullyDone('m1')).toBe(false);
      expect(matches.claimRosterMatch('m1', 'r1')).toBe(true);
      expect(matches.claimRosterMatch('m1', 'r1')).toBe(false);
      expect(matches.isMatchFullyDone('m1')).toBe(false);

      // Different roster in same match can be claimed independently
      expect(matches.claimRosterMatch('m1', 'r2')).toBe(true);
      expect(matches.claimRosterMatch('m1', 'r2')).toBe(false);

      matches.markPushed('m1', 'r1');
      expect(matches.claimRosterMatch('m1', 'r1')).toBe(false);
      expect(matches.isMatchFullyDone('m1')).toBe(false);

      matches.markPushed('m1', 'r2');
      expect(matches.isMatchFullyDone('m1')).toBe(true);
      expect(matches.claimRosterMatch('m1', 'r2')).toBe(false);
    });

    it('treats baselined and skipped sentinel rows as done and blocks roster claims', () => {
      const db = createMemoryDb();
      const matches = new MatchStore(db);

      expect(matches.baselineMatches(['m0', 'm0-b'])).toBe(2);
      expect(matches.baselineMatches(['m0'])).toBe(0);

      expect(matches.isMatchFullyDone('m0')).toBe(true);
      expect(matches.claimRosterMatch('m0', 'r1')).toBe(false);

      matches.markMatchSkipped('m-old', 'skipped_old');
      matches.markMatchSkipped('m-tdm', 'skipped_mode');

      expect(matches.isMatchFullyDone('m-old')).toBe(true);
      expect(matches.claimRosterMatch('m-old', 'r1')).toBe(false);
      expect(matches.isMatchFullyDone('m-tdm')).toBe(true);
      expect(matches.claimRosterMatch('m-tdm', 'r1')).toBe(false);
    });

    it('retries up to 3 attempts via retry_pending before transitioning to terminal failed', () => {
      const db = createMemoryDb();
      const matches = new MatchStore(db);

      // Attempt 1
      expect(matches.claimRosterMatch('m1', 'r1')).toBe(true);
      const fail1 = matches.markFailedAttempt('m1', 'r1', 'network timeout');
      expect(fail1).toEqual({ retryCount: 1, terminal: false });
      expect(matches.isMatchFullyDone('m1')).toBe(false);

      // Attempt 2
      expect(matches.claimRosterMatch('m1', 'r1')).toBe(true);
      const fail2 = matches.markFailedAttempt('m1', 'r1', 'HTTP 503');
      expect(fail2).toEqual({ retryCount: 2, terminal: false });
      expect(matches.isMatchFullyDone('m1')).toBe(false);

      // Attempt 3 -> terminal failed
      expect(matches.claimRosterMatch('m1', 'r1')).toBe(true);
      const fail3 = matches.markFailedAttempt('m1', 'r1', 'HTTP 500');
      expect(fail3).toEqual({ retryCount: 3, terminal: true });
      expect(matches.isMatchFullyDone('m1')).toBe(true);

      // Retries exhausted: re-claim must fail
      expect(matches.claimRosterMatch('m1', 'r1')).toBe(false);
    });

    it('recovers stale processing rows back to retry_pending including same-ms with olderThanMs=0', () => {
      let currentTimeMs = Date.parse('2026-12-12T05:00:00.000Z');
      const db = createMemoryDb();
      const matches = new MatchStore(db, () => currentTimeMs);

      expect(matches.claimRosterMatch('m-crash', 'r1')).toBe(true);
      expect(matches.claimRosterMatch('m-crash', 'r1')).toBe(false);

      // With olderThanMs = 60_000, fresh row is NOT recovered
      expect(matches.recoverStaleProcessing(60_000)).toBe(0);
      expect(matches.claimRosterMatch('m-crash', 'r1')).toBe(false);

      // Same-millisecond recovery when olderThanMs = 0
      expect(matches.recoverStaleProcessing(0)).toBe(1);
      expect(matches.isMatchFullyDone('m-crash')).toBe(false);
      expect(matches.claimRosterMatch('m-crash', 'r1')).toBe(true);

      // Advance clock past threshold -> recovered
      currentTimeMs += 60_000;
      expect(matches.recoverStaleProcessing(60_000)).toBe(1);
      expect(matches.claimRosterMatch('m-crash', 'r1')).toBe(true);
    });

    it('persists pause flag and tracks pushedCount and lastPollAt stats', () => {
      const db = createMemoryDb();
      const matches = new MatchStore(db);

      expect(matches.isAutoPushPaused()).toBe(false);
      matches.setAutoPushPaused(true);
      expect(matches.isAutoPushPaused()).toBe(true);
      matches.setAutoPushPaused(false);
      expect(matches.isAutoPushPaused()).toBe(false);

      expect(matches.getStats()).toEqual({ pushedCount: 0, lastPollAt: null });

      matches.baselineMatches(['m-base']);
      matches.markMatchSkipped('m-skip', 'skipped_mode');
      matches.claimRosterMatch('m-push-1', 'r1');
      matches.markPushed('m-push-1', 'r1');
      matches.claimRosterMatch('m-push-2', 'r1');
      matches.markPushed('m-push-2', 'r1');
      matches.setLastPollAt('2026-12-12T06:00:00.000Z');

      expect(matches.getStats()).toEqual({
        pushedCount: 2,
        lastPollAt: '2026-12-12T06:00:00.000Z',
      });
    });
  });

  describe('DailyStatsStore & getGamingDateKey', () => {
    function makeRecord(
      overrides: Partial<DailyMatchPlayerRecord> & Pick<DailyMatchPlayerRecord, 'matchId' | 'accountId'>,
    ): DailyMatchPlayerRecord {
      return {
        gamingDate: '2026-12-15',
        pubgName: 'Alice',
        displayName: '阿丽',
        rosterId: 'roster-1',
        rank: 2,
        totalTeams: 25,
        won: false,
        mapZh: '艾伦格',
        modeLabel: '经典四排 FPP',
        startedAtMs: Date.parse('2026-12-15T12:00:00.000Z'),
        finishedAtMs: Date.parse('2026-12-15T12:22:00.000Z'),
        durationSec: 1320,
        kills: 3,
        assists: 1,
        deaths: 1,
        dbnos: 2,
        damageDealt: 412.5,
        revives: 1,
        survivalTimeSec: 1200,
        headshotKills: 1,
        longestKill: 145.3,
        heals: 4,
        boosts: 5,
        healAmount: 185.6,
        throwablePickups: 6,
        throwablesUsed: 4,
        throwableDamage: 92.4,
        throwableKills: 1,
        friendlyFireDamage: 0,
        diedOutsideSafeZone: false,
        selfKilled: false,
        telemetryDegraded: false,
        ...overrides,
      };
    }

    it('rolls gaming date back to previous calendar day before 06:00 AM local time', () => {
      // 2026-12-15 21:30 Asia/Shanghai => 2026-12-15
      expect(getGamingDateKey(Date.parse('2026-12-15T13:30:00.000Z'), 'Asia/Shanghai')).toBe(
        '2026-12-15',
      );
      // 2026-12-16 01:45 Asia/Shanghai => still 2026-12-15 gaming day
      expect(getGamingDateKey(Date.parse('2026-12-15T17:45:00.000Z'), 'Asia/Shanghai')).toBe(
        '2026-12-15',
      );
      // 2026-12-16 05:59:59 Asia/Shanghai => still 2026-12-15 gaming day
      expect(getGamingDateKey(Date.parse('2026-12-15T21:59:59.000Z'), 'Asia/Shanghai')).toBe(
        '2026-12-15',
      );
      // 2026-12-16 06:00:00 Asia/Shanghai => rolls over to 2026-12-16
      expect(getGamingDateKey(Date.parse('2026-12-15T22:00:00.000Z'), 'Asia/Shanghai')).toBe(
        '2026-12-16',
      );
      // Month boundary rollback: 2026-03-01 02:00 Asia/Shanghai => 2026-02-28
      expect(getGamingDateKey(Date.parse('2026-02-28T18:00:00.000Z'), 'Asia/Shanghai')).toBe(
        '2026-02-28',
      );
    });

    it('upserts player match records idempotently and lists them ordered by finishedAtMs', () => {
      const db = createMemoryDb();
      const daily = new DailyStatsStore(db);

      const m2Finish = Date.parse('2026-12-15T13:10:00.000Z');
      const m1Finish = Date.parse('2026-12-15T12:20:00.000Z');

      daily.recordMatchPlayerStats([
        makeRecord({
          matchId: 'm-2',
          accountId: 'acc-bob',
          pubgName: 'Bob',
          displayName: null,
          won: true,
          rank: 1,
          deaths: 0,
          finishedAtMs: m2Finish,
          damageDealt: 580,
          healAmount: 120.5,
          throwablePickups: 8,
          throwablesUsed: 5,
          throwableDamage: 140,
          throwableKills: 2,
          diedOutsideSafeZone: true,
          selfKilled: false,
          telemetryDegraded: false,
        }),
        makeRecord({
          matchId: 'm-1',
          accountId: 'acc-alice',
          finishedAtMs: m1Finish,
        }),
      ]);

      // Upsert same (match_id, account_id) updates fields without creating duplicates
      daily.recordMatchPlayerStats([
        makeRecord({
          matchId: 'm-1',
          accountId: 'acc-alice',
          finishedAtMs: m1Finish,
          kills: 5,
          damageDealt: 600,
          telemetryDegraded: true,
        }),
      ]);

      // Record from another gaming day should not leak into 2026-12-15
      daily.recordMatchPlayerStats([
        makeRecord({
          matchId: 'm-other-day',
          accountId: 'acc-alice',
          gamingDate: '2026-12-14',
          finishedAtMs: Date.parse('2026-12-14T12:00:00.000Z'),
        }),
      ]);

      const rows = daily.listByGamingDate('2026-12-15');
      expect(rows).toHaveLength(2);
      expect(rows[0].matchId).toBe('m-1');
      expect(rows[0].kills).toBe(5);
      expect(rows[0].damageDealt).toBe(600);
      expect(rows[0].telemetryDegraded).toBe(true);
      expect(rows[1].matchId).toBe('m-2');
      expect(rows[1].won).toBe(true);
      expect(rows[1].deaths).toBe(0);
      expect(rows[1].diedOutsideSafeZone).toBe(true);
      expect(daily.getLatestFinishedAtMs('2026-12-15')).toBe(m2Finish);
      expect(daily.getLatestFinishedAtMs('2026-12-16')).toBeNull();
    });

    it('tracks unsummarized matches accurately across afternoon and evening sessions', () => {
      const db = createMemoryDb();
      const daily = new DailyStatsStore(db);

      expect(daily.hasUnsummarizedMatches('2026-12-15')).toBe(false);
      expect(daily.getLastSummarizedFinishedAtMs('2026-12-15')).toBeNull();

      // Afternoon session finishes
      const afternoonEnd = Date.parse('2026-12-15T07:30:00.000Z');
      daily.recordMatchPlayerStats([
        makeRecord({ matchId: 'm-aft', accountId: 'acc-alice', finishedAtMs: afternoonEnd }),
      ]);
      expect(daily.hasUnsummarizedMatches('2026-12-15')).toBe(true);

      // Summary sent for afternoon session
      daily.markDailySummarySent('2026-12-15', afternoonEnd);
      expect(daily.getLastSummarizedFinishedAtMs('2026-12-15')).toBe(afternoonEnd);
      expect(daily.hasUnsummarizedMatches('2026-12-15')).toBe(false);

      // Evening session adds a newer match on the same gaming day
      const eveningEnd = Date.parse('2026-12-15T14:15:00.000Z');
      daily.recordMatchPlayerStats([
        makeRecord({ matchId: 'm-eve', accountId: 'acc-alice', finishedAtMs: eveningEnd }),
      ]);
      expect(daily.hasUnsummarizedMatches('2026-12-15')).toBe(true);

      // Summary sent again with updated full-day watermark
      daily.markDailySummarySent('2026-12-15', eveningEnd);
      expect(daily.hasUnsummarizedMatches('2026-12-15')).toBe(false);
    });
  });

  describe('LlmSettingsStore', () => {
    it('returns null overrides and env defaults on a fresh database', () => {
      const db = createMemoryDb();
      const settings = new LlmSettingsStore(db);

      expect(settings.getScopeOverride()).toBeNull();
      expect(settings.getStyleOverride()).toBeNull();
      expect(settings.getEffectiveSettings({ scope: 'both', style: 'balanced' })).toEqual({
        scope: 'both',
        style: 'balanced',
        scopeSource: 'env',
        styleSource: 'env',
      });
    });

    it('persists hot-switched scope and style overrides in bot_meta across restarts without adding tables', () => {
      const dir = mkdtempSync(join(tmpdir(), 'kook-pubg-llm-settings-'));
      tempDirs.push(dir);
      const dbPath = join(dir, 'bot.sqlite');

      const db1 = openDatabase(dbPath);
      const tablesBefore = (
        db1
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
          .all() as Array<{ name: string }>
      ).map((row) => row.name);

      const settings1 = new LlmSettingsStore(db1);
      settings1.setScopeOverride('daily');
      expect(settings1.getEffectiveSettings({ scope: 'both', style: 'balanced' })).toEqual({
        scope: 'daily',
        style: 'balanced',
        scopeSource: 'override',
        styleSource: 'env',
      });

      settings1.setStyleOverride('roast');
      const tablesAfter = (
        db1
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
          .all() as Array<{ name: string }>
      ).map((row) => row.name);
      expect(tablesAfter).toEqual(tablesBefore);

      const scopeRow = db1
        .prepare("SELECT value FROM bot_meta WHERE key = 'llm_scope_override'")
        .get() as { value: string } | undefined;
      const styleRow = db1
        .prepare("SELECT value FROM bot_meta WHERE key = 'llm_style_override'")
        .get() as { value: string } | undefined;
      expect(scopeRow?.value).toBe('daily');
      expect(styleRow?.value).toBe('roast');
      db1.close();

      // Reopen DB to verify persistence across restarts
      const db2 = openDatabase(dbPath);
      openDbs.push(db2);
      const settings2 = new LlmSettingsStore(db2);
      expect(settings2.getScopeOverride()).toBe('daily');
      expect(settings2.getStyleOverride()).toBe('roast');
      expect(settings2.getEffectiveSettings({ scope: 'match', style: 'tactical' })).toEqual({
        scope: 'daily',
        style: 'roast',
        scopeSource: 'override',
        styleSource: 'override',
      });

      // Overwrite existing overrides
      settings2.setScopeOverride('match');
      settings2.setStyleOverride('tactical');
      expect(settings2.getEffectiveSettings({ scope: 'both', style: 'balanced' })).toEqual({
        scope: 'match',
        style: 'tactical',
        scopeSource: 'override',
        styleSource: 'override',
      });
    });

    it('safely ignores corrupted or unrecognized values stored in bot_meta', () => {
      const db = createMemoryDb();
      const settings = new LlmSettingsStore(db);

      db.prepare('INSERT INTO bot_meta (key, value) VALUES (?, ?)').run(
        'llm_scope_override',
        'weekly',
      );
      db.prepare('INSERT INTO bot_meta (key, value) VALUES (?, ?)').run(
        'llm_style_override',
        'corrupted-value',
      );

      expect(settings.getScopeOverride()).toBeNull();
      expect(settings.getStyleOverride()).toBeNull();
      expect(settings.getEffectiveSettings({ scope: 'daily', style: 'tactical' })).toEqual({
        scope: 'daily',
        style: 'tactical',
        scopeSource: 'env',
        styleSource: 'env',
      });
    });

    it('clears only LLM override keys and preserves unrelated bot_meta entries', () => {
      const db = createMemoryDb();
      const matches = new MatchStore(db);
      const settings = new LlmSettingsStore(db);

      matches.setAutoPushPaused(true);
      db.prepare('INSERT INTO bot_meta (key, value) VALUES (?, ?)').run(
        'initial_seed_completed',
        '1',
      );
      settings.setScopeOverride('daily');
      settings.setStyleOverride('roast');

      settings.clearOverrides();

      expect(settings.getScopeOverride()).toBeNull();
      expect(settings.getStyleOverride()).toBeNull();
      expect(settings.getEffectiveSettings({ scope: 'both', style: 'balanced' })).toEqual({
        scope: 'both',
        style: 'balanced',
        scopeSource: 'env',
        styleSource: 'env',
      });
      expect(matches.isAutoPushPaused()).toBe(true);
      const seedMeta = db
        .prepare("SELECT value FROM bot_meta WHERE key = 'initial_seed_completed'")
        .get() as { value: string } | undefined;
      expect(seedMeta?.value).toBe('1');
    });

    it('rejects invalid runtime values passed to setters without corrupting bot_meta', () => {
      const db = createMemoryDb();
      const settings = new LlmSettingsStore(db);

      expect(() => settings.setScopeOverride('invalid' as 'both')).toThrow(/Invalid LLM scope/);
      expect(() => settings.setStyleOverride('invalid' as 'balanced')).toThrow(
        /Invalid LLM style/,
      );
      expect(settings.getScopeOverride()).toBeNull();
      expect(settings.getStyleOverride()).toBeNull();
    });
  });
});
