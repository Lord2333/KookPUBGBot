import { ProxyAgent, fetch as undiciFetch, type Dispatcher } from 'undici';
import { redactSecretTokens } from '../security/secret-box.js';
import {
  SsrfBlockedError,
  assertSafePublicLlmUrl,
  createSafePublicLlmDispatcher,
  type SafeDnsLookupFn,
} from '../security/ssrf-guard.js';

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RETRIES = 1;
const DEFAULT_RETRY_BASE_DELAY_MS = 500;
const RETRYABLE_STATUS_CODES = new Set([429, 500, 502, 503, 504]);
const JSON_MODE_DOWNGRADE_STATUS_CODES = new Set([400, 422]);

export interface LlmChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export type LlmClientLogFn =
  | ((obj: Record<string, unknown>, msg?: string) => void)
  | ((msg: string) => void);

export interface LlmClientLogger {
  warn: LlmClientLogFn;
  debug?: LlmClientLogFn;
}

export interface OpenAiCompatLlmClientOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
  maxRetries?: number;
  httpProxy?: string;
  logger?: LlmClientLogger;
  fetchImpl?: typeof fetch;
  retryBaseDelayMs?: number;
  /** Allow http:// and private/loopback LLM endpoints. Defaults to false (secure by default). */
  allowPrivateUrl?: boolean;
  /** Injectable DNS lookup function for SSRF guard tests and DNS-rebinding verification. */
  lookupImpl?: SafeDnsLookupFn;
}

export interface LlmProbeConnectionResult {
  ok: boolean;
  error?: string;
  latencyMs: number;
  status?: number;
}

export interface LlmJsonCompletionRequest {
  messages: LlmChatMessage[];
  temperature?: number;
  maxTokens?: number;
}

export interface LlmJsonCompletionResult {
  data: unknown;
  model: string;
  elapsedMs: number;
  usedJsonMode: boolean;
}

export interface LlmClientErrorOptions {
  status?: number;
  endpoint?: string;
  model?: string;
  retryable?: boolean;
  cause?: unknown;
}

export class LlmClientError extends Error {
  readonly status?: number;
  readonly endpoint: string;
  readonly model: string;
  readonly retryable: boolean;

  constructor(message: string, options: LlmClientErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'LlmClientError';
    this.status = options.status;
    this.endpoint = options.endpoint ?? '';
    this.model = options.model ?? '';
    this.retryable = options.retryable ?? false;
  }
}

type LlmFetchInit = RequestInit & { dispatcher?: Dispatcher };
type LlmFetchImpl = (input: string, init?: LlmFetchInit) => Promise<Response>;

interface OpenAiChatContentPart {
  type?: unknown;
  text?: unknown;
}

interface OpenAiChatCompletionEnvelope {
  model?: unknown;
  choices?: Array<{
    message?: {
      content?: unknown;
    };
  }>;
}

export function sanitizeEndpointForLog(url: string): string {
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '[invalid-endpoint]';
    }
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '[invalid-endpoint]';
  }
}

export function normalizeChatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  if (!trimmed) {
    throw new Error('LLM baseUrl must be a non-empty http:// or https:// URL');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('LLM baseUrl must be a valid http:// or https:// URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`LLM baseUrl protocol must be http: or https:, got ${parsed.protocol}`);
  }

  if (!parsed.hostname) {
    throw new Error('LLM baseUrl must include a non-empty hostname');
  }

  let pathname = parsed.pathname.replace(/\/+$/, '');
  if (pathname.endsWith('/chat/completions')) {
    // Keep already-qualified chat completions endpoints intact.
  } else if (pathname.endsWith('/v1')) {
    pathname = `${pathname}/chat/completions`;
  } else if (pathname === '') {
    pathname = '/v1/chat/completions';
  } else {
    pathname = `${pathname}/v1/chat/completions`;
  }

  return `${parsed.origin}${pathname}${parsed.search}`;
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (!item || typeof item !== 'object') {
        continue;
      }
      const part = item as OpenAiChatContentPart;
      if (part.type !== undefined && part.type !== 'text') {
        continue;
      }
      if (typeof part.text === 'string') {
        parts.push(part.text);
      }
    }
    return parts.join('\n');
  }
  return '';
}

function tryParseJson(raw: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false };
  }
}

function extractBalancedJsonObject(text: string): { ok: true; value: unknown } | { ok: false } {
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== '{') {
      continue;
    }

    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let cursor = start; cursor < text.length; cursor += 1) {
      const ch = text[cursor];

      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }

      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          const candidate = text.slice(start, cursor + 1);
          const parsed = tryParseJson(candidate);
          if (parsed.ok) {
            return parsed;
          }
          break;
        }
      }
    }
  }

  return { ok: false };
}

