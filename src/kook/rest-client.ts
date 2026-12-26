import type { KookQuotaGuardLike } from './quota-guard.js';

const DEFAULT_BASE_URL = 'https://www.kookapp.cn';
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_RETRIES = 3;
const BASE_BACKOFF_MS = 500;
const MAX_RETRY_AFTER_MS = 60_000;
const DEFAULT_MAX_CONCURRENT_REQUESTS = 4;
const UNIX_TIMESTAMP_THRESHOLD_SEC = 1_000_000_000;

export interface KookRestClientOptions {
  botToken: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  sleepMs?: (ms: number) => Promise<void>;
  maxConcurrentRequests?: number;
  maxRateLimitWaitMs?: number;
  nowMs?: () => number;
  quotaGuard?: KookQuotaGuardLike;
}

export interface SendChannelImageOptions {
  replyMsgId?: string;
}

export interface SendChannelMessageOptions {
  quoteMsgId?: string;
  replyMsgId?: string;
  tempTargetId?: string;
  type?: 1 | 9 | 10;
}

export interface SendDirectMessageOptions {
  type?: 1 | 9 | 10;
  quoteMsgId?: string;
  replyMsgId?: string;
}

export interface KookCurrentUser {
  id: string;
  username: string;
  clientId?: string | null;
}

export interface KookGuildListItem {
  id: string;
  name: string;
  userId: string;
  icon?: string;
  topic?: string;
  region?: string;
  defaultChannelId?: string;
  welcomeChannelId?: string;
}

export interface KookGuildListResponse {
  items: KookGuildListItem[];
  meta: {
    page: number;
    pageTotal: number;
    pageSize: number;
    total: number;
  };
}

export interface KookUserChatSession {
  chatCode: string;
  isFriend: boolean;
  isBlocked: boolean;
  isTargetBlocked: boolean;
}

export interface KookGuildRole {
  roleId: number;
  name: string;
  permissions: number;
}

export interface KookGuildChannelSummary {
  id: string;
  name: string;
  type: number;
  isCategory: boolean;
  parentId?: string;
}

export interface KookGuildView {
  id: string;
  name: string;
  userId: string;
  defaultChannelId?: string;
  roles: KookGuildRole[];
  channels: KookGuildChannelSummary[];
}

export interface KookPermissionOverwrite {
  roleId: number;
  allow: number;
  deny: number;
}

export interface KookPermissionUser {
  userId: string;
  allow: number;
  deny: number;
}

export interface KookChannelView {
  id: string;
  guildId: string;
  name: string;
  type: number;
  permissionOverwrites: KookPermissionOverwrite[];
  permissionUsers: KookPermissionUser[];
}

export interface KookUserView {
  id: string;
  username: string;
  nickname?: string;
  roles: number[];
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

function parseRetryAfterMs(
  headerValue: string | null,
  nowMs: number,
  maxWaitMs: number,
): number | null {
  if (!headerValue) {
    return null;
  }
  const trimmed = headerValue.trim();
  if (!trimmed) {
    return null;
  }

  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.ceil(seconds * 1000), maxWaitMs);
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const delta = Math.max(0, parsedDate - nowMs);
    return Math.min(delta, maxWaitMs);
  }

  return null;
}

function parseRateLimitResetMs(
  headerValue: string | null,
  nowMs: number,
  maxWaitMs: number,
): number | null {
  if (!headerValue) {
    return null;
  }
  const trimmed = headerValue.trim();
  if (!trimmed) {
    return null;
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) {
    return null;
  }
  // KOOK documents X-Rate-Limit-Reset as delta seconds, while some gateways emit Unix epoch seconds.
  const deltaMs =
    value > UNIX_TIMESTAMP_THRESHOLD_SEC
      ? Math.max(0, Math.ceil(value * 1000 - nowMs))
      : Math.ceil(value * 1000);
  return Math.min(deltaMs, maxWaitMs);
}

function parseOptionalHeaderNumber(headerValue: string | null): number | null {
  if (!headerValue) {
    return null;
  }
  const trimmed = headerValue.trim();
  if (!trimmed) {
    return null;
  }
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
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

function asFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  return null;
}

