import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, mkdirSync } from 'node:fs';
import { appendFile, chmod, copyFile, readdir, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { createGzip, gzip as gzipCallback } from 'node:zlib';

const gzipAsync = promisify(gzipCallback);

const MS_PER_DAY = 86_400_000;
const MS_PER_MINUTE = 60_000;
const DEFAULT_BACKUP_HOUR = 3;
const DEFAULT_BACKUP_MINUTE = 30;
const DEFAULT_DAILY_RETENTION_DAYS = 30;
const DEFAULT_MONTHLY_RETENTION_MONTHS = 12;

const DAILY_BACKUP_FILE_RE = /^bot-(\d{4})(\d{2})(\d{2})\.sqlite\.gz$/;
const MONTHLY_BACKUP_FILE_RE = /^bot-(\d{4})(\d{2})\.sqlite\.gz$/;

export interface ArchiveBackupLogger {
  info?: (obj: Record<string, unknown>, msg?: string) => void;
  warn?: (obj: Record<string, unknown>, msg?: string) => void;
  error?: (obj: Record<string, unknown>, msg?: string) => void;
}

export interface ArchiveBackupServiceOptions {
  db: DatabaseSync;
  archiveDir?: string | null;
  timezone: string;
  backupHour?: number;
  backupMinute?: number;
  dailyRetentionDays?: number;
  monthlyRetentionMonths?: number;
  logger?: ArchiveBackupLogger;
  nowMs?: () => number;
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface ArchiveBackupReport {
  skipped: boolean;
  reason?: 'disabled' | 'already_running';
  executedAtIso: string;
  dailyBackupPath: string | null;
  monthlyBackupPath: string | null;
  dailyBytes: number;
  deletedDailyFiles: string[];
  deletedMonthlyFiles: string[];
}

interface LocalDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  yyyy: string;
  mm: string;
  dd: string;
}

const FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = FORMATTER_CACHE.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    FORMATTER_CACHE.set(timezone, fmt);
  }
  return fmt;
}

function getLocalDateParts(timestampMs: number, timezone: string): LocalDateParts {
  const parts = getFormatter(timezone).formatToParts(new Date(timestampMs));
  const lookup = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((p) => p.type === type)?.value ?? '00';
  const yyyy = lookup('year').padStart(4, '0');
  const mm = lookup('month').padStart(2, '0');
  const dd = lookup('day').padStart(2, '0');
  const hour = Number(lookup('hour')) % 24;
  const minute = Number(lookup('minute'));
  const second = Number(lookup('second'));
  return {
    year: Number(yyyy),
    month: Number(mm),
    day: Number(dd),
    hour,
    minute,
    second,
    yyyy,
    mm,
    dd,
  };
}

function calendarDayUtcMs(year: number, month: number, day: number): number {
  return Date.UTC(year, month - 1, day);
}

function escapeSqlStringLiteral(value: string): string {
  return value.replaceAll("'", "''");
}

function assertSafeRelativeSegment(segment: string, label: string): string {
  const trimmed = segment.trim();
  if (
    trimmed.length === 0 ||
    trimmed.includes('\0') ||
    path.isAbsolute(trimmed) ||
    trimmed.includes('\\')
  ) {
    throw new Error(`Invalid archive ${label}: ${segment}`);
  }
  const normalized = path.posix.normalize(trimmed);
  if (
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.includes('/../')
  ) {
    throw new Error(`Path traversal rejected in archive ${label}: ${segment}`);
  }
  return normalized;
}

