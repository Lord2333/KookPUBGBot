import WebSocket from 'ws';
import type { KookRestClient } from './rest-client.js';

export interface KookEventAuthor {
  id?: string;
  username?: string;
  nickname?: string;
  bot?: boolean;
  roles?: number[];
}

export interface KookEventPayload {
  channel_type: string;
  type: number;
  target_id: string;
  author_id: string;
  content: string;
  msg_id: string;
  msg_timestamp: number;
  extra?: {
    type?: string | number;
    guild_id?: string;
    channel_name?: string;
    code?: string;
    mention?: string[];
    author?: KookEventAuthor;
    body?: Record<string, unknown>;
  };
}

export interface KookButtonClickBody {
  value?: string;
  msg_id?: string;
  user_id?: string;
  target_id?: string;
  guild_id?: string;
  user_info?: Record<string, unknown>;
}

export interface KookButtonClickEvent {
  userId: string;
  value: string;
  msgId: string;
  targetId: string;
  guildId?: string;
  channelType: string;
}

export type KookGuildLifecycleEvent =
  | {
      type: 'self_joined_guild';
      guildId: string;
      state?: string;
    }
  | {
      type: 'self_exited_guild';
      guildId: string;
    }
  | {
      type: 'deleted_channel';
      guildId: string;
      channelId: string;
    };

/**
 * Extracts a normalized button click payload from a KOOK system event.
 * KOOK places the clicking user's ID exclusively in `extra.body.user_id`
 * (`event.author_id` is the system user `'1'` and is never used).
 */
export function extractButtonClickEvent(event: KookEventPayload): KookButtonClickEvent | null {
  if (event.type !== 255 || event.extra?.type !== 'message_btn_click') {
    return null;
  }
  const body = asRecord(event.extra.body);
  if (!body) {
    return null;
  }
  const userId = typeof body.user_id === 'string' ? body.user_id.trim() : '';
  const value = typeof body.value === 'string' ? body.value : '';
  if (userId.length === 0 || value.trim().length === 0) {
    return null;
  }
  const msgId = typeof body.msg_id === 'string' ? body.msg_id.trim() : '';
  const targetId = typeof body.target_id === 'string' ? body.target_id.trim() : '';
  const guildId =
    typeof body.guild_id === 'string' && body.guild_id.trim().length > 0
      ? body.guild_id.trim()
      : undefined;
  return {
    userId,
    value,
    msgId,
    targetId,
    ...(guildId !== undefined ? { guildId } : {}),
    channelType: event.channel_type,
  };
}

/**
 * Extracts normalized guild/channel lifecycle system events from KOOK:
 * - `self_joined_guild`: `guildId = extra.body.guild_id`, optional `state = extra.body.state`
 * - `self_exited_guild`: `guildId = extra.body.guild_id`
 * - `deleted_channel`: `guildId = target_id`, `channelId = extra.body.id`
 */
export function extractGuildLifecycleEvent(event: KookEventPayload): KookGuildLifecycleEvent | null {
  if (event.type !== 255) {
    return null;
  }
  const eventType = event.extra?.type;
  const body = asRecord(event.extra?.body);
  if (!body) {
    return null;
  }

  if (eventType === 'self_joined_guild') {
    const guildId = typeof body.guild_id === 'string' ? body.guild_id.trim() : '';
    if (guildId.length === 0) {
      return null;
    }
    const state =
      typeof body.state === 'string' && body.state.trim().length > 0
        ? body.state.trim()
        : undefined;
    return {
      type: 'self_joined_guild',
      guildId,
      ...(state !== undefined ? { state } : {}),
    };
  }

  if (eventType === 'self_exited_guild') {
    const guildId = typeof body.guild_id === 'string' ? body.guild_id.trim() : '';
    if (guildId.length === 0) {
      return null;
    }
    return {
      type: 'self_exited_guild',
      guildId,
    };
  }

  if (eventType === 'deleted_channel') {
    const guildId = typeof event.target_id === 'string' ? event.target_id.trim() : '';
    const channelId = typeof body.id === 'string' ? body.id.trim() : '';
    if (guildId.length === 0 || channelId.length === 0) {
      return null;
    }
    return {
      type: 'deleted_channel',
      guildId,
      channelId,
    };
  }

  return null;
}

