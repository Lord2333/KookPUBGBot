import { ProxyAgent, type Dispatcher } from 'undici';
import { fingerprintSecret } from '../security/secret-box.js';
import {
  PrioritySlidingWindowRateLimiter,
  PubgClient,
  type PubgFetchImpl,
  type PubgRequestPriority,
} from './client.js';

const DEFAULT_RATE_LIMIT_RPM = 10;
const PLAYERS_RATE_LIMIT_WINDOW_MS = 60_000;

export type SharedKeyHealthStatus = 'healthy' | 'rate_limited' | 'auth_error' | 'disabled';

export interface PubgBucketMetric {
  fingerprint: string;
  label: string;
  isSharedPool: boolean;
  rpmLimit: number;
  recent1mRequests: number;
  interactiveQueueDepth: number;
  boostQueueDepth: number;
  backgroundQueueDepth: number;
  rateLimit429Count24h: number;
  authErrorCount24h: number;
  healthStatus: SharedKeyHealthStatus;
  boundChannelCount: number;
}

export interface PubgKeyPoolOptions {
  fetchImpl?: PubgFetchImpl;
  nowMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
  sleepMs?: (ms: number) => Promise<void>;
  baseUrl?: string;
  requestTimeoutMs?: number;
  telemetryTimeoutMs?: number;
  defaultRateLimitRpm?: number;
  createProxyAgent?: (proxyUrl: string) => Dispatcher;
}

export interface AcquirePubgClientParams {
  apiKey: string;
  proxyUrl?: string;
  rateLimitRpm?: number;
  label?: string;
  isSharedPool?: boolean;
  healthStatus?: SharedKeyHealthStatus;
  channelId?: string;
  defaultPriority?: PubgRequestPriority;
}

export interface BucketMetaPatch {
  label?: string;
  isSharedPool?: boolean;
  healthStatus?: SharedKeyHealthStatus;
  rateLimitRpm?: number;
}

export interface PooledPubgClientHandle {
  client: PubgClient;
  fingerprint: string;
  release: () => void;
}

interface PooledDispatcherEntry {
  key: string;
  dispatcher: Dispatcher;
  refCount: number;
}

interface BucketMetaEntry {
  fingerprint: string;
  label: string;
  isSharedPool: boolean;
  healthStatus: SharedKeyHealthStatus;
  boundChannelRefs: Map<string, number>;
  anonymousRefs: number;
}

function normalizeProxyUrl(proxyUrl?: string): string | undefined {
  if (!proxyUrl) {
    return undefined;
  }
  const trimmed = proxyUrl.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  try {
    return new URL(trimmed).toString();
  } catch {
    return trimmed;
  }
}

/**
 * Pools PUBG rate limiters strictly by API key SHA-256 fingerprint (12-char hex)
 * and pools ProxyAgent dispatchers by normalized proxy URL with reference counting.
 */
export class PubgKeyPool {
  private readonly options: PubgKeyPoolOptions;
  private readonly defaultRateLimitRpm: number;
  private readonly createProxyAgent: (proxyUrl: string) => Dispatcher;
  private readonly limiters = new Map<string, PrioritySlidingWindowRateLimiter>();
  private readonly bucketMetas = new Map<string, BucketMetaEntry>();
  private readonly dispatchers = new Map<string, PooledDispatcherEntry>();
  private readonly pendingCloses = new Set<Promise<void>>();

  constructor(options: PubgKeyPoolOptions = {}) {
    const defaultRateLimitRpm = options.defaultRateLimitRpm ?? DEFAULT_RATE_LIMIT_RPM;
    if (!Number.isFinite(defaultRateLimitRpm) || defaultRateLimitRpm < 1) {
      throw new RangeError(`defaultRateLimitRpm must be >= 1, got ${defaultRateLimitRpm}`);
    }
    this.options = options;
    this.defaultRateLimitRpm = Math.floor(defaultRateLimitRpm);
    this.createProxyAgent =
      options.createProxyAgent ?? ((proxyUrl: string) => new ProxyAgent(proxyUrl));
  }

