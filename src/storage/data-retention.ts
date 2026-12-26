import type { DatabaseSync } from 'node:sqlite';
import type { RetentionConfig } from '../config/env.js';
import { AuditLogStore } from './audit-log-store.js';
import { BroadcastStore } from './broadcast-store.js';
import { ChannelStore } from './channel-store.js';
import { DailySummaryPushStore } from './daily-summary-push-store.js';
import {
  DEFAULT_GAMING_DAY_RESET_HOUR,
  deleteChannelMonthBatchGlobal,
  deleteDailySummaryMetaByMonthGlobal,
  deleteExpiredMonthlySentMetaGlobal,
  getGamingDateKey,
  hasMonthlySummarySentGlobal,
  listDistinctChannelMonthsGlobal,
  listDistinctDailyMetaChannelMonthsGlobal,
  listDistinctMonthlySentChannelsGlobal,
} from './daily-stats-store.js';
import { GuildStore } from './guild-store.js';
import { MatchReportCacheStore } from './match-report-cache-store.js';
import { clearOldTerminalErrorsGlobal, purgeOldTerminalMatchesGlobal } from './match-store.js';

const MS_PER_DAY = 86_400_000;
const STEP_15_MIN_MS = 15 * 60_000;
const MAX_SCHEDULE_STEPS = 48 * 4; // 48 hours in 15-min steps
const DEFAULT_INITIAL_DELAY_MS = 60_000;
const DEFAULT_BATCH_SIZE = 1000;
const MONTHLY_SENT_RETENTION_MONTHS = 24;
const DEFAULT_AUDIT_LOG_RETENTION_DAYS = 180;
const DEFAULT_BROADCAST_RETENTION_DAYS = 90;
const INCREMENTAL_VACUUM_FREELIST_THRESHOLD = 100;
const INCREMENTAL_VACUUM_PAGES = 200;

const YEAR_MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;

export class RetentionAlreadyRunningError extends Error {
  readonly code = 'CONFLICT';

  constructor(message = 'Data retention cleanup is already running') {
    super(message);
    this.name = 'RetentionAlreadyRunningError';
  }
}

export interface DataRetentionLogger {
  info?: (obj: Record<string, unknown>, msg?: string) => void;
  warn?: (obj: Record<string, unknown>, msg?: string) => void;
  error?: (obj: Record<string, unknown>, msg?: string) => void;
  debug?: (obj: Record<string, unknown>, msg?: string) => void;
}

export interface MonthPurgePolicy {
  currentGamingMonth: string;
  retentionMonths: number;
  monthlySummaryEnabled: boolean;
  hasMonthlySummarySent: boolean;
}

export type MonthPurgeReason =
  | 'current_or_future_month'
  | 'within_retention_window'
  | 'monthly_report_not_sent'
  | 'eligible';

export interface MonthPurgeDecision {
  allowed: boolean;
  reason: MonthPurgeReason;
}

export interface ChannelRetentionPolicy {
  timezone: string;
  monthlySummaryEnabled: boolean;
  enabled: boolean;
}

export interface DataRetentionServiceOptions {
  db: DatabaseSync;
  retention: RetentionConfig;
  globalTimezone: string;
  getChannelPolicy: (channelId: string) => ChannelRetentionPolicy | undefined;
  archiveDir?: string;
  auditLogRetentionDays?: number;
  broadcastRetentionDays?: number;
  logger?: DataRetentionLogger;
  nowMs?: () => number;
  initialDelayMs?: number;
  batchSize?: number;
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface RetentionRunReport {
  // Contract v1 fields (Admin API POST /system/actions/run-retention)
  ranAtUtc: string;
  deletedMatchCache: number;
  deletedProcessedMatches: number;
  deletedDailyStats: number;
  deletedDailySummaryPushes: number;
  purgedExitedGuilds: number;
  prunedAuditLogs: number;
  prunedBroadcastJobs: number;

  // Existing legacy fields preserved for backward compatibility
  executedAtIso: string;
  matchReportCacheDeleted: number;
  terminalErrorsCleared: number;
  processedMatchesDeleted: number;
  dailyStatsDeleted: number;
  dailySummaryMetaDeleted: number;
  monthlySentMetaDeleted: number;
  totalDeletedRows: number;
  purgedChannelMonths: Array<{ channelId: string; yearMonth: string; deletedRows: number }>;
  skippedChannelMonths: Array<{
    channelId: string;
    yearMonth: string;
    reason: Exclude<MonthPurgeReason, 'eligible'>;
  }>;
  autoVacuumMode: number;
  freelistCountBeforeVacuum: number;
  incrementalVacuumRan: boolean;
  walCheckpointed: boolean;
  optimized: boolean;
  durationMs: number;
}

interface LocalDateTimeParts {
  localDate: string;
  hour: number;
  minute: number;
}

const LOCAL_TIME_FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();

function getLocalTimeFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = LOCAL_TIME_FORMATTER_CACHE.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    LOCAL_TIME_FORMATTER_CACHE.set(timezone, fmt);
  }
  return fmt;
}

