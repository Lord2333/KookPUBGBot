import { randomBytes } from 'node:crypto';
import type { ChannelTier } from '../config/channels-config.js';
import type { KookQuotaGuardLevel, KookQuotaSnapshot } from '../kook/quota-guard.js';
import { KookApiError, type KookRestClient } from '../kook/rest-client.js';
import type { AuditLogStore } from '../storage/audit-log-store.js';
import type {
  BroadcastContentType,
  BroadcastJobRecord,
  BroadcastStore,
  BroadcastTargetFilter,
  ChannelHealthStatus,
} from '../storage/broadcast-store.js';
import {
  mapBroadcastJobSummary,
  redactText,
  type ApiErrorCode,
  type BroadcastJobSummary,
} from './dto-mappers.js';

const DEFAULT_RATE_PER_SEC = 1;
const MIN_RATE_PER_SEC = 0.5;
const MAX_RATE_PER_SEC = 3;
const DEFAULT_RATE_LIMIT_BACKOFF_MS = 5_000;
const MAX_429_RETRIES = 3;
const DEFAULT_RECALL_RATE_PER_SEC = 2;

export interface BroadcastCandidateChannel {
  channelId: string;
  guildId: string;
  channelName: string | null;
  tier: ChannelTier;
  status: ChannelHealthStatus;
  enabled: boolean;
}

export interface BroadcastDryRunResult {
  dryRun: true;
  totalTargets: number;
  estimatedQuotaPercent: number;
  kookQuotaGuardLevel: KookQuotaGuardLevel;
  sampleChannels: Array<{
    channelId: string;
    channelName: string | null;
    guildId: string;
  }>;
}

export interface BroadcastTestSendResult {
  testSent: true;
  channelId: string;
  msgId: string;
}

export interface BroadcastServiceOptions {
  broadcastStore: BroadcastStore;
  kookClient: Pick<KookRestClient, 'sendChannelMessage' | 'deleteChannelMessage'>;
  listCandidateChannels: () => BroadcastCandidateChannel[];
  getQuotaSnapshot?: () => Pick<KookQuotaSnapshot, 'dailyLimit' | 'guardLevel'>;
  systemNotifyChannelId?: string | null;
  nowMs?: () => number;
  sleepMs?: (ms: number) => Promise<void>;
  rateLimitBackoffMs?: number;
  recallRatePerSec?: number;
  auditLogStore?: Pick<AuditLogStore, 'append'>;
  extraSecretsToRedact?: () => readonly string[];
  logger?: {
    info?: (obj: Record<string, unknown>, msg?: string) => void;
    warn?: (obj: Record<string, unknown>, msg?: string) => void;
    error?: (obj: Record<string, unknown>, msg?: string) => void;
  };
}

export class BroadcastServiceError extends Error {
  readonly code: ApiErrorCode;
  readonly statusCode: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: ApiErrorCode,
    statusCode: number,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'BroadcastServiceError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

function isRateLimitError(err: unknown): boolean {
  return err instanceof KookApiError && (err.status === 429 || err.code === 429);
}

function kookMessageType(contentType: BroadcastContentType): 9 | 10 {
  return contentType === 'card' ? 10 : 9;
}

function validateCardContent(contentType: BroadcastContentType, content: string): void {
  if (contentType !== 'card') {
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new BroadcastServiceError(
      'INVALID_PARAMS',
      400,
      'Broadcast card content must be valid JSON array',
    );
  }
  if (!Array.isArray(parsed)) {
    throw new BroadcastServiceError(
      'INVALID_PARAMS',
      400,
      'Broadcast card content must be a JSON array',
    );
  }
}

interface WaiterEntry {
  cancel: () => void;
  promise: Promise<void>;
}

/**
 * Controlled channel-only broadcast executor (never sends DMs).
 * Supports dryRun estimates, single preview to SYSTEM_NOTIFY_CHANNEL_ID,
 * rate-limited single-concurrency delivery with quota guard checks and 429 backoff,
 * cooperative mid-flight cancel, and throttled msg_id recall.
 */
export class BroadcastService {
  private readonly broadcastStore: BroadcastStore;
  private readonly kookClient: BroadcastServiceOptions['kookClient'];
  private readonly listCandidateChannels: BroadcastServiceOptions['listCandidateChannels'];
  private readonly getQuotaSnapshot: () => Pick<KookQuotaSnapshot, 'dailyLimit' | 'guardLevel'>;
  private readonly systemNotifyChannelId: string | null;
  private readonly nowMs: () => number;
  private readonly sleepMsImpl?: (ms: number) => Promise<void>;
  private readonly rateLimitBackoffMs: number;
  private readonly recallRatePerSec: number;
  private readonly auditLogStore?: Pick<AuditLogStore, 'append'>;
  private readonly extraSecretsToRedact?: () => readonly string[];
  private readonly logger?: BroadcastServiceOptions['logger'];

