import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { withTransaction } from './db.js';

export const DEFAULT_GAMING_DAY_RESET_HOUR = 6;
export const DEFAULT_DAILY_STATS_PURGE_BATCH_SIZE = 1000;

const META_KEY_PREFIX = 'daily_summary_last_match_ms:';
const MONTHLY_SUMMARY_SENT_PREFIX = 'monthly_summary_sent:';
const META_KEY_PREFIX_LEN = META_KEY_PREFIX.length; // 28
const MONTHLY_SENT_PREFIX_LEN = MONTHLY_SUMMARY_SENT_PREFIX.length; // 21

export interface DailyMatchPlayerRecord {
  matchId: string;
  accountId: string;
  gamingDate: string;
  pubgName: string;
  displayName: string | null;
  rosterId: string;
  rank: number;
  totalTeams: number;
  won: boolean;
  mapZh: string;
  modeLabel: string;
  startedAtMs: number;
  finishedAtMs: number;
  durationSec: number;
  kills: number;
  assists: number;
  deaths: number;
  dbnos: number;
  damageDealt: number;
  revives: number;
  survivalTimeSec: number;
  headshotKills: number;
  longestKill: number;
  heals: number;
  boosts: number;
  healAmount: number;
  throwablePickups: number;
  throwablesUsed: number;
  throwableDamage: number;
  throwableKills: number;
  friendlyFireDamage: number;
  diedOutsideSafeZone: boolean;
  selfKilled: boolean;
  telemetryDegraded: boolean;
  weaponsAcquired?: number;
  walkDistance?: number;
  rideDistance?: number;
  swimDistance?: number;
  roadKills?: number;
  vehicleDestroys?: number;
  meleeKills?: number;
  meleeDamage?: number;
  crossbowKills?: number;
  crossbowDamage?: number;
  vehicleImpactKills?: number;
  vehicleImpactDamage?: number;
  vehicleExplosionKills?: number;
  vehicleExplosionDamage?: number;
  medPickups?: number;
  boostPickups?: number;
  smokePickups?: number;
  lv3GearPickups?: number;
  endgameThrowablesUsed?: number;
  nearestTeammateAtDeathM?: number | null;
  nonGunBreakdownJson?: string | null;
}

interface RawDailyMatchStatRow {
  match_id: string;
  account_id: string;
  gaming_date: string;
  pubg_name: string;
  display_name: string | null;
  roster_id: string;
  rank: number;
  total_teams: number;
  won: number;
  map_zh: string;
  mode_label: string;
  started_at_ms: number;
  finished_at_ms: number;
  duration_sec: number;
  kills: number;
  assists: number;
  deaths: number;
  dbnos: number;
  damage_dealt: number;
  revives: number;
  survival_time_sec: number;
  headshot_kills: number;
  longest_kill: number;
  heals: number;
  boosts: number;
  heal_amount: number;
  throwable_pickups: number;
  throwables_used: number;
  throwable_damage: number;
  throwable_kills: number;
  friendly_fire_damage: number;
  died_outside_safe_zone: number;
  self_killed: number;
  telemetry_degraded: number;
  weapons_acquired: number;
  walk_distance: number;
  ride_distance: number;
  swim_distance: number;
  road_kills: number;
  vehicle_destroys: number;
  melee_kills: number;
  melee_damage: number;
  crossbow_kills: number;
  crossbow_damage: number;
  vehicle_impact_kills: number;
  vehicle_impact_damage: number;
  vehicle_explosion_kills: number;
  vehicle_explosion_damage: number;
  med_pickups: number;
  boost_pickups: number;
  smoke_pickups: number;
  lv3_gear_pickups: number;
  endgame_throwables_used: number;
  nearest_teammate_at_death_m: number | null;
  non_gun_breakdown_json: string | null;
}

export interface ChannelMonthEntry {
  channelId: string;
  yearMonth: string;
}

const DATE_PARTS_FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();

function getDatePartsFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = DATE_PARTS_FORMATTER_CACHE.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
    });
    DATE_PARTS_FORMATTER_CACHE.set(timezone, fmt);
  }
  return fmt;
}

