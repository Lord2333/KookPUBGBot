import { EventEmitter } from 'node:events';
import pino from 'pino';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { KookApiError, KookRestClient } from '../../src/kook/rest-client.js';
import {
  KookWsClient,
  type KookEventPayload,
  type LoggerLike,
  type WsLike,
  type WsRawData,
} from '../../src/kook/ws-client.js';

function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: {
      'content-type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
}

function makeEvent(msgId: string, content = '!pubg help'): KookEventPayload {
  return {
    channel_type: 'GROUP',
    type: 9,
    target_id: 'chan-1',
    author_id: 'user-1',
    content,
    msg_id: msgId,
    msg_timestamp: 1_700_000_000_000,
    extra: {
      type: 9,
      author: {
        id: 'user-1',
        username: 'Alice',
        bot: false,
      },
    },
  };
}

function isValidRfc6455CloseCode(code: number): boolean {
  return (
    (code >= 1000 &&
      code <= 1014 &&
      code !== 1004 &&
      code !== 1005 &&
      code !== 1006) ||
    (code >= 3000 && code <= 4999)
  );
}

class MockWebSocket extends EventEmitter implements WsLike {
  readyState = 1;
  readonly url: string;
  readonly sent: string[] = [];
  readonly closeCalls: Array<{ code?: number; reason?: string }> = [];
  terminateCount = 0;

  constructor(url: string) {
    super();
    this.url = url;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    if (code !== undefined && !isValidRfc6455CloseCode(code)) {
      throw new TypeError('First argument must be a valid error code number');
    }
    this.readyState = 3;
    this.closeCalls.push({ code, reason });
  }

  terminate(): void {
    this.readyState = 3;
    this.terminateCount += 1;
  }

  emitOpen(): void {
    this.readyState = 1;
    this.emit('open');
  }

  emitFrame(frame: unknown): void {
    this.emit('message', Buffer.from(JSON.stringify(frame), 'utf8'));
  }

  emitRaw(data: WsRawData): void {
    this.emit('message', data);
  }

  emitClose(code = 1006, reason = ''): void {
    this.readyState = 3;
    this.emit('close', code, Buffer.from(reason, 'utf8'));
  }

  emitError(err: Error): void {
    this.emit('error', err);
  }
}