export type WsRawData = string | Buffer | ArrayBuffer | Buffer[] | Uint8Array;

export interface WsLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
  on(event: 'open', listener: () => void): unknown;
  on(event: 'message', listener: (data: WsRawData) => void): unknown;
  on(event: 'close', listener: (code: number, reason: Buffer | string) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  removeAllListeners?(event?: string): unknown;
}

export interface LogMethod {
  (obj: Record<string, unknown>, msg?: string): void;
  (msg: string): void;
}

export interface LoggerLike {
  info: LogMethod;
  warn: LogMethod;
  error: LogMethod;
  debug: LogMethod;
}

export interface TimerOverrides {
  helloTimeoutMs?: number;
  pingIntervalMs?: number;
  pingJitterMs?: number;
  pongTimeoutMs?: number;
  maxPingRetries?: number;
  pingRetryDelaysMs?: number[];
  resumeRetryDelaysMs?: number[];
  freshReconnectBaseDelayMs?: number;
  freshReconnectMaxDelayMs?: number;
  random?: () => number;
}

export const DEFAULT_MAX_EVENT_BUFFER_SIZE = 256;
const RECONNECT_METRICS_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface KookWsClientOptions {
  restClient: Pick<KookRestClient, 'getGatewayUrl'>;
  onEvent: (event: KookEventPayload) => void | Promise<void>;
  logger: LoggerLike;
  createWebSocket?: (url: string) => WsLike;
  timers?: TimerOverrides;
  maxEventBufferSize?: number;
  nowMs?: () => number;
}

export interface KookWsState {
  connected: boolean;
  sessionId: string | null;
  lastSn: number;
}

export interface KookWsMetrics {
  connected: boolean;
  lastHeartbeatLatencyMs: number | null;
  reconnectCount24h: number;
}

interface ResolvedTimers {
  helloTimeoutMs: number;
  pingIntervalMs: number;
  pingJitterMs: number;
  pongTimeoutMs: number;
  maxPingRetries: number;
  pingRetryDelaysMs: number[];
  resumeRetryDelaysMs: number[];
  freshReconnectBaseDelayMs: number;
  freshReconnectMaxDelayMs: number;
  random: () => number;
}

const DEFAULT_TIMERS: ResolvedTimers = {
  helloTimeoutMs: 6_000,
  pingIntervalMs: 30_000,
  pingJitterMs: 5_000,
  pongTimeoutMs: 6_000,
  maxPingRetries: 2,
  pingRetryDelaysMs: [2_000, 4_000],
  resumeRetryDelaysMs: [8_000, 16_000],
  freshReconnectBaseDelayMs: 2_000,
  freshReconnectMaxDelayMs: 60_000,
  random: () => Math.random(),
};

