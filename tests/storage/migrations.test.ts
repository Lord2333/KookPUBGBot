import { existsSync, readdirSync, statSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDatabase, SCHEMA_VERSION } from '../../src/storage/db.js';
import { GlobalMetaStore } from '../../src/storage/global-meta-store.js';
import {
  MIGRATED_FROM_V1_AT_KEY,
  MIGRATED_LEGACY_CHANNEL_ID_KEY,
  V2_SCHEMA_SQL,
  runMigrations,
} from '../../src/storage/migrations.js';

const EXPECTED_V4_TABLES = [
  'admin_audit_logs',
  'bot_invite_links',
  'bot_meta',
  'broadcast_deliveries',
  'broadcast_jobs',
  'channel_meta',
  'channel_players',
  'channels',
  'daily_match_stats',
  'daily_summary_pushes',
  'guild_blacklist',
  'guilds',
  'invite_codes',
  'match_report_cache',
  'processed_matches',
  'shared_pubg_keys',
  'system_settings',
  'user_bindings',
];

const EXPECTED_V4_CHANNELS_NEW_COLS: Array<{ name: string; type: string; notnull: number; dflt_value: string | null }> = [
  { name: 'tier', type: 'TEXT', notnull: 1, dflt_value: "'byok_standard'" },
  { name: 'size_tier', type: 'TEXT', notnull: 1, dflt_value: "'small'" },
  { name: 'max_auto_watch', type: 'INTEGER', notnull: 1, dflt_value: '10' },
  { name: 'use_shared_pubg_pool', type: 'INTEGER', notnull: 1, dflt_value: '0' },
  { name: 'shared_pubg_key_id', type: 'TEXT', notnull: 0, dflt_value: null },
  { name: 'allow_private_llm_url', type: 'INTEGER', notnull: 1, dflt_value: '0' },
  { name: 'daily_msg_cap', type: 'INTEGER', notnull: 1, dflt_value: '400' },
  { name: 'hibernated_at', type: 'TEXT', notnull: 0, dflt_value: null },
  { name: 'last_match_at', type: 'TEXT', notnull: 0, dflt_value: null },
  { name: 'last_command_at', type: 'TEXT', notnull: 0, dflt_value: null },
];

const EXPECTED_V4_PLAYER_NEW_COLS: Array<{ name: string; type: string; notnull: number; dflt_value: string | null }> = [
  { name: 'auto_watch', type: 'INTEGER', notnull: 1, dflt_value: '1' },
  { name: 'temp_watch_expires_at_ms', type: 'INTEGER', notnull: 0, dflt_value: null },
];

const EXPECTED_V4_INVITE_NEW_COLS: Array<{ name: string; type: string; notnull: number; dflt_value: string | null }> = [
  { name: 'tier', type: 'TEXT', notnull: 1, dflt_value: "'shared_trial'" },
  { name: 'source', type: 'TEXT', notnull: 1, dflt_value: "'manual'" },
  { name: 'bound_guild_id', type: 'TEXT', notnull: 0, dflt_value: null },
  { name: 'issued_for_owner_id', type: 'TEXT', notnull: 0, dflt_value: null },
];

const EXPECTED_V3_NEW_DAILY_COLS: Array<{ name: string; type: string; notnull: number; dflt_value: string | null }> = [
  { name: 'weapons_acquired', type: 'INTEGER', notnull: 1, dflt_value: '0' },
  { name: 'walk_distance', type: 'REAL', notnull: 1, dflt_value: '0' },
  { name: 'ride_distance', type: 'REAL', notnull: 1, dflt_value: '0' },
  { name: 'swim_distance', type: 'REAL', notnull: 1, dflt_value: '0' },
  { name: 'road_kills', type: 'INTEGER', notnull: 1, dflt_value: '0' },
  { name: 'vehicle_destroys', type: 'INTEGER', notnull: 1, dflt_value: '0' },
  { name: 'melee_kills', type: 'INTEGER', notnull: 1, dflt_value: '0' },
  { name: 'melee_damage', type: 'REAL', notnull: 1, dflt_value: '0' },
  { name: 'crossbow_kills', type: 'INTEGER', notnull: 1, dflt_value: '0' },
  { name: 'crossbow_damage', type: 'REAL', notnull: 1, dflt_value: '0' },
  { name: 'vehicle_impact_kills', type: 'INTEGER', notnull: 1, dflt_value: '0' },
  { name: 'vehicle_impact_damage', type: 'REAL', notnull: 1, dflt_value: '0' },
  { name: 'vehicle_explosion_kills', type: 'INTEGER', notnull: 1, dflt_value: '0' },
  { name: 'vehicle_explosion_damage', type: 'REAL', notnull: 1, dflt_value: '0' },
  { name: 'med_pickups', type: 'INTEGER', notnull: 1, dflt_value: '0' },
  { name: 'boost_pickups', type: 'INTEGER', notnull: 1, dflt_value: '0' },
  { name: 'smoke_pickups', type: 'INTEGER', notnull: 1, dflt_value: '0' },
  { name: 'lv3_gear_pickups', type: 'INTEGER', notnull: 1, dflt_value: '0' },
  { name: 'endgame_throwables_used', type: 'INTEGER', notnull: 1, dflt_value: '0' },
  { name: 'nearest_teammate_at_death_m', type: 'REAL', notnull: 0, dflt_value: null },
  { name: 'non_gun_breakdown_json', type: 'TEXT', notnull: 0, dflt_value: null },
];