function getLocalDateTimeParts(timestampMs: number, timezone: string): LocalDateTimeParts {
  const parts = getLocalTimeFormatter(timezone).formatToParts(new Date(timestampMs));
  let year = '1970';
  let month = '01';
  let day = '01';
  let hour = 0;
  let minute = 0;

  for (const part of parts) {
    if (part.type === 'year') {
      year = part.value;
    } else if (part.type === 'month') {
      month = part.value;
    } else if (part.type === 'day') {
      day = part.value;
    } else if (part.type === 'hour') {
      const parsed = Number.parseInt(part.value, 10);
      hour = parsed === 24 ? 0 : parsed;
    } else if (part.type === 'minute') {
      minute = Number.parseInt(part.value, 10);
    }
  }

  return {
    localDate: `${year}-${month}-${day}`,
    hour,
    minute,
  };
}

export function shiftYearMonth(yearMonth: string, deltaMonths: number): string {
  const match = YEAR_MONTH_RE.exec(yearMonth);
  if (!match) {
    throw new Error(`Invalid year-month "${yearMonth}", expected YYYY-MM`);
  }
  const year = Number.parseInt(match[1]!, 10);
  const month = Number.parseInt(match[2]!, 10);
  const total = year * 12 + (month - 1) + Math.trunc(deltaMonths);
  const nextYear = Math.floor(total / 12);
  const nextMonth = (((total % 12) + 12) % 12) + 1;
  return `${String(nextYear).padStart(4, '0')}-${String(nextMonth).padStart(2, '0')}`;
}

export function canPurgeChannelMonth(month: string, policy: MonthPurgePolicy): MonthPurgeDecision {
  // 1. Never purge current or future gaming month.
  if (month >= policy.currentGamingMonth) {
    return { allowed: false, reason: 'current_or_future_month' };
  }

  // 2. Respect retention window (default 1 keeps full previous month even for 31-day months).
  const keepFromMonth = shiftYearMonth(
    policy.currentGamingMonth,
    -Math.max(0, Math.floor(policy.retentionMonths)),
  );
  if (month >= keepFromMonth) {
    return { allowed: false, reason: 'within_retention_window' };
  }

  // 3. Monthly report safety lock: never purge previous gaming month before report is sent.
  const prevGamingMonth = shiftYearMonth(policy.currentGamingMonth, -1);
  if (month === prevGamingMonth && policy.monthlySummaryEnabled && !policy.hasMonthlySummarySent) {
    return { allowed: false, reason: 'monthly_report_not_sent' };
  }

  // 4. Eligible for purge (older than retention window and past safety lock).
  return { allowed: true, reason: 'eligible' };
}

function computeDelayUntilNextCleanupMs(
  nowMs: number,
  timezone: string,
  cleanupHour: number,
  lastCleanupLocalDate: string | null,
): number {
  const startBoundary = Math.floor(nowMs / STEP_15_MIN_MS) * STEP_15_MIN_MS + STEP_15_MIN_MS;
  for (let i = 0; i < MAX_SCHEDULE_STEPS; i += 1) {
    const candidateMs = startBoundary + i * STEP_15_MIN_MS;
    const parts = getLocalDateTimeParts(candidateMs, timezone);
    // Use minute === 0 and hour >= cleanupHour so DST spring-forward fires at next valid hour
    // while lastCleanupLocalDate prevents DST fall-back double execution on the same local date.
    if (parts.minute === 0 && parts.hour >= cleanupHour && parts.localDate !== lastCleanupLocalDate) {
      return Math.max(1_000, candidateMs - nowMs);
    }
  }
  return MS_PER_DAY;
}