function computeDelayUntilNextBackupMs(
  nowMs: number,
  timezone: string,
  backupHour: number,
  backupMinute: number,
): number {
  const local = getLocalDateParts(nowMs, timezone);
  const currentTotalMinutes = local.hour * 60 + local.minute;
  const targetTotalMinutes = backupHour * 60 + backupMinute;

  let deltaMinutes = targetTotalMinutes - currentTotalMinutes;
  if (deltaMinutes <= 0) {
    deltaMinutes += 24 * 60;
  }

  // Align to :00.000 of target minute.
  let candidateMs =
    Math.floor(nowMs / MS_PER_MINUTE) * MS_PER_MINUTE + deltaMinutes * MS_PER_MINUTE;

  // Refine across DST transitions (up to 3 iterations).
  for (let i = 0; i < 3; i += 1) {
    const check = getLocalDateParts(candidateMs, timezone);
    const diffMinutes = targetTotalMinutes - (check.hour * 60 + check.minute);
    if (diffMinutes === 0 && candidateMs > nowMs) {
      return candidateMs - nowMs;
    }
    if (diffMinutes !== 0 && Math.abs(diffMinutes) <= 180) {
      candidateMs += diffMinutes * MS_PER_MINUTE;
      continue;
    }
    break;
  }

  // Fallback minute scan for skipped DST hours.
  const scanStart = Math.max(
    Math.floor(nowMs / MS_PER_MINUTE) * MS_PER_MINUTE + MS_PER_MINUTE,
    candidateMs - 120 * MS_PER_MINUTE,
  );
  for (let i = 0; i < 36 * 60; i += 1) {
    const t = scanStart + i * MS_PER_MINUTE;
    const p = getLocalDateParts(t, timezone);
    if (p.hour === backupHour && p.minute === backupMinute && t > nowMs) {
      return t - nowMs;
    }
    if (
      p.year !== local.year ||
      p.month !== local.month ||
      p.day !== local.day
    ) {
      if (p.hour * 60 + p.minute >= targetTotalMinutes && t > nowMs) {
        return t - nowMs;
      }
    }
  }

  return Math.max(MS_PER_MINUTE, candidateMs - nowMs);
}

/**
 * Cold-storage HDD archive backup service. Activates only when `archiveDir` is non-empty.
 * Runs daily `VACUUM INTO` -> gzip backups (`daily/bot-YYYYMMDD.sqlite.gz`),
 * extra monthly snapshots on day 01 (`monthly/bot-YYYYMM.sqlite.gz`), retention rotation,
 * and append-only multi-member gzipped NDJSON archival for audit logs.
 */
export class ArchiveBackupService {
  private readonly db: DatabaseSync;
  private readonly archiveDir: string | null;
  private readonly timezone: string;
  private readonly backupHour: number;
  private readonly backupMinute: number;
  private readonly dailyRetentionDays: number;
  private readonly monthlyRetentionMonths: number;
  private readonly logger?: ArchiveBackupLogger;
  private readonly nowMs: () => number;
  private readonly setTimeoutFn: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimeoutFn: (handle: ReturnType<typeof setTimeout>) => void;

  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private runningPromise: Promise<ArchiveBackupReport> | null = null;
  private lastBackupAt: string | null = null;

  constructor(options: ArchiveBackupServiceOptions) {
    const trimmedDir = options.archiveDir?.trim();
    this.db = options.db;
    this.archiveDir = trimmedDir ? path.resolve(trimmedDir) : null;
    this.timezone = options.timezone;
    this.backupHour = options.backupHour ?? DEFAULT_BACKUP_HOUR;
    this.backupMinute = options.backupMinute ?? DEFAULT_BACKUP_MINUTE;
    this.dailyRetentionDays = options.dailyRetentionDays ?? DEFAULT_DAILY_RETENTION_DAYS;
    this.monthlyRetentionMonths =
      options.monthlyRetentionMonths ?? DEFAULT_MONTHLY_RETENTION_MONTHS;
    this.logger = options.logger;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.setTimeoutFn = options.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimeoutFn = options.clearTimeoutFn ?? ((handle) => clearTimeout(handle));
  }

  isEnabled(): boolean {
    return this.archiveDir !== null;
  }

  getLastBackupAt(): string | null {
    return this.lastBackupAt;
  }

