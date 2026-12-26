import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ChannelTier } from './channel-store.js';
import { withTransaction } from './db.js';
import type { PaginatedResult } from './guild-store.js';

// 32-char unambiguous alphabet (divides 256 evenly so byte & 31 has zero modulo bias).
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_CODE_GEN_ATTEMPTS = 5;

export type InviteCodeSource = 'manual' | 'auto_guild_join';
export type InviteCodeStatus = 'active' | 'used_up' | 'expired' | 'revoked';

export interface InviteCodeRecord {
  code: string;
  tier: ChannelTier;
  source: InviteCodeSource;
  maxUses: number;
  usedCount: number;
  expiresAt: string | null;
  revoked: boolean;
  boundGuildId: string | null;
  issuedForOwnerId: string | null;
  createdBy: string;
  note: string | null;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface CreateInviteCodeInput {
  code?: string;
  tier?: ChannelTier;
  source?: InviteCodeSource;
  maxUses?: number;
  expiresInHours?: number | null;
  expiresAt?: string | null;
  boundGuildId?: string | null;
  issuedForOwnerId?: string | null;
  createdBy: string;
  note?: string | null;
}

export interface BatchCreateInviteCodesInput {
  count?: number;
  tier?: ChannelTier;
  source?: InviteCodeSource;
  maxUses?: number;
  expireHours?: number | null;
  expiresAt?: string | null;
  boundGuildId?: string | null;
  issuedForOwnerId?: string | null;
  createdBy: string;
  note?: string | null;
}

export interface InviteCodeListFilter {
  page?: number;
  pageSize?: number;
  search?: string;
  status?: InviteCodeStatus;
  tier?: ChannelTier;
  source?: InviteCodeSource;
  nowIso?: string;
}

export type InviteCodeInvalidReason =
  | 'not_found'
  | 'revoked'
  | 'expired'
  | 'exhausted'
  | 'guild_mismatch';

export interface InviteCodeValidationResult {
  valid: boolean;
  reason?: InviteCodeInvalidReason;
  record?: InviteCodeRecord;
}

interface RawInviteCodeRow {
  code: string;
  tier: ChannelTier;
  source: InviteCodeSource;
  max_uses: number;
  used_count: number;
  expires_at: string | null;
  revoked: number;
  bound_guild_id: string | null;
  issued_for_owner_id: string | null;
  created_by: string;
  note: string | null;
  created_at: string;
  last_used_at: string | null;
}

const SELECT_COLUMNS = `
  code, tier, source, max_uses, used_count, expires_at, revoked,
  bound_guild_id, issued_for_owner_id, created_by, note, created_at, last_used_at
`;

function normalizeInviteCode(raw: string): string {
  return raw.trim().toUpperCase();
}

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, '\\$&');
}

function generateInviteCode(): string {
  const bytes = randomBytes(8);
  let part1 = '';
  let part2 = '';
  for (let i = 0; i < 4; i += 1) {
    part1 += CODE_ALPHABET[bytes[i]! & 31]!;
    part2 += CODE_ALPHABET[bytes[i + 4]! & 31]!;
  }
  return `PUBG-${part1}-${part2}`;
}