interface KookSignalFrame {
  s?: unknown;
  d?: unknown;
  sn?: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function rawDataToString(data: WsRawData): string {
  if (typeof data === 'string') {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString('utf8');
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString('utf8');
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString('utf8');
  }
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
}

function buildResumeUrl(gatewayUrl: string, lastSn: number, sessionId: string): string {
  const parsed = new URL(gatewayUrl);
  parsed.searchParams.set('resume', '1');
  parsed.searchParams.set('sn', String(lastSn));
  parsed.searchParams.set('session_id', sessionId);
  return parsed.toString();
}

function redactGatewayUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    const withoutQueryOrHash = rawUrl.split(/[?#]/, 1)[0] ?? '';
    const sanitized = withoutQueryOrHash
      .replace(/(^|:\/\/)[^/\s]+@/g, '$1***@')
      .replace(/([a-z0-9_-]*token|session_id)=([^&\s]+)/gi, '$1=***')
      .trim();
    return sanitized.length > 0 ? sanitized : '[redacted]';
  }
}

function sanitizeLogError(err: unknown): { name: string; message: string; code?: string } {
  if (err instanceof Error) {
    const code =
      typeof (err as Error & { code?: unknown }).code === 'string'
        ? (err as Error & { code?: string }).code
        : undefined;
    const message = err.message
      .replace(/(^|:\/\/)[^/\s]+@/g, '$1***@')
      .replace(/([?&;,\s]|^)([a-z0-9_-]*token|session_id)=([^&\s]+)/gi, '$1$2=***');
    return code ? { name: err.name, message, code } : { name: err.name, message };
  }
  return { name: 'Error', message: redactGatewayUrl(String(err)) };
}

function defaultCreateWebSocket(url: string): WsLike {
  return new WebSocket(url);
}

export class KookWsClient {
  private readonly restClient: Pick<KookRestClient, 'getGatewayUrl'>;
  private readonly onEvent: (event: KookEventPayload) => void | Promise<void>;
  private readonly logger: LoggerLike;
  private readonly createWebSocket: (url: string) => WsLike;
  private readonly timers: ResolvedTimers;
  private readonly maxEventBufferSize: number;
  private readonly nowMs: () => number;

  private activeSocket: WsLike | null = null;
  private isResuming = false;
  private gatewayUrl: string | null = null;
  private sessionId: string | null = null;
  private lastSn = 0;
  private connected = false;
  private started = false;
  private stopped = true;
  private connectionEpoch = 0;

  private pingRetryCount = 0;
  private resumeAttempt = 0;
  private freshBackoffAttempt = 0;
  private lastPingSentAtMs: number | null = null;
  private lastHeartbeatLatencyMs: number | null = null;
  private readonly reconnectTimestampsMs: number[] = [];

  private readonly eventBuffer = new Map<number, KookEventPayload>();

  private helloTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setTimeout> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;
  private pingRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: KookWsClientOptions) {
    const maxEventBufferSize = options.maxEventBufferSize ?? DEFAULT_MAX_EVENT_BUFFER_SIZE;
    if (!Number.isInteger(maxEventBufferSize) || maxEventBufferSize < 1) {
      throw new RangeError(
        `KookWsClient maxEventBufferSize must be a positive integer, got ${maxEventBufferSize}`,
      );
    }

    this.restClient = options.restClient;
    this.onEvent = options.onEvent;
    this.logger = options.logger;
    this.createWebSocket = options.createWebSocket ?? defaultCreateWebSocket;
    this.maxEventBufferSize = maxEventBufferSize;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.timers = {
      helloTimeoutMs: options.timers?.helloTimeoutMs ?? DEFAULT_TIMERS.helloTimeoutMs,
      pingIntervalMs: options.timers?.pingIntervalMs ?? DEFAULT_TIMERS.pingIntervalMs,
      pingJitterMs: options.timers?.pingJitterMs ?? DEFAULT_TIMERS.pingJitterMs,
      pongTimeoutMs: options.timers?.pongTimeoutMs ?? DEFAULT_TIMERS.pongTimeoutMs,
      maxPingRetries: options.timers?.maxPingRetries ?? DEFAULT_TIMERS.maxPingRetries,
      pingRetryDelaysMs:
        options.timers?.pingRetryDelaysMs !== undefined
          ? [...options.timers.pingRetryDelaysMs]
          : [...DEFAULT_TIMERS.pingRetryDelaysMs],
      resumeRetryDelaysMs:
        options.timers?.resumeRetryDelaysMs !== undefined
          ? [...options.timers.resumeRetryDelaysMs]
          : [...DEFAULT_TIMERS.resumeRetryDelaysMs],
      freshReconnectBaseDelayMs:
        options.timers?.freshReconnectBaseDelayMs ?? DEFAULT_TIMERS.freshReconnectBaseDelayMs,
      freshReconnectMaxDelayMs:
        options.timers?.freshReconnectMaxDelayMs ?? DEFAULT_TIMERS.freshReconnectMaxDelayMs,
      random: options.timers?.random ?? DEFAULT_TIMERS.random,
    };
  }

