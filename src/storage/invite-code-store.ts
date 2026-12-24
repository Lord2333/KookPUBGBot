import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

// 32-char unambiguous alphabet (divides 256 evenly so byte & 31 has zero modulo bias).
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_CODE_GEN_ATTEMPTS = 5;

export interface InviteCodeRecord {
  code: string;
  maxUses: number;
  usedCount: number;
  expiresAt: string | null;
  revoked: boolean;
  createdBy: string;
  note: string | null;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface CreateInviteCodeInput {
  code?: string;
  maxUses?: number;
  expiresInHours?: number;
  expiresAt?: string | null;
  createdBy: string;
  note?: string | null;
}

export type InviteCodeInvalidReason = 'not_found' | 'revoked' | 'expired' | 'exhausted';

export interface InviteCodeValidationResult {
  valid: boolean;
  reason?: InviteCodeInvalidReason;
  record?: InviteCodeRecord;
}

interface RawInviteCodeRow {
  code: string;
  max_uses: number;
  used_count: number;
  expires_at: string | null;
  revoked: number;
  created_by: string;
  note: string | null;
  created_at: string;
  last_used_at: string | null;
}

function normalizeInviteCode(raw: string): string {
  return raw.trim().toUpperCase();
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
    maxUses: Number(row.max_uses),
    usedCount: Number(row.used_count),
    expiresAt: row.expires_at,
    revoked: row.revoked === 1,
    createdBy: row.created_by,
    note: row.note,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  };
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
    } else if (input.expiresInHours !== undefined) {
      if (!Number.isFinite(input.expiresInHours) || input.expiresInHours <= 0) {
        throw new Error(`expiresInHours must be a finite number > 0, got ${input.expiresInHours}`);
      }
      expiresAt = new Date(nowMs + input.expiresInHours * 3_600_000).toISOString();
    }

    const note = input.note ?? null;
    const stmt = this.db.prepare(
      `INSERT INTO invite_codes (
         code, max_uses, used_count, expires_at, revoked, created_by, note, created_at, last_used_at
       ) VALUES (?, ?, 0, ?, 0, ?, ?, ?, NULL)`,
    );

    if (input.code !== undefined) {
      const code = normalizeInviteCode(input.code);
      if (!code || /\s/.test(code)) {
        throw new Error('Invite code must be non-empty and contain no whitespace');
      }
      stmt.run(code, maxUses, expiresAt, createdBy, note, now);
      return this.getByCode(code)!;
    }

    for (let attempt = 0; attempt < MAX_CODE_GEN_ATTEMPTS; attempt += 1) {
      const code = generateInviteCode();
      try {
        stmt.run(code, maxUses, expiresAt, createdBy, note, now);
        return this.getByCode(code)!;
      } catch (error) {
        if (!isPrimaryKeyConflict(error) || attempt === MAX_CODE_GEN_ATTEMPTS - 1) {
          throw error;
        }
      }
    }

    throw new Error('Failed to generate unique invite code');
  }

  listCodes(): InviteCodeRecord[] {
    const rows = this.db
      .prepare(
        `SELECT code, max_uses, used_count, expires_at, revoked, created_by, note, created_at, last_used_at
         FROM invite_codes
         ORDER BY created_at DESC, code ASC`,
      )
      .all() as unknown as RawInviteCodeRow[];
    return rows.map(mapRow);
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

  validateCode(code: string): InviteCodeValidationResult {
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

    return { valid: true, record };
  }

  consumeCodeAtomically(code: string): boolean {
    const normalized = normalizeInviteCode(code);
    if (!normalized) {
      return false;
    }

    const now = new Date(this.nowIso()).toISOString();
    const result = this.db
      .prepare(
        `UPDATE invite_codes
         SET used_count = used_count + 1, last_used_at = ?
         WHERE code = ?
           AND revoked = 0
           AND used_count < max_uses
           AND (expires_at IS NULL OR expires_at > ?)`,
      )
      .run(now, normalized, now);

    return Number(result.changes) === 1;
  }

  private getByCode(normalizedCode: string): InviteCodeRecord | null {
    const row = this.db
      .prepare(
        `SELECT code, max_uses, used_count, expires_at, revoked, created_by, note, created_at, last_used_at
         FROM invite_codes
         WHERE code = ?`,
      )
      .get(normalizedCode) as unknown as RawInviteCodeRow | undefined;
    return row ? mapRow(row) : null;
  }
}
