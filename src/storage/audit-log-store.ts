import { appendFileSync, chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import { isEncryptedValue, redactSecretTokens } from '../security/secret-box.js';
import type { PaginatedResult } from './guild-store.js';

export const DEFAULT_AUDIT_PURGE_BATCH_SIZE = 1000;

export type AuditSource = 'admin_api' | 'kook_dm' | 'system_security';
export type AuditResult = 'ok' | 'failed';

export interface AuditLogRecord {
  id: number;
  source: AuditSource;
  actor: string;
  action: string;
  targetType: string | null;
  targetId: string | null;
  payloadSummary: Record<string, unknown> | null;
  ip: string | null;
  result: AuditResult;
  errorMessage: string | null;
  createdAt: string;
}

export interface AppendAuditLogInput {
  source: AuditSource;
  actor: string;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  payloadSummary?: Record<string, unknown> | null;
  ip?: string | null;
  result: AuditResult;
  errorMessage?: string | null;
  createdAt?: string;
}

export interface AuditLogFilter {
  page?: number;
  pageSize?: number;
  source?: AuditSource;
  result?: AuditResult;
  action?: string;
  actor?: string;
  targetId?: string;
  fromUtc?: string;
  toUtc?: string;
}

interface RawAuditLogRow {
  id: number;
  source: AuditSource;
  actor: string;
  action: string;
  target_type: string | null;
  target_id: string | null;
  payload_summary_json: string | null;
  ip: string | null;
  result: AuditResult;
  error_message: string | null;
  created_at: string;
}

const SELECT_COLUMNS = `
  id, source, actor, action, target_type, target_id,
  payload_summary_json, ip, result, error_message, created_at
`;

const SENSITIVE_KEY_RE =
  /^(?:pubg_?api_?key|llm_?api_?key|api_?key|secret|secret_?hash|secret_?salt|password|access_?token|bot_?token|kook_?bot_?token|config_?master_?key|master_?key|authorization|bearer|private_?key|cookie|webhook_?url)$/i;
const SENSITIVE_KEY_SUFFIX_RE =
  /(?:apikey|api_key|secret|password|bottoken|bot_token|masterkey|master_key|privatekey|private_key)$/i;

const MAX_SANITIZE_DEPTH = 6;

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_RE.test(key) || SENSITIVE_KEY_SUFFIX_RE.test(key);
}

function sanitizeString(value: string): string {
  if (isEncryptedValue(value)) {
    return '[REDACTED_CIPHERTEXT]';
  }
  return redactSecretTokens(value);
}

function sanitizeValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    return sanitizeString(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value !== 'object') {
    return String(value);
  }
  if (depth >= MAX_SANITIZE_DEPTH) {
    return '[TRUNCATED]';
  }
  if (seen.has(value)) {
    return '[CIRCULAR]';
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, depth + 1, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (isSensitiveKey(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = sanitizeValue(v, depth + 1, seen);
    }
  }
  return out;
}

export function sanitizeAuditPayload(
  payload: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (payload === null || payload === undefined) {
    return null;
  }
  return sanitizeValue(payload, 0, new WeakSet()) as Record<string, unknown>;
}

