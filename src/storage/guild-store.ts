import type { DatabaseSync } from 'node:sqlite';

export type OnboardingDmStatus =
  | 'not_needed'
  | 'sent_code'
  | 'sent_guide'
  | 'dm_failed'
  | 'claimed'
  | 'blocked';

export interface GuildRecord {
  guildId: string;
  name: string;
  icon: string | null;
  topic: string | null;
  region: string | null;
  ownerKookId: string | null;
  defaultChannelId: string | null;
  joinedAt: string | null;
  exitedAt: string | null;
  purgeAfterAt: string | null;
  inviteStateTag: string | null;
  onboardingDmStatus: OnboardingDmStatus;
  lastSyncedAt: string | null;
  updatedAt: string;
}

export interface UpsertGuildInput {
  guildId: string;
  name: string;
  icon?: string | null;
  topic?: string | null;
  region?: string | null;
  ownerKookId?: string | null;
  defaultChannelId?: string | null;
  joinedAt?: string | null;
  inviteStateTag?: string | null;
  onboardingDmStatus?: OnboardingDmStatus;
  lastSyncedAt?: string | null;
  /** Defaults to true so re-joining or guild/list sync always clears exit grace period flags. */
  clearExited?: boolean;
}

export interface GuildListFilter {
  page?: number;
  pageSize?: number;
  search?: string;
  includeExited?: boolean;
  onboardingDmStatus?: OnboardingDmStatus;
}

export interface BlacklistGuildRecord {
  guildId: string;
  guildName: string | null;
  reason: string | null;
  blockedBy: string;
  autoRejectedCount: number;
  createdAt: string;
}

export interface AddBlacklistInput {
  guildId: string;
  guildName?: string | null;
  reason?: string | null;
  blockedBy: string;
}

export interface PaginatedResult<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  pageTotal: number;
}

export class GuildAlreadyBlacklistedError extends Error {
  readonly guildId: string;

  constructor(guildId: string) {
    super(`Guild is already blacklisted: ${guildId}`);
    this.name = 'GuildAlreadyBlacklistedError';
    this.guildId = guildId;
  }
}

interface RawGuildRow {
  guild_id: string;
  name: string;
  icon: string | null;
  topic: string | null;
  region: string | null;
  owner_kook_id: string | null;
  default_channel_id: string | null;
  joined_at: string | null;
  exited_at: string | null;
  purge_after_at: string | null;
  invite_state_tag: string | null;
  onboarding_dm_status: OnboardingDmStatus;
  last_synced_at: string | null;
  updated_at: string;
}

interface RawBlacklistRow {
  guild_id: string;
  guild_name: string | null;
  reason: string | null;
  blocked_by: string;
  auto_rejected_count: number;
  created_at: string;
}

const GUILD_COLUMNS = `
  guild_id, name, icon, topic, region, owner_kook_id, default_channel_id,
  joined_at, exited_at, purge_after_at, invite_state_tag, onboarding_dm_status,
  last_synced_at, updated_at
`;

const BLACKLIST_COLUMNS = `
  guild_id, guild_name, reason, blocked_by, auto_rejected_count, created_at
`;

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, '\\$&');
}

function isUniqueConstraintError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const errcode = (error as { errcode?: unknown }).errcode;
  if (errcode === 1555 || errcode === 2067) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed|PRIMARY KEY constraint failed/i.test(message);
}

function mapGuildRow(row: RawGuildRow): GuildRecord {
  return {
    guildId: row.guild_id,
    name: row.name,
    icon: row.icon,
    topic: row.topic,
    region: row.region,
    ownerKookId: row.owner_kook_id,
    defaultChannelId: row.default_channel_id,
    joinedAt: row.joined_at,
    exitedAt: row.exited_at,
    purgeAfterAt: row.purge_after_at,
    inviteStateTag: row.invite_state_tag,
    onboardingDmStatus: row.onboarding_dm_status,
    lastSyncedAt: row.last_synced_at,
    updatedAt: row.updated_at,
  };
}

function mapBlacklistRow(row: RawBlacklistRow): BlacklistGuildRecord {
  return {
    guildId: row.guild_id,
    guildName: row.guild_name,
    reason: row.reason,
    blockedBy: row.blocked_by,
    autoRejectedCount: Number(row.auto_rejected_count),
    createdAt: row.created_at,
  };
}

/**
 * Storage layer for KOOK guild mirrors (`guilds`), 7-day exit grace tracking,
 * and the guild blacklist (`guild_blacklist`).
 */
