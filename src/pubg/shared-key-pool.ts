import { redactSecretTokens, type SecretBox } from '../security/secret-box.js';
import { PubgClient, type PubgVerifyApiKeyResult } from './client.js';
import type { PubgKeyPool, SharedKeyHealthStatus } from './key-pool.js';

export interface SharedKeyRecordLike {
  id: string;
  label: string;
  apiKeyEnc: string;
  keyFingerprint: string;
  configuredRpm: number;
  observedRpmLimit: number | null;
  enabled: boolean;
  healthStatus: SharedKeyHealthStatus;
  lastVerifiedAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateSharedKeyInputLike {
  id: string;
  label: string;
  apiKeyEnc: string;
  keyFingerprint: string;
  configuredRpm: number;
  enabled?: boolean;
  healthStatus?: SharedKeyHealthStatus;
  lastVerifiedAt?: string | null;
}

export interface UpdateSharedKeyPatchLike {
  label?: string;
  apiKeyEnc?: string;
  keyFingerprint?: string;
  configuredRpm?: number;
  enabled?: boolean;
  healthStatus?: SharedKeyHealthStatus;
  observedRpmLimit?: number | null;
  lastVerifiedAt?: string | null;
  lastError?: string | null;
}

/**
 * Structural interface aligned with `SharedKeyStore` so Phase 5 compiles
 * independently of `src/storage/shared-key-store.ts`.
 */
export interface SharedKeyStoreLike {
  listAll(): SharedKeyRecordLike[];
  listAssignable(): SharedKeyRecordLike[];
  getById(id: string): SharedKeyRecordLike | null | undefined;
  getByFingerprint(fingerprint: string): SharedKeyRecordLike | null | undefined;
  create(input: CreateSharedKeyInputLike): SharedKeyRecordLike;
  update(id: string, patch: UpdateSharedKeyPatchLike): SharedKeyRecordLike | null | undefined;
  deleteById(id: string): boolean | void;
  markHealth(
    id: string,
    healthStatus: SharedKeyHealthStatus,
    lastError: string | null,
    lastVerifiedAt?: string,
  ): void;
  updateObservedRpm(id: string, rpm: number): void;
}

export interface SharedKeyVerifyResult {
  keyId: string;
  ok: boolean;
  httpStatus: number | null;
  latencyMs: number;
  observedRpmLimit: number | null;
  error: string | null;
  healthStatus: SharedKeyHealthStatus;
}

export interface HandleKeyAuthErrorResult {
  keyId: string;
  markedAuthError: boolean;
  migratedChannels: string[];
  fallbackKeyId: string | null;
}

export interface SharedKeyAlertEvent {
  type: 'shared_key_auth_error' | 'shared_key_pool_exhausted' | 'shared_pool_paused_changed';
  keyId?: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface SharedKeyAuditEvent {
  action: string;
  targetId: string | null;
  result: 'ok' | 'failed';
  summary?: Record<string, unknown>;
  errorMessage?: string | null;
}

export interface SharedPubgKeyManagerOptions {
  store: SharedKeyStoreLike;
  secretBox: Pick<SecretBox, 'encrypt' | 'decrypt'>;
  keyPool?: Pick<
    PubgKeyPool,
    'getBucketMetric' | 'updateBucketMeta' | 'recordAuthError' | 'record429'
  >;
  listChannelsUsingKey?: (keyId: string) => string[];
  getBoundChannelCount?: (keyId: string) => number;
  reassignChannelKey?: (
    channelId: string,
    toKeyId: string | null,
    fromKeyId: string,
  ) => Promise<void> | void;
  verifyKeyFn?: (apiKey: string, keyId: string) => Promise<PubgVerifyApiKeyResult>;
  proxyUrl?: string;
  baseUrl?: string;
  onAlert?: (event: SharedKeyAlertEvent) => Promise<void> | void;
  onAudit?: (entry: SharedKeyAuditEvent) => Promise<void> | void;
  onSharedPoolPausedChange?: (paused: boolean, reason?: string) => Promise<void> | void;
  initialPaused?: boolean;
  nowMs?: () => number;
}

export interface SharedKeyWithMetrics {
  id: string;
  label: string;
  keyFingerprint: string;
  enabled: boolean;
  healthStatus: SharedKeyHealthStatus;
  configuredRpm: number;
  observedRpmLimit: number | null;
  recent1mRequests: number;
  rateLimit429Count24h: number;
  authErrorCount24h: number;
  boundChannelCount: number;
  lastVerifiedAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export function buildSharedKeyAad(keyId: string): string {
  const trimmed = keyId.trim();
  if (trimmed.length === 0) {
    throw new Error('buildSharedKeyAad requires a non-empty keyId');
  }
  return `shared_key:${trimmed}:pubg_api_key`;
}

function isAssignable(record: SharedKeyRecordLike): boolean {
  return (
    record.enabled &&
    (record.healthStatus === 'healthy' || record.healthStatus === 'rate_limited')
  );
}

function sanitizeMessage(message: string, plaintextKey?: string | null): string {
  let cleaned = message;
  if (plaintextKey && plaintextKey.length > 0) {
    cleaned = cleaned.replaceAll(plaintextKey, '[REDACTED]');
  }
  return redactSecretTokens(cleaned);
}

/**
 * Manages lifecycle, least-loaded channel assignment, 401 failover hot-migration,
 * health verification probes, and global pause control for the shared PUBG API key pool.
 */
export class SharedPubgKeyManager {
  private readonly store: SharedKeyStoreLike;
  private readonly secretBox: Pick<SecretBox, 'encrypt' | 'decrypt'>;
  private readonly keyPool?: SharedPubgKeyManagerOptions['keyPool'];
  private readonly listChannelsUsingKey?: SharedPubgKeyManagerOptions['listChannelsUsingKey'];
  private readonly getBoundChannelCountFn?: SharedPubgKeyManagerOptions['getBoundChannelCount'];
  private readonly reassignChannelKey?: SharedPubgKeyManagerOptions['reassignChannelKey'];
  private readonly verifyKeyFn?: SharedPubgKeyManagerOptions['verifyKeyFn'];
  private readonly proxyUrl?: string;
  private readonly baseUrl?: string;
  private readonly onAlert?: SharedPubgKeyManagerOptions['onAlert'];
  private readonly onAudit?: SharedPubgKeyManagerOptions['onAudit'];
  private readonly onSharedPoolPausedChange?: SharedPubgKeyManagerOptions['onSharedPoolPausedChange'];
  private readonly nowMs: () => number;
  private paused: boolean;

