import type { DatabaseSync } from 'node:sqlite';
import type { PubgPlatform } from '../config/env.js';

export interface UserBindingRecord {
  kookUserId: string;
  accountId: string;
  pubgName: string;
  platform: PubgPlatform;
  displayName: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertUserBindingInput {
  kookUserId: string;
  accountId: string;
  pubgName: string;
  platform?: PubgPlatform;
  displayName?: string | null;
}

interface RawUserBindingRow {
  kook_user_id: string;
  account_id: string;
  pubg_name: string;
  platform: PubgPlatform;
  display_name: string | null;
  created_at: string;
  updated_at: string;
}

const SELECT_COLUMNS = `
  kook_user_id, account_id, pubg_name, platform, display_name, created_at, updated_at
`;

function mapRow(row: RawUserBindingRow): UserBindingRecord {
  return {
    kookUserId: row.kook_user_id,
    accountId: row.account_id,
    pubgName: row.pubg_name,
    platform: row.platform,
    displayName: row.display_name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, '\\$&');
}

/**
 * Global KOOK user <-> PUBG identity binding store shared across guilds and channels.
 */
export class UserBindingStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly nowIso: () => string = () => new Date().toISOString(),
  ) {}

  upsert(input: UpsertUserBindingInput): UserBindingRecord {
    const kookUserId = input.kookUserId.trim();
    const accountId = input.accountId.trim();
    const pubgName = input.pubgName.trim();
    if (!kookUserId) {
      throw new Error('kookUserId must be a non-empty string');
    }
    if (!accountId) {
      throw new Error('accountId must be a non-empty string');
    }
    if (!pubgName) {
      throw new Error('pubgName must be a non-empty string');
    }

    const existing = this.getByKookUserId(kookUserId);
    const now = this.nowIso();
    const platform: PubgPlatform = input.platform ?? (existing?.accountId === accountId ? existing.platform : 'steam');
    const displayName =
      input.displayName !== undefined
        ? input.displayName
        : existing && existing.accountId === accountId
          ? existing.displayName
          : null;

    this.db
      .prepare(
        `INSERT INTO user_bindings (
           kook_user_id, account_id, pubg_name, platform, display_name, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(kook_user_id) DO UPDATE SET
           account_id = excluded.account_id,
           pubg_name = excluded.pubg_name,
           platform = excluded.platform,
           display_name = excluded.display_name,
           updated_at = excluded.updated_at`,
      )
      .run(kookUserId, accountId, pubgName, platform, displayName, now, now);

    return this.getByKookUserId(kookUserId)!;
  }

  getByKookUserId(kookUserId: string): UserBindingRecord | null {
    const normalized = kookUserId.trim();
    if (!normalized) {
      return null;
    }
    const row = this.db
      .prepare(`SELECT ${SELECT_COLUMNS} FROM user_bindings WHERE kook_user_id = ?`)
      .get(normalized) as unknown as RawUserBindingRow | undefined;
    return row ? mapRow(row) : null;
  }

  findByAccountId(accountId: string): UserBindingRecord[] {
    const normalized = accountId.trim();
    if (!normalized) {
      return [];
    }
    const rows = this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS}
         FROM user_bindings
         WHERE account_id = ?
         ORDER BY updated_at DESC, kook_user_id ASC`,
      )
      .all(normalized) as unknown as RawUserBindingRow[];
    return rows.map(mapRow);
  }

  findByPubgName(pubgName: string, platform?: PubgPlatform): UserBindingRecord[] {
    const normalized = pubgName.trim();
    if (!normalized) {
      return [];
    }
    if (platform !== undefined) {
      const rows = this.db
        .prepare(
          `SELECT ${SELECT_COLUMNS}
           FROM user_bindings
           WHERE pubg_name = ? COLLATE NOCASE AND platform = ?
           ORDER BY updated_at DESC, kook_user_id ASC`,
        )
        .all(normalized, platform) as unknown as RawUserBindingRow[];
      return rows.map(mapRow);
    }
    const rows = this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS}
         FROM user_bindings
         WHERE pubg_name = ? COLLATE NOCASE
         ORDER BY updated_at DESC, kook_user_id ASC`,
      )
      .all(normalized) as unknown as RawUserBindingRow[];
    return rows.map(mapRow);
  }

  deleteByKookUserId(kookUserId: string): boolean {
    const normalized = kookUserId.trim();
    if (!normalized) {
      return false;
    }
    const result = this.db
      .prepare('DELETE FROM user_bindings WHERE kook_user_id = ?')
      .run(normalized);
    return Number(result.changes) > 0;
  }

  search(query: string, limit = 50): UserBindingRecord[] {
    const normalized = query.trim();
    if (!normalized) {
      return [];
    }
    const effectiveLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const pattern = `%${escapeLikePattern(normalized)}%`;
    const rows = this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS}
         FROM user_bindings
         WHERE kook_user_id = ?
            OR account_id = ?
            OR pubg_name LIKE ? COLLATE NOCASE ESCAPE '\\'
            OR display_name LIKE ? ESCAPE '\\'
         ORDER BY updated_at DESC, kook_user_id ASC
         LIMIT ?`,
      )
      .all(normalized, normalized, pattern, pattern, effectiveLimit) as unknown as RawUserBindingRow[];
    return rows.map(mapRow);
  }

  countAll(): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM user_bindings')
      .get() as { cnt: number };
    return Number(row.cnt);
  }
}