const V1_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS players (
  account_id TEXT PRIMARY KEY,
  pubg_name TEXT NOT NULL,
  platform TEXT NOT NULL DEFAULT 'steam',
  display_name TEXT,
  kook_user_id TEXT UNIQUE,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_players_pubg_name_platform
  ON players (pubg_name COLLATE NOCASE, platform);

CREATE TABLE IF NOT EXISTS processed_matches (
  match_id TEXT NOT NULL,
  roster_id TEXT NOT NULL,
  status TEXT NOT NULL,
  retry_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (match_id, roster_id)
);
CREATE INDEX IF NOT EXISTS idx_processed_matches_status
  ON processed_matches (status);

CREATE TABLE IF NOT EXISTS bot_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS daily_match_stats (
  match_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  gaming_date TEXT NOT NULL,
  pubg_name TEXT NOT NULL,
  display_name TEXT,
  roster_id TEXT NOT NULL,
  rank INTEGER NOT NULL,
  total_teams INTEGER NOT NULL,
  won INTEGER NOT NULL DEFAULT 0,
  map_zh TEXT NOT NULL,
  mode_label TEXT NOT NULL,
  started_at_ms INTEGER NOT NULL,
  finished_at_ms INTEGER NOT NULL,
  duration_sec INTEGER NOT NULL,
  kills INTEGER NOT NULL DEFAULT 0,
  assists INTEGER NOT NULL DEFAULT 0,
  deaths INTEGER NOT NULL DEFAULT 1,
  dbnos INTEGER NOT NULL DEFAULT 0,
  damage_dealt REAL NOT NULL DEFAULT 0,
  revives INTEGER NOT NULL DEFAULT 0,
  survival_time_sec INTEGER NOT NULL DEFAULT 0,
  headshot_kills INTEGER NOT NULL DEFAULT 0,
  longest_kill REAL NOT NULL DEFAULT 0,
  heals INTEGER NOT NULL DEFAULT 0,
  boosts INTEGER NOT NULL DEFAULT 0,
  heal_amount REAL NOT NULL DEFAULT 0,
  throwable_pickups INTEGER NOT NULL DEFAULT 0,
  throwables_used INTEGER NOT NULL DEFAULT 0,
  throwable_damage REAL NOT NULL DEFAULT 0,
  throwable_kills INTEGER NOT NULL DEFAULT 0,
  friendly_fire_damage REAL NOT NULL DEFAULT 0,
  died_outside_safe_zone INTEGER NOT NULL DEFAULT 0,
  self_killed INTEGER NOT NULL DEFAULT 0,
  telemetry_degraded INTEGER NOT NULL DEFAULT 0,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (match_id, account_id)
);
CREATE INDEX IF NOT EXISTS idx_daily_match_stats_gaming_date
  ON daily_match_stats (gaming_date, finished_at_ms);
`;

function createV1DatabaseFile(dbPath: string, seedFn?: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(V1_SCHEMA_SQL);
  seedFn?.(db);
  db.close();
}

function listTables(db: DatabaseSync): string[] {
  return (
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as Array<{ name: string }>
  ).map((r) => r.name);
}

function createV2DatabaseFile(dbPath: string, seedFn?: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(V2_SCHEMA_SQL);
  db.exec('PRAGMA user_version = 2;');
  seedFn?.(db);
  db.close();
}

function createV3DatabaseFile(dbPath: string, seedFn?: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(V2_SCHEMA_SQL);
  for (const col of EXPECTED_V3_NEW_DAILY_COLS) {
    const def = `${col.type}${col.notnull ? ' NOT NULL' : ''}${col.dflt_value !== null ? ` DEFAULT ${col.dflt_value}` : ''}`;
    db.exec(`ALTER TABLE daily_match_stats ADD COLUMN ${col.name} ${def};`);
  }
  db.exec('ALTER TABLE channels ADD COLUMN monthly_summary_enabled INTEGER NOT NULL DEFAULT 1;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS match_report_cache (
      channel_id TEXT NOT NULL,
      match_id TEXT NOT NULL,
      roster_id TEXT NOT NULL,
      view_model_json TEXT NOT NULL,
      finished_at_ms INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      PRIMARY KEY (channel_id, match_id, roster_id)
    );
    CREATE INDEX IF NOT EXISTS idx_match_report_cache_expires_at
      ON match_report_cache (expires_at);
    CREATE INDEX IF NOT EXISTS idx_processed_matches_updated_at
      ON processed_matches (updated_at);
  `);
  db.exec('PRAGMA user_version = 3;');
  seedFn?.(db);
  db.close();
}