  constructor(options: SharedPubgKeyManagerOptions) {
    this.store = options.store;
    this.secretBox = options.secretBox;
    this.keyPool = options.keyPool;
    this.listChannelsUsingKey = options.listChannelsUsingKey;
    this.getBoundChannelCountFn = options.getBoundChannelCount;
    this.reassignChannelKey = options.reassignChannelKey;
    this.verifyKeyFn = options.verifyKeyFn;
    this.proxyUrl = options.proxyUrl;
    this.baseUrl = options.baseUrl;
    this.onAlert = options.onAlert;
    this.onAudit = options.onAudit;
    this.onSharedPoolPausedChange = options.onSharedPoolPausedChange;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.paused = options.initialPaused ?? false;
  }

  decryptApiKey(recordOrId: SharedKeyRecordLike | string): string {
    const record =
      typeof recordOrId === 'string' ? this.store.getById(recordOrId) : recordOrId;
    if (!record) {
      throw new Error(`Shared PUBG key not found: ${String(recordOrId)}`);
    }
    return this.secretBox.decrypt(record.apiKeyEnc, buildSharedKeyAad(record.id));
  }

  getBoundCount(keyId: string): number {
    if (this.getBoundChannelCountFn) {
      return Math.max(0, this.getBoundChannelCountFn(keyId));
    }
    if (this.listChannelsUsingKey) {
      return this.listChannelsUsingKey(keyId).length;
    }
    const record = this.store.getById(keyId);
    if (record && this.keyPool) {
      return this.keyPool.getBucketMetric(record.keyFingerprint)?.boundChannelCount ?? 0;
    }
    return 0;
  }

  assignKeyForChannel(
    _channelId: string,
    preferredKeyId?: string | null,
  ): SharedKeyRecordLike | null {
    const assignable = this.store.listAssignable().filter(isAssignable);
    if (assignable.length === 0) {
      return null;
    }

    if (preferredKeyId) {
      const preferred = assignable.find((item) => item.id === preferredKeyId);
      if (preferred) {
        return preferred;
      }
    }

    return this.pickLeastLoaded(assignable);
  }