  async start(): Promise<void> {
    if (this.started) {
      return;
    }
    this.stopped = false;
    this.started = true;
    this.resetSessionState();
    this.freshBackoffAttempt = 0;
    await this.connectFresh();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.started = false;
    this.connectionEpoch += 1;
    this.clearAllTimers();
    this.closeActiveSocket(1000, 'Client stopped');
    this.eventBuffer.clear();
    this.pingRetryCount = 0;
    this.resumeAttempt = 0;
    this.freshBackoffAttempt = 0;
    this.lastPingSentAtMs = null;
  }

  getState(): KookWsState {
    return {
      connected: this.connected,
      sessionId: this.sessionId,
      lastSn: this.lastSn,
    };
  }

  getMetrics(): KookWsMetrics {
    this.pruneReconnectTimestamps(this.nowMs());
    return {
      connected: this.connected,
      lastHeartbeatLatencyMs: this.lastHeartbeatLatencyMs,
      reconnectCount24h: this.reconnectTimestampsMs.length,
    };
  }

  private recordReconnect(): void {
    const now = this.nowMs();
    this.reconnectTimestampsMs.push(now);
    this.pruneReconnectTimestamps(now);
  }

  private pruneReconnectTimestamps(now: number): void {
    const cutoff = now - RECONNECT_METRICS_WINDOW_MS;
    while (this.reconnectTimestampsMs.length > 0 && this.reconnectTimestampsMs[0]! <= cutoff) {
      this.reconnectTimestampsMs.shift();
    }
  }

  private resetSessionState(): void {
    this.lastSn = 0;
    this.sessionId = null;
    this.gatewayUrl = null;
    this.isResuming = false;
    this.connected = false;
    this.pingRetryCount = 0;
    this.resumeAttempt = 0;
    this.eventBuffer.clear();
  }

  private async connectFresh(): Promise<void> {
    if (this.stopped) {
      return;
    }
    const epoch = ++this.connectionEpoch;
    this.clearAllTimers();
    this.closeActiveSocket(1000, 'Reconnecting fresh');

    let url: string;
    try {
      url = await this.restClient.getGatewayUrl();
    } catch (err) {
      if (this.stopped || epoch !== this.connectionEpoch) {
        return;
      }
      this.logger.error({ err: sanitizeLogError(err) }, 'Failed to fetch KOOK gateway URL');
      this.scheduleFreshReconnect();
      return;
    }

    if (this.stopped || epoch !== this.connectionEpoch) {
      return;
    }

    this.gatewayUrl = url;
    this.openSocket(url, { isResume: false });
  }

  private connectResume(): void {
    if (this.stopped) {
      return;
    }
    if (!this.gatewayUrl || !this.sessionId) {
      this.resetSessionState();
      this.scheduleFreshReconnect();
      return;
    }

    let resumeUrl: string;
    try {
      resumeUrl = buildResumeUrl(this.gatewayUrl, this.lastSn, this.sessionId);
    } catch (err) {
      this.logger.error(
        {
          err: sanitizeLogError(err),
          gatewayUrl: redactGatewayUrl(this.gatewayUrl),
        },
        'Invalid cached KOOK gateway URL',
      );
      this.resetSessionState();
      this.scheduleFreshReconnect();
      return;
    }

    this.openSocket(resumeUrl, { isResume: true });
  }