function readPragmaNumber(db: DatabaseSync, pragma: string, column: string): number {
  const row = db.prepare(`PRAGMA ${pragma}`).get() as Record<string, unknown> | undefined;
  const val = row?.[column];
  return typeof val === 'number' && Number.isFinite(val) ? val : 0;
}

/**
 * Low-memory server-side retention scheduler aligned to 06:00 gaming months,
 * enforcing the monthly report safety lock, 7-day exited guild grace period erasure,
 * 180-day audit archival/pruning, 90-day broadcast pruning, and safe SQLite space reclamation.
 */
export class DataRetentionService {
  private readonly db: DatabaseSync;
  private readonly retention: RetentionConfig;
  private readonly globalTimezone: string;
  private readonly getChannelPolicy: (channelId: string) => ChannelRetentionPolicy | undefined;
  private readonly archiveDir?: string;
  private readonly auditLogRetentionDays: number;
  private readonly broadcastRetentionDays: number;
  private readonly logger?: DataRetentionLogger;
  private readonly nowMs: () => number;
  private readonly initialDelayMs: number;
  private readonly batchSize: number;
  private readonly setTimeoutFn: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimeoutFn: (handle: ReturnType<typeof setTimeout>) => void;

  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<void> | null = null;
  private runningPromise: Promise<RetentionRunReport | void> | null = null;
  private lastRunAtUtc: string | null = null;
  private stopped = false;
  private started = false;
  private lastCleanupLocalDate: string | null = null;

  constructor(options: DataRetentionServiceOptions) {
    this.db = options.db;
    this.retention = options.retention;
    this.globalTimezone = options.globalTimezone;
    this.getChannelPolicy = options.getChannelPolicy;
    this.archiveDir = options.archiveDir?.trim() || undefined;
    this.auditLogRetentionDays = Math.max(
      1,
      Math.floor(options.auditLogRetentionDays ?? DEFAULT_AUDIT_LOG_RETENTION_DAYS),
    );
    this.broadcastRetentionDays = Math.max(
      1,
      Math.floor(options.broadcastRetentionDays ?? DEFAULT_BROADCAST_RETENTION_DAYS),
    );
    this.logger = options.logger;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.initialDelayMs = Math.max(0, Math.floor(options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS));
    this.batchSize = Math.max(1, Math.floor(options.batchSize ?? DEFAULT_BATCH_SIZE));
    this.setTimeoutFn = options.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimeoutFn = options.clearTimeoutFn ?? ((handle) => clearTimeout(handle));
  }

  getLastRunAtUtc(): string | null {
    return this.lastRunAtUtc;
  }

  start(): void {
    if (this.started) {
      return;
    }
    this.stopped = false;
    this.started = true;
    this.scheduleAfter(this.initialDelayMs);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.started = false;
    if (this.timer !== null) {
      this.clearTimeoutFn(this.timer);
      this.timer = null;
    }
    if (this.inFlight !== null) {
      await this.inFlight;
    }
    if (this.runningPromise !== null) {
      await this.runningPromise;
    }
  }

  runOnce(options?: { throwIfRunning?: boolean }): RetentionRunReport {
    if (this.runningPromise !== null) {
      if (options?.throwIfRunning !== false) {
        throw new RetentionAlreadyRunningError();
      }
      throw new RetentionAlreadyRunningError();
    }

    let resolveRun!: (report: RetentionRunReport) => void;
    this.runningPromise = new Promise<RetentionRunReport>((resolve) => {
      resolveRun = resolve;
    });

    try {
      const report = this.executeRunOnce();
      resolveRun(report);
      return report;
    } catch (error) {
      // Resolve mutex promise cleanly so stop() does not hang on unhandled rejection.
      resolveRun(undefined as unknown as RetentionRunReport);
      throw error;
    } finally {
      this.runningPromise = null;
    }
  }

