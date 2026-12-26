import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import {
  generateAdminSecret,
  generateRandomPathPrefix,
  hashAdminSecret,
  type AdminApiFileConfig,
} from '../../src/admin/admin-config.js';
import { BroadcastService } from '../../src/admin/broadcast-service.js';
import { AdminHttpServer, AuthRateLimiter } from '../../src/admin/http-server.js';
import { IdempotencyCache, computeBodySha256 } from '../../src/admin/idempotency.js';
import type { AdminApiDeps } from '../../src/admin/routes.js';
import { SecretBox } from '../../src/security/secret-box.js';
import { AuditLogStore } from '../../src/storage/audit-log-store.js';
import { BotInviteStore } from '../../src/storage/bot-invite-store.js';
import { BroadcastStore } from '../../src/storage/broadcast-store.js';
import { ChannelStore } from '../../src/storage/channel-store.js';
import { openDatabase } from '../../src/storage/db.js';
import { GuildStore } from '../../src/storage/guild-store.js';
import { InviteCodeStore } from '../../src/storage/invite-code-store.js';
import { SharedKeyStore } from '../../src/storage/shared-key-store.js';
import { SystemSettingsStore } from '../../src/storage/system-settings-store.js';
import { UserBindingStore } from '../../src/storage/user-binding-store.js';

function makeConfig(overrides: Partial<AdminApiFileConfig> & { secret?: string } = {}): {
  config: AdminApiFileConfig;
  secret: string;
} {
  const secret = overrides.secret ?? generateAdminSecret(32);
  const { salt, hash } = hashAdminSecret(secret);
  const config: AdminApiFileConfig = {
    version: 1,
    enabled: overrides.enabled ?? true,
    host: overrides.host ?? '127.0.0.1',
    port: overrides.port ?? 0,
    pathPrefix: overrides.pathPrefix ?? generateRandomPathPrefix(20),
    secretSalt: overrides.secretSalt ?? salt,
    secretHash: overrides.secretHash ?? hash,
    corsOrigins: overrides.corsOrigins ?? ['https://kook-pubg-admin.pages.dev'],
    trustProxy: overrides.trustProxy ?? false,
    updatedAt: overrides.updatedAt ?? new Date().toISOString(),
  };
  return { config, secret };
}

describe('IdempotencyCache', () => {
  it('replays identical requests, rejects conflicts, expires by TTL, and enforces LRU maxEntries', () => {
    let now = 1000;
    const cache = new IdempotencyCache({ ttlMs: 5000, maxEntries: 2, nowMs: () => now });
    const h1 = computeBodySha256('{"a":1}');
    const h2 = computeBodySha256('{"a":2}');

    cache.store('k1', 'POST', '/broadcasts', h1, 202, '{"ok":true,"id":"b1"}');
    expect(cache.check('k1', 'POST', '/broadcasts', h1)).toEqual({
      kind: 'hit',
      response: { statusCode: 202, bodyJson: '{"ok":true,"id":"b1"}' },
    });
    expect(cache.check('k1', 'POST', '/broadcasts', h2)).toEqual({ kind: 'conflict' });
    expect(cache.check('k1', 'POST', '/invite-codes', h1)).toEqual({ kind: 'conflict' });

    cache.store('k2', 'POST', '/invite-codes', h1, 201, '{"ok":true}');
    // Touch k1 so k2 becomes oldest
    expect(cache.check('k1', 'POST', '/broadcasts', h1).kind).toBe('hit');
    cache.store('k3', 'POST', '/shared-keys', h1, 201, '{"ok":true}');
    expect(cache.check('k2', 'POST', '/invite-codes', h1).kind).toBe('miss');
    expect(cache.check('k1', 'POST', '/broadcasts', h1).kind).toBe('hit');
    expect(cache.size).toBe(2);

    now += 6000;
    expect(cache.check('k1', 'POST', '/broadcasts', h1).kind).toBe('miss');
  });
});

describe('AuthRateLimiter memory bound', () => {
  it('caps tracked IPs at maxTrackedIps=2000 by evicting oldest/expired entries', () => {
    let now = 1_000_000;
    const limiter = new AuthRateLimiter({
      windowMs: 15 * 60_000,
      maxFailures: 10,
      maxTrackedIps: 2000,
      nowMs: () => now,
    });

    for (let i = 0; i < 2500; i += 1) {
      limiter.recordFailure(`10.0.${Math.floor(i / 256)}.${i % 256}`);
    }
    expect(limiter.trackedIpCount).toBeLessThanOrEqual(2000);

    // After window elapses, next failure prunes stale entries
    now += 16 * 60_000;
    limiter.recordFailure('192.0.2.1');
    expect(limiter.trackedIpCount).toBe(1);
  });
});

