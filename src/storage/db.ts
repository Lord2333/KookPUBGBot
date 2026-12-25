import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  SCHEMA_VERSION,
  assertSupportedSchemaVersion,
  runMigrations,
  type DatabaseLogger,
  type OpenDatabaseOptions,
} from './migrations.js';

export { SCHEMA_VERSION, type DatabaseLogger, type OpenDatabaseOptions };

const txDepthByDb = new WeakMap<DatabaseSync, number>();

export function openDatabase(dbPath: string, options: OpenDatabaseOptions = {}): DatabaseSync {
  if (dbPath !== ':memory:' && !dbPath.startsWith('file:')) {
    mkdirSync(dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    // Check schema version before mutating pragmas so future DB files are never modified.
    const userVersion = assertSupportedSchemaVersion(db);
    // On brand-new empty databases, auto_vacuum MUST be set before WAL / first page write.
    const pageCountRow = db.prepare('PRAGMA page_count').get() as
      | { page_count?: number }
      | undefined;
    if (Number(pageCountRow?.page_count ?? 0) === 0 && userVersion === 0) {
      db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
    }
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA foreign_keys = ON;');
    runMigrations(db, dbPath, options, withTransaction);
    return db;
  } catch (error) {
    try {
      db.close();
    } catch {
      // Ignore close failure while propagating original startup error
    }
    throw error;
  }
}

export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  const depth = txDepthByDb.get(db) ?? 0;

  if (depth === 0) {
    db.exec('BEGIN IMMEDIATE');
    txDepthByDb.set(db, 1);
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure if SQLite already rolled back the transaction
      }
      throw error;
    } finally {
      txDepthByDb.set(db, 0);
    }
  }

  const savepoint = `sp_${depth}`;
  db.exec(`SAVEPOINT ${savepoint}`);
  txDepthByDb.set(db, depth + 1);
  try {
    const result = fn();
    db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    return result;
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    } catch {
      // Ignore savepoint rollback failure if outer transaction aborted
    }
    throw error;
  } finally {
    txDepthByDb.set(db, depth);
  }
}