  private executeRunOnce(): RetentionRunReport {
    const startWall = this.nowMs();
    const startPerf = Date.now();
    const executedAtIso = new Date(startWall).toISOString();
    const cutoffErrorIso = new Date(startWall - this.retention.matchCacheDays * MS_PER_DAY).toISOString();
    const cutoffMatchesIso = new Date(
      startWall - this.retention.processedMatchDays * MS_PER_DAY,
    ).toISOString();

    const matchReportCacheDeleted = MatchReportCacheStore.purgeExpiredGlobal(
      this.db,
      executedAtIso,
      this.batchSize,
    );
    const terminalErrorsCleared = clearOldTerminalErrorsGlobal(this.db, cutoffErrorIso);
    const processedMatchesDeleted = purgeOldTerminalMatchesGlobal(
      this.db,
      cutoffMatchesIso,
      this.batchSize,
    );

    const channelMonthsMap = new Map<string, Set<string>>();
    const allChannels = new Set<string>();

    const addChannelMonth = (channelId: string, yearMonth: string) => {
      allChannels.add(channelId);
      let months = channelMonthsMap.get(channelId);
      if (!months) {
        months = new Set<string>();
        channelMonthsMap.set(channelId, months);
      }
      months.add(yearMonth);
    };

    for (const entry of listDistinctChannelMonthsGlobal(this.db)) {
      addChannelMonth(entry.channelId, entry.yearMonth);
    }

    for (const entry of listDistinctDailyMetaChannelMonthsGlobal(this.db)) {
      addChannelMonth(entry.channelId, entry.yearMonth);
    }

    for (const entry of DailySummaryPushStore.listDistinctChannelMonthsGlobal(this.db)) {
      addChannelMonth(entry.channelId, entry.yearMonth);
    }

    for (const channelId of listDistinctMonthlySentChannelsGlobal(this.db)) {
      allChannels.add(channelId);
    }

    let dailyStatsDeleted = 0;
    let dailySummaryMetaDeleted = 0;
    let deletedDailySummaryPushes = 0;
    let monthlySentMetaDeleted = 0;
    const purgedChannelMonths: RetentionRunReport['purgedChannelMonths'] = [];
    const skippedChannelMonths: RetentionRunReport['skippedChannelMonths'] = [];

    for (const channelId of Array.from(allChannels).sort()) {
      const policy = this.getChannelPolicy(channelId);
      const tz = policy?.timezone?.trim() || this.globalTimezone;
      const currentGamingMonth = getGamingDateKey(
        startWall,
        tz,
        DEFAULT_GAMING_DAY_RESET_HOUR,
      ).slice(0, 7);
      const monthlySummaryEnabled = policy ? policy.enabled && policy.monthlySummaryEnabled : false;

      const months = Array.from(channelMonthsMap.get(channelId) ?? []).sort();
      for (const yearMonth of months) {
        if (!YEAR_MONTH_RE.test(yearMonth)) {
          continue;
        }
        const hasMonthlySummarySent = hasMonthlySummarySentGlobal(this.db, channelId, yearMonth);
        const decision = canPurgeChannelMonth(yearMonth, {
          currentGamingMonth,
          retentionMonths: this.retention.dailyStatsMonths,
          monthlySummaryEnabled,
          hasMonthlySummarySent,
        });

        if (!decision.allowed) {
          skippedChannelMonths.push({
            channelId,
            yearMonth,
            reason: decision.reason as Exclude<MonthPurgeReason, 'eligible'>,
          });
          continue;
        }

        let deletedForMonth = 0;
        while (true) {
          const changes = deleteChannelMonthBatchGlobal(
            this.db,
            channelId,
            yearMonth,
            this.batchSize,
          );
          deletedForMonth += changes;
          if (changes < this.batchSize) {
            break;
          }
        }
        while (true) {
          const pushChanges = DailySummaryPushStore.deleteChannelMonthBatchGlobal(
            this.db,
            channelId,
            yearMonth,
            this.batchSize,
          );
          deletedDailySummaryPushes += pushChanges;
          if (pushChanges < this.batchSize) {
            break;
          }
        }

        const metaDeleted = deleteDailySummaryMetaByMonthGlobal(this.db, channelId, yearMonth);
        dailyStatsDeleted += deletedForMonth;
        dailySummaryMetaDeleted += metaDeleted;
        purgedChannelMonths.push({ channelId, yearMonth, deletedRows: deletedForMonth });
      }

      const monthlySentCutoff = shiftYearMonth(currentGamingMonth, -MONTHLY_SENT_RETENTION_MONTHS);
      monthlySentMetaDeleted += deleteExpiredMonthlySentMetaGlobal(
        this.db,
        channelId,
        monthlySentCutoff,
      );
    }

    // Purge exited guilds whose 7-day grace period has elapsed (zeroing encrypted keys without needing SecretBox).
    let purgedExitedGuilds = 0;
    const guildStore = new GuildStore(this.db, () => executedAtIso);
    const channelStore = new ChannelStore(this.db, null, () => executedAtIso);
    const auditLogStore = new AuditLogStore(this.db, () => executedAtIso);
    const expiredGuilds = guildStore.listExpiredExitedGuilds(executedAtIso);
    const selectGuildChannelIdsStmt = this.db.prepare(
      'SELECT channel_id FROM channels WHERE guild_id = ?',
    );

    for (const guild of expiredGuilds) {
      const channelRows = selectGuildChannelIdsStmt.all(guild.guildId) as Array<{
        channel_id: string;
      }>;
      for (const row of channelRows) {
        channelStore.deleteChannel(row.channel_id, { purgeData: true });
      }
      guildStore.clearPurgeAfter(guild.guildId);
      auditLogStore.append({
        source: 'system_security',
        actor: 'system',
        action: 'guild.grace_period_purged',
        targetType: 'guild',
        targetId: guild.guildId,
        payloadSummary: {
          deletedChannelCount: channelRows.length,
          exitedAt: guild.exitedAt,
          purgeAfterAt: guild.purgeAfterAt,
        },
        result: 'ok',
      });
      purgedExitedGuilds += 1;
    }

    // Archive (when ARCHIVE_DIR configured) and prune audit logs older than 180 days.
    const auditCutoffIso = new Date(startWall - this.auditLogRetentionDays * MS_PER_DAY).toISOString();
    const auditPurgeResult = AuditLogStore.exportAndPurgeOlderThanGlobal(this.db, auditCutoffIso, {
      archiveDir: this.archiveDir,
      batchSize: this.batchSize,
    });
    const prunedAuditLogs = auditPurgeResult.deleted;

    // Prune completed/cancelled/failed broadcast jobs & deliveries older than 90 days.
    const broadcastCutoffIso = new Date(
      startWall - this.broadcastRetentionDays * MS_PER_DAY,
    ).toISOString();
    const broadcastPurgeResult = BroadcastStore.purgeOldJobsGlobal(
      this.db,
      broadcastCutoffIso,
      this.batchSize,
    );
    const prunedBroadcastJobs = broadcastPurgeResult.deletedJobs;

    const totalDeletedRows =
      matchReportCacheDeleted +
      processedMatchesDeleted +
      dailyStatsDeleted +
      dailySummaryMetaDeleted +
      deletedDailySummaryPushes +
      monthlySentMetaDeleted +
      prunedAuditLogs +
      prunedBroadcastJobs +
      broadcastPurgeResult.deletedDeliveries;

    let walCheckpointed = false;
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      walCheckpointed = true;
    } catch (err) {
      this.logger?.warn?.(
        { err: err instanceof Error ? err.message : String(err) },
        'SQLite WAL checkpoint failed during retention run',
      );
    }