  private stopped = false;
  private readonly cancelledJobs = new Set<string>();
  private readonly activeSleeps = new Set<WaiterEntry>();
  private readonly jobWaiters = new Map<string, Set<WaiterEntry>>();
  private sendChain: Promise<void> = Promise.resolve();
  private recallChain: Promise<void> = Promise.resolve();

  constructor(options: BroadcastServiceOptions) {
    this.broadcastStore = options.broadcastStore;
    this.kookClient = options.kookClient;
    this.listCandidateChannels = options.listCandidateChannels;
    this.getQuotaSnapshot =
      options.getQuotaSnapshot ?? (() => ({ dailyLimit: 10_000, guardLevel: 'normal' }));
    this.systemNotifyChannelId = options.systemNotifyChannelId?.trim() || null;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.sleepMsImpl = options.sleepMs;
    this.rateLimitBackoffMs = Math.max(0, options.rateLimitBackoffMs ?? DEFAULT_RATE_LIMIT_BACKOFF_MS);
    this.recallRatePerSec = Math.max(0.5, options.recallRatePerSec ?? DEFAULT_RECALL_RATE_PER_SEC);
    this.auditLogStore = options.auditLogStore;
    this.extraSecretsToRedact = options.extraSecretsToRedact;
    this.logger = options.logger;
  }

  resolveTargets(filter: BroadcastTargetFilter): BroadcastCandidateChannel[] {
    const all = this.listCandidateChannels();
    switch (filter.scope) {
      case 'all_active':
        return all.filter((ch) => ch.enabled && ch.status === 'running');
      case 'by_tier': {
        const tierSet = new Set(filter.tiers ?? []);
        if (tierSet.size === 0) {
          return [];
        }
        return all.filter((ch) => ch.status !== 'exited' && tierSet.has(ch.tier));
      }
      case 'by_status': {
        const statusSet = new Set(filter.statuses ?? []);
        if (statusSet.size === 0) {
          return [];
        }
        return all.filter((ch) => statusSet.has(ch.status));
      }
      case 'channel_ids': {
        const idSet = new Set((filter.channelIds ?? []).map((id) => id.trim()).filter(Boolean));
        if (idSet.size === 0) {
          return [];
        }
        return all.filter((ch) => idSet.has(ch.channelId));
      }
      default:
        return [];
    }
  }

  dryRun(input: { target: BroadcastTargetFilter }): BroadcastDryRunResult {
    const targets = this.resolveTargets(input.target);
    const quota = this.getQuotaSnapshot();
    const dailyLimit = Math.max(1, quota.dailyLimit);
    const estimatedQuotaPercent = Math.round((targets.length / dailyLimit) * 10000) / 100;
    return {
      dryRun: true,
      totalTargets: targets.length,
      estimatedQuotaPercent,
      kookQuotaGuardLevel: quota.guardLevel,
      sampleChannels: targets.slice(0, 5).map((ch) => ({
        channelId: ch.channelId,
        channelName: ch.channelName,
        guildId: ch.guildId,
      })),
    };
  }

  async testToSystemChannel(input: {
    contentType: BroadcastContentType;
    content: string;
  }): Promise<BroadcastTestSendResult> {
    if (!this.systemNotifyChannelId) {
      throw new BroadcastServiceError(
        'INVALID_PARAMS',
        400,
        'SYSTEM_NOTIFY_CHANNEL_ID is not configured on this server',
      );
    }
    validateCardContent(input.contentType, input.content);
    try {
      const result = await this.kookClient.sendChannelMessage(
        this.systemNotifyChannelId,
        input.content,
        { type: kookMessageType(input.contentType) },
      );
      return {
        testSent: true,
        channelId: this.systemNotifyChannelId,
        msgId: result.msgId,
      };
    } catch (err) {
      const msg = redactText(err instanceof Error ? err.message : String(err), this.extraSecretsToRedact?.());
      throw new BroadcastServiceError(
        'KOOK_API_ERROR',
        502,
        msg || 'Failed to send test broadcast message to system channel',
      );
    }
  }

