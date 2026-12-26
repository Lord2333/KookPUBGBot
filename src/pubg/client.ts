import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { ProxyAgent, fetch as undiciFetch, type Dispatcher } from 'undici';
import { redactSecretTokens } from '../security/secret-box.js';
import type {
  PubgMatchDetail,
  PubgParticipant,
  PubgPlatform,
  PubgPlayerSummary,
  PubgRoster,
} from './types.js';

const DEFAULT_BASE_URL = 'https://api.pubg.com';
const PLAYERS_MAX_BATCH_SIZE = 10;
const PLAYERS_RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_MAX_PLAYERS_REQUESTS_PER_MIN = 10;
const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
const DEFAULT_TELEMETRY_TIMEOUT_MS = 60_000;
const DEFAULT_STATUS_TIMEOUT_MS = 5_000;
const DEFAULT_VERIFY_KEY_TIMEOUT_MS = 10_000;
const MAX_RETRIES = 3;
const BASE_BACKOFF_MS = 500;
export const MAX_RETRY_AFTER_MS = 120_000;

const MS_PER_24H = 86_400_000;
const DEFAULT_CHANNEL_ID = '__default__';

export type PubgRequestPriority =
  | 'interactive'
  | 'byok_or_boost'
  | 'shared_background'
  | 'background';

type NormalizedPubgPriority = 'interactive' | 'byok_or_boost' | 'shared_background';

export interface PubgPlayersRequestOptions {
  priority?: PubgRequestPriority;
  channelId?: string;
}

export interface PubgRateLimiterMetrics {
  rpmLimit: number;
  recent1mRequests: number;
  interactiveQueueDepth: number;
  boostQueueDepth: number;
  backgroundQueueDepth: number;
  rateLimit429Count24h: number;
  authErrorCount24h: number;
}

export interface PubgRateLimiterLike {
  acquire(priority?: PubgRequestPriority, channelId?: string): Promise<void>;
  syncFromHeaders?(headers: Headers): void;
  setMaxRequestsPerWindow?(limit: number): void;
  record429?(): void;
  recordAuthError?(): void;
  getMetrics?(): PubgRateLimiterMetrics;
}

export interface PubgVerifyApiKeyResult {
  ok: boolean;
  status?: number;
  rateLimitRpm?: number;
  error?: string;
}

export interface PubgApiHealthResult {
  ok: boolean;
  latencyMs: number;
  httpStatus?: number;
  proxyEnabled: boolean;
  error?: string;
}

export interface PubgFetchInit {
  method?: string;
  headers?: Record<string, string>;
  dispatcher?: Dispatcher;
  signal?: AbortSignal;
}

export interface PubgResponseLike {
  readonly ok: boolean;
  readonly status: number;
  readonly statusText?: string;
  readonly headers: { get(name: string): string | null };
  readonly body: ReadableStream<Uint8Array> | NodeReadableStream<Uint8Array> | null;
  json(): Promise<unknown>;
  text(): Promise<string>;
}

export type PubgFetchImpl = (
  input: string,
  init?: PubgFetchInit,
) => Promise<PubgResponseLike>;

export interface PubgClientOptions {
  apiKey: string;
  proxyUrl?: string;
  dispatcher?: Dispatcher;
  playersRateLimiter?: PubgRateLimiterLike;
  rateLimitRpm?: number;
  defaultChannelId?: string;
  defaultPriority?: PubgRequestPriority;
  fetchImpl?: PubgFetchImpl;
  nowMs?: () => number;
  sleepMs?: (ms: number) => Promise<void>;
  maxPlayersRequestsPerMin?: number;
  requestTimeoutMs?: number;
  telemetryTimeoutMs?: number;
  baseUrl?: string;
}

export class PubgNotFoundError extends Error {
  readonly status = 404;
  readonly url: string;

  constructor(message: string, url: string) {
    super(message);
    this.name = 'PubgNotFoundError';
    this.url = url;
  }
}

export class PubgApiError extends Error {
  readonly status: number;
  readonly url: string;
  readonly responseBody?: string;

  constructor(message: string, status: number, url: string, responseBody?: string) {
    super(message);
    this.name = 'PubgApiError';
    this.status = status;
    this.url = url;
    this.responseBody = responseBody;
  }
}

interface RateLimitWaiter {
  resolve: () => void;
  reject: (err: unknown) => void;
}