  start(): void {
    if (!this.archiveDir) {
      return;
    }
    this.stopped = false;
    this.scheduleNext();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) {
      this.clearTimeoutFn(this.timer);
      this.timer = null;
    }
    if (this.runningPromise) {
      await this.runningPromise.catch(() => undefined);
    }
  }

  async runBackupOnce(): Promise<ArchiveBackupReport> {
    const now = this.nowMs();
    const executedAtIso = new Date(now).toISOString();

    if (!this.archiveDir) {
      return {
        skipped: true,
        reason: 'disabled',
        executedAtIso,
        dailyBackupPath: null,
        monthlyBackupPath: null,
        dailyBytes: 0,
        deletedDailyFiles: [],
        deletedMonthlyFiles: [],
      };
    }

    if (this.runningPromise) {
      return {
        skipped: true,
        reason: 'already_running',
        executedAtIso,
        dailyBackupPath: null,
        monthlyBackupPath: null,
        dailyBytes: 0,
        deletedDailyFiles: [],
        deletedMonthlyFiles: [],
      };
    }

    const promise = this.executeBackup(now, executedAtIso).finally(() => {
      if (this.runningPromise === promise) {
        this.runningPromise = null;
      }
    });
    this.runningPromise = promise;
    return promise;
  }

  async appendNdjsonGz(
    subDir: string,
    fileName: string,
    lines: string[],
  ): Promise<string | null> {
    if (!this.archiveDir || lines.length === 0) {
      return null;
    }

    const safeSubDir = assertSafeRelativeSegment(subDir, 'subDir');
    const safeFileName = assertSafeRelativeSegment(fileName, 'fileName');
    const targetDir = path.resolve(this.archiveDir, safeSubDir);
    const targetPath = path.resolve(targetDir, safeFileName);
    const rootPrefix = `${this.archiveDir}${path.sep}`;
    if (!targetDir.startsWith(rootPrefix) || !targetPath.startsWith(rootPrefix)) {
      throw new Error('Path traversal rejected in archive target path');
    }

    mkdirSync(targetDir, { recursive: true });
    const payload = lines.map((line) => (line.endsWith('\n') ? line : `${line}\n`)).join('');
    const compressed = await gzipAsync(Buffer.from(payload, 'utf8'));
    await appendFile(targetPath, compressed, { mode: 0o600 });
    return targetPath;
  }

  private scheduleNext(): void {
    if (this.stopped || !this.archiveDir) {
      return;
    }
    if (this.timer !== null) {
      this.clearTimeoutFn(this.timer);
      this.timer = null;
    }

    const delayMs = computeDelayUntilNextBackupMs(
      this.nowMs(),
      this.timezone,
      this.backupHour,
      this.backupMinute,
    );

    const handle = this.setTimeoutFn(() => {
      this.timer = null;
      void this.runBackupOnce()
        .catch((err) => {
          this.logger?.error?.(
            { err: err instanceof Error ? err.message : String(err) },
            'Scheduled archive backup failed',
          );
        })
        .finally(() => {
          if (!this.stopped) {
            this.scheduleNext();
          }
        });
    }, delayMs);

    if (typeof handle === 'object' && handle !== null && 'unref' in handle) {
      (handle as { unref?: () => void }).unref?.();
    }
    this.timer = handle;
  }

  private async executeBackup(now: number, executedAtIso: string): Promise<ArchiveBackupReport> {
    const root = this.archiveDir!;
    const local = getLocalDateParts(now, this.timezone);
    const dailyDir = path.join(root, 'daily');
    const monthlyDir = path.join(root, 'monthly');
    mkdirSync(dailyDir, { recursive: true });

    const dailyFileName = `bot-${local.yyyy}${local.mm}${local.dd}.sqlite.gz`;
    const dailyBackupPath = path.join(dailyDir, dailyFileName);
    const nonce = randomBytes(4).toString('hex');
    const tmpSqlitePath = path.join(
      dailyDir,
      `.bot-${local.yyyy}${local.mm}${local.dd}-${now}-${process.pid}-${nonce}.sqlite.tmp`,
    );
    const tmpGzPath = `${dailyBackupPath}.${process.pid}.${nonce}.tmp`;
    let tmpMonthlyPath: string | null = null;
    let monthlyBackupPath: string | null = null;

    try {
      this.db.exec(`VACUUM INTO '${escapeSqlStringLiteral(tmpSqlitePath)}'`);
      await pipeline(
        createReadStream(tmpSqlitePath),
        createGzip(),
        createWriteStream(tmpGzPath, { mode: 0o600 }),
      );
      await chmod(tmpGzPath, 0o600).catch(() => undefined);
      await rename(tmpGzPath, dailyBackupPath);

      const dailyStat = await stat(dailyBackupPath);

      if (local.dd === '01') {
        mkdirSync(monthlyDir, { recursive: true });
        monthlyBackupPath = path.join(monthlyDir, `bot-${local.yyyy}${local.mm}.sqlite.gz`);
        tmpMonthlyPath = `${monthlyBackupPath}.${process.pid}.${nonce}.tmp`;
        await copyFile(dailyBackupPath, tmpMonthlyPath);
        await chmod(tmpMonthlyPath, 0o600).catch(() => undefined);
        await rename(tmpMonthlyPath, monthlyBackupPath);
        tmpMonthlyPath = null;
      }

      const deletedDailyFiles = await this.rotateDaily(dailyDir, local);
      const deletedMonthlyFiles = await this.rotateMonthly(monthlyDir, local);

      this.lastBackupAt = executedAtIso;
      this.logger?.info?.(
        {
          dailyBackupPath,
          monthlyBackupPath,
          dailyBytes: dailyStat.size,
          deletedDailyCount: deletedDailyFiles.length,
          deletedMonthlyCount: deletedMonthlyFiles.length,
        },
        'Archive backup completed',
      );

      return {
        skipped: false,
        executedAtIso,
        dailyBackupPath,
        monthlyBackupPath,
        dailyBytes: dailyStat.size,
        deletedDailyFiles,
        deletedMonthlyFiles,
      };
    } finally {
      await unlink(tmpSqlitePath).catch(() => undefined);
      await unlink(tmpGzPath).catch(() => undefined);
      if (tmpMonthlyPath) {
        await unlink(tmpMonthlyPath).catch(() => undefined);
      }
    }
  }

  private async rotateDaily(dailyDir: string, today: LocalDateParts): Promise<string[]> {
    const entries = await readdir(dailyDir).catch(() => [] as string[]);
    const todayUtc = calendarDayUtcMs(today.year, today.month, today.day);
    const deleted: string[] = [];

    for (const fileName of entries) {
      const match = DAILY_BACKUP_FILE_RE.exec(fileName);
      if (!match) {
        continue;
      }
      const year = Number(match[1]);
      const month = Number(match[2]);
      const day = Number(match[3]);
      const ageDays = Math.round((todayUtc - calendarDayUtcMs(year, month, day)) / MS_PER_DAY);
      if (ageDays > this.dailyRetentionDays) {
        await unlink(path.join(dailyDir, fileName)).catch(() => undefined);
        deleted.push(fileName);
      }
    }

    return deleted.sort();
  }

  private async rotateMonthly(monthlyDir: string, today: LocalDateParts): Promise<string[]> {
    const entries = await readdir(monthlyDir).catch(() => [] as string[]);
    const deleted: string[] = [];

    for (const fileName of entries) {
      const match = MONTHLY_BACKUP_FILE_RE.exec(fileName);
      if (!match) {
        continue;
      }
      const year = Number(match[1]);
      const month = Number(match[2]);
      const ageMonths = (today.year - year) * 12 + (today.month - month);
      if (ageMonths > this.monthlyRetentionMonths) {
        await unlink(path.join(monthlyDir, fileName)).catch(() => undefined);
        deleted.push(fileName);
      }
    }

    return deleted.sort();
  }
}