  createAndStartJob(input: {
    title: string;
    contentType: BroadcastContentType;
    content: string;
    target: BroadcastTargetFilter;
    confirmSend?: boolean;
    ratePerSec?: number;
    forceUnderQuotaWarn?: boolean;
    createdBy?: string;
  }): BroadcastJobSummary {
    if (input.confirmSend !== true) {
      throw new BroadcastServiceError(
        'INVALID_PARAMS',
        400,
        'confirmSend must be true to start a formal broadcast',
      );
    }
    validateCardContent(input.contentType, input.content);

    const ratePerSec = input.ratePerSec ?? DEFAULT_RATE_PER_SEC;
    if (
      !Number.isFinite(ratePerSec) ||
      ratePerSec < MIN_RATE_PER_SEC ||
      ratePerSec > MAX_RATE_PER_SEC
    ) {
      throw new BroadcastServiceError(
        'INVALID_PARAMS',
        400,
        `ratePerSec must be between ${MIN_RATE_PER_SEC} and ${MAX_RATE_PER_SEC}`,
      );
    }

    const quota = this.getQuotaSnapshot();
    if (quota.guardLevel !== 'normal' && input.forceUnderQuotaWarn !== true) {
      throw new BroadcastServiceError(
        'CONFLICT',
        409,
        `Broadcast rejected because KOOK quota guard level is ${quota.guardLevel}; pass forceUnderQuotaWarn: true to override`,
        { guardLevel: quota.guardLevel },
      );
    }

    const targets = this.resolveTargets(input.target);
    const id = `bc_${randomBytes(6).toString('hex')}`;
    const nowIso = new Date(this.nowMs()).toISOString();

    const job = this.broadcastStore.createJob({
      id,
      title: input.title,
      contentType: input.contentType,
      content: input.content,
      targetFilter: input.target,
      status: targets.length === 0 ? 'completed' : 'queued',
      totalTargets: targets.length,
      ratePerSec,
      createdBy: input.createdBy ?? 'admin_api',
      createdAt: nowIso,
    });

    if (targets.length === 0) {
      this.broadcastStore.updateJobStatus(id, 'completed', {
        startedAt: nowIso,
        finishedAt: nowIso,
      });
      return mapBroadcastJobSummary(this.broadcastStore.getJob(id) ?? job);
    }

    this.broadcastStore.insertDeliveries(
      id,
      targets.map((ch) => ({
        channelId: ch.channelId,
        guildId: ch.guildId,
        channelName: ch.channelName,
        status: 'pending',
      })),
    );

    const forceWarn = input.forceUnderQuotaWarn === true;
    this.sendChain = this.sendChain
      .then(() => this.runSendJob(id, forceWarn))
      .catch((err) => {
        this.logger?.error?.(
          { jobId: id, err: redactText(err instanceof Error ? err.message : String(err), this.extraSecretsToRedact?.()) },
          'Broadcast worker crashed unexpectedly',
        );
      });

    return mapBroadcastJobSummary(this.broadcastStore.getJob(id) ?? job);
  }

  cancelJob(jobId: string): BroadcastJobRecord | null {
    const existing = this.broadcastStore.getJob(jobId);
    if (!existing) {
      return null;
    }
    this.cancelledJobs.add(jobId);
    this.wakeJobWaiters(jobId);
    if (existing.status === 'queued' || existing.status === 'running') {
      this.broadcastStore.updateJobStatus(jobId, 'cancelled', {
        finishedAt: new Date(this.nowMs()).toISOString(),
      });
    }
    return this.broadcastStore.getJob(jobId);
  }