    const autoVacuumMode = readPragmaNumber(this.db, 'auto_vacuum', 'auto_vacuum');
    const freelistCountBeforeVacuum = readPragmaNumber(this.db, 'freelist_count', 'freelist_count');
    let incrementalVacuumRan = false;
    // Never run full VACUUM on legacy auto_vacuum=0 (NONE) databases.
    if (
      totalDeletedRows > 0 &&
      autoVacuumMode === 2 &&
      freelistCountBeforeVacuum > INCREMENTAL_VACUUM_FREELIST_THRESHOLD
    ) {
      try {
        this.db.exec(`PRAGMA incremental_vacuum(${INCREMENTAL_VACUUM_PAGES});`);
        incrementalVacuumRan = true;
      } catch (err) {
        this.logger?.warn?.(
          { err: err instanceof Error ? err.message : String(err) },
          'SQLite incremental_vacuum failed during retention run',
        );
      }
    }

    let optimized = false;
    try {
      this.db.exec('PRAGMA optimize;');
      optimized = true;
    } catch (err) {
      this.logger?.warn?.(
        { err: err instanceof Error ? err.message : String(err) },
        'SQLite PRAGMA optimize failed during retention run',
      );
    }

    this.lastCleanupLocalDate = getLocalDateTimeParts(startWall, this.globalTimezone).localDate;
    this.lastRunAtUtc = executedAtIso;

