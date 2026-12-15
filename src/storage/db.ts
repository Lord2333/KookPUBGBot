import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const txDepthByDb = new WeakMap<DatabaseSync, number>();

const SCHEMA_SQL = `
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

export function openDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ':memory:' && !dbPath.startsWith('file:')) {
    mkdirSync(dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA_SQL);
  return db;
}

export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  const depth = txDepthByDb.get(db) ?? 0;

  if (depth === 0) {
    db.exec('BEGIN IMMEDIATE');
    txDepthByDb.set(db, 1);
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure if SQLite already rolled back the transaction
      }
      throw error;
    } finally {
      txDepthByDb.set(db, 0);
    }
  }

  const savepoint = `sp_${depth}`;
  db.exec(`SAVEPOINT ${savepoint}`);
  txDepthByDb.set(db, depth + 1);
  try {
    const result = fn();
    db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    return result;
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    } catch {
      // Ignore savepoint rollback failure if outer transaction aborted
    }
    throw error;
  } finally {
    txDepthByDb.set(db, depth);
  }
}
