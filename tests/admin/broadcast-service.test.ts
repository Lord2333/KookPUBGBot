import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import {
  BroadcastService,
  BroadcastServiceError,
  type BroadcastCandidateChannel,
} from '../../src/admin/broadcast-service.js';
import { KookApiError } from '../../src/kook/rest-client.js';
import { KookQuotaGuard } from '../../src/kook/quota-guard.js';
import { AuditLogStore } from '../../src/storage/audit-log-store.js';
import { BroadcastStore } from '../../src/storage/broadcast-store.js';
import { openDatabase } from '../../src/storage/db.js';

function makeChannels(): BroadcastCandidateChannel[] {
  return [
    {
      channelId: 'ch_1',
      guildId: 'g_1',
      channelName: '吃鸡一队',
      tier: 'shared_trial',
      status: 'running',
      enabled: true,
    },
    {
      channelId: 'ch_2',
      guildId: 'g_2',
      channelName: '吃鸡二队',
      tier: 'byok_standard',
      status: 'running',
      enabled: true,
    },
    {
      channelId: 'ch_3',
      guildId: 'g_3',
      channelName: 'VIP频道',
      tier: 'vip',
      status: 'running',
      enabled: true,
    },
    {
      channelId: 'ch_4',
      guildId: 'g_4',
      channelName: '休眠频道',
      tier: 'shared_trial',
      status: 'hibernated',
      enabled: true,
    },
    {
      channelId: 'ch_5',
      guildId: 'g_5',
      channelName: '已退服频道',
      tier: 'byok_standard',
      status: 'exited',
      enabled: false,
    },
    {
      channelId: 'ch_6',
      guildId: 'g_6',
      channelName: '暂停频道',
      tier: 'shared_trial',
      status: 'paused',
      enabled: false,
    },
    {
      channelId: 'ch_7',
      guildId: 'g_7',
      channelName: '吃鸡七队',
      tier: 'shared_trial',
      status: 'running',
      enabled: true,
    },
    {
      channelId: 'ch_8',
      guildId: 'g_8',
      channelName: '吃鸡八队',
      tier: 'byok_standard',
      status: 'running',
      enabled: true,
    },
    {
      channelId: 'ch_9',
      guildId: 'g_9',
      channelName: '吃鸡九队',
      tier: 'vip',
      status: 'running',
      enabled: true,
    },
  ];
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('Timed out waiting for condition');
}

