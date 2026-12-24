import type {
  FunHighlight,
  PlayerTelemetrySignals,
  PubgMatchDetail,
  PubgPlatform,
} from './types.js';

const DEFAULT_MAX_MATCHES = 60;
const DEFAULT_MATCH_TTL_MS = 1_200_000;
const DEFAULT_MAX_TELEMETRY = 80;
const DEFAULT_TELEMETRY_TTL_MS = 900_000;

export interface PubgReadCacheOptions {
  maxMatches?: number;
  matchTtlMs?: number;
  maxTelemetry?: number;
  telemetryTtlMs?: number;
  nowMs?: () => number;
}

export interface TelemetryCacheEntry {
  highlights: FunHighlight[];
  playerSignals: Record<string, PlayerTelemetrySignals>;
  telemetryDegraded: boolean;
}

export interface PubgReadCacheStats {
  matchHits: number;
  matchMisses: number;
  matchSize: number;
  telemetryHits: number;
  telemetryMisses: number;
  telemetrySize: number;
}

interface CacheRecord<V> {
  value: V;
  expiresAtMs: number;
}

class LruTtlCache<V> {
  private readonly entries = new Map<string, CacheRecord<V>>();

  constructor(
    private readonly maxEntries: number,
    private readonly ttlMs: number,
    private readonly nowMs: () => number,
  ) {}

  get(key: string): V | undefined {
    const record = this.entries.get(key);
    if (!record) {
      return undefined;
    }
    if (this.nowMs() >= record.expiresAtMs) {
      this.entries.delete(key);
      return undefined;
    }
    // Refresh LRU order by reinserting at tail
    this.entries.delete(key);
    this.entries.set(key, record);
    return record.value;
  }

  set(key: string, value: V): void {
    const now = this.nowMs();
    this.pruneExpired(now);
    this.entries.delete(key);
    this.entries.set(key, {
      value,
      expiresAtMs: now + this.ttlMs,
    });
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.entries.delete(oldestKey);
    }
  }

  size(): number {
    this.pruneExpired(this.nowMs());
    return this.entries.size;
  }

  private pruneExpired(now: number): void {
    for (const [key, record] of this.entries) {
      if (now >= record.expiresAtMs) {
        this.entries.delete(key);
      }
    }
  }
}

/**
 * Cross-channel read-only LRU + TTL cache with Single-Flight deduplication for
 * parsed match details (L1) and compact squad telemetry extractions (L2).
 * Callers must wrap TelemetrySemaphore.run() INSIDE the extractor callback passed
 * to getOrExtractTelemetry() so hits and coalesced waiters use zero semaphore slots.
 * Results with telemetryDegraded === true or thrown errors are never cached.
 */
export class PubgReadCache {
  private readonly matchCache: LruTtlCache<PubgMatchDetail>;
  private readonly telemetryCache: LruTtlCache<TelemetryCacheEntry>;
  private readonly matchInFlight = new Map<string, Promise<PubgMatchDetail>>();
  private readonly telemetryInFlight = new Map<string, Promise<TelemetryCacheEntry>>();
  private matchHits = 0;
  private matchMisses = 0;
  private telemetryHits = 0;
  private telemetryMisses = 0;

  constructor(options: PubgReadCacheOptions = {}) {
    const maxMatches = options.maxMatches ?? DEFAULT_MAX_MATCHES;
    const matchTtlMs = options.matchTtlMs ?? DEFAULT_MATCH_TTL_MS;
    const maxTelemetry = options.maxTelemetry ?? DEFAULT_MAX_TELEMETRY;
    const telemetryTtlMs = options.telemetryTtlMs ?? DEFAULT_TELEMETRY_TTL_MS;
    const nowMs = options.nowMs ?? (() => Date.now());

    if (!Number.isInteger(maxMatches) || maxMatches < 1) {
      throw new RangeError(`maxMatches must be a positive integer, got ${maxMatches}`);
    }
    if (!Number.isFinite(matchTtlMs) || matchTtlMs < 1) {
      throw new RangeError(`matchTtlMs must be >= 1, got ${matchTtlMs}`);
    }
    if (!Number.isInteger(maxTelemetry) || maxTelemetry < 1) {
      throw new RangeError(`maxTelemetry must be a positive integer, got ${maxTelemetry}`);
    }
    if (!Number.isFinite(telemetryTtlMs) || telemetryTtlMs < 1) {
      throw new RangeError(`telemetryTtlMs must be >= 1, got ${telemetryTtlMs}`);
    }

    this.matchCache = new LruTtlCache<PubgMatchDetail>(maxMatches, matchTtlMs, nowMs);
    this.telemetryCache = new LruTtlCache<TelemetryCacheEntry>(maxTelemetry, telemetryTtlMs, nowMs);
  }

  getOrFetchMatch(
    platform: PubgPlatform,
    matchId: string,
    fetcher: () => Promise<PubgMatchDetail>,
  ): Promise<PubgMatchDetail> {
    const key = `${platform}:${matchId}`;
    const cached = this.matchCache.get(key);
    if (cached !== undefined) {
      this.matchHits += 1;
      return Promise.resolve(cached);
    }

    const inFlight = this.matchInFlight.get(key);
    if (inFlight !== undefined) {
      this.matchHits += 1;
      return inFlight;
    }

    this.matchMisses += 1;
    let settled = false;
    const run = async (): Promise<PubgMatchDetail> => {
      try {
        const detail = await fetcher();
        this.matchCache.set(key, detail);
        return detail;
      } finally {
        settled = true;
        this.matchInFlight.delete(key);
      }
    };

    const promise = run();
    // Guard against synchronous throw inside fetcher() having already run finally
    if (!settled) {
      this.matchInFlight.set(key, promise);
    }
    return promise;
  }

  getOrExtractTelemetry(
    matchId: string,
    rosterId: string,
    extractor: () => Promise<TelemetryCacheEntry>,
  ): Promise<TelemetryCacheEntry> {
    const key = `${matchId}:${rosterId}`;
    const cached = this.telemetryCache.get(key);
    if (cached !== undefined) {
      this.telemetryHits += 1;
      return Promise.resolve(cached);
    }

    const inFlight = this.telemetryInFlight.get(key);
    if (inFlight !== undefined) {
      this.telemetryHits += 1;
      return inFlight;
    }

    this.telemetryMisses += 1;
    let settled = false;
    const run = async (): Promise<TelemetryCacheEntry> => {
      try {
        const entry = await extractor();
        // Anti-poisoning rule: never cache degraded telemetry extractions
        if (!entry.telemetryDegraded) {
          this.telemetryCache.set(key, entry);
        }
        return entry;
      } finally {
        settled = true;
        this.telemetryInFlight.delete(key);
      }
    };

    const promise = run();
    // Guard against synchronous throw inside extractor() having already run finally
    if (!settled) {
      this.telemetryInFlight.set(key, promise);
    }
    return promise;
  }

  getStats(): PubgReadCacheStats {
    return {
      matchHits: this.matchHits,
      matchMisses: this.matchMisses,
      matchSize: this.matchCache.size(),
      telemetryHits: this.telemetryHits,
      telemetryMisses: this.telemetryMisses,
      telemetrySize: this.telemetryCache.size(),
    };
  }
}
