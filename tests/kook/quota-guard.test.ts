import { describe, expect, it, vi } from 'vitest';
import {
  computeKookQuotaWindow,
  KookQuotaGuard,
  type KookQuotaGuardLevelChangeEvent,
} from '../../src/kook/quota-guard.js';

describe('KookQuotaGuard', () => {
  describe('computeKookQuotaWindow', () => {
    it('uses UTC 04:00 (UTC+8 12:00) daily rolling boundaries', () => {
      const beforeReset = Date.parse('2026-12-26T03:59:59.999Z');
      expect(computeKookQuotaWindow(beforeReset)).toEqual({
        windowStartUtc: '2026-12-25T04:00:00.000Z',
        windowResetUtc: '2026-12-26T04:00:00.000Z',
        windowStartMs: Date.parse('2026-12-25T04:00:00.000Z'),
        windowResetMs: Date.parse('2026-12-26T04:00:00.000Z'),
      });

      const atReset = Date.parse('2026-12-26T04:00:00.000Z');
      expect(computeKookQuotaWindow(atReset)).toEqual({
        windowStartUtc: '2026-12-26T04:00:00.000Z',
        windowResetUtc: '2026-12-27T04:00:00.000Z',
        windowStartMs: Date.parse('2026-12-26T04:00:00.000Z'),
        windowResetMs: Date.parse('2026-12-27T04:00:00.000Z'),
      });

      const contractExample = Date.parse('2026-12-26T05:35:12.000Z');
      expect(computeKookQuotaWindow(contractExample)).toMatchObject({
        windowStartUtc: '2026-12-26T04:00:00.000Z',
        windowResetUtc: '2026-12-27T04:00:00.000Z',
      });
    });

    it('rolls across year boundaries cleanly', () => {
      const newYearBeforeReset = Date.parse('2027-01-01T02:00:00.000Z');
      expect(computeKookQuotaWindow(newYearBeforeReset)).toMatchObject({
        windowStartUtc: '2026-12-31T04:00:00.000Z',
        windowResetUtc: '2027-01-01T04:00:00.000Z',
      });
    });
  });

  it('tracks billed, discounted reply (0.2x), free temp (0x), and ignores asset_upload', () => {
    const now = Date.parse('2026-12-26T06:00:00.000Z');
    const guard = new KookQuotaGuard({
      dailyLimit: 10_000,
      nowMs: () => now,
    });

    for (let i = 0; i < 1420; i++) {
      guard.recordSend({ channelId: 'c1', kind: 'billed', dailyCap: 2000 });
    }
    for (let i = 0; i < 310; i++) {
      guard.recordSend({ channelId: 'c1', kind: 'discounted_reply', dailyCap: 2000 });
    }
    for (let i = 0; i < 520; i++) {
      guard.recordSend({ channelId: 'c1', kind: 'free_temp', dailyCap: 2000 });
    }
    for (let i = 0; i < 100; i++) {
      guard.recordSend({ channelId: 'c1', kind: 'asset_upload' });
    }
    // DM billed message (no channelId) counts globally without polluting topChannels
    guard.recordSend({ kind: 'billed' });

    const snap = guard.getSnapshot((channelId) =>
      channelId === 'c1' ? { channelName: '吃鸡战绩播报', guildId: 'g1', dailyCap: 1500 } : null,
    );
    expect(snap).toEqual({
      windowStartUtc: '2026-12-26T04:00:00.000Z',
      windowResetUtc: '2026-12-27T04:00:00.000Z',
      dailyLimit: 10_000,
      billedCount: 1421,
      discountedReplyCount: 310,
      freeTempCount: 520,
      estimatedEffectiveUsed: 1483, // 1421 + Math.round(310 * 0.2) = 1483
      usageRatio: 0.1483,
      guardLevel: 'normal',
      topChannels: [
        {
          channelId: 'c1',
          channelName: '吃鸡战绩播报',
          guildId: 'g1',
          usedToday: 1482,
          dailyCap: 1500,
        },
      ],
    });
  });

  it('triggers deduplicated 80%/90%/98% circuit breakers and enforces auto-push & interactive gates', () => {
    let now = Date.parse('2026-12-26T05:00:00.000Z');
    const levelChanges: KookQuotaGuardLevelChangeEvent[] = [];
    const guard = new KookQuotaGuard({
      dailyLimit: 100,
      nowMs: () => now,
      onGuardLevelChange: (event) => {
        levelChanges.push(event);
      },
    });

    // Normal -> 79 billed
    for (let i = 0; i < 79; i++) {
      guard.recordSend({ channelId: 'ch-shared', kind: 'billed', dailyCap: 200 });
    }
    expect(guard.getSnapshot().guardLevel).toBe('normal');
    expect(guard.canSendAutoPush('ch-shared', { tier: 'shared_trial', dailyCap: 200 })).toEqual({
      allowed: true,
    });
    expect(levelChanges).toHaveLength(0);

    // Hit 80% -> warn_80 fires once
    guard.recordSend({ channelId: 'ch-shared', kind: 'billed', dailyCap: 200 });
    guard.recordSend({ channelId: 'ch-shared', kind: 'billed', dailyCap: 200 });
    expect(guard.getSnapshot().guardLevel).toBe('warn_80');
    expect(levelChanges.map((e) => e.level)).toEqual(['warn_80']);
    expect(guard.canSendAutoPush('ch-shared', { tier: 'shared_trial', dailyCap: 200 })).toEqual({
      allowed: true,
    });

    // Hit 90% -> degraded_90 pauses shared_trial auto-push, preserves BYOK & interactive
    for (let i = 0; i < 9; i++) {
      guard.recordSend({ channelId: 'ch-byok', kind: 'billed', dailyCap: 200 });
    }
    expect(guard.getSnapshot().guardLevel).toBe('degraded_90');
    expect(levelChanges.map((e) => e.level)).toEqual(['warn_80', 'degraded_90']);
    expect(guard.canSendAutoPush('ch-shared', { tier: 'shared_trial', dailyCap: 200 })).toEqual({
      allowed: false,
      reason: 'degraded_90_shared_trial',
    });
    expect(guard.canSendAutoPush('ch-byok', { tier: 'byok_standard', dailyCap: 200 })).toEqual({
      allowed: true,
    });
    expect(guard.canSendInteractive('ch-shared')).toEqual({ allowed: true });

    // Hit 98% -> halted_98 stops auto-push for all tiers and non-temp interactive messages
    for (let i = 0; i < 8; i++) {
      guard.recordSend({ channelId: 'ch-byok', kind: 'billed', dailyCap: 200 });
    }
    expect(guard.getSnapshot().guardLevel).toBe('halted_98');
    expect(levelChanges.map((e) => e.level)).toEqual(['warn_80', 'degraded_90', 'halted_98']);
    expect(guard.canSendAutoPush('ch-byok', { tier: 'vip', dailyCap: 200 })).toEqual({
      allowed: false,
      reason: 'halted_98',
    });
    expect(guard.canSendInteractive('ch-byok')).toEqual({
      allowed: false,
      reason: 'halted_98',
    });
    expect(guard.canSendInteractive('ch-byok', { isTemp: true })).toEqual({ allowed: true });

    // Rolling past UTC 04:00 resets counters and deduplication state
    now = Date.parse('2026-12-27T04:00:00.000Z');
    const resetSnap = guard.getSnapshot();
    expect(resetSnap.billedCount).toBe(0);
    expect(resetSnap.estimatedEffectiveUsed).toBe(0);
    expect(resetSnap.guardLevel).toBe('normal');
    expect(resetSnap.topChannels).toEqual([]);
    expect(guard.canSendAutoPush('ch-shared', { tier: 'shared_trial', dailyCap: 200 })).toEqual({
      allowed: true,
    });

    // Can alert again in the new window
    for (let i = 0; i < 80; i++) {
      guard.recordSend({ channelId: 'ch-new', kind: 'billed', dailyCap: 200 });
    }
    expect(levelChanges).toHaveLength(4);
    expect(levelChanges[3]?.level).toBe('warn_80');
  });

  it('enforces per-channel dailyCap and returns top 10 channels sorted by usedToday DESC', () => {
    const now = Date.parse('2026-12-26T06:00:00.000Z');
    const guard = new KookQuotaGuard({ dailyLimit: 10_000, nowMs: () => now });

    for (let ch = 1; ch <= 12; ch++) {
      for (let i = 0; i < ch; i++) {
        guard.recordSend({ channelId: `ch-${ch}`, kind: 'billed', dailyCap: 10 });
      }
    }

    expect(guard.canSendAutoPush('ch-9', { tier: 'byok_standard', dailyCap: 10 })).toEqual({
      allowed: true,
    });
    expect(guard.canSendAutoPush('ch-10', { tier: 'byok_standard', dailyCap: 10 })).toEqual({
      allowed: false,
      reason: 'channel_daily_cap',
    });

    const top = guard.getSnapshot().topChannels;
    expect(top).toHaveLength(10);
    expect(top[0]?.channelId).toBe('ch-12');
    expect(top[0]?.usedToday).toBe(12);
    expect(top[9]?.channelId).toBe('ch-3');
    expect(top[9]?.usedToday).toBe(3);

    // Public getChannelUsedToday still returns accurate counts for channels outside top 10
    expect(guard.getChannelUsedToday('ch-1')).toBe(1);
    expect(guard.getChannelUsedToday('ch-2')).toBe(2);
    expect(guard.getChannelUsedToday(' ch-12 ')).toBe(12);
    expect(guard.getChannelUsedToday('ch-unknown')).toBe(0);
  });

  it('resets getChannelUsedToday across UTC 04:00 window rollover', () => {
    let now = Date.parse('2026-12-26T06:00:00.000Z');
    const guard = new KookQuotaGuard({ dailyLimit: 10_000, nowMs: () => now });
    guard.recordSend({ channelId: 'ch-roll', kind: 'billed' });
    guard.recordSend({ channelId: 'ch-roll', kind: 'billed' });
    expect(guard.getChannelUsedToday('ch-roll')).toBe(2);

    now = Date.parse('2026-12-27T04:00:00.000Z');
    expect(guard.getChannelUsedToday('ch-roll')).toBe(0);
  });

  it('enforces 15-second heavy command cooldown per (channelId, userId) notifying only once per cooldown', () => {
    let now = 1_000_000;
    const guard = new KookQuotaGuard({ nowMs: () => now });

    expect(guard.checkAndRecordHeavyCommandCooldown('ch-1', 'u-1')).toEqual({
      allowed: true,
      shouldNotify: false,
      retryAfterSec: 0,
    });

    // 4 seconds later -> blocked, first hit notifies
    now += 4_000;
    expect(guard.checkAndRecordHeavyCommandCooldown('ch-1', 'u-1')).toEqual({
      allowed: false,
      shouldNotify: true,
      retryAfterSec: 11,
    });

    // 2 seconds later -> blocked, silent (already notified)
    now += 2_000;
    expect(guard.checkAndRecordHeavyCommandCooldown('ch-1', 'u-1')).toEqual({
      allowed: false,
      shouldNotify: false,
      retryAfterSec: 9,
    });

    // Different user in same channel is independent
    expect(guard.checkAndRecordHeavyCommandCooldown('ch-1', 'u-2')).toEqual({
      allowed: true,
      shouldNotify: false,
      retryAfterSec: 0,
    });

    // Past 15s -> allowed again and resets notification flag for the next cooldown
    now += 9_000;
    expect(guard.checkAndRecordHeavyCommandCooldown('ch-1', 'u-1')).toEqual({
      allowed: true,
      shouldNotify: false,
      retryAfterSec: 0,
    });
    now += 1_000;
    expect(guard.checkAndRecordHeavyCommandCooldown('ch-1', 'u-1')).toEqual({
      allowed: false,
      shouldNotify: true,
      retryAfterSec: 14,
    });
  });

  it('swallows async rejection from onGuardLevelChange without breaking accounting', async () => {
    const onChange = vi.fn().mockRejectedValue(new Error('notify failed'));
    const guard = new KookQuotaGuard({
      dailyLimit: 10,
      nowMs: () => Date.parse('2026-12-26T06:00:00.000Z'),
      onGuardLevelChange: onChange,
    });

    for (let i = 0; i < 8; i++) {
      guard.recordSend({ channelId: 'ch-1', kind: 'billed' });
    }
    await Promise.resolve();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(guard.getSnapshot().billedCount).toBe(8);
  });
});