/**
 * Computes the logical gaming date key (`YYYY-MM-DD`) for a timestamp in `timezone`.
 * Hours before `resetHour` (default 06:00 local time) roll back to the previous calendar day
 * so late-night sessions crossing midnight (e.g. 21:00 ~ 01:30) stay grouped in one day.
 */
export function getGamingDateKey(
  timestampMs: number,
  timezone: string,
  resetHour = DEFAULT_GAMING_DAY_RESET_HOUR,
): string {
  const safeMs = Number.isFinite(timestampMs) ? timestampMs : Date.now();
  const parts = getDatePartsFormatter(timezone).formatToParts(new Date(safeMs));
  let year = 1970;
  let month = 1;
  let day = 1;
  let hour = 0;

  for (const part of parts) {
    if (part.type === 'year') {
      year = Number.parseInt(part.value, 10);
    } else if (part.type === 'month') {
      month = Number.parseInt(part.value, 10);
    } else if (part.type === 'day') {
      day = Number.parseInt(part.value, 10);
    } else if (part.type === 'hour') {
      const parsed = Number.parseInt(part.value, 10);
      hour = parsed === 24 ? 0 : parsed;
    }
  }

  const normalizedDate = new Date(
    Date.UTC(year, month - 1, hour < resetHour ? day - 1 : day, 12, 0, 0, 0),
  );
  const y = normalizedDate.getUTCFullYear();
  const m = String(normalizedDate.getUTCMonth() + 1).padStart(2, '0');
  const d = String(normalizedDate.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function mapRow(row: RawDailyMatchStatRow): DailyMatchPlayerRecord {
  return {
    matchId: row.match_id,
    accountId: row.account_id,
    gamingDate: row.gaming_date,
    pubgName: row.pubg_name,
    displayName: row.display_name,
    rosterId: row.roster_id,
    rank: row.rank,
    totalTeams: row.total_teams,
    won: row.won === 1,
    mapZh: row.map_zh,
    modeLabel: row.mode_label,
    startedAtMs: row.started_at_ms,
    finishedAtMs: row.finished_at_ms,
    durationSec: row.duration_sec,
    kills: row.kills,
    assists: row.assists,
    deaths: row.deaths,
    dbnos: row.dbnos,
    damageDealt: row.damage_dealt,
    revives: row.revives,
    survivalTimeSec: row.survival_time_sec,
    headshotKills: row.headshot_kills,
    longestKill: row.longest_kill,
    heals: row.heals,
    boosts: row.boosts,
    healAmount: row.heal_amount,
    throwablePickups: row.throwable_pickups,
    throwablesUsed: row.throwables_used,
    throwableDamage: row.throwable_damage,
    throwableKills: row.throwable_kills,
    friendlyFireDamage: row.friendly_fire_damage,
    diedOutsideSafeZone: row.died_outside_safe_zone === 1,
    selfKilled: row.self_killed === 1,
    telemetryDegraded: row.telemetry_degraded === 1,
    weaponsAcquired: row.weapons_acquired ?? 0,
    walkDistance: row.walk_distance ?? 0,
    rideDistance: row.ride_distance ?? 0,
    swimDistance: row.swim_distance ?? 0,
    roadKills: row.road_kills ?? 0,
    vehicleDestroys: row.vehicle_destroys ?? 0,
    meleeKills: row.melee_kills ?? 0,
    meleeDamage: row.melee_damage ?? 0,
    crossbowKills: row.crossbow_kills ?? 0,
    crossbowDamage: row.crossbow_damage ?? 0,
    vehicleImpactKills: row.vehicle_impact_kills ?? 0,
    vehicleImpactDamage: row.vehicle_impact_damage ?? 0,
    vehicleExplosionKills: row.vehicle_explosion_kills ?? 0,
    vehicleExplosionDamage: row.vehicle_explosion_damage ?? 0,
    medPickups: row.med_pickups ?? 0,
    boostPickups: row.boost_pickups ?? 0,
    smokePickups: row.smoke_pickups ?? 0,
    lv3GearPickups: row.lv3_gear_pickups ?? 0,
    endgameThrowablesUsed: row.endgame_throwables_used ?? 0,
    nearestTeammateAtDeathM: row.nearest_teammate_at_death_m ?? null,
    nonGunBreakdownJson: row.non_gun_breakdown_json ?? null,
  };
}

export function listDistinctChannelMonthsGlobal(db: DatabaseSync): ChannelMonthEntry[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT channel_id, substr(gaming_date, 1, 7) AS year_month
       FROM daily_match_stats
       ORDER BY channel_id ASC, year_month ASC`,
    )
    .all() as Array<{ channel_id: string; year_month: string }>;
  return rows.map((row) => ({ channelId: row.channel_id, yearMonth: row.year_month }));
}

export function listDistinctDailyMetaChannelMonthsGlobal(db: DatabaseSync): ChannelMonthEntry[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT channel_id, substr(key, ?, 7) AS year_month
       FROM channel_meta
       WHERE substr(key, 1, ?) = ?
         AND length(key) >= ?
       ORDER BY channel_id ASC, year_month ASC`,
    )
    .all(
      META_KEY_PREFIX_LEN + 1,
      META_KEY_PREFIX_LEN,
      META_KEY_PREFIX,
      META_KEY_PREFIX_LEN + 7,
    ) as Array<{ channel_id: string; year_month: string }>;
  return rows.map((row) => ({ channelId: row.channel_id, yearMonth: row.year_month }));
}

export function listDistinctMonthlySentChannelsGlobal(db: DatabaseSync): string[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT channel_id
       FROM channel_meta
       WHERE substr(key, 1, ?) = ?
       ORDER BY channel_id ASC`,
    )
    .all(MONTHLY_SENT_PREFIX_LEN, MONTHLY_SUMMARY_SENT_PREFIX) as Array<{ channel_id: string }>;
  return rows.map((row) => row.channel_id);
}

export function hasMonthlySummarySentGlobal(
  db: DatabaseSync,
  channelId: string,
  yearMonth: string,
): boolean {
  const row = db
    .prepare('SELECT 1 FROM channel_meta WHERE channel_id = ? AND key = ? LIMIT 1')
    .get(channelId, `${MONTHLY_SUMMARY_SENT_PREFIX}${yearMonth}`);
  return row !== undefined;
}

export function deleteChannelMonthBatchGlobal(
  db: DatabaseSync,
  channelId: string,
  yearMonth: string,
  batchSize: number = DEFAULT_DAILY_STATS_PURGE_BATCH_SIZE,
): number {
  const effectiveBatchSize = Math.max(1, Math.floor(batchSize));
  const result = db
    .prepare(
      `DELETE FROM daily_match_stats
       WHERE rowid IN (
         SELECT rowid FROM daily_match_stats
         WHERE channel_id = ? AND gaming_date >= ? AND gaming_date <= ?
         LIMIT ?
       )`,
    )
    .run(channelId, `${yearMonth}-01`, `${yearMonth}-31`, effectiveBatchSize);
  return Number(result.changes);
}

export function deleteDailySummaryMetaByMonthGlobal(
  db: DatabaseSync,
  channelId: string,
  yearMonth: string,
): number {
  const result = db
    .prepare(
      `DELETE FROM channel_meta
       WHERE channel_id = ?
         AND substr(key, 1, 28) = 'daily_summary_last_match_ms:'
         AND substr(key, 29, 7) = ?`,
    )
    .run(channelId, yearMonth);
  return Number(result.changes);
}

export function deleteExpiredMonthlySentMetaGlobal(
  db: DatabaseSync,
  channelId: string,
  olderThanYearMonth: string,
): number {
  const result = db
    .prepare(
      `DELETE FROM channel_meta
       WHERE channel_id = ?
         AND substr(key, 1, 21) = 'monthly_summary_sent:'
         AND length(key) = 28
         AND substr(key, 22, 7) GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'
         AND substr(key, 22, 7) < ?`,
    )
    .run(channelId, olderThanYearMonth);
  return Number(result.changes);
}

export class DailyStatsStore {
  readonly channelId: string;
  private readonly db: DatabaseSync;
  private readonly nowIso: () => string;

  private readonly stmtUpsert: StatementSync;
  private readonly stmtListByDate: StatementSync;
  private readonly stmtListByMonth: StatementSync;
  private readonly stmtLatestFinishedAt: StatementSync;
  private readonly stmtGetMeta: StatementSync;
  private readonly stmtSetMeta: StatementSync;

  constructor(
    db: DatabaseSync,
    channelId: string,
    nowIso: () => string = () => new Date().toISOString(),
  ) {
    const normalized = channelId.trim();
    if (!normalized) {
      throw new Error('DailyStatsStore requires a non-empty channelId');
    }
    this.channelId = normalized;
    this.db = db;
    this.nowIso = nowIso;

    this.stmtUpsert = db.prepare(`
      INSERT INTO daily_match_stats (
        channel_id,
        match_id, account_id, gaming_date, pubg_name, display_name, roster_id,
        rank, total_teams, won, map_zh, mode_label,
        started_at_ms, finished_at_ms, duration_sec,
        kills, assists, deaths, dbnos, damage_dealt, revives,
        survival_time_sec, headshot_kills, longest_kill,
        heals, boosts, heal_amount,
        throwable_pickups, throwables_used, throwable_damage, throwable_kills,
        friendly_fire_damage, died_outside_safe_zone, self_killed,
        telemetry_degraded,
        weapons_acquired, walk_distance, ride_distance, swim_distance,
        road_kills, vehicle_destroys,
        melee_kills, melee_damage, crossbow_kills, crossbow_damage,
        vehicle_impact_kills, vehicle_impact_damage,
        vehicle_explosion_kills, vehicle_explosion_damage,
        med_pickups, boost_pickups, smoke_pickups, lv3_gear_pickups,
        endgame_throwables_used, nearest_teammate_at_death_m, non_gun_breakdown_json,
        recorded_at
      ) VALUES (
        ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?,
        ?,
        ?, ?, ?, ?,
        ?, ?,
        ?, ?, ?, ?,
        ?, ?,
        ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?,
        ?
      )
      ON CONFLICT(channel_id, match_id, account_id) DO UPDATE SET
        gaming_date = excluded.gaming_date,
        pubg_name = excluded.pubg_name,
        display_name = excluded.display_name,
        roster_id = excluded.roster_id,
        rank = excluded.rank,
        total_teams = excluded.total_teams,
        won = excluded.won,
        map_zh = excluded.map_zh,
        mode_label = excluded.mode_label,
        started_at_ms = excluded.started_at_ms,
        finished_at_ms = excluded.finished_at_ms,
        duration_sec = excluded.duration_sec,
        kills = excluded.kills,
        assists = excluded.assists,
        deaths = excluded.deaths,
        dbnos = excluded.dbnos,
        damage_dealt = excluded.damage_dealt,
        revives = excluded.revives,
        survival_time_sec = excluded.survival_time_sec,
        headshot_kills = excluded.headshot_kills,
        longest_kill = excluded.longest_kill,
        heals = excluded.heals,
        boosts = excluded.boosts,
        heal_amount = excluded.heal_amount,
        throwable_pickups = excluded.throwable_pickups,
        throwables_used = excluded.throwables_used,
        throwable_damage = excluded.throwable_damage,
        throwable_kills = excluded.throwable_kills,
        friendly_fire_damage = excluded.friendly_fire_damage,
        died_outside_safe_zone = excluded.died_outside_safe_zone,
        self_killed = excluded.self_killed,
        telemetry_degraded = excluded.telemetry_degraded,
        weapons_acquired = excluded.weapons_acquired,
        walk_distance = excluded.walk_distance,
        ride_distance = excluded.ride_distance,
        swim_distance = excluded.swim_distance,
        road_kills = excluded.road_kills,
        vehicle_destroys = excluded.vehicle_destroys,
        melee_kills = excluded.melee_kills,
        melee_damage = excluded.melee_damage,
        crossbow_kills = excluded.crossbow_kills,
        crossbow_damage = excluded.crossbow_damage,
        vehicle_impact_kills = excluded.vehicle_impact_kills,
        vehicle_impact_damage = excluded.vehicle_impact_damage,
        vehicle_explosion_kills = excluded.vehicle_explosion_kills,
        vehicle_explosion_damage = excluded.vehicle_explosion_damage,
        med_pickups = excluded.med_pickups,
        boost_pickups = excluded.boost_pickups,
        smoke_pickups = excluded.smoke_pickups,
        lv3_gear_pickups = excluded.lv3_gear_pickups,
        endgame_throwables_used = excluded.endgame_throwables_used,
        nearest_teammate_at_death_m = excluded.nearest_teammate_at_death_m,
        non_gun_breakdown_json = excluded.non_gun_breakdown_json,
        recorded_at = excluded.recorded_at
    `);

    this.stmtListByDate = db.prepare(`
      SELECT * FROM daily_match_stats
      WHERE channel_id = ? AND gaming_date = ?
      ORDER BY finished_at_ms ASC, match_id ASC, account_id ASC
    `);

    this.stmtListByMonth = db.prepare(`
      SELECT * FROM daily_match_stats
      WHERE channel_id = ? AND gaming_date >= ? AND gaming_date <= ?
      ORDER BY finished_at_ms ASC, match_id ASC, account_id ASC
    `);

    this.stmtLatestFinishedAt = db.prepare(`
      SELECT MAX(finished_at_ms) AS max_finished_at_ms
      FROM daily_match_stats
      WHERE channel_id = ? AND gaming_date = ?
    `);

    this.stmtGetMeta = db.prepare(
      'SELECT value FROM channel_meta WHERE channel_id = ? AND key = ?',
    );
    this.stmtSetMeta = db.prepare(`
      INSERT INTO channel_meta (channel_id, key, value) VALUES (?, ?, ?)
      ON CONFLICT(channel_id, key) DO UPDATE SET value = excluded.value
    `);
  }

  recordMatchPlayerStats(records: readonly DailyMatchPlayerRecord[]): void {
    if (records.length === 0) {
      return;
    }
    const recordedAt = this.nowIso();
    withTransaction(this.db, () => {
      for (const r of records) {
        this.stmtUpsert.run(
          this.channelId,
          r.matchId,
          r.accountId,
          r.gamingDate,
          r.pubgName,
          r.displayName,
          r.rosterId,
          r.rank,
          r.totalTeams,
          r.won ? 1 : 0,
          r.mapZh,
          r.modeLabel,
          r.startedAtMs,
          r.finishedAtMs,
          r.durationSec,
          r.kills,
          r.assists,
          r.deaths,
          r.dbnos,
          r.damageDealt,
          r.revives,
          r.survivalTimeSec,
          r.headshotKills,
          r.longestKill,
          r.heals,
          r.boosts,
          r.healAmount,
          r.throwablePickups,
          r.throwablesUsed,
          r.throwableDamage,
          r.throwableKills,
          r.friendlyFireDamage,
          r.diedOutsideSafeZone ? 1 : 0,
          r.selfKilled ? 1 : 0,
          r.telemetryDegraded ? 1 : 0,
          r.weaponsAcquired ?? 0,
          r.walkDistance ?? 0,
          r.rideDistance ?? 0,
          r.swimDistance ?? 0,
          r.roadKills ?? 0,
          r.vehicleDestroys ?? 0,
          r.meleeKills ?? 0,
          r.meleeDamage ?? 0,
          r.crossbowKills ?? 0,
          r.crossbowDamage ?? 0,
          r.vehicleImpactKills ?? 0,
          r.vehicleImpactDamage ?? 0,
          r.vehicleExplosionKills ?? 0,
          r.vehicleExplosionDamage ?? 0,
          r.medPickups ?? 0,
          r.boostPickups ?? 0,
          r.smokePickups ?? 0,
          r.lv3GearPickups ?? 0,
          r.endgameThrowablesUsed ?? 0,
          r.nearestTeammateAtDeathM ?? null,
          r.nonGunBreakdownJson ?? null,
          recordedAt,
        );
      }
    });
  }

  listByGamingDate(gamingDate: string): DailyMatchPlayerRecord[] {
    const rows = this.stmtListByDate.all(
      this.channelId,
      gamingDate,
    ) as unknown as RawDailyMatchStatRow[];
    return rows.map(mapRow);
  }

  listByMonth(yearMonth: string): DailyMatchPlayerRecord[] {
    const rows = this.stmtListByMonth.all(
      this.channelId,
      `${yearMonth}-01`,
      `${yearMonth}-31`,
    ) as unknown as RawDailyMatchStatRow[];
    return rows.map(mapRow);
  }

  getLatestFinishedAtMs(gamingDate: string): number | null {
    const row = this.stmtLatestFinishedAt.get(this.channelId, gamingDate) as
      | { max_finished_at_ms: number | null }
      | undefined;
    return typeof row?.max_finished_at_ms === 'number' && Number.isFinite(row.max_finished_at_ms)
      ? row.max_finished_at_ms
      : null;
  }

  getLastSummarizedFinishedAtMs(gamingDate: string): number | null {
    const row = this.stmtGetMeta.get(this.channelId, `${META_KEY_PREFIX}${gamingDate}`) as
      | { value: string }
      | undefined;
    if (!row?.value) {
      return null;
    }
    const parsed = Number.parseInt(row.value, 10);
    return Number.isFinite(parsed) ? parsed : null;
  }

  hasUnsummarizedMatches(gamingDate: string): boolean {
    const latestMs = this.getLatestFinishedAtMs(gamingDate);
    if (latestMs === null) {
      return false;
    }
    const lastSummarizedMs = this.getLastSummarizedFinishedAtMs(gamingDate);
    return lastSummarizedMs === null || latestMs > lastSummarizedMs;
  }

  markDailySummarySent(gamingDate: string, latestFinishedAtMs: number): void {
    this.stmtSetMeta.run(
      this.channelId,
      `${META_KEY_PREFIX}${gamingDate}`,
      String(Math.round(latestFinishedAtMs)),
    );
  }

  getMonthlySummarySent(yearMonth: string): string | null {
    const row = this.stmtGetMeta.get(
      this.channelId,
      `${MONTHLY_SUMMARY_SENT_PREFIX}${yearMonth}`,
    ) as { value: string } | undefined;
    return row?.value !== undefined ? String(row.value) : null;
  }

  markMonthlySummarySent(yearMonth: string, value: string): void {
    this.stmtSetMeta.run(
      this.channelId,
      `${MONTHLY_SUMMARY_SENT_PREFIX}${yearMonth}`,
      value,
    );
  }

  static listDistinctChannelMonthsGlobal(db: DatabaseSync): ChannelMonthEntry[] {
    return listDistinctChannelMonthsGlobal(db);
  }

  static listDistinctDailyMetaChannelMonthsGlobal(db: DatabaseSync): ChannelMonthEntry[] {
    return listDistinctDailyMetaChannelMonthsGlobal(db);
  }

  static listDistinctMonthlySentChannelsGlobal(db: DatabaseSync): string[] {
    return listDistinctMonthlySentChannelsGlobal(db);
  }

  static hasMonthlySummarySentGlobal(
    db: DatabaseSync,
    channelId: string,
    yearMonth: string,
  ): boolean {
    return hasMonthlySummarySentGlobal(db, channelId, yearMonth);
  }

  static deleteChannelMonthBatchGlobal(
    db: DatabaseSync,
    channelId: string,
    yearMonth: string,
    batchSize: number = DEFAULT_DAILY_STATS_PURGE_BATCH_SIZE,
  ): number {
    return deleteChannelMonthBatchGlobal(db, channelId, yearMonth, batchSize);
  }

  static deleteDailySummaryMetaByMonthGlobal(
    db: DatabaseSync,
    channelId: string,
    yearMonth: string,
  ): number {
    return deleteDailySummaryMetaByMonthGlobal(db, channelId, yearMonth);
  }

  static deleteExpiredMonthlySentMetaGlobal(
    db: DatabaseSync,
    channelId: string,
    olderThanYearMonth: string,
  ): number {
    return deleteExpiredMonthlySentMetaGlobal(db, channelId, olderThanYearMonth);
  }
}