  acquireClient(params: AcquirePubgClientParams): PooledPubgClientHandle {
    const trimmedKey = params.apiKey.trim();
    if (trimmedKey.length === 0) {
      throw new Error('PubgKeyPool.acquireClient requires a non-empty apiKey');
    }

    const fingerprint = fingerprintSecret(trimmedKey);
    const rateLimitRpm = params.rateLimitRpm ?? this.defaultRateLimitRpm;
    if (!Number.isFinite(rateLimitRpm) || rateLimitRpm < 1) {
      throw new RangeError(`rateLimitRpm must be >= 1, got ${rateLimitRpm}`);
    }

    let limiter = this.limiters.get(fingerprint);
    if (!limiter) {
      const sleepFn = this.options.sleep ?? this.options.sleepMs;
      limiter = new PrioritySlidingWindowRateLimiter(
        rateLimitRpm,
        PLAYERS_RATE_LIMIT_WINDOW_MS,
        this.options.nowMs,
        sleepFn,
      );
      this.limiters.set(fingerprint, limiter);
    }

    let meta = this.bucketMetas.get(fingerprint);
    if (!meta) {
      meta = {
        fingerprint,
        label: params.label?.trim() || `Key ${fingerprint.slice(0, 6)}`,
        isSharedPool: params.isSharedPool ?? false,
        healthStatus: params.healthStatus ?? 'healthy',
        boundChannelRefs: new Map(),
        anonymousRefs: 0,
      };
      this.bucketMetas.set(fingerprint, meta);
    } else {
      if (params.label?.trim()) {
        meta.label = params.label.trim();
      }
      if (params.isSharedPool !== undefined) {
        meta.isSharedPool = params.isSharedPool;
      }
      if (params.healthStatus !== undefined) {
        meta.healthStatus = params.healthStatus;
      }
    }

    const normalizedProxyUrl = normalizeProxyUrl(params.proxyUrl);
    let dispatcherEntry: PooledDispatcherEntry | undefined;
    let createdNewEntry = false;

    if (normalizedProxyUrl !== undefined) {
      dispatcherEntry = this.dispatchers.get(normalizedProxyUrl);
      if (!dispatcherEntry) {
        const dispatcher = this.createProxyAgent(normalizedProxyUrl);
        dispatcherEntry = {
          key: normalizedProxyUrl,
          dispatcher,
          refCount: 0,
        };
        createdNewEntry = true;
      }
    }

    const channelId = params.channelId?.trim() || undefined;
    const sleepFn = this.options.sleep ?? this.options.sleepMs;
    let client: PubgClient;
    try {
      client = new PubgClient({
        apiKey: trimmedKey,
        rateLimitRpm,
        playersRateLimiter: limiter,
        ...(channelId ? { defaultChannelId: channelId } : {}),
        ...(params.defaultPriority ? { defaultPriority: params.defaultPriority } : {}),
        ...(dispatcherEntry ? { dispatcher: dispatcherEntry.dispatcher } : {}),
        ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
        ...(this.options.nowMs ? { nowMs: this.options.nowMs } : {}),
        ...(sleepFn ? { sleepMs: sleepFn } : {}),
        ...(this.options.baseUrl ? { baseUrl: this.options.baseUrl } : {}),
        ...(this.options.requestTimeoutMs !== undefined
          ? { requestTimeoutMs: this.options.requestTimeoutMs }
          : {}),
        ...(this.options.telemetryTimeoutMs !== undefined
          ? { telemetryTimeoutMs: this.options.telemetryTimeoutMs }
          : {}),
      });
    } catch (err) {
      if (createdNewEntry && dispatcherEntry) {
        void Promise.resolve()
          .then(() => dispatcherEntry.dispatcher.close())
          .catch(() => {});
      }
      throw err;
    }

    if (channelId) {
      meta.boundChannelRefs.set(channelId, (meta.boundChannelRefs.get(channelId) ?? 0) + 1);
    } else {
      meta.anonymousRefs += 1;
    }

    if (dispatcherEntry) {
      if (createdNewEntry) {
        this.dispatchers.set(dispatcherEntry.key, dispatcherEntry);
      }
      dispatcherEntry.refCount += 1;
    }

    let released = false;
    const release = (): void => {
      if (released) {
        return;
      }
      released = true;

      if (channelId) {
        const nextCount = (meta.boundChannelRefs.get(channelId) ?? 0) - 1;
        if (nextCount <= 0) {
          meta.boundChannelRefs.delete(channelId);
        } else {
          meta.boundChannelRefs.set(channelId, nextCount);
        }
      } else {
        meta.anonymousRefs = Math.max(0, meta.anonymousRefs - 1);
      }

      if (!dispatcherEntry) {
        return;
      }
      dispatcherEntry.refCount -= 1;
      if (
        dispatcherEntry.refCount <= 0 &&
        this.dispatchers.get(dispatcherEntry.key) === dispatcherEntry
      ) {
        this.dispatchers.delete(dispatcherEntry.key);
        this.scheduleDispatcherClose(dispatcherEntry.dispatcher);
      }
    };

    return {
      client,
      fingerprint,
      release,
    };
  }