export function extractJsonFromLlmContent(content: unknown): unknown {
  const rawText = contentToText(content).trim();
  if (!rawText) {
    throw new LlmClientError('LLM response content is empty', { retryable: false });
  }

  const direct = tryParseJson(rawText);
  if (direct.ok) {
    return direct.value;
  }

  const fencePattern = /```(?:json)?[ \t]*\r?\n?([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fencePattern.exec(rawText)) !== null) {
    const fenced = match[1]?.trim() ?? '';
    if (!fenced) {
      continue;
    }
    const parsedFence = tryParseJson(fenced);
    if (parsedFence.ok) {
      return parsedFence.value;
    }
    const objectInFence = extractBalancedJsonObject(fenced);
    if (objectInFence.ok) {
      return objectInFence.value;
    }
  }

  const objectInText = extractBalancedJsonObject(rawText);
  if (objectInText.ok) {
    return objectInText.value;
  }

  throw new LlmClientError('LLM response did not contain valid JSON', { retryable: false });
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

function isSsrfBlockedError(err: unknown): SsrfBlockedError | null {
  if (err instanceof SsrfBlockedError) {
    return err;
  }
  if (
    typeof err === 'object' &&
    err !== null &&
    'cause' in err &&
    err.cause instanceof SsrfBlockedError
  ) {
    return err.cause;
  }
  return null;
}

function isRedirectError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const candidates: unknown[] = [err];
  if ('cause' in err && err.cause !== undefined) {
    candidates.push(err.cause);
  }
  for (const candidate of candidates) {
    if (typeof candidate !== 'object' || candidate === null) {
      continue;
    }
    const message =
      'message' in candidate && typeof candidate.message === 'string' ? candidate.message : '';
    const code = 'code' in candidate && typeof candidate.code === 'string' ? candidate.code : '';
    if (/redirect/i.test(message) || code === 'ERR_UNEXPECTED_REDIRECT') {
      return true;
    }
  }
  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

function hasObjectChoicesContent(
  envelope: unknown,
): { ok: true; content: unknown; model?: string } | { ok: false } {
  if (!envelope || typeof envelope !== 'object') {
    return { ok: false };
  }
  const parsed = envelope as OpenAiChatCompletionEnvelope;
  if (!Array.isArray(parsed.choices) || parsed.choices.length === 0) {
    return { ok: false };
  }
  const firstChoice = parsed.choices[0];
  if (!firstChoice || typeof firstChoice !== 'object' || !firstChoice.message) {
    return { ok: false };
  }
  const model =
    typeof parsed.model === 'string' && parsed.model.trim().length > 0
      ? parsed.model.trim()
      : undefined;
  return {
    ok: true,
    content: firstChoice.message.content,
    model,
  };
}

export class OpenAiCompatLlmClient {
  readonly endpoint: string;
  readonly endpointForLog: string;
  readonly model: string;

  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly allowPrivateUrl: boolean;
  private readonly lookupImpl?: SafeDnsLookupFn;
  private readonly hasCustomFetch: boolean;
  private readonly logger?: LlmClientLogger;
  private readonly fetchImpl: LlmFetchImpl;
  private readonly proxyAgent?: ProxyAgent;
  private readonly safePublicDispatcher?: Dispatcher;
  private closed = false;

  constructor(options: OpenAiCompatLlmClientOptions) {
    const apiKey = options.apiKey.trim();
    if (!apiKey) {
      throw new Error('LLM apiKey must be a non-empty string');
    }

    const model = options.model.trim();
    if (!model) {
      throw new Error('LLM model must be a non-empty string');
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1) {
      throw new RangeError(`LLM timeoutMs must be >= 1, got ${timeoutMs}`);
    }

    const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
    if (!Number.isInteger(maxRetries) || maxRetries < 0) {
      throw new RangeError(`LLM maxRetries must be an integer >= 0, got ${maxRetries}`);
    }

    const retryBaseDelayMs = options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
    if (!Number.isFinite(retryBaseDelayMs) || retryBaseDelayMs < 0) {
      throw new RangeError(`LLM retryBaseDelayMs must be >= 0, got ${retryBaseDelayMs}`);
    }

    this.endpoint = normalizeChatCompletionsUrl(options.baseUrl);
    this.endpointForLog = sanitizeEndpointForLog(this.endpoint);
    this.model = model;
    this.apiKey = apiKey;
    this.timeoutMs = timeoutMs;
    this.maxRetries = maxRetries;
    this.retryBaseDelayMs = retryBaseDelayMs;
    this.allowPrivateUrl = options.allowPrivateUrl ?? false;
    this.lookupImpl = options.lookupImpl;
    this.hasCustomFetch = options.fetchImpl !== undefined;
    this.logger = options.logger;
    this.fetchImpl = (options.fetchImpl ?? undiciFetch) as unknown as LlmFetchImpl;

    if (options.httpProxy && options.httpProxy.trim().length > 0) {
      this.proxyAgent = new ProxyAgent(options.httpProxy.trim());
    } else if (!this.allowPrivateUrl && (!this.hasCustomFetch || this.lookupImpl !== undefined)) {
      this.safePublicDispatcher = createSafePublicLlmDispatcher({
        lookupImpl: this.lookupImpl,
      });
    }
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    const errors: unknown[] = [];
    if (this.proxyAgent) {
      try {
        await this.proxyAgent.close();
      } catch (err) {
        errors.push(err);
      }
    }
    if (this.safePublicDispatcher) {
      try {
        await this.safePublicDispatcher.close();
      } catch (err) {
        errors.push(err);
      }
    }
    if (errors.length > 0) {
      throw errors[0];
    }
  }

  async probeConnection(timeoutMs = DEFAULT_PROBE_TIMEOUT_MS): Promise<LlmProbeConnectionResult> {
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1) {
      return {
        ok: false,
        error: `LLM probe timeoutMs must be >= 1, got ${timeoutMs}`,
        latencyMs: 0,
      };
    }

    const startedAt = Date.now();
    const elapsed = () => Math.max(0, Math.round(Date.now() - startedAt));

    if (!this.allowPrivateUrl) {
      try {
        await this.assertSafeEndpoint();
      } catch (err) {
        const message =
          err instanceof Error
            ? this.sanitizeSecretText(err.message)
            : `SSRF guard blocked endpoint (${this.endpointForLog})`;
        return {
          ok: false,
          error: message,
          latencyMs: elapsed(),
        };
      }
    }

    const init: LlmFetchInit = {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: this.model,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 1,
        temperature: 0,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (!this.allowPrivateUrl) {
      init.redirect = 'error';
    }
    const dispatcher = this.getDispatcher();
    if (dispatcher) {
      init.dispatcher = dispatcher;
    }

    let response: Response;
    try {
      response = await this.fetchImpl(this.endpoint, init);
    } catch (err) {
      const ssrfErr = isSsrfBlockedError(err);
      if (ssrfErr) {
        return {
          ok: false,
          error: this.sanitizeSecretText(ssrfErr.message),
          latencyMs: elapsed(),
        };
      }
      if (isRedirectError(err)) {
        return {
          ok: false,
          error: `LLM probe blocked: redirect is not allowed (${this.endpointForLog}, model=${this.model})`,
          latencyMs: elapsed(),
        };
      }
      if (isTimeoutOrAbortError(err)) {
        return {
          ok: false,
          error: `LLM probe timed out (${this.endpointForLog}, model=${this.model})`,
          latencyMs: elapsed(),
        };
      }
      return {
        ok: false,
        error: `LLM probe failed due to network error (${this.endpointForLog}, model=${this.model})`,
        latencyMs: elapsed(),
      };
    }

    await response.body?.cancel().catch(() => {});

    if (response.status === 200) {
      return {
        ok: true,
        latencyMs: elapsed(),
        status: response.status,
      };
    }

    return {
      ok: false,
      error: `LLM probe failed with HTTP ${response.status} (${this.endpointForLog}, model=${this.model})`,
      latencyMs: elapsed(),
      status: response.status,
    };
  }

  async completeJson(request: LlmJsonCompletionRequest): Promise<LlmJsonCompletionResult> {
    if (!Array.isArray(request.messages) || request.messages.length === 0) {
      throw new LlmClientError('LLM request messages must not be empty', {
        endpoint: this.endpointForLog,
        model: this.model,
        retryable: false,
      });
    }

    if (!this.allowPrivateUrl) {
      await this.assertSafeEndpoint();
    }

    const startedAt = Date.now();
    let useJsonMode = true;
    let downgradedJsonMode = false;
    let transientRetriesUsed = 0;

    while (true) {
      const attemptStartedAt = Date.now();
      const bodyPayload: Record<string, unknown> = {
        model: this.model,
        messages: request.messages.map((message) => ({
          role: message.role,
          content: message.content,
        })),
      };
      if (request.temperature !== undefined) {
        bodyPayload.temperature = request.temperature;
      }
      if (request.maxTokens !== undefined) {
        bodyPayload.max_tokens = request.maxTokens;
      }
      if (useJsonMode) {
        bodyPayload.response_format = { type: 'json_object' };
      }

      const init: LlmFetchInit = {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(bodyPayload),
        signal: AbortSignal.timeout(this.timeoutMs),
      };
      if (!this.allowPrivateUrl) {
        init.redirect = 'error';
      }
      const dispatcher = this.getDispatcher();
      if (dispatcher) {
        init.dispatcher = dispatcher;
      }

      let response: Response;
      try {
        response = await this.fetchImpl(this.endpoint, init);
      } catch (err) {
        const ssrfErr = isSsrfBlockedError(err);
        if (ssrfErr) {
          throw new LlmClientError(this.sanitizeSecretText(ssrfErr.message), {
            endpoint: this.endpointForLog,
            model: this.model,
            retryable: false,
          });
        }
        if (isRedirectError(err)) {
          throw new LlmClientError(
            `LLM request blocked: redirect is not allowed (${this.endpointForLog}, model=${this.model})`,
            {
              endpoint: this.endpointForLog,
              model: this.model,
              retryable: false,
            },
          );
        }

        const attemptElapsedMs = Math.max(0, Math.round(Date.now() - attemptStartedAt));
        const isTimeout = isTimeoutOrAbortError(err);

        if (transientRetriesUsed < this.maxRetries) {
          transientRetriesUsed += 1;
          const delayMs = this.retryBaseDelayMs * transientRetriesUsed;
          this.log(
            'warn',
            {
              endpoint: this.endpointForLog,
              model: this.model,
              attempt: transientRetriesUsed,
              maxRetries: this.maxRetries,
              elapsedMs: attemptElapsedMs,
              delayMs,
              reason: isTimeout ? 'timeout' : 'network_error',
            },
            'LLM request failed with transient error; retrying',
          );
          if (delayMs > 0) {
            await sleep(delayMs);
          }
          continue;
        }

        const retrySuffix = transientRetriesUsed > 0 ? ` after ${transientRetriesUsed} retries` : '';
        const message = isTimeout
          ? `LLM request timed out${retrySuffix} (${this.endpointForLog}, model=${this.model}, elapsedMs=${attemptElapsedMs})`
          : `LLM request failed due to network error${retrySuffix} (${this.endpointForLog}, model=${this.model}, elapsedMs=${attemptElapsedMs})`;
        throw new LlmClientError(message, {
          endpoint: this.endpointForLog,
          model: this.model,
          retryable: true,
        });
      }

      const attemptElapsedMs = Math.max(0, Math.round(Date.now() - attemptStartedAt));

      if (response.ok) {
        let envelope: unknown;
        try {
          envelope = await response.json();
        } catch (err) {
          if (isTimeoutOrAbortError(err) && transientRetriesUsed < this.maxRetries) {
            transientRetriesUsed += 1;
            const delayMs = this.retryBaseDelayMs * transientRetriesUsed;
            this.log(
              'warn',
              {
                endpoint: this.endpointForLog,
                model: this.model,
                status: response.status,
                attempt: transientRetriesUsed,
                maxRetries: this.maxRetries,
                elapsedMs: attemptElapsedMs,
                delayMs,
                reason: 'body_timeout',
              },
              'LLM response body timed out; retrying',
            );
            if (delayMs > 0) {
              await sleep(delayMs);
            }
            continue;
          }
          const isTimeout = isTimeoutOrAbortError(err);
          throw new LlmClientError(
            isTimeout
              ? `LLM response body timed out (${this.endpointForLog}, model=${this.model}, status=${response.status})`
              : `LLM response body was not valid JSON (${this.endpointForLog}, model=${this.model}, status=${response.status})`,
            {
              status: response.status,
              endpoint: this.endpointForLog,
              model: this.model,
              retryable: isTimeout,
            },
          );
        }

        const extractedChoice = hasObjectChoicesContent(envelope);
        if (!extractedChoice.ok) {
          throw new LlmClientError(
            `LLM response missing choices[0].message.content (${this.endpointForLog}, model=${this.model}, status=${response.status})`,
            {
              status: response.status,
              endpoint: this.endpointForLog,
              model: this.model,
              retryable: false,
            },
          );
        }

        let data: unknown;
        try {
          data = extractJsonFromLlmContent(extractedChoice.content);
        } catch (err) {
          const detail =
            err instanceof LlmClientError ? err.message : 'LLM response did not contain valid JSON';
          throw new LlmClientError(
            `${detail} (${this.endpointForLog}, model=${this.model}, status=${response.status})`,
            {
              status: response.status,
              endpoint: this.endpointForLog,
              model: this.model,
              retryable: false,
            },
          );
        }

        const elapsedMs = Math.max(0, Math.round(Date.now() - startedAt));
        const responseModel = extractedChoice.model ?? this.model;
        this.log(
          'debug',
          {
            endpoint: this.endpointForLog,
            model: responseModel,
            status: response.status,
            elapsedMs,
            usedJsonMode: useJsonMode,
          },
          'LLM JSON completion succeeded',
        );

        return {
          data,
          model: responseModel,
          elapsedMs,
          usedJsonMode: useJsonMode,
        };
      }

      await response.body?.cancel().catch(() => {});

      if (
        JSON_MODE_DOWNGRADE_STATUS_CODES.has(response.status) &&
        useJsonMode &&
        !downgradedJsonMode
      ) {
        useJsonMode = false;
        downgradedJsonMode = true;
        this.log(
          'warn',
          {
            endpoint: this.endpointForLog,
            model: this.model,
            status: response.status,
            elapsedMs: attemptElapsedMs,
          },
          'LLM endpoint rejected response_format json_object; retrying once without response_format',
        );
        continue;
      }

      if (RETRYABLE_STATUS_CODES.has(response.status)) {
        if (transientRetriesUsed < this.maxRetries) {
          transientRetriesUsed += 1;
          const delayMs = this.retryBaseDelayMs * transientRetriesUsed;
          this.log(
            'warn',
            {
              endpoint: this.endpointForLog,
              model: this.model,
              status: response.status,
              attempt: transientRetriesUsed,
              maxRetries: this.maxRetries,
              elapsedMs: attemptElapsedMs,
              delayMs,
            },
            'LLM request returned retryable HTTP status; retrying',
          );
          if (delayMs > 0) {
            await sleep(delayMs);
          }
          continue;
        }

        const retrySuffix = transientRetriesUsed > 0 ? ` after ${transientRetriesUsed} retries` : '';
        throw new LlmClientError(
          `LLM request failed with HTTP ${response.status}${retrySuffix} (${this.endpointForLog}, model=${this.model}, elapsedMs=${attemptElapsedMs})`,
          {
            status: response.status,
            endpoint: this.endpointForLog,
            model: this.model,
            retryable: true,
          },
        );
      }

      throw new LlmClientError(
        `LLM request failed with HTTP ${response.status} (${this.endpointForLog}, model=${this.model}, elapsedMs=${attemptElapsedMs})`,
        {
          status: response.status,
          endpoint: this.endpointForLog,
          model: this.model,
          retryable: false,
        },
      );
    }
  }

  private getDispatcher(): Dispatcher | undefined {
    return this.proxyAgent ?? this.safePublicDispatcher;
  }

  private sanitizeSecretText(text: string): string {
    const stripped = this.apiKey ? text.replaceAll(this.apiKey, '[REDACTED]') : text;
    return redactSecretTokens(stripped);
  }

  private async assertSafeEndpoint(): Promise<void> {
    try {
      await assertSafePublicLlmUrl(this.endpoint, {
        allowPrivateUrl: false,
        lookupImpl: this.lookupImpl,
        skipDnsLookup: this.hasCustomFetch && !this.lookupImpl,
      });
    } catch (err) {
      const message =
        err instanceof SsrfBlockedError
          ? this.sanitizeSecretText(err.message)
          : `SSRF guard blocked endpoint (${this.endpointForLog})`;
      throw new LlmClientError(message, {
        endpoint: this.endpointForLog,
        model: this.model,
        retryable: false,
      });
    }
  }

  private log(level: 'warn' | 'debug', fields: Record<string, unknown>, message: string): void {
    const logger = this.logger;
    if (!logger) {
      return;
    }

    // Pino's active LOG(o, ...n) method has .length === 1; detect pino loggers
    // (root and child) so they always receive structured (fields, message) logs
    // while single-arg AdviceLogger ((msg: string) => void) gets formatted text.
    const isPino = Symbol.for('pino.serializers') in (logger as object);

    if (level === 'warn') {
      if (!isPino && logger.warn.length === 1) {
        (logger.warn as (msg: string) => void)(`${message} ${JSON.stringify(fields)}`);
      } else {
        (logger.warn as (obj: Record<string, unknown>, msg?: string) => void)(fields, message);
      }
      return;
    }

    if (!logger.debug) {
      return;
    }

    if (!isPino && logger.debug.length === 1) {
      (logger.debug as (msg: string) => void)(`${message} ${JSON.stringify(fields)}`);
    } else {
      (logger.debug as (obj: Record<string, unknown>, msg?: string) => void)(fields, message);
    }
  }
}