  private openSocket(url: string, options: { isResume: boolean }): void {
    if (this.stopped) {
      return;
    }
    this.closeActiveSocket(1000, 'Replacing socket');

    let socket: WsLike;
    try {
      socket = this.createWebSocket(url);
    } catch (err) {
      this.logger.error(
        { err: sanitizeLogError(err), isResume: options.isResume },
        'Failed to construct KOOK WebSocket',
      );
      if (options.isResume) {
        this.scheduleResumeOrFresh();
      } else {
        this.resetSessionState();
        this.scheduleFreshReconnect();
      }
      return;
    }

    this.activeSocket = socket;
    this.isResuming = options.isResume;
    this.connected = false;

    const armHelloTimeout = (): void => {
      this.clearHelloTimer();
      this.helloTimer = setTimeout(() => {
        this.helloTimer = null;
        if (socket !== this.activeSocket || this.stopped) {
          return;
        }
        this.logger.warn(
          { isResume: options.isResume, timeoutMs: this.timers.helloTimeoutMs },
          'KOOK WebSocket handshake timed out',
        );
        this.terminateActiveSocket('Handshake timeout');
        if (options.isResume) {
          this.scheduleResumeOrFresh();
        } else {
          this.resetSessionState();
          this.scheduleFreshReconnect();
        }
      }, this.timers.helloTimeoutMs);
    };

    armHelloTimeout();

    socket.on('open', () => {
      if (socket !== this.activeSocket || this.stopped) {
        return;
      }
      this.logger.debug({ isResume: options.isResume }, 'KOOK WebSocket transport opened');
      if (!this.connected) {
        armHelloTimeout();
      }
    });

    socket.on('message', (data) => {
      if (socket !== this.activeSocket || this.stopped) {
        return;
      }
      this.handleRawMessage(data, options.isResume);
    });

    socket.on('error', (err) => {
      if (socket !== this.activeSocket || this.stopped) {
        return;
      }
      this.logger.warn(
        { err: sanitizeLogError(err), isResume: options.isResume },
        'KOOK WebSocket error',
      );
    });

    socket.on('close', (code, reason) => {
      if (socket !== this.activeSocket || this.stopped) {
        return;
      }
      const reasonText = typeof reason === 'string' ? reason : reason.toString('utf8');
      this.logger.warn(
        { code, reason: reasonText, isResume: options.isResume },
        'KOOK WebSocket closed unexpectedly',
      );
      this.activeSocket = null;
      this.isResuming = false;
      this.connected = false;
      this.clearHelloTimer();
      this.clearHeartbeatTimers();
      this.scheduleResumeOrFresh();
    });
  }

  private handleRawMessage(data: WsRawData, isResume: boolean): void {
    let raw: unknown;
    try {
      raw = JSON.parse(rawDataToString(data));
    } catch (err) {
      this.logger.warn({ err }, 'Failed to parse KOOK WebSocket JSON frame');
      return;
    }

    const frame = asRecord(raw) as KookSignalFrame | null;
    if (!frame || typeof frame.s !== 'number') {
      this.logger.warn({ frame: raw }, 'Ignoring malformed KOOK WebSocket frame');
      return;
    }

    switch (frame.s) {
      case 0:
        this.handleEventSignal(frame.sn, frame.d);
        break;
      case 1:
        this.handleHelloSignal(asRecord(frame.d), isResume);
        break;
      case 3:
        this.handlePongSignal();
        break;
      case 5:
        this.handleReconnectSignal(asRecord(frame.d));
        break;
      case 6:
        this.handleResumeAckSignal(asRecord(frame.d));
        break;
      default:
        this.logger.debug({ signal: frame.s }, 'Ignoring unhandled KOOK WebSocket signal');
        break;
    }
  }