describe('AdminHttpServer pipeline, stealth 404, CORS/PNA, rate limit, body limit, idempotency & hot reload', () => {
  let db: DatabaseSync;
  let auditLogStore: AuditLogStore;
  let broadcastStore: BroadcastStore;
  let server: AdminHttpServer;
  let config: AdminApiFileConfig;
  let secret: string;
  let baseUrl: string;
  let deps: AdminApiDeps;

  function buildDeps(database: DatabaseSync): AdminApiDeps {
    const channelStore = new ChannelStore(database, new SecretBox(Buffer.alloc(32, 7)));
    const sharedKeyStore = new SharedKeyStore(database);
    const systemSettingsStore = new SystemSettingsStore(database);
    const botInviteStore = new BotInviteStore(database);
    const guildStore = new GuildStore(database);
    const inviteCodeStore = new InviteCodeStore(database);
    const userBindingStore = new UserBindingStore(database);
    broadcastStore = new BroadcastStore(database);
    auditLogStore = new AuditLogStore(database);
    const broadcastService = new BroadcastService({
      broadcastStore,
      kookClient: {
        sendChannelMessage: async (ch) => ({ msgId: `m_${ch}` }),
        deleteChannelMessage: async () => {},
      },
      listCandidateChannels: () => [],
      systemNotifyChannelId: 'sys_ch',
      sleepMs: async () => {},
    });

    return {
      db: database,
      deploymentProfile: 'public',
      botVersion: '1.0.3',
      timezone: 'Asia/Shanghai',
      bindMode: 'loopback',
      kookAppIdConfigured: true,
      retentionPolicy: {
        matchCacheRetentionDays: 1,
        processedMatchRetentionDays: 15,
        dailyStatsRetentionMonths: 1,
        dataCleanupHour: 4,
      },
      systemNotifyChannelId: 'sys_ch',
      channelStore,
      sharedKeyStore,
      systemSettingsStore,
      botInviteStore,
      guildStore,
      inviteCodeStore,
      userBindingStore,
      broadcastStore,
      auditLogStore,
      secretBox: new SecretBox(Buffer.alloc(32, 7)),
      broadcastService,
      getBotIdentity: () => ({
        userId: '57655610',
        username: 'PUBG助手',
        clientId: 'client_123',
      }),
    };
  }

  beforeEach(async () => {
    db = openDatabase(':memory:');
    deps = buildDeps(db);
    const created = makeConfig();
    config = created.config;
    secret = created.secret;
    server = new AdminHttpServer({ config, deps });
    await server.start();
    const addr = server.getAddress()!;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await server.stop();
    await deps.broadcastService.stop();
    db.close();
  });

  it('returns bare plaintext 404 without CORS/X-Powered-By/Server/X-Request-Id for unmatched paths & OPTIONS', async () => {
    const cases: Array<{ method: string; path: string }> = [
      { method: 'GET', path: '/' },
      { method: 'GET', path: '/healthz' },
      { method: 'GET', path: '/api/v1/meta' },
      { method: 'GET', path: '/wrongprefix12345678/api/v1/meta' },
      { method: 'OPTIONS', path: '/wrongprefix12345678/api/v1/meta' },
      { method: 'GET', path: `/${config.pathPrefix}/api/v1` },
      { method: 'GET', path: `/${config.pathPrefix}/other` },
    ];

    for (const c of cases) {
      const res = await fetch(`${baseUrl}${c.path}`, {
        method: c.method,
        headers: {
          Origin: 'https://kook-pubg-admin.pages.dev',
          'Access-Control-Request-Private-Network': 'true',
        },
      });
      expect(res.status, `${c.method} ${c.path}`).toBe(404);
      expect(await res.text()).toBe('Not Found');
      expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expect(res.headers.get('x-powered-by')).toBeNull();
      expect(res.headers.get('server')).toBeNull();
      expect(res.headers.get('x-request-id')).toBeNull();
      expect(res.headers.get('access-control-allow-origin')).toBeNull();
      expect(res.headers.get('access-control-allow-private-network')).toBeNull();
    }
  });

  it('handles CORS exact allowlist + Vary: Origin + PNA preflight only after prefix match', async () => {
    const allowedPreflight = await fetch(`${baseUrl}/${config.pathPrefix}/api/v1/meta`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://kook-pubg-admin.pages.dev',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Private-Network': 'true',
      },
    });
    expect(allowedPreflight.status).toBe(204);
    expect(allowedPreflight.headers.get('access-control-allow-origin')).toBe(
      'https://kook-pubg-admin.pages.dev',
    );
    expect(allowedPreflight.headers.get('vary')).toBe('Origin');
    expect(allowedPreflight.headers.get('access-control-allow-private-network')).toBe('true');
    expect(allowedPreflight.headers.get('access-control-allow-headers')).toContain(
      'Idempotency-Key',
    );
    expect(allowedPreflight.headers.get('access-control-expose-headers')).toContain('Retry-After');
    expect(allowedPreflight.headers.get('cache-control')).toBe('no-store');
    expect(allowedPreflight.headers.get('x-content-type-options')).toBe('nosniff');

    const disallowedPreflight = await fetch(`${baseUrl}/${config.pathPrefix}/api/v1/meta`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://evil.example',
        'Access-Control-Request-Private-Network': 'true',
      },
    });
    expect(disallowedPreflight.status).toBe(204);
    expect(disallowedPreflight.headers.get('vary')).toBe('Origin');
    expect(disallowedPreflight.headers.get('access-control-allow-origin')).toBeNull();
    expect(disallowedPreflight.headers.get('access-control-allow-private-network')).toBeNull();
  });

  it('supports Bearer auth case-insensitively, ignores ?token= query param, and rate limits after 10 failures', async () => {
    const missingAuth = await fetch(
      `${baseUrl}/${config.pathPrefix}/api/v1/meta?token=${secret}&secret=${secret}&key=${secret}`,
    );
    expect(missingAuth.status).toBe(401);
    const missingBody = (await missingAuth.json()) as { ok: boolean; error: { code: string } };
    expect(missingBody.ok).toBe(false);
    expect(missingBody.error.code).toBe('UNAUTHORIZED');

    // Case-insensitive bearer scheme works before lockout
    const okRes = await fetch(`${baseUrl}/${config.pathPrefix}/api/v1/meta`, {
      headers: { Authorization: `bearer ${secret}` },
    });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('x-request-id')).toBeTruthy();

    // 9 wrong attempts -> 401; 10th wrong attempt -> 429 + Retry-After + system_security audit
    for (let i = 1; i <= 9; i += 1) {
      const r = await fetch(`${baseUrl}/${config.pathPrefix}/api/v1/meta`, {
        headers: { Authorization: `Bearer wrong_${i}` },
      });
      expect(r.status, `attempt ${i}`).toBe(401);
    }
    const tenth = await fetch(`${baseUrl}/${config.pathPrefix}/api/v1/meta`, {
      headers: { Authorization: 'Bearer wrong_10' },
    });
    expect(tenth.status).toBe(429);
    expect(Number(tenth.headers.get('retry-after'))).toBeGreaterThan(0);
    const tenthBody = (await tenth.json()) as { error: { code: string } };
    expect(tenthBody.error.code).toBe('RATE_LIMITED');

    const logs = auditLogStore.listFiltered({ source: 'system_security' }).items;
    expect(logs.some((l) => l.action === 'security.admin_auth_rate_limited')).toBe(true);
  });

  it('ignores spoofed proxy headers when trustProxy=false and enforces them when trustProxy=true', async () => {
    for (let i = 1; i <= 10; i += 1) {
      await fetch(`${baseUrl}/${config.pathPrefix}/api/v1/meta`, {
        headers: {
          Authorization: 'Bearer wrong',
          'X-Forwarded-For': `203.0.113.${i}`,
          'CF-Connecting-IP': `198.51.100.${i}`,
        },
      });
    }
    // Still rate-limited on loopback because trustProxy=false
    const blocked = await fetch(`${baseUrl}/${config.pathPrefix}/api/v1/meta`, {
      headers: {
        Authorization: `Bearer ${secret}`,
        'X-Forwarded-For': '203.0.113.250',
      },
    });
    expect(blocked.status).toBe(429);

    // Enable trustProxy via hot-swap
    await server.applyConfig({ ...config, trustProxy: true });
    const unblockedOtherIp = await fetch(`${baseUrl}/${config.pathPrefix}/api/v1/meta`, {
      headers: {
        Authorization: `Bearer ${secret}`,
        'CF-Connecting-IP': '198.51.100.99',
      },
    });
    expect(unblockedOtherIp.status).toBe(200);
  });

  it('rejects request bodies over 256 KiB with 413 INVALID_PARAMS', async () => {
    const oversized = JSON.stringify({
      title: 'big',
      contentType: 'kmarkdown',
      content: 'x'.repeat(262_144 + 100),
      target: { scope: 'all_active' },
    });
    const res = await fetch(`${baseUrl}/${config.pathPrefix}/api/v1/broadcasts`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
      },
      body: oversized,
    });
    expect(res.status).toBe(413);
    const json = (await res.json()) as { error: { code: string } };
    expect(json.error.code).toBe('INVALID_PARAMS');
  });

  it('validates Idempotency-Key, replays identical POST /broadcasts, and returns 409 IDEMPOTENCY_CONFLICT on mismatch', async () => {
    const badKey = await fetch(`${baseUrl}/${config.pathPrefix}/api/v1/broadcasts`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'bad key with spaces',
      },
      body: JSON.stringify({}),
    });
    expect(badKey.status).toBe(400);

    const payload = {
      title: '公告',
      contentType: 'kmarkdown',
      content: 'hello world',
      target: { scope: 'all_active' },
      confirmSend: true,
    };

    const r1 = await fetch(`${baseUrl}/${config.pathPrefix}/api/v1/broadcasts`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem-key-001',
      },
      body: JSON.stringify(payload),
    });
    expect(r1.status).toBe(202);
    const j1 = (await r1.json()) as { data: { id: string } };

    const r2 = await fetch(`${baseUrl}/${config.pathPrefix}/api/v1/broadcasts`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem-key-001',
      },
      body: JSON.stringify(payload),
    });
    expect(r2.status).toBe(202);
    const j2 = (await r2.json()) as { data: { id: string } };
    expect(j2.data.id).toBe(j1.data.id);
    expect(broadcastStore.listJobs().total).toBe(1);

    const r3 = await fetch(`${baseUrl}/${config.pathPrefix}/api/v1/broadcasts`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem-key-001',
      },
      body: JSON.stringify({ ...payload, title: '不同的标题' }),
    });
    expect(r3.status).toBe(409);
    const j3 = (await r3.json()) as { error: { code: string } };
    expect(j3.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('hot-reloads pathPrefix, secretHash, corsOrigins without restart, and stops listener when enabled=false', async () => {
    const newPrefix = generateRandomPathPrefix(20);
    const newSecret = generateAdminSecret(32);
    const { salt, hash } = hashAdminSecret(newSecret);

    const beforeAddr = server.getAddress()!;
    await server.applyConfig({
      ...config,
      port: beforeAddr.port,
      pathPrefix: newPrefix,
      secretSalt: salt,
      secretHash: hash,
      corsOrigins: ['*'],
    });

    // Old prefix immediately returns stealth 404
    const oldPrefixRes = await fetch(`${baseUrl}/${config.pathPrefix}/api/v1/meta`, {
      headers: { Authorization: `Bearer ${secret}` },
    });
    expect(oldPrefixRes.status).toBe(404);
    expect(oldPrefixRes.headers.get('access-control-allow-origin')).toBeNull();

    // New prefix with old secret immediately returns 401
    const oldSecretRes = await fetch(`${baseUrl}/${newPrefix}/api/v1/meta`, {
      headers: { Authorization: `Bearer ${secret}` },
    });
    expect(oldSecretRes.status).toBe(401);

    // New prefix with new secret succeeds and emits '*' CORS without credentials
    const okRes = await fetch(`${baseUrl}/${newPrefix}/api/v1/meta`, {
      headers: {
        Authorization: `Bearer ${newSecret}`,
        Origin: 'https://any.example',
      },
    });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('access-control-allow-origin')).toBe('*');
    expect(okRes.headers.get('access-control-allow-credentials')).toBeNull();

    // Disabling closes the listening socket
    await server.applyConfig({
      ...config,
      port: beforeAddr.port,
      enabled: false,
    });
    expect(server.isListening()).toBe(false);
  });
});
