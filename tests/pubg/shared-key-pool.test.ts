import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { SharedKeyHealthStatus } from '../../src/pubg/key-pool.js';
import { PubgKeyPool } from '../../src/pubg/key-pool.js';
import {
  buildSharedKeyAad,
  SharedPubgKeyManager,
  type CreateSharedKeyInputLike,
  type SharedKeyRecordLike,
  type SharedKeyStoreLike,
  type UpdateSharedKeyPatchLike,
} from '../../src/pubg/shared-key-pool.js';
import { fingerprintSecret, SecretBox } from '../../src/security/secret-box.js';

function createInMemorySharedKeyStore(initial: SharedKeyRecordLike[] = []): SharedKeyStoreLike {
  const rows = new Map<string, SharedKeyRecordLike>();
  for (const row of initial) {
    rows.set(row.id, { ...row });
  }

  return {
    listAll() {
      return [...rows.values()].map((r) => ({ ...r }));
    },
    listAssignable() {
      return [...rows.values()]
        .filter((r) => r.enabled && (r.healthStatus === 'healthy' || r.healthStatus === 'rate_limited'))
        .map((r) => ({ ...r }));
    },
    getById(id) {
      const r = rows.get(id);
      return r ? { ...r } : null;
    },
    getByFingerprint(fp) {
      for (const r of rows.values()) {
        if (r.keyFingerprint === fp) {
          return { ...r };
        }
      }
      return null;
    },
    create(input: CreateSharedKeyInputLike) {
      const now = new Date().toISOString();
      const record: SharedKeyRecordLike = {
        id: input.id,
        label: input.label,
        apiKeyEnc: input.apiKeyEnc,
        keyFingerprint: input.keyFingerprint,
        configuredRpm: input.configuredRpm,
        observedRpmLimit: null,
        enabled: input.enabled ?? true,
        healthStatus: input.healthStatus ?? 'healthy',
        lastVerifiedAt: input.lastVerifiedAt ?? null,
        lastError: null,
        createdAt: now,
        updatedAt: now,
      };
      rows.set(record.id, record);
      return { ...record };
    },
    update(id: string, patch: UpdateSharedKeyPatchLike) {
      const existing = rows.get(id);
      if (!existing) {
        return null;
      }
      const next: SharedKeyRecordLike = {
        ...existing,
        ...patch,
        updatedAt: new Date().toISOString(),
      };
      rows.set(id, next);
      return { ...next };
    },
    deleteById(id: string) {
      return rows.delete(id);
    },
    markHealth(id: string, healthStatus: SharedKeyHealthStatus, lastError: string | null, lastVerifiedAt?: string) {
      const existing = rows.get(id);
      if (!existing) {
        return;
      }
      existing.healthStatus = healthStatus;
      existing.lastError = lastError;
      if (lastVerifiedAt !== undefined) {
        existing.lastVerifiedAt = lastVerifiedAt;
      }
      existing.updatedAt = new Date().toISOString();
    },
    updateObservedRpm(id: string, rpm: number) {
      const existing = rows.get(id);
      if (!existing) {
        return;
      }
      existing.observedRpmLimit = rpm;
      existing.updatedAt = new Date().toISOString();
    },
  };
}

