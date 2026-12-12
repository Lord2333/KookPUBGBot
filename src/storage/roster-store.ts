import type { DatabaseSync } from 'node:sqlite';
import type { PubgPlatform } from '../config/env.js';
import { withTransaction } from './db.js';

export type { PubgPlatform } from '../config/env.js';

export interface TrackedPlayer {
  accountId: string;
  pubgName: string;
  platform: PubgPlatform;
  displayName: string | null;
  kookUserId: string | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertPlayerInput {
  accountId: string;
  pubgName: string;
  platform?: PubgPlatform;
  displayName?: string | null;
}

export interface ResolvedSeedPlayer {
  accountId: string;
  pubgName: string;
  platform?: PubgPlatform;
  displayName?: string | null;
}

export type BindKookUserResult =
  | { ok: true; player: TrackedPlayer }
  | { ok: false; reason: 'already_claimed_by_other'; claimedBy: string };

interface PlayerRow {
  account_id: string;
  pubg_name: string;
  platform: PubgPlatform;
  display_name: string | null;
  kook_user_id: string | null;
  is_active: number;
  created_at: string;
  updated_at: string;
}

const INITIAL_SEED_COMPLETED_KEY = 'initial_seed_completed';

function mapPlayerRow(row: PlayerRow): TrackedPlayer {
  return {
    accountId: row.account_id,
    pubgName: row.pubg_name,
    platform: row.platform,
    displayName: row.display_name,
    kookUserId: row.kook_user_id,
    isActive: row.is_active === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class RosterStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly nowIso: () => string = () => new Date().toISOString(),
  ) {}

  listActive(): TrackedPlayer[] {
    const rows = this.db
      .prepare(
        `SELECT account_id, pubg_name, platform, display_name, kook_user_id, is_active, created_at, updated_at
         FROM players
         WHERE is_active = 1
         ORDER BY created_at ASC, pubg_name COLLATE NOCASE ASC`,
      )
      .all() as unknown as PlayerRow[];
    return rows.map(mapPlayerRow);
  }

  findByPubgName(
    name: string,
    platform?: PubgPlatform,
    includeInactive = false,
  ): TrackedPlayer | null {
    const conditions = ['pubg_name = ? COLLATE NOCASE'];
    const params: string[] = [name];

    if (platform !== undefined) {
      conditions.push('platform = ?');
      params.push(platform);
    }
    if (!includeInactive) {
      conditions.push('is_active = 1');
    }

    params.push(name);
    const row = this.db
      .prepare(
        `SELECT account_id, pubg_name, platform, display_name, kook_user_id, is_active, created_at, updated_at
         FROM players
         WHERE ${conditions.join(' AND ')}
         ORDER BY is_active DESC, CASE WHEN pubg_name = ? THEN 0 ELSE 1 END, updated_at DESC
         LIMIT 1`,
      )
      .get(...params) as unknown as PlayerRow | undefined;

    return row ? mapPlayerRow(row) : null;
  }

  findByAccountId(accountId: string): TrackedPlayer | null {
    const row = this.db
      .prepare(
        `SELECT account_id, pubg_name, platform, display_name, kook_user_id, is_active, created_at, updated_at
         FROM players
         WHERE account_id = ?`,
      )
      .get(accountId) as unknown as PlayerRow | undefined;
    return row ? mapPlayerRow(row) : null;
  }

  findByKookUserId(kookUserId: string): TrackedPlayer | null {
    const row = this.db
      .prepare(
        `SELECT account_id, pubg_name, platform, display_name, kook_user_id, is_active, created_at, updated_at
         FROM players
         WHERE kook_user_id = ? AND is_active = 1`,
      )
      .get(kookUserId) as unknown as PlayerRow | undefined;
    return row ? mapPlayerRow(row) : null;
  }

  upsertPlayer(input: UpsertPlayerInput): { player: TrackedPlayer; isNew: boolean } {
    return withTransaction(this.db, () => {
      const now = this.nowIso();
      const existing = this.db
        .prepare(
          `SELECT account_id, pubg_name, platform, display_name, kook_user_id, is_active, created_at, updated_at
           FROM players
           WHERE account_id = ?`,
        )
        .get(input.accountId) as unknown as PlayerRow | undefined;

      if (!existing) {
        const platform: PubgPlatform = input.platform ?? 'steam';
        const displayName = input.displayName ?? null;
        this.db
          .prepare(
            `INSERT INTO players (account_id, pubg_name, platform, display_name, kook_user_id, is_active, created_at, updated_at)
             VALUES (?, ?, ?, ?, NULL, 1, ?, ?)`,
          )
          .run(input.accountId, input.pubgName, platform, displayName, now, now);

        const inserted = this.findByAccountId(input.accountId)!;
        return { player: inserted, isNew: true };
      }

      const wasInactive = existing.is_active === 0;
      const nextPlatform: PubgPlatform = input.platform ?? existing.platform;
      const nextDisplayName =
        input.displayName !== undefined ? input.displayName : existing.display_name;

      this.db
        .prepare(
          `UPDATE players
           SET pubg_name = ?, platform = ?, display_name = ?, is_active = 1, updated_at = ?
           WHERE account_id = ?`,
        )
        .run(input.pubgName, nextPlatform, nextDisplayName, now, input.accountId);

      const updated = this.findByAccountId(input.accountId)!;
      return { player: updated, isNew: wasInactive };
    });
  }

  bindKookUser(accountId: string, kookUserId: string): BindKookUserResult {
    return withTransaction(this.db, () => {
      const target = this.db
        .prepare(
          `SELECT account_id, pubg_name, platform, display_name, kook_user_id, is_active, created_at, updated_at
           FROM players
           WHERE account_id = ?`,
        )
        .get(accountId) as unknown as PlayerRow | undefined;

      if (!target) {
        throw new Error(`Cannot bind KOOK user: player account not found (${accountId})`);
      }

      if (target.kook_user_id === kookUserId) {
        if (target.is_active === 0) {
          this.db
            .prepare('UPDATE players SET is_active = 1, updated_at = ? WHERE account_id = ?')
            .run(this.nowIso(), accountId);
          return { ok: true, player: this.findByAccountId(accountId)! };
        }
        return { ok: true, player: mapPlayerRow(target) };
      }

      if (target.kook_user_id !== null && target.kook_user_id !== kookUserId) {
        return {
          ok: false,
          reason: 'already_claimed_by_other',
          claimedBy: target.kook_user_id,
        };
      }

      const now = this.nowIso();
      this.db
        .prepare('UPDATE players SET kook_user_id = NULL, updated_at = ? WHERE kook_user_id = ?')
        .run(now, kookUserId);

      this.db
        .prepare(
          'UPDATE players SET kook_user_id = ?, is_active = 1, updated_at = ? WHERE account_id = ?',
        )
        .run(kookUserId, now, accountId);

      return { ok: true, player: this.findByAccountId(accountId)! };
    });
  }

  unbindKookUser(kookUserId: string): boolean {
    const result = this.db
      .prepare('UPDATE players SET kook_user_id = NULL, updated_at = ? WHERE kook_user_id = ?')
      .run(this.nowIso(), kookUserId);
    return Number(result.changes) > 0;
  }

  deactivateByPubgName(pubgName: string, platform?: PubgPlatform): boolean {
    const now = this.nowIso();
    if (platform !== undefined) {
      const result = this.db
        .prepare(
          `UPDATE players
           SET is_active = 0, updated_at = ?
           WHERE pubg_name = ? COLLATE NOCASE AND platform = ? AND is_active = 1`,
        )
        .run(now, pubgName, platform);
      return Number(result.changes) > 0;
    }

    const result = this.db
      .prepare(
        `UPDATE players
         SET is_active = 0, updated_at = ?
         WHERE pubg_name = ? COLLATE NOCASE AND is_active = 1`,
      )
      .run(now, pubgName);
    return Number(result.changes) > 0;
  }

  updatePubgName(accountId: string, newPubgName: string): void {
    this.db
      .prepare('UPDATE players SET pubg_name = ?, updated_at = ? WHERE account_id = ?')
      .run(newPubgName, this.nowIso(), accountId);
  }

  isInitialSeedCompleted(): boolean {
    const row = this.db
      .prepare('SELECT value FROM bot_meta WHERE key = ?')
      .get(INITIAL_SEED_COMPLETED_KEY) as { value: string } | undefined;
    return row?.value === '1';
  }

  syncDeclarativeModeA(desired: ResolvedSeedPlayer[]): {
    added: TrackedPlayer[];
    deactivatedCount: number;
  } {
    return withTransaction(this.db, () => {
      const now = this.nowIso();
      const dedupedDesired = new Map<string, ResolvedSeedPlayer>();
      for (const item of desired) {
        dedupedDesired.set(item.accountId, item);
      }

      const added: TrackedPlayer[] = [];
      for (const item of dedupedDesired.values()) {
        const existing = this.db
          .prepare(
            `SELECT account_id, pubg_name, platform, display_name, kook_user_id, is_active, created_at, updated_at
             FROM players
             WHERE account_id = ?`,
          )
          .get(item.accountId) as unknown as PlayerRow | undefined;

        const platform: PubgPlatform = item.platform ?? existing?.platform ?? 'steam';
        const displayName = item.displayName ?? null;

        if (!existing) {
          this.db
            .prepare(
              `INSERT INTO players (account_id, pubg_name, platform, display_name, kook_user_id, is_active, created_at, updated_at)
               VALUES (?, ?, ?, ?, NULL, 1, ?, ?)`,
            )
            .run(item.accountId, item.pubgName, platform, displayName, now, now);
          added.push(this.findByAccountId(item.accountId)!);
        } else {
          const wasInactive = existing.is_active === 0;
          this.db
            .prepare(
              `UPDATE players
               SET pubg_name = ?, platform = ?, display_name = ?, is_active = 1, updated_at = ?
               WHERE account_id = ?`,
            )
            .run(item.pubgName, platform, displayName, now, item.accountId);
          if (wasInactive) {
            added.push(this.findByAccountId(item.accountId)!);
          }
        }
      }

      const desiredIds = Array.from(dedupedDesired.keys());
      let deactivatedCount = 0;
      if (desiredIds.length === 0) {
        const res = this.db
          .prepare('UPDATE players SET is_active = 0, updated_at = ? WHERE is_active = 1')
          .run(now);
        deactivatedCount = Number(res.changes);
      } else {
        const placeholders = desiredIds.map(() => '?').join(', ');
        const res = this.db
          .prepare(
            `UPDATE players
             SET is_active = 0, updated_at = ?
             WHERE is_active = 1 AND account_id NOT IN (${placeholders})`,
          )
          .run(now, ...desiredIds);
        deactivatedCount = Number(res.changes);
      }

      return { added, deactivatedCount };
    });
  }

  seedOnceModeB(initial: ResolvedSeedPlayer[]): {
    seeded: boolean;
    added: TrackedPlayer[];
  } {
    return withTransaction(this.db, () => {
      if (this.isInitialSeedCompleted()) {
        return { seeded: false, added: [] };
      }

      const added: TrackedPlayer[] = [];
      for (const item of initial) {
        const existing = this.findByAccountId(item.accountId);
        if (!existing || !existing.isActive) {
          const { player, isNew } = this.upsertPlayer({
            accountId: item.accountId,
            pubgName: item.pubgName,
            platform: item.platform,
            displayName: item.displayName ?? null,
          });
          if (isNew) {
            added.push(player);
          }
        }
      }

      this.db
        .prepare(
          `INSERT INTO bot_meta (key, value)
           VALUES (?, '1')
           ON CONFLICT(key) DO UPDATE SET value = '1'`,
        )
        .run(INITIAL_SEED_COMPLETED_KEY);

      return { seeded: true, added };
    });
  }
}