  async handleKeyAuthError(keyId: string, errorMsg: string): Promise<HandleKeyAuthErrorResult> {
    const nowIso = new Date(this.nowMs()).toISOString();
    const record = this.store.getById(keyId) ?? null;

    let decryptedForRedaction: string | null = null;
    if (record) {
      try {
        decryptedForRedaction = this.decryptApiKey(record);
      } catch {
        decryptedForRedaction = null;
      }
    }
    const safeError = sanitizeMessage(errorMsg || 'PUBG API auth error', decryptedForRedaction);

    let markedAuthError = false;
    if (record) {
      markedAuthError = record.healthStatus !== 'auth_error';
      this.keyPool?.recordAuthError(record.keyFingerprint);
      this.keyPool?.updateBucketMeta(record.keyFingerprint, {
        label: record.label,
        isSharedPool: true,
        healthStatus: 'auth_error',
      });
      this.store.markHealth(keyId, 'auth_error', safeError, nowIso);
    }

    const boundChannels = this.listChannelsUsingKey ? [...this.listChannelsUsingKey(keyId)] : [];
    const fallbackCandidates = this.store
      .listAssignable()
      .filter((item) => item.id !== keyId && isAssignable(item));

    if (fallbackCandidates.length === 0) {
      await this.onAlert?.({
        type: 'shared_key_auth_error',
        keyId,
        message: `共享 PUBG Key (${record?.label ?? keyId}) 鉴权失败，已标记 auth_error：${safeError}`,
        details: { boundChannelCount: boundChannels.length, fallbackKeyId: null },
      });
      if (boundChannels.length > 0) {
        await this.onAlert?.({
          type: 'shared_key_pool_exhausted',
          keyId,
          message: `共享 PUBG Key 池已无可用健康 Key，${boundChannels.length} 个频道待人工处理`,
          details: { affectedChannels: boundChannels.length },
        });
      }
      await this.onAudit?.({
        action: 'shared_key.auth_error_failover',
        targetId: keyId,
        result: boundChannels.length === 0 ? 'ok' : 'failed',
        summary: {
          markedAuthError,
          migratedCount: 0,
          unmigratedCount: boundChannels.length,
          fallbackKeyId: null,
        },
        errorMessage: safeError,
      });
      return {
        keyId,
        markedAuthError,
        migratedChannels: [],
        fallbackKeyId: null,
      };
    }

    const virtualCounts = new Map<string, number>();
    for (const candidate of fallbackCandidates) {
      virtualCounts.set(candidate.id, this.getBoundCount(candidate.id));
    }

    const migratedChannels: string[] = [];
    let firstFallbackKeyId: string | null = null;

    for (const channelId of boundChannels) {
      const target = this.pickLeastLoaded(fallbackCandidates, virtualCounts);
      if (!target) {
        continue;
      }
      if (firstFallbackKeyId === null) {
        firstFallbackKeyId = target.id;
      }
      await this.reassignChannelKey?.(channelId, target.id, keyId);
      migratedChannels.push(channelId);
      virtualCounts.set(target.id, (virtualCounts.get(target.id) ?? 0) + 1);
    }

    if (firstFallbackKeyId === null) {
      firstFallbackKeyId = this.pickLeastLoaded(fallbackCandidates, virtualCounts)?.id ?? null;
    }

    await this.onAlert?.({
      type: 'shared_key_auth_error',
      keyId,
      message: `共享 PUBG Key (${record?.label ?? keyId}) 鉴权失败，已切换 ${migratedChannels.length} 个频道至 ${firstFallbackKeyId ?? '无'}`,
      details: {
        migratedCount: migratedChannels.length,
        fallbackKeyId: firstFallbackKeyId,
      },
    });
    await this.onAudit?.({
      action: 'shared_key.auth_error_failover',
      targetId: keyId,
      result: 'ok',
      summary: {
        markedAuthError,
        migratedCount: migratedChannels.length,
        fallbackKeyId: firstFallbackKeyId,
      },
      errorMessage: safeError,
    });

    return {
      keyId,
      markedAuthError,
      migratedChannels,
      fallbackKeyId: firstFallbackKeyId,
    };
  }

