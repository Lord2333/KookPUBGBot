const MS_PER_DAY = 86_400_000;
const QUOTA_RESET_UTC_HOUR = 4; // UTC 04:00 == Beijing UTC+8 12:00
const DEFAULT_DAILY_LIMIT = 10_000;
const REPLY_DISCOUNT_FACTOR = 0.2;
const DEFAULT_HEAVY_COMMAND_COOLDOWN_MS = 15_000;
const WARN_THRESHOLD = 0.8;
const DEGRADED_THRESHOLD = 0.9;
const HALTED_THRESHOLD = 0.98;
const TOP_CHANNELS_LIMIT = 10;
const COOLDOWN_PRUNE_THRESHOLD = 1_000;

export type KookQuotaGuardLevel = 'normal' | 'warn_80' | 'degraded_90' | 'halted_98';
export type KookQuotaMessageKind = 'billed' | 'discounted_reply' | 'free_temp' | 'asset_upload';
export type KookQuotaChannelTier = 'shared_trial' | 'byok_standard' | 'vip';

export interface KookQuotaWindow {
  windowStartUtc: string;
  windowResetUtc: string;
  windowStartMs: number;
  windowResetMs: number;
}

export interface KookQuotaGuardLevelChangeEvent {
  previousLevel: KookQuotaGuardLevel;
  level: KookQuotaGuardLevel;
  windowStartUtc: string;
  windowResetUtc: string;
  estimatedEffectiveUsed: number;
  dailyLimit: number;
  usageRatio: number;
}

export interface KookQuotaGuardOptions {
  dailyLimit?: number;
  heavyCommandCooldownMs?: number;
  nowMs?: () => number;
  onGuardLevelChange?: (event: KookQuotaGuardLevelChangeEvent) => void | Promise<void>;
}

export interface KookQuotaChannelMeta {
  channelName?: string | null;
  guildId?: string;
  dailyCap?: number;
}

export interface KookQuotaTopChannel {
  channelId: string;
  channelName: string | null;
  guildId: string;
  usedToday: number;
  dailyCap: number;
}

export interface KookQuotaSnapshot {
  windowStartUtc: string;
  windowResetUtc: string;
  dailyLimit: number;
  billedCount: number;
  discountedReplyCount: number;
  freeTempCount: number;
  estimatedEffectiveUsed: number;
  usageRatio: number;
  guardLevel: KookQuotaGuardLevel;
  topChannels: KookQuotaTopChannel[];
}

export interface KookQuotaGuardLike {
  recordSend(params: {
    channelId?: string | null;
    kind: KookQuotaMessageKind;
    dailyCap?: number;
  }): void;
}

export interface AutoPushGateResult {
  allowed: boolean;
  reason?: 'halted_98' | 'degraded_90_shared_trial' | 'channel_daily_cap';
}

export interface InteractiveGateResult {
  allowed: boolean;
  reason?: 'halted_98';
}

export interface HeavyCommandCooldownResult {
  allowed: boolean;
  shouldNotify: boolean;
  retryAfterSec: number;
}

interface ChannelQuotaCounters {
  billedCount: number;
  discountedReplyCount: number;
  freeTempCount: number;
  dailyCap?: number;
}

interface HeavyCommandCooldownEntry {
  expiresAtMs: number;
  notified: boolean;
}

/**
 * Computes the rolling KOOK daily quota window anchored at UTC 04:00 (UTC+8 12:00).
 */
export function computeKookQuotaWindow(nowMs: number): KookQuotaWindow {
  const d = new Date(nowMs);
  const candidateStartMs = Date.UTC(
    d.getUTCFullYear(),
    d.getUTCMonth(),
    d.getUTCDate(),
    QUOTA_RESET_UTC_HOUR,
    0,
    0,
    0,
  );
  const windowStartMs =
    nowMs >= candidateStartMs ? candidateStartMs : candidateStartMs - MS_PER_DAY;
  const windowResetMs = windowStartMs + MS_PER_DAY;
  return {
    windowStartUtc: new Date(windowStartMs).toISOString(),
    windowResetUtc: new Date(windowResetMs).toISOString(),
    windowStartMs,
    windowResetMs,
  };
}

function computeGuardLevel(usageRatio: number): KookQuotaGuardLevel {
  if (usageRatio >= HALTED_THRESHOLD) {
    return 'halted_98';
  }
  if (usageRatio >= DEGRADED_THRESHOLD) {
    return 'degraded_90';
  }
  if (usageRatio >= WARN_THRESHOLD) {
    return 'warn_80';
  }
  return 'normal';
}

function computeEffectiveUsed(billedCount: number, discountedReplyCount: number): number {
  return Math.round(billedCount + discountedReplyCount * REPLY_DISCOUNT_FACTOR);
}