interface ChannelRoundRobinLane {
  queues: Map<string, RateLimitWaiter[]>;
  order: string[];
  size: number;
}

function createLane(): ChannelRoundRobinLane {
  return { queues: new Map(), order: [], size: 0 };
}

function enqueueToLane(
  lane: ChannelRoundRobinLane,
  channelId: string,
  waiter: RateLimitWaiter,
): void {
  let queue = lane.queues.get(channelId);
  if (!queue) {
    queue = [];
    lane.queues.set(channelId, queue);
    lane.order.push(channelId);
  }
  queue.push(waiter);
  lane.size += 1;
}

function dequeueFromLane(lane: ChannelRoundRobinLane): RateLimitWaiter | undefined {
  while (lane.order.length > 0) {
    const channelId = lane.order.shift()!;
    const queue = lane.queues.get(channelId);
    if (!queue || queue.length === 0) {
      lane.queues.delete(channelId);
      continue;
    }
    const waiter = queue.shift()!;
    lane.size -= 1;
    if (queue.length > 0) {
      lane.order.push(channelId);
    } else {
      lane.queues.delete(channelId);
    }
    return waiter;
  }
  return undefined;
}

function normalizePriority(priority?: PubgRequestPriority): NormalizedPubgPriority {
  if (priority === 'interactive') {
    return 'interactive';
  }
  if (priority === 'byok_or_boost') {
    return 'byok_or_boost';
  }
  // Legacy 'background' maps seamlessly to 'shared_background'.
  return 'shared_background';
}

function pruneExpiredTimestamps(timestamps: number[], now: number, windowMs: number): void {
  while (timestamps.length > 0 && now - timestamps[0]! >= windowMs) {
    timestamps.shift();
  }
}

const POSITIVE_INT_HEADER_RE = /^\d+$/;

function parsePositiveIntHeader(raw: string | null): number | undefined {
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!POSITIVE_INT_HEADER_RE.test(trimmed)) {
    return undefined;
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return undefined;
  }
  return parsed;
}

function toHeaders(headers: PubgResponseLike['headers']): Headers {
  if (headers instanceof Headers) {
    return headers;
  }
  const normalized = new Headers();
  for (const name of [
    'X-RateLimit-Limit',
    'X-RateLimit-Remaining',
    'X-RateLimit-Reset',
    'Retry-After',
  ]) {
    const value = headers.get(name) ?? headers.get(name.toLowerCase());
    if (value !== null) {
      normalized.set(name, value);
    }
  }
  return normalized;
}

/**
 * Sliding-window rate limiter with three strict priority lanes
 * ('interactive' > 'byok_or_boost' > 'shared_background'; legacy 'background' maps to 'shared_background'),
 * per-channel Round-Robin queueing inside each lane to prevent starvation,
 * bidirectional sync from PUBG X-RateLimit-* response headers, and rolling 24h error metrics.
 */
export class PrioritySlidingWindowRateLimiter implements PubgRateLimiterLike {
  private readonly timestamps: number[] = [];
  private readonly recent1mTimestamps: number[] = [];
  private readonly rateLimit429Timestamps: number[] = [];
  private readonly authErrorTimestamps: number[] = [];
  private readonly interactiveLane = createLane();
  private readonly boostLane = createLane();
  private readonly backgroundLane = createLane();
  private maxRequests: number;
  private blockedUntilMs = 0;
  private pumpScheduled = false;
  private pumping = false;

