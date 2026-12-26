import { chmodSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

export const SCHEMA_VERSION = 4;

export const MIGRATED_FROM_V1_AT_KEY = 'migrated_from_v1_at';
export const MIGRATED_LEGACY_CHANNEL_ID_KEY = 'migrated_legacy_channel_id';

export const CHANNEL_SCOPED_EXACT_META_KEYS = [
  'initial_seed_completed',
  'auto_push_paused',
  'last_poll_at',
  'llm_scope_override',
  'llm_style_override',
] as const;

export const CHANNEL_SCOPED_PREFIX_META_KEY = 'daily_summary_last_match_ms:';

export interface DatabaseLogger {
  info?: (obj: Record<string, unknown>, msg?: string) => void;
  warn?: (obj: Record<string, unknown>, msg?: string) => void;
  error?: (obj: Record<string, unknown>, msg?: string) => void;
}

export interface OpenDatabaseOptions {
  legacyPrimaryChannelId?: string;
  logger?: DatabaseLogger;
  nowIso?: () => string;
}

export interface MigrationResult {
  action:
    | 'initialized_v4'
    | 'noop_v4'
    | 'migrated_v3_to_v4'
    | 'migrated_v2_to_v4'
    | 'migrated_v1_to_v4';
  backupPath?: string;
  legacyPrimaryChannelId?: string;
  migratedCounts?: {
    players: number;
    processedMatches: number;
    dailyMatchStats: number;
    channelMeta: number;
  };
}

const V3_DAILY_MATCH_STATS_NEW_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['weapons_acquired', 'INTEGER NOT NULL DEFAULT 0'],
  ['walk_distance', 'REAL NOT NULL DEFAULT 0'],
  ['ride_distance', 'REAL NOT NULL DEFAULT 0'],
  ['swim_distance', 'REAL NOT NULL DEFAULT 0'],
  ['road_kills', 'INTEGER NOT NULL DEFAULT 0'],
  ['vehicle_destroys', 'INTEGER NOT NULL DEFAULT 0'],
  ['melee_kills', 'INTEGER NOT NULL DEFAULT 0'],
  ['melee_damage', 'REAL NOT NULL DEFAULT 0'],
  ['crossbow_kills', 'INTEGER NOT NULL DEFAULT 0'],
  ['crossbow_damage', 'REAL NOT NULL DEFAULT 0'],
  ['vehicle_impact_kills', 'INTEGER NOT NULL DEFAULT 0'],
  ['vehicle_impact_damage', 'REAL NOT NULL DEFAULT 0'],
  ['vehicle_explosion_kills', 'INTEGER NOT NULL DEFAULT 0'],
  ['vehicle_explosion_damage', 'REAL NOT NULL DEFAULT 0'],
  ['med_pickups', 'INTEGER NOT NULL DEFAULT 0'],
  ['boost_pickups', 'INTEGER NOT NULL DEFAULT 0'],
  ['smoke_pickups', 'INTEGER NOT NULL DEFAULT 0'],
  ['lv3_gear_pickups', 'INTEGER NOT NULL DEFAULT 0'],
  ['endgame_throwables_used', 'INTEGER NOT NULL DEFAULT 0'],
  ['nearest_teammate_at_death_m', 'REAL'],
  ['non_gun_breakdown_json', 'TEXT'],
];

const V3_ADDITIONS_SQL = `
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
`;

const V4_CHANNELS_NEW_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['tier', "TEXT NOT NULL DEFAULT 'byok_standard'"],
  ['size_tier', "TEXT NOT NULL DEFAULT 'small'"],
  ['max_auto_watch', 'INTEGER NOT NULL DEFAULT 10'],
  ['use_shared_pubg_pool', 'INTEGER NOT NULL DEFAULT 0'],
  ['shared_pubg_key_id', 'TEXT'],
  ['allow_private_llm_url', 'INTEGER NOT NULL DEFAULT 0'],
  ['daily_msg_cap', 'INTEGER NOT NULL DEFAULT 400'],
  ['hibernated_at', 'TEXT'],
  ['last_match_at', 'TEXT'],
  ['last_command_at', 'TEXT'],
];

