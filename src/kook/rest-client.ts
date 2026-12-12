const DEFAULT_BASE_URL = 'https://www.kookapp.cn';
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_RETRIES = 3;
const BASE_BACKOFF_MS = 500;
const MAX_RETRY_AFTER_MS = 60_000;

export interface KookRestClientOptions {
  botToken: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  sleepMs?: (ms: number) => Promise<void>;
}

export class KookApiError extends Error {
  readonly endpoint: string;
  readonly status?: number;
  readonly code?: number;
  readonly apiMessage?: string;

  constructor(
    message: string,
    details: {
      endpoint: string;
      status?: number;
      code?: number;
      apiMessage?: string;
    },
  ) {
    super(message);
    this.name = 'KookApiError';
    this.endpoint = details.endpoint;
    this.status = details.status;
    this.code = details.code;
    this.apiMessage = details.apiMessage;
  }
}

interface KookApiEnvelope {
  code?: unknown;
  message?: unknown;
  data?: unknown;
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) {
    return null;
  }
  const trimmed = headerValue.trim();
  if (!trimmed) {
    return null;
  }

  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.ceil(seconds * 1000), MAX_RETRY_AFTER_MS);
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const delta = Math.max(0, parsedDate - Date.now());
    return Math.min(delta, MAX_RETRY_AFTER_MS);
  }

  return null;
}

function defaultSleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function isTimeoutOrAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
}

export class KookRestClient {
  private readonly botToken: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleepMs: (ms: number) => Promise<void>;

  constructor(options: KookRestClientOptions) {
    const token = options.botToken.trim();
    if (token.length === 0) {
      throw new Error('KookRestClient requires a non-empty botToken');
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1) {
      throw new RangeError(`KookRestClient timeoutMs must be >= 1, got ${timeoutMs}`);
    }

    this.botToken = token;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.sleepMs = options.sleepMs ?? defaultSleepMs;
  }

  async uploadAsset(png: Buffer, filename: string): Promise<string> {
    const endpoint = '/api/v3/asset/create';
    const data = await this.requestJson(endpoint, () => {
      // Reconstruct a fresh FormData + Blob per attempt so retries never reuse a consumed stream
      const form = new FormData();
      const bytes = new Uint8Array(png);
      form.append('file', new Blob([bytes], { type: 'image/png' }), filename);
      return {
        method: 'POST',
        headers: {
          Authorization: `Bot ${this.botToken}`,
        },
        body: form,
      };
    });

    const url = asRecord(data)?.url;
    if (typeof url !== 'string' || url.length === 0) {
      throw new KookApiError(
        `KOOK API ${endpoint} succeeded (code=0) but returned missing data.url`,
        { endpoint, code: 0 },
      );
    }
    return url;
  }

  async sendChannelImage(channelId: string, imageUrl: string): Promise<{ msgId: string }> {
    const endpoint = '/api/v3/message/create';
    const payload = JSON.stringify({
      type: 2,
      target_id: channelId,
      content: imageUrl,
    });

    const data = await this.requestJson(endpoint, () => ({
      method: 'POST',
      headers: {
        Authorization: `Bot ${this.botToken}`,
        'Content-Type': 'application/json',
      },
      body: payload,
    }));

    const msgId = asRecord(data)?.msg_id;
    if (typeof msgId !== 'string' || msgId.length === 0) {
      throw new KookApiError(
        `KOOK API ${endpoint} succeeded (code=0) but returned missing data.msg_id`,
        { endpoint, code: 0 },
      );
    }
    return { msgId };
  }

  async sendChannelMessage(
    channelId: string,
    content: string,
    quoteMsgId?: string,
  ): Promise<{ msgId: string }> {
    const endpoint = '/api/v3/message/create';
    const payload = JSON.stringify({
      type: 9,
      target_id: channelId,
      content,
      ...(quoteMsgId ? { quote: quoteMsgId } : {}),
    });

    const data = await this.requestJson(endpoint, () => ({
      method: 'POST',
      headers: {
        Authorization: `Bot ${this.botToken}`,
        'Content-Type': 'application/json',
      },
      body: payload,
    }));

    const msgId = asRecord(data)?.msg_id;
    if (typeof msgId !== 'string' || msgId.length === 0) {
      throw new KookApiError(
        `KOOK API ${endpoint} succeeded (code=0) but returned missing data.msg_id`,
        { endpoint, code: 0 },
      );
    }
    return { msgId };
  }

  async getGatewayUrl(): Promise<string> {
    const endpoint = '/api/v3/gateway/index?compress=0';
    const data = await this.requestJson(endpoint, () => ({
      method: 'GET',
      headers: {
        Authorization: `Bot ${this.botToken}`,
      },
    }));

    const url = asRecord(data)?.url;
    if (typeof url !== 'string' || url.length === 0) {
      throw new KookApiError(
        `KOOK API ${endpoint} succeeded (code=0) but returned missing data.url`,
        { endpoint, code: 0 },
      );
    }
    return url;
  }

  private async requestJson(endpoint: string, buildInit: () => RequestInit): Promise<unknown> {
    const url = `${this.baseUrl}${endpoint}`;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      let response: Response;
      try {
        const fetchFn = this.fetchImpl;
        const init: RequestInit = {
          ...buildInit(),
          signal: AbortSignal.timeout(this.timeoutMs),
        };
        response = await fetchFn(url, init);
      } catch (err) {
        if (attempt < MAX_RETRIES) {
          await this.sleepMs(BASE_BACKOFF_MS * 2 ** attempt);
          continue;
        }
        throw err;
      }

      if (!response.ok) {
        if (isRetryableHttpStatus(response.status) && attempt < MAX_RETRIES) {
          const retryAfterMs =
            response.status === 429
              ? parseRetryAfterMs(response.headers.get('retry-after'))
              : null;
          const delayMs = retryAfterMs ?? BASE_BACKOFF_MS * 2 ** attempt;
          await response.body?.cancel().catch(() => {});
          await this.sleepMs(delayMs);
          continue;
        }

        const bodyText = await response.text().catch(() => '');
        const detail = bodyText.trim().slice(0, 200);
        throw new KookApiError(
          `KOOK API ${endpoint} failed with HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
          { endpoint, status: response.status },
        );
      }

      let rawBody: unknown;
      try {
        rawBody = await response.json();
      } catch (err) {
        if (isTimeoutOrAbortError(err)) {
          if (attempt < MAX_RETRIES) {
            await this.sleepMs(BASE_BACKOFF_MS * 2 ** attempt);
            continue;
          }
          throw err;
        }
        const reason = err instanceof Error ? err.message : String(err);
        throw new KookApiError(
          `KOOK API ${endpoint} returned invalid JSON (${reason})`,
          { endpoint, status: response.status },
        );
      }

      const envelope = asRecord(rawBody) as KookApiEnvelope | null;
      if (!envelope || typeof envelope.code !== 'number') {
        throw new KookApiError(
          `KOOK API ${endpoint} returned unexpected envelope without numeric code`,
          { endpoint, status: response.status },
        );
      }

      if (envelope.code !== 0) {
        const apiMessage = typeof envelope.message === 'string' ? envelope.message : '';
        throw new KookApiError(
          `KOOK API ${endpoint} returned error code ${envelope.code}${apiMessage ? `: ${apiMessage}` : ''}`,
          {
            endpoint,
            status: response.status,
            code: envelope.code,
            apiMessage,
          },
        );
      }

      return envelope.data;
    }

    throw new KookApiError(`KOOK API ${endpoint} failed after ${MAX_RETRIES} retries`, {
      endpoint,
    });
  }
}
