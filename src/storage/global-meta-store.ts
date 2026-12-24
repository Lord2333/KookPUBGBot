import type { DatabaseSync } from 'node:sqlite';

export const LAST_NOTIFIED_VERSION_KEY = 'last_notified_version';

export class GlobalMetaStore {
  constructor(private readonly db: DatabaseSync) {}

  get(key: string): string | null {
    const row = this.db
      .prepare('SELECT value FROM bot_meta WHERE key = ?')
      .get(key) as { value: unknown } | undefined;
    if (!row || typeof row.value !== 'string') {
      return null;
    }
    return row.value;
  }

  set(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO bot_meta (key, value)
         VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  }

  delete(key: string): boolean {
    const result = this.db.prepare('DELETE FROM bot_meta WHERE key = ?').run(key);
    return Number(result.changes) > 0;
  }

  getLastNotifiedVersion(): string | null {
    return this.get(LAST_NOTIFIED_VERSION_KEY);
  }

  setLastNotifiedVersion(version: string): void {
    this.set(LAST_NOTIFIED_VERSION_KEY, version);
  }
}
