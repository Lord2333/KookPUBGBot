import type { DatabaseSync } from 'node:sqlite';
import { GlobalMetaStore } from './global-meta-store.js';
import { withTransaction } from './db.js';

export type MatchStatus =
  | 'processing'
  | 'pushed'
  | 'retry_pending'
  | 'failed'
  | 'baselined'
  | 'skipped_old'
  | 'skipped_mode';

export interface FailedAttemptResult {
  retryCount: number;
  terminal: boolean;
}

export interface MatchStoreStats {
  pushedCount: number;
  lastPollAt: string | null;
}

export const SENTINEL_ROSTER_ID = '*';
export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_PROCESSED_MATCH_PURGE_BATCH_SIZE = 1000;

const AUTO_PUSH_PAUSED_KEY = 'auto_push_paused';
const LAST_POLL_AT_KEY = 'last_poll_at';

const TERMINAL_STATUS_LIST = [
  'pushed',
  'failed',
  'baselined',
  'skipped_old',
  'skipped_mode',
] as const satisfies readonly MatchStatus[];

const TERMINAL_STATUSES: ReadonlySet<string> = new Set<MatchStatus>(TERMINAL_STATUS_LIST);
const TERMINAL_STATUS_SQL_LIST = TERMINAL_STATUS_LIST.map((s) => `'${s}'`).join(', ');

interface MatchStatusRow {
  roster_id: string;
  status: string;
}

interface RosterRetryRow {
  status: string;
  retry_count: number;
}

export class MatchStore {
  readonly channelId: string;
  private readonly globalMeta: GlobalMetaStore;

  constructor(
    private readonly db: DatabaseSync,
    channelId: string,
    private readonly nowMs: () => number = () => Date.now(),
  ) {
    const normalized = channelId.trim();
    if (!normalized) {
      throw new Error('MatchStore requires a non-empty channelId');
    }
    this.channelId = normalized;
    this.globalMeta = new GlobalMetaStore(db);
  }

  private currentIso(): string {
    return new Date(this.nowMs()).toISOString();
  }

  isMatchFullyDone(matchId: string): boolean {
    const rows = this.db
      .prepare(
        'SELECT roster_id, status FROM processed_matches WHERE channel_id = ? AND match_id = ?',
      )
      .all(this.channelId, matchId) as unknown as MatchStatusRow[];

    if (rows.length === 0) {
      return false;
    }

    if (rows.some((row) => row.roster_id === SENTINEL_ROSTER_ID)) {
      return true;
    }

    return rows.every((row) => TERMINAL_STATUSES.has(row.status));
  }

  baselineMatches(matchIds: string[]): number {
    if (matchIds.length === 0) {
      return 0;
    }

    return withTransaction(this.db, () => {
      const nowIso = this.currentIso();
      const stmt = this.db.prepare(
        `INSERT OR IGNORE INTO processed_matches (channel_id, match_id, roster_id, status, retry_count, last_error, updated_at)
         VALUES (?, ?, ?, 'baselined', 0, NULL, ?)`,
      );
      let inserted = 0;
      for (const matchId of matchIds) {
        const res = stmt.run(this.channelId, matchId, SENTINEL_ROSTER_ID, nowIso);
        inserted += Number(res.changes);
      }
      return inserted;
    });
  }

  markMatchSkipped(matchId: string, reason: 'skipped_old' | 'skipped_mode'): void {
    const nowIso = this.currentIso();
    this.db
      .prepare(
        `INSERT INTO processed_matches (channel_id, match_id, roster_id, status, retry_count, last_error, updated_at)
         VALUES (?, ?, ?, ?, 0, NULL, ?)
         ON CONFLICT(channel_id, match_id, roster_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`,
      )
      .run(this.channelId, matchId, SENTINEL_ROSTER_ID, reason, nowIso);
  }