export class GuildStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly nowIso: () => string = () => new Date().toISOString(),
  ) {}

  upsertGuild(input: UpsertGuildInput): GuildRecord {
    const guildId = input.guildId.trim();
    const name = input.name.trim();
    if (!guildId) {
      throw new Error('guildId must be a non-empty string');
    }
    if (!name) {
      throw new Error('guild name must be a non-empty string');
    }

    const existing = this.getById(guildId);
    const shouldClearExited = input.clearExited !== false;
    const now = this.nowIso();

    const icon = input.icon !== undefined ? input.icon : (existing?.icon ?? null);
    const topic = input.topic !== undefined ? input.topic : (existing?.topic ?? null);
    const region = input.region !== undefined ? input.region : (existing?.region ?? null);
    const ownerKookId =
      input.ownerKookId !== undefined ? input.ownerKookId : (existing?.ownerKookId ?? null);
    const defaultChannelId =
      input.defaultChannelId !== undefined
        ? input.defaultChannelId
        : (existing?.defaultChannelId ?? null);
    const joinedAt = input.joinedAt !== undefined ? input.joinedAt : (existing?.joinedAt ?? null);
    const inviteStateTag =
      input.inviteStateTag !== undefined
        ? input.inviteStateTag
        : (existing?.inviteStateTag ?? null);
    const onboardingDmStatus =
      input.onboardingDmStatus ?? existing?.onboardingDmStatus ?? 'not_needed';
    const lastSyncedAt =
      input.lastSyncedAt !== undefined ? input.lastSyncedAt : (existing?.lastSyncedAt ?? null);
    const exitedAt = shouldClearExited ? null : (existing?.exitedAt ?? null);
    const purgeAfterAt = shouldClearExited ? null : (existing?.purgeAfterAt ?? null);

    this.db
      .prepare(
        `INSERT INTO guilds (
           guild_id, name, icon, topic, region, owner_kook_id, default_channel_id,
           joined_at, exited_at, purge_after_at, invite_state_tag, onboarding_dm_status,
           last_synced_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(guild_id) DO UPDATE SET
           name = excluded.name,
           icon = excluded.icon,
           topic = excluded.topic,
           region = excluded.region,
           owner_kook_id = excluded.owner_kook_id,
           default_channel_id = excluded.default_channel_id,
           joined_at = excluded.joined_at,
           exited_at = excluded.exited_at,
           purge_after_at = excluded.purge_after_at,
           invite_state_tag = excluded.invite_state_tag,
           onboarding_dm_status = excluded.onboarding_dm_status,
           last_synced_at = excluded.last_synced_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        guildId,
        name,
        icon,
        topic,
        region,
        ownerKookId,
        defaultChannelId,
        joinedAt,
        exitedAt,
        purgeAfterAt,
        inviteStateTag,
        onboardingDmStatus,
        lastSyncedAt,
        now,
      );

    return this.getById(guildId)!;
  }

  getById(guildId: string): GuildRecord | null {
    const row = this.db
      .prepare(`SELECT ${GUILD_COLUMNS} FROM guilds WHERE guild_id = ?`)
      .get(guildId) as unknown as RawGuildRow | undefined;
    return row ? mapGuildRow(row) : null;
  }

  listFiltered(filter: GuildListFilter = {}): PaginatedResult<GuildRecord> {
    const page = Math.max(1, Math.floor(filter.page ?? 1));
    const pageSize = Math.min(100, Math.max(1, Math.floor(filter.pageSize ?? 20)));
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (filter.includeExited === false) {
      conditions.push('exited_at IS NULL');
    }
    if (filter.onboardingDmStatus !== undefined) {
      conditions.push('onboarding_dm_status = ?');
      params.push(filter.onboardingDmStatus);
    }
    if (filter.search !== undefined && filter.search.trim().length > 0) {
      const pattern = `%${escapeLikePattern(filter.search.trim())}%`;
      conditions.push(
        "(guild_id LIKE ? ESCAPE '\\' OR name LIKE ? COLLATE NOCASE ESCAPE '\\' OR COALESCE(owner_kook_id, '') LIKE ? ESCAPE '\\')",
      );
      params.push(pattern, pattern, pattern);
    }

    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM guilds ${whereSql}`)
      .get(...params) as { cnt: number };
    const total = Number(countRow.cnt);
    const pageTotal = total === 0 ? 0 : Math.ceil(total / pageSize);
    const offset = (page - 1) * pageSize;

    const rows = this.db
      .prepare(
        `SELECT ${GUILD_COLUMNS}
         FROM guilds
         ${whereSql}
         ORDER BY updated_at DESC, guild_id ASC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, pageSize, offset) as unknown as RawGuildRow[];

    return {
      items: rows.map(mapGuildRow),
      total,
      page,
      pageSize,
      pageTotal,
    };
  }

  markExited(guildId: string, exitedAtIso: string, purgeAfterAtIso: string): boolean {
    const exitedAt = new Date(exitedAtIso).toISOString();
    const purgeAfterAt = new Date(purgeAfterAtIso).toISOString();
    const result = this.db
      .prepare(
        `UPDATE guilds
         SET exited_at = COALESCE(exited_at, ?),
             purge_after_at = COALESCE(purge_after_at, ?),
             updated_at = ?
         WHERE guild_id = ?`,
      )
      .run(exitedAt, purgeAfterAt, this.nowIso(), guildId);
    return Number(result.changes) > 0;
  }

  clearExited(guildId: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE guilds
         SET exited_at = NULL, purge_after_at = NULL, updated_at = ?
         WHERE guild_id = ?`,
      )
      .run(this.nowIso(), guildId);
    return Number(result.changes) > 0;
  }

  updateOnboardingDmStatus(guildId: string, status: OnboardingDmStatus): boolean {
    const result = this.db
      .prepare(
        `UPDATE guilds
         SET onboarding_dm_status = ?, updated_at = ?
         WHERE guild_id = ?`,
      )
      .run(status, this.nowIso(), guildId);
    return Number(result.changes) > 0;
  }

  listExpiredExitedGuilds(nowIso: string): GuildRecord[] {
    const effectiveNow = new Date(nowIso).toISOString();
    const rows = this.db
      .prepare(
        `SELECT ${GUILD_COLUMNS}
         FROM guilds
         WHERE exited_at IS NOT NULL
           AND purge_after_at IS NOT NULL
           AND purge_after_at <= ?
         ORDER BY purge_after_at ASC, guild_id ASC`,
      )
      .all(effectiveNow) as unknown as RawGuildRow[];
    return rows.map(mapGuildRow);
  }

  clearPurgeAfter(guildId: string): boolean {
    const result = this.db
      .prepare('UPDATE guilds SET purge_after_at = NULL, updated_at = ? WHERE guild_id = ?')
      .run(this.nowIso(), guildId);
    return Number(result.changes) > 0;
  }

  // ---- Blacklist ----

  listBlacklist(filter: { page?: number; pageSize?: number; search?: string } = {}): PaginatedResult<BlacklistGuildRecord> {
    const page = Math.max(1, Math.floor(filter.page ?? 1));
    const pageSize = Math.min(100, Math.max(1, Math.floor(filter.pageSize ?? 20)));
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (filter.search !== undefined && filter.search.trim().length > 0) {
      const pattern = `%${escapeLikePattern(filter.search.trim())}%`;
      conditions.push(
        "(guild_id LIKE ? ESCAPE '\\' OR COALESCE(guild_name, '') LIKE ? COLLATE NOCASE ESCAPE '\\' OR COALESCE(reason, '') LIKE ? COLLATE NOCASE ESCAPE '\\')",
      );
      params.push(pattern, pattern, pattern);
    }

    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM guild_blacklist ${whereSql}`)
      .get(...params) as { cnt: number };
    const total = Number(countRow.cnt);
    const pageTotal = total === 0 ? 0 : Math.ceil(total / pageSize);
    const offset = (page - 1) * pageSize;

    const rows = this.db
      .prepare(
        `SELECT ${BLACKLIST_COLUMNS}
         FROM guild_blacklist
         ${whereSql}
         ORDER BY created_at DESC, guild_id ASC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, pageSize, offset) as unknown as RawBlacklistRow[];

    return {
      items: rows.map(mapBlacklistRow),
      total,
      page,
      pageSize,
      pageTotal,
    };
  }

  addBlacklist(input: AddBlacklistInput): BlacklistGuildRecord {
    const guildId = input.guildId.trim();
    const blockedBy = input.blockedBy.trim();
    if (!guildId) {
      throw new Error('guildId must be a non-empty string');
    }
    if (!blockedBy) {
      throw new Error('blockedBy must be a non-empty string');
    }

    const now = this.nowIso();
    try {
      this.db
        .prepare(
          `INSERT INTO guild_blacklist (
             guild_id, guild_name, reason, blocked_by, auto_rejected_count, created_at
           ) VALUES (?, ?, ?, ?, 0, ?)`,
        )
        .run(guildId, input.guildName ?? null, input.reason ?? null, blockedBy, now);
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new GuildAlreadyBlacklistedError(guildId);
      }
      throw error;
    }

    const row = this.db
      .prepare(`SELECT ${BLACKLIST_COLUMNS} FROM guild_blacklist WHERE guild_id = ?`)
      .get(guildId) as unknown as RawBlacklistRow;
    return mapBlacklistRow(row);
  }

  removeBlacklist(guildId: string): boolean {
    const result = this.db
      .prepare('DELETE FROM guild_blacklist WHERE guild_id = ?')
      .run(guildId);
    return Number(result.changes) > 0;
  }

  isBlacklisted(guildId: string): boolean {
    const row = this.db
      .prepare('SELECT 1 FROM guild_blacklist WHERE guild_id = ? LIMIT 1')
      .get(guildId);
    return row !== undefined;
  }

  incrementBlacklistRejected(guildId: string): boolean {
    const result = this.db
      .prepare(
        'UPDATE guild_blacklist SET auto_rejected_count = auto_rejected_count + 1 WHERE guild_id = ?',
      )
      .run(guildId);
    return Number(result.changes) > 0;
  }
}
