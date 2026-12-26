import type { DatabaseSync } from 'node:sqlite';
import type { ChannelTier } from './channel-store.js';
import { withTransaction } from './db.js';
import type { PaginatedResult } from './guild-store.js';

export const DEFAULT_BROADCAST_PURGE_BATCH_SIZE = 1000;

export type ChannelHealthStatus =
  | 'running'
  | 'paused'
  | 'hibernated'
  | 'auth_error'
  | 'kook_error'
  | 'exited';

export type BroadcastContentType = 'kmarkdown' | 'card';
export type BroadcastTargetScope = 'all_active' | 'by_tier' | 'by_status' | 'channel_ids';
export type BroadcastStatus = 'queued' | 'running' | 'completed' | 'cancelled' | 'failed';
export type BroadcastDeliveryStatus = 'pending' | 'sent' | 'failed' | 'recalled';

export interface BroadcastTargetFilter {
  scope: BroadcastTargetScope;
  tiers?: ChannelTier[];
  statuses?: ChannelHealthStatus[];
  channelIds?: string[];
}

export interface BroadcastJobRecord {
  id: string;
  title: string;
  contentType: BroadcastContentType;
  content: string;
  targetFilter: BroadcastTargetFilter;
  status: BroadcastStatus;
  totalTargets: number;
  sentCount: number;
  failedCount: number;
  recalledCount: number;
  ratePerSec: number;
  createdBy: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface CreateBroadcastJobInput {
  id: string;
  title: string;
  contentType: BroadcastContentType;
  content: string;
  targetFilter: BroadcastTargetFilter;
  status?: BroadcastStatus;
  totalTargets?: number;
  ratePerSec?: number;
  createdBy: string;
  createdAt?: string;
}

export interface BroadcastDeliveryRecord {
  jobId: string;
  channelId: string;
  guildId: string;
  channelName: string | null;
  status: BroadcastDeliveryStatus;
  msgId: string | null;
  error: string | null;
  sentAt: string | null;
  recalledAt: string | null;
}

export interface InsertBroadcastDeliveryInput {
  channelId: string;
  guildId: string;
  channelName?: string | null;
  status?: BroadcastDeliveryStatus;
}

export interface UpdateBroadcastDeliveryPatch {
  status?: BroadcastDeliveryStatus;
  msgId?: string | null;
  error?: string | null;
  sentAt?: string | null;
  recalledAt?: string | null;
}

interface RawJobRow {
  id: string;
  title: string;
  content_type: BroadcastContentType;
  content: string;
  target_filter_json: string;
  status: BroadcastStatus;
  total_targets: number;
  sent_count: number;
  failed_count: number;
  recalled_count: number;
  rate_per_sec: number;
  created_by: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

interface RawDeliveryRow {
  job_id: string;
  channel_id: string;
  guild_id: string;
  channel_name: string | null;
  status: BroadcastDeliveryStatus;
  msg_id: string | null;
  error: string | null;
  sent_at: string | null;
  recalled_at: string | null;
}

const JOB_COLUMNS = `
  id, title, content_type, content, target_filter_json, status,
  total_targets, sent_count, failed_count, recalled_count, rate_per_sec,
  created_by, created_at, started_at, finished_at
`;

const DELIVERY_COLUMNS = `
  job_id, channel_id, guild_id, channel_name, status, msg_id, error, sent_at, recalled_at
`;

function parseTargetFilter(raw: string): BroadcastTargetFilter {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as BroadcastTargetFilter;
    }
  } catch {
    // Fall through to safe default
  }
  return { scope: 'all_active' };
}