function makeEncryptedRecord(
  secretBox: SecretBox,
  id: string,
  plainKey: string,
  overrides: Partial<SharedKeyRecordLike> = {},
): SharedKeyRecordLike {
  const now = '2026-12-26T00:00:00.000Z';
  return {
    id,
    label: `Key ${id}`,
    apiKeyEnc: secretBox.encrypt(plainKey, buildSharedKeyAad(id)),
    keyFingerprint: fingerprintSecret(plainKey),
    configuredRpm: 10,
    observedRpmLimit: null,
    enabled: true,
    healthStatus: 'healthy',
    lastVerifiedAt: null,
    lastError: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('SharedPubgKeyManager (RF-5)', () => {
  it('assigns the least-loaded healthy assignable key, respects preferredKeyId, and decrypts with shared_key:<id>:pubg_api_key AAD', () => {
    const secretBox = new SecretBox(randomBytes(32));
    const store = createInMemorySharedKeyStore([
      makeEncryptedRecord(secretBox, 'sk_1', 'plain-key-one-123456'),
      makeEncryptedRecord(secretBox, 'sk_2', 'plain-key-two-123456'),
      makeEncryptedRecord(secretBox, 'sk_3', 'plain-key-three-1234', {
        healthStatus: 'auth_error',
      }),
      makeEncryptedRecord(secretBox, 'sk_4', 'plain-key-four-12345', {
        enabled: false,
        healthStatus: 'disabled',
      }),
    ]);

    const bindings = new Map<string, string>([
      ['ch-a', 'sk_1'],
      ['ch-b', 'sk_1'],
      ['ch-c', 'sk_2'],
    ]);

    const manager = new SharedPubgKeyManager({
      store,
      secretBox,
      listChannelsUsingKey: (keyId) =>
        [...bindings.entries()].filter(([, k]) => k === keyId).map(([ch]) => ch),
    });

    // sk_2 has 1 channel vs sk_1 has 2 -> assigns sk_2
    expect(manager.assignKeyForChannel('ch-new')?.id).toBe('sk_2');

    // Preferred key honored when assignable
    expect(manager.assignKeyForChannel('ch-new', 'sk_1')?.id).toBe('sk_1');

    // Preferred key ignored when disabled / auth_error
    expect(manager.assignKeyForChannel('ch-new', 'sk_3')?.id).toBe('sk_2');
    expect(manager.assignKeyForChannel('ch-new', 'sk_4')?.id).toBe('sk_2');

    // Decrypt uses exact AAD shared_key:<id>:pubg_api_key
    expect(buildSharedKeyAad('sk_1')).toBe('shared_key:sk_1:pubg_api_key');
    expect(manager.decryptApiKey('sk_1')).toBe('plain-key-one-123456');

    // Wrong AAD fails decryption
    expect(() =>
      secretBox.decrypt(store.getById('sk_1')!.apiKeyEnc, 'shared_key:sk_2:pubg_api_key'),
    ).toThrow(/authentication failed/i);
  });

  it('prefers healthy keys over rate_limited keys when both are assignable', () => {
    const secretBox = new SecretBox(randomBytes(32));
    const store = createInMemorySharedKeyStore([
      makeEncryptedRecord(secretBox, 'sk_rl', 'plain-key-rl-1234567', {
        healthStatus: 'rate_limited',
      }),
      makeEncryptedRecord(secretBox, 'sk_ok', 'plain-key-ok-1234567', {
        healthStatus: 'healthy',
      }),
    ]);

    const manager = new SharedPubgKeyManager({
      store,
      secretBox,
      getBoundChannelCount: () => 0,
    });

    expect(manager.assignKeyForChannel('ch-1')?.id).toBe('sk_ok');
  });

  it('marks key auth_error on 401, triggers alert & audit, and hot-migrates bound channels to healthy fallback key', async () => {
    const secretBox = new SecretBox(randomBytes(32));
    const pool = new PubgKeyPool();
    const store = createInMemorySharedKeyStore([
      makeEncryptedRecord(secretBox, 'sk_bad', 'secret-bad-key-99999'),
      makeEncryptedRecord(secretBox, 'sk_good', 'secret-good-key-88888'),
    ]);

    const hBad = pool.acquireClient({
      apiKey: 'secret-bad-key-99999',
      isSharedPool: true,
      channelId: 'ch-1',
    });

    const channelToKey = new Map<string, string>([
      ['ch-1', 'sk_bad'],
      ['ch-2', 'sk_bad'],
      ['ch-3', 'sk_good'],
    ]);
    const alerts: Array<{ type: string; keyId?: string; message: string }> = [];
    const audits: Array<{ action: string; targetId: string | null; result: string; errorMessage?: string | null }> = [];
    const migrations: Array<{ channelId: string; toKeyId: string | null; fromKeyId: string }> = [];

    const manager = new SharedPubgKeyManager({
      store,
      secretBox,
      keyPool: pool,
      listChannelsUsingKey: (keyId) =>
        [...channelToKey.entries()].filter(([, k]) => k === keyId).map(([ch]) => ch),
      reassignChannelKey: async (channelId, toKeyId, fromKeyId) => {
        migrations.push({ channelId, toKeyId, fromKeyId });
        if (toKeyId) {
          channelToKey.set(channelId, toKeyId);
        }
      },
      onAlert: (ev) => {
        alerts.push(ev);
      },
      onAudit: (entry) => {
        audits.push(entry);
      },
      nowMs: () => Date.parse('2026-12-26T08:00:00.000Z'),
    });

    const result = await manager.handleKeyAuthError(
      'sk_bad',
      'HTTP 401 Bearer secret-bad-key-99999 unauthorized',
    );

    expect(result).toEqual({
      keyId: 'sk_bad',
      markedAuthError: true,
      migratedChannels: ['ch-1', 'ch-2'],
      fallbackKeyId: 'sk_good',
    });

    const badRecord = store.getById('sk_bad')!;
    expect(badRecord.healthStatus).toBe('auth_error');
    expect(badRecord.lastError).not.toContain('secret-bad-key-99999');
    expect(badRecord.lastVerifiedAt).toBe('2026-12-26T08:00:00.000Z');

    expect(channelToKey.get('ch-1')).toBe('sk_good');
    expect(channelToKey.get('ch-2')).toBe('sk_good');
    expect(migrations).toHaveLength(2);

    const bucket = pool.getBucketMetric(hBad.fingerprint)!;
    expect(bucket.healthStatus).toBe('auth_error');
    expect(bucket.authErrorCount24h).toBe(1);

    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.type).toBe('shared_key_auth_error');
    expect(alerts[0]!.message).not.toContain('secret-bad-key-99999');
    expect(audits).toHaveLength(1);
    expect(audits[0]!.result).toBe('ok');

    hBad.release();
    await pool.closeAll();
  });

  it('reports empty migration and emits pool_exhausted alert when last assignable key hits auth_error', async () => {
    const secretBox = new SecretBox(randomBytes(32));
    const store = createInMemorySharedKeyStore([
      makeEncryptedRecord(secretBox, 'sk_only', 'only-key-secret-value'),
    ]);
    const alerts: string[] = [];

    const manager = new SharedPubgKeyManager({
      store,
      secretBox,
      listChannelsUsingKey: () => ['ch-only'],
      onAlert: (ev) => {
        alerts.push(ev.type);
      },
    });

    const result = await manager.handleKeyAuthError('sk_only', 'HTTP 401');
    expect(result.migratedChannels).toEqual([]);
    expect(result.fallbackKeyId).toBeNull();
    expect(store.getById('sk_only')!.healthStatus).toBe('auth_error');
    expect(alerts).toContain('shared_key_auth_error');
    expect(alerts).toContain('shared_key_pool_exhausted');
  });

  it('verifies shared key via lightweight probe, syncs observedRpmLimit and healthStatus, and preserves health on network blip', async () => {
    const secretBox = new SecretBox(randomBytes(32));
    const pool = new PubgKeyPool();
    const store = createInMemorySharedKeyStore([
      makeEncryptedRecord(secretBox, 'sk_probe', 'probe-key-secret-1234', {
        healthStatus: 'auth_error',
      }),
    ]);

    const h = pool.acquireClient({
      apiKey: 'probe-key-secret-1234',
      isSharedPool: true,
      healthStatus: 'auth_error',
    });

    let now = 1_000;
    const verifyKeyFn = vi
      .fn()
      .mockImplementationOnce(async () => {
        now += 42;
        return { ok: true, status: 404, rateLimitRpm: 30 };
      })
      .mockImplementationOnce(async () => {
        now += 15;
        return { ok: false, error: 'ETIMEDOUT for probe-key-secret-1234' };
      })
      .mockImplementationOnce(async () => {
        now += 10;
        return { ok: false, status: 401, error: 'unauthorized' };
      });

    const manager = new SharedPubgKeyManager({
      store,
      secretBox,
      keyPool: pool,
      verifyKeyFn,
      nowMs: () => now,
    });

    // 1. Healthy probe (404 from __kook_key_probe__ means valid key)
    const okRes = await manager.verifySharedKey('sk_probe');
    expect(okRes).toMatchObject({
      keyId: 'sk_probe',
      ok: true,
      httpStatus: 404,
      latencyMs: 42,
      observedRpmLimit: 30,
      error: null,
      healthStatus: 'healthy',
    });
    expect(store.getById('sk_probe')!.observedRpmLimit).toBe(30);
    expect(store.getById('sk_probe')!.healthStatus).toBe('healthy');
    expect(pool.getBucketMetric(h.fingerprint)!.rpmLimit).toBe(30);
    expect(pool.getBucketMetric(h.fingerprint)!.healthStatus).toBe('healthy');

    // 2. Transient network error preserves 'healthy' healthStatus and redacts key from error
    const netRes = await manager.verifySharedKey('sk_probe');
    expect(netRes.ok).toBe(false);
    expect(netRes.healthStatus).toBe('healthy');
    expect(netRes.error).not.toContain('probe-key-secret-1234');
    expect(store.getById('sk_probe')!.healthStatus).toBe('healthy');

    // 3. Explicit 401 marks 'auth_error'
    const authRes = await manager.verifySharedKey('sk_probe');
    expect(authRes.ok).toBe(false);
    expect(authRes.httpStatus).toBe(401);
    expect(authRes.healthStatus).toBe('auth_error');
    expect(store.getById('sk_probe')!.healthStatus).toBe('auth_error');

    h.release();
    await pool.closeAll();
  });

  it('toggles shared pool pause state and invokes change/audit callbacks with affectedChannelCount', async () => {
    const secretBox = new SecretBox(randomBytes(32));
    const store = createInMemorySharedKeyStore([
      makeEncryptedRecord(secretBox, 'sk_1', 'shared-key-pause-1111'),
      makeEncryptedRecord(secretBox, 'sk_2', 'shared-key-pause-2222'),
    ]);
    const onPauseChange = vi.fn();
    const audits: string[] = [];

    const manager = new SharedPubgKeyManager({
      store,
      secretBox,
      getBoundChannelCount: (keyId) => (keyId === 'sk_1' ? 3 : 2),
      onSharedPoolPausedChange: onPauseChange,
      onAudit: (entry) => {
        audits.push(entry.action);
      },
    });

    expect(manager.isSharedPoolPaused()).toBe(false);
    const paused = await manager.setSharedPoolPaused(true, 'manual emergency');
    expect(paused).toEqual({ sharedPoolPaused: true, affectedChannelCount: 5 });
    expect(manager.isSharedPoolPaused()).toBe(true);
    expect(onPauseChange).toHaveBeenCalledWith(true, 'manual emergency');

    const resumed = await manager.setSharedPoolPaused(false);
    expect(resumed).toEqual({ sharedPoolPaused: false, affectedChannelCount: 5 });
    expect(manager.isSharedPoolPaused()).toBe(false);
    expect(audits).toEqual(['shared_pool.pause', 'shared_pool.resume']);
  });
});