describe('BroadcastService', () => {
  let db: DatabaseSync;
  let broadcastStore: BroadcastStore;
  let auditLogStore: AuditLogStore;
  let now: number;
  let channels: BroadcastCandidateChannel[];
  let quotaGuard: KookQuotaGuard;
  let sendChannelMessage: ReturnType<typeof vi.fn>;
  let deleteChannelMessage: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    now = Date.parse('2026-12-26T05:00:00.000Z');
    db = openDatabase(':memory:');
    broadcastStore = new BroadcastStore(db, () => new Date(now).toISOString());
    auditLogStore = new AuditLogStore(db, () => new Date(now).toISOString());
    channels = makeChannels();
    quotaGuard = new KookQuotaGuard({ dailyLimit: 100, nowMs: () => now });
    sendChannelMessage = vi.fn(async (channelId: string) => ({
      msgId: `msg_${channelId}`,
    }));
    deleteChannelMessage = vi.fn(async () => {});
  });

  afterEach(() => {
    db.close();
  });

  function createService(overrides?: {
    systemNotifyChannelId?: string | null;
    sleepMs?: (ms: number) => Promise<void>;
    rateLimitBackoffMs?: number;
  }): BroadcastService {
    return new BroadcastService({
      broadcastStore,
      kookClient: {
        sendChannelMessage,
        deleteChannelMessage,
      },
      listCandidateChannels: () => channels,
      getQuotaSnapshot: () => quotaGuard.getSnapshot(),
      systemNotifyChannelId:
        overrides?.systemNotifyChannelId !== undefined
          ? overrides.systemNotifyChannelId
          : 'sys_notify_ch',
      nowMs: () => now,
      sleepMs: overrides?.sleepMs ?? (async () => {}),
      rateLimitBackoffMs: overrides?.rateLimitBackoffMs ?? 10,
      recallRatePerSec: 1000,
      auditLogStore,
    });
  }

  it('dryRun returns target count, first 5 samples, quota estimate and guard level without sending or persisting', () => {
    const service = createService();
    const res = service.dryRun({ target: { scope: 'all_active' } });

    expect(res.dryRun).toBe(true);
    expect(res.totalTargets).toBe(6);
    expect(res.sampleChannels).toHaveLength(5);
    expect(res.sampleChannels[0]).toEqual({
      channelId: 'ch_1',
      channelName: '吃鸡一队',
      guildId: 'g_1',
    });
    expect(res.estimatedQuotaPercent).toBeCloseTo(6, 2);
    expect(res.kookQuotaGuardLevel).toBe('normal');
    expect(sendChannelMessage).not.toHaveBeenCalled();
    expect(broadcastStore.listJobs().total).toBe(0);
  });

  it('filters targets accurately by tier, status, and channelIds', () => {
    const service = createService();
    expect(service.dryRun({ target: { scope: 'by_tier', tiers: ['vip'] } }).totalTargets).toBe(2);
    expect(
      service.dryRun({ target: { scope: 'by_status', statuses: ['hibernated', 'paused'] } })
        .totalTargets,
    ).toBe(2);
    expect(
      service.dryRun({ target: { scope: 'channel_ids', channelIds: ['ch_2', 'ch_2', 'ch_999'] } })
        .totalTargets,
    ).toBe(1);
  });

  it('testToSystemChannel sends a single channel message (kmarkdown=9 or card=10) and rejects when unconfigured', async () => {
    const service = createService();
    const res = await service.testToSystemChannel({
      contentType: 'card',
      content: JSON.stringify([{ type: 'card', theme: 'info', modules: [] }]),
    });

    expect(res).toEqual({
      testSent: true,
      channelId: 'sys_notify_ch',
      msgId: 'msg_sys_notify_ch',
    });
    expect(sendChannelMessage).toHaveBeenCalledWith(
      'sys_notify_ch',
      JSON.stringify([{ type: 'card', theme: 'info', modules: [] }]),
      { type: 10 },
    );

    const unconfigured = createService({ systemNotifyChannelId: null });
    await expect(
      unconfigured.testToSystemChannel({ contentType: 'kmarkdown', content: 'hi' }),
    ).rejects.toMatchObject({
      code: 'INVALID_PARAMS',
      statusCode: 400,
    });
  });

  it('rejects formal send without confirmSend=true, invalid ratePerSec, and warn_80 without forceUnderQuotaWarn', () => {
    const service = createService();

    expect(() =>
      service.createAndStartJob({
        title: 'Notice',
        contentType: 'kmarkdown',
        content: 'hello',
        target: { scope: 'all_active' },
        confirmSend: false,
      }),
    ).toThrowError(BroadcastServiceError);

    expect(() =>
      service.createAndStartJob({
        title: 'Notice',
        contentType: 'kmarkdown',
        content: 'hello',
        target: { scope: 'all_active' },
        confirmSend: true,
        ratePerSec: 5,
      }),
    ).toThrowError(BroadcastServiceError);

    for (let i = 0; i < 82; i += 1) {
      quotaGuard.recordSend({ channelId: 'ch_1', kind: 'billed' });
    }
    expect(quotaGuard.getSnapshot().guardLevel).toBe('warn_80');

    expect(() =>
      service.createAndStartJob({
        title: 'Warn Test',
        contentType: 'kmarkdown',
        content: 'hello',
        target: { scope: 'channel_ids', channelIds: ['ch_1'] },
        confirmSend: true,
      }),
    ).toThrowError(/warn_80|quota/i);

    const forced = service.createAndStartJob({
      title: 'Forced Test',
      contentType: 'kmarkdown',
      content: 'hello',
      target: { scope: 'channel_ids', channelIds: ['ch_1'] },
      confirmSend: true,
      forceUnderQuotaWarn: true,
    });
    expect(forced.status === 'queued' || forced.status === 'running').toBe(true);
    return service.stop();
  });

  it('sends sequentially, records msg_id immediately, retries on 429, and completes', async () => {
    let attemptsForCh2 = 0;
    sendChannelMessage.mockImplementation(async (channelId: string) => {
      if (channelId === 'ch_2' && attemptsForCh2 === 0) {
        attemptsForCh2 += 1;
        throw new KookApiError('Too many requests', {
          endpoint: '/api/v3/message/create',
          status: 429,
          code: 429,
        });
      }
      return { msgId: `msg_${channelId}` };
    });

    const service = createService();
    const job = service.createAndStartJob({
      title: 'Maintenance Notice',
      contentType: 'kmarkdown',
      content: '**公告** 今晚维护',
      target: { scope: 'channel_ids', channelIds: ['ch_1', 'ch_2', 'ch_3'] },
      confirmSend: true,
      ratePerSec: 3,
    });

    await waitUntil(() => broadcastStore.getJob(job.id)?.status === 'completed');

    const finalJob = broadcastStore.getJob(job.id)!;
    expect(finalJob.totalTargets).toBe(3);
    expect(finalJob.sentCount).toBe(3);
    expect(finalJob.failedCount).toBe(0);
    expect(finalJob.finishedAt).not.toBeNull();
    expect(attemptsForCh2).toBe(1);

    const deliveries = broadcastStore.listDeliveries(job.id, { pageSize: 10 }).items;
    expect(deliveries.map((d) => ({ id: d.channelId, status: d.status, msgId: d.msgId }))).toEqual([
      { id: 'ch_1', status: 'sent', msgId: 'msg_ch_1' },
      { id: 'ch_2', status: 'sent', msgId: 'msg_ch_2' },
      { id: 'ch_3', status: 'sent', msgId: 'msg_ch_3' },
    ]);

    await service.stop();
  });

  it('supports mid-flight cancel stopping remaining queued deliveries', async () => {
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    sendChannelMessage.mockImplementation(async (channelId: string) => {
      if (channelId === 'ch_1') {
        await firstBlocked;
      }
      return { msgId: `msg_${channelId}` };
    });

    const service = createService();
    const job = service.createAndStartJob({
      title: 'Cancel Test',
      contentType: 'kmarkdown',
      content: 'will cancel',
      target: { scope: 'channel_ids', channelIds: ['ch_1', 'ch_2', 'ch_3'] },
      confirmSend: true,
      ratePerSec: 1,
    });

    await waitUntil(() => sendChannelMessage.mock.calls.length === 1);
    const cancelled = service.cancelJob(job.id);
    expect(cancelled?.status).toBe('cancelled');

    releaseFirst();
    await service.stop();

    const stored = broadcastStore.getJob(job.id)!;
    expect(stored.status).toBe('cancelled');
    expect(stored.sentCount).toBe(1);
    expect(sendChannelMessage).toHaveBeenCalledTimes(1);

    const pending = broadcastStore.listPendingDeliveries(job.id);
    expect(pending.map((d) => d.channelId)).toEqual(['ch_2', 'ch_3']);
  });

  it('recalls sent messages asynchronously by msg_id and increments recalledCount', async () => {
    const service = createService();
    const job = service.createAndStartJob({
      title: 'Recall Test',
      contentType: 'kmarkdown',
      content: 'oops',
      target: { scope: 'channel_ids', channelIds: ['ch_1', 'ch_2'] },
      confirmSend: true,
      ratePerSec: 3,
    });

    await waitUntil(() => broadcastStore.getJob(job.id)?.status === 'completed');

    expect(() => service.recallJob(job.id, { confirmRecall: false })).toThrowError(
      BroadcastServiceError,
    );

    const recallRes = service.recallJob(job.id, { confirmRecall: true });
    expect(recallRes).toEqual({ jobId: job.id, recallQueuedCount: 2 });

    await waitUntil(() => broadcastStore.getJob(job.id)?.recalledCount === 2);

    expect(deleteChannelMessage).toHaveBeenCalledWith('msg_ch_1');
    expect(deleteChannelMessage).toHaveBeenCalledWith('msg_ch_2');
    const deliveries = broadcastStore.listDeliveries(job.id, { pageSize: 10 }).items;
    expect(deliveries.every((d) => d.status === 'recalled' && d.recalledAt !== null)).toBe(true);

    await service.stop();
  });

  it('halts delivery loop when quota reaches halted_98 during send', async () => {
    let callCount = 0;
    sendChannelMessage.mockImplementation(async (channelId: string) => {
      callCount += 1;
      for (let i = 0; i < 99; i += 1) {
        quotaGuard.recordSend({ channelId, kind: 'billed' });
      }
      return { msgId: `msg_${channelId}` };
    });

    const service = createService();
    const job = service.createAndStartJob({
      title: 'Quota Halt',
      contentType: 'kmarkdown',
      content: 'hello',
      target: { scope: 'channel_ids', channelIds: ['ch_1', 'ch_2', 'ch_3'] },
      confirmSend: true,
      ratePerSec: 3,
    });

    await waitUntil(() => broadcastStore.getJob(job.id)?.status === 'failed');
    expect(callCount).toBe(1);
    expect(broadcastStore.getJob(job.id)?.sentCount).toBe(1);
    expect(broadcastStore.listPendingDeliveries(job.id)).toHaveLength(2);
    await service.stop();
  });
});