function parsePayloadJson(raw: string | null): Record<string, unknown> | null {
  if (raw === null) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function mapRow(row: RawAuditLogRow): AuditLogRecord {
  return {
    id: Number(row.id),
    source: row.source,
    actor: row.actor,
    action: row.action,
    targetType: row.target_type,
    targetId: row.target_id,
    payloadSummary: parsePayloadJson(row.payload_summary_json),
    ip: row.ip,
    result: row.result,
    errorMessage: row.error_message,
    createdAt: row.created_at,
  };
}

/**
 * Append-only unified audit log store (`admin_audit_logs`) with strict payload
 * redaction and optional NDJSON.gz archival prior to batched retention pruning.
 */
export class AuditLogStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly nowIso: () => string = () => new Date().toISOString(),
  ) {}

  append(entry: AppendAuditLogInput): AuditLogRecord {
    const sanitizedPayload = sanitizeAuditPayload(entry.payloadSummary);
    const payloadJson = sanitizedPayload === null ? null : JSON.stringify(sanitizedPayload);
    const errorMessage =
      entry.errorMessage !== undefined && entry.errorMessage !== null
        ? sanitizeString(entry.errorMessage)
        : null;
    const createdAt =
      entry.createdAt !== undefined ? new Date(entry.createdAt).toISOString() : this.nowIso();

    const info = this.db
      .prepare(
        `INSERT INTO admin_audit_logs (
           source, actor, action, target_type, target_id,
           payload_summary_json, ip, result, error_message, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.source,
        entry.actor,
        entry.action,
        entry.targetType ?? null,
        entry.targetId ?? null,
        payloadJson,
        entry.ip ?? null,
        entry.result,
        errorMessage,
        createdAt,
      );

    return {
      id: Number(info.lastInsertRowid),
      source: entry.source,
      actor: entry.actor,
      action: entry.action,
      targetType: entry.targetType ?? null,
      targetId: entry.targetId ?? null,
      payloadSummary: sanitizedPayload,
      ip: entry.ip ?? null,
      result: entry.result,
      errorMessage,
      createdAt,
    };
  }

  listFiltered(filter: AuditLogFilter = {}): PaginatedResult<AuditLogRecord> {
    const page = Math.max(1, Math.floor(filter.page ?? 1));
    const pageSize = Math.min(100, Math.max(1, Math.floor(filter.pageSize ?? 20)));
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (filter.source !== undefined) {
      conditions.push('source = ?');
      params.push(filter.source);
    }
    if (filter.result !== undefined) {
      conditions.push('result = ?');
      params.push(filter.result);
    }
    if (filter.action !== undefined && filter.action.trim().length > 0) {
      conditions.push('action = ?');
      params.push(filter.action.trim());
    }
    if (filter.actor !== undefined && filter.actor.trim().length > 0) {
      conditions.push('actor = ?');
      params.push(filter.actor.trim());
    }
    if (filter.targetId !== undefined && filter.targetId.trim().length > 0) {
      conditions.push('target_id = ?');
      params.push(filter.targetId.trim());
    }
    if (filter.fromUtc !== undefined) {
      conditions.push('created_at >= ?');
      params.push(new Date(filter.fromUtc).toISOString());
    }
    if (filter.toUtc !== undefined) {
      conditions.push('created_at <= ?');
      params.push(new Date(filter.toUtc).toISOString());
    }

    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM admin_audit_logs ${whereSql}`)
      .get(...params) as { cnt: number };
    const total = Number(countRow.cnt);
    const pageTotal = total === 0 ? 0 : Math.ceil(total / pageSize);
    const offset = (page - 1) * pageSize;

    const rows = this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS}
         FROM admin_audit_logs
         ${whereSql}
         ORDER BY created_at DESC, id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, pageSize, offset) as unknown as RawAuditLogRow[];

    return {
      items: rows.map(mapRow),
      total,
      page,
      pageSize,
      pageTotal,
    };
  }

  static exportAndPurgeOlderThanGlobal(
    db: DatabaseSync,
    cutoffIso: string,
    options: { archiveDir?: string; batchSize?: number } = {},
  ): { archived: number; deleted: number; archivePath: string | null } {
    const effectiveCutoff = new Date(cutoffIso).toISOString();
    const effectiveBatchSize = Math.max(
      1,
      Math.floor(options.batchSize ?? DEFAULT_AUDIT_PURGE_BATCH_SIZE),
    );
    const archiveDir = options.archiveDir?.trim() || undefined;

    let archived = 0;
    let deleted = 0;
    let lastArchivePath: string | null = null;

    const selectStmt = db.prepare(
      `SELECT ${SELECT_COLUMNS}
       FROM admin_audit_logs
       WHERE created_at <= ?
       ORDER BY id ASC
       LIMIT ?`,
    );

    const deleteBatchStmt = db.prepare(
      `DELETE FROM admin_audit_logs
       WHERE rowid IN (
         SELECT rowid FROM admin_audit_logs
         WHERE id <= ? AND created_at <= ?
         LIMIT ?
       )`,
    );

    while (true) {
      const batch = selectStmt.all(effectiveCutoff, effectiveBatchSize) as unknown as RawAuditLogRow[];
      if (batch.length === 0) {
        break;
      }

      const maxId = Number(batch[batch.length - 1]!.id);

      if (archiveDir) {
        // Group exported lines by YYYYMM of created_at and append gzip members (RFC 1952).
        const byMonth = new Map<string, string[]>();
        for (const row of batch) {
          const ym = row.created_at.slice(0, 7).replace('-', '');
          const monthKey = /^\d{6}$/.test(ym) ? ym : 'unknown';
          let lines = byMonth.get(monthKey);
          if (!lines) {
            lines = [];
            byMonth.set(monthKey, lines);
          }
          lines.push(JSON.stringify(mapRow(row)));
        }

        const targetDir = join(archiveDir, 'audit');
        mkdirSync(targetDir, { recursive: true });
        for (const [monthKey, lines] of byMonth.entries()) {
          const filePath = join(targetDir, `audit-logs-${monthKey}.ndjson.gz`);
          const gzChunk = gzipSync(Buffer.from(`${lines.join('\n')}\n`, 'utf8'));
          appendFileSync(filePath, gzChunk, { mode: 0o600 });
          try {
            chmodSync(filePath, 0o600);
          } catch {
            // Ignore chmod failures on filesystems that don't support POSIX modes
          }
          lastArchivePath = filePath;
          archived += lines.length;
        }
      }

      const res = deleteBatchStmt.run(maxId, effectiveCutoff, effectiveBatchSize);
      const changes = Number(res.changes);
      deleted += changes;
      if (changes === 0) {
        break;
      }
      if (batch.length < effectiveBatchSize) {
        break;
      }
    }

    return { archived, deleted, archivePath: lastArchivePath };
  }
}
