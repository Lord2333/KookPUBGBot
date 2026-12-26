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

const CH_A = 'channel-alpha';
const CH_B = 'channel-beta';

function makeDailyRecord(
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
      const roster = new RosterStore(db, CH_A);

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
      const roster = new RosterStore(db, CH_A);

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
      const roster = new RosterStore(db, CH_A);
      const matches = new MatchStore(db, CH_A);

      const first = roster.syncDeclarativeModeA([
        { accountId: 'acc-alice', pubgName: 'Alice', displayName: '阿丽' },
        { accountId: 'acc-bob', pubgName: 'Bob' },
      ]);
      expect(first.added.map((p) => p.accountId)).toEqual(['acc-alice', 'acc-bob']);
      expect(first.deactivatedCount).toBe(0);
      expect(roster.listActive().map((p) => p.pubgName)).toEqual(['Alice', 'Bob']);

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

      expect(matches.isMatchFullyDone('match-history-1')).toBe(true);
      expect(matches.isMatchFullyDone('match-history-2')).toBe(true);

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
    it('seeds once on fresh DB, records channel_meta flag, and never resurrects deactivated players on restart', () => {
      const db = createMemoryDb();
      const roster = new RosterStore(db, CH_A);

      expect(roster.isInitialSeedCompleted()).toBe(false);

      const first = roster.seedOnceModeB([
        { accountId: 'acc-alice', pubgName: 'Alice' },
        { accountId: 'acc-bob', pubgName: 'Bob' },
      ]);

      expect(first.seeded).toBe(true);
      expect(first.added.map((p) => p.pubgName)).toEqual(['Alice', 'Bob']);
      expect(roster.isInitialSeedCompleted()).toBe(true);

      const metaRow = db
        .prepare("SELECT value FROM channel_meta WHERE channel_id = ? AND key = 'initial_seed_completed'")
        .get(CH_A) as { value: string } | undefined;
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
      const roster = new RosterStore(db, CH_A);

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

      const bind1 = roster.bindKookUser('acc-alice', 'kook-user-1');
      expect(bind1.ok).toBe(true);
      if (bind1.ok) {
        expect(bind1.player.kookUserId).toBe('kook-user-1');
      }
      expect(roster.findByKookUserId('kook-user-1')?.accountId).toBe('acc-alice');

      const bindSame = roster.bindKookUser('acc-alice', 'kook-user-1');
      expect(bindSame.ok).toBe(true);
      if (bindSame.ok) {
        expect(bindSame.player.accountId).toBe('acc-alice');
        expect(bindSame.player.kookUserId).toBe('kook-user-1');
      }

      const hijack = roster.bindKookUser('acc-alice', 'kook-user-2');
      expect(hijack).toEqual({
        ok: false,
        reason: 'already_claimed_by_other',
        claimedBy: 'kook-user-1',
      });

      const migrate = roster.bindKookUser('acc-bob', 'kook-user-1');
      expect(migrate.ok).toBe(true);
      if (migrate.ok) {
        expect(migrate.player.accountId).toBe('acc-bob');
        expect(migrate.player.kookUserId).toBe('kook-user-1');
      }
      expect(roster.findByAccountId('acc-alice')?.kookUserId).toBeNull();
      expect(roster.findByAccountId('acc-bob')?.kookUserId).toBe('kook-user-1');
      expect(roster.findByKookUserId('kook-user-1')?.accountId).toBe('acc-bob');

      expect(roster.unbindKookUser('kook-user-1')).toBe(true);
      expect(roster.unbindKookUser('kook-user-1')).toBe(false);
      expect(roster.findByKookUserId('kook-user-1')).toBeNull();
      expect(roster.findByAccountId('acc-bob')?.isActive).toBe(true);
      expect(roster.findByAccountId('acc-bob')?.kookUserId).toBeNull();
    });

    it('updates PUBG name and reactivates previously deactivated player on upsertPlayer', () => {
      const db = createMemoryDb();
      const roster = new RosterStore(db, CH_A);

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
      const matches = new MatchStore(db, CH_A);

      expect(matches.isMatchFullyDone('m1')).toBe(false);
      expect(matches.claimRosterMatch('m1', 'r1')).toBe(true);
      expect(matches.claimRosterMatch('m1', 'r1')).toBe(false);
      expect(matches.isMatchFullyDone('m1')).toBe(false);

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
      const matches = new MatchStore(db, CH_A);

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
      const matches = new MatchStore(db, CH_A);

      expect(matches.claimRosterMatch('m1', 'r1')).toBe(true);
      const fail1 = matches.markFailedAttempt('m1', 'r1', 'network timeout');
      expect(fail1).toEqual({ retryCount: 1, terminal: false });
      expect(matches.isMatchFullyDone('m1')).toBe(false);

      expect(matches.claimRosterMatch('m1', 'r1')).toBe(true);
      const fail2 = matches.markFailedAttempt('m1', 'r1', 'HTTP 503');
      expect(fail2).toEqual({ retryCount: 2, terminal: false });
      expect(matches.isMatchFullyDone('m1')).toBe(false);

      expect(matches.claimRosterMatch('m1', 'r1')).toBe(true);
      const fail3 = matches.markFailedAttempt('m1', 'r1', 'HTTP 500');
      expect(fail3).toEqual({ retryCount: 3, terminal: true });
      expect(matches.isMatchFullyDone('m1')).toBe(true);

      expect(matches.claimRosterMatch('m1', 'r1')).toBe(false);
    });

    it('recovers stale processing rows back to retry_pending including same-ms with olderThanMs=0', () => {
      let currentTimeMs = Date.parse('2026-12-12T05:00:00.000Z');
      const db = createMemoryDb();
      const matches = new MatchStore(db, CH_A, () => currentTimeMs);

      expect(matches.claimRosterMatch('m-crash', 'r1')).toBe(true);
      expect(matches.claimRosterMatch('m-crash', 'r1')).toBe(false);

      expect(matches.recoverStaleProcessing(60_000)).toBe(0);
      expect(matches.claimRosterMatch('m-crash', 'r1')).toBe(false);

      expect(matches.recoverStaleProcessing(0)).toBe(1);
      expect(matches.isMatchFullyDone('m-crash')).toBe(false);
      expect(matches.claimRosterMatch('m-crash', 'r1')).toBe(true);

      currentTimeMs += 60_000;
      expect(matches.recoverStaleProcessing(60_000)).toBe(1);
      expect(matches.claimRosterMatch('m-crash', 'r1')).toBe(true);
    });

    it('persists pause flag and tracks pushedCount and lastPollAt stats', () => {
      const db = createMemoryDb();
      const matches = new MatchStore(db, CH_A);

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

    it('delegates lastNotifiedVersion to global bot_meta shared across channels', () => {
      const db = createMemoryDb();
      const matchesA = new MatchStore(db, CH_A);
      const matchesB = new MatchStore(db, CH_B);

      expect(matchesA.getLastNotifiedVersion()).toBeNull();
      matchesA.setLastNotifiedVersion('1.2.3');
      expect(matchesB.getLastNotifiedVersion()).toBe('1.2.3');
    });
  });

  describe('DailyStatsStore & getGamingDateKey', () => {
    it('rolls gaming date back to previous calendar day before 06:00 AM local time', () => {
      expect(getGamingDateKey(Date.parse('2026-12-15T13:30:00.000Z'), 'Asia/Shanghai')).toBe(
        '2026-12-15',
      );
      expect(getGamingDateKey(Date.parse('2026-12-15T17:45:00.000Z'), 'Asia/Shanghai')).toBe(
        '2026-12-15',
      );
      expect(getGamingDateKey(Date.parse('2026-12-15T21:59:59.000Z'), 'Asia/Shanghai')).toBe(
        '2026-12-15',
      );
      expect(getGamingDateKey(Date.parse('2026-12-15T22:00:00.000Z'), 'Asia/Shanghai')).toBe(
        '2026-12-16',
      );
      expect(getGamingDateKey(Date.parse('2026-02-28T18:00:00.000Z'), 'Asia/Shanghai')).toBe(
        '2026-02-28',
      );
    });

    it('upserts player match records idempotently and lists them ordered by finishedAtMs', () => {
      const db = createMemoryDb();
      const daily = new DailyStatsStore(db, CH_A);

      const m2Finish = Date.parse('2026-12-15T13:10:00.000Z');
      const m1Finish = Date.parse('2026-12-15T12:20:00.000Z');

      daily.recordMatchPlayerStats([
        makeDailyRecord({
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
        makeDailyRecord({
          matchId: 'm-1',
          accountId: 'acc-alice',
          finishedAtMs: m1Finish,
        }),
      ]);

      daily.recordMatchPlayerStats([
        makeDailyRecord({
          matchId: 'm-1',
          accountId: 'acc-alice',
          finishedAtMs: m1Finish,
          kills: 5,
          damageDealt: 600,
          telemetryDegraded: true,
        }),
      ]);

      daily.recordMatchPlayerStats([
        makeDailyRecord({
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
      const daily = new DailyStatsStore(db, CH_A);

      expect(daily.hasUnsummarizedMatches('2026-12-15')).toBe(false);
      expect(daily.getLastSummarizedFinishedAtMs('2026-12-15')).toBeNull();

      const afternoonEnd = Date.parse('2026-12-15T07:30:00.000Z');
      daily.recordMatchPlayerStats([
        makeDailyRecord({ matchId: 'm-aft', accountId: 'acc-alice', finishedAtMs: afternoonEnd }),
      ]);
      expect(daily.hasUnsummarizedMatches('2026-12-15')).toBe(true);

      daily.markDailySummarySent('2026-12-15', afternoonEnd);
      expect(daily.getLastSummarizedFinishedAtMs('2026-12-15')).toBe(afternoonEnd);
      expect(daily.hasUnsummarizedMatches('2026-12-15')).toBe(false);

      const eveningEnd = Date.parse('2026-12-15T14:15:00.000Z');
      daily.recordMatchPlayerStats([
        makeDailyRecord({ matchId: 'm-eve', accountId: 'acc-alice', finishedAtMs: eveningEnd }),
      ]);
      expect(daily.hasUnsummarizedMatches('2026-12-15')).toBe(true);

      daily.markDailySummarySent('2026-12-15', eveningEnd);
      expect(daily.hasUnsummarizedMatches('2026-12-15')).toBe(false);
    });
  });

  describe('LlmSettingsStore', () => {
    it('returns null overrides and env defaults on a fresh database', () => {
      const db = createMemoryDb();
      const settings = new LlmSettingsStore(db, CH_A);

      expect(settings.getScopeOverride()).toBeNull();
      expect(settings.getStyleOverride()).toBeNull();
      expect(settings.getEffectiveSettings({ scope: 'both', style: 'balanced' })).toEqual({
        scope: 'both',
        style: 'balanced',
        scopeSource: 'env',
        styleSource: 'env',
      });
    });

    it('persists hot-switched scope and style overrides in channel_meta across restarts without adding tables', () => {
      const dir = mkdtempSync(join(tmpdir(), 'kook-pubg-llm-settings-'));
      tempDirs.push(dir);
      const dbPath = join(dir, 'bot.sqlite');

      const db1 = openDatabase(dbPath);
      const tablesBefore = (
        db1
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
          .all() as Array<{ name: string }>
      ).map((row) => row.name);

      const settings1 = new LlmSettingsStore(db1, CH_A);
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
        .prepare("SELECT value FROM channel_meta WHERE channel_id = ? AND key = 'llm_scope_override'")
        .get(CH_A) as { value: string } | undefined;
      const styleRow = db1
        .prepare("SELECT value FROM channel_meta WHERE channel_id = ? AND key = 'llm_style_override'")
        .get(CH_A) as { value: string } | undefined;
      expect(scopeRow?.value).toBe('daily');
      expect(styleRow?.value).toBe('roast');
      db1.close();

      const db2 = openDatabase(dbPath);
      openDbs.push(db2);
      const settings2 = new LlmSettingsStore(db2, CH_A);
      expect(settings2.getScopeOverride()).toBe('daily');
      expect(settings2.getStyleOverride()).toBe('roast');
      expect(settings2.getEffectiveSettings({ scope: 'match', style: 'tactical' })).toEqual({
        scope: 'daily',
        style: 'roast',
        scopeSource: 'override',
        styleSource: 'override',
      });

      settings2.setScopeOverride('match');
      settings2.setStyleOverride('tactical');
      expect(settings2.getEffectiveSettings({ scope: 'both', style: 'balanced' })).toEqual({
        scope: 'match',
        style: 'tactical',
        scopeSource: 'override',
        styleSource: 'override',
      });
    });

    it('safely ignores corrupted or unrecognized values stored in channel_meta', () => {
      const db = createMemoryDb();
      const settings = new LlmSettingsStore(db, CH_A);

      db.prepare('INSERT INTO channel_meta (channel_id, key, value) VALUES (?, ?, ?)').run(
        CH_A,
        'llm_scope_override',
        'weekly',
      );
      db.prepare('INSERT INTO channel_meta (channel_id, key, value) VALUES (?, ?, ?)').run(
        CH_A,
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

    it('clears only LLM override keys for this channel and preserves unrelated channel_meta entries', () => {
      const db = createMemoryDb();
      const matches = new MatchStore(db, CH_A);
      const settings = new LlmSettingsStore(db, CH_A);

      matches.setAutoPushPaused(true);
      db.prepare('INSERT INTO channel_meta (channel_id, key, value) VALUES (?, ?, ?)').run(
        CH_A,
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
        .prepare("SELECT value FROM channel_meta WHERE channel_id = ? AND key = 'initial_seed_completed'")
        .get(CH_A) as { value: string } | undefined;
      expect(seedMeta?.value).toBe('1');
    });

    it('rejects invalid runtime values passed to setters without corrupting channel_meta', () => {
      const db = createMemoryDb();
      const settings = new LlmSettingsStore(db, CH_A);

      expect(() => settings.setScopeOverride('invalid' as 'both')).toThrow(/Invalid LLM scope/);
      expect(() => settings.setStyleOverride('invalid' as 'balanced')).toThrow(
        /Invalid LLM style/,
      );
      expect(settings.getScopeOverride()).toBeNull();
      expect(settings.getStyleOverride()).toBeNull();
    });
  });

  describe('Cross-channel isolation (RF-3)', () => {
    it('isolates players, KOOK 1:1 bindings, Mode A sync, Mode B seed flags, matches, daily stats, and LLM overrides', () => {
      const db = createMemoryDb();
      const rosterA = new RosterStore(db, CH_A);
      const rosterB = new RosterStore(db, CH_B);
      const matchA = new MatchStore(db, CH_A);
      const matchB = new MatchStore(db, CH_B);
      const dailyA = new DailyStatsStore(db, CH_A);
      const dailyB = new DailyStatsStore(db, CH_B);
      const llmA = new LlmSettingsStore(db, CH_A);
      const llmB = new LlmSettingsStore(db, CH_B);

      // Same accountId & same KOOK user can coexist and bind independently in chA & chB
      rosterA.upsertPlayer({ accountId: 'acc-alice', pubgName: 'Alice', displayName: 'A阿丽' });
      rosterB.upsertPlayer({ accountId: 'acc-alice', pubgName: 'Alice', displayName: 'B丽姐' });
      rosterB.upsertPlayer({ accountId: 'acc-bob', pubgName: 'Bob' });

      expect(rosterA.bindKookUser('acc-alice', 'kook-shared').ok).toBe(true);
      expect(rosterB.bindKookUser('acc-alice', 'kook-shared').ok).toBe(true);
      expect(rosterA.findByKookUserId('kook-shared')?.displayName).toBe('A阿丽');
      expect(rosterB.findByKookUserId('kook-shared')?.displayName).toBe('B丽姐');

      // Mode A sync in chA must NOT deactivate players in chB
      const syncA = rosterA.syncDeclarativeModeA([
        { accountId: 'acc-charlie', pubgName: 'Charlie' },
      ]);
      expect(syncA.deactivatedCount).toBe(1);
      expect(rosterA.listActive().map((p) => p.accountId)).toEqual(['acc-charlie']);
      expect(rosterB.listActive().map((p) => p.accountId)).toEqual(['acc-alice', 'acc-bob']);

      // Mode B seed flag is independent per channel
      expect(rosterA.seedOnceModeB([]).seeded).toBe(true);
      expect(rosterA.isInitialSeedCompleted()).toBe(true);
      expect(rosterB.isInitialSeedCompleted()).toBe(false);

      // Unbinding in chA must not affect chB
      expect(rosterB.findByKookUserId('kook-shared')?.accountId).toBe('acc-alice');
      expect(rosterA.unbindKookUser('kook-shared')).toBe(true);
      expect(rosterB.findByKookUserId('kook-shared')?.accountId).toBe('acc-alice');

      // Same matchId independently baselined / pushed / paused / recovered
      expect(matchA.baselineMatches(['shared-match'])).toBe(1);
      expect(matchA.isMatchFullyDone('shared-match')).toBe(true);
      expect(matchB.isMatchFullyDone('shared-match')).toBe(false);
      expect(matchB.claimRosterMatch('shared-match', 'roster-1')).toBe(true);
      matchB.markPushed('shared-match', 'roster-1');
      expect(matchB.getStats().pushedCount).toBe(1);
      expect(matchA.getStats().pushedCount).toBe(0);

      matchA.setAutoPushPaused(true);
      expect(matchA.isAutoPushPaused()).toBe(true);
      expect(matchB.isAutoPushPaused()).toBe(false);

      // Daily stats & watermarks isolated
      dailyA.recordMatchPlayerStats([
        makeDailyRecord({ matchId: 'shared-match', accountId: 'acc-alice', displayName: 'A阿丽', kills: 2 }),
      ]);
      dailyB.recordMatchPlayerStats([
        makeDailyRecord({ matchId: 'shared-match', accountId: 'acc-alice', displayName: 'B丽姐', kills: 9 }),
      ]);
      expect(dailyA.listByGamingDate('2026-12-15')[0]).toMatchObject({ displayName: 'A阿丽', kills: 2 });
      expect(dailyB.listByGamingDate('2026-12-15')[0]).toMatchObject({ displayName: 'B丽姐', kills: 9 });
      dailyA.markDailySummarySent('2026-12-15', Date.parse('2026-12-15T12:22:00.000Z'));
      expect(dailyA.hasUnsummarizedMatches('2026-12-15')).toBe(false);
      expect(dailyB.hasUnsummarizedMatches('2026-12-15')).toBe(true);

      // LLM overrides isolated
      llmA.setScopeOverride('daily');
      llmA.setStyleOverride('roast');
      llmB.setScopeOverride('match');
      expect(llmA.getEffectiveSettings({ scope: 'both', style: 'balanced' })).toMatchObject({
        scope: 'daily',
        style: 'roast',
      });
      expect(llmB.getEffectiveSettings({ scope: 'both', style: 'balanced' })).toMatchObject({
        scope: 'match',
        style: 'balanced',
      });
      llmA.clearOverrides();
      expect(llmB.getScopeOverride()).toBe('match');

      // Empty channelId must fail fast across all 4 stores
      expect(() => new RosterStore(db, '  ')).toThrow(/channelId/);
      expect(() => new MatchStore(db, '')).toThrow(/channelId/);
      expect(() => new DailyStatsStore(db, '')).toThrow(/channelId/);
      expect(() => new LlmSettingsStore(db, '  ')).toThrow(/channelId/);
    });
  });

  describe('MatchStore & DailyStatsStore v3 retention and monthly helpers', () => {
    it('clears old terminal errors and batch-purges old terminal matches while protecting processing/retry_pending', () => {
      const db = createMemoryDb();
      const insert = db.prepare(
        `INSERT INTO processed_matches (channel_id, match_id, roster_id, status, retry_count, last_error, updated_at)
         VALUES (?, ?, ?, ?, 0, ?, ?)`,
      );
      insert.run(CH_A, 'm-p', 'r1', 'pushed', 'err-p', '2026-12-01T00:00:00.000Z');
      insert.run(CH_A, 'm-f', 'r1', 'failed', 'err-f', '2026-12-01T00:00:00.000Z');
      insert.run(CH_A, 'm-b', '*', 'baselined', null, '2026-12-01T00:00:00.000Z');
      insert.run(CH_B, 'm-so', '*', 'skipped_old', 'err-so', '2026-12-01T00:00:00.000Z');
      insert.run(CH_B, 'm-sm', '*', 'skipped_mode', null, '2026-12-01T00:00:00.000Z');
      insert.run(CH_A, 'm-proc', 'r1', 'processing', 'keep-proc', '2026-12-01T00:00:00.000Z');
      insert.run(CH_A, 'm-retry', 'r1', 'retry_pending', 'keep-retry', '2026-12-01T00:00:00.000Z');
      insert.run(CH_A, 'm-new', 'r1', 'failed', 'keep-new', '2026-12-19T00:00:00.000Z');

      expect(MatchStore.clearOldTerminalErrorsGlobal(db, '2026-12-18T00:00:00.000Z')).toBe(3);
      const errNew = db
        .prepare("SELECT last_error FROM processed_matches WHERE match_id = 'm-new'")
        .get() as { last_error: string | null };
      const errProc = db
        .prepare("SELECT last_error FROM processed_matches WHERE match_id = 'm-proc'")
        .get() as { last_error: string | null };
      const errF = db
        .prepare("SELECT last_error FROM processed_matches WHERE match_id = 'm-f'")
        .get() as { last_error: string | null };
      expect(errNew.last_error).toBe('keep-new');
      expect(errProc.last_error).toBe('keep-proc');
      expect(errF.last_error).toBeNull();

      expect(MatchStore.purgeOldTerminalMatchesGlobal(db, '2026-12-05T00:00:00.000Z', 2)).toBe(5);
      const left = db
        .prepare('SELECT match_id FROM processed_matches ORDER BY match_id ASC')
        .all() as Array<{ match_id: string }>;
      expect(left.map((r) => r.match_id)).toEqual(['m-new', 'm-proc', 'm-retry']);
    });

    it('round-trips all 21 new optional DailyMatchPlayerRecord columns with defaults and explicit values', () => {
      const db = createMemoryDb();
      const daily = new DailyStatsStore(db, CH_A);
      const breakdownJson = JSON.stringify({
        throwableKills: { '破片手雷': 2 },
        meleeKills: { '十字弩': 1 },
        vehicleKills: { impact: 1, explosion: 1 },
        moments: [{ category: 'melee', weaponLabel: '十字弩', kills: 1, damage: 100, isWinMatch: true }],
      });

      daily.recordMatchPlayerStats([
        makeDailyRecord({
          matchId: 'm-defaults',
          accountId: 'acc-1',
          gamingDate: '2026-11-02',
          finishedAtMs: Date.parse('2026-11-02T10:00:00.000Z'),
        }),
        makeDailyRecord({
          matchId: 'm-full',
          accountId: 'acc-2',
          gamingDate: '2026-11-15',
          finishedAtMs: Date.parse('2026-11-15T10:00:00.000Z'),
          weaponsAcquired: 6,
          walkDistance: 1234.5,
          rideDistance: 3456.7,
          swimDistance: 12.3,
          roadKills: 1,
          vehicleDestroys: 2,
          meleeKills: 1,
          meleeDamage: 65,
          crossbowKills: 1,
          crossbowDamage: 105,
          vehicleImpactKills: 1,
          vehicleImpactDamage: 120,
          vehicleExplosionKills: 1,
          vehicleExplosionDamage: 180,
          medPickups: 5,
          boostPickups: 7,
          smokePickups: 3,
          lv3GearPickups: 2,
          endgameThrowablesUsed: 4,
          nearestTeammateAtDeathM: 88.4,
          nonGunBreakdownJson: breakdownJson,
        }),
      ]);

      const novRows = daily.listByMonth('2026-11');
      expect(novRows).toHaveLength(2);
      expect(novRows[0]).toMatchObject({
        matchId: 'm-defaults',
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
      });
      expect(novRows[1]).toMatchObject({
        matchId: 'm-full',
        weaponsAcquired: 6,
        walkDistance: 1234.5,
        rideDistance: 3456.7,
        swimDistance: 12.3,
        roadKills: 1,
        vehicleDestroys: 2,
        meleeKills: 1,
        meleeDamage: 65,
        crossbowKills: 1,
        crossbowDamage: 105,
        vehicleImpactKills: 1,
        vehicleImpactDamage: 120,
        vehicleExplosionKills: 1,
        vehicleExplosionDamage: 180,
        medPickups: 5,
        boostPickups: 7,
        smokePickups: 3,
        lv3GearPickups: 2,
        endgameThrowablesUsed: 4,
        nearestTeammateAtDeathM: 88.4,
        nonGunBreakdownJson: breakdownJson,
      });
    });

    it('supports listByMonth, monthly_summary_sent meta, and all global retention helper queries/deletes', () => {
      const db = createMemoryDb();
      const dailyA = new DailyStatsStore(db, CH_A);
      const dailyB = new DailyStatsStore(db, CH_B);

      dailyA.recordMatchPlayerStats([
        makeDailyRecord({ matchId: 'm-oct-1', accountId: 'acc-1', gamingDate: '2026-10-01', finishedAtMs: 100 }),
        makeDailyRecord({ matchId: 'm-oct-2', accountId: 'acc-1', gamingDate: '2026-10-15', finishedAtMs: 200 }),
        makeDailyRecord({ matchId: 'm-oct-3', accountId: 'acc-1', gamingDate: '2026-10-31', finishedAtMs: 300 }),
        makeDailyRecord({ matchId: 'm-nov-1', accountId: 'acc-1', gamingDate: '2026-11-01', finishedAtMs: 400 }),
      ]);
      dailyB.markDailySummarySent('2026-09-10', 1000);
      dailyB.markDailySummarySent('2026-10-10', 2000);

      expect(dailyA.getMonthlySummarySent('2026-10')).toBeNull();
      dailyA.markMonthlySummarySent('2026-10', '2026-11-01T02:00:00.000Z');
      dailyA.markMonthlySummarySent('2024-09', '2024-10-01T02:00:00.000Z');
      expect(dailyA.getMonthlySummarySent('2026-10')).toBe('2026-11-01T02:00:00.000Z');
      expect(dailyB.getMonthlySummarySent('2026-10')).toBeNull();

      expect(DailyStatsStore.listDistinctChannelMonthsGlobal(db)).toEqual([
        { channelId: CH_A, yearMonth: '2026-10' },
        { channelId: CH_A, yearMonth: '2026-11' },
      ]);
      expect(DailyStatsStore.listDistinctDailyMetaChannelMonthsGlobal(db)).toEqual([
        { channelId: CH_B, yearMonth: '2026-09' },
        { channelId: CH_B, yearMonth: '2026-10' },
      ]);
      expect(DailyStatsStore.listDistinctMonthlySentChannelsGlobal(db)).toEqual([CH_A]);
      expect(DailyStatsStore.hasMonthlySummarySentGlobal(db, CH_A, '2026-10')).toBe(true);
      expect(DailyStatsStore.hasMonthlySummarySentGlobal(db, CH_A, '2026-11')).toBe(false);

      expect(DailyStatsStore.deleteChannelMonthBatchGlobal(db, CH_A, '2026-10', 2)).toBe(2);
      expect(dailyA.listByMonth('2026-10')).toHaveLength(1);
      expect(DailyStatsStore.deleteChannelMonthBatchGlobal(db, CH_A, '2026-10', 2)).toBe(1);
      expect(dailyA.listByMonth('2026-10')).toHaveLength(0);
      expect(dailyA.listByMonth('2026-11')).toHaveLength(1);

      expect(DailyStatsStore.deleteDailySummaryMetaByMonthGlobal(db, CH_B, '2026-09')).toBe(1);
      expect(dailyB.getLastSummarizedFinishedAtMs('2026-09-10')).toBeNull();
      expect(dailyB.getLastSummarizedFinishedAtMs('2026-10-10')).toBe(2000);

      expect(DailyStatsStore.deleteExpiredMonthlySentMetaGlobal(db, CH_A, '2024-11')).toBe(1);
      expect(dailyA.getMonthlySummarySent('2024-09')).toBeNull();
      expect(dailyA.getMonthlySummarySent('2026-10')).toBe('2026-11-01T02:00:00.000Z');
    });
  });

  describe('RosterStore v4 auto_watch and temp_watch polling semantics', () => {
    it('supports listActiveForPolling, setAutoWatch, activateTempWatch, counts, getByKookUserId, and unbindByKookUserId', () => {
      const db = createMemoryDb();
      const roster = new RosterStore(db, CH_A);
      const nowMs = Date.parse('2026-12-26T10:00:00.000Z');

      const p1 = roster.upsertPlayer({ accountId: 'acc-1', pubgName: 'Permanent' });
      const p2 = roster.upsertPlayer({ accountId: 'acc-2', pubgName: 'SelfOnly', autoWatch: false });
      const p3 = roster.upsertPlayer({
        accountId: 'acc-3',
        pubgName: 'TempActive',
        autoWatch: false,
        tempWatchExpiresAtMs: nowMs + 10 * 60_000,
      });
      const p4 = roster.upsertPlayer({
        accountId: 'acc-4',
        pubgName: 'TempExpired',
        autoWatch: false,
        tempWatchExpiresAtMs: nowMs - 1,
      });
      expect(p1.player.autoWatch).toBe(true);
      expect(p2.player.autoWatch).toBe(false);
      expect(p3.player.tempWatchExpiresAtMs).toBe(nowMs + 10 * 60_000);
      expect(p4.player.autoWatch).toBe(false);

      expect(roster.countAutoWatch()).toBe(1);
      expect(roster.countActiveTempWatch(nowMs)).toBe(1);
      expect(roster.listActiveForPolling(nowMs).map((p) => p.accountId)).toEqual(['acc-1', 'acc-3']);

      // Activate temp watch for p2, promote p3 to auto_watch
      expect(roster.activateTempWatch('acc-2', nowMs + 26 * 60_000)).toBe(true);
      expect(roster.setAutoWatch('acc-3', true)).toBe(true);
      expect(roster.countAutoWatch()).toBe(2);
      expect(roster.countActiveTempWatch(nowMs)).toBe(1);
      expect(roster.listActiveForPolling(nowMs).map((p) => p.accountId)).toEqual([
        'acc-1',
        'acc-2',
        'acc-3',
      ]);

      // After 26 min, acc-2 temp watch expires
      expect(roster.listActiveForPolling(nowMs + 26 * 60_000).map((p) => p.accountId)).toEqual([
        'acc-1',
        'acc-3',
      ]);
      expect(roster.countActiveTempWatch(nowMs + 26 * 60_000)).toBe(0);

      // getByKookUserId / unbindByKookUserId aliases
      expect(roster.bindKookUser('acc-2', 'kook-222').ok).toBe(true);
      expect(roster.getByKookUserId('kook-222')?.accountId).toBe('acc-2');
      expect(roster.unbindByKookUserId('kook-222')).toBe(true);
      expect(roster.getByKookUserId('kook-222')).toBeNull();
    });
  });
});

