import { ProxyAgent, type Dispatcher } from 'undici';
import { fingerprintSecret } from '../security/secret-box.js';
import {
  PrioritySlidingWindowRateLimiter,
  PubgClient,
  type PubgFetchImpl,
} from './client.js';

const DEFAULT_RATE_LIMIT_RPM = 10;
const PLAYERS_RATE_LIMIT_WINDOW_MS = 60_000;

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

    const sleepFn = this.options.sleep ?? this.options.sleepMs;
    let client: PubgClient;
    try {
      client = new PubgClient({
        apiKey: trimmedKey,
        rateLimitRpm,
        playersRateLimiter: limiter,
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
