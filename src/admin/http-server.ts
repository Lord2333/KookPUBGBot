import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  timingSafeEqualPrefix,
  verifyAdminSecret,
  type AdminApiFileConfig,
} from './admin-config.js';
import { redactText, type ApiErrorCode } from './dto-mappers.js';
import {
  computeBodySha256,
  IdempotencyCache,
  validateIdempotencyKey,
} from './idempotency.js';
import { AdminApiError, AdminApiRouter, type AdminApiDeps } from './routes.js';

export const ADMIN_API_MAX_BODY_BYTES = 262_144; // 256 KiB
export const DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS = 15 * 60_000;
export const DEFAULT_AUTH_MAX_FAILURES = 10;
export const DEFAULT_MAX_TRACKED_IPS = 2000;

const API_V1_PREFIX = '/api/v1/';
const BEARER_HEADER_RE = /^Bearer\s+(\S+)$/i;
const MUTATING_METHODS = new Set(['POST', 'PATCH', 'DELETE']);

export interface AuthRateLimiterOptions {
  windowMs?: number;
  maxFailures?: number;
  maxTrackedIps?: number;
  nowMs?: () => number;
}

export interface AuthRateLimitCheckResult {
  blocked: boolean;
  retryAfterSec: number;
  count: number;
}

export interface AuthRateLimitFailureResult extends AuthRateLimitCheckResult {
  justTriggered: boolean;
}

/**
 * Bounded per-IP sliding-window anti-brute-force limiter.
 * Enforces a hard `maxTrackedIps` cap (default 2000) evicting expired then oldest entries
 * to prevent memory growth under distributed random-IP scanning.
 */
export class AuthRateLimiter {
  private readonly windowMs: number;
  private readonly maxFailures: number;
  private readonly maxTrackedIps: number;
  private readonly nowMs: () => number;
  private readonly entries = new Map<string, number[]>();

  constructor(options: AuthRateLimiterOptions = {}) {
    this.windowMs = Math.max(1000, options.windowMs ?? DEFAULT_AUTH_RATE_LIMIT_WINDOW_MS);
    this.maxFailures = Math.max(1, Math.floor(options.maxFailures ?? DEFAULT_AUTH_MAX_FAILURES));
    this.maxTrackedIps = Math.max(1, Math.floor(options.maxTrackedIps ?? DEFAULT_MAX_TRACKED_IPS));
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  get trackedIpCount(): number {
    return this.entries.size;
  }

  check(ip: string): AuthRateLimitCheckResult {
    const now = this.nowMs();
    const list = this.pruneEntry(ip, now);
    if (!list || list.length < this.maxFailures) {
      return { blocked: false, retryAfterSec: 0, count: list?.length ?? 0 };
    }
    const oldest = list[0]!;
    const retryAfterSec = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
    return { blocked: true, retryAfterSec, count: list.length };
  }

  recordFailure(ip: string): AuthRateLimitFailureResult {
    const now = this.nowMs();
    const existing = this.pruneEntry(ip, now);
    const prevCount = existing?.length ?? 0;

    let list: number[];
    if (existing) {
      list = existing;
      // Move IP to MRU position.
      this.entries.delete(ip);
    } else {
      if (this.entries.size >= this.maxTrackedIps) {
        this.pruneAllExpired(now);
      }
      while (this.entries.size >= this.maxTrackedIps) {
        const oldestIp = this.entries.keys().next().value;
        if (oldestIp === undefined) {
          break;
        }
        this.entries.delete(oldestIp);
      }
      list = [];
    }

    list.push(now);
    this.entries.set(ip, list);

    const blocked = list.length >= this.maxFailures;
    const justTriggered = blocked && prevCount < this.maxFailures;
    const retryAfterSec = blocked
      ? Math.max(1, Math.ceil((list[0]! + this.windowMs - now) / 1000))
      : 0;
    return { blocked, justTriggered, retryAfterSec, count: list.length };
  }

  clear(ip: string): void {
    this.entries.delete(ip);
  }

  private pruneEntry(ip: string, now: number): number[] | undefined {
    const list = this.entries.get(ip);
    if (!list) {
      return undefined;
    }
    const cutoff = now - this.windowMs;
    while (list.length > 0 && list[0]! <= cutoff) {
      list.shift();
    }
    if (list.length === 0) {
      this.entries.delete(ip);
      return undefined;
    }
    return list;
  }

  private pruneAllExpired(now: number): void {
    const cutoff = now - this.windowMs;
    for (const [ip, list] of this.entries) {
      while (list.length > 0 && list[0]! <= cutoff) {
        list.shift();
      }
      if (list.length === 0) {
        this.entries.delete(ip);
      }
    }
  }
}

export interface AdminHttpServerOptions {
  config: AdminApiFileConfig | null;
  deps: AdminApiDeps;
  logger?: {
    info?: (obj: Record<string, unknown>, msg?: string) => void;
    warn?: (obj: Record<string, unknown>, msg?: string) => void;
    error?: (obj: Record<string, unknown>, msg?: string) => void;
  };
  authRateLimitWindowMs?: number;
  authMaxFailures?: number;
  maxTrackedIps?: number;
  idempotencyTtlMs?: number;
  idempotencyMaxEntries?: number;
  nowMs?: () => number;
}

class BodyTooLargeError extends Error {
  constructor() {
    super('Request body exceeds 256 KiB limit');
    this.name = 'BodyTooLargeError';
  }
}

function sendStealth404(res: ServerResponse): void {
  // Prefix-first stealth 404: strictly emit ONLY Content-Type: text/plain; charset=utf-8.
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not Found');
}

function applySecurityAndCorsHeaders(
  req: IncomingMessage,
  res: ServerResponse,
  config: AdminApiFileConfig,
  requestId: string,
): { originAllowed: boolean } {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Request-Id', requestId);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Idempotency-Key');
  res.setHeader('Access-Control-Expose-Headers', 'X-Request-Id, Retry-After');
  res.setHeader('Access-Control-Max-Age', '600');