  private handleHelloSignal(d: Record<string, unknown> | null, isResume: boolean): void {
    this.clearHelloTimer();

    const code = typeof d?.code === 'number' ? d.code : -1;
    if (code !== 0) {
      this.logger.error({ code, d }, 'KOOK WebSocket HELLO rejected');
      this.resetSessionState();
      this.closeActiveSocket(1000, `HELLO error ${code}`);
      this.scheduleFreshReconnect();
      return;
    }

    const sessionId =
      typeof d?.session_id === 'string' && d.session_id.length > 0
        ? d.session_id
        : this.sessionId;
    if (!sessionId) {
      this.logger.error({ d }, 'KOOK WebSocket HELLO missing session_id');
      this.resetSessionState();
      this.closeActiveSocket(1000, 'HELLO missing session_id');
      this.scheduleFreshReconnect();
      return;
    }

    this.sessionId = sessionId;
    this.connected = true;
    // During a resume connection, leave resumeAttempt reset strictly to s:6 RESUME ACK
    // so repeated disconnects between s:1 HELLO and s:6 still advance backoff to fresh fallback.
    if (!isResume && !this.isResuming) {
      this.resumeAttempt = 0;
      this.freshBackoffAttempt = 0;
    }
    this.pingRetryCount = 0;
    this.logger.info(
      { sessionId: this.sessionId, lastSn: this.lastSn, isResume },
      'KOOK WebSocket HELLO accepted',
    );
    this.clearHeartbeatTimers();
    this.scheduleNextPing();
  }

  private handleEventSignal(rawSn: unknown, rawPayload: unknown): void {
    if (typeof rawSn !== 'number' || !Number.isInteger(rawSn) || rawSn < 1) {
      this.logger.warn({ sn: rawSn }, 'Ignoring KOOK event frame with invalid sn');
      return;
    }
    const payload = asRecord(rawPayload) as KookEventPayload | null;
    if (!payload) {
      this.logger.warn({ sn: rawSn }, 'Ignoring KOOK event frame with invalid payload');
      return;
    }

    if (rawSn <= this.lastSn) {
      this.logger.debug({ sn: rawSn, lastSn: this.lastSn }, 'Dropping duplicate/stale KOOK event');
      return;
    }

    if (rawSn > this.lastSn + 1) {
      if (!this.eventBuffer.has(rawSn)) {
        if (this.eventBuffer.size >= this.maxEventBufferSize) {
          this.logger.warn(
            {
              sn: rawSn,
              lastSn: this.lastSn,
              bufferedCount: this.eventBuffer.size,
              maxEventBufferSize: this.maxEventBufferSize,
            },
            'KOOK WebSocket event buffer overflow; resetting session and reconnecting fresh',
          );
          this.resetSessionState();
          this.terminateActiveSocket('Event buffer overflow');
          this.scheduleFreshReconnect();
          return;
        }
        this.eventBuffer.set(rawSn, payload);
      }
      return;
    }

    // rawSn === this.lastSn + 1: advance lastSn and drain consecutive buffered events strictly in order
    this.lastSn = rawSn;
    const toDispatch: Array<{ sn: number; payload: KookEventPayload }> = [
      { sn: rawSn, payload },
    ];

    while (this.eventBuffer.has(this.lastSn + 1)) {
      const nextSn = this.lastSn + 1;
      const buffered = this.eventBuffer.get(nextSn)!;
      this.eventBuffer.delete(nextSn);
      this.lastSn = nextSn;
      toDispatch.push({ sn: nextSn, payload: buffered });
    }

    for (const item of toDispatch) {
      if (this.stopped) {
        break;
      }
      this.dispatchEventSafely(item.sn, item.payload);
    }
  }

  private dispatchEventSafely(sn: number, payload: KookEventPayload): void {
    try {
      const result = this.onEvent(payload);
      if (result && typeof (result as PromiseLike<void>).then === 'function') {
        void Promise.resolve(result).catch((err: unknown) => {
          this.logger.error(
            { err, sn, msgId: payload.msg_id },
            'Unhandled async error in KOOK event handler',
          );
        });
      }
    } catch (err) {
      this.logger.error(
        { err, sn, msgId: payload.msg_id },
        'Unhandled sync error in KOOK event handler',
      );
    }
  }