  recallJob(
    jobId: string,
    options: { confirmRecall?: boolean },
  ): { jobId: string; recallQueuedCount: number } {
    if (options.confirmRecall !== true) {
      throw new BroadcastServiceError(
        'INVALID_PARAMS',
        400,
        'confirmRecall must be true to recall broadcast messages',
      );
    }
    const existing = this.broadcastStore.getJob(jobId);
    if (!existing) {
      throw new BroadcastServiceError('NOT_FOUND', 404, `Broadcast job not found: ${jobId}`);
    }
    const sentTargets = this.broadcastStore.listSentDeliveriesWithMsgId(jobId);
    if (sentTargets.length === 0) {
      return { jobId, recallQueuedCount: 0 };
    }

    const msgIds = sentTargets.map((d) => ({ channelId: d.channelId, msgId: d.msgId! }));
    this.recallChain = this.recallChain
      .then(() => this.runRecallJob(jobId, msgIds))
      .catch((err) => {
        this.logger?.error?.(
          { jobId, err: redactText(err instanceof Error ? err.message : String(err), this.extraSecretsToRedact?.()) },
          'Broadcast recall worker crashed unexpectedly',
        );
      });

    return { jobId, recallQueuedCount: msgIds.length };
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const waiter of this.activeSleeps) {
      waiter.cancel();
    }
    this.activeSleeps.clear();
    await Promise.allSettled([this.sendChain, this.recallChain]);
  }

  private async runSendJob(jobId: string, forceUnderQuotaWarn: boolean): Promise<void> {
    if (this.stopped || this.isJobCancelled(jobId)) {
      return;
    }
    const job = this.broadcastStore.getJob(jobId);
    if (!job || job.status === 'cancelled' || job.status === 'completed' || job.status === 'failed') {
      return;
    }

    this.broadcastStore.updateJobStatus(jobId, 'running', {
      startedAt: new Date(this.nowMs()).toISOString(),
    });

    const pending = this.broadcastStore.listPendingDeliveries(jobId);
    const intervalMs = Math.max(
      1,
      Math.round(1000 / Math.max(MIN_RATE_PER_SEC, Math.min(MAX_RATE_PER_SEC, job.ratePerSec))),
    );
    const msgType = kookMessageType(job.contentType);
    let haltedByQuota = false;

    for (let i = 0; i < pending.length; i += 1) {
      if (this.stopped) {
        return;
      }
      if (this.isJobCancelled(jobId)) {
        this.broadcastStore.updateJobStatus(jobId, 'cancelled', {
          finishedAt: new Date(this.nowMs()).toISOString(),
        });
        return;
      }

      const quota = this.getQuotaSnapshot();
      if (
        quota.guardLevel === 'halted_98' ||
        (quota.guardLevel === 'degraded_90' && !forceUnderQuotaWarn)
      ) {
        haltedByQuota = true;
        this.logger?.warn?.(
          { jobId, guardLevel: quota.guardLevel, remaining: pending.length - i },
          'Stopping broadcast job due to KOOK quota guard',
        );
        break;
      }

      const delivery = pending[i]!;
      const outcome = await this.sendWith429Backoff(jobId, delivery.channelId, job.content, msgType);
      if (outcome.abortedByStop) {
        return;
      }

      if (outcome.ok) {
        this.broadcastStore.updateDelivery(jobId, delivery.channelId, {
          status: 'sent',
          msgId: outcome.msgId,
          error: null,
          sentAt: new Date(this.nowMs()).toISOString(),
        });
        this.broadcastStore.incrementJobCounts(jobId, { sent: 1 });
      } else {
        this.broadcastStore.updateDelivery(jobId, delivery.channelId, {
          status: 'failed',
          error: outcome.error,
        });
        this.broadcastStore.incrementJobCounts(jobId, { failed: 1 });
      }

      if (i < pending.length - 1 && !this.stopped && !this.isJobCancelled(jobId)) {
        await this.interruptibleSleep(intervalMs, jobId);
      }
    }

    if (this.stopped) {
      return;
    }
    if (this.isJobCancelled(jobId)) {
      this.broadcastStore.updateJobStatus(jobId, 'cancelled', {
        finishedAt: new Date(this.nowMs()).toISOString(),
      });
      return;
    }

    const finalStatus = haltedByQuota ? 'failed' : 'completed';
    this.broadcastStore.updateJobStatus(jobId, finalStatus, {
      finishedAt: new Date(this.nowMs()).toISOString(),
    });
    this.auditLogStore?.append({
      source: 'admin_api',
      actor: 'system',
      action: haltedByQuota ? 'broadcast.halted_by_quota' : 'broadcast.finished',
      targetType: 'broadcast',
      targetId: jobId,
      payloadSummary: { status: finalStatus },
      result: haltedByQuota ? 'failed' : 'ok',
      errorMessage: haltedByQuota ? 'Stopped by KOOK quota guard' : null,
    });
  }