describe('SQLite v1 -> v2 -> v3 -> v4 schema migrations (RF-1)', () => {
  const openDbs: DatabaseSync[] = [];
  const tempDirs: string[] = [];

  function makeTempDir(prefix = 'kook-pubg-mig-'): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (openDbs.length > 0) {
      const db = openDbs.pop()!;
      if (db.isOpen) {
        db.close();
      }
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('initializes fresh blank DB with all 18 v4 tables, 57 daily_match_stats columns, new v4 columns, indexes, and PRAGMA user_version = 4', () => {
    const db = openDatabase(':memory:');
    openDbs.push(db);

    const version = Number(
      (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
    );
    expect(version).toBe(SCHEMA_VERSION);
    expect(version).toBe(4);

    expect(listTables(db)).toEqual(EXPECTED_V4_TABLES);
    expect(EXPECTED_V4_TABLES).toHaveLength(18);

    const dailyCols = db.prepare('PRAGMA table_info(daily_match_stats)').all() as Array<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
    }>;
    expect(dailyCols).toHaveLength(57);
    expect(dailyCols[0]?.name).toBe('channel_id');
    for (const expectedCol of EXPECTED_V3_NEW_DAILY_COLS) {
      const actual = dailyCols.find((c) => c.name === expectedCol.name);
      expect(actual, `column ${expectedCol.name} should exist`).toBeDefined();
      expect(actual?.type).toBe(expectedCol.type);
      expect(actual?.notnull).toBe(expectedCol.notnull);
      expect(actual?.dflt_value).toBe(expectedCol.dflt_value);
    }

    const channelCols = db.prepare('PRAGMA table_info(channels)').all() as Array<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
    }>;
    const monthlyCol = channelCols.find((c) => c.name === 'monthly_summary_enabled');
    expect(monthlyCol).toMatchObject({
      name: 'monthly_summary_enabled',
      type: 'INTEGER',
      notnull: 1,
      dflt_value: '1',
    });
    for (const expectedCol of EXPECTED_V4_CHANNELS_NEW_COLS) {
      const actual = channelCols.find((c) => c.name === expectedCol.name);
      expect(actual, `channels.${expectedCol.name} should exist`).toBeDefined();
      expect(actual?.type).toBe(expectedCol.type);
      expect(actual?.notnull).toBe(expectedCol.notnull);
      expect(actual?.dflt_value).toBe(expectedCol.dflt_value);
    }

    const playerCols = db.prepare('PRAGMA table_info(channel_players)').all() as Array<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
    }>;
    for (const expectedCol of EXPECTED_V4_PLAYER_NEW_COLS) {
      const actual = playerCols.find((c) => c.name === expectedCol.name);
      expect(actual, `channel_players.${expectedCol.name} should exist`).toBeDefined();
      expect(actual?.type).toBe(expectedCol.type);
      expect(actual?.notnull).toBe(expectedCol.notnull);
      expect(actual?.dflt_value).toBe(expectedCol.dflt_value);
    }

    const inviteCols = db.prepare('PRAGMA table_info(invite_codes)').all() as Array<{
      name: string;
      type: string;
      notnull: number;
      dflt_value: string | null;
    }>;
    for (const expectedCol of EXPECTED_V4_INVITE_NEW_COLS) {
      const actual = inviteCols.find((c) => c.name === expectedCol.name);
      expect(actual, `invite_codes.${expectedCol.name} should exist`).toBeDefined();
      expect(actual?.type).toBe(expectedCol.type);
      expect(actual?.notnull).toBe(expectedCol.notnull);
      expect(actual?.dflt_value).toBe(expectedCol.dflt_value);
    }

    const indexes = (
      db
        .prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL")
        .all() as Array<{ name: string; tbl_name: string }>
    ).map((idx) => `${idx.tbl_name}:${idx.name}`);
    expect(indexes).toContain('match_report_cache:idx_match_report_cache_expires_at');
    expect(indexes).toContain('processed_matches:idx_processed_matches_updated_at');
    expect(indexes).toContain('user_bindings:idx_user_bindings_account_id');
    expect(indexes).toContain('user_bindings:idx_user_bindings_pubg_name');
    expect(indexes).toContain('daily_summary_pushes:idx_daily_summary_pushes_channel_date');
    expect(indexes).toContain('guilds:idx_guilds_exited_purge');
    expect(indexes).toContain('broadcast_jobs:idx_broadcast_jobs_created_at');
    expect(indexes).toContain('broadcast_deliveries:idx_broadcast_deliveries_job_status');
    expect(indexes).toContain('admin_audit_logs:idx_admin_audit_logs_created_at');
    expect(indexes).toContain('admin_audit_logs:idx_admin_audit_logs_source_action');
    expect(indexes).toContain('invite_codes:idx_invite_codes_owner_created');
    expect(indexes).toContain('invite_codes:idx_invite_codes_bound_guild');

    const playerIndexes = (
      db
        .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'channel_players'")
        .all() as Array<{ name: string; sql: string | null }>
    ).filter((idx) => idx.sql !== null);
    expect(playerIndexes.map((i) => i.name).sort()).toEqual([
      'idx_channel_players_kook_unique',
      'idx_channel_players_name_lookup',
    ]);
    const uniqueIdx = playerIndexes.find((i) => i.name === 'idx_channel_players_kook_unique');
    expect(uniqueIdx?.sql).toMatch(/WHERE\s+kook_user_id\s+IS\s+NOT\s+NULL/i);
  });

  it('sets PRAGMA auto_vacuum = INCREMENTAL (2) before WAL on brand-new real disk file DB (RF-1)', () => {
    const dir = makeTempDir('kook-pubg-autovac-');
    const dbPath = join(dir, 'fresh-disk.sqlite');

    const db = openDatabase(dbPath);
    openDbs.push(db);

    const autoVacuum = Number(
      (db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum,
    );
    expect(autoVacuum).toBe(2);

    const journalMode = String(
      (db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode,
    ).toLowerCase();
    expect(journalMode).toBe('wal');

    const version = Number(
      (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
    );
    expect(version).toBe(4);
  });

  it('creates 0600 VACUUM INTO backup, migrates all 4 tables (35+1 cols) and 6 channel bot_meta keys losslessly, keeps last_notified_version, and is idempotent on reopen', () => {
    const dir = makeTempDir("kook-pubg-bob's-");
    const dbPath = join(dir, 'bot.sqlite');
    const fixedNow = '2026-12-24T16:10:05.000Z';
    const legacyChannelId = '1111111111111111';

    createV1DatabaseFile(dbPath, (v1) => {
      v1.prepare(
        `INSERT INTO players (account_id, pubg_name, platform, display_name, kook_user_id, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('acc-1', 'Alice', 'steam', '阿丽', 'kook-1', 1, '2026-12-01T00:00:00.000Z', '2026-12-10T00:00:00.000Z');
      v1.prepare(
        `INSERT INTO players (account_id, pubg_name, platform, display_name, kook_user_id, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('acc-2', 'Bob', 'kakao', null, null, 0, '2026-12-02T00:00:00.000Z', '2026-12-11T00:00:00.000Z');

      v1.prepare(
        `INSERT INTO processed_matches (match_id, roster_id, status, retry_count, last_error, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run('m-1', 'r-1', 'pushed', 0, null, '2026-12-20T12:00:00.000Z');
      v1.prepare(
        `INSERT INTO processed_matches (match_id, roster_id, status, retry_count, last_error, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run('m-2', '*', 'baselined', 0, null, '2026-12-20T12:05:00.000Z');

      v1.prepare(
        `INSERT INTO daily_match_stats (
          match_id, account_id, gaming_date, pubg_name, display_name, roster_id,
          rank, total_teams, won, map_zh, mode_label,
          started_at_ms, finished_at_ms, duration_sec,
          kills, assists, deaths, dbnos, damage_dealt, revives,
          survival_time_sec, headshot_kills, longest_kill,
          heals, boosts, heal_amount,
          throwable_pickups, throwables_used, throwable_damage, throwable_kills,
          friendly_fire_damage, died_outside_safe_zone, self_killed,
          telemetry_degraded, recorded_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?
        )`,
      ).run(
        'm-1',
        'acc-1',
        '2026-12-20',
        'Alice',
        '阿丽',
        'r-1',
        1,
        24,
        1,
        '艾伦格',
        '经典四排 FPP',
        1766220000000,
        1766221800000,
        1800,
        7,
        2,
        0,
        5,
        812.5,
        1,
        1790,
        3,
        233.4,
        4,
        6,
        190.2,
        9,
        5,
        110.5,
        1,
        12.5,
        0,
        0,
        1,
        '2026-12-20T12:00:00.000Z',
      );

      const insertMeta = v1.prepare('INSERT INTO bot_meta (key, value) VALUES (?, ?)');
      insertMeta.run('initial_seed_completed', '1');
      insertMeta.run('auto_push_paused', '1');
      insertMeta.run('last_poll_at', '2026-12-20T12:30:00.000Z');
      insertMeta.run('llm_scope_override', 'daily');
      insertMeta.run('llm_style_override', 'roast');
      insertMeta.run('daily_summary_last_match_ms:2026-12-20', '1766221800000');
      insertMeta.run('last_notified_version', '1.0.2');
    });

    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const db = openDatabase(dbPath, {
      legacyPrimaryChannelId: legacyChannelId,
      logger,
      nowIso: () => fixedNow,
    });
    openDbs.push(db);

    const backupPath = `${dbPath}.bak.v1.20261224T161005`;
    expect(existsSync(backupPath)).toBe(true);
    expect(statSync(backupPath).mode & 0o777).toBe(0o600);

    // Backup must still be valid untouched v1 DB
    const backupDb = new DatabaseSync(backupPath, { readOnly: true });
    openDbs.push(backupDb);
    expect(listTables(backupDb)).toContain('players');
    expect(listTables(backupDb)).not.toContain('channel_players');
    const bakPlayers = backupDb.prepare('SELECT COUNT(*) AS cnt FROM players').get() as { cnt: number };
    expect(bakPlayers.cnt).toBe(2);

    // Migrated DB must have v4 schema (v1 -> v2 -> v3 -> v4 chained) with no leftover _v1_* or players tables
    expect(Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(4);
    expect(listTables(db)).toEqual(EXPECTED_V4_TABLES);

    // Verify players migrated with channel_id
    const players = db
      .prepare('SELECT channel_id, account_id, pubg_name, platform, display_name, kook_user_id, is_active FROM channel_players ORDER BY account_id')
      .all() as Array<Record<string, unknown>>;
    expect(players).toEqual([
      {
        channel_id: legacyChannelId,
        account_id: 'acc-1',
        pubg_name: 'Alice',
        platform: 'steam',
        display_name: '阿丽',
        kook_user_id: 'kook-1',
        is_active: 1,
      },
      {
        channel_id: legacyChannelId,
        account_id: 'acc-2',
        pubg_name: 'Bob',
        platform: 'kakao',
        display_name: null,
        kook_user_id: null,
        is_active: 0,
      },
    ]);

    // Verify processed_matches migrated
    const matches = db
      .prepare('SELECT channel_id, match_id, roster_id, status FROM processed_matches ORDER BY match_id')
      .all() as Array<Record<string, unknown>>;
    expect(matches).toEqual([
      { channel_id: legacyChannelId, match_id: 'm-1', roster_id: 'r-1', status: 'pushed' },
      { channel_id: legacyChannelId, match_id: 'm-2', roster_id: '*', status: 'baselined' },
    ]);

    // Verify all 35 business columns + channel_id + 21 v3 default columns preserved identically
    const dailyRow = db
      .prepare('SELECT * FROM daily_match_stats WHERE channel_id = ? AND match_id = ?')
      .get(legacyChannelId, 'm-1') as Record<string, unknown>;
    expect(Object.keys(dailyRow)).toHaveLength(57);
    expect(dailyRow).toMatchObject({
      channel_id: legacyChannelId,
      match_id: 'm-1',
      account_id: 'acc-1',
      gaming_date: '2026-12-20',
      pubg_name: 'Alice',
      display_name: '阿丽',
      roster_id: 'r-1',
      rank: 1,
      total_teams: 24,
      won: 1,
      map_zh: '艾伦格',
      mode_label: '经典四排 FPP',
      started_at_ms: 1766220000000,
      finished_at_ms: 1766221800000,
      duration_sec: 1800,
      kills: 7,
      assists: 2,
      deaths: 0,
      dbnos: 5,
      damage_dealt: 812.5,
      revives: 1,
      survival_time_sec: 1790,
      headshot_kills: 3,
      longest_kill: 233.4,
      heals: 4,
      boosts: 6,
      heal_amount: 190.2,
      throwable_pickups: 9,
      throwables_used: 5,
      throwable_damage: 110.5,
      throwable_kills: 1,
      friendly_fire_damage: 12.5,
      died_outside_safe_zone: 0,
      self_killed: 0,
      telemetry_degraded: 1,
      recorded_at: '2026-12-20T12:00:00.000Z',
    });

    // Verify all 6 channel-scoped bot_meta keys moved to channel_meta and removed from bot_meta
    const channelMetaRows = db
      .prepare('SELECT channel_id, key, value FROM channel_meta ORDER BY key')
      .all() as Array<{ channel_id: string; key: string; value: string }>;
    expect(channelMetaRows).toEqual([
      { channel_id: legacyChannelId, key: 'auto_push_paused', value: '1' },
      { channel_id: legacyChannelId, key: 'daily_summary_last_match_ms:2026-12-20', value: '1766221800000' },
      { channel_id: legacyChannelId, key: 'initial_seed_completed', value: '1' },
      { channel_id: legacyChannelId, key: 'last_poll_at', value: '2026-12-20T12:30:00.000Z' },
      { channel_id: legacyChannelId, key: 'llm_scope_override', value: 'daily' },
      { channel_id: legacyChannelId, key: 'llm_style_override', value: 'roast' },
    ]);

    const botMetaRows = db
      .prepare('SELECT key, value FROM bot_meta ORDER BY key')
      .all() as Array<{ key: string; value: string }>;
    expect(botMetaRows).toEqual([
      { key: 'last_notified_version', value: '1.0.2' },
      { key: MIGRATED_FROM_V1_AT_KEY, value: fixedNow },
      { key: MIGRATED_LEGACY_CHANNEL_ID_KEY, value: legacyChannelId },
    ]);

    // GlobalMetaStore reads global keys cleanly
    const globalMeta = new GlobalMetaStore(db);
    expect(globalMeta.getLastNotifiedVersion()).toBe('1.0.2');
    globalMeta.setLastNotifiedVersion('1.1.0');
    expect(globalMeta.getLastNotifiedVersion()).toBe('1.1.0');
    expect(globalMeta.get(MIGRATED_LEGACY_CHANNEL_ID_KEY)).toBe(legacyChannelId);

    // Reopen idempotently: must NOT create a second backup or overwrite migrated data
    db.close();
    const reopened = openDatabase(dbPath, {
      nowIso: () => '2026-12-24T17:00:00.000Z',
    });
    openDbs.push(reopened);

    const backupFiles = readdirSync(dir).filter((f) => f.includes('.bak.v1.'));
    expect(backupFiles).toEqual(['bot.sqlite.bak.v1.20261224T161005']);
    expect(new GlobalMetaStore(reopened).getLastNotifiedVersion()).toBe('1.1.0');
  });

  it('fails fast when migrating v1 DB with only channel-scoped bot_meta key and no legacyPrimaryChannelId', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'bot.sqlite');

    createV1DatabaseFile(dbPath, (v1) => {
      v1.prepare('INSERT INTO bot_meta (key, value) VALUES (?, ?)').run(
        'daily_summary_last_match_ms:2026-12-20',
        '1766221800000',
      );
      v1.prepare('INSERT INTO bot_meta (key, value) VALUES (?, ?)').run(
        'last_notified_version',
        '1.0.2',
      );
    });

    expect(() => openDatabase(dbPath)).toThrow(/legacyPrimaryChannelId|KOOK_CHANNEL_ID|legacyPrimary/);

    // Must not write any cold backup copy before precondition passes
    const backupFiles = readdirSync(dir).filter((f) => f.includes('.bak.v1.'));
    expect(backupFiles).toEqual([]);

    // Original v1 DB must remain unmigrated
    const checkDb = new DatabaseSync(dbPath, { readOnly: true });
    openDbs.push(checkDb);
    expect(listTables(checkDb)).toContain('players');
    expect(listTables(checkDb)).not.toContain('channel_players');
  });

  it('fails fast when user_version > 4 without mutating database', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'future.sqlite');
    const futureDb = new DatabaseSync(dbPath);
    futureDb.exec('PRAGMA user_version = 5;');
    futureDb.exec('CREATE TABLE future_table (id INTEGER PRIMARY KEY);');
    futureDb.close();

    expect(() => openDatabase(dbPath)).toThrow(/Unsupported SQLite schema version 5/);

    // Ensure journal_mode was NOT flipped to WAL and table was untouched
    const verify = new DatabaseSync(dbPath, { readOnly: true });
    openDbs.push(verify);
    const mode = verify.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    expect(mode.journal_mode.toLowerCase()).not.toBe('wal');
    expect(listTables(verify)).toEqual(['future_table']);
  });

  it('skips creating backup files for :memory: and file: URI databases', () => {
    const mem = openDatabase(':memory:');
    openDbs.push(mem);
    expect(Number((mem.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(4);

    const fileUriDb = openDatabase('file:mig_test_mem?mode=memory&cache=shared');
    openDbs.push(fileUriDb);
    expect(Number((fileUriDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(4);
    expect(listTables(fileUriDb)).toContain('channels');
  });

  it('aborts migration when VACUUM INTO backup destination already exists / fails', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'bot.sqlite');
    const fixedNow = '2026-12-24T16:10:05.000Z';
    const collidingBackupPath = `${dbPath}.bak.v1.20261224T161005`;

    createV1DatabaseFile(dbPath, (v1) => {
      v1.prepare(
        `INSERT INTO players (account_id, pubg_name, platform, display_name, kook_user_id, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('acc-1', 'Alice', 'steam', null, null, 1, fixedNow, fixedNow);
    });
    // Create a non-empty SQLite file at the backup path so VACUUM INTO fails deterministically
    const blocker = new DatabaseSync(collidingBackupPath);
    blocker.exec('CREATE TABLE existing_backup (id INTEGER PRIMARY KEY);');
    blocker.close();

    expect(() =>
      openDatabase(dbPath, {
        legacyPrimaryChannelId: '111111',
        nowIso: () => fixedNow,
      }),
    ).toThrow(/failed to create cold backup/i);

    const verify = new DatabaseSync(dbPath, { readOnly: true });
    openDbs.push(verify);
    expect(listTables(verify)).toContain('players');
    expect(listTables(verify)).not.toContain('channel_players');
  });

  it('migrates empty v1 DB without requiring legacyPrimaryChannelId and reaches v4', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'empty-v1.sqlite');
    createV1DatabaseFile(dbPath, (v1) => {
      v1.prepare('INSERT INTO bot_meta (key, value) VALUES (?, ?)').run(
        'last_notified_version',
        '1.0.2',
      );
      // Key containing underscore instead of colon must NOT trigger channel-scoped detection
      v1.prepare('INSERT INTO bot_meta (key, value) VALUES (?, ?)').run(
        'daily_summary_last_match_ms_other',
        '123',
      );
    });

    const db = openDatabase(dbPath);
    openDbs.push(db);
    expect(Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(4);
    expect(new GlobalMetaStore(db).getLastNotifiedVersion()).toBe('1.0.2');
    expect(new GlobalMetaStore(db).get('daily_summary_last_match_ms_other')).toBe('123');
  });

  it('migrates v2 DB to v4 losslessly without creating VACUUM INTO backup, adds v3+v4 cols/tables/indexes, and is idempotent (RF-1)', () => {
    const dir = makeTempDir('kook-pubg-v2v4-');
    const dbPath = join(dir, 'v2.sqlite');
    const nowIso = '2026-12-25T00:00:00.000Z';

    createV2DatabaseFile(dbPath, (v2) => {
      v2.prepare(
        `INSERT INTO channels (channel_id, guild_id, owner_kook_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run('ch-1', 'g-1', 'owner-1', nowIso, nowIso);

      v2.prepare(
        `INSERT INTO processed_matches (channel_id, match_id, roster_id, status, retry_count, last_error, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run('ch-1', 'm-1', 'r-1', 'pushed', 0, null, nowIso);

      v2.prepare(
        `INSERT INTO daily_match_stats (
          channel_id, match_id, account_id, gaming_date, pubg_name, display_name, roster_id,
          rank, total_teams, won, map_zh, mode_label,
          started_at_ms, finished_at_ms, duration_sec,
          kills, assists, deaths, dbnos, damage_dealt, revives,
          survival_time_sec, headshot_kills, longest_kill,
          heals, boosts, heal_amount,
          throwable_pickups, throwables_used, throwable_damage, throwable_kills,
          friendly_fire_damage, died_outside_safe_zone, self_killed,
          telemetry_degraded, recorded_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?
        )`,
      ).run(
        'ch-1', 'm-1', 'acc-1', '2026-12-20', 'Alice', '阿丽', 'r-1',
        2, 24, 0, '艾伦格', '经典四排 FPP',
        1000, 2000, 1000,
        5, 1, 1, 3, 450.5, 2,
        980, 1, 150.2,
        2, 3, 120.5,
        4, 2, 55.0, 1,
        0, 0, 0,
        0, nowIso,
      );
    });

    const db = openDatabase(dbPath);
    openDbs.push(db);

    // Must NOT create any VACUUM INTO backup copy for v2 -> v4
    const backupFiles = readdirSync(dir).filter((f) => f.includes('.bak.'));
    expect(backupFiles).toEqual([]);

    // Existing v2 disk DB keeps auto_vacuum = 0 (NONE) without running full VACUUM
    const autoVacuum = Number(
      (db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number }).auto_vacuum,
    );
    expect(autoVacuum).toBe(0);

    expect(Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(4);
    expect(listTables(db)).toEqual(EXPECTED_V4_TABLES);

    // Existing channel gets monthly_summary_enabled = 1 + v4 defaults
    const chRow = db
      .prepare('SELECT channel_id, monthly_summary_enabled, tier, size_tier, max_auto_watch, daily_msg_cap FROM channels WHERE channel_id = ?')
      .get('ch-1') as Record<string, unknown>;
    expect(chRow).toEqual({
      channel_id: 'ch-1',
      monthly_summary_enabled: 1,
      tier: 'byok_standard',
      size_tier: 'small',
      max_auto_watch: 10,
      daily_msg_cap: 400,
    });

    // Existing daily_match_stats row preserved with 21 new default columns
    const statRow = db
      .prepare('SELECT * FROM daily_match_stats WHERE channel_id = ? AND match_id = ?')
      .get('ch-1', 'm-1') as Record<string, unknown>;
    expect(Object.keys(statRow)).toHaveLength(57);
    expect(statRow.kills).toBe(5);
    expect(statRow.damage_dealt).toBe(450.5);
    expect(statRow.weapons_acquired).toBe(0);
    expect(statRow.walk_distance).toBe(0);
    expect(statRow.ride_distance).toBe(0);
    expect(statRow.swim_distance).toBe(0);
    expect(statRow.road_kills).toBe(0);
    expect(statRow.vehicle_destroys).toBe(0);
    expect(statRow.melee_kills).toBe(0);
    expect(statRow.melee_damage).toBe(0);
    expect(statRow.crossbow_kills).toBe(0);
    expect(statRow.crossbow_damage).toBe(0);
    expect(statRow.vehicle_impact_kills).toBe(0);
    expect(statRow.vehicle_impact_damage).toBe(0);
    expect(statRow.vehicle_explosion_kills).toBe(0);
    expect(statRow.vehicle_explosion_damage).toBe(0);
    expect(statRow.med_pickups).toBe(0);
    expect(statRow.boost_pickups).toBe(0);
    expect(statRow.smoke_pickups).toBe(0);
    expect(statRow.lv3_gear_pickups).toBe(0);
    expect(statRow.endgame_throwables_used).toBe(0);
    expect(statRow.nearest_teammate_at_death_m).toBeNull();
    expect(statRow.non_gun_breakdown_json).toBeNull();

    // Indexes present
    const indexes = (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL")
        .all() as Array<{ name: string }>
    ).map((r) => r.name);
    expect(indexes).toContain('idx_match_report_cache_expires_at');
    expect(indexes).toContain('idx_processed_matches_updated_at');

    // Re-running runMigrations returns noop_v4
    expect(runMigrations(db, dbPath)).toEqual({ action: 'noop_v4' });

    // Re-running v2 -> v4 when some columns already exist is idempotent
    db.exec('PRAGMA user_version = 2;');
    const rerunResult = runMigrations(db, dbPath);
    expect(rerunResult).toEqual({ action: 'migrated_v2_to_v4' });
    expect(Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(4);

    // Partial-column v2 DB
    const partialDb = new DatabaseSync(':memory:');
    openDbs.push(partialDb);
    partialDb.exec(V2_SCHEMA_SQL);
    partialDb.exec('ALTER TABLE daily_match_stats ADD COLUMN weapons_acquired INTEGER NOT NULL DEFAULT 0;');
    partialDb.exec('ALTER TABLE channels ADD COLUMN monthly_summary_enabled INTEGER NOT NULL DEFAULT 1;');
    partialDb.exec('PRAGMA user_version = 2;');
    expect(runMigrations(partialDb, ':memory:')).toEqual({ action: 'migrated_v2_to_v4' });
    expect(partialDb.prepare('PRAGMA table_info(daily_match_stats)').all()).toHaveLength(57);
    expect(listTables(partialDb)).toEqual(EXPECTED_V4_TABLES);
  });

  it('migrates v3 DB to v4 losslessly without VACUUM INTO backup, preserves all rows, adds 16 cols + 10 tables, and is idempotent on partial v3 DB (RF-1)', () => {
    const dir = makeTempDir('kook-pubg-v3v4-');
    const dbPath = join(dir, 'v3.sqlite');
    const nowIso = '2026-12-26T00:00:00.000Z';

    createV3DatabaseFile(dbPath, (v3) => {
      v3.prepare(
        `INSERT INTO channels (channel_id, guild_id, owner_kook_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run('ch-v3', 'g-v3', 'owner-v3', nowIso, nowIso);
      v3.prepare(
        `INSERT INTO channel_players (channel_id, account_id, pubg_name, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run('ch-v3', 'acc-v3', 'Veteran', nowIso, nowIso);
      v3.prepare(
        `INSERT INTO invite_codes (code, created_by, created_at)
         VALUES (?, ?, ?)`,
      ).run('PUBG-OLD3-CODE', 'super-1', nowIso);
    });

    const db = openDatabase(dbPath);
    openDbs.push(db);

    // Must NOT create any VACUUM INTO backup copy for v3 -> v4
    const backupFiles = readdirSync(dir).filter((f) => f.includes('.bak.'));
    expect(backupFiles).toEqual([]);

    expect(Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)).toBe(4);
    expect(listTables(db)).toEqual(EXPECTED_V4_TABLES);

    // Existing rows preserve safe defaults
    expect(
      db.prepare('SELECT channel_id, tier, size_tier, max_auto_watch, use_shared_pubg_pool, allow_private_llm_url, daily_msg_cap FROM channels WHERE channel_id = ?').get('ch-v3'),
    ).toEqual({
      channel_id: 'ch-v3',
      tier: 'byok_standard',
      size_tier: 'small',
      max_auto_watch: 10,
      use_shared_pubg_pool: 0,
      allow_private_llm_url: 0,
      daily_msg_cap: 400,
    });
    expect(
      db.prepare('SELECT account_id, auto_watch, temp_watch_expires_at_ms FROM channel_players WHERE channel_id = ?').get('ch-v3'),
    ).toEqual({
      account_id: 'acc-v3',
      auto_watch: 1,
      temp_watch_expires_at_ms: null,
    });
    expect(
      db.prepare('SELECT code, tier, source, bound_guild_id, issued_for_owner_id FROM invite_codes WHERE code = ?').get('PUBG-OLD3-CODE'),
    ).toEqual({
      code: 'PUBG-OLD3-CODE',
      tier: 'shared_trial',
      source: 'manual',
      bound_guild_id: null,
      issued_for_owner_id: null,
    });

    // Re-running v3 -> v4 is idempotent
    db.exec('PRAGMA user_version = 3;');
    expect(runMigrations(db, dbPath)).toEqual({ action: 'migrated_v3_to_v4' });
    expect(runMigrations(db, dbPath)).toEqual({ action: 'noop_v4' });
  });

  it('returns accurate MigrationResult actions for initialized_v4 and migrated_v1_to_v4', () => {
    const freshDb = new DatabaseSync(':memory:');
    openDbs.push(freshDb);
    expect(runMigrations(freshDb, ':memory:')).toEqual({ action: 'initialized_v4' });
    expect(runMigrations(freshDb, ':memory:')).toEqual({ action: 'noop_v4' });

    const v1Db = new DatabaseSync(':memory:');
    openDbs.push(v1Db);
    v1Db.exec(V1_SCHEMA_SQL);
    v1Db
      .prepare(
        `INSERT INTO players (account_id, pubg_name, platform, display_name, kook_user_id, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('acc-1', 'Alice', 'steam', null, null, 1, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
    const res = runMigrations(v1Db, ':memory:', { legacyPrimaryChannelId: 'ch-legacy' });
    expect(res.action).toBe('migrated_v1_to_v4');
    expect(res.migratedCounts?.players).toBe(1);
    expect(v1Db.prepare('PRAGMA table_info(daily_match_stats)').all()).toHaveLength(57);
    expect(listTables(v1Db)).toEqual(EXPECTED_V4_TABLES);
  });
});