  private handlePongSignal(): void {
    if (!this.connected) {
      return;
    }
    if (this.lastPingSentAtMs !== null) {
      this.lastHeartbeatLatencyMs = Math.max(0, this.nowMs() - this.lastPingSentAtMs);
      this.lastPingSentAtMs = null;
    }
    this.clearHeartbeatTimers();
    this.pingRetryCount = 0;
    this.logger.debug(
      { lastSn: this.lastSn, latencyMs: this.lastHeartbeatLatencyMs },
      'KOOK WebSocket PONG received',
    );
    this.scheduleNextPing();
  }

  private handleReconnectSignal(d: Record<string, unknown> | null): void {
    this.logger.warn(
      { code: d?.code, err: d?.err, prevSessionId: this.sessionId, prevLastSn: this.lastSn },
      'Received KOOK s:5 RECONNECT; clearing session state and reconnecting fresh',
    );
    this.resetSessionState();
    this.freshBackoffAttempt = 0;
    this.clearReconnectTimer();
    this.closeActiveSocket(1000, 'KOOK server RECONNECT');
    if (!this.stopped) {
      this.recordReconnect();
      void this.connectFresh();
    }
  }

  private handleResumeAckSignal(d: Record<string, unknown> | null): void {
    this.clearHelloTimer();
    if (typeof d?.session_id === 'string' && d.session_id.length > 0) {
      this.sessionId = d.session_id;
    }
    this.isResuming = false;
    this.connected = true;
    this.resumeAttempt = 0;
    this.freshBackoffAttempt = 0;
    this.pingRetryCount = 0;
    this.logger.info(
      { sessionId: this.sessionId, lastSn: this.lastSn },
      'KOOK WebSocket RESUME ACK received',
    );
    this.clearHeartbeatTimers();
    this.scheduleNextPing();
  }

  private scheduleNextPing(): void {
    if (this.stopped || !this.connected || !this.activeSocket) {
      return;
    }
    this.clearHeartbeatTimers();

    const jitterOffset =
      this.timers.pingJitterMs > 0
        ? Math.round((this.timers.random() * 2 - 1) * this.timers.pingJitterMs)
        : 0;
    const delayMs = Math.max(1, this.timers.pingIntervalMs + jitterOffset);

    this.pingTimer = setTimeout(() => {
      this.pingTimer = null;
      this.sendPing();
    }, delayMs);
  }

  private sendPing(): void {
    if (this.stopped || !this.connected || !this.activeSocket) {
      return;
    }
    this.clearHeartbeatTimers();

    const payload = JSON.stringify({ s: 2, sn: this.lastSn });
    try {
      this.activeSocket.send(payload);
      this.lastPingSentAtMs = this.nowMs();
    } catch (err) {
      this.lastPingSentAtMs = null;
      this.logger.warn({ err }, 'Failed to send KOOK WebSocket PING; scheduling resume');
      this.terminateActiveSocket('PING send failed');
      this.scheduleResumeOrFresh();
      return;
    }

    this.pongTimer = setTimeout(() => {
      this.pongTimer = null;
      this.handlePongTimeout();
    }, this.timers.pongTimeoutMs);
  }

  private handlePongTimeout(): void {
    if (this.stopped || !this.connected || !this.activeSocket) {
      return;
    }

    if (this.pingRetryCount < this.timers.maxPingRetries) {
      const retryIndex = this.pingRetryCount;
      this.pingRetryCount += 1;
      const retryDelayMs =
        this.timers.pingRetryDelaysMs[retryIndex] ??
        this.timers.pingRetryDelaysMs[this.timers.pingRetryDelaysMs.length - 1] ??
        2_000;

      this.logger.warn(
        {
          retry: this.pingRetryCount,
          maxPingRetries: this.timers.maxPingRetries,
          retryDelayMs,
        },
        'KOOK WebSocket PONG timeout; retrying PING',
      );
      this.pingRetryTimer = setTimeout(() => {
        this.pingRetryTimer = null;
        this.sendPing();
      }, retryDelayMs);
      return;
    }

    this.logger.warn(
      { sessionId: this.sessionId, lastSn: this.lastSn },
      'KOOK WebSocket PONG retries exhausted; terminating socket and resuming',
    );
    this.terminateActiveSocket('PONG timeout');
    this.scheduleResumeOrFresh();
  }

