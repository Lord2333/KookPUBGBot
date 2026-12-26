import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ChannelTier } from './channel-store.js';
import { withTransaction } from './db.js';

export const DEFAULT_BOT_INVITE_PERMISSIONS = 30720;
const STATE_TAG_RE = /^[A-Za-z0-9_-]{3,32}$/;

export interface BotInviteLinkRecord {
  id: string;
  label: string;
  permissions: number;
  stateTag: string;
  enabled: boolean;
  maxJoins: number | null;
  usedJoins: number;
  expiresAt: string | null;
  defaultTier: ChannelTier | null;
  bypassInviteCode: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreateBotInviteInput {
  id?: string;
  label: string;
  permissions?: number;
  stateTag?: string;
  enabled?: boolean;
  maxJoins?: number | null;
  expiresInHours?: number | null;
  expiresAt?: string | null;
  defaultTier?: ChannelTier | null;
  bypassInviteCode?: boolean;
}

export interface UpdateBotInvitePatch {
  label?: string;
  permissions?: number;
  enabled?: boolean;
  maxJoins?: number | null;
  expiresAt?: string | null;
  defaultTier?: ChannelTier | null;
  bypassInviteCode?: boolean;
}

export class BotInviteDuplicateStateTagError extends Error {
  constructor(stateTag: string) {
    super(`Bot invite state_tag already exists: ${stateTag}`);
    this.name = 'BotInviteDuplicateStateTagError';
  }
}

interface RawBotInviteRow {
  id: string;
  label: string;
  permissions: number;
  state_tag: string;
  enabled: number;
  max_joins: number | null;
  used_joins: number;
  expires_at: string | null;
  default_tier: ChannelTier | null;
  bypass_invite_code: number;
  created_at: string;
  updated_at: string;
}

const SELECT_COLUMNS = `
  id, label, permissions, state_tag, enabled, max_joins, used_joins,
  expires_at, default_tier, bypass_invite_code, created_at, updated_at
`;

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

function mapRow(row: RawBotInviteRow): BotInviteLinkRecord {
  return {
    id: row.id,
    label: row.label,
    permissions: Number(row.permissions),
    stateTag: row.state_tag,
    enabled: row.enabled === 1,
    maxJoins: row.max_joins === null ? null : Number(row.max_joins),
    usedJoins: Number(row.used_joins),
    expiresAt: row.expires_at,
    defaultTier: row.default_tier,
    bypassInviteCode: row.bypass_invite_code === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Storage layer for state-tagged KOOK Bot invite links (`bot_invite_links`).
 */
export class BotInviteStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly nowIso: () => string = () => new Date().toISOString(),
  ) {}

  create(input: CreateBotInviteInput): BotInviteLinkRecord {
    const label = input.label.trim();
    if (!label || label.length > 64) {
      throw new Error('Bot invite label must be 1..64 characters');
    }

    const id = input.id?.trim() || `bi_${randomBytes(6).toString('hex')}`;
    const stateTag = input.stateTag?.trim() || `ln_${randomBytes(4).toString('hex')}`;
    if (!STATE_TAG_RE.test(stateTag)) {
      throw new Error(`Invalid stateTag "${stateTag}": expected /^[A-Za-z0-9_-]{3,32}$/`);
    }

    const permissions = input.permissions ?? DEFAULT_BOT_INVITE_PERMISSIONS;
    if (!Number.isInteger(permissions) || permissions < 0) {
      throw new Error(`permissions must be a non-negative integer, got ${String(permissions)}`);
    }

    const maxJoins = input.maxJoins ?? null;
    if (maxJoins !== null && (!Number.isInteger(maxJoins) || maxJoins < 1)) {
      throw new Error(`maxJoins must be null or integer >= 1, got ${String(maxJoins)}`);
    }

    const now = this.nowIso();
    const nowMs = Date.parse(now);
    let expiresAt: string | null = null;
    if (input.expiresAt !== undefined) {
      if (input.expiresAt !== null) {
        const parsedMs = Date.parse(input.expiresAt);
        if (!Number.isFinite(parsedMs)) {
          throw new Error(`Invalid expiresAt timestamp: ${input.expiresAt}`);
        }
        expiresAt = new Date(parsedMs).toISOString();
      }
    } else if (input.expiresInHours !== undefined && input.expiresInHours !== null) {
      if (!Number.isFinite(input.expiresInHours) || input.expiresInHours <= 0) {
        throw new Error(`expiresInHours must be > 0, got ${String(input.expiresInHours)}`);
      }
      expiresAt = new Date(nowMs + input.expiresInHours * 3_600_000).toISOString();
    }

    try {
      this.db
        .prepare(
          `INSERT INTO bot_invite_links (
             id, label, permissions, state_tag, enabled, max_joins, used_joins,
             expires_at, default_tier, bypass_invite_code, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          label,
          permissions,
          stateTag,
          (input.enabled ?? true) ? 1 : 0,
          maxJoins,
          expiresAt,
          input.defaultTier ?? null,
          (input.bypassInviteCode ?? false) ? 1 : 0,
          now,
          now,
        );
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new BotInviteDuplicateStateTagError(stateTag);
      }
      throw error;
    }

    return this.getById(id)!;
  }

  listAll(): BotInviteLinkRecord[] {
    const rows = this.db
      .prepare(`SELECT ${SELECT_COLUMNS} FROM bot_invite_links ORDER BY created_at DESC, id ASC`)
      .all() as unknown as RawBotInviteRow[];
    return rows.map(mapRow);
  }

  getById(id: string): BotInviteLinkRecord | null {
    const row = this.db
      .prepare(`SELECT ${SELECT_COLUMNS} FROM bot_invite_links WHERE id = ?`)
      .get(id) as unknown as RawBotInviteRow | undefined;
    return row ? mapRow(row) : null;
  }

  getByStateTag(stateTag: string): BotInviteLinkRecord | null {
    const row = this.db
      .prepare(`SELECT ${SELECT_COLUMNS} FROM bot_invite_links WHERE state_tag = ?`)
      .get(stateTag) as unknown as RawBotInviteRow | undefined;
    return row ? mapRow(row) : null;
  }

  update(id: string, patch: UpdateBotInvitePatch): BotInviteLinkRecord | null {
    const existing = this.getById(id);
    if (!existing) {
      return null;
    }

    const nextLabel = patch.label !== undefined ? patch.label.trim() : existing.label;
    if (!nextLabel || nextLabel.length > 64) {
      throw new Error('Bot invite label must be 1..64 characters');
    }

    const nextPermissions = patch.permissions ?? existing.permissions;
    if (!Number.isInteger(nextPermissions) || nextPermissions < 0) {
      throw new Error(`permissions must be a non-negative integer, got ${String(nextPermissions)}`);
    }

    const nextMaxJoins = patch.maxJoins !== undefined ? patch.maxJoins : existing.maxJoins;
    if (nextMaxJoins !== null && (!Number.isInteger(nextMaxJoins) || nextMaxJoins < 1)) {
      throw new Error(`maxJoins must be null or integer >= 1, got ${String(nextMaxJoins)}`);
    }

    let nextExpiresAt = existing.expiresAt;
    if (patch.expiresAt !== undefined) {
      if (patch.expiresAt === null) {
        nextExpiresAt = null;
      } else {
        const parsedMs = Date.parse(patch.expiresAt);
        if (!Number.isFinite(parsedMs)) {
          throw new Error(`Invalid expiresAt timestamp: ${patch.expiresAt}`);
        }
        nextExpiresAt = new Date(parsedMs).toISOString();
      }
    }

    this.db
      .prepare(
        `UPDATE bot_invite_links
         SET label = ?,
             permissions = ?,
             enabled = ?,
             max_joins = ?,
             expires_at = ?,
             default_tier = ?,
             bypass_invite_code = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        nextLabel,
        nextPermissions,
        patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled ? 1 : 0,
        nextMaxJoins,
        nextExpiresAt,
        patch.defaultTier !== undefined ? patch.defaultTier : existing.defaultTier,
        patch.bypassInviteCode !== undefined
          ? patch.bypassInviteCode
            ? 1
            : 0
          : existing.bypassInviteCode
            ? 1
            : 0,
        this.nowIso(),
        id,
      );

    return this.getById(id);
  }

  deleteById(id: string): boolean {
    const result = this.db.prepare('DELETE FROM bot_invite_links WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }

  tryConsumeJoin(stateTag: string, nowIso?: string): BotInviteLinkRecord | null {
    const normalizedTag = stateTag.trim();
    if (!normalizedTag) {
      return null;
    }
    const effectiveNow = new Date(nowIso ?? this.nowIso()).toISOString();

    return withTransaction(this.db, () => {
      const result = this.db
        .prepare(
          `UPDATE bot_invite_links
           SET used_joins = used_joins + 1, updated_at = ?
           WHERE state_tag = ?
             AND enabled = 1
             AND (expires_at IS NULL OR expires_at > ?)
             AND (max_joins IS NULL OR used_joins < max_joins)`,
        )
        .run(effectiveNow, normalizedTag, effectiveNow);

      if (Number(result.changes) !== 1) {
        return null;
      }
      return this.getByStateTag(normalizedTag);
    });
  }
}