  async verifySharedKey(keyId: string): Promise<SharedKeyVerifyResult> {
    const record = this.store.getById(keyId);
    if (!record) {
      throw new Error(`Shared PUBG key not found: ${keyId}`);
    }

    const apiKey = this.decryptApiKey(record);
    const startedAt = this.nowMs();

    let probe: PubgVerifyApiKeyResult;
    if (this.verifyKeyFn) {
      probe = await this.verifyKeyFn(apiKey, keyId);
    } else {
      const tempClient = new PubgClient({
        apiKey,
        ...(this.proxyUrl ? { proxyUrl: this.proxyUrl } : {}),
        ...(this.baseUrl ? { baseUrl: this.baseUrl } : {}),
        nowMs: this.nowMs,
      });
      try {
        probe = await tempClient.verifyApiKey();
      } finally {
        await tempClient.close();
      }
    }

    const finishedAt = this.nowMs();
    const latencyMs = Math.max(0, Math.round(finishedAt - startedAt));
    const nowIso = new Date(finishedAt).toISOString();
    const safeError = probe.ok
      ? null
      : sanitizeMessage(probe.error ?? (probe.status ? `HTTP ${probe.status}` : 'verify failed'), apiKey);

    let nextHealthStatus: SharedKeyHealthStatus;
    if (probe.ok) {
      if (!record.enabled) {
        nextHealthStatus = 'disabled';
      } else {
        nextHealthStatus = probe.status === 429 ? 'rate_limited' : 'healthy';
      }
    } else if (probe.status === 401 || probe.status === 403) {
      nextHealthStatus = 'auth_error';
    } else {
      // Preserve existing status on transient network / 5xx blips.
      nextHealthStatus = record.healthStatus;
    }

    if (
      probe.rateLimitRpm !== undefined &&
      Number.isFinite(probe.rateLimitRpm) &&
      probe.rateLimitRpm > 0
    ) {
      const observedRpm = Math.floor(probe.rateLimitRpm);
      this.store.updateObservedRpm(keyId, observedRpm);
      this.keyPool?.updateBucketMeta(record.keyFingerprint, {
        rateLimitRpm: observedRpm,
        isSharedPool: true,
        label: record.label,
      });
    }

    this.store.markHealth(keyId, nextHealthStatus, safeError, nowIso);
    this.keyPool?.updateBucketMeta(record.keyFingerprint, {
      healthStatus: nextHealthStatus,
      isSharedPool: true,
      label: record.label,
    });

    return {
      keyId,
      ok: probe.ok,
      httpStatus: probe.status ?? null,
      latencyMs,
      observedRpmLimit: probe.rateLimitRpm ?? record.observedRpmLimit ?? null,
      error: safeError,
      healthStatus: nextHealthStatus,
    };
  }

  async setSharedPoolPaused(
    paused: boolean,
    reason?: string,
  ): Promise<{ sharedPoolPaused: boolean; affectedChannelCount: number }> {
    this.paused = paused;
    const allKeys = this.store.listAll();
    const affectedChannelCount = allKeys.reduce(
      (sum, item) => sum + this.getBoundCount(item.id),
      0,
    );

    await this.onSharedPoolPausedChange?.(paused, reason);
    await this.onAlert?.({
      type: 'shared_pool_paused_changed',
      message: paused
        ? `共享 PUBG Key 池已暂停（影响 ${affectedChannelCount} 个频道）${reason ? `：${reason}` : ''}`
        : `共享 PUBG Key 池已恢复（影响 ${affectedChannelCount} 个频道）`,
      details: { paused, affectedChannelCount, ...(reason ? { reason } : {}) },
    });
    await this.onAudit?.({
      action: paused ? 'shared_pool.pause' : 'shared_pool.resume',
      targetId: null,
      result: 'ok',
      summary: { paused, affectedChannelCount, ...(reason ? { reason } : {}) },
      errorMessage: null,
    });

    return {
      sharedPoolPaused: this.paused,
      affectedChannelCount,
    };
  }

  isSharedPoolPaused(): boolean {
    return this.paused;
  }

  listSharedKeysWithMetrics(): SharedKeyWithMetrics[] {
    return this.store.listAll().map((record) => {
      const bucket = this.keyPool?.getBucketMetric(record.keyFingerprint) ?? null;
      return {
        id: record.id,
        label: record.label,
        keyFingerprint: record.keyFingerprint,
        enabled: record.enabled,
        healthStatus: record.healthStatus,
        configuredRpm: record.configuredRpm,
        observedRpmLimit: record.observedRpmLimit,
        recent1mRequests: bucket?.recent1mRequests ?? 0,
        rateLimit429Count24h: bucket?.rateLimit429Count24h ?? 0,
        authErrorCount24h: bucket?.authErrorCount24h ?? 0,
        boundChannelCount: this.getBoundCount(record.id),
        lastVerifiedAt: record.lastVerifiedAt,
        lastError: record.lastError,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      };
    });
  }

  private pickLeastLoaded(
    candidates: SharedKeyRecordLike[],
    virtualCounts?: Map<string, number>,
  ): SharedKeyRecordLike | null {
    if (candidates.length === 0) {
      return null;
    }

    let best: SharedKeyRecordLike | null = null;
    let bestCount = Number.POSITIVE_INFINITY;
    let bestRank = Number.POSITIVE_INFINITY;

    for (const candidate of candidates) {
      const count = virtualCounts?.get(candidate.id) ?? this.getBoundCount(candidate.id);
      const healthRank = candidate.healthStatus === 'healthy' ? 0 : 1;

      if (
        best === null ||
        count < bestCount ||
        (count === bestCount && healthRank < bestRank) ||
        (count === bestCount && healthRank === bestRank && candidate.id < best.id)
      ) {
        best = candidate;
        bestCount = count;
        bestRank = healthRank;
      }
    }

    return best;
  }
}