function createMockLogger(): LoggerLike & {
  info: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
  debug: ReturnType<typeof vi.fn>;
} {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

describe('KookRestClient', () => {
  it('sends Authorization: Bot <token> header and calls default base URL', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({
        code: 0,
        message: 'ok',
        data: { url: 'wss://gateway.kookapp.cn/ws?compress=0&token=abc' },
      }),
    );

    const client = new KookRestClient({
      botToken: 'my-secret-bot-token',
      fetchImpl: fetchMock,
      sleepMs: async () => {},
    });

    const url = await client.getGatewayUrl();
    expect(url).toBe('wss://gateway.kookapp.cn/ws?compress=0&token=abc');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [reqUrl, init] = fetchMock.mock.calls[0]!;
    expect(reqUrl).toBe('https://www.kookapp.cn/api/v3/gateway/index?compress=0');
    expect(init?.method).toBe('GET');
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bot my-secret-bot-token');
  });

  it('uploadAsset sends multipart FormData with file field and returns data.url; throws without retrying on code !== 0', async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({
          code: 0,
          message: 'ok',
          data: { url: 'https://img.kookapp.cn/assets/card-123.png' },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          code: 40000,
          message: 'invalid asset payload',
          data: {},
        }),
      );

    const sleepSpy = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
    const client = new KookRestClient({
      botToken: 'tok-upload',
      baseUrl: 'https://api.kook.test///',
      fetchImpl: fetchMock,
      sleepMs: sleepSpy,
    });

    const assetUrl = await client.uploadAsset(pngBytes, 'match-report.png');
    expect(assetUrl).toBe('https://img.kookapp.cn/assets/card-123.png');

    const [reqUrl, init] = fetchMock.mock.calls[0]!;
    expect(reqUrl).toBe('https://api.kook.test/api/v3/asset/create');
    expect(init?.method).toBe('POST');
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bot tok-upload');
    expect(headers.has('content-type')).toBe(false);
    expect(init?.body).toBeInstanceOf(FormData);

    const form = init?.body as FormData;
    const uploaded = form.get('file');
    expect(uploaded).toBeInstanceOf(File);
    const file = uploaded as File;
    expect(file.name).toBe('match-report.png');
    expect(file.type).toBe('image/png');
    expect(Buffer.from(await file.arrayBuffer())).toEqual(pngBytes);

    // Business error code !== 0 must throw KookApiError without retrying
    await expect(client.uploadAsset(pngBytes, 'bad.png')).rejects.toThrow(KookApiError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sleepSpy).not.toHaveBeenCalled();
  });

  it('uploadAsset reconstructs fresh FormData on each retry attempt', async () => {
    const pngBytes = Buffer.from([1, 2, 3, 4]);
    const seenForms: FormData[] = [];
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async (_url, init) => {
        seenForms.push(init?.body as FormData);
        if (seenForms.length === 1) {
          return jsonResponse({ code: 0 }, { status: 503 });
        }
        return jsonResponse({
          code: 0,
          message: 'ok',
          data: { url: 'https://img.kookapp.cn/assets/retry-ok.png' },
        });
      });

    const client = new KookRestClient({
      botToken: 'tok-retry-form',
      fetchImpl: fetchMock,
      sleepMs: async () => {},
    });

    const url = await client.uploadAsset(pngBytes, 'retry.png');
    expect(url).toBe('https://img.kookapp.cn/assets/retry-ok.png');
    expect(seenForms).toHaveLength(2);
    expect(seenForms[0]).not.toBe(seenForms[1]);
    expect(seenForms[1]!.get('file')).toBeInstanceOf(File);
  });

  it('sendChannelImage sends type 2 payload and retries up to 3 times on HTTP 429, 503, and network errors', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse(
          { message: 'rate limited' },
          { status: 429, headers: { 'Retry-After': '2' } },
        ),
      )
      .mockResolvedValueOnce(jsonResponse({ message: 'service unavailable' }, { status: 503 }))
      .mockRejectedValueOnce(new TypeError('fetch failed: ECONNRESET'))
      .mockResolvedValueOnce(
        jsonResponse({
          code: 0,
          message: 'ok',
          data: { msg_id: 'msg-img-42' },
        }),
      );

    const sleepDelays: number[] = [];
    const client = new KookRestClient({
      botToken: 'tok-img',
      fetchImpl: fetchMock,
      sleepMs: async (ms) => {
        sleepDelays.push(ms);
      },
    });

    const result = await client.sendChannelImage(
      'chan-99',
      'https://img.kookapp.cn/assets/card.png',
    );
    expect(result).toEqual({ msgId: 'msg-img-42' });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(sleepDelays).toHaveLength(3);
    // Attempt 0 got 429 with Retry-After: 2 -> 2000ms
    expect(sleepDelays[0]).toBe(2_000);
    // Subsequent exponential backoff delays are positive and growing
    expect(sleepDelays[1]!).toBeGreaterThan(0);
    expect(sleepDelays[2]!).toBeGreaterThanOrEqual(sleepDelays[1]!);

    const [reqUrl, init] = fetchMock.mock.calls[0]!;
    expect(reqUrl).toBe('https://www.kookapp.cn/api/v3/message/create');
    expect(init?.method).toBe('POST');
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bot tok-img');
    expect(headers.get('content-type')).toBe('application/json');
    expect(JSON.parse(String(init?.body))).toEqual({
      type: 2,
      target_id: 'chan-99',
      content: 'https://img.kookapp.cn/assets/card.png',
    });
  });

  it('sendChannelImage does not retry on non-retryable 4xx and throws after 3 retries exhausted on 5xx', async () => {
    const fetchMock403 = vi
      .fn<typeof fetch>()
      .mockResolvedValue(jsonResponse({ message: 'forbidden' }, { status: 403 }));
    const sleep403 = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
    const client403 = new KookRestClient({
      botToken: 'tok-403',
      fetchImpl: fetchMock403,
      sleepMs: sleep403,
    });

    await expect(client403.sendChannelImage('chan-1', 'https://img/a.png')).rejects.toThrow(
      KookApiError,
    );
    expect(fetchMock403).toHaveBeenCalledTimes(1);
    expect(sleep403).not.toHaveBeenCalled();

    const fetchMock502 = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => jsonResponse({ message: 'bad gateway' }, { status: 502 }));
    const sleep502 = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
    const client502 = new KookRestClient({
      botToken: 'tok-502',
      fetchImpl: fetchMock502,
      sleepMs: sleep502,
    });

    await expect(client502.sendChannelImage('chan-1', 'https://img/a.png')).rejects.toThrow(
      KookApiError,
    );
    expect(fetchMock502).toHaveBeenCalledTimes(4); // initial + 3 retries
    expect(sleep502).toHaveBeenCalledTimes(3);
  });

  it('sendChannelMessage sends type 9 KMarkdown with optional quote field', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ code: 0, message: 'ok', data: { msg_id: 'msg-plain-1' } }),
      )
      .mockResolvedValueOnce(
        jsonResponse({ code: 0, message: 'ok', data: { msg_id: 'msg-quote-2' } }),
      );

    const client = new KookRestClient({
      botToken: 'tok-msg',
      fetchImpl: fetchMock,
      sleepMs: async () => {},
    });

    const r1 = await client.sendChannelMessage('chan-1', 'Hello **PUBG**');
    expect(r1).toEqual({ msgId: 'msg-plain-1' });
    const body1 = JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)) as Record<
      string,
      unknown
    >;
    expect(body1).toEqual({
      type: 9,
      target_id: 'chan-1',
      content: 'Hello **PUBG**',
    });
    expect('quote' in body1).toBe(false);

    const r2 = await client.sendChannelMessage('chan-1', 'Quoted reply', 'orig-msg-99');
    expect(r2).toEqual({ msgId: 'msg-quote-2' });
    const body2 = JSON.parse(String(fetchMock.mock.calls[1]![1]?.body)) as Record<
      string,
      unknown
    >;
    expect(body2).toEqual({
      type: 9,
      target_id: 'chan-1',
      content: 'Quoted reply',
      quote: 'orig-msg-99',
    });
  });

  it('applies a fresh per-attempt AbortSignal timeout and retries hung requests promptly', async () => {
    const seenSignals: Array<AbortSignal | null | undefined> = [];
    const fetchMock = vi.fn<typeof fetch>().mockImplementation((_url, init) => {
      const signal = init?.signal;
      seenSignals.push(signal);

      // Attempt 1 hangs until its per-attempt timeout aborts it
      if (seenSignals.length === 1) {
        return new Promise<Response>((_resolve, reject) => {
          if (!signal) {
            return;
          }
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }

      return Promise.resolve(
        jsonResponse({
          code: 0,
          message: 'ok',
          data: { url: 'wss://gateway.kookapp.cn/ws?compress=0&after-timeout=1' },
        }),
      );
    });

    const sleepDelays: number[] = [];
    const client = new KookRestClient({
      botToken: 'tok-timeout',
      timeoutMs: 40,
      fetchImpl: fetchMock,
      sleepMs: async (ms) => {
        sleepDelays.push(ms);
      },
    });

    const url = await client.getGatewayUrl();
    expect(url).toBe('wss://gateway.kookapp.cn/ws?compress=0&after-timeout=1');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sleepDelays).toEqual([500]);
    expect(seenSignals[0]).toBeInstanceOf(AbortSignal);
    expect(seenSignals[1]).toBeInstanceOf(AbortSignal);
    expect(seenSignals[0]).not.toBe(seenSignals[1]);
    expect(seenSignals[0]!.aborted).toBe(true);
    expect(seenSignals[1]!.aborted).toBe(false);
  });
});

