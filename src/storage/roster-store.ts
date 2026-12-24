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
  readonly channelId: string;

  constructor(
    private readonly db: DatabaseSync,
    channelId: string,
    private readonly nowIso: () => string = () => new Date().toISOString(),
  ) {
    const normalized = channelId.trim();
    if (!normalized) {
      throw new Error('RosterStore requires a non-empty channelId');
    }
    this.channelId = normalized;
  }

  listActive(): TrackedPlayer[] {
    const rows = this.db
      .prepare(
        `SELECT account_id, pubg_name, platform, display_name, kook_user_id, is_active, created_at, updated_at
         FROM channel_players
         WHERE channel_id = ? AND is_active = 1
         ORDER BY created_at ASC, pubg_name COLLATE NOCASE ASC`,
      )
      .all(this.channelId) as unknown as PlayerRow[];
    return rows.map(mapPlayerRow);
  }

  findByPubgName(
    name: string,
    platform?: PubgPlatform,
    includeInactive = false,
  ): TrackedPlayer | null {
    const conditions = ['channel_id = ?', 'pubg_name = ? COLLATE NOCASE'];
    const params: string[] = [this.channelId, name];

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
         FROM channel_players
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
         FROM channel_players
         WHERE channel_id = ? AND account_id = ?`,
      )
      .get(this.channelId, accountId) as unknown as PlayerRow | undefined;
    return row ? mapPlayerRow(row) : null;
  }

  findByKookUserId(kookUserId: string): TrackedPlayer | null {
    const row = this.db
      .prepare(
        `SELECT account_id, pubg_name, platform, display_name, kook_user_id, is_active, created_at, updated_at
         FROM channel_players
         WHERE channel_id = ? AND kook_user_id = ? AND is_active = 1`,
      )
      .get(this.channelId, kookUserId) as unknown as PlayerRow | undefined;
    return row ? mapPlayerRow(row) : null;
  }

  upsertPlayer(input: UpsertPlayerInput): { player: TrackedPlayer; isNew: boolean } {
    return withTransaction(this.db, () => {
      const now = this.nowIso();
      const existing = this.db
        .prepare(
          `SELECT account_id, pubg_name, platform, display_name, kook_user_id, is_active, created_at, updated_at
           FROM channel_players
           WHERE channel_id = ? AND account_id = ?`,
        )
        .get(this.channelId, input.accountId) as unknown as PlayerRow | undefined;

      if (!existing) {
        const platform: PubgPlatform = input.platform ?? 'steam';
        const displayName = input.displayName ?? null;
        this.db
          .prepare(
            `INSERT INTO channel_players (
               channel_id, account_id, pubg_name, platform, display_name,
               kook_user_id, is_active, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, NULL, 1, ?, ?)`,
          )
          .run(this.channelId, input.accountId, input.pubgName, platform, displayName, now, now);

        const inserted = this.findByAccountId(input.accountId)!;
        return { player: inserted, isNew: true };
      }

      const wasInactive = existing.is_active === 0;
      const nextPlatform: PubgPlatform = input.platform ?? existing.platform;
      const nextDisplayName =
        input.displayName !== undefined ? input.displayName : existing.display_name;

      this.db
        .prepare(
          `UPDATE channel_players
           SET pubg_name = ?, platform = ?, display_name = ?, is_active = 1, updated_at = ?
           WHERE channel_id = ? AND account_id = ?`,
        )
        .run(input.pubgName, nextPlatform, nextDisplayName, now, this.channelId, input.accountId);

      const updated = this.findByAccountId(input.accountId)!;
      return { player: updated, isNew: wasInactive };
    });
  }

  bindKookUser(accountId: string, kookUserId: string): BindKookUserResult {
    return withTransaction(this.db, () => {
      const target = this.db
        .prepare(
          `SELECT account_id, pubg_name, platform, display_name, kook_user_id, is_active, created_at, updated_at
           FROM channel_players
           WHERE channel_id = ? AND account_id = ?`,
        )
        .get(this.channelId, accountId) as unknown as PlayerRow | undefined;

      if (!target) {
        throw new Error(
          `Cannot bind KOOK user: player account not found in channel "${this.channelId}" (${accountId})`,
        );
      }

      if (target.kook_user_id === kookUserId) {
        if (target.is_active === 0) {
          this.db
            .prepare(
              'UPDATE channel_players SET is_active = 1, updated_at = ? WHERE channel_id = ? AND account_id = ?',
            )
            .run(this.nowIso(), this.channelId, accountId);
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
        .prepare(
          'UPDATE channel_players SET kook_user_id = NULL, updated_at = ? WHERE channel_id = ? AND kook_user_id = ?',
        )
        .run(now, this.channelId, kookUserId);

      this.db
        .prepare(
          'UPDATE channel_players SET kook_user_id = ?, is_active = 1, updated_at = ? WHERE channel_id = ? AND account_id = ?',
        )
        .run(kookUserId, now, this.channelId, accountId);

      return { ok: true, player: this.findByAccountId(accountId)! };
    });
  }

  unbindKookUser(kookUserId: string): boolean {
    const result = this.db
      .prepare(
        'UPDATE channel_players SET kook_user_id = NULL, updated_at = ? WHERE channel_id = ? AND kook_user_id = ?',
      )
      .run(this.nowIso(), this.channelId, kookUserId);
    return Number(result.changes) > 0;
  }

  deactivateByPubgName(pubgName: string, platform?: PubgPlatform): boolean {
    const now = this.nowIso();
    if (platform !== undefined) {
      const result = this.db
        .prepare(
          `UPDATE channel_players
           SET is_active = 0, updated_at = ?
           WHERE channel_id = ? AND pubg_name = ? COLLATE NOCASE AND platform = ? AND is_active = 1`,
        )
        .run(now, this.channelId, pubgName, platform);
      return Number(result.changes) > 0;
    }

    const result = this.db
      .prepare(
        `UPDATE channel_players
         SET is_active = 0, updated_at = ?
         WHERE channel_id = ? AND pubg_name = ? COLLATE NOCASE AND is_active = 1`,
      )
      .run(now, this.channelId, pubgName);
    return Number(result.changes) > 0;
  }

  updatePubgName(accountId: string, newPubgName: string): void {
    this.db
      .prepare(
        'UPDATE channel_players SET pubg_name = ?, updated_at = ? WHERE channel_id = ? AND account_id = ?',
      )
      .run(newPubgName, this.nowIso(), this.channelId, accountId);
  }

  isInitialSeedCompleted(): boolean {
    const row = this.db
      .prepare('SELECT value FROM channel_meta WHERE channel_id = ? AND key = ?')
      .get(this.channelId, INITIAL_SEED_COMPLETED_KEY) as { value: string } | undefined;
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
             FROM channel_players
             WHERE channel_id = ? AND account_id = ?`,
          )
          .get(this.channelId, item.accountId) as unknown as PlayerRow | undefined;

        const platform: PubgPlatform = item.platform ?? existing?.platform ?? 'steam';
        const displayName = item.displayName ?? null;

        if (!existing) {
          this.db
            .prepare(
              `INSERT INTO channel_players (
                 channel_id, account_id, pubg_name, platform, display_name,
                 kook_user_id, is_active, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, NULL, 1, ?, ?)`,
            )
            .run(this.channelId, item.accountId, item.pubgName, platform, displayName, now, now);
          added.push(this.findByAccountId(item.accountId)!);
        } else {
          const wasInactive = existing.is_active === 0;
          this.db
            .prepare(
              `UPDATE channel_players
               SET pubg_name = ?, platform = ?, display_name = ?, is_active = 1, updated_at = ?
               WHERE channel_id = ? AND account_id = ?`,
            )
            .run(item.pubgName, platform, displayName, now, this.channelId, item.accountId);
          if (wasInactive) {
            added.push(this.findByAccountId(item.accountId)!);
          }
        }
      }

      const desiredIds = Array.from(dedupedDesired.keys());
      let deactivatedCount = 0;
      if (desiredIds.length === 0) {
        const res = this.db
          .prepare(
            'UPDATE channel_players SET is_active = 0, updated_at = ? WHERE channel_id = ? AND is_active = 1',
          )
          .run(now, this.channelId);
        deactivatedCount = Number(res.changes);
      } else {
        const placeholders = desiredIds.map(() => '?').join(', ');
        const res = this.db
          .prepare(
            `UPDATE channel_players
             SET is_active = 0, updated_at = ?
             WHERE channel_id = ? AND is_active = 1 AND account_id NOT IN (${placeholders})`,
          )
          .run(now, this.channelId, ...desiredIds);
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
          `INSERT INTO channel_meta (channel_id, key, value)
           VALUES (?, ?, '1')
           ON CONFLICT(channel_id, key) DO UPDATE SET value = '1'`,
        )
        .run(this.channelId, INITIAL_SEED_COMPLETED_KEY);

      return { seeded: true, added };
    });
  }
}