  claimRosterMatch(
    matchId: string,
    rosterId: string,
    maxRetries: number = DEFAULT_MAX_RETRIES,
  ): boolean {
    if (rosterId === SENTINEL_ROSTER_ID) {
      throw new Error(`rosterId cannot be sentinel "${SENTINEL_ROSTER_ID}"`);
    }

    return withTransaction(this.db, () => {
      const sentinel = this.db
        .prepare(
          'SELECT 1 FROM processed_matches WHERE channel_id = ? AND match_id = ? AND roster_id = ?',
        )
        .get(this.channelId, matchId, SENTINEL_ROSTER_ID);
      if (sentinel) {
        return false;
      }

      const existing = this.db
        .prepare(
          'SELECT status, retry_count FROM processed_matches WHERE channel_id = ? AND match_id = ? AND roster_id = ?',
        )
        .get(this.channelId, matchId, rosterId) as unknown as RosterRetryRow | undefined;

      const nowIso = this.currentIso();
      if (!existing) {
        this.db
          .prepare(
            `INSERT INTO processed_matches (channel_id, match_id, roster_id, status, retry_count, last_error, updated_at)
             VALUES (?, ?, ?, 'processing', 0, NULL, ?)`,
          )
          .run(this.channelId, matchId, rosterId, nowIso);
        return true;
      }

      if (existing.status === 'retry_pending' && existing.retry_count < maxRetries) {
        this.db
          .prepare(
            `UPDATE processed_matches
             SET status = 'processing', updated_at = ?
             WHERE channel_id = ? AND match_id = ? AND roster_id = ?`,
          )
          .run(nowIso, this.channelId, matchId, rosterId);
        return true;
      }

      return false;
    });
  }

  markPushed(matchId: string, rosterId: string): void {
    if (rosterId === SENTINEL_ROSTER_ID) {
      throw new Error(`rosterId cannot be sentinel "${SENTINEL_ROSTER_ID}"`);
    }
    const nowIso = this.currentIso();
    this.db
      .prepare(
        `INSERT INTO processed_matches (channel_id, match_id, roster_id, status, retry_count, last_error, updated_at)
         VALUES (?, ?, ?, 'pushed', 0, NULL, ?)
         ON CONFLICT(channel_id, match_id, roster_id) DO UPDATE
           SET status = 'pushed', last_error = NULL, updated_at = excluded.updated_at`,
      )
      .run(this.channelId, matchId, rosterId, nowIso);
  }

  markFailedAttempt(
    matchId: string,
    rosterId: string,
    errorMessage: string,
    maxRetries: number = DEFAULT_MAX_RETRIES,
  ): FailedAttemptResult {
    if (rosterId === SENTINEL_ROSTER_ID) {
      throw new Error(`rosterId cannot be sentinel "${SENTINEL_ROSTER_ID}"`);
    }
    return withTransaction(this.db, () => {
      const existing = this.db
        .prepare(
          'SELECT retry_count FROM processed_matches WHERE channel_id = ? AND match_id = ? AND roster_id = ?',
        )
        .get(this.channelId, matchId, rosterId) as { retry_count: number } | undefined;

      const nextRetryCount = (existing ? Number(existing.retry_count) : 0) + 1;
      const terminal = nextRetryCount >= maxRetries;
      const nextStatus: MatchStatus = terminal ? 'failed' : 'retry_pending';
      const nowIso = this.currentIso();

      this.db
        .prepare(
          `INSERT INTO processed_matches (channel_id, match_id, roster_id, status, retry_count, last_error, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(channel_id, match_id, roster_id) DO UPDATE
             SET status = excluded.status,
                 retry_count = excluded.retry_count,
                 last_error = excluded.last_error,
                 updated_at = excluded.updated_at`,
        )
        .run(this.channelId, matchId, rosterId, nextStatus, nextRetryCount, errorMessage, nowIso);

      return { retryCount: nextRetryCount, terminal };
    });
  }

  recoverStaleProcessing(olderThanMs: number): number {
    if (olderThanMs < 0) {
      throw new Error(`olderThanMs must be >= 0, got ${olderThanMs}`);
    }
    const now = this.nowMs();
    const cutoffIso = new Date(now - olderThanMs).toISOString();
    const nowIso = new Date(now).toISOString();

    const result = this.db
      .prepare(
        `UPDATE processed_matches
         SET status = 'retry_pending', updated_at = ?
         WHERE channel_id = ? AND status = 'processing' AND updated_at <= ?`,
      )
      .run(nowIso, this.channelId, cutoffIso);

    return Number(result.changes);
  }