  private async sendWith429Backoff(
    jobId: string,
    channelId: string,
    content: string,
    msgType: 9 | 10,
  ): Promise<
    | { ok: true; msgId: string; abortedByStop?: false }
    | { ok: false; error: string; abortedByStop?: false }
    | { ok: false; abortedByStop: true }
  > {
    for (let attempt = 0; attempt <= MAX_429_RETRIES; attempt += 1) {
      if (this.stopped) {
        return { ok: false, abortedByStop: true };
      }
      try {
        const res = await this.kookClient.sendChannelMessage(channelId, content, { type: msgType });
        return { ok: true, msgId: res.msgId };
      } catch (err) {
        if (isRateLimitError(err) && attempt < MAX_429_RETRIES && !this.stopped && !this.isJobCancelled(jobId)) {
          await this.interruptibleSleep(this.rateLimitBackoffMs * (attempt + 1), jobId);
          continue;
        }
        const rawMsg = err instanceof Error ? err.message : String(err);
        const safeMsg = redactText(rawMsg, this.extraSecretsToRedact?.()) ?? 'Send failed';
        return { ok: false, error: safeMsg };
      }
    }
    return { ok: false, error: 'Rate limit retries exhausted' };
  }

  private async runRecallJob(
    jobId: string,
    targets: Array<{ channelId: string; msgId: string }>,
  ): Promise<void> {
    const intervalMs = Math.max(1, Math.round(1000 / this.recallRatePerSec));
    for (let i = 0; i < targets.length; i += 1) {
      if (this.stopped) {
        return;
      }
      const target = targets[i]!;
      let deleted = false;
      let lastError: string | null = null;
      for (let attempt = 0; attempt <= 1; attempt += 1) {
        if (this.stopped) {
          return;
        }
        try {
          await this.kookClient.deleteChannelMessage(target.msgId);
          deleted = true;
          break;
        } catch (err) {
          if (isRateLimitError(err) && attempt === 0 && !this.stopped) {
            await this.interruptibleSleep(this.rateLimitBackoffMs, jobId);
            continue;
          }
          lastError =
            redactText(err instanceof Error ? err.message : String(err), this.extraSecretsToRedact?.()) ??
            'Recall failed';
          break;
        }
      }

      if (deleted) {
        this.broadcastStore.updateDelivery(jobId, target.channelId, {
          status: 'recalled',
          recalledAt: new Date(this.nowMs()).toISOString(),
          error: null,
        });
        this.broadcastStore.incrementJobCounts(jobId, { recalled: 1 });
      } else if (lastError !== null) {
        this.broadcastStore.updateDelivery(jobId, target.channelId, {
          error: lastError,
        });
      }

      if (i < targets.length - 1 && !this.stopped) {
        await this.interruptibleSleep(intervalMs, jobId);
      }
    }
  }

  private isJobCancelled(jobId: string): boolean {
    if (this.cancelledJobs.has(jobId)) {
      return true;
    }
    const row = this.broadcastStore.getJob(jobId);
    if (row?.status === 'cancelled') {
      this.cancelledJobs.add(jobId);
      return true;
    }
    return false;
  }

  private wakeJobWaiters(jobId: string): void {
    const set = this.jobWaiters.get(jobId);
    if (!set) {
      return;
    }
    for (const waiter of set) {
      waiter.cancel();
    }
    this.jobWaiters.delete(jobId);
  }

  private interruptibleSleep(ms: number, jobId: string): Promise<void> {
    if (ms <= 0 || this.stopped) {
      return Promise.resolve();
    }
    if (this.sleepMsImpl) {
      return this.sleepMsImpl(ms);
    }

    let timer: NodeJS.Timeout | undefined;
    let resolveFn!: () => void;
    const promise = new Promise<void>((resolve) => {
      resolveFn = resolve;
    });
    const waiter: WaiterEntry = {
      promise,
      cancel: () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        resolveFn();
      },
    };
    this.activeSleeps.add(waiter);
    let jobSet = this.jobWaiters.get(jobId);
    if (!jobSet) {
      jobSet = new Set();
      this.jobWaiters.set(jobId, jobSet);
    }
    jobSet.add(waiter);

    timer = setTimeout(() => {
      timer = undefined;
      this.activeSleeps.delete(waiter);
      this.jobWaiters.get(jobId)?.delete(waiter);
      resolveFn();
    }, ms);
    timer.unref?.();

    return promise;
  }
}
