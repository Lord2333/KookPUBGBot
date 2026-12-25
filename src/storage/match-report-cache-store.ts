import type { DatabaseSync } from 'node:sqlite';
import type { MatchReportViewModel } from '../render/card-html.js';
import { withTransaction } from './db.js';

export const DEFAULT_MATCH_REPORT_CACHE_MAX_GLOBAL_ROWS = 500;
export const DEFAULT_MATCH_REPORT_CACHE_PURGE_BATCH_SIZE = 1000;

const MS_PER_DAY = 86_400_000;

export interface PutMatchReportCacheInput {
  matchId: string;
  rosterId: string;
  viewModel: MatchReportViewModel;
  finishedAtMs: number;
  ttlDays: number;
  maxGlobalRows?: number;
}

interface RawCacheRow {
  roster_id: string;
  view_model_json: string;
}

function isValidViewModelShape(value: unknown): value is MatchReportViewModel {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  return Array.isArray((value as { members?: unknown }).members);
}

/**
 * Channel-scoped store for lightweight serialized MatchReportViewModel JSON snapshots.
 * Enforces a global row cap and batched expiry deletion compatible with Node 22 node:sqlite.
 */
export class MatchReportCacheStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly channelId: string,
    private readonly nowMs: () => number = () => Date.now(),
  ) {}

  put(input: PutMatchReportCacheInput): void {
    const now = this.nowMs();
    const createdAt = new Date(now).toISOString();
    const ttlMs = Math.max(0, Number.isFinite(input.ttlDays) ? input.ttlDays : 0) * MS_PER_DAY;
    const expiresAt = new Date(now + ttlMs).toISOString();
    const viewModelJson = JSON.stringify(input.viewModel);
    const maxGlobalRows = Math.max(
      0,
      Math.floor(input.maxGlobalRows ?? DEFAULT_MATCH_REPORT_CACHE_MAX_GLOBAL_ROWS),
    );

    withTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO match_report_cache (
             channel_id, match_id, roster_id, view_model_json, finished_at_ms, created_at, expires_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(channel_id, match_id, roster_id) DO UPDATE SET
             view_model_json = excluded.view_model_json,
             finished_at_ms = excluded.finished_at_ms,
             created_at = excluded.created_at,
             expires_at = excluded.expires_at`,
        )
        .run(
          this.channelId,
          input.matchId,
          input.rosterId,
          viewModelJson,
          input.finishedAtMs,
          createdAt,
          expiresAt,
        );

      const countRow = this.db
        .prepare('SELECT COUNT(*) AS cnt FROM match_report_cache')
        .get() as { cnt: number };
      const excess = Number(countRow.cnt) - maxGlobalRows;
      if (excess > 0) {
        this.db
          .prepare(
            `DELETE FROM match_report_cache
             WHERE rowid IN (
               SELECT rowid
               FROM match_report_cache
               ORDER BY created_at ASC, rowid ASC
               LIMIT ?
             )`,
          )
          .run(excess);
      }
    });
  }

  findValidByMatchAndAccount(matchId: string, accountId: string): MatchReportViewModel | null {
    const nowIso = new Date(this.nowMs()).toISOString();
    const rows = this.db
      .prepare(
        `SELECT roster_id, view_model_json
         FROM match_report_cache
         WHERE channel_id = ? AND match_id = ? AND expires_at > ?
         ORDER BY created_at DESC, rowid DESC`,
      )
      .all(this.channelId, matchId, nowIso) as unknown as RawCacheRow[];

    for (const row of rows) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.view_model_json);
      } catch {
        this.deleteRow(matchId, row.roster_id);
        continue;
      }

      if (!isValidViewModelShape(parsed)) {
        this.deleteRow(matchId, row.roster_id);
        continue;
      }

      const hasAccount = parsed.members.some(
        (member) =>
          member !== null &&
          typeof member === 'object' &&
          (member as { accountId?: unknown }).accountId === accountId,
      );
      if (hasAccount) {
        return parsed;
      }
    }

    return null;
  }

  purgeExpiredGlobal(
    nowIso: string,
    batchSize: number = DEFAULT_MATCH_REPORT_CACHE_PURGE_BATCH_SIZE,
  ): number {
    return MatchReportCacheStore.purgeExpiredGlobal(this.db, nowIso, batchSize);
  }

  static purgeExpiredGlobal(
    db: DatabaseSync,
    nowIso: string,
    batchSize: number = DEFAULT_MATCH_REPORT_CACHE_PURGE_BATCH_SIZE,
  ): number {
    const effectiveBatchSize = Math.max(1, Math.floor(batchSize));
    const stmt = db.prepare(
      `DELETE FROM match_report_cache
       WHERE rowid IN (
         SELECT rowid
         FROM match_report_cache
         WHERE expires_at <= ?
         LIMIT ?
       )`,
    );

    let totalDeleted = 0;
    while (true) {
      const result = stmt.run(nowIso, effectiveBatchSize);
      const changes = Number(result.changes);
      totalDeleted += changes;
      if (changes < effectiveBatchSize) {
        break;
      }
    }
    return totalDeleted;
  }

  private deleteRow(matchId: string, rosterId: string): void {
    this.db
      .prepare(
        'DELETE FROM match_report_cache WHERE channel_id = ? AND match_id = ? AND roster_id = ?',
      )
      .run(this.channelId, matchId, rosterId);
  }
}