function asOptionalNonEmptyString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0) {
    return value;
  }
  return undefined;
}

function requireStringField(
  record: Record<string, unknown> | null,
  field: string,
  endpoint: string,
): string {
  const value = record?.[field];
  if (typeof value !== 'string' || value.length === 0) {
    throw new KookApiError(
      `KOOK API ${endpoint} succeeded (code=0) but returned missing data.${field}`,
      { endpoint, code: 0 },
    );
  }
  return value;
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
  private readonly maxConcurrentRequests: number;
  private readonly maxRateLimitWaitMs: number;
  private readonly nowMs: () => number;
  private readonly quotaGuard?: KookQuotaGuardLike;

  private activeRequests = 0;
  private readonly slotWaiters: Array<() => void> = [];
  private rateLimitBlockedUntilMs = 0;

  constructor(options: KookRestClientOptions) {
    const token = options.botToken.trim();
    if (token.length === 0) {
      throw new Error('KookRestClient requires a non-empty botToken');
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1) {
      throw new RangeError(`KookRestClient timeoutMs must be >= 1, got ${timeoutMs}`);
    }

    const maxConcurrentRequests =
      options.maxConcurrentRequests ?? DEFAULT_MAX_CONCURRENT_REQUESTS;
    if (!Number.isInteger(maxConcurrentRequests) || maxConcurrentRequests < 1) {
      throw new RangeError(
        `KookRestClient maxConcurrentRequests must be a positive integer, got ${maxConcurrentRequests}`,
      );
    }

    const maxRateLimitWaitMs = options.maxRateLimitWaitMs ?? MAX_RETRY_AFTER_MS;
    if (!Number.isFinite(maxRateLimitWaitMs) || maxRateLimitWaitMs < 0) {
      throw new RangeError(
        `KookRestClient maxRateLimitWaitMs must be >= 0, got ${maxRateLimitWaitMs}`,
      );
    }

    this.botToken = token;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.sleepMs = options.sleepMs ?? defaultSleepMs;
    this.maxConcurrentRequests = maxConcurrentRequests;
    this.maxRateLimitWaitMs = maxRateLimitWaitMs;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.quotaGuard = options.quotaGuard;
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

    return requireStringField(asRecord(data), 'url', endpoint);
  }

  async sendChannelImage(
    channelId: string,
    imageUrl: string,
    options?: SendChannelImageOptions,
  ): Promise<{ msgId: string }> {
    const endpoint = '/api/v3/message/create';
    const body: Record<string, unknown> = {
      type: 2,
      target_id: channelId,
      content: imageUrl,
    };
    const replyMsgId = options?.replyMsgId?.trim();
    if (replyMsgId) {
      body.reply_msg_id = replyMsgId;
    }
    const data = await this.postJson(endpoint, body);
    const msgId = requireStringField(asRecord(data), 'msg_id', endpoint);
    this.quotaGuard?.recordSend({
      channelId,
      kind: replyMsgId ? 'discounted_reply' : 'billed',
    });
    return { msgId };
  }

  async sendChannelMessage(
    channelId: string,
    content: string,
    options?: string | SendChannelMessageOptions,
  ): Promise<{ msgId: string }> {
    const endpoint = '/api/v3/message/create';
    const resolvedOptions: SendChannelMessageOptions =
      typeof options === 'string' ? { quoteMsgId: options } : (options ?? {});

    const body: Record<string, unknown> = {
      type: resolvedOptions.type ?? 9,
      target_id: channelId,
      content,
    };
    if (resolvedOptions.quoteMsgId) {
      body.quote = resolvedOptions.quoteMsgId;
    }
    if (resolvedOptions.replyMsgId) {
      body.reply_msg_id = resolvedOptions.replyMsgId;
    }
    if (resolvedOptions.tempTargetId) {
      body.temp_target_id = resolvedOptions.tempTargetId;
    }

    const data = await this.postJson(endpoint, body);
    const msgId = requireStringField(asRecord(data), 'msg_id', endpoint);
    this.quotaGuard?.recordSend({
      channelId,
      kind: resolvedOptions.tempTargetId
        ? 'free_temp'
        : resolvedOptions.replyMsgId
          ? 'discounted_reply'
          : 'billed',
    });
    return { msgId };
  }

  async deleteChannelMessage(msgId: string): Promise<void> {
    const endpoint = '/api/v3/message/delete';
    await this.postJson(endpoint, { msg_id: msgId });
  }

  async createUserChat(targetUserId: string): Promise<KookUserChatSession> {
    const endpoint = '/api/v3/user-chat/create';
    const data = await this.postJson(endpoint, { target_id: targetUserId });
    const record = asRecord(data);
    return {
      chatCode: requireStringField(record, 'code', endpoint),
      isFriend: Boolean(record?.is_friend),
      isBlocked: Boolean(record?.is_blocked),
      isTargetBlocked: Boolean(record?.is_target_blocked),
    };
  }

  async sendDirectMessage(
    chatCode: string,
    content: string,
    options?: SendDirectMessageOptions,
  ): Promise<{ msgId: string }> {
    const trimmedChatCode = chatCode.trim();
    if (trimmedChatCode.length === 0) {
      throw new Error('KookRestClient sendDirectMessage requires a non-empty chatCode');
    }

    const endpoint = '/api/v3/direct-message/create';
    // Always pass chat_code (avoids kaiheila/api-docs#195) and default type to 9 (KOOK omits -> 1).
    const body: Record<string, unknown> = {
      type: options?.type ?? 9,
      chat_code: trimmedChatCode,
      content,
    };
    if (options?.quoteMsgId) {
      body.quote = options.quoteMsgId;
    }
    if (options?.replyMsgId) {
      body.reply_msg_id = options.replyMsgId;
    }

    const data = await this.postJson(endpoint, body);
    const msgId = requireStringField(asRecord(data), 'msg_id', endpoint);
    this.quotaGuard?.recordSend({
      channelId: null,
      kind: options?.replyMsgId ? 'discounted_reply' : 'billed',
    });
    return { msgId };
  }

  async getCurrentUser(): Promise<KookCurrentUser> {
    const endpoint = '/api/v3/user/me';
    const record = asRecord(await this.getJson(endpoint));
    const rawClientId = record?.client_id;
    const clientId =
      typeof rawClientId === 'string' && rawClientId.trim().length > 0
        ? rawClientId.trim()
        : rawClientId === null
          ? null
          : undefined;
    return {
      id: requireStringField(record, 'id', endpoint),
      username: typeof record?.username === 'string' ? record.username : '',
      ...(clientId !== undefined ? { clientId } : {}),
    };
  }

  async getGuildList(page = 1, pageSize = 50): Promise<KookGuildListResponse> {
    if (!Number.isInteger(page) || page < 1) {
      throw new RangeError(`KookRestClient getGuildList page must be a positive integer, got ${page}`);
    }
    if (!Number.isInteger(pageSize) || pageSize < 1) {
      throw new RangeError(
        `KookRestClient getGuildList pageSize must be a positive integer, got ${pageSize}`,
      );
    }

    const endpoint = `/api/v3/guild/list?page=${encodeURIComponent(String(page))}&page_size=${encodeURIComponent(String(pageSize))}`;
    const record = asRecord(await this.getJson(endpoint));

    const items: KookGuildListItem[] = [];
    if (Array.isArray(record?.items)) {
      for (const rawItem of record.items) {
        const item = asRecord(rawItem);
        const id = asOptionalNonEmptyString(item?.id);
        if (!item || !id) {
          continue;
        }
        const icon = asOptionalNonEmptyString(item.icon);
        const topic = asOptionalNonEmptyString(item.topic);
        const region = asOptionalNonEmptyString(item.region);
        const defaultChannelId = asOptionalNonEmptyString(item.default_channel_id);
        const welcomeChannelId = asOptionalNonEmptyString(item.welcome_channel_id);
        items.push({
          id,
          name: typeof item.name === 'string' ? item.name : '',
          userId: typeof item.user_id === 'string' ? item.user_id : '',
          ...(icon !== undefined ? { icon } : {}),
          ...(topic !== undefined ? { topic } : {}),
          ...(region !== undefined ? { region } : {}),
          ...(defaultChannelId !== undefined ? { defaultChannelId } : {}),
          ...(welcomeChannelId !== undefined ? { welcomeChannelId } : {}),
        });
      }
    }

    const metaRecord = asRecord(record?.meta);
    return {
      items,
      meta: {
        page: asFiniteNumber(metaRecord?.page) ?? page,
        pageTotal: asFiniteNumber(metaRecord?.page_total) ?? (items.length > 0 ? 1 : 0),
        pageSize: asFiniteNumber(metaRecord?.page_size) ?? pageSize,
        total: asFiniteNumber(metaRecord?.total) ?? items.length,
      },
    };
  }

  async leaveGuild(guildId: string): Promise<void> {
    const trimmedGuildId = guildId.trim();
    if (trimmedGuildId.length === 0) {
      throw new Error('KookRestClient leaveGuild requires a non-empty guildId');
    }
    const endpoint = '/api/v3/guild/leave';
    await this.postJson(endpoint, { guild_id: trimmedGuildId });
  }

  async getGuildView(guildId: string): Promise<KookGuildView> {
    const endpoint = `/api/v3/guild/view?guild_id=${encodeURIComponent(guildId)}`;
    const record = asRecord(await this.getJson(endpoint));

    const roles: KookGuildRole[] = [];
    if (Array.isArray(record?.roles)) {
      for (const rawRole of record.roles) {
        const role = asRecord(rawRole);
        const roleId = asFiniteNumber(role?.role_id);
        if (!role || roleId === null) {
          continue;
        }
        roles.push({
          roleId,
          name: typeof role.name === 'string' ? role.name : '',
          permissions: asFiniteNumber(role.permissions) ?? 0,
        });
      }
    }

    const channels: KookGuildChannelSummary[] = [];
    if (Array.isArray(record?.channels)) {
      for (const rawChannel of record.channels) {
        const ch = asRecord(rawChannel);
        const id = asOptionalNonEmptyString(ch?.id);
        if (!ch || !id) {
          continue;
        }
        const parentId = asOptionalNonEmptyString(ch.parent_id);
        channels.push({
          id,
          name: typeof ch.name === 'string' ? ch.name : '',
          type: asFiniteNumber(ch.type) ?? 0,
          isCategory: Boolean(ch.is_category),
          ...(parentId !== undefined ? { parentId } : {}),
        });
      }
    }

    const defaultChannelId = asOptionalNonEmptyString(record?.default_channel_id);
    return {
      id: requireStringField(record, 'id', endpoint),
      name: typeof record?.name === 'string' ? record.name : '',
      userId: requireStringField(record, 'user_id', endpoint),
      ...(defaultChannelId !== undefined ? { defaultChannelId } : {}),
      roles,
      channels,
    };
  }

  async getChannelView(channelId: string): Promise<KookChannelView> {
    const endpoint = `/api/v3/channel/view?target_id=${encodeURIComponent(channelId)}`;
    const record = asRecord(await this.getJson(endpoint));

    const permissionOverwrites: KookPermissionOverwrite[] = [];
    if (Array.isArray(record?.permission_overwrites)) {
      for (const rawOverwrite of record.permission_overwrites) {
        const ow = asRecord(rawOverwrite);
        const roleId = asFiniteNumber(ow?.role_id);
        if (!ow || roleId === null) {
          continue;
        }
        permissionOverwrites.push({
          roleId,
          allow: asFiniteNumber(ow.allow) ?? 0,
          deny: asFiniteNumber(ow.deny) ?? 0,
        });
      }
    }

    const permissionUsers: KookPermissionUser[] = [];
    if (Array.isArray(record?.permission_users)) {
      for (const rawEntry of record.permission_users) {
        const entry = asRecord(rawEntry);
        if (!entry) {
          continue;
        }
        // Real KOOK API nests user info as `{ user: { id }, allow, deny }`; tolerate flat `user_id`.
        const nestedUser = asRecord(entry.user);
        const rawUserId =
          typeof nestedUser?.id === 'string' && nestedUser.id.trim().length > 0
            ? nestedUser.id.trim()
            : typeof entry.user_id === 'string' && entry.user_id.trim().length > 0
              ? entry.user_id.trim()
              : null;
        if (!rawUserId) {
          continue;
        }
        permissionUsers.push({
          userId: rawUserId,
          allow: asFiniteNumber(entry.allow) ?? 0,
          deny: asFiniteNumber(entry.deny) ?? 0,
        });
      }
    }

    return {
      id: requireStringField(record, 'id', endpoint),
      guildId: requireStringField(record, 'guild_id', endpoint),
      name: typeof record?.name === 'string' ? record.name : '',
      type: asFiniteNumber(record?.type) ?? 0,
      permissionOverwrites,
      permissionUsers,
    };
  }

  async getUserView(userId: string, guildId: string): Promise<KookUserView> {
    const endpoint = `/api/v3/user/view?user_id=${encodeURIComponent(userId)}&guild_id=${encodeURIComponent(guildId)}`;
    const record = asRecord(await this.getJson(endpoint));

    const roles: number[] = [];
    if (Array.isArray(record?.roles)) {
      for (const rawRoleId of record.roles) {
        const roleId = asFiniteNumber(rawRoleId);
        if (roleId !== null) {
          roles.push(roleId);
        }
      }
    }

    const nickname = asOptionalNonEmptyString(record?.nickname);
    return {
      id: requireStringField(record, 'id', endpoint),
      username: typeof record?.username === 'string' ? record.username : '',
      ...(nickname !== undefined ? { nickname } : {}),
      roles,
    };
  }

  async getGatewayUrl(): Promise<string> {
    const endpoint = '/api/v3/gateway/index?compress=0';
    const data = await this.getJson(endpoint);
    return requireStringField(asRecord(data), 'url', endpoint);
  }

  private getJson(endpoint: string): Promise<unknown> {
    return this.requestJson(endpoint, () => ({
      method: 'GET',
      headers: {
        Authorization: `Bot ${this.botToken}`,
      },
    }));
  }

  private postJson(endpoint: string, body: Record<string, unknown>): Promise<unknown> {
    const payload = JSON.stringify(body);
    return this.requestJson(endpoint, () => ({
      method: 'POST',
      headers: {
        Authorization: `Bot ${this.botToken}`,
        'Content-Type': 'application/json',
      },
      body: payload,
    }));
  }

  private async acquireSlot(): Promise<void> {
    if (this.activeRequests < this.maxConcurrentRequests) {
      this.activeRequests += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      this.slotWaiters.push(resolve);
    });
  }

  private releaseSlot(): void {
    const next = this.slotWaiters.shift();
    if (next) {
      // Hand the active slot straight to the next waiter to preserve concurrency cap atomically.
      next();
      return;
    }
    this.activeRequests = Math.max(0, this.activeRequests - 1);
  }

  private getRemainingRateLimitWaitMs(): number {
    if (this.rateLimitBlockedUntilMs <= 0) {
      return 0;
    }
    const remaining = this.rateLimitBlockedUntilMs - this.nowMs();
    if (remaining <= 0) {
      this.rateLimitBlockedUntilMs = 0;
      return 0;
    }
    return Math.min(remaining, this.maxRateLimitWaitMs);
  }

  private async waitForRateLimit(): Promise<void> {
    while (true) {
      const target = this.rateLimitBlockedUntilMs;
      const waitMs = this.getRemainingRateLimitWaitMs();
      if (waitMs <= 0) {
        return;
      }
      await this.sleepMs(waitMs);
      if (this.rateLimitBlockedUntilMs <= target) {
        this.rateLimitBlockedUntilMs = 0;
      }
    }
  }

  private async sleepWithRateLimitBlock(delayMs: number): Promise<void> {
    const target = this.nowMs() + delayMs;
    if (target > this.rateLimitBlockedUntilMs) {
      this.rateLimitBlockedUntilMs = target;
    }
    await this.sleepMs(delayMs);
    if (this.rateLimitBlockedUntilMs <= target) {
      this.rateLimitBlockedUntilMs = 0;
    }
  }

  private recordRateLimitHeaders(headers: Headers): void {
    const remaining = parseOptionalHeaderNumber(headers.get('x-rate-limit-remaining'));
    if (remaining === null || remaining > 0) {
      return;
    }
    const now = this.nowMs();
    const resetWaitMs = parseRateLimitResetMs(
      headers.get('x-rate-limit-reset'),
      now,
      this.maxRateLimitWaitMs,
    );
    if (resetWaitMs !== null && resetWaitMs > 0) {
      this.rateLimitBlockedUntilMs = Math.max(this.rateLimitBlockedUntilMs, now + resetWaitMs);
    }
  }

  private async requestJson(endpoint: string, buildInit: () => RequestInit): Promise<unknown> {
    const url = `${this.baseUrl}${endpoint}`;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      let response: Response;
      while (true) {
        await this.waitForRateLimit();
        await this.acquireSlot();
        if (this.getRemainingRateLimitWaitMs() > 0) {
          this.releaseSlot();
          continue;
        }
        break;
      }

      try {
        const fetchFn = this.fetchImpl;
        const init: RequestInit = {
          ...buildInit(),
          signal: AbortSignal.timeout(this.timeoutMs),
        };
        response = await fetchFn(url, init);
      } catch (err) {
        this.releaseSlot();
        if (attempt < MAX_RETRIES) {
          await this.sleepMs(BASE_BACKOFF_MS * 2 ** attempt);
          continue;
        }
        throw err;
      }

      if (response.status !== 429) {
        this.recordRateLimitHeaders(response.headers);
      }

      if (!response.ok) {
        if (response.status === 429) {
          const now = this.nowMs();
          const headerDelayMs =
            parseRetryAfterMs(
              response.headers.get('retry-after'),
              now,
              this.maxRateLimitWaitMs,
            ) ??
            parseRateLimitResetMs(
              response.headers.get('x-rate-limit-reset'),
              now,
              this.maxRateLimitWaitMs,
            );
          if (attempt < MAX_RETRIES) {
            const delayMs =
              headerDelayMs ?? Math.min(BASE_BACKOFF_MS * 2 ** attempt, this.maxRateLimitWaitMs);
            await response.body?.cancel().catch(() => {});
            this.releaseSlot();
            await this.sleepWithRateLimitBlock(delayMs);
            continue;
          }
          if (headerDelayMs !== null && headerDelayMs > 0) {
            this.rateLimitBlockedUntilMs = Math.max(
              this.rateLimitBlockedUntilMs,
              now + headerDelayMs,
            );
          }
        } else if (isRetryableHttpStatus(response.status) && attempt < MAX_RETRIES) {
          await response.body?.cancel().catch(() => {});
          this.releaseSlot();
          await this.sleepMs(BASE_BACKOFF_MS * 2 ** attempt);
          continue;
        }

        let bodyText = '';
        try {
          bodyText = await response.text().catch(() => '');
        } finally {
          this.releaseSlot();
        }
        const detail = bodyText.trim().slice(0, 200);
        throw new KookApiError(
          `KOOK API ${endpoint} failed with HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
          { endpoint, status: response.status },
        );
      }

      let rawBody: unknown;
      let shouldRetryJsonTimeout = false;
      try {
        rawBody = await response.json();
      } catch (err) {
        if (isTimeoutOrAbortError(err)) {
          if (attempt < MAX_RETRIES) {
            shouldRetryJsonTimeout = true;
          } else {
            throw err;
          }
        } else {
          const reason = err instanceof Error ? err.message : String(err);
          throw new KookApiError(
            `KOOK API ${endpoint} returned invalid JSON (${reason})`,
            { endpoint, status: response.status },
          );
        }
      } finally {
        this.releaseSlot();
      }

      if (shouldRetryJsonTimeout) {
        await this.sleepMs(BASE_BACKOFF_MS * 2 ** attempt);
        continue;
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
