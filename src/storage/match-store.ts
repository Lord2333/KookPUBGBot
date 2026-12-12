import type { DatabaseSync } from 'node:sqlite';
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

const AUTO_PUSH_PAUSED_KEY = 'auto_push_paused';
const LAST_POLL_AT_KEY = 'last_poll_at';
const LAST_NOTIFIED_VERSION_KEY = 'last_notified_version';

const TERMINAL_STATUSES: ReadonlySet<string> = new Set<MatchStatus>([
  'pushed',
  'failed',
  'baselined',
  'skipped_old',
  'skipped_mode',
]);

interface MatchStatusRow {
  roster_id: string;
  status: string;
}

interface RosterRetryRow {
  status: string;
  retry_count: number;
}

export class MatchStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly nowMs: () => number = () => Date.now(),
  ) {}

  private currentIso(): string {
    return new Date(this.nowMs()).toISOString();
  }

  isMatchFullyDone(matchId: string): boolean {
    const rows = this.db
      .prepare('SELECT roster_id, status FROM processed_matches WHERE match_id = ?')
      .all(matchId) as unknown as MatchStatusRow[];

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
        `INSERT OR IGNORE INTO processed_matches (match_id, roster_id, status, retry_count, last_error, updated_at)
         VALUES (?, ?, 'baselined', 0, NULL, ?)`,
      );
      let inserted = 0;
      for (const matchId of matchIds) {
        const res = stmt.run(matchId, SENTINEL_ROSTER_ID, nowIso);
        inserted += Number(res.changes);
      }
      return inserted;
    });
  }

  markMatchSkipped(matchId: string, reason: 'skipped_old' | 'skipped_mode'): void {
    const nowIso = this.currentIso();
    this.db
      .prepare(
        `INSERT INTO processed_matches (match_id, roster_id, status, retry_count, last_error, updated_at)
         VALUES (?, ?, ?, 0, NULL, ?)
         ON CONFLICT(match_id, roster_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`,
      )
      .run(matchId, SENTINEL_ROSTER_ID, reason, nowIso);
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
        .prepare('SELECT 1 FROM processed_matches WHERE match_id = ? AND roster_id = ?')
        .get(matchId, SENTINEL_ROSTER_ID);
      if (sentinel) {
        return false;
      }

      const existing = this.db
        .prepare(
          'SELECT status, retry_count FROM processed_matches WHERE match_id = ? AND roster_id = ?',
        )
        .get(matchId, rosterId) as unknown as RosterRetryRow | undefined;

      const nowIso = this.currentIso();
      if (!existing) {
        this.db
          .prepare(
            `INSERT INTO processed_matches (match_id, roster_id, status, retry_count, last_error, updated_at)
             VALUES (?, ?, 'processing', 0, NULL, ?)`,
          )
          .run(matchId, rosterId, nowIso);
        return true;
      }

      if (existing.status === 'retry_pending' && existing.retry_count < maxRetries) {
        this.db
          .prepare(
            `UPDATE processed_matches
             SET status = 'processing', updated_at = ?
             WHERE match_id = ? AND roster_id = ?`,
          )
          .run(nowIso, matchId, rosterId);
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
        `INSERT INTO processed_matches (match_id, roster_id, status, retry_count, last_error, updated_at)
         VALUES (?, ?, 'pushed', 0, NULL, ?)
         ON CONFLICT(match_id, roster_id) DO UPDATE
           SET status = 'pushed', last_error = NULL, updated_at = excluded.updated_at`,
      )
      .run(matchId, rosterId, nowIso);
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
          'SELECT retry_count FROM processed_matches WHERE match_id = ? AND roster_id = ?',
        )
        .get(matchId, rosterId) as { retry_count: number } | undefined;

      const nextRetryCount = (existing ? Number(existing.retry_count) : 0) + 1;
      const terminal = nextRetryCount >= maxRetries;
      const nextStatus: MatchStatus = terminal ? 'failed' : 'retry_pending';
      const nowIso = this.currentIso();

      this.db
        .prepare(
          `INSERT INTO processed_matches (match_id, roster_id, status, retry_count, last_error, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(match_id, roster_id) DO UPDATE
             SET status = excluded.status,
                 retry_count = excluded.retry_count,
                 last_error = excluded.last_error,
                 updated_at = excluded.updated_at`,
        )
        .run(matchId, rosterId, nextStatus, nextRetryCount, errorMessage, nowIso);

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
         WHERE status = 'processing' AND updated_at <= ?`,
      )
      .run(nowIso, cutoffIso);

    return Number(result.changes);
  }

  isAutoPushPaused(): boolean {
    const row = this.db
      .prepare('SELECT value FROM bot_meta WHERE key = ?')
      .get(AUTO_PUSH_PAUSED_KEY) as { value: string } | undefined;
    return row?.value === '1';
  }

  setAutoPushPaused(paused: boolean): void {
    this.db
      .prepare(
        `INSERT INTO bot_meta (key, value)
         VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(AUTO_PUSH_PAUSED_KEY, paused ? '1' : '0');
  }

  getStats(): MatchStoreStats {
    const pushedRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM processed_matches WHERE status = 'pushed'")
      .get() as { cnt: number };
    const lastPollRow = this.db
      .prepare('SELECT value FROM bot_meta WHERE key = ?')
      .get(LAST_POLL_AT_KEY) as { value: string } | undefined;

    return {
      pushedCount: Number(pushedRow.cnt),
      lastPollAt: lastPollRow ? String(lastPollRow.value) : null,
    };
  }

  setLastPollAt(iso: string): void {
    this.db
      .prepare(
        `INSERT INTO bot_meta (key, value)
         VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(LAST_POLL_AT_KEY, iso);
  }

  getLastNotifiedVersion(): string | null {
    const row = this.db
      .prepare('SELECT value FROM bot_meta WHERE key = ?')
      .get(LAST_NOTIFIED_VERSION_KEY) as { value: string } | undefined;
    return row ? String(row.value) : null;
  }

  setLastNotifiedVersion(version: string): void {
    this.db
      .prepare(
        `INSERT INTO bot_meta (key, value)
         VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(LAST_NOTIFIED_VERSION_KEY, version);
  }
}