const V4_CHANNEL_PLAYERS_NEW_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['auto_watch', 'INTEGER NOT NULL DEFAULT 1'],
  ['temp_watch_expires_at_ms', 'INTEGER'],
];

const V4_INVITE_CODES_NEW_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['tier', "TEXT NOT NULL DEFAULT 'shared_trial'"],
  ['source', "TEXT NOT NULL DEFAULT 'manual'"],
  ['bound_guild_id', 'TEXT'],
  ['issued_for_owner_id', 'TEXT'],
];

export const V4_ADDITIONS_SQL = `
CREATE TABLE IF NOT EXISTS user_bindings (
  kook_user_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  pubg_name TEXT NOT NULL,
  platform TEXT NOT NULL DEFAULT 'steam',
  display_name TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_bindings_account_id ON user_bindings (account_id);
CREATE INDEX IF NOT EXISTS idx_user_bindings_pubg_name ON user_bindings (pubg_name COLLATE NOCASE, platform);

CREATE TABLE IF NOT EXISTS daily_summary_pushes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id TEXT NOT NULL,
  gaming_date TEXT NOT NULL,
  scope TEXT NOT NULL,
  group_key TEXT NOT NULL,
  covered_match_ids_json TEXT NOT NULL,
  latest_finished_at_ms INTEGER NOT NULL,
  uploaded_asset_url TEXT,
  trigger_type TEXT NOT NULL,
  pushed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_daily_summary_pushes_channel_date
  ON daily_summary_pushes (channel_id, gaming_date, pushed_at DESC);

CREATE TABLE IF NOT EXISTS shared_pubg_keys (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  api_key_enc TEXT NOT NULL,
  key_fingerprint TEXT NOT NULL UNIQUE,
  configured_rpm INTEGER NOT NULL DEFAULT 10,
  observed_rpm_limit INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1,
  health_status TEXT NOT NULL DEFAULT 'healthy',
  last_verified_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS system_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bot_invite_links (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  permissions INTEGER NOT NULL DEFAULT 30720,
  state_tag TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 1,
  max_joins INTEGER,
  used_joins INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT,
  default_tier TEXT,
  bypass_invite_code INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS guilds (
  guild_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  icon TEXT,
  topic TEXT,
  region TEXT,
  owner_kook_id TEXT,
  default_channel_id TEXT,
  joined_at TEXT,
  exited_at TEXT,
  purge_after_at TEXT,
  invite_state_tag TEXT,
  onboarding_dm_status TEXT NOT NULL DEFAULT 'not_needed',
  last_synced_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_guilds_exited_purge ON guilds (purge_after_at) WHERE exited_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS guild_blacklist (
  guild_id TEXT PRIMARY KEY,
  guild_name TEXT,
  reason TEXT,
  blocked_by TEXT NOT NULL,
  auto_rejected_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS broadcast_jobs (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  content_type TEXT NOT NULL,
  content TEXT NOT NULL,
  target_filter_json TEXT NOT NULL,
  status TEXT NOT NULL,
  total_targets INTEGER NOT NULL DEFAULT 0,
  sent_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  recalled_count INTEGER NOT NULL DEFAULT 0,
  rate_per_sec REAL NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_broadcast_jobs_created_at ON broadcast_jobs (created_at DESC);

CREATE TABLE IF NOT EXISTS broadcast_deliveries (
  job_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  guild_id TEXT NOT NULL,
  channel_name TEXT,
  status TEXT NOT NULL,
  msg_id TEXT,
  error TEXT,
  sent_at TEXT,
  recalled_at TEXT,
  PRIMARY KEY (job_id, channel_id)
);
CREATE INDEX IF NOT EXISTS idx_broadcast_deliveries_job_status ON broadcast_deliveries (job_id, status);

CREATE TABLE IF NOT EXISTS admin_audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  payload_summary_json TEXT,
  ip TEXT,
  result TEXT NOT NULL,
  error_message TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_created_at ON admin_audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_source_action ON admin_audit_logs (source, action);

CREATE INDEX IF NOT EXISTS idx_invite_codes_owner_created ON invite_codes (issued_for_owner_id, created_at);
CREATE INDEX IF NOT EXISTS idx_invite_codes_bound_guild ON invite_codes (bound_guild_id);
`;

