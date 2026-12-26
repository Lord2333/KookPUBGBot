export const DEFAULT_ASSET_URL_CACHE_TTL_MS = 600_000;
export const DEFAULT_ASSET_URL_CACHE_MAX_ENTRIES = 300;

export interface AssetUrlCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
  nowMs?: () => number;
}

interface AssetCacheEntry {
  url: string;
  expiresAtMs: number;
}

/**
 * In-memory LRU + TTL cache for uploaded KOOK image asset URLs with
 * Single-Flight deduplication on concurrent `getOrUpload()` calls.
 * Failed loader calls are never cached.
 */
export class AssetUrlCache {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly nowMs: () => number;
  private readonly entries = new Map<string, AssetCacheEntry>();
  private readonly inFlight = new Map<string, Promise<string>>();
  private readonly keyVersions = new Map<string, number>();
  private clearGeneration = 0;

  constructor(options: AssetUrlCacheOptions = {}) {
    const ttlMs = options.ttlMs ?? DEFAULT_ASSET_URL_CACHE_TTL_MS;
    const maxEntries = options.maxEntries ?? DEFAULT_ASSET_URL_CACHE_MAX_ENTRIES;
    if (!Number.isFinite(ttlMs) || ttlMs < 0) {
      throw new RangeError(`AssetUrlCache ttlMs must be >= 0, got ${ttlMs}`);
    }
    if (!Number.isFinite(maxEntries) || maxEntries < 0) {
      throw new RangeError(`AssetUrlCache maxEntries must be >= 0, got ${maxEntries}`);
    }
    this.ttlMs = Math.floor(ttlMs);
    this.maxEntries = Math.floor(maxEntries);
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  get(key: string): string | null {
    const entry = this.entries.get(key);
    if (!entry) {
      return null;
    }
    if (this.nowMs() >= entry.expiresAtMs) {
      this.entries.delete(key);
      return null;
    }
    // Refresh recency for true LRU order.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.url;
  }

  set(key: string, url: string): void {
    if (this.maxEntries === 0 || this.ttlMs === 0) {
      return;
    }
    const now = this.nowMs();
    this.pruneExpired(now);

    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else {
      while (this.entries.size >= this.maxEntries) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey === undefined) {
          break;
        }
        this.entries.delete(oldestKey);
      }
    }

    this.entries.set(key, {
      url,
      expiresAtMs: now + this.ttlMs,
    });
  }

  delete(key: string): boolean {
    this.keyVersions.set(key, (this.keyVersions.get(key) ?? 0) + 1);
    this.inFlight.delete(key);
    return this.entries.delete(key);
  }

  clear(): void {
    this.clearGeneration += 1;
    this.keyVersions.clear();
    this.inFlight.clear();
    this.entries.clear();
  }

  size(): number {
    this.pruneExpired(this.nowMs());
    return this.entries.size;
  }

  async getOrUpload(key: string, loader: () => Promise<string>): Promise<string> {
    const cached = this.get(key);
    if (cached !== null) {
      return cached;
    }

    const existing = this.inFlight.get(key);
    if (existing) {
      return existing;
    }

    const generation = this.clearGeneration;
    const keyVersion = this.keyVersions.get(key) ?? 0;

    const promise = Promise.resolve()
      .then(() => loader())
      .then((url) => {
        if (
          this.clearGeneration === generation &&
          (this.keyVersions.get(key) ?? 0) === keyVersion
        ) {
          this.set(key, url);
        }
        return url;
      })
      .finally(() => {
        if (this.inFlight.get(key) === promise) {
          this.inFlight.delete(key);
        }
      });

    this.inFlight.set(key, promise);
    return promise;
  }

  private pruneExpired(now: number): void {
    for (const [key, entry] of this.entries) {
      if (now >= entry.expiresAtMs) {
        this.entries.delete(key);
      }
    }
  }
}