/**
 * Guards the shared KOOK 10k/day text message quota with UTC+8 12:00 window rollover,
 * 80%/90%/98% circuit breakers, per-channel daily caps, and per-user heavy command cooldowns.
 */
export class KookQuotaGuard implements KookQuotaGuardLike {
  private readonly dailyLimit: number;
  private readonly heavyCommandCooldownMs: number;
  private readonly nowMs: () => number;
  private readonly onGuardLevelChange?: (
    event: KookQuotaGuardLevelChangeEvent,
  ) => void | Promise<void>;

  private window: KookQuotaWindow;
  private billedCount = 0;
  private discountedReplyCount = 0;
  private freeTempCount = 0;
  private lastGuardLevel: KookQuotaGuardLevel = 'normal';
  private readonly notifiedLevels = new Set<KookQuotaGuardLevel>();
  private readonly channelUsage = new Map<string, ChannelQuotaCounters>();
  private readonly heavyCooldowns = new Map<string, HeavyCommandCooldownEntry>();

  constructor(options: KookQuotaGuardOptions = {}) {
    const dailyLimit = options.dailyLimit ?? DEFAULT_DAILY_LIMIT;
    if (!Number.isFinite(dailyLimit) || dailyLimit < 1) {
      throw new RangeError(`KookQuotaGuard dailyLimit must be >= 1, got ${dailyLimit}`);
    }

    const heavyCommandCooldownMs =
      options.heavyCommandCooldownMs ?? DEFAULT_HEAVY_COMMAND_COOLDOWN_MS;
    if (!Number.isFinite(heavyCommandCooldownMs) || heavyCommandCooldownMs < 0) {
      throw new RangeError(
        `KookQuotaGuard heavyCommandCooldownMs must be >= 0, got ${heavyCommandCooldownMs}`,
      );
    }

    this.dailyLimit = dailyLimit;
    this.heavyCommandCooldownMs = heavyCommandCooldownMs;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.onGuardLevelChange = options.onGuardLevelChange;
    this.window = computeKookQuotaWindow(this.nowMs());
  }

  recordSend(params: {
    channelId?: string | null;
    kind: KookQuotaMessageKind;
    dailyCap?: number;
  }): void {
    this.ensureCurrentWindow(this.nowMs());

    if (params.kind === 'asset_upload') {
      return;
    }

    if (params.kind === 'free_temp') {
      this.freeTempCount += 1;
    } else if (params.kind === 'discounted_reply') {
      this.discountedReplyCount += 1;
    } else {
      this.billedCount += 1;
    }

    const channelId = typeof params.channelId === 'string' ? params.channelId.trim() : '';
    if (channelId.length > 0) {
      let entry = this.channelUsage.get(channelId);
      if (!entry) {
        entry = { billedCount: 0, discountedReplyCount: 0, freeTempCount: 0 };
        this.channelUsage.set(channelId, entry);
      }
      if (params.kind === 'free_temp') {
        entry.freeTempCount += 1;
      } else if (params.kind === 'discounted_reply') {
        entry.discountedReplyCount += 1;
      } else {
        entry.billedCount += 1;
      }
      if (params.dailyCap !== undefined && Number.isFinite(params.dailyCap) && params.dailyCap >= 0) {
        entry.dailyCap = params.dailyCap;
      }
    }

    this.checkGuardLevelTransition();
  }

  canSendAutoPush(
    channelId: string,
    options: { tier: KookQuotaChannelTier; dailyCap: number },
  ): AutoPushGateResult {
    this.ensureCurrentWindow(this.nowMs());
    const level = this.getCurrentGuardLevel();
    if (level === 'halted_98') {
      return { allowed: false, reason: 'halted_98' };
    }
    if (level === 'degraded_90' && options.tier === 'shared_trial') {
      return { allowed: false, reason: 'degraded_90_shared_trial' };
    }
    const usedToday = this.getChannelUsedToday(channelId);
    if (usedToday >= options.dailyCap) {
      return { allowed: false, reason: 'channel_daily_cap' };
    }
    return { allowed: true };
  }

  canSendInteractive(
    _channelId: string,
    options?: { isTemp?: boolean },
  ): InteractiveGateResult {
    this.ensureCurrentWindow(this.nowMs());
    if (options?.isTemp) {
      return { allowed: true };
    }
    if (this.getCurrentGuardLevel() === 'halted_98') {
      return { allowed: false, reason: 'halted_98' };
    }
    return { allowed: true };
  }