export const V2_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS channels (
  channel_id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  channel_name TEXT,
  source TEXT NOT NULL DEFAULT 'dynamic',
  enabled INTEGER NOT NULL DEFAULT 1,
  interaction_mode TEXT NOT NULL DEFAULT 'interactive',
  pubg_platform TEXT NOT NULL DEFAULT 'steam',
  use_default_pubg_key INTEGER NOT NULL DEFAULT 0,
  pubg_api_key_enc TEXT,
  pubg_rate_limit_rpm INTEGER NOT NULL DEFAULT 10,
  pubg_http_proxy TEXT,
  poll_interval_sec INTEGER NOT NULL DEFAULT 120,
  poll_schedule_json TEXT,
  poll_active_idle_minutes INTEGER NOT NULL DEFAULT 26,
  max_match_age_minutes INTEGER NOT NULL DEFAULT 60,
  include_ibr INTEGER NOT NULL DEFAULT 1,
  include_arcade INTEGER NOT NULL DEFAULT 0,
  include_custom INTEGER NOT NULL DEFAULT 0,
  daily_summary_enabled INTEGER NOT NULL DEFAULT 1,
  timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  advice_mode TEXT NOT NULL DEFAULT 'rules',
  use_default_llm INTEGER NOT NULL DEFAULT 0,
  llm_base_url TEXT,
  llm_api_key_enc TEXT,
  llm_model TEXT,
  llm_scope TEXT NOT NULL DEFAULT 'both',
  llm_style TEXT NOT NULL DEFAULT 'balanced',
  llm_extra_prompt TEXT,
  llm_timeout_ms INTEGER NOT NULL DEFAULT 15000,
  llm_max_retries INTEGER NOT NULL DEFAULT 1,
  admin_kook_ids_json TEXT NOT NULL DEFAULT '[]',
  owner_kook_id TEXT NOT NULL,
  invite_code_used TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_channels_guild_id ON channels (guild_id);

CREATE TABLE IF NOT EXISTS channel_players (
  channel_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  pubg_name TEXT NOT NULL,
  platform TEXT NOT NULL DEFAULT 'steam',
  display_name TEXT,
  kook_user_id TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (channel_id, account_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_channel_players_kook_unique
  ON channel_players (channel_id, kook_user_id)
  WHERE kook_user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_channel_players_name_lookup
  ON channel_players (channel_id, pubg_name COLLATE NOCASE, platform);

CREATE TABLE IF NOT EXISTS processed_matches (
  channel_id TEXT NOT NULL,
  match_id TEXT NOT NULL,
  roster_id TEXT NOT NULL,
  status TEXT NOT NULL,
  retry_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (channel_id, match_id, roster_id)
);

CREATE INDEX IF NOT EXISTS idx_processed_matches_channel_status
  ON processed_matches (channel_id, status);

CREATE TABLE IF NOT EXISTS daily_match_stats (
  channel_id TEXT NOT NULL,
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
  PRIMARY KEY (channel_id, match_id, account_id)
);

CREATE INDEX IF NOT EXISTS idx_daily_match_stats_channel_date
  ON daily_match_stats (channel_id, gaming_date, finished_at_ms);

CREATE TABLE IF NOT EXISTS channel_meta (
  channel_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (channel_id, key)
);

CREATE TABLE IF NOT EXISTS invite_codes (
  code TEXT PRIMARY KEY,
  max_uses INTEGER NOT NULL DEFAULT 1,
  used_count INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT,
  revoked INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);

CREATE TABLE IF NOT EXISTS bot_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

const DAILY_MATCH_STATS_BUSINESS_COLS = `
  match_id, account_id, gaming_date, pubg_name, display_name, roster_id,
  rank, total_teams, won, map_zh, mode_label,
  started_at_ms, finished_at_ms, duration_sec,
  kills, assists, deaths, dbnos, damage_dealt, revives,
  survival_time_sec, headshot_kills, longest_kill,
  heals, boosts, heal_amount,
  throwable_pickups, throwables_used, throwable_damage, throwable_kills,
  friendly_fire_damage, died_outside_safe_zone, self_killed,
  telemetry_degraded, recorded_at
`;

const CHANNEL_META_PLACEHOLDERS = CHANNEL_SCOPED_EXACT_META_KEYS.map(() => '?').join(', ');
// Use substr() instead of LIKE so underscores in the prefix are matched literally and case-sensitively.
const CHANNEL_SCOPED_META_WHERE = `(key IN (${CHANNEL_META_PLACEHOLDERS}) OR substr(key, 1, ${CHANNEL_SCOPED_PREFIX_META_KEY.length}) = ?)`;
const CHANNEL_SCOPED_META_PARAMS: readonly string[] = [
  ...CHANNEL_SCOPED_EXACT_META_KEYS,
  CHANNEL_SCOPED_PREFIX_META_KEY,
];

function formatBackupTimestamp(iso: string): string {
  const normalized = new Date(iso).toISOString();
  return normalized.slice(0, 19).replace(/[-:]/g, '');
}

function escapeSqlStringLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

function isFileBackedDbPath(dbPath: string): boolean {
  return dbPath !== ':memory:' && !dbPath.startsWith('file:');
}

export function getUserVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
  return Number(row?.user_version ?? 0);
}

export function assertSupportedSchemaVersion(db: DatabaseSync): number {
  const version = getUserVersion(db);
  if (version > SCHEMA_VERSION) {
    throw new Error(
      `Unsupported SQLite schema version ${version} (max supported: ${SCHEMA_VERSION}). Refusing to open database to prevent downgrade corruption.`,
    );
  }
  return version;
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName);
  return row !== undefined;
}

function countRows(db: DatabaseSync, tableName: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS cnt FROM "${tableName}"`).get() as { cnt: number };
  return Number(row.cnt);
}

function runDefaultImmediateTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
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
  }
}

export function createV1ColdBackup(
  db: DatabaseSync,
  dbPath: string,
  nowIso: string,
  logger?: DatabaseLogger,
): string {
  const timestamp = formatBackupTimestamp(nowIso);
  const backupPath = `${dbPath}.bak.v1.${timestamp}`;
  const escapedPath = escapeSqlStringLiteral(backupPath);

  try {
    db.exec(`VACUUM INTO '${escapedPath}'`);
    chmodSync(backupPath, 0o600);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    logger?.error?.({ dbPath, backupPath, error: detail }, 'Failed to create v1 database backup');
    throw new Error(
      `Aborting v1 -> v2 migration: failed to create cold backup at "${backupPath}" (${detail})`,
    );
  }

  logger?.info?.({ dbPath, backupPath }, 'Created SQLite v1 cold backup before v2 migration');
  return backupPath;
}

function listColumnNames(db: DatabaseSync, tableName: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info("${tableName}")`).all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function addMissingColumns(
  db: DatabaseSync,
  tableName: string,
  columns: ReadonlyArray<readonly [string, string]>,
): void {
  const existingCols = listColumnNames(db, tableName);
  for (const [colName, colDef] of columns) {
    if (!existingCols.has(colName)) {
      db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${colName} ${colDef};`);
    }
  }
}

function applyV2ToV3SchemaChanges(db: DatabaseSync): void {
  addMissingColumns(db, 'daily_match_stats', V3_DAILY_MATCH_STATS_NEW_COLUMNS);

  const channelCols = listColumnNames(db, 'channels');
  if (!channelCols.has('monthly_summary_enabled')) {
    db.exec('ALTER TABLE channels ADD COLUMN monthly_summary_enabled INTEGER NOT NULL DEFAULT 1;');
  }

  db.exec(V3_ADDITIONS_SQL);
  db.exec('PRAGMA user_version = 3;');
}

function applyV3ToV4SchemaChanges(db: DatabaseSync): void {
  addMissingColumns(db, 'channels', V4_CHANNELS_NEW_COLUMNS);
  addMissingColumns(db, 'channel_players', V4_CHANNEL_PLAYERS_NEW_COLUMNS);
  addMissingColumns(db, 'invite_codes', V4_INVITE_CODES_NEW_COLUMNS);
  db.exec(V4_ADDITIONS_SQL);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
}

export function runMigrations(
  db: DatabaseSync,
  dbPath: string,
  options: OpenDatabaseOptions = {},
  runInTransaction: <T>(database: DatabaseSync, fn: () => T) => T = runDefaultImmediateTransaction,
): MigrationResult {
  const userVersion = assertSupportedSchemaVersion(db);
  if (userVersion === SCHEMA_VERSION) {
    return { action: 'noop_v4' };
  }

  // Incremental v3 -> v4 upgrade: idempotent ALTER TABLE + new tables/indexes, NO automatic VACUUM INTO.
  if (userVersion === 3) {
    runInTransaction(db, () => {
      applyV3ToV4SchemaChanges(db);
    });
    options.logger?.info?.(
      { schemaVersion: SCHEMA_VERSION },
      'Migrated SQLite database from v3 to v4',
    );
    return { action: 'migrated_v3_to_v4' };
  }

  // Chained v2 -> v3 -> v4 upgrade: single atomic transaction, NO automatic VACUUM INTO.
  if (userVersion === 2) {
    runInTransaction(db, () => {
      applyV2ToV3SchemaChanges(db);
      applyV3ToV4SchemaChanges(db);
    });
    options.logger?.info?.(
      { schemaVersion: SCHEMA_VERSION },
      'Migrated SQLite database from v2 to v4',
    );
    return { action: 'migrated_v2_to_v4' };
  }

  const hasLegacyPlayers = tableExists(db, 'players');
  const hasChannelPlayers = tableExists(db, 'channel_players');

  // Fresh database (or v2/v3/v4-shaped DB missing user_version without legacy players table).
  if (!hasLegacyPlayers) {
    runInTransaction(db, () => {
      db.exec(V2_SCHEMA_SQL);
      applyV2ToV3SchemaChanges(db);
      applyV3ToV4SchemaChanges(db);
    });
    if (!hasChannelPlayers) {
      options.logger?.info?.(
        { schemaVersion: SCHEMA_VERSION },
        'Initialized fresh SQLite v4 schema',
      );
    }
    return { action: 'initialized_v4' };
  }

  const hasProcessedMatches = tableExists(db, 'processed_matches');
  const hasDailyMatchStats = tableExists(db, 'daily_match_stats');
  const hasBotMeta = tableExists(db, 'bot_meta');

  const legacyPlayersCount = countRows(db, 'players');
  const legacyMatchesCount = hasProcessedMatches ? countRows(db, 'processed_matches') : 0;
  const legacyDailyStatsCount = hasDailyMatchStats ? countRows(db, 'daily_match_stats') : 0;
  const legacyChannelMetaCount = hasBotMeta
    ? Number(
        (
          db
            .prepare(`SELECT COUNT(*) AS cnt FROM bot_meta WHERE ${CHANNEL_SCOPED_META_WHERE}`)
            .get(...CHANNEL_SCOPED_META_PARAMS) as { cnt: number }
        ).cnt,
      )
    : 0;

  const hasLegacyData =
    legacyPlayersCount > 0 ||
    legacyMatchesCount > 0 ||
    legacyDailyStatsCount > 0 ||
    legacyChannelMetaCount > 0;

  const legacyPrimaryChannelId = options.legacyPrimaryChannelId?.trim() || undefined;
  if (hasLegacyData && !legacyPrimaryChannelId) {
    throw new Error(
      'Cannot migrate non-empty SQLite v1 database to v2 without legacyPrimaryChannelId. Set KOOK_CHANNEL_ID in .env or mark legacyPrimary: true in channels.json.',
    );
  }

  // Create backup only after preconditions pass so missing KOOK_CHANNEL_ID cannot fill disk on restart loops.
  const nowIso = (options.nowIso ?? (() => new Date().toISOString()))();
  let backupPath: string | undefined;
  if (isFileBackedDbPath(dbPath)) {
    backupPath = createV1ColdBackup(db, dbPath, nowIso, options.logger);
  }

  runInTransaction(db, () => {
    db.exec('ALTER TABLE players RENAME TO _v1_players;');
    if (hasProcessedMatches) {
      db.exec('ALTER TABLE processed_matches RENAME TO _v1_processed_matches;');
    }
    if (hasDailyMatchStats) {
      db.exec('ALTER TABLE daily_match_stats RENAME TO _v1_daily_match_stats;');
    }

    db.exec(V2_SCHEMA_SQL);

    if (legacyPrimaryChannelId) {
      if (legacyPlayersCount > 0) {
        db.prepare(
          `INSERT INTO channel_players (
             channel_id, account_id, pubg_name, platform, display_name,
             kook_user_id, is_active, created_at, updated_at
           )
           SELECT
             ?, account_id, pubg_name, platform, display_name,
             kook_user_id, is_active, created_at, updated_at
           FROM _v1_players`,
        ).run(legacyPrimaryChannelId);
      }

      if (hasProcessedMatches && legacyMatchesCount > 0) {
        db.prepare(
          `INSERT INTO processed_matches (
             channel_id, match_id, roster_id, status, retry_count, last_error, updated_at
           )
           SELECT
             ?, match_id, roster_id, status, retry_count, last_error, updated_at
           FROM _v1_processed_matches`,
        ).run(legacyPrimaryChannelId);
      }

      if (hasDailyMatchStats && legacyDailyStatsCount > 0) {
        db.prepare(
          `INSERT INTO daily_match_stats (
             channel_id, ${DAILY_MATCH_STATS_BUSINESS_COLS}
           )
           SELECT
             ?, ${DAILY_MATCH_STATS_BUSINESS_COLS}
           FROM _v1_daily_match_stats`,
        ).run(legacyPrimaryChannelId);
      }

      if (hasBotMeta && legacyChannelMetaCount > 0) {
        db.prepare(
          `INSERT INTO channel_meta (channel_id, key, value)
           SELECT ?, key, value
           FROM bot_meta
           WHERE ${CHANNEL_SCOPED_META_WHERE}
           ON CONFLICT(channel_id, key) DO UPDATE SET value = excluded.value`,
        ).run(legacyPrimaryChannelId, ...CHANNEL_SCOPED_META_PARAMS);

        db.prepare(`DELETE FROM bot_meta WHERE ${CHANNEL_SCOPED_META_WHERE}`).run(
          ...CHANNEL_SCOPED_META_PARAMS,
        );
      }

      db.prepare(
        `INSERT INTO bot_meta (key, value)
         VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).run(MIGRATED_LEGACY_CHANNEL_ID_KEY, legacyPrimaryChannelId);
    }

    db.prepare(
      `INSERT INTO bot_meta (key, value)
       VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(MIGRATED_FROM_V1_AT_KEY, nowIso);

    db.exec('DROP TABLE _v1_players;');
    if (hasProcessedMatches) {
      db.exec('DROP TABLE _v1_processed_matches;');
    }
    if (hasDailyMatchStats) {
      db.exec('DROP TABLE _v1_daily_match_stats;');
    }

    // Chained v1 -> v2 -> v3 -> v4 inside the same atomic transaction.
    db.exec('PRAGMA user_version = 2;');
    applyV2ToV3SchemaChanges(db);
    applyV3ToV4SchemaChanges(db);
  });

  const migratedCounts = {
    players: legacyPlayersCount,
    processedMatches: legacyMatchesCount,
    dailyMatchStats: legacyDailyStatsCount,
    channelMeta: legacyChannelMetaCount,
  };

  options.logger?.info?.(
    {
      backupPath,
      legacyPrimaryChannelId,
      migratedCounts,
    },
    'Migrated SQLite database from v1 to v4',
  );

  return {
    action: 'migrated_v1_to_v4',
    ...(backupPath !== undefined ? { backupPath } : {}),
    ...(legacyPrimaryChannelId !== undefined ? { legacyPrimaryChannelId } : {}),
    migratedCounts,
  };
}