    const report: RetentionRunReport = {
      ranAtUtc: executedAtIso,
      deletedMatchCache: matchReportCacheDeleted,
      deletedProcessedMatches: processedMatchesDeleted,
      deletedDailyStats: dailyStatsDeleted,
      deletedDailySummaryPushes,
      purgedExitedGuilds,
      prunedAuditLogs,
      prunedBroadcastJobs,
      executedAtIso,
      matchReportCacheDeleted,
      terminalErrorsCleared,
      processedMatchesDeleted,
      dailyStatsDeleted,
      dailySummaryMetaDeleted,
      monthlySentMetaDeleted,
      totalDeletedRows,
      purgedChannelMonths,
      skippedChannelMonths,
      autoVacuumMode,
      freelistCountBeforeVacuum,
      incrementalVacuumRan,
      walCheckpointed,
      optimized,
      durationMs: Math.max(0, Date.now() - startPerf),
    };

    this.logger?.info?.(
      {
        matchReportCacheDeleted,
        terminalErrorsCleared,
        processedMatchesDeleted,
        dailyStatsDeleted,
        dailySummaryMetaDeleted,
        deletedDailySummaryPushes,
        monthlySentMetaDeleted,
        purgedExitedGuilds,
        prunedAuditLogs,
        prunedBroadcastJobs,
        totalDeletedRows,
        autoVacuumMode,
        freelistCountBeforeVacuum,
        incrementalVacuumRan,
        durationMs: report.durationMs,
      },
      'Completed data retention cleanup run',
    );

    return report;
  }

  private scheduleAfter(delayMs: number): void {
    if (this.stopped) {
      return;
    }
    if (this.timer !== null) {
      this.clearTimeoutFn(this.timer);
      this.timer = null;
    }
    const handle = this.setTimeoutFn(() => {
      this.timer = null;
      this.triggerScheduledRun();
    }, delayMs);
    handle?.unref?.();
    this.timer = handle;
  }

  private triggerScheduledRun(): void {
    if (this.stopped) {
      return;
    }
    if (this.runningPromise !== null) {
      this.logger?.debug?.(
        {},
        'Skipping scheduled data retention run because another run is in flight',
      );
      return;
    }
    const runPromise = Promise.resolve().then(() => {
      try {
        const localDate = getLocalDateTimeParts(this.nowMs(), this.globalTimezone).localDate;
        if (localDate === this.lastCleanupLocalDate) {
          this.logger?.debug?.(
            { localDate },
            'Skipping duplicate data retention run for same local date',
          );
          return;
        }
        if (this.runningPromise !== null) {
          this.logger?.debug?.(
            {},
            'Skipping scheduled data retention run because another run is in flight',
          );
          return;
        }
        this.runOnce();
      } catch (err) {
        if (err instanceof RetentionAlreadyRunningError) {
          this.logger?.debug?.(
            {},
            'Skipping scheduled data retention run because another run is in flight',
          );
          return;
        }
        this.logger?.error?.(
          { err: err instanceof Error ? err.message : String(err) },
          'Data retention cleanup run failed',
        );
      } finally {
        this.inFlight = null;
        if (!this.stopped) {
          const nextDelay = computeDelayUntilNextCleanupMs(
            this.nowMs(),
            this.globalTimezone,
            this.retention.cleanupHour,
            this.lastCleanupLocalDate,
          );
          this.scheduleAfter(nextDelay);
        }
      }
    });
    this.inFlight = runPromise;
  }
}