function mapJobRow(row: RawJobRow): BroadcastJobRecord {
  return {
    id: row.id,
    title: row.title,
    contentType: row.content_type,
    content: row.content,
    targetFilter: parseTargetFilter(row.target_filter_json),
    status: row.status,
    totalTargets: Number(row.total_targets),
    sentCount: Number(row.sent_count),
    failedCount: Number(row.failed_count),
    recalledCount: Number(row.recalled_count),
    ratePerSec: Number(row.rate_per_sec),
    createdBy: row.created_by,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

function mapDeliveryRow(row: RawDeliveryRow): BroadcastDeliveryRecord {
  return {
    jobId: row.job_id,
    channelId: row.channel_id,
    guildId: row.guild_id,
    channelName: row.channel_name,
    status: row.status,
    msgId: row.msg_id,
    error: row.error,
    sentAt: row.sent_at,
    recalledAt: row.recalled_at,
  };
}

/**
 * Storage layer for controlled broadcast jobs (`broadcast_jobs`) and per-channel
 * delivery receipts (`broadcast_deliveries`) supporting cancel and recall.
 */
export class BroadcastStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly nowIso: () => string = () => new Date().toISOString(),
  ) {}

  createJob(input: CreateBroadcastJobInput): BroadcastJobRecord {
    const id = input.id.trim();
    const title = input.title.trim();
    const createdBy = input.createdBy.trim();
    if (!id) {
      throw new Error('Broadcast job id must be a non-empty string');
    }
    if (!title) {
      throw new Error('Broadcast job title must be a non-empty string');
    }
    if (!createdBy) {
      throw new Error('Broadcast job createdBy must be a non-empty string');
    }

    const createdAt =
      input.createdAt !== undefined ? new Date(input.createdAt).toISOString() : this.nowIso();
    const ratePerSec = input.ratePerSec ?? 1;

    this.db
      .prepare(
        `INSERT INTO broadcast_jobs (
           id, title, content_type, content, target_filter_json, status,
           total_targets, sent_count, failed_count, recalled_count, rate_per_sec,
           created_by, created_at, started_at, finished_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?, NULL, NULL)`,
      )
      .run(
        id,
        title,
        input.contentType,
        input.content,
        JSON.stringify(input.targetFilter),
        input.status ?? 'queued',
        Math.max(0, Math.floor(input.totalTargets ?? 0)),
        ratePerSec,
        createdBy,
        createdAt,
      );

    return this.getJob(id)!;
  }

  getJob(id: string): BroadcastJobRecord | null {
    const row = this.db
      .prepare(`SELECT ${JOB_COLUMNS} FROM broadcast_jobs WHERE id = ?`)
      .get(id) as unknown as RawJobRow | undefined;
    return row ? mapJobRow(row) : null;
  }

  listJobs(
    filter: { page?: number; pageSize?: number; status?: BroadcastStatus } = {},
  ): PaginatedResult<BroadcastJobRecord> {
    const page = Math.max(1, Math.floor(filter.page ?? 1));
    const pageSize = Math.min(100, Math.max(1, Math.floor(filter.pageSize ?? 20)));
    const whereSql = filter.status !== undefined ? 'WHERE status = ?' : '';
    const params: Array<string | number> = filter.status !== undefined ? [filter.status] : [];

    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM broadcast_jobs ${whereSql}`)
      .get(...params) as { cnt: number };
    const total = Number(countRow.cnt);
    const pageTotal = total === 0 ? 0 : Math.ceil(total / pageSize);
    const offset = (page - 1) * pageSize;

    const rows = this.db
      .prepare(
        `SELECT ${JOB_COLUMNS}
         FROM broadcast_jobs
         ${whereSql}
         ORDER BY created_at DESC, id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, pageSize, offset) as unknown as RawJobRow[];

    return {
      items: rows.map(mapJobRow),
      total,
      page,
      pageSize,
      pageTotal,
    };
  }

  updateJobStatus(
    id: string,
    status: BroadcastStatus,
    timestamps?: { startedAt?: string | null; finishedAt?: string | null },
  ): boolean {
    const sets = ['status = ?'];
    const params: Array<string | null> = [status];

    if (timestamps?.startedAt !== undefined) {
      sets.push('started_at = ?');
      params.push(timestamps.startedAt === null ? null : new Date(timestamps.startedAt).toISOString());
    }
    if (timestamps?.finishedAt !== undefined) {
      sets.push('finished_at = ?');
      params.push(
        timestamps.finishedAt === null ? null : new Date(timestamps.finishedAt).toISOString(),
      );
    }

    params.push(id);
    const result = this.db
      .prepare(`UPDATE broadcast_jobs SET ${sets.join(', ')} WHERE id = ?`)
      .run(...params);
    return Number(result.changes) > 0;
  }

  incrementJobCounts(
    id: string,
    delta: { sent?: number; failed?: number; recalled?: number },
  ): boolean {
    const sent = Math.trunc(delta.sent ?? 0);
    const failed = Math.trunc(delta.failed ?? 0);
    const recalled = Math.trunc(delta.recalled ?? 0);
    const result = this.db
      .prepare(
        `UPDATE broadcast_jobs
         SET sent_count = sent_count + ?,
             failed_count = failed_count + ?,
             recalled_count = recalled_count + ?
         WHERE id = ?`,
      )
      .run(sent, failed, recalled, id);
    return Number(result.changes) > 0;
  }

  insertDeliveries(jobId: string, deliveries: readonly InsertBroadcastDeliveryInput[]): number {
    if (deliveries.length === 0) {
      return 0;
    }
    return withTransaction(this.db, () => {
      const stmt = this.db.prepare(
        `INSERT OR IGNORE INTO broadcast_deliveries (
           job_id, channel_id, guild_id, channel_name, status, msg_id, error, sent_at, recalled_at
         ) VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)`,
      );
      let inserted = 0;
      for (const item of deliveries) {
        const res = stmt.run(
          jobId,
          item.channelId,
          item.guildId,
          item.channelName ?? null,
          item.status ?? 'pending',
        );
        inserted += Number(res.changes);
      }
      return inserted;
    });
  }

  listDeliveries(
    jobId: string,
    filter: { page?: number; pageSize?: number; status?: BroadcastDeliveryStatus } = {},
  ): PaginatedResult<BroadcastDeliveryRecord> {
    const page = Math.max(1, Math.floor(filter.page ?? 1));
    const pageSize = Math.min(100, Math.max(1, Math.floor(filter.pageSize ?? 20)));
    const conditions = ['job_id = ?'];
    const params: Array<string | number> = [jobId];

    if (filter.status !== undefined) {
      conditions.push('status = ?');
      params.push(filter.status);
    }

    const whereSql = `WHERE ${conditions.join(' AND ')}`;
    const countRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM broadcast_deliveries ${whereSql}`)
      .get(...params) as { cnt: number };
    const total = Number(countRow.cnt);
    const pageTotal = total === 0 ? 0 : Math.ceil(total / pageSize);
    const offset = (page - 1) * pageSize;

    const rows = this.db
      .prepare(
        `SELECT ${DELIVERY_COLUMNS}
         FROM broadcast_deliveries
         ${whereSql}
         ORDER BY rowid ASC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, pageSize, offset) as unknown as RawDeliveryRow[];

    return {
      items: rows.map(mapDeliveryRow),
      total,
      page,
      pageSize,
      pageTotal,
    };
  }

  updateDelivery(jobId: string, channelId: string, patch: UpdateBroadcastDeliveryPatch): boolean {
    const sets: string[] = [];
    const params: Array<string | null> = [];

    if (patch.status !== undefined) {
      sets.push('status = ?');
      params.push(patch.status);
    }
    if (patch.msgId !== undefined) {
      sets.push('msg_id = ?');
      params.push(patch.msgId);
    }
    if (patch.error !== undefined) {
      sets.push('error = ?');
      params.push(patch.error);
    }
    if (patch.sentAt !== undefined) {
      sets.push('sent_at = ?');
      params.push(patch.sentAt === null ? null : new Date(patch.sentAt).toISOString());
    }
    if (patch.recalledAt !== undefined) {
      sets.push('recalled_at = ?');
      params.push(patch.recalledAt === null ? null : new Date(patch.recalledAt).toISOString());
    }

    if (sets.length === 0) {
      return false;
    }

    params.push(jobId, channelId);
    const result = this.db
      .prepare(`UPDATE broadcast_deliveries SET ${sets.join(', ')} WHERE job_id = ? AND channel_id = ?`)
      .run(...params);
    return Number(result.changes) > 0;
  }

  listPendingDeliveries(jobId: string): BroadcastDeliveryRecord[] {
    const rows = this.db
      .prepare(
        `SELECT ${DELIVERY_COLUMNS}
         FROM broadcast_deliveries
         WHERE job_id = ? AND status = 'pending'
         ORDER BY rowid ASC`,
      )
      .all(jobId) as unknown as RawDeliveryRow[];
    return rows.map(mapDeliveryRow);
  }

  listSentDeliveriesWithMsgId(jobId: string): BroadcastDeliveryRecord[] {
    const rows = this.db
      .prepare(
        `SELECT ${DELIVERY_COLUMNS}
         FROM broadcast_deliveries
         WHERE job_id = ?
           AND status = 'sent'
           AND msg_id IS NOT NULL
           AND msg_id != ''
         ORDER BY rowid ASC`,
      )
      .all(jobId) as unknown as RawDeliveryRow[];
    return rows.map(mapDeliveryRow);
  }

  static purgeOldJobsGlobal(
    db: DatabaseSync,
    cutoffIso: string,
    batchSize: number = DEFAULT_BROADCAST_PURGE_BATCH_SIZE,
  ): { deletedJobs: number; deletedDeliveries: number } {
    const effectiveCutoff = new Date(cutoffIso).toISOString();
    const effectiveBatchSize = Math.max(1, Math.floor(batchSize));

    // Delete deliveries for expired terminal jobs first so interrupted runs never leave orphans.
    const deleteDeliveriesStmt = db.prepare(
      `DELETE FROM broadcast_deliveries
       WHERE rowid IN (
         SELECT d.rowid
         FROM broadcast_deliveries d
         WHERE d.job_id IN (
           SELECT id FROM broadcast_jobs
           WHERE status IN ('completed', 'cancelled', 'failed')
             AND COALESCE(finished_at, created_at) <= ?
         )
         LIMIT ?
       )`,
    );

    const deleteJobsStmt = db.prepare(
      `DELETE FROM broadcast_jobs
       WHERE rowid IN (
         SELECT rowid FROM broadcast_jobs
         WHERE status IN ('completed', 'cancelled', 'failed')
           AND COALESCE(finished_at, created_at) <= ?
         LIMIT ?
       )`,
    );

    let deletedDeliveries = 0;
    while (true) {
      const res = deleteDeliveriesStmt.run(effectiveCutoff, effectiveBatchSize);
      const changes = Number(res.changes);
      deletedDeliveries += changes;
      if (changes < effectiveBatchSize) {
        break;
      }
    }

    let deletedJobs = 0;
    while (true) {
      const res = deleteJobsStmt.run(effectiveCutoff, effectiveBatchSize);
      const changes = Number(res.changes);
      deletedJobs += changes;
      if (changes < effectiveBatchSize) {
        break;
      }
    }

    return { deletedJobs, deletedDeliveries };
  }
}