describe('KookWsClient', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('type-checks cleanly with real pino Logger and ws WebSocket factory', () => {
    const realLogger: LoggerLike = pino({ enabled: false });
    const realWsFactory: (url: string) => WsLike = (url) => new WebSocket(url);
    expect(realLogger).toBeDefined();
    expect(typeof realWsFactory).toBe('function');
  });

  it('connects to gateway, handles HELLO, sends periodic PING with sn, and resets pong timeout on PONG', async () => {
    const sockets: MockWebSocket[] = [];
    const getGatewayUrl = vi
      .fn<() => Promise<string>>()
      .mockResolvedValue('wss://gateway.kookapp.cn/ws?compress=0&token=t1');
    const logger = createMockLogger();

    const client = new KookWsClient({
      restClient: { getGatewayUrl },
      onEvent: () => {},
      logger,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      timers: {
        pingIntervalMs: 30_000,
        pingJitterMs: 5_000,
        random: () => 0.5, // zero jitter -> exact 30_000ms
      },
    });

    await client.start();
    expect(getGatewayUrl).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.url).toBe('wss://gateway.kookapp.cn/ws?compress=0&token=t1');
    expect(client.getState()).toEqual({ connected: false, sessionId: null, lastSn: 0 });

    const ws = sockets[0]!;
    ws.emitOpen();
    ws.emitFrame({ s: 1, d: { code: 0, session_id: 'sess-hello-1' } });
    expect(client.getState()).toEqual({
      connected: true,
      sessionId: 'sess-hello-1',
      lastSn: 0,
    });

    // Advance 30s -> first PING sent with sn: 0
    await vi.advanceTimersByTimeAsync(30_000);
    expect(ws.sent).toHaveLength(1);
    expect(JSON.parse(ws.sent[0]!)).toEqual({ s: 2, sn: 0 });

    // Receive PONG within 6s -> pong timeout cancelled, socket stays open
    await vi.advanceTimersByTimeAsync(2_000);
    ws.emitFrame({ s: 3 });

    // Receive event sn = 1 so next PING carries sn = 1
    ws.emitFrame({ s: 0, sn: 1, d: makeEvent('m1') });
    expect(client.getState().lastSn).toBe(1);

    // Advance past old pong timeout and full 30s -> second PING carries sn: 1
    await vi.advanceTimersByTimeAsync(30_000);
    expect(ws.sent).toHaveLength(2);
    expect(JSON.parse(ws.sent[1]!)).toEqual({ s: 2, sn: 1 });
    expect(ws.closeCalls).toHaveLength(0);

    await client.stop();
  });

  it('applies ping jitter within 30_000 ± 5_000 ms', async () => {
    const sockets: MockWebSocket[] = [];
    const client = new KookWsClient({
      restClient: { getGatewayUrl: vi.fn().mockResolvedValue('wss://gw.test/ws?compress=0') },
      onEvent: () => {},
      logger: createMockLogger(),
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      timers: {
        random: () => 0, // -5_000ms jitter -> 25_000ms
      },
    });

    await client.start();
    const ws = sockets[0]!;
    ws.emitOpen();
    ws.emitFrame({ s: 1, d: { code: 0, session_id: 'sess-jitter' } });

    await vi.advanceTimersByTimeAsync(24_999);
    expect(ws.sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(ws.sent).toHaveLength(1);
    expect(JSON.parse(ws.sent[0]!)).toEqual({ s: 2, sn: 0 });

    await client.stop();
  });

  it('orders out-of-order sn events (1 -> 3 -> 2 dispatches 1 -> 2 -> 3) and drops duplicate sn silently', async () => {
    const sockets: MockWebSocket[] = [];
    const dispatched: string[] = [];

    const client = new KookWsClient({
      restClient: { getGatewayUrl: vi.fn().mockResolvedValue('wss://gw.test/ws?compress=0') },
      onEvent: (event) => {
        dispatched.push(event.msg_id);
      },
      logger: createMockLogger(),
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    await client.start();
    const ws = sockets[0]!;
    ws.emitOpen();
    ws.emitFrame({ s: 1, d: { code: 0, session_id: 'sess-order' } });

    // sn = 1 arrives -> dispatched immediately
    ws.emitFrame({ s: 0, sn: 1, d: makeEvent('msg-1') });
    expect(dispatched).toEqual(['msg-1']);
    expect(client.getState().lastSn).toBe(1);

    // sn = 3 arrives out of order -> buffered, NOT dispatched yet
    ws.emitFrame({ s: 0, sn: 3, d: makeEvent('msg-3') });
    expect(dispatched).toEqual(['msg-1']);
    expect(client.getState().lastSn).toBe(1);

    // Duplicate future sn = 3 -> ignored, keeps original buffered payload
    ws.emitFrame({ s: 0, sn: 3, d: makeEvent('msg-3-dup') });
    expect(dispatched).toEqual(['msg-1']);

    // Missing sn = 2 arrives -> drains 2 then buffered 3 strictly in order!
    ws.emitFrame({ s: 0, sn: 2, d: makeEvent('msg-2') });
    expect(dispatched).toEqual(['msg-1', 'msg-2', 'msg-3']);
    expect(client.getState().lastSn).toBe(3);

    // Duplicate sn = 2 and stale sn = 1 -> silently dropped
    ws.emitFrame({ s: 0, sn: 2, d: makeEvent('msg-2-dup') });
    ws.emitFrame({ s: 0, sn: 1, d: makeEvent('msg-1-dup') });
    expect(dispatched).toEqual(['msg-1', 'msg-2', 'msg-3']);
    expect(client.getState().lastSn).toBe(3);

    await client.stop();
  });

  it('catches sync throws and async rejections from onEvent without breaking the dispatch loop', async () => {
    const sockets: MockWebSocket[] = [];
    const logger = createMockLogger();
    const handled: string[] = [];

    const client = new KookWsClient({
      restClient: { getGatewayUrl: vi.fn().mockResolvedValue('wss://gw.test/ws?compress=0') },
      onEvent: (event) => {
        handled.push(event.msg_id);
        if (event.msg_id === 'msg-sync-err') {
          throw new Error('sync boom');
        }
        if (event.msg_id === 'msg-async-err') {
          return Promise.reject(new Error('async boom'));
        }
      },
      logger,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    await client.start();
    const ws = sockets[0]!;
    ws.emitOpen();
    ws.emitFrame({ s: 1, d: { code: 0, session_id: 'sess-err' } });

    ws.emitFrame({ s: 0, sn: 1, d: makeEvent('msg-sync-err') });
    ws.emitFrame({ s: 0, sn: 2, d: makeEvent('msg-async-err') });
    ws.emitFrame({ s: 0, sn: 3, d: makeEvent('msg-ok') });
    await flushMicrotasks();

    expect(handled).toEqual(['msg-sync-err', 'msg-async-err', 'msg-ok']);
    expect(client.getState().lastSn).toBe(3);
    expect(logger.error).toHaveBeenCalledTimes(2);

    await client.stop();
  });

  it('s: 5 RECONNECT immediately clears lastSn, sessionId, and buffered events, closes socket, and calls getGatewayUrl for fresh connection', async () => {
    const sockets: MockWebSocket[] = [];
    const dispatched: string[] = [];
    const getGatewayUrl = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce('wss://gw.kookapp.cn/ws?compress=0&token=old')
      .mockResolvedValueOnce('wss://gw.kookapp.cn/ws?compress=0&token=fresh');

    const client = new KookWsClient({
      restClient: { getGatewayUrl },
      onEvent: (ev) => {
        dispatched.push(ev.msg_id);
      },
      logger: createMockLogger(),
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    await client.start();
    const ws1 = sockets[0]!;
    ws1.emitOpen();
    ws1.emitFrame({ s: 1, d: { code: 0, session_id: 'sess-old' } });
    ws1.emitFrame({ s: 0, sn: 1, d: makeEvent('old-1') });
    ws1.emitFrame({ s: 0, sn: 3, d: makeEvent('old-3-buffered') });
    expect(client.getState()).toEqual({
      connected: true,
      sessionId: 'sess-old',
      lastSn: 1,
    });

    // Server sends s: 5 RECONNECT
    ws1.emitFrame({ s: 5, d: { code: 40107, err: 'session expired' } });

    // Immediate reset before even receiving new HELLO
    expect(client.getState()).toEqual({
      connected: false,
      sessionId: null,
      lastSn: 0,
    });
    expect(ws1.closeCalls).toHaveLength(1);

    await flushMicrotasks();
    expect(getGatewayUrl).toHaveBeenCalledTimes(2);
    expect(sockets).toHaveLength(2);
    expect(sockets[1]!.url).toBe('wss://gw.kookapp.cn/ws?compress=0&token=fresh');
    expect(sockets[1]!.url).not.toContain('resume=1');

    // Old buffered sn = 3 must NOT leak into the fresh session!
    const ws2 = sockets[1]!;
    ws2.emitOpen();
    ws2.emitFrame({ s: 1, d: { code: 0, session_id: 'sess-fresh' } });
    ws2.emitFrame({ s: 0, sn: 1, d: makeEvent('new-1') });
    ws2.emitFrame({ s: 0, sn: 2, d: makeEvent('new-2') });

    expect(dispatched).toEqual(['old-1', 'new-1', 'new-2']);
    expect(client.getState()).toEqual({
      connected: true,
      sessionId: 'sess-fresh',
      lastSn: 2,
    });

    await client.stop();
  });

  it('unexpected socket drop reconnects using resume=1&sn=<lastSn>&session_id=<sessionId> preserving existing query params, and handles s: 6 RESUME ACK', async () => {
    const sockets: MockWebSocket[] = [];
    const getGatewayUrl = vi
      .fn<() => Promise<string>>()
      .mockResolvedValue('wss://gw.kookapp.cn/ws?compress=0&token=keep-me');

    const client = new KookWsClient({
      restClient: { getGatewayUrl },
      onEvent: () => {},
      logger: createMockLogger(),
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      timers: {
        pingIntervalMs: 30_000,
        pingJitterMs: 0,
      },
    });

    await client.start();
    const ws1 = sockets[0]!;
    ws1.emitOpen();
    ws1.emitFrame({ s: 1, d: { code: 0, session_id: 'sess-resume-1' } });
    ws1.emitFrame({ s: 0, sn: 1, d: makeEvent('m1') });
    ws1.emitFrame({ s: 0, sn: 2, d: makeEvent('m2') });

    // Unexpected disconnect
    ws1.emitClose(1006, 'connection dropped');
    expect(client.getState()).toEqual({
      connected: false,
      sessionId: 'sess-resume-1',
      lastSn: 2,
    });

    // Wait 8_000ms for first resume retry
    await vi.advanceTimersByTimeAsync(7_999);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(2);
    expect(getGatewayUrl).toHaveBeenCalledTimes(1); // reused cached gateway URL

    const resumeUrl = new URL(sockets[1]!.url);
    expect(resumeUrl.origin + resumeUrl.pathname).toBe('wss://gw.kookapp.cn/ws');
    expect(resumeUrl.searchParams.get('compress')).toBe('0');
    expect(resumeUrl.searchParams.get('token')).toBe('keep-me');
    expect(resumeUrl.searchParams.get('resume')).toBe('1');
    expect(resumeUrl.searchParams.get('sn')).toBe('2');
    expect(resumeUrl.searchParams.get('session_id')).toBe('sess-resume-1');

    // Server sends s: 6 RESUME ACK -> restores connected state and restarts heartbeat
    const ws2 = sockets[1]!;
    ws2.emitOpen();
    ws2.emitFrame({ s: 6, d: { session_id: 'sess-resume-1' } });
    expect(client.getState()).toEqual({
      connected: true,
      sessionId: 'sess-resume-1',
      lastSn: 2,
    });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(ws2.sent).toHaveLength(1);
    expect(JSON.parse(ws2.sent[0]!)).toEqual({ s: 2, sn: 2 });

    await client.stop();
  });

  it('allows 2 ping retries before triggering resume, then falls back to fresh gateway with capped exponential backoff up to 60s', async () => {
    const sockets: MockWebSocket[] = [];
    const getGatewayUrl = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce('wss://gw.kookapp.cn/ws?compress=0&token=t1')
      .mockResolvedValueOnce('wss://gw.kookapp.cn/ws?compress=0&token=t2')
      .mockResolvedValueOnce('wss://gw.kookapp.cn/ws?compress=0&token=t3')
      .mockResolvedValue('wss://gw.kookapp.cn/ws?compress=0&token=tN');

    const client = new KookWsClient({
      restClient: { getGatewayUrl },
      onEvent: () => {},
      logger: createMockLogger(),
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      timers: {
        pingIntervalMs: 30_000,
        pingJitterMs: 0,
        pongTimeoutMs: 6_000,
        maxPingRetries: 2,
        pingRetryDelaysMs: [2_000, 4_000],
        resumeRetryDelaysMs: [8_000, 16_000],
        freshReconnectBaseDelayMs: 20_000,
        freshReconnectMaxDelayMs: 60_000,
      },
    });

    await client.start();
    const ws1 = sockets[0]!;
    ws1.emitOpen();
    ws1.emitFrame({ s: 1, d: { code: 0, session_id: 'sess-ping-fail' } });
    ws1.emitFrame({ s: 0, sn: 1, d: makeEvent('m1') });

    // Initial ping at 30s
    await vi.advanceTimersByTimeAsync(30_000);
    expect(ws1.sent).toHaveLength(1);
    // Miss PONG (6s) + retry 1 delay (2s) -> retry PING #1
    await vi.advanceTimersByTimeAsync(6_000 + 2_000);
    expect(ws1.sent).toHaveLength(2);
    expect(ws1.closeCalls).toHaveLength(0);
    expect(ws1.terminateCount).toBe(0);
    // Miss PONG (6s) + retry 2 delay (4s) -> retry PING #2
    await vi.advanceTimersByTimeAsync(6_000 + 4_000);
    expect(ws1.sent).toHaveLength(3);
    expect(ws1.closeCalls).toHaveLength(0);
    expect(ws1.terminateCount).toBe(0);
    // Miss PONG (6s) -> retries exhausted -> terminates ws1 immediately and schedules resume #1 (8s)
    await vi.advanceTimersByTimeAsync(6_000);
    expect(ws1.terminateCount).toBe(1);
    expect(ws1.closeCalls).toHaveLength(0);
    expect(client.getState().connected).toBe(false);

    // Resume #1 after 8s
    await vi.advanceTimersByTimeAsync(8_000);
    expect(sockets).toHaveLength(2);
    expect(sockets[1]!.url).toContain('resume=1');
    // Resume #1 fails
    sockets[1]!.emitClose(1006, 'resume failed 1');

    // Resume #2 after 16s
    await vi.advanceTimersByTimeAsync(15_999);
    expect(sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(3);
    expect(sockets[2]!.url).toContain('resume=1');
    // Resume #2 fails -> exhausts resume -> resets session/sn & schedules fresh backoff #1 (20s)
    sockets[2]!.emitClose(1006, 'resume failed 2');
    expect(client.getState()).toEqual({ connected: false, sessionId: null, lastSn: 0 });

    // Fresh attempt #1 after 20s -> calls getGatewayUrl()
    await vi.advanceTimersByTimeAsync(19_999);
    expect(getGatewayUrl).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(getGatewayUrl).toHaveBeenCalledTimes(2);
    expect(sockets).toHaveLength(4);
    expect(sockets[3]!.url).toBe('wss://gw.kookapp.cn/ws?compress=0&token=t2');

    // Fresh attempt #1 fails -> backoff #2 (40s)
    sockets[3]!.emitClose(1006, 'drop');
    await vi.advanceTimersByTimeAsync(39_999);
    expect(getGatewayUrl).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(getGatewayUrl).toHaveBeenCalledTimes(3);

    // Fresh attempt #2 fails -> backoff #3 capped at 60s (not 80s!)
    sockets[4]!.emitClose(1006, 'drop');
    await vi.advanceTimersByTimeAsync(59_999);
    expect(getGatewayUrl).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(getGatewayUrl).toHaveBeenCalledTimes(4);

    await client.stop();
  });

  it('reconnects on HELLO timeout (6s) and HELLO non-zero error code (e.g. 40103)', async () => {
    const sockets: MockWebSocket[] = [];
    const getGatewayUrl = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce('wss://gw.test/ws?token=1')
      .mockResolvedValueOnce('wss://gw.test/ws?token=2')
      .mockResolvedValueOnce('wss://gw.test/ws?token=3');

    const client = new KookWsClient({
      restClient: { getGatewayUrl },
      onEvent: () => {},
      logger: createMockLogger(),
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      timers: {
        helloTimeoutMs: 6_000,
        freshReconnectBaseDelayMs: 2_000,
      },
    });

    await client.start();
    expect(sockets).toHaveLength(1);
    sockets[0]!.emitOpen();

    // No HELLO within 6s -> terminates socket immediately and schedules fresh reconnect after 2s
    await vi.advanceTimersByTimeAsync(6_000);
    expect(sockets[0]!.terminateCount).toBe(1);
    expect(sockets[0]!.closeCalls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sockets).toHaveLength(2);

    // HELLO returns error code 40103 -> closes socket cleanly (1000) and schedules fresh reconnect (4s)
    sockets[1]!.emitOpen();
    sockets[1]!.emitFrame({ s: 1, d: { code: 40103 } });
    expect(sockets[1]!.closeCalls).toHaveLength(1);
    expect(sockets[1]!.closeCalls[0]!.code).toBe(1000);
    expect(client.getState()).toEqual({ connected: false, sessionId: null, lastSn: 0 });

    await vi.advanceTimersByTimeAsync(4_000);
    expect(sockets).toHaveLength(3);
    sockets[2]!.emitOpen();
    sockets[2]!.emitFrame({ s: 1, d: { code: 0, session_id: 'sess-recovered' } });
    expect(client.getState()).toEqual({
      connected: true,
      sessionId: 'sess-recovered',
      lastSn: 0,
    });

    await client.stop();
  });

  it('stop() cancels all timers and closes socket cleanly without reconnecting', async () => {
    const sockets: MockWebSocket[] = [];
    const getGatewayUrl = vi
      .fn<() => Promise<string>>()
      .mockResolvedValue('wss://gw.test/ws?compress=0');

    const client = new KookWsClient({
      restClient: { getGatewayUrl },
      onEvent: () => {},
      logger: createMockLogger(),
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      timers: {
        pingIntervalMs: 30_000,
        pingJitterMs: 0,
      },
    });

    await client.start();
    const ws = sockets[0]!;
    ws.emitOpen();
    ws.emitFrame({ s: 1, d: { code: 0, session_id: 'sess-stop' } });

    await client.stop();
    expect(ws.closeCalls).toHaveLength(1);
    expect(client.getState().connected).toBe(false);

    // Even if socket emits a delayed close event and timers advance 10 minutes, nothing reconnects or pings
    ws.emitClose(1000, 'stopped');
    await vi.advanceTimersByTimeAsync(600_000);
    expect(sockets).toHaveLength(1);
    expect(getGatewayUrl).toHaveBeenCalledTimes(1);
    expect(ws.sent).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('recovers cleanly when PONG arrives after a ping retry without triggering resume', async () => {
    const sockets: MockWebSocket[] = [];
    const client = new KookWsClient({
      restClient: { getGatewayUrl: vi.fn().mockResolvedValue('wss://gw.test/ws?compress=0') },
      onEvent: () => {},
      logger: createMockLogger(),
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      timers: {
        pingIntervalMs: 30_000,
        pingJitterMs: 0,
        pongTimeoutMs: 6_000,
        maxPingRetries: 2,
        pingRetryDelaysMs: [2_000, 4_000],
      },
    });

    await client.start();
    const ws = sockets[0]!;
    ws.emitOpen();
    ws.emitFrame({ s: 1, d: { code: 0, session_id: 'sess-pong-retry' } });

    // First PING at 30s, miss PONG (6s), retry delay (2s) -> retry PING #1
    await vi.advanceTimersByTimeAsync(30_000 + 6_000 + 2_000);
    expect(ws.sent).toHaveLength(2);

    // PONG arrives 1s after retry PING #1 -> recovers and resets ping retry counter
    await vi.advanceTimersByTimeAsync(1_000);
    ws.emitFrame({ s: 3 });
    expect(ws.closeCalls).toHaveLength(0);
    expect(client.getState().connected).toBe(true);

    // Next normal PING happens 30s later (not immediately or as retry)
    await vi.advanceTimersByTimeAsync(29_999);
    expect(ws.sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(ws.sent).toHaveLength(3);
    expect(ws.closeCalls).toHaveLength(0);

    await client.stop();
  });

  it('handles full KOOK resume sequence (s:1 -> replayed s:0 -> s:6) and ignores stale socket frames', async () => {
    const sockets: MockWebSocket[] = [];
    const dispatched: string[] = [];
    const getGatewayUrl = vi
      .fn<() => Promise<string>>()
      .mockResolvedValue('wss://gw.kookapp.cn/ws?compress=0&token=abc');

    const client = new KookWsClient({
      restClient: { getGatewayUrl },
      onEvent: (ev) => {
        dispatched.push(ev.msg_id);
      },
      logger: createMockLogger(),
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      timers: {
        pingIntervalMs: 30_000,
        pingJitterMs: 0,
        resumeRetryDelaysMs: [8_000, 16_000],
      },
    });

    await client.start();
    const ws1 = sockets[0]!;
    ws1.emitOpen();
    ws1.emitFrame({ s: 1, d: { code: 0, session_id: 'sess-full-resume' } });
    ws1.emitFrame({ s: 0, sn: 1, d: makeEvent('m1') });

    // Unexpected close triggers resume after 8s
    ws1.emitClose(1006, 'net drop');
    await vi.advanceTimersByTimeAsync(8_000);
    expect(sockets).toHaveLength(2);

    const ws2 = sockets[1]!;
    ws2.emitOpen();
    // Stale frame emitted on old ws1 must be ignored
    ws1.emitFrame({ s: 0, sn: 2, d: makeEvent('stale-from-ws1') });

    // Real KOOK resume sequence on ws2: s:1 -> replayed s:0 -> s:6
    ws2.emitFrame({ s: 1, d: { code: 0, session_id: 'sess-full-resume' } });
    ws2.emitFrame({ s: 0, sn: 2, d: makeEvent('replayed-2') });
    ws2.emitFrame({ s: 0, sn: 3, d: makeEvent('replayed-3') });
    ws2.emitFrame({ s: 6, d: { session_id: 'sess-full-resume' } });

    expect(dispatched).toEqual(['m1', 'replayed-2', 'replayed-3']);
    expect(client.getState()).toEqual({
      connected: true,
      sessionId: 'sess-full-resume',
      lastSn: 3,
    });

    // Only one ping timer should fire after 30s (no duplicate heartbeat from s:1 + s:6)
    await vi.advanceTimersByTimeAsync(30_000);
    expect(ws2.sent).toHaveLength(1);
    expect(JSON.parse(ws2.sent[0]!)).toEqual({ s: 2, sn: 3 });

    await client.stop();
  });

  it('recovers with backoff when getGatewayUrl fails and does not leak socket if stop() races with start()', async () => {
    const sockets: MockWebSocket[] = [];
    const logger = createMockLogger();

    // Part 1: getGatewayUrl fails once, then succeeds on exponential backoff retry
    const getGatewayUrl = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('temporary 502'))
      .mockResolvedValueOnce('wss://gw.test/ws?token=recovered');

    const client1 = new KookWsClient({
      restClient: { getGatewayUrl },
      onEvent: () => {},
      logger,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      timers: {
        freshReconnectBaseDelayMs: 2_000,
      },
    });

    await client1.start();
    expect(sockets).toHaveLength(0);
    expect(logger.error).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(getGatewayUrl).toHaveBeenCalledTimes(2);
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.url).toBe('wss://gw.test/ws?token=recovered');
    await client1.stop();

    // Part 2: stop() called while getGatewayUrl() is still pending -> no socket created
    let resolveGateway!: (url: string) => void;
    const pendingGateway = new Promise<string>((resolve) => {
      resolveGateway = resolve;
    });
    const raceSockets: MockWebSocket[] = [];
    const client2 = new KookWsClient({
      restClient: { getGatewayUrl: () => pendingGateway },
      onEvent: () => {},
      logger: createMockLogger(),
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        raceSockets.push(ws);
        return ws;
      },
    });

    const startPromise = client2.start();
    await client2.stop();
    resolveGateway('wss://gw.test/ws?token=late');
    await startPromise;
    expect(raceSockets).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('falls back to valid RFC 6455 close code (4000, never 1006) when WsLike omits terminate()', async () => {
    class NoTerminateSocket extends EventEmitter implements WsLike {
      readyState = 1;
      readonly closeCalls: Array<{ code?: number; reason?: string }> = [];
      send(): void {
        throw new Error('simulated send failure');
      }
      close(code?: number, reason?: string): void {
        if (code !== undefined && !isValidRfc6455CloseCode(code)) {
          throw new TypeError('First argument must be a valid error code number');
        }
        this.readyState = 3;
        this.closeCalls.push({ code, reason });
      }
    }

    const sockets: NoTerminateSocket[] = [];
    const client = new KookWsClient({
      restClient: { getGatewayUrl: vi.fn().mockResolvedValue('wss://gw.test/ws?compress=0') },
      onEvent: () => {},
      logger: createMockLogger(),
      createWebSocket: () => {
        const ws = new NoTerminateSocket();
        sockets.push(ws);
        return ws;
      },
      timers: {
        pingIntervalMs: 30_000,
        pingJitterMs: 0,
      },
    });

    await client.start();
    const ws = sockets[0]!;
    ws.emit('open');
    ws.emit('message', Buffer.from(JSON.stringify({ s: 1, d: { code: 0, session_id: 's-no-term' } })));

    // PING triggers send() throw -> must close with valid code 4000 (not 1006)
    await vi.advanceTimersByTimeAsync(30_000);
    expect(ws.closeCalls).toHaveLength(1);
    expect(ws.closeCalls[0]!.code).toBe(4000);

    await client.stop();
  });

  it('redacts gateway token and query params when logging an invalid cached gateway URL on resume', async () => {
    const sockets: MockWebSocket[] = [];
    const logger = createMockLogger();
    const secretToken = 'SUPER_SECRET_GW_TOKEN_98765';
    const getGatewayUrl = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce(`not-a-valid-gateway-url?token=${secretToken}&compress=0`)
      .mockResolvedValueOnce('wss://gw.kookapp.cn/ws?compress=0&token=fresh-ok');

    const client = new KookWsClient({
      restClient: { getGatewayUrl },
      onEvent: () => {},
      logger,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      timers: {
        resumeRetryDelaysMs: [8_000, 16_000],
        freshReconnectBaseDelayMs: 2_000,
      },
    });

    await client.start();
    const ws1 = sockets[0]!;
    ws1.emitOpen();
    ws1.emitFrame({ s: 1, d: { code: 0, session_id: 'sess-secret-check' } });

    // Unexpected close triggers connectResume() -> buildResumeUrl() throws on invalid URL
    ws1.emitClose(1006, 'drop');
    await vi.advanceTimersByTimeAsync(8_000);

    expect(logger.error).toHaveBeenCalledTimes(1);
    const [meta, msg] = logger.error.mock.calls[0]!;
    expect(msg).toContain('Invalid cached KOOK gateway URL');

    // Verify neither logged metadata nor any property of err leaks the secret gateway token
    const serialized = JSON.stringify(meta, (_key, value: unknown) => {
      if (value instanceof Error) {
        return Object.fromEntries(
          Object.getOwnPropertyNames(value).map((prop) => [
            prop,
            (value as unknown as Record<string, unknown>)[prop],
          ]),
        );
      }
      return value;
    });
    expect(serialized).not.toContain(secretToken);
    expect(serialized).not.toContain('token=');
    expect((meta as { gatewayUrl?: string }).gatewayUrl).toBe('not-a-valid-gateway-url');

    // Recovers via fresh gateway fetch after backoff
    await vi.advanceTimersByTimeAsync(2_000);
    expect(getGatewayUrl).toHaveBeenCalledTimes(2);
    expect(sockets).toHaveLength(2);

    await client.stop();
  });

  it('resets session, terminates socket, and reconnects fresh when out-of-order eventBuffer exceeds maxEventBufferSize', async () => {
    expect(
      () =>
        new KookWsClient({
          restClient: { getGatewayUrl: vi.fn() },
          onEvent: () => {},
          logger: createMockLogger(),
          maxEventBufferSize: 0,
        }),
    ).toThrow(RangeError);

    const sockets: MockWebSocket[] = [];
    const dispatched: string[] = [];
    const logger = createMockLogger();
    const getGatewayUrl = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce('wss://gw.test/ws?compress=0&token=tok1')
      .mockResolvedValueOnce('wss://gw.test/ws?compress=0&token=tok2');

    const client = new KookWsClient({
      restClient: { getGatewayUrl },
      onEvent: (ev) => {
        dispatched.push(ev.msg_id);
      },
      logger,
      maxEventBufferSize: 3,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      timers: {
        freshReconnectBaseDelayMs: 2_000,
      },
    });

    await client.start();
    const ws1 = sockets[0]!;
    ws1.emitOpen();
    ws1.emitFrame({ s: 1, d: { code: 0, session_id: 'sess-buf-1' } });
    ws1.emitFrame({ s: 0, sn: 1, d: makeEvent('m1') });
    expect(dispatched).toEqual(['m1']);

    // Gap at sn=2: buffer sn=3, 4, 5 (fills capacity 3), plus duplicate sn=3 (must not overflow)
    ws1.emitFrame({ s: 0, sn: 3, d: makeEvent('buffered-3') });
    ws1.emitFrame({ s: 0, sn: 4, d: makeEvent('buffered-4') });
    ws1.emitFrame({ s: 0, sn: 5, d: makeEvent('buffered-5') });
    ws1.emitFrame({ s: 0, sn: 3, d: makeEvent('buffered-3-dup') });
    expect(ws1.terminateCount).toBe(0);
    expect(client.getState()).toEqual({ connected: true, sessionId: 'sess-buf-1', lastSn: 1 });

    // 4th distinct out-of-order event sn=6 overflows cap -> reset state, terminate socket, schedule fresh reconnect
    ws1.emitFrame({ s: 0, sn: 6, d: makeEvent('overflow-6') });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ bufferedCount: 3, maxEventBufferSize: 3 }),
      expect.stringContaining('buffer overflow'),
    );
    expect(ws1.terminateCount).toBe(1);
    expect(client.getState()).toEqual({ connected: false, sessionId: null, lastSn: 0 });

    // Fresh reconnect calls getGatewayUrl() and opens a brand-new session with zero leaked buffered events
    await vi.advanceTimersByTimeAsync(2_000);
    expect(getGatewayUrl).toHaveBeenCalledTimes(2);
    expect(sockets).toHaveLength(2);
    const ws2 = sockets[1]!;
    expect(ws2.url).toBe('wss://gw.test/ws?compress=0&token=tok2');
    expect(ws2.url).not.toContain('resume=1');

    ws2.emitOpen();
    ws2.emitFrame({ s: 1, d: { code: 0, session_id: 'sess-buf-2' } });
    ws2.emitFrame({ s: 0, sn: 1, d: makeEvent('fresh-1') });
    ws2.emitFrame({ s: 0, sn: 2, d: makeEvent('fresh-2') });

    // If old buffered sn=3..5 had leaked, sn=2 would have drained 'buffered-3'..'buffered-5'!
    expect(dispatched).toEqual(['m1', 'fresh-1', 'fresh-2']);
    expect(client.getState()).toEqual({ connected: true, sessionId: 'sess-buf-2', lastSn: 2 });

    await client.stop();
  });

  it('does not reset resumeAttempt on s:1 HELLO during resume so drops before s:6 advance 8s -> 16s -> fresh fallback', async () => {
    const sockets: MockWebSocket[] = [];
    const getGatewayUrl = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce('wss://gw.test/ws?compress=0&token=initial')
      .mockResolvedValueOnce('wss://gw.test/ws?compress=0&token=fresh-after-resume-fail');

    const client = new KookWsClient({
      restClient: { getGatewayUrl },
      onEvent: () => {},
      logger: createMockLogger(),
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      timers: {
        pingIntervalMs: 30_000,
        pingJitterMs: 0,
        resumeRetryDelaysMs: [8_000, 16_000],
        freshReconnectBaseDelayMs: 2_000,
      },
    });

    await client.start();
    const ws1 = sockets[0]!;
    ws1.emitOpen();
    ws1.emitFrame({ s: 1, d: { code: 0, session_id: 'sess-r1' } });
    ws1.emitFrame({ s: 0, sn: 1, d: makeEvent('m1') });

    // Drop #1 -> schedules resume attempt #1 after 8s
    ws1.emitClose(1006, 'initial drop');
    await vi.advanceTimersByTimeAsync(8_000);
    expect(sockets).toHaveLength(2);
    expect(sockets[1]!.url).toContain('resume=1');

    // Resume #1 gets s:1 HELLO, then drops BEFORE s:6 RESUME ACK -> must advance to 16s (NOT reset to 8s!)
    sockets[1]!.emitOpen();
    sockets[1]!.emitFrame({ s: 1, d: { code: 0, session_id: 'sess-r1' } });
    sockets[1]!.emitClose(1006, 'dropped before s:6');

    await vi.advanceTimersByTimeAsync(8_000);
    expect(sockets).toHaveLength(2); // Must NOT reconnect at 8s!
    await vi.advanceTimersByTimeAsync(7_999);
    expect(sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(3);
    expect(sockets[2]!.url).toContain('resume=1');

    // Resume #2 ALSO gets s:1 HELLO, then drops BEFORE s:6 -> exhausts resume -> resets & falls back to fresh gateway!
    sockets[2]!.emitOpen();
    sockets[2]!.emitFrame({ s: 1, d: { code: 0, session_id: 'sess-r1' } });
    sockets[2]!.emitClose(1006, 'dropped before s:6 again');

    expect(client.getState()).toEqual({ connected: false, sessionId: null, lastSn: 0 });
    expect(getGatewayUrl).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(getGatewayUrl).toHaveBeenCalledTimes(2);
    expect(sockets).toHaveLength(4);
    expect(sockets[3]!.url).toBe('wss://gw.test/ws?compress=0&token=fresh-after-resume-fail');
    expect(sockets[3]!.url).not.toContain('resume=1');

    await client.stop();
  });
});

async function startLocalWsServer(): Promise<{
  wss: WebSocketServer;
  baseUrl: string;
  closeServer: () => Promise<void>;
}> {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve, reject) => {
    wss.once('listening', () => resolve());
    wss.once('error', reject);
  });
  const addr = wss.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Expected TCP AddressInfo from local WebSocketServer');
  }
  const baseUrl = `ws://127.0.0.1:${addr.port}/gateway?compress=0&token=real-tok`;
  const closeServer = async (): Promise<void> => {
    for (const client of wss.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  };
  return { wss, baseUrl, closeServer };
}

function waitForEvent<T>(promiseFn: (resolve: (val: T) => void) => void, timeoutMs = 4_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms`)), timeoutMs);
    promiseFn((val) => {
      clearTimeout(timer);
      resolve(val);
    });
  });
}

describe('KookWsClient (real ws transport smoke tests)', () => {
  it('terminates real ws socket on PONG timeout without leaking TCP connection, resumes with query params, and stops with 1000', async () => {
    const { wss, baseUrl, closeServer } = await startLocalWsServer();
    const receivedUrls: string[] = [];
    const serverSockets: WebSocket[] = [];
    const serverClosePromises: Array<Promise<{ code: number }>> = [];
    const pingFrames: Array<{ s: number; sn: number }> = [];

    let resolveSecondConnected!: () => void;
    const secondConnected = new Promise<void>((resolve) => {
      resolveSecondConnected = resolve;
    });

    wss.on('connection', (serverWs, req) => {
      const idx = serverSockets.length;
      serverSockets.push(serverWs);
      receivedUrls.push(req.url ?? '');
      serverClosePromises.push(
        new Promise<{ code: number }>((resolve) => {
          serverWs.once('close', (code) => resolve({ code }));
        }),
      );

      if (idx === 0) {
        // First connection: send HELLO, receive PINGs, withhold PONG so client hits PONG timeout
        serverWs.on('message', (raw) => {
          const parsed = JSON.parse(raw.toString()) as { s: number; sn: number };
          if (parsed.s === 2) {
            pingFrames.push(parsed);
          }
        });
        serverWs.send(JSON.stringify({ s: 1, d: { code: 0, session_id: 'real-sess-1' } }));
      } else if (idx === 1) {
        // Second connection (resume): send s: 6 RESUME ACK
        serverWs.send(JSON.stringify({ s: 6, d: { session_id: 'real-sess-1' } }));
        resolveSecondConnected();
      }
    });

    const client = new KookWsClient({
      restClient: { getGatewayUrl: async () => baseUrl },
      onEvent: () => {},
      logger: createMockLogger(),
      // Uses real default WebSocket from 'ws' (no createWebSocket override!)
      timers: {
        helloTimeoutMs: 500,
        pingIntervalMs: 60,
        pingJitterMs: 0,
        pongTimeoutMs: 60,
        maxPingRetries: 1,
        pingRetryDelaysMs: [40],
        resumeRetryDelaysMs: [80, 160],
      },
    });

    try {
      await client.start();

      // Wait for first real TCP socket to be terminated by client on PONG timeout (proves no zombie socket!)
      await waitForEvent<void>((done) => {
        const poll = setInterval(() => {
          if (serverClosePromises.length >= 1) {
            clearInterval(poll);
            void serverClosePromises[0]!.then(() => done());
          }
        }, 10);
      });

      expect(pingFrames.length).toBeGreaterThanOrEqual(2); // initial + 1 retry

      // Wait for real ws client to reconnect with resume params and receive s: 6
      await waitForEvent<void>((done) => {
        void secondConnected.then(() => done());
      });

      const parsedResumeUrl = new URL(`ws://127.0.0.1${receivedUrls[1]!}`);
      expect(parsedResumeUrl.searchParams.get('compress')).toBe('0');
      expect(parsedResumeUrl.searchParams.get('token')).toBe('real-tok');
      expect(parsedResumeUrl.searchParams.get('resume')).toBe('1');
      expect(parsedResumeUrl.searchParams.get('sn')).toBe('0');
      expect(parsedResumeUrl.searchParams.get('session_id')).toBe('real-sess-1');

      // Wait briefly for client to process s: 6 RESUME ACK
      await waitForEvent<void>((done) => {
        const poll = setInterval(() => {
          if (client.getState().connected) {
            clearInterval(poll);
            done();
          }
        }, 10);
      });

      expect(client.getState()).toEqual({
        connected: true,
        sessionId: 'real-sess-1',
        lastSn: 0,
      });

      // Clean stop() must close real ws socket with RFC 6455 code 1000
      await client.stop();
      const secondClose = await waitForEvent<{ code: number }>((done) => {
        void serverClosePromises[1]!.then(done);
      });
      expect(secondClose.code).toBe(1000);
    } finally {
      await client.stop();
      await closeServer();
    }
  });

  it('terminates real OPEN ws socket on HELLO timeout and reconnects cleanly', async () => {
    const { wss, baseUrl, closeServer } = await startLocalWsServer();
    const serverClosePromises: Array<Promise<{ code: number }>> = [];

    let resolveSecondOpened!: () => void;
    const secondOpened = new Promise<void>((resolve) => {
      resolveSecondOpened = resolve;
    });

    wss.on('connection', (serverWs) => {
      const idx = serverClosePromises.length;
      serverClosePromises.push(
        new Promise<{ code: number }>((resolve) => {
          serverWs.once('close', (code) => resolve({ code }));
        }),
      );

      if (idx === 0) {
        // Accept TCP/WS upgrade (client enters OPEN) and deliberately send no HELLO
      } else if (idx === 1) {
        serverWs.send(JSON.stringify({ s: 1, d: { code: 0, session_id: 'real-after-hello-to' } }));
        resolveSecondOpened();
      }
    });

    const getGatewayUrl = vi.fn<() => Promise<string>>().mockResolvedValue(baseUrl);
    const client = new KookWsClient({
      restClient: { getGatewayUrl },
      onEvent: () => {},
      logger: createMockLogger(),
      timers: {
        helloTimeoutMs: 100,
        freshReconnectBaseDelayMs: 60,
        pingIntervalMs: 30_000,
        pingJitterMs: 0,
      },
    });

    try {
      await client.start();

      // First real OPEN socket must be terminated by client on HELLO timeout (server sees close!)
      await waitForEvent<void>((done) => {
        const poll = setInterval(() => {
          if (serverClosePromises.length >= 1) {
            clearInterval(poll);
            void serverClosePromises[0]!.then(() => done());
          }
        }, 10);
      });

      // Reconnects fresh via getGatewayUrl and completes HELLO
      await waitForEvent<void>((done) => {
        void secondOpened.then(() => done());
      });
      await waitForEvent<void>((done) => {
        const poll = setInterval(() => {
          if (client.getState().connected) {
            clearInterval(poll);
            done();
          }
        }, 10);
      });

      expect(getGatewayUrl).toHaveBeenCalledTimes(2);
      expect(client.getState()).toEqual({
        connected: true,
        sessionId: 'real-after-hello-to',
        lastSn: 0,
      });
    } finally {
      await client.stop();
      await closeServer();
    }
  });
});