function isPrimaryKeyConflict(error: unknown): boolean {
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

function mapRow(row: RawInviteCodeRow): InviteCodeRecord {
  return {
    code: row.code,
    tier: row.tier,
    source: row.source,
    maxUses: Number(row.max_uses),
    usedCount: Number(row.used_count),
    expiresAt: row.expires_at,
    revoked: row.revoked === 1,
    boundGuildId: row.bound_guild_id,
    issuedForOwnerId: row.issued_for_owner_id,
    createdBy: row.created_by,
    note: row.note,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  };
}

export function deriveInviteCodeStatus(
  record: Pick<InviteCodeRecord, 'revoked' | 'expiresAt' | 'usedCount' | 'maxUses'>,
  nowIso: string = new Date().toISOString(),
): InviteCodeStatus {
  if (record.revoked) {
    return 'revoked';
  }
  const effectiveNow = new Date(nowIso).toISOString();
  if (record.expiresAt !== null && record.expiresAt <= effectiveNow) {
    return 'expired';
  }
  if (record.usedCount >= record.maxUses) {
    return 'used_up';
  }
  return 'active';
}

export class InviteCodeStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly nowIso: () => string = () => new Date().toISOString(),
  ) {}

  createCode(input: CreateInviteCodeInput): InviteCodeRecord {
    const createdBy = input.createdBy.trim();
    if (!createdBy) {
      throw new Error('createdBy must be a non-empty string');
    }

    const maxUses = input.maxUses ?? 1;
    if (!Number.isInteger(maxUses) || maxUses < 1) {
      throw new Error(`maxUses must be an integer >= 1, got ${String(maxUses)}`);
    }

    const now = this.nowIso();
    const nowMs = Date.parse(now);
    let expiresAt: string | null = null;
    if (input.expiresAt !== undefined) {
      if (input.expiresAt === null) {
        expiresAt = null;
      } else {
        const parsedMs = Date.parse(input.expiresAt);
        if (!Number.isFinite(parsedMs)) {
          throw new Error(`Invalid expiresAt timestamp: ${input.expiresAt}`);
        }
        expiresAt = new Date(parsedMs).toISOString();
      }
    } else if (input.expiresInHours !== undefined && input.expiresInHours !== null) {
      if (!Number.isFinite(input.expiresInHours) || input.expiresInHours <= 0) {
        throw new Error(`expiresInHours must be a finite number > 0, got ${input.expiresInHours}`);
      }
      expiresAt = new Date(nowMs + input.expiresInHours * 3_600_000).toISOString();
    }

    const tier: ChannelTier = input.tier ?? 'shared_trial';
    const source: InviteCodeSource = input.source ?? 'manual';
    const boundGuildId = input.boundGuildId?.trim() || null;
    const issuedForOwnerId = input.issuedForOwnerId?.trim() || null;
    const note = input.note ?? null;

    const stmt = this.db.prepare(
      `INSERT INTO invite_codes (
         code, tier, source, max_uses, used_count, expires_at, revoked,
         bound_guild_id, issued_for_owner_id, created_by, note, created_at, last_used_at
       ) VALUES (?, ?, ?, ?, 0, ?, 0, ?, ?, ?, ?, ?, NULL)`,
    );

    if (input.code !== undefined) {
      const code = normalizeInviteCode(input.code);
      if (!code || /\s/.test(code)) {
        throw new Error('Invite code must be non-empty and contain no whitespace');
      }
      stmt.run(code, tier, source, maxUses, expiresAt, boundGuildId, issuedForOwnerId, createdBy, note, now);
      return this.getByCode(code)!;
    }

    for (let attempt = 0; attempt < MAX_CODE_GEN_ATTEMPTS; attempt += 1) {
      const code = generateInviteCode();
      try {
        stmt.run(code, tier, source, maxUses, expiresAt, boundGuildId, issuedForOwnerId, createdBy, note, now);
        return this.getByCode(code)!;
      } catch (error) {
        if (!isPrimaryKeyConflict(error) || attempt === MAX_CODE_GEN_ATTEMPTS - 1) {
          throw error;
        }
      }
    }

    throw new Error('Failed to generate unique invite code');
  }

  batchCreate(input: BatchCreateInviteCodesInput): InviteCodeRecord[] {
    const count = input.count ?? 1;
    if (!Number.isInteger(count) || count < 1 || count > 100) {
      throw new Error(`count must be an integer between 1 and 100, got ${String(count)}`);
    }
    const boundGuildId = input.boundGuildId?.trim() || null;
    if (count > 1 && boundGuildId !== null) {
      throw new Error('boundGuildId must be null when batch creating more than 1 invite code');
    }

    return withTransaction(this.db, () => {
      const created: InviteCodeRecord[] = [];
      for (let i = 0; i < count; i += 1) {
        created.push(
          this.createCode({
            tier: input.tier,
            source: input.source,
            maxUses: input.maxUses,
            expiresInHours: input.expireHours,
            expiresAt: input.expiresAt,
            boundGuildId,
            issuedForOwnerId: input.issuedForOwnerId,
            createdBy: input.createdBy,
            note: input.note,
          }),
        );
      }
      return created;
    });
  }

  getCode(code: string): InviteCodeRecord | null {
    const normalized = normalizeInviteCode(code);
    if (!normalized) {
      return null;
    }
    return this.getByCode(normalized);
  }

  listCodes(): InviteCodeRecord[] {
    const rows = this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS}
         FROM invite_codes
         ORDER BY created_at DESC, code ASC`,
      )
      .all() as unknown as RawInviteCodeRow[];
    return rows.map(mapRow);
  }

  listFiltered(filter: InviteCodeListFilter = {}): PaginatedResult<InviteCodeRecord> {
    const page = Math.max(1, Math.floor(filter.page ?? 1));
    const pageSize = Math.min(100, Math.max(1, Math.floor(filter.pageSize ?? 20)));
    const effectiveNow = new Date(filter.nowIso ?? this.nowIso()).toISOString();

    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (filter.tier !== undefined) {
      conditions.push('tier = ?');
      params.push(filter.tier);
    }
    if (filter.source !== undefined) {
      conditions.push('source = ?');
      params.push(filter.source);
    }
    if (filter.status === 'revoked') {
      conditions.push('revoked = 1');
    } else if (filter.status === 'expired') {
      conditions.push('revoked = 0 AND expires_at IS NOT NULL AND expires_at <= ?');
      params.push(effectiveNow);
    } else if (filter.status === 'used_up') {
      conditions.push('revoked = 0 AND (expires_at IS NULL OR expires_at > ?) AND used_count >= max_uses');
      params.push(effectiveNow);
    } else if (filter.status === 'active') {
      conditions.push('revoked = 0 AND (expires_at IS NULL OR expires_at > ?) AND used_count < max_uses');
      params.push(effectiveNow);
    }

    if (filter.search !== undefined && filter.search.trim().length > 0) {
      const pattern = `%${escapeLikePattern(filter.search.trim())}%`;
      conditions.push(
        "(code LIKE ? COLLATE NOCASE ESCAPE '\\' OR COALESCE(note, '') LIKE ? COLLATE NOCASE ESCAPE '\\' OR COALESCE(bound_guild_id, '') LIKE ? COLLATE NOCASE ESCAPE '\\')",
      );
      params.push(pattern, pattern, pattern);
    }

    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM invite_codes ${whereSql}`)
      .get(...params) as { cnt: number };
    const total = Number(countRow.cnt);
    const pageTotal = total === 0 ? 0 : Math.ceil(total / pageSize);
    const offset = (page - 1) * pageSize;

    const rows = this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS}
         FROM invite_codes
         ${whereSql}
         ORDER BY created_at DESC, code ASC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, pageSize, offset) as unknown as RawInviteCodeRow[];

    return {
      items: rows.map(mapRow),
      total,
      page,
      pageSize,
      pageTotal,
    };
  }

  listByGuildId(guildId: string): InviteCodeRecord[] {
    const rows = this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS}
         FROM invite_codes
         WHERE bound_guild_id = ?
         ORDER BY created_at DESC, code ASC`,
      )
      .all(guildId) as unknown as RawInviteCodeRow[];
    return rows.map(mapRow);
  }

  findUnusedAutoCodeForGuild(guildId: string): InviteCodeRecord | null {
    const effectiveNow = new Date(this.nowIso()).toISOString();
    const row = this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS}
         FROM invite_codes
         WHERE bound_guild_id = ?
           AND source = 'auto_guild_join'
           AND revoked = 0
           AND used_count = 0
           AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY created_at DESC
         LIMIT 1`,
      )
      .get(guildId, effectiveNow) as unknown as RawInviteCodeRow | undefined;
    return row ? mapRow(row) : null;
  }

  hasUsedAutoCodeForGuild(guildId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1
         FROM invite_codes
         WHERE bound_guild_id = ?
           AND source = 'auto_guild_join'
           AND used_count > 0
         LIMIT 1`,
      )
      .get(guildId);
    return row !== undefined;
  }

  countAutoIssuedForOwnerSince(ownerId: string, sinceIso: string): number {
    const effectiveSince = new Date(sinceIso).toISOString();
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM invite_codes
         WHERE issued_for_owner_id = ?
           AND source = 'auto_guild_join'
           AND created_at >= ?`,
      )
      .get(ownerId, effectiveSince) as { cnt: number };
    return Number(row.cnt);
  }

  countAutoIssuedSince(sinceIso: string): number {
    const effectiveSince = new Date(sinceIso).toISOString();
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM invite_codes
         WHERE source = 'auto_guild_join'
           AND created_at >= ?`,
      )
      .get(effectiveSince) as { cnt: number };
    return Number(row.cnt);
  }

  revokeCode(code: string): boolean {
    const normalized = normalizeInviteCode(code);
    if (!normalized) {
      return false;
    }
    const result = this.db
      .prepare('UPDATE invite_codes SET revoked = 1 WHERE code = ? AND revoked = 0')
      .run(normalized);
    return Number(result.changes) > 0;
  }

  validateCode(code: string, options?: { guildId?: string }): InviteCodeValidationResult {
    const normalized = normalizeInviteCode(code);
    if (!normalized) {
      return { valid: false, reason: 'not_found' };
    }

    const record = this.getByCode(normalized);
    if (!record) {
      return { valid: false, reason: 'not_found' };
    }
    if (record.revoked) {
      return { valid: false, reason: 'revoked', record };
    }

    const now = new Date(this.nowIso()).toISOString();
    if (record.expiresAt !== null && record.expiresAt <= now) {
      return { valid: false, reason: 'expired', record };
    }
    if (record.usedCount >= record.maxUses) {
      return { valid: false, reason: 'exhausted', record };
    }
    if (
      record.boundGuildId !== null &&
      options !== undefined &&
      options.guildId?.trim() !== record.boundGuildId
    ) {
      return { valid: false, reason: 'guild_mismatch', record };
    }

    return { valid: true, record };
  }

  consume(code: string, _channelId: string, options?: { guildId?: string }): boolean {
    return this.consumeCodeAtomically(code, options);
  }

  consumeCodeAtomically(code: string, options?: { guildId?: string }): boolean {
    const normalized = normalizeInviteCode(code);
    if (!normalized) {
      return false;
    }

    const now = new Date(this.nowIso()).toISOString();
    const guildId = options?.guildId?.trim() || null;
    const result = this.db
      .prepare(
        `UPDATE invite_codes
         SET used_count = used_count + 1, last_used_at = ?
         WHERE code = ?
           AND revoked = 0
           AND used_count < max_uses
           AND (expires_at IS NULL OR expires_at > ?)
           AND (bound_guild_id IS NULL OR (? IS NOT NULL AND bound_guild_id = ?))`,
      )
      .run(now, normalized, now, guildId, guildId);

    return Number(result.changes) === 1;
  }

  private getByCode(normalizedCode: string): InviteCodeRecord | null {
    const row = this.db
      .prepare(`SELECT ${SELECT_COLUMNS} FROM invite_codes WHERE code = ?`)
      .get(normalizedCode) as unknown as RawInviteCodeRow | undefined;
    return row ? mapRow(row) : null;
  }
}