  constructor(
    maxRequests: number,
    private readonly windowMs: number = PLAYERS_RATE_LIMIT_WINDOW_MS,
    private readonly nowMs: () => number = () => Date.now(),
    private readonly sleepMs: (ms: number) => Promise<void> = (ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }),
  ) {
    if (!Number.isFinite(maxRequests) || maxRequests < 1) {
      throw new RangeError(`maxRequests must be >= 1, got ${maxRequests}`);
    }
    if (!Number.isFinite(windowMs) || windowMs < 1) {
      throw new RangeError(`windowMs must be >= 1, got ${windowMs}`);
    }
    this.maxRequests = Math.floor(maxRequests);
  }

  getMaxRequestsPerWindow(): number {
    return this.maxRequests;
  }

  setMaxRequestsPerWindow(limit: number): void {
    if (!Number.isFinite(limit) || limit < 1) {
      throw new RangeError(`maxRequestsPerWindow must be >= 1, got ${limit}`);
    }
    this.maxRequests = Math.floor(limit);
  }

  record429(): void {
    const now = this.nowMs();
    pruneExpiredTimestamps(this.rateLimit429Timestamps, now, MS_PER_24H);
    this.rateLimit429Timestamps.push(now);
  }

  recordAuthError(): void {
    const now = this.nowMs();
    pruneExpiredTimestamps(this.authErrorTimestamps, now, MS_PER_24H);
    this.authErrorTimestamps.push(now);
  }

  getMetrics(): PubgRateLimiterMetrics {
    const now = this.nowMs();
    pruneExpiredTimestamps(this.recent1mTimestamps, now, PLAYERS_RATE_LIMIT_WINDOW_MS);
    pruneExpiredTimestamps(this.rateLimit429Timestamps, now, MS_PER_24H);
    pruneExpiredTimestamps(this.authErrorTimestamps, now, MS_PER_24H);
    return {
      rpmLimit: this.maxRequests,
      recent1mRequests: this.recent1mTimestamps.length,
      interactiveQueueDepth: this.interactiveLane.size,
      boostQueueDepth: this.boostLane.size,
      backgroundQueueDepth: this.backgroundLane.size,
      rateLimit429Count24h: this.rateLimit429Timestamps.length,
      authErrorCount24h: this.authErrorTimestamps.length,
    };
  }

  syncFromHeaders(headers: Headers): void {
    const serverLimit = parsePositiveIntHeader(headers.get('X-RateLimit-Limit'));
    if (serverLimit !== undefined) {
      this.maxRequests = serverLimit;
    }

    const remainingRaw = headers.get('X-RateLimit-Remaining');
    if (remainingRaw !== null && remainingRaw.trim() === '0') {
      const resetRaw = headers.get('X-RateLimit-Reset');
      if (resetRaw !== null) {
        const resetSec = Number(resetRaw.trim());
        if (Number.isFinite(resetSec) && resetSec > 0) {
          const now = this.nowMs();
          const rawWaitMs = Math.ceil(resetSec * 1000) - now;
          if (rawWaitMs > 0) {
            const clampedWaitMs = Math.min(rawWaitMs, MAX_RETRY_AFTER_MS);
            this.blockedUntilMs = Math.max(this.blockedUntilMs, now + clampedWaitMs);
          }
        }
      }
    }
  }

  acquire(
    priority: PubgRequestPriority = 'shared_background',
    channelId?: string,
  ): Promise<void> {
    const lane = this.getLane(normalizePriority(priority));
    const normalizedChannelId = channelId?.trim() || DEFAULT_CHANNEL_ID;
    return new Promise<void>((resolve, reject) => {
      const waiter: RateLimitWaiter = { resolve, reject };
      enqueueToLane(lane, normalizedChannelId, waiter);
      this.schedulePump();
    });
  }

  private getLane(priority: NormalizedPubgPriority): ChannelRoundRobinLane {
    if (priority === 'interactive') {
      return this.interactiveLane;
    }
    if (priority === 'byok_or_boost') {
      return this.boostLane;
    }
    return this.backgroundLane;
  }

  private hasPendingWaiters(): boolean {
    return (
      this.interactiveLane.size > 0 ||
      this.boostLane.size > 0 ||
      this.backgroundLane.size > 0
    );
  }

  private schedulePump(): void {
    if (this.pumping || this.pumpScheduled) {
      return;
    }
    this.pumpScheduled = true;
    queueMicrotask(() => {
      this.pumpScheduled = false;
      void this.pump();
    });
  }

  private dequeueNext(): RateLimitWaiter | undefined {
    return (
      dequeueFromLane(this.interactiveLane) ??
      dequeueFromLane(this.boostLane) ??
      dequeueFromLane(this.backgroundLane)
    );
  }

  private async waitForSlot(): Promise<void> {
    while (true) {
      const now = this.nowMs();
      pruneExpiredTimestamps(this.timestamps, now, this.windowMs);
      pruneExpiredTimestamps(this.recent1mTimestamps, now, PLAYERS_RATE_LIMIT_WINDOW_MS);
      const blockedWaitMs =
        this.blockedUntilMs > now
          ? Math.min(this.blockedUntilMs - now, MAX_RETRY_AFTER_MS)
          : 0;
      const windowWaitMs =
        this.timestamps.length >= this.maxRequests
          ? Math.max(
              1,
              this.timestamps[this.timestamps.length - this.maxRequests]! + this.windowMs - now,
            )
          : 0;
      const waitMs = Math.max(blockedWaitMs, windowWaitMs);
      if (waitMs === 0) {
        this.timestamps.push(now);
        this.recent1mTimestamps.push(now);
        return;
      }
      await this.sleepMs(waitMs);
    }
  }

  private async pump(): Promise<void> {
    if (this.pumping) {
      return;
    }
    this.pumping = true;
    try {
      while (this.hasPendingWaiters()) {
        try {
          await this.waitForSlot();
        } catch (err) {
          const waiter = this.dequeueNext();
          waiter?.reject(err);
          continue;
        }
        const waiter = this.dequeueNext();
        if (waiter) {
          waiter.resolve();
        } else {
          this.timestamps.pop();
          this.recent1mTimestamps.pop();
        }
      }
    } finally {
      this.pumping = false;
      if (this.hasPendingWaiters()) {
        this.schedulePump();
      }
    }
  }
}