  record429(fingerprint: string): void {
    this.limiters.get(fingerprint)?.record429();
  }

  recordAuthError(fingerprint: string): void {
    this.limiters.get(fingerprint)?.recordAuthError();
  }

  updateBucketMeta(fingerprint: string, patch: BucketMetaPatch): void {
    const meta = this.bucketMetas.get(fingerprint);
    if (meta) {
      if (patch.label !== undefined && patch.label.trim().length > 0) {
        meta.label = patch.label.trim();
      }
      if (patch.isSharedPool !== undefined) {
        meta.isSharedPool = patch.isSharedPool;
      }
      if (patch.healthStatus !== undefined) {
        meta.healthStatus = patch.healthStatus;
      }
    }
    if (patch.rateLimitRpm !== undefined && Number.isFinite(patch.rateLimitRpm) && patch.rateLimitRpm >= 1) {
      this.limiters.get(fingerprint)?.setMaxRequestsPerWindow(patch.rateLimitRpm);
    }
  }

  getBucketMetric(fingerprint: string): PubgBucketMetric | null {
    const limiter = this.limiters.get(fingerprint);
    const meta = this.bucketMetas.get(fingerprint);
    if (!limiter || !meta) {
      return null;
    }
    const stats = limiter.getMetrics();
    return {
      fingerprint: meta.fingerprint,
      label: meta.label,
      isSharedPool: meta.isSharedPool,
      rpmLimit: stats.rpmLimit,
      recent1mRequests: stats.recent1mRequests,
      interactiveQueueDepth: stats.interactiveQueueDepth,
      boostQueueDepth: stats.boostQueueDepth,
      backgroundQueueDepth: stats.backgroundQueueDepth,
      rateLimit429Count24h: stats.rateLimit429Count24h,
      authErrorCount24h: stats.authErrorCount24h,
      healthStatus: meta.healthStatus,
      boundChannelCount: meta.boundChannelRefs.size + meta.anonymousRefs,
    };
  }

  getBucketMetrics(): PubgBucketMetric[] {
    const metrics: PubgBucketMetric[] = [];
    for (const fingerprint of this.limiters.keys()) {
      const metric = this.getBucketMetric(fingerprint);
      if (metric) {
        metrics.push(metric);
      }
    }
    return metrics;
  }

  async closeAll(): Promise<void> {
    const entries = [...this.dispatchers.values()];
    this.dispatchers.clear();
    for (const entry of entries) {
      entry.refCount = 0;
      this.scheduleDispatcherClose(entry.dispatcher);
    }
    if (this.pendingCloses.size > 0) {
      await Promise.allSettled([...this.pendingCloses]);
    }
  }

  private scheduleDispatcherClose(dispatcher: Dispatcher): void {
    const closePromise = Promise.resolve()
      .then(() => dispatcher.close())
      .catch(() => {})
      .finally(() => {
        this.pendingCloses.delete(closePromise);
      });
    this.pendingCloses.add(closePromise);
  }
}