  checkAndRecordHeavyCommandCooldown(
    channelId: string,
    userId: string,
    nowMsOverride?: number,
  ): HeavyCommandCooldownResult {
    const now = nowMsOverride ?? this.nowMs();
    if (this.heavyCooldowns.size > COOLDOWN_PRUNE_THRESHOLD) {
      for (const [k, v] of this.heavyCooldowns) {
        if (v.expiresAtMs <= now) {
          this.heavyCooldowns.delete(k);
        }
      }
    }

    const key = `${channelId}:${userId}`;
    const existing = this.heavyCooldowns.get(key);
    if (existing && now < existing.expiresAtMs) {
      const retryAfterSec = Math.max(1, Math.ceil((existing.expiresAtMs - now) / 1000));
      const shouldNotify = !existing.notified;
      if (shouldNotify) {
        existing.notified = true;
      }
      return {
        allowed: false,
        shouldNotify,
        retryAfterSec,
      };
    }

    this.heavyCooldowns.set(key, {
      expiresAtMs: now + this.heavyCommandCooldownMs,
      notified: false,
    });
    return {
      allowed: true,
      shouldNotify: false,
      retryAfterSec: 0,
    };
  }

  getSnapshot(
    channelMetaLookup?: (channelId: string) => KookQuotaChannelMeta | null | undefined,
  ): KookQuotaSnapshot {
    this.ensureCurrentWindow(this.nowMs());
    const estimatedEffectiveUsed = computeEffectiveUsed(
      this.billedCount,
      this.discountedReplyCount,
    );
    const usageRatio = estimatedEffectiveUsed / this.dailyLimit;
    const guardLevel = computeGuardLevel(usageRatio);

    const ranked: KookQuotaTopChannel[] = [];
    for (const [channelId, entry] of this.channelUsage) {
      const usedToday = computeEffectiveUsed(entry.billedCount, entry.discountedReplyCount);
      if (usedToday <= 0) {
        continue;
      }
      const meta = channelMetaLookup?.(channelId);
      ranked.push({
        channelId,
        channelName: meta?.channelName ?? null,
        guildId: meta?.guildId ?? '',
        usedToday,
        dailyCap: meta?.dailyCap ?? entry.dailyCap ?? 0,
      });
    }

    ranked.sort((a, b) => {
      if (b.usedToday !== a.usedToday) {
        return b.usedToday - a.usedToday;
      }
      return a.channelId.localeCompare(b.channelId);
    });

    return {
      windowStartUtc: this.window.windowStartUtc,
      windowResetUtc: this.window.windowResetUtc,
      dailyLimit: this.dailyLimit,
      billedCount: this.billedCount,
      discountedReplyCount: this.discountedReplyCount,
      freeTempCount: this.freeTempCount,
      estimatedEffectiveUsed,
      usageRatio,
      guardLevel,
      topChannels: ranked.slice(0, TOP_CHANNELS_LIMIT),
    };
  }

  private ensureCurrentWindow(now: number): void {
    const nextWindow = computeKookQuotaWindow(now);
    if (nextWindow.windowStartMs === this.window.windowStartMs) {
      return;
    }
    this.window = nextWindow;
    this.billedCount = 0;
    this.discountedReplyCount = 0;
    this.freeTempCount = 0;
    this.lastGuardLevel = 'normal';
    this.notifiedLevels.clear();
    this.channelUsage.clear();
  }

  private getCurrentGuardLevel(): KookQuotaGuardLevel {
    const estimatedEffectiveUsed = computeEffectiveUsed(
      this.billedCount,
      this.discountedReplyCount,
    );
    return computeGuardLevel(estimatedEffectiveUsed / this.dailyLimit);
  }

  getChannelUsedToday(channelId: string): number {
    this.ensureCurrentWindow(this.nowMs());
    const entry = this.channelUsage.get(channelId.trim());
    if (!entry) {
      return 0;
    }
    return computeEffectiveUsed(entry.billedCount, entry.discountedReplyCount);
  }

  private checkGuardLevelTransition(): void {
    const estimatedEffectiveUsed = computeEffectiveUsed(
      this.billedCount,
      this.discountedReplyCount,
    );
    const usageRatio = estimatedEffectiveUsed / this.dailyLimit;
    const level = computeGuardLevel(usageRatio);
    if (level === 'normal' || this.notifiedLevels.has(level)) {
      return;
    }

    const previousLevel = this.lastGuardLevel;
    this.lastGuardLevel = level;
    this.notifiedLevels.add(level);

    if (!this.onGuardLevelChange) {
      return;
    }
    try {
      const result = this.onGuardLevelChange({
        previousLevel,
        level,
        windowStartUtc: this.window.windowStartUtc,
        windowResetUtc: this.window.windowResetUtc,
        estimatedEffectiveUsed,
        dailyLimit: this.dailyLimit,
        usageRatio,
      });
      if (result && typeof (result as PromiseLike<void>).then === 'function') {
        void Promise.resolve(result).catch(() => {});
      }
    } catch {
      // Alert callback failures must never interrupt message quota accounting.
    }
  }
}