  private scheduleResumeOrFresh(): void {
    if (this.stopped) {
      return;
    }
    this.clearReconnectTimer();

    const canResume =
      this.sessionId !== null &&
      this.gatewayUrl !== null &&
      this.resumeAttempt < this.timers.resumeRetryDelaysMs.length;

    if (canResume) {
      const delayMs = this.timers.resumeRetryDelaysMs[this.resumeAttempt]!;
      this.resumeAttempt += 1;
      this.recordReconnect();
      this.logger.info(
        {
          attempt: this.resumeAttempt,
          delayMs,
          sessionId: this.sessionId,
          lastSn: this.lastSn,
        },
        'Scheduling KOOK WebSocket RESUME attempt',
      );
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.connectResume();
      }, delayMs);
      return;
    }

    this.resetSessionState();
    this.scheduleFreshReconnect();
  }

  private scheduleFreshReconnect(): void {
    if (this.stopped) {
      return;
    }
    this.clearReconnectTimer();

    const exp = Math.min(this.freshBackoffAttempt, 30);
    const delayMs = Math.min(
      this.timers.freshReconnectBaseDelayMs * 2 ** exp,
      this.timers.freshReconnectMaxDelayMs,
    );
    this.freshBackoffAttempt += 1;
    this.recordReconnect();

    this.logger.info(
      { attempt: this.freshBackoffAttempt, delayMs },
      'Scheduling fresh KOOK WebSocket gateway reconnect',
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectFresh();
    }, delayMs);
  }

  private closeActiveSocket(code: number, reason: string): void {
    const ws = this.activeSocket;
    this.activeSocket = null;
    this.isResuming = false;
    this.connected = false;
    this.lastPingSentAtMs = null;
    this.clearHelloTimer();
    this.clearHeartbeatTimers();
    if (!ws) {
      return;
    }
    try {
      ws.close(code, reason);
    } catch (err) {
      this.logger.debug({ err, code, reason }, 'Close failed; falling back to terminate');
      try {
        ws.terminate?.();
      } catch (termErr) {
        this.logger.debug({ err: termErr, reason }, 'Ignoring error during fallback terminate');
      }
    }
  }

  private terminateActiveSocket(reason: string): void {
    const ws = this.activeSocket;
    this.activeSocket = null;
    this.isResuming = false;
    this.connected = false;
    this.lastPingSentAtMs = null;
    this.clearHelloTimer();
    this.clearHeartbeatTimers();
    if (!ws) {
      return;
    }
    try {
      if (typeof ws.terminate === 'function') {
        ws.terminate();
      } else {
        // RFC 6455 private-use close code when terminate() is unavailable on a custom WsLike
        ws.close(4000, reason);
      }
    } catch (err) {
      this.logger.debug({ err, reason }, 'Ignoring error while terminating KOOK WebSocket');
    }
  }

  private clearHelloTimer(): void {
    if (this.helloTimer !== null) {
      clearTimeout(this.helloTimer);
      this.helloTimer = null;
    }
  }

  private clearHeartbeatTimers(): void {
    if (this.pingTimer !== null) {
      clearTimeout(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.pongTimer !== null) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
    if (this.pingRetryTimer !== null) {
      clearTimeout(this.pingRetryTimer);
      this.pingRetryTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearAllTimers(): void {
    this.clearHelloTimer();
    this.clearHeartbeatTimers();
    this.clearReconnectTimer();
  }
}
