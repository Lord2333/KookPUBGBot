import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { withTransaction } from './db.js';

export const DEFAULT_GAMING_DAY_RESET_HOUR = 6;
const META_KEY_PREFIX = 'daily_summary_last_match_ms:';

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
  };
}

export class DailyStatsStore {
  readonly channelId: string;
  private readonly db: DatabaseSync;
  private readonly nowIso: () => string;

  private readonly stmtUpsert: StatementSync;
  private readonly stmtListByDate: StatementSync;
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
        telemetry_degraded, recorded_at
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
        ?, ?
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
        recorded_at = excluded.recorded_at
    `);

    this.stmtListByDate = db.prepare(`
      SELECT * FROM daily_match_stats
      WHERE channel_id = ? AND gaming_date = ?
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
}
