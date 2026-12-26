import { createHash } from 'node:crypto';

export const IDEMPOTENCY_TTL_MS = 10 * 60_000;
export const IDEMPOTENCY_MAX_ENTRIES = 1000;

// 1..128 printable ASCII chars (no whitespace/control characters).
const IDEMPOTENCY_KEY_RE = /^[\x21-\x7E]{1,128}$/;

export interface StoredIdempotencyResponse {
  statusCode: number;
  bodyJson: string;
}

export type IdempotencyLookupResult =
  | { kind: 'miss' }
  | { kind: 'hit'; response: StoredIdempotencyResponse }
  | { kind: 'conflict' };

export type IdempotencyBeginResult =
  | { kind: 'hit'; response: StoredIdempotencyResponse }
  | { kind: 'conflict' }
  | { kind: 'in_flight'; promise: Promise<StoredIdempotencyResponse | null> }
  | {
      kind: 'execute';
      complete: (response: StoredIdempotencyResponse) => void;
      abort: () => void;
    };

export interface IdempotencyCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
  nowMs?: () => number;
}

interface CacheEntry {
  method: string;
  path: string;
  bodySha256: string;
  response: StoredIdempotencyResponse;
  expiresAtMs: number;
}

interface PendingEntry {
  method: string;
  path: string;
  bodySha256: string;
  promise: Promise<StoredIdempotencyResponse | null>;
}

export function validateIdempotencyKey(
  raw: string | undefined,
): { valid: true; key: string } | { valid: false; message: string } {
  if (typeof raw !== 'string') {
    return { valid: false, message: 'Idempotency-Key must be a string' };
  }
  const trimmed = raw.trim();
  if (!IDEMPOTENCY_KEY_RE.test(trimmed)) {
    return {
      valid: false,
      message: 'Idempotency-Key must be 1..128 printable ASCII characters without spaces',
    };
  }
  return { valid: true, key: trimmed };
}

export function computeBodySha256(rawBody: Buffer | string): string {
  return createHash('sha256').update(rawBody).digest('hex');
}

/**
 * Bounded in-memory LRU cache for Idempotency-Key replay and conflict detection
 * (default 10-minute TTL, max 1000 entries) plus concurrent single-flight tracking.
 */
export class IdempotencyCache {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly nowMs: () => number;
  private readonly entries = new Map<string, CacheEntry>();
  private readonly pending = new Map<string, PendingEntry>();

  constructor(options: IdempotencyCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? IDEMPOTENCY_TTL_MS;
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? IDEMPOTENCY_MAX_ENTRIES));
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  get size(): number {
    return this.entries.size;
  }

  check(key: string, method: string, path: string, bodySha256: string): IdempotencyLookupResult {
    const normalizedMethod = method.toUpperCase();
    const entry = this.entries.get(key);
    if (!entry) {
      return { kind: 'miss' };
    }
    if (this.nowMs() >= entry.expiresAtMs) {
      this.entries.delete(key);
      return { kind: 'miss' };
    }
    // Refresh insertion order for true LRU eviction.
    this.entries.delete(key);
    this.entries.set(key, entry);

    if (
      entry.method !== normalizedMethod ||
      entry.path !== path ||
      entry.bodySha256 !== bodySha256
    ) {
      return { kind: 'conflict' };
    }
    return { kind: 'hit', response: entry.response };
  }

  store(
    key: string,
    method: string,
    path: string,
    bodySha256: string,
    statusCode: number,
    bodyJson: string,
  ): void {
    const now = this.nowMs();
    this.entries.delete(key);

    if (this.entries.size >= this.maxEntries) {
      this.pruneExpired(now);
    }
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.entries.delete(oldestKey);
    }

    this.entries.set(key, {
      method: method.toUpperCase(),
      path,
      bodySha256,
      response: { statusCode, bodyJson },
      expiresAtMs: now + this.ttlMs,
    });
  }

  begin(key: string, method: string, path: string, bodySha256: string): IdempotencyBeginResult {
    const normalizedMethod = method.toUpperCase();
    const existing = this.check(key, normalizedMethod, path, bodySha256);
    if (existing.kind !== 'miss') {
      return existing;
    }

    const inflight = this.pending.get(key);
    if (inflight) {
      if (
        inflight.method !== normalizedMethod ||
        inflight.path !== path ||
        inflight.bodySha256 !== bodySha256
      ) {
        return { kind: 'conflict' };
      }
      return { kind: 'in_flight', promise: inflight.promise };
    }

    let settled = false;
    let resolvePending!: (response: StoredIdempotencyResponse | null) => void;
    const promise = new Promise<StoredIdempotencyResponse | null>((resolve) => {
      resolvePending = resolve;
    });

    const entry: PendingEntry = {
      method: normalizedMethod,
      path,
      bodySha256,
      promise,
    };
    this.pending.set(key, entry);

    return {
      kind: 'execute',
      complete: (response) => {
        if (settled) {
          return;
        }
        settled = true;
        this.store(key, normalizedMethod, path, bodySha256, response.statusCode, response.bodyJson);
        if (this.pending.get(key) === entry) {
          this.pending.delete(key);
        }
        resolvePending(response);
      },
      abort: () => {
        if (settled) {
          return;
        }
        settled = true;
        if (this.pending.get(key) === entry) {
          this.pending.delete(key);
        }
        resolvePending(null);
      },
    };
  }

  clear(): void {
    this.entries.clear();
    this.pending.clear();
  }

  private pruneExpired(now: number): void {
    for (const [k, v] of this.entries) {
      if (now >= v.expiresAtMs) {
        this.entries.delete(k);
      }
    }
  }
}
