import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ArchiveBackupService } from '../../src/storage/archive-backup.js';

describe('ArchiveBackupService (RF-10)', () => {
  let tempRoot: string;
  let dbPath: string;
  let archiveDir: string;
  let db: DatabaseSync;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'kook-pubg-archive-'));
    dbPath = join(tempRoot, 'bot.sqlite');
    archiveDir = join(tempRoot, 'archive');
    db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
      INSERT INTO items (name) VALUES ('alpha'), ('beta');
    `);
  });

  afterEach(() => {
    db.close();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it('stays disabled and performs no disk writes when archiveDir is unset or blank', async () => {
    const svc = new ArchiveBackupService({
      db,
      archiveDir: '   ',
      timezone: 'Asia/Shanghai',
    });

    expect(svc.isEnabled()).toBe(false);
    expect(svc.getLastBackupAt()).toBeNull();
    svc.start();
    const report = await svc.runBackupOnce();
    expect(report.skipped).toBe(true);
    expect(report.reason).toBe('disabled');
    expect(await svc.appendNdjsonGz('audit', 'test.ndjson.gz', ['{"a":1}'])).toBeNull();
    expect(existsSync(archiveDir)).toBe(false);
    await svc.stop();
  });

  it('creates gzipped daily VACUUM INTO backup, verifies decompressed SQLite integrity, removes temp files, and creates monthly copy on day 01', async () => {
    let now = Date.parse('2026-12-01T19:30:00.000Z'); // 2026-12-02 03:30 Asia/Shanghai
    const svc = new ArchiveBackupService({
      db,
      archiveDir,
      timezone: 'Asia/Shanghai',
      nowMs: () => now,
    });

    expect(svc.isEnabled()).toBe(true);
    const day2Report = await svc.runBackupOnce();
    expect(day2Report.skipped).toBe(false);
    expect(day2Report.dailyBackupPath).toBe(join(archiveDir, 'daily', 'bot-20261202.sqlite.gz'));
    expect(day2Report.monthlyBackupPath).toBeNull();
    expect(day2Report.dailyBytes).toBeGreaterThan(0);
    expect(svc.getLastBackupAt()).toBe('2026-12-01T19:30:00.000Z');

    // No temp files left behind
    expect(readdirSync(join(archiveDir, 'daily'))).toEqual(['bot-20261202.sqlite.gz']);

    // Verify decompressed sqlite is readable and has exact rows
    const restoredPath = join(tempRoot, 'restored.sqlite');
    const compressed = readFileSync(day2Report.dailyBackupPath!);
    writeFileSync(restoredPath, gunzipSync(compressed));
    const restoredDb = new DatabaseSync(restoredPath);
    try {
      const rows = restoredDb.prepare('SELECT name FROM items ORDER BY id').all() as Array<{ name: string }>;
      expect(rows.map((r) => r.name)).toEqual(['alpha', 'beta']);
    } finally {
      restoredDb.close();
    }

    // Monthly backup on the 1st of the month (local timezone Asia/Shanghai)
    now = Date.parse('2026-12-31T19:30:00.000Z'); // 2027-01-01 03:30 Asia/Shanghai
    const day1Report = await svc.runBackupOnce();
    expect(day1Report.dailyBackupPath).toBe(join(archiveDir, 'daily', 'bot-20270101.sqlite.gz'));
    expect(day1Report.monthlyBackupPath).toBe(join(archiveDir, 'monthly', 'bot-202701.sqlite.gz'));
    expect(existsSync(day1Report.monthlyBackupPath!)).toBe(true);
    expect(readdirSync(join(archiveDir, 'monthly'))).toEqual(['bot-202701.sqlite.gz']);
  });

  it('rotates daily backups older than 30 days and monthly backups older than 12 months while leaving unrelated files intact', async () => {
    const dailyDir = join(archiveDir, 'daily');
    const monthlyDir = join(archiveDir, 'monthly');
    mkdirSync(dailyDir, { recursive: true });
    mkdirSync(monthlyDir, { recursive: true });

    // Today in Asia/Shanghai: 2026-12-26
    writeFileSync(join(dailyDir, 'bot-20261125.sqlite.gz'), 'old-31d');
    writeFileSync(join(dailyDir, 'bot-20261126.sqlite.gz'), 'keep-30d');
    writeFileSync(join(dailyDir, 'notes.txt'), 'keep-me');

    writeFileSync(join(monthlyDir, 'bot-202511.sqlite.gz'), 'old-13m');
    writeFileSync(join(monthlyDir, 'bot-202512.sqlite.gz'), 'keep-12m');
    writeFileSync(join(monthlyDir, 'README.md'), 'keep-me');

    const svc = new ArchiveBackupService({
      db,
      archiveDir,
      timezone: 'Asia/Shanghai',
      dailyRetentionDays: 30,
      monthlyRetentionMonths: 12,
      nowMs: () => Date.parse('2026-12-25T19:30:00.000Z'), // 2026-12-26 03:30 Asia/Shanghai
    });

    const report = await svc.runBackupOnce();
    expect(report.deletedDailyFiles).toEqual(['bot-20261125.sqlite.gz']);
    expect(report.deletedMonthlyFiles).toEqual(['bot-202511.sqlite.gz']);

    expect(readdirSync(dailyDir).sort()).toEqual([
      'bot-20261126.sqlite.gz',
      'bot-20261226.sqlite.gz',
      'notes.txt',
    ]);
    expect(readdirSync(monthlyDir).sort()).toEqual([
      'README.md',
      'bot-202512.sqlite.gz',
    ]);
  });

  it('appends multi-member gzipped NDJSON audit archives and rejects path traversal', async () => {
    const svc = new ArchiveBackupService({
      db,
      archiveDir,
      timezone: 'Asia/Shanghai',
    });

    const file1 = await svc.appendNdjsonGz('audit', 'audit-2026-12.ndjson.gz', [
      '{"id":1,"action":"a"}',
      '{"id":2,"action":"b"}',
    ]);
    const file2 = await svc.appendNdjsonGz('audit', 'audit-2026-12.ndjson.gz', [
      '{"id":3,"action":"c"}',
    ]);

    expect(file1).toBe(join(archiveDir, 'audit', 'audit-2026-12.ndjson.gz'));
    expect(file2).toBe(file1);

    const text = gunzipSync(readFileSync(file1!)).toString('utf8');
    expect(text.trim().split('\n')).toEqual([
      '{"id":1,"action":"a"}',
      '{"id":2,"action":"b"}',
      '{"id":3,"action":"c"}',
    ]);

    await expect(svc.appendNdjsonGz('../escape', 'bad.ndjson.gz', ['x'])).rejects.toThrow(/path traversal|invalid/i);
    await expect(svc.appendNdjsonGz('audit', '../bad.ndjson.gz', ['x'])).rejects.toThrow(/path traversal|invalid/i);
  });

  it('schedules daily backup with start(), skips concurrent re-entry, and awaits in-flight backup in stop()', async () => {
    let timerCallback: (() => void) | null = null;
    let scheduledMs = 0;

    const svc = new ArchiveBackupService({
      db,
      archiveDir,
      timezone: 'Asia/Shanghai',
      backupHour: 3,
      backupMinute: 30,
      nowMs: () => Date.parse('2026-12-26T18:30:00.000Z'), // 2026-12-27 02:30 Asia/Shanghai
      setTimeoutFn: (fn, ms) => {
        timerCallback = fn;
        scheduledMs = ms;
        return {} as ReturnType<typeof setTimeout>;
      },
      clearTimeoutFn: () => {
        timerCallback = null;
      },
    });

    svc.start();
    // 1 hour until 03:30 Asia/Shanghai
    expect(scheduledMs).toBe(60 * 60_000);
    expect(timerCallback).not.toBeNull();

    const p1 = svc.runBackupOnce();
    const p2 = svc.runBackupOnce();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect([r1.skipped, r2.skipped].sort()).toEqual([false, true]);

    await svc.stop();
    expect(timerCallback).toBeNull();
  });
});