interface JsonApiRef {
  type?: string;
  id?: string;
}

interface RawPlayerItem {
  id?: string;
  attributes?: {
    name?: string;
    shardId?: string;
  };
  relationships?: {
    matches?: {
      data?: JsonApiRef[];
    };
  };
}

interface RawPlayersResponse {
  data?: RawPlayerItem[];
}

interface RawIncludedItem {
  type?: string;
  id?: string;
  attributes?: Record<string, unknown>;
  relationships?: Record<string, { data?: JsonApiRef[] | JsonApiRef | null }>;
}

interface RawMatchResponse {
  data?: {
    id?: string;
    attributes?: Record<string, unknown>;
    relationships?: Record<string, { data?: JsonApiRef[] | JsonApiRef | null }>;
  };
  included?: RawIncludedItem[];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function asBoolean(value: unknown): boolean {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    return value.toLowerCase() === 'true';
  }
  return false;
}

function deduplicateClean(items: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of items) {
    const trimmed = raw.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function parseRetryAfterMs(headerValue: string | null, nowMs: () => number): number | null {
  if (!headerValue) {
    return null;
  }
  const trimmed = headerValue.trim();
  if (!trimmed) {
    return null;
  }

  const numericSeconds = Number(trimmed);
  if (Number.isFinite(numericSeconds) && numericSeconds >= 0) {
    return Math.min(Math.ceil(numericSeconds * 1000), MAX_RETRY_AFTER_MS);
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const delta = Math.max(0, parsedDate - nowMs());
    return Math.min(delta, MAX_RETRY_AFTER_MS);
  }

  return null;
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

function extractRefIds(
  relationships: Record<string, { data?: JsonApiRef[] | JsonApiRef | null }> | undefined,
  key: string,
): string[] {
  const data = relationships?.[key]?.data;
  if (!Array.isArray(data)) {
    return [];
  }
  const ids: string[] = [];
  for (const entry of data) {
    if (typeof entry?.id === 'string' && entry.id.length > 0) {
      ids.push(entry.id);
    }
  }
  return ids;
}

function isTimeoutOrAbortError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    ((err as { name?: unknown }).name === 'TimeoutError' ||
      (err as { name?: unknown }).name === 'AbortError')
  );
}