  if (config.corsOrigins.includes('*')) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    return { originAllowed: true };
  }

  // Exact allowlist mode always emits Vary: Origin (never sets Allow-Credentials).
  res.setHeader('Vary', 'Origin');
  const originHeader = req.headers.origin;
  if (typeof originHeader === 'string' && config.corsOrigins.includes(originHeader)) {
    res.setHeader('Access-Control-Allow-Origin', originHeader);
    return { originAllowed: true };
  }
  return { originAllowed: false };
}

function extractClientIp(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const cfIp = req.headers['cf-connecting-ip'];
    if (typeof cfIp === 'string' && cfIp.trim().length > 0) {
      return cfIp.trim();
    }
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim().length > 0) {
      const first = xff.split(',')[0]?.trim();
      if (first) {
        return first;
      }
    }
  }
  return req.socket.remoteAddress ?? 'unknown';
}

function extractBearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string') {
    return null;
  }
  const match = BEARER_HEADER_RE.exec(header.trim());
  return match ? match[1]! : null;
}

async function readBodyWithLimit(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const contentLengthHeader = req.headers['content-length'];
  if (typeof contentLengthHeader === 'string') {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      throw new BodyTooLargeError();
    }
  }

  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) {
        return;
      }
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        cleanup();
        req.resume();
        reject(new BodyTooLargeError());
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    };

    const onError = (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

function serializeError(
  code: ApiErrorCode,
  message: string,
  requestId: string,
  details?: Record<string, unknown>,
): string {
  return JSON.stringify({
    ok: false,
    error: {
      code,
      message,
      ...(details !== undefined ? { details } : {}),
    },
    requestId,
  });
}

function serializeSuccess(data: unknown, requestId: string, meta?: unknown): string {
  return JSON.stringify({
    ok: true,
    data,
    ...(meta !== undefined ? { meta } : {}),
    requestId,
  });
}

/**
 * Zero-dependency native `node:http` Admin API v1 server enforcing the strict
 * 5-step request pipeline:
 * 1. Prefix-first stealth 404 (timingSafeEqual)
 * 2. CORS + PNA preflight (only after prefix match)
 * 3. Bounded IP anti-brute-force limiter + Bearer scrypt authentication
 * 4. 256 KiB request body hard cap + Idempotency-Key LRU replay/conflict
 * 5. Route dispatch + unified JSON envelope + redacted error handling
 */
export class AdminHttpServer {
  private config: AdminApiFileConfig | null;
  private readonly deps: AdminApiDeps;
  private readonly router: AdminApiRouter;
  private readonly rateLimiter: AuthRateLimiter;
  private readonly idempotencyCache: IdempotencyCache;
  private readonly logger?: AdminHttpServerOptions['logger'];
  private readonly nowMs: () => number;

  private server: Server | null = null;
  private lifecycleChain: Promise<void> = Promise.resolve();

  constructor(options: AdminHttpServerOptions) {
    this.config = options.config;
    this.deps = options.deps;
    this.router = new AdminApiRouter(options.deps);
    this.logger = options.logger;
    this.nowMs = options.nowMs ?? options.deps.nowMs ?? (() => Date.now());
    this.rateLimiter = new AuthRateLimiter({
      windowMs: options.authRateLimitWindowMs,
      maxFailures: options.authMaxFailures,
      maxTrackedIps: options.maxTrackedIps,
      nowMs: this.nowMs,
    });
    this.idempotencyCache = new IdempotencyCache({
      ttlMs: options.idempotencyTtlMs,
      maxEntries: options.idempotencyMaxEntries,
      nowMs: this.nowMs,
    });
  }

  getAddress(): AddressInfo | null {
    const addr = this.server?.address();
    if (!addr || typeof addr === 'string') {
      return null;
    }
    return addr;
  }

  isListening(): boolean {
    return this.server !== null && this.server.listening;
  }

  async start(): Promise<void> {
    await this.enqueueLifecycle(async () => {
      if (!this.config || !this.config.enabled) {
        return;
      }
      if (this.server && this.server.listening) {
        return;
      }
      await this.listen(this.config.host, this.config.port);
    });
  }

  async stop(): Promise<void> {
    await this.enqueueLifecycle(async () => {
      await this.closeServer();
    });
  }

  /**
   * Hot-reloads Admin API configuration:
   * - `enabled: false` / `null` -> closes listener and frees port
   * - `pathPrefix` / `secretHash` / `corsOrigins` / `trustProxy` only -> zero-downtime in-memory swap
   * - `host` / `port` change -> safely restarts listener on the new binding
   */
  async applyConfig(nextConfig: AdminApiFileConfig | null): Promise<void> {
    await this.enqueueLifecycle(async () => {
      const prev = this.config;
      this.config = nextConfig;

      if (!nextConfig || !nextConfig.enabled) {
        await this.closeServer();
        return;
      }

      if (!this.server || !this.server.listening) {
        await this.listen(nextConfig.host, nextConfig.port);
        return;
      }

      const bindingChanged =
        !prev || prev.host !== nextConfig.host || prev.port !== nextConfig.port;
      if (bindingChanged) {
        await this.closeServer();
        await this.listen(nextConfig.host, nextConfig.port);
      }
    });
  }

  private enqueueLifecycle(task: () => Promise<void>): Promise<void> {
    const next = this.lifecycleChain.then(task, task);
    this.lifecycleChain = next.catch(() => {});
    return next;
  }

  private async listen(host: string, port: number): Promise<void> {
    const server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    server.requestTimeout = 30_000;
    server.headersTimeout = 15_000;

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, host);
    });

    this.server = server;
    const addr = this.getAddress();
    this.logger?.info?.(
      { host, port: addr?.port ?? port },
      'Admin API HTTP server started',
    );
  }

  private async closeServer(): Promise<void> {
    const current = this.server;
    this.server = null;
    if (!current) {
      return;
    }
    current.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      current.close(() => resolve());
    });
    this.logger?.info?.({}, 'Admin API HTTP server stopped');
  }

  private sendJson(res: ServerResponse, statusCode: number, bodyJson: string): void {
    res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(bodyJson);
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const config = this.config;
    if (!config || !config.enabled) {
      sendStealth404(res);
      return;
    }

    // ---- Step 1: Prefix-First Stealth 404 ----
    const rawUrl = req.url ?? '';
    const qIdx = rawUrl.indexOf('?');
    const rawPathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
    const rawQuery = qIdx >= 0 ? rawUrl.slice(qIdx + 1) : '';

    if (!rawPathname.startsWith('/')) {
      sendStealth404(res);
      return;
    }
    const secondSlash = rawPathname.indexOf('/', 1);
    if (secondSlash === -1) {
      sendStealth404(res);
      return;
    }
    const candidatePrefix = rawPathname.slice(1, secondSlash);
    const restPath = rawPathname.slice(secondSlash);

    if (
      !timingSafeEqualPrefix(candidatePrefix, config.pathPrefix) ||
      !restPath.startsWith(API_V1_PREFIX) ||
      restPath.includes('..')
    ) {
      sendStealth404(res);
      return;
    }

    // ---- Step 2: CORS + PNA Preflight (only after prefix match) ----
    const requestId = `req_${randomBytes(8).toString('hex')}`;
    const { originAllowed } = applySecurityAndCorsHeaders(req, res, config, requestId);
    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'OPTIONS') {
      const pnaHeader = req.headers['access-control-request-private-network'];
      if (typeof pnaHeader === 'string' && pnaHeader.toLowerCase() === 'true' && originAllowed) {
        res.setHeader('Access-Control-Allow-Private-Network', 'true');
      }
      res.writeHead(204);
      res.end();
      return;
    }

    // ---- Step 3: IP Anti-Brute-Force Limiter + Bearer scrypt Auth ----
    const clientIp = extractClientIp(req, config.trustProxy);
    const limitState = this.rateLimiter.check(clientIp);
    if (limitState.blocked) {
      res.setHeader('Retry-After', String(limitState.retryAfterSec));
      this.sendJson(
        res,
        429,
        serializeError(
          'RATE_LIMITED',
          'Too many failed authentication attempts; retry later',
          requestId,
          { retryAfterSec: limitState.retryAfterSec },
        ),
      );
      return;
    }

    // Strictly read Authorization: Bearer ONLY — never inspect query string (?token=/?secret=/?key=).
    const token = extractBearerToken(req);
    const authorized =
      token !== null && verifyAdminSecret(token, config.secretSalt, config.secretHash);

    if (!authorized) {
      const failState = this.rateLimiter.recordFailure(clientIp);
      if (failState.blocked) {
        if (failState.justTriggered) {
          try {
            this.deps.auditLogStore.append({
              source: 'system_security',
              actor: 'system',
              action: 'security.admin_auth_rate_limited',
              targetType: 'system',
              targetId: null,
              payloadSummary: {
                failedCount: failState.count,
                retryAfterSec: failState.retryAfterSec,
              },
              ip: clientIp,
              result: 'failed',
              errorMessage: 'Admin API IP rate limit triggered after consecutive auth failures',
              createdAt: new Date(this.nowMs()).toISOString(),
            });
          } catch {
            // Never fail HTTP response if audit logging throws.
          }
        }
        res.setHeader('Retry-After', String(failState.retryAfterSec));
        this.sendJson(
          res,
          429,
          serializeError(
            'RATE_LIMITED',
            'Too many failed authentication attempts; retry later',
            requestId,
            { retryAfterSec: failState.retryAfterSec },
          ),
        );
        return;
      }

      this.sendJson(
        res,
        401,
        serializeError('UNAUTHORIZED', 'Missing or invalid Bearer secret', requestId),
      );
      return;
    }

    this.rateLimiter.clear(clientIp);

    // ---- Step 4: 256 KiB Body Limit + Idempotency-Key Check ----
    const apiPath = restPath.slice('/api/v1'.length);
    let rawBody: Buffer;
    try {
      rawBody = await readBodyWithLimit(req, ADMIN_API_MAX_BODY_BYTES);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        this.sendJson(
          res,
          413,
          serializeError('INVALID_PARAMS', err.message, requestId),
        );
        return;
      }
      this.sendJson(
        res,
        400,
        serializeError('INVALID_PARAMS', 'Failed to read request body', requestId),
      );
      return;
    }

    let parsedBody: unknown = undefined;
    if (rawBody.length > 0) {
      try {
        parsedBody = JSON.parse(rawBody.toString('utf8'));
      } catch {
        this.sendJson(
          res,
          400,
          serializeError('INVALID_PARAMS', 'Request body must be valid JSON', requestId),
        );
        return;
      }
    }

    const rawIdemKey = req.headers['idempotency-key'];
    let idemHandle: ReturnType<IdempotencyCache['begin']> | null = null;
    if (rawIdemKey !== undefined && MUTATING_METHODS.has(method)) {
      const headerVal = Array.isArray(rawIdemKey) ? rawIdemKey[0] : rawIdemKey;
      const validatedKey = validateIdempotencyKey(headerVal);
      if (!validatedKey.valid) {
        this.sendJson(
          res,
          400,
          serializeError('INVALID_PARAMS', validatedKey.message, requestId),
        );
        return;
      }
      const bodyHash = computeBodySha256(rawBody);
      idemHandle = this.idempotencyCache.begin(validatedKey.key, method, apiPath, bodyHash);
      if (idemHandle.kind === 'hit') {
        this.sendJson(res, idemHandle.response.statusCode, idemHandle.response.bodyJson);
        return;
      }
      if (idemHandle.kind === 'conflict') {
        this.sendJson(
          res,
          409,
          serializeError(
            'IDEMPOTENCY_CONFLICT',
            'Idempotency-Key was already used with a different method, path, or request body',
            requestId,
          ),
        );
        return;
      }
      if (idemHandle.kind === 'in_flight') {
        const awaited = await idemHandle.promise;
        if (awaited) {
          this.sendJson(res, awaited.statusCode, awaited.bodyJson);
          return;
        }
        this.sendJson(
          res,
          409,
          serializeError('CONFLICT', 'Concurrent identical request failed; please retry', requestId),
        );
        return;
      }
    }

    // ---- Step 5: Route Dispatch + Unified Envelope + Redacted Errors ----
    const extraSecrets = this.deps.extraSecretsToRedact?.() ?? [];
    try {
      const query = new URLSearchParams(rawQuery);
      const result = await this.router.dispatch({
        method,
        path: apiPath,
        query,
        body: parsedBody,
        clientIp,
        requestId,
      });
      const bodyJson = serializeSuccess(result.data, requestId, result.meta);
      if (idemHandle?.kind === 'execute') {
        idemHandle.complete({ statusCode: result.statusCode, bodyJson });
      }
      this.sendJson(res, result.statusCode, bodyJson);
    } catch (err) {
      let statusCode: number;
      let bodyJson: string;
      if (err instanceof AdminApiError) {
        statusCode = err.statusCode;
        const safeMsg = redactText(err.message, extraSecrets) ?? err.code;
        bodyJson = serializeError(err.code, safeMsg, requestId, err.details);
      } else {
        statusCode = 500;
        const safeErr = redactText(err instanceof Error ? err.message : String(err), extraSecrets);
        this.logger?.error?.(
          { requestId, method, path: apiPath, err: safeErr },
          'Unhandled error in Admin API route handler',
        );
        bodyJson = serializeError('INTERNAL_ERROR', 'Internal server error', requestId);
      }

      if (idemHandle?.kind === 'execute') {
        if (statusCode < 500) {
          idemHandle.complete({ statusCode, bodyJson });
        } else {
          idemHandle.abort();
        }
      }
      this.sendJson(res, statusCode, bodyJson);
    }
  }
}