  isAutoPushPaused(): boolean {
    const row = this.db
      .prepare('SELECT value FROM channel_meta WHERE channel_id = ? AND key = ?')
      .get(this.channelId, AUTO_PUSH_PAUSED_KEY) as { value: string } | undefined;
    return row?.value === '1';
  }

  setAutoPushPaused(paused: boolean): void {
    this.db
      .prepare(
        `INSERT INTO channel_meta (channel_id, key, value)
         VALUES (?, ?, ?)
         ON CONFLICT(channel_id, key) DO UPDATE SET value = excluded.value`,
      )
      .run(this.channelId, AUTO_PUSH_PAUSED_KEY, paused ? '1' : '0');
  }

  getStats(): MatchStoreStats {
    const pushedRow = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM processed_matches WHERE channel_id = ? AND status = 'pushed'",
      )
      .get(this.channelId) as { cnt: number };
    const lastPollRow = this.db
      .prepare('SELECT value FROM channel_meta WHERE channel_id = ? AND key = ?')
      .get(this.channelId, LAST_POLL_AT_KEY) as { value: string } | undefined;

    return {
      pushedCount: Number(pushedRow.cnt),
      lastPollAt: lastPollRow ? String(lastPollRow.value) : null,
    };
  }

  setLastPollAt(iso: string): void {
    this.db
      .prepare(
        `INSERT INTO channel_meta (channel_id, key, value)
         VALUES (?, ?, ?)
         ON CONFLICT(channel_id, key) DO UPDATE SET value = excluded.value`,
      )
      .run(this.channelId, LAST_POLL_AT_KEY, iso);
  }

  /** @deprecated Use GlobalMetaStore.getLastNotifiedVersion() directly (migrated in Phase 6). */
  getLastNotifiedVersion(): string | null {
    return this.globalMeta.getLastNotifiedVersion();
  }

  /** @deprecated Use GlobalMetaStore.setLastNotifiedVersion() directly (migrated in Phase 6). */
  setLastNotifiedVersion(version: string): void {
    this.globalMeta.setLastNotifiedVersion(version);
  }

  static clearOldTerminalErrorsGlobal(db: DatabaseSync, cutoffIso: string): number {
    return clearOldTerminalErrorsGlobal(db, cutoffIso);
  }

  static purgeOldTerminalMatchesGlobal(
    db: DatabaseSync,
    cutoffIso: string,
    batchSize: number = DEFAULT_PROCESSED_MATCH_PURGE_BATCH_SIZE,
  ): number {
    return purgeOldTerminalMatchesGlobal(db, cutoffIso, batchSize);
  }
}

export function clearOldTerminalErrorsGlobal(db: DatabaseSync, cutoffIso: string): number {
  const result = db
    .prepare(
      `UPDATE processed_matches
       SET last_error = NULL
       WHERE last_error IS NOT NULL
         AND status IN (${TERMINAL_STATUS_SQL_LIST})
         AND updated_at < ?`,
    )
    .run(cutoffIso);
  return Number(result.changes);
}

export function purgeOldTerminalMatchesGlobal(
  db: DatabaseSync,
  cutoffIso: string,
  batchSize: number = DEFAULT_PROCESSED_MATCH_PURGE_BATCH_SIZE,
): number {
  const effectiveBatchSize = Math.max(1, Math.floor(batchSize));
  const stmt = db.prepare(
    `DELETE FROM processed_matches
     WHERE rowid IN (
       SELECT rowid
       FROM processed_matches
       WHERE status IN (${TERMINAL_STATUS_SQL_LIST})
         AND updated_at < ?
       LIMIT ?
     )`,
  );

  let totalDeleted = 0;
  while (true) {
    const result = stmt.run(cutoffIso, effectiveBatchSize);
    const changes = Number(result.changes);
    totalDeleted += changes;
    if (changes < effectiveBatchSize) {
      break;
    }
  }
  return totalDeleted;
}