export class PubgClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: PubgFetchImpl;
  private readonly nowMs: () => number;
  private readonly sleepMs: (ms: number) => Promise<void>;
  private readonly requestTimeoutMs: number;
  private readonly telemetryTimeoutMs: number;
  private readonly dispatcher?: Dispatcher;
  private readonly ownsDispatcher: boolean;
  private readonly playersRateLimiter: PubgRateLimiterLike;
  private readonly defaultChannelId?: string;
  private readonly defaultPriority?: PubgRequestPriority;

  constructor(options: PubgClientOptions) {
    const maxReq =
      options.rateLimitRpm ??
      options.maxPlayersRequestsPerMin ??
      DEFAULT_MAX_PLAYERS_REQUESTS_PER_MIN;
    if (!Number.isFinite(maxReq) || maxReq < 1) {
      throw new RangeError(`maxPlayersRequestsPerMin must be >= 1, got ${maxReq}`);
    }

    const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    if (!Number.isFinite(requestTimeoutMs) || requestTimeoutMs < 1) {
      throw new RangeError(`requestTimeoutMs must be >= 1, got ${requestTimeoutMs}`);
    }

    const telemetryTimeoutMs = options.telemetryTimeoutMs ?? DEFAULT_TELEMETRY_TIMEOUT_MS;
    if (!Number.isFinite(telemetryTimeoutMs) || telemetryTimeoutMs < 1) {
      throw new RangeError(`telemetryTimeoutMs must be >= 1, got ${telemetryTimeoutMs}`);
    }

    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? undiciFetch;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.sleepMs =
      options.sleepMs ??
      ((ms: number) =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, ms);
        }));
    this.requestTimeoutMs = requestTimeoutMs;
    this.telemetryTimeoutMs = telemetryTimeoutMs;
    this.defaultChannelId = options.defaultChannelId?.trim() || undefined;
    this.defaultPriority = options.defaultPriority;

    if (options.dispatcher) {
      // External dispatcher is owned by the caller (e.g. PubgKeyPool) and must not be closed here
      this.dispatcher = options.dispatcher;
      this.ownsDispatcher = false;
    } else if (options.proxyUrl && options.proxyUrl.trim().length > 0) {
      this.dispatcher = new ProxyAgent(options.proxyUrl.trim());
      this.ownsDispatcher = true;
    } else {
      this.dispatcher = undefined;
      this.ownsDispatcher = false;
    }

    this.playersRateLimiter =
      options.playersRateLimiter ??
      new PrioritySlidingWindowRateLimiter(
        maxReq,
        PLAYERS_RATE_LIMIT_WINDOW_MS,
        this.nowMs,
        this.sleepMs,
      );
  }

  async close(): Promise<void> {
    if (this.ownsDispatcher && this.dispatcher) {
      await this.dispatcher.close();
    }
  }

  async fetchPlayersByNames(
    platform: PubgPlatform,
    names: string[],
    options?: PubgPlayersRequestOptions,
  ): Promise<PubgPlayerSummary[]> {
    return this.fetchPlayersBatch(
      platform,
      'playerNames',
      names,
      options?.priority,
      options?.channelId,
    );
  }

  async fetchPlayersByIds(
    platform: PubgPlatform,
    accountIds: string[],
    options?: PubgPlayersRequestOptions,
  ): Promise<PubgPlayerSummary[]> {
    return this.fetchPlayersBatch(
      platform,
      'playerIds',
      accountIds,
      options?.priority,
      options?.channelId,
    );
  }

  async fetchMatch(platform: PubgPlatform, matchId: string): Promise<PubgMatchDetail> {
    const url = `${this.baseUrl}/shards/${encodeURIComponent(platform)}/matches/${encodeURIComponent(matchId)}`;
    const raw = await this.requestJsonWithRetry<RawMatchResponse>(url, {
      rateLimited: false,
      headers: this.buildPubgApiHeaders(),
      timeoutMs: this.requestTimeoutMs,
    });

    return this.parseMatchDetail(raw, platform, matchId);
  }

  async openTelemetryStream(telemetryUrl: string): Promise<ReadableStream<Uint8Array>> {
    const response = await this.requestWithRetry(telemetryUrl, {
      rateLimited: false,
      headers: {
        'Accept-Encoding': 'gzip',
      },
      timeoutMs: this.telemetryTimeoutMs,
    });

    if (!response.body) {
      throw new PubgApiError(
        `PUBG telemetry response returned empty body for ${telemetryUrl}`,
        response.status,
        telemetryUrl,
      );
    }

    // Node's global ReadableStream and node:stream/web ReadableStream are identical at runtime
    return response.body as ReadableStream<Uint8Array>;
  }

  async verifyApiKey(timeoutMs = DEFAULT_VERIFY_KEY_TIMEOUT_MS): Promise<PubgVerifyApiKeyResult> {
    const url = `${this.baseUrl}/shards/steam/players?filter[playerNames]=__kook_key_probe__`;
    const effectiveTimeoutMs =
      Number.isFinite(timeoutMs) && timeoutMs >= 1 ? timeoutMs : DEFAULT_VERIFY_KEY_TIMEOUT_MS;

    const init: PubgFetchInit = {
      method: 'GET',
      headers: this.buildPubgApiHeaders(),
      signal: AbortSignal.timeout(effectiveTimeoutMs),
    };
    if (this.dispatcher) {
      init.dispatcher = this.dispatcher;
    }

    try {
      const response = await this.fetchImpl(url, init);
      const rateLimitRpm = parsePositiveIntHeader(response.headers.get('X-RateLimit-Limit'));
      if (response.status === 200 || response.status === 404 || response.status === 429) {
        this.playersRateLimiter.syncFromHeaders?.(toHeaders(response.headers));
      }
      await response.body?.cancel().catch(() => {});

      if (response.status === 200 || response.status === 404 || response.status === 429) {
        return {
          ok: true,
          status: response.status,
          ...(rateLimitRpm !== undefined ? { rateLimitRpm } : {}),
        };
      }

      if (response.status === 401 || response.status === 403) {
        return {
          ok: false,
          status: response.status,
          error: 'PUBG API Key 无效或无权限',
        };
      }

      return {
        ok: false,
        status: response.status,
        error: `HTTP ${response.status}`,
      };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const sanitized = this.sanitizeSecretFromMessage(detail);
      return {
        ok: false,
        error: sanitized || 'network error',
      };
    }
  }

  async checkApiStatus(timeoutMs = DEFAULT_STATUS_TIMEOUT_MS): Promise<PubgApiHealthResult> {
    const url = `${this.baseUrl}/status`;
    const effectiveTimeoutMs =
      Number.isFinite(timeoutMs) && timeoutMs >= 1 ? timeoutMs : DEFAULT_STATUS_TIMEOUT_MS;
    const proxyEnabled = this.dispatcher !== undefined;
    const startedAt = this.nowMs();

    const init: PubgFetchInit = {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.api+json',
      },
      signal: AbortSignal.timeout(effectiveTimeoutMs),
    };
    if (this.dispatcher) {
      init.dispatcher = this.dispatcher;
    }

    try {
      const response = await this.fetchImpl(url, init);
      const latencyMs = Math.max(0, Math.round(this.nowMs() - startedAt));
      await response.body?.cancel().catch(() => {});

      if (response.ok) {
        return {
          ok: true,
          latencyMs,
          httpStatus: response.status,
          proxyEnabled,
        };
      }

      return {
        ok: false,
        latencyMs,
        httpStatus: response.status,
        proxyEnabled,
        error: `HTTP ${response.status}`,
      };
    } catch (err) {
      const latencyMs = Math.max(0, Math.round(this.nowMs() - startedAt));
      const detail = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        latencyMs,
        proxyEnabled,
        error: detail || 'network error',
      };
    }
  }

  private sanitizeSecretFromMessage(message: string): string {
    let result = message;
    if (this.apiKey.length > 0) {
      result = result.replaceAll(this.apiKey, '[REDACTED]');
    }
    return redactSecretTokens(result);
  }

  private buildPubgApiHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: 'application/vnd.api+json',
    };
  }

  private async fetchPlayersBatch(
    platform: PubgPlatform,
    filterKey: 'playerNames' | 'playerIds',
    values: string[],
    priority?: PubgRequestPriority,
    channelId?: string,
  ): Promise<PubgPlayerSummary[]> {
    const cleaned = deduplicateClean(values);
    if (cleaned.length === 0) {
      return [];
    }

    const chunks = chunkArray(cleaned, PLAYERS_MAX_BATCH_SIZE);
    const summaries: PubgPlayerSummary[] = [];

    for (const chunk of chunks) {
      const encoded = chunk.map((v) => encodeURIComponent(v)).join(',');
      const url = `${this.baseUrl}/shards/${encodeURIComponent(platform)}/players?filter[${filterKey}]=${encoded}`;

      const payload = await this.requestJsonWithRetry<RawPlayersResponse>(url, {
        rateLimited: true,
        priority,
        channelId,
        headers: this.buildPubgApiHeaders(),
        timeoutMs: this.requestTimeoutMs,
      });

      const items = Array.isArray(payload.data) ? payload.data : [];

      for (const item of items) {
        const accountId = asString(item.id);
        const name = asString(item.attributes?.name);
        if (!accountId) {
          continue;
        }
        const matchRefs = item.relationships?.matches?.data ?? [];
        const matchIds = matchRefs
          .map((ref) => asString(ref?.id))
          .filter((id) => id.length > 0);

        summaries.push({
          accountId,
          name,
          platform,
          matchIds,
        });
      }
    }

    return summaries;
  }

  private async requestJsonWithRetry<T>(
    url: string,
    options: {
      rateLimited: boolean;
      priority?: PubgRequestPriority;
      channelId?: string;
      headers: Record<string, string>;
      timeoutMs: number;
    },
  ): Promise<T> {
    return this.executeWithRetry(url, options, async (response) => (await response.json()) as T);
  }

  private async requestWithRetry(
    url: string,
    options: {
      rateLimited: boolean;
      priority?: PubgRequestPriority;
      channelId?: string;
      headers: Record<string, string>;
      timeoutMs: number;
    },
  ): Promise<PubgResponseLike> {
    return this.executeWithRetry(url, options, async (response) => response);
  }

  private async executeWithRetry<T>(
    url: string,
    options: {
      rateLimited: boolean;
      priority?: PubgRequestPriority;
      channelId?: string;
      headers: Record<string, string>;
      timeoutMs: number;
    },
    consumeResponse: (response: PubgResponseLike) => Promise<T>,
  ): Promise<T> {
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      if (options.rateLimited) {
        await this.playersRateLimiter.acquire(
          options.priority ?? this.defaultPriority,
          options.channelId ?? this.defaultChannelId,
        );
      }

      const init: PubgFetchInit = {
        method: 'GET',
        headers: options.headers,
        signal: AbortSignal.timeout(options.timeoutMs),
      };
      if (this.dispatcher) {
        init.dispatcher = this.dispatcher;
      }

      let response: PubgResponseLike;
      try {
        response = await this.fetchImpl(url, init);
      } catch (err) {
        if (attempt < MAX_RETRIES) {
          await this.sleepMs(BASE_BACKOFF_MS * 2 ** attempt);
          continue;
        }
        throw err;
      }

      if (response.ok) {
        if (options.rateLimited) {
          this.playersRateLimiter.syncFromHeaders?.(toHeaders(response.headers));
        }
        try {
          return await consumeResponse(response);
        } catch (err) {
          if (isTimeoutOrAbortError(err) && attempt < MAX_RETRIES) {
            await this.sleepMs(BASE_BACKOFF_MS * 2 ** attempt);
            continue;
          }
          throw err;
        }
      }

      if (response.status === 404) {
        if (options.rateLimited) {
          this.playersRateLimiter.syncFromHeaders?.(toHeaders(response.headers));
        }
        const body = await response.text().catch(() => '');
        throw new PubgNotFoundError(
          `PUBG resource not found (404) for ${url}${body ? `: ${body.slice(0, 200)}` : ''}`,
          url,
        );
      }

      if (response.status === 429) {
        this.playersRateLimiter.record429?.();
        if (options.rateLimited) {
          this.playersRateLimiter.syncFromHeaders?.(toHeaders(response.headers));
        }
      } else if (response.status === 401 || response.status === 403) {
        this.playersRateLimiter.recordAuthError?.();
      }

      if (isRetryableStatus(response.status) && attempt < MAX_RETRIES) {
        const retryAfterMs =
          response.status === 429
            ? parseRetryAfterMs(response.headers.get('Retry-After'), this.nowMs)
            : null;
        await response.body?.cancel().catch(() => {});
        const delayMs = retryAfterMs ?? BASE_BACKOFF_MS * 2 ** attempt;
        await this.sleepMs(delayMs);
        continue;
      }

      const body = await response.text().catch(() => '');
      throw new PubgApiError(
        `PUBG API request failed with HTTP ${response.status} for ${url}${body ? `: ${body.slice(0, 200)}` : ''}`,
        response.status,
        url,
        body || undefined,
      );
    }

    // Unreachable because loop either returns or throws on final attempt
    throw new PubgApiError(`PUBG API request failed after retries for ${url}`, 500, url);
  }

  private parseMatchDetail(
    raw: RawMatchResponse,
    platform: PubgPlatform,
    requestedMatchId: string,
  ): PubgMatchDetail {
    const data = raw.data ?? {};
    const attrs = asRecord(data.attributes);
    const included = Array.isArray(raw.included) ? raw.included : [];

    const participantById = new Map<string, PubgParticipant>();
    const rawRosterById = new Map<string, RawIncludedItem>();
    const assetById = new Map<string, RawIncludedItem>();
    const allAssets: RawIncludedItem[] = [];

    for (const item of included) {
      const id = asString(item.id);
      if (!id) {
        continue;
      }
      if (item.type === 'participant') {
        const stats = asRecord(asRecord(item.attributes).stats);
        participantById.set(id, {
          accountId: asString(stats.playerId),
          name: asString(stats.name),
          kills: asNumber(stats.kills),
          assists: asNumber(stats.assists),
          dbnos: asNumber(stats.DBNOs ?? stats.dbnos),
          damageDealt: asNumber(stats.damageDealt),
          revives: asNumber(stats.revives),
          survivalTimeSec: asNumber(stats.timeSurvived),
          headshotKills: asNumber(stats.headshotKills),
          longestKill: asNumber(stats.longestKill),
          winPlace: asNumber(stats.winPlace),
          heals: asNumber(stats.heals),
          boosts: asNumber(stats.boosts),
          deathType: asString(stats.deathType),
          weaponsAcquired: asNumber(stats.weaponsAcquired),
          walkDistance: asNumber(stats.walkDistance),
          rideDistance: asNumber(stats.rideDistance),
          swimDistance: asNumber(stats.swimDistance),
          roadKills: asNumber(stats.roadKills),
          vehicleDestroys: asNumber(stats.vehicleDestroys),
        });
      } else if (item.type === 'roster') {
        rawRosterById.set(id, item);
      } else if (item.type === 'asset') {
        assetById.set(id, item);
        allAssets.push(item);
      }
    }

    const referencedRosterIds = extractRefIds(data.relationships, 'rosters');
    const orderedRawRosters: RawIncludedItem[] = [];
    if (referencedRosterIds.length > 0) {
      for (const rosterId of referencedRosterIds) {
        const rosterItem = rawRosterById.get(rosterId);
        if (rosterItem) {
          orderedRawRosters.push(rosterItem);
        }
      }
    }
    if (orderedRawRosters.length === 0) {
      orderedRawRosters.push(...rawRosterById.values());
    }

    const rosters: PubgRoster[] = orderedRawRosters.map((rosterItem) => {
      const rosterAttrs = asRecord(rosterItem.attributes);
      const rosterStats = asRecord(rosterAttrs.stats);
      const rank = asNumber(rosterStats.rank);
      const teamId = asNumber(rosterStats.teamId);
      const won = asBoolean(rosterAttrs.won);

      const participantIds = extractRefIds(rosterItem.relationships, 'participants');
      const participants: PubgParticipant[] = [];
      for (const pid of participantIds) {
        const participant = participantById.get(pid);
        if (participant) {
          participants.push(
            participant.winPlace === 0 && rank > 0
              ? { ...participant, winPlace: rank }
              : participant,
          );
        }
      }

      return {
        rosterId: asString(rosterItem.id),
        rank,
        teamId,
        won,
        participants,
      };
    });

    const telemetryUrl = this.extractTelemetryUrl(data.relationships, assetById, allAssets);

    return {
      matchId: asString(data.id, requestedMatchId),
      platform,
      mapName: asString(attrs.mapName),
      gameMode: asString(attrs.gameMode),
      matchType: asString(attrs.matchType),
      isCustomMatch: asBoolean(attrs.isCustomMatch),
      createdAt: asString(attrs.createdAt),
      durationSec: asNumber(attrs.duration),
      telemetryUrl,
      rosters,
    };
  }

  private extractTelemetryUrl(
    relationships: Record<string, { data?: JsonApiRef[] | JsonApiRef | null }> | undefined,
    assetById: Map<string, RawIncludedItem>,
    allAssets: RawIncludedItem[],
  ): string | null {
    const getUrlFromAsset = (item: RawIncludedItem | undefined): string | null => {
      if (!item) {
        return null;
      }
      const attrs = asRecord(item.attributes);
      const url = asString(attrs.URL) || asString(attrs.url);
      return url.length > 0 ? url : null;
    };

    const referencedAssetIds = extractRefIds(relationships, 'assets');
    const referencedAssets = referencedAssetIds
      .map((id) => assetById.get(id))
      .filter((item): item is RawIncludedItem => item !== undefined);

    for (const candidateList of [referencedAssets, allAssets]) {
      const namedTelemetry = candidateList.find(
        (asset) => asString(asRecord(asset.attributes).name).toLowerCase() === 'telemetry',
      );
      const namedUrl = getUrlFromAsset(namedTelemetry);
      if (namedUrl) {
        return namedUrl;
      }

      for (const asset of candidateList) {
        const url = getUrlFromAsset(asset);
        if (url) {
          return url;
        }
      }
    }

    return null;
  }
}
