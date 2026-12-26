import type { Dispatcher } from 'undici';
import { describe, expect, it, vi } from 'vitest';
import type { PubgResponseLike } from '../../src/pubg/client.js';
import { PubgKeyPool } from '../../src/pubg/key-pool.js';
import { fingerprintSecret } from '../../src/security/secret-box.js';

function playerOkResponse(): PubgResponseLike {
  return new Response(
    JSON.stringify({
      data: [{ type: 'player', id: 'account.1', attributes: { name: 'Alice' } }],
    }),
    {
      status: 200,
      headers: { 'content-type': 'application/vnd.api+json' },
    },
  );
}

describe('PubgKeyPool (RF-2)', () => {
  it('shares a single rate limiter bucket for the same apiKey even across different proxies and direct mode', async () => {
    let now = 1_000_000;
    const sleeps: number[] = [];
    const fetchMock = vi.fn(async (): Promise<PubgResponseLike> => playerOkResponse());
    const createdAgents = new Map<string, { close: ReturnType<typeof vi.fn> }>();

    const pool = new PubgKeyPool({
      fetchImpl: fetchMock,
      nowMs: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
      createProxyAgent: (proxyUrl) => {
        const agent = { close: vi.fn(async () => {}) };
        createdAgents.set(proxyUrl, agent);
        return agent as unknown as Dispatcher;
      },
    });

    const sharedKey = 'pubg-shared-key-alpha';
    const handleA = pool.acquireClient({
      apiKey: sharedKey,
      proxyUrl: 'http://127.0.0.1:7890',
      rateLimitRpm: 2,
    });
    const handleB = pool.acquireClient({
      apiKey: sharedKey,
      rateLimitRpm: 2,
    });
    const handleC = pool.acquireClient({
      apiKey: sharedKey,
      proxyUrl: 'http://127.0.0.1:7891',
      rateLimitRpm: 2,
    });

    expect(handleA.fingerprint).toBe(fingerprintSecret(sharedKey));
    expect(handleB.fingerprint).toBe(handleA.fingerprint);
    expect(handleC.fingerprint).toBe(handleA.fingerprint);
    expect(handleA.fingerprint).toMatch(/^[0-9a-f]{12}$/);

    // 1st request via channel A (proxy 7890)
    await handleA.client.fetchPlayersByNames('steam', ['Alice']);
    // 2nd request via channel B (direct)
    await handleB.client.fetchPlayersByNames('steam', ['Alice']);
    expect(sleeps).toEqual([]);

    // 3rd request via channel C (proxy 7891) MUST hit the same bucket and sleep 60s
    await handleC.client.fetchPlayersByNames('steam', ['Alice']);
    expect(sleeps).toEqual([60_000]);

    await pool.closeAll();
  });

  it('isolates rate limiter buckets across distinct API keys', async () => {
    let now = 2_000_000;
    const sleeps: number[] = [];
    const fetchMock = vi.fn(async (): Promise<PubgResponseLike> => playerOkResponse());

    const pool = new PubgKeyPool({
      fetchImpl: fetchMock,
      nowMs: () => now,
      sleep: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });

    const handleA = pool.acquireClient({ apiKey: 'key-a', rateLimitRpm: 1 });
    const handleB = pool.acquireClient({ apiKey: 'key-b', rateLimitRpm: 1 });

    expect(handleA.fingerprint).not.toBe(handleB.fingerprint);

    await handleA.client.fetchPlayersByNames('steam', ['Alice']);
    await handleB.client.fetchPlayersByNames('steam', ['Bob']);
    expect(sleeps).toEqual([]);

    await handleA.client.fetchPlayersByNames('steam', ['Alice']);
    expect(sleeps).toEqual([60_000]);

    await pool.closeAll();
  });

  it('refcounts shared ProxyAgent across normalized URLs, survives single-channel release/close, and closes only at zero', async () => {
    const closeSpy = vi.fn(async () => {});
    const createProxyAgent = vi.fn(() => ({ close: closeSpy }) as unknown as Dispatcher);
    const pool = new PubgKeyPool({ createProxyAgent });

    const handleA = pool.acquireClient({
      apiKey: 'key-a',
      proxyUrl: 'http://127.0.0.1:7890',
    });
    const handleB = pool.acquireClient({
      apiKey: 'key-b',
      proxyUrl: 'HTTP://127.0.0.1:7890/',
    });

    // Normalized URLs share one ProxyAgent instance
    expect(createProxyAgent).toHaveBeenCalledTimes(1);

    // PubgClient.close() must NEVER close a pooled ProxyAgent
    await handleA.client.close();
    expect(closeSpy).not.toHaveBeenCalled();

    // Releasing handleA (even repeatedly) must leave the ProxyAgent open for handleB
    handleA.release();
    handleA.release();
    await Promise.resolve();
    expect(closeSpy).not.toHaveBeenCalled();

    // Releasing handleB drops refcount from 1 -> 0 and closes the shared ProxyAgent
    handleB.release();
    await pool.closeAll();
    expect(closeSpy).toHaveBeenCalledTimes(1);

    // Subsequent acquisition creates a fresh ProxyAgent rather than reusing the closed one
    const handleC = pool.acquireClient({
      apiKey: 'key-c',
      proxyUrl: 'http://127.0.0.1:7890',
    });
    expect(createProxyAgent).toHaveBeenCalledTimes(2);
    handleC.release();
    await pool.closeAll();
    expect(closeSpy).toHaveBeenCalledTimes(2);
  });

  it('closes all active pooled ProxyAgents on closeAll() and ignores late release() calls', async () => {
    const spies = [vi.fn(async () => {}), vi.fn(async () => {})];
    let idx = 0;
    const pool = new PubgKeyPool({
      createProxyAgent: () => {
        const close = spies[idx++]!;
        return { close } as unknown as Dispatcher;
      },
    });

    const h1 = pool.acquireClient({ apiKey: 'k1', proxyUrl: 'http://127.0.0.1:7890' });
    const h2 = pool.acquireClient({ apiKey: 'k2', proxyUrl: 'http://127.0.0.1:7891' });

    await pool.closeAll();
    expect(spies[0]).toHaveBeenCalledTimes(1);
    expect(spies[1]).toHaveBeenCalledTimes(1);

    // Late release and repeated closeAll must not double-close
    h1.release();
    h2.release();
    await pool.closeAll();
    expect(spies[0]).toHaveBeenCalledTimes(1);
    expect(spies[1]).toHaveBeenCalledTimes(1);
  });

  it('validates apiKey and rateLimitRpm and skips ProxyAgent when proxyUrl is blank', async () => {
    const createProxyAgent = vi.fn(() => ({ close: vi.fn(async () => {}) }) as unknown as Dispatcher);
    const pool = new PubgKeyPool({ createProxyAgent });

    expect(() => pool.acquireClient({ apiKey: '   ' })).toThrow();
    expect(() => pool.acquireClient({ apiKey: 'valid', rateLimitRpm: 0 })).toThrow(RangeError);
    expect(() => new PubgKeyPool({ defaultRateLimitRpm: 0 })).toThrow(RangeError);

    const h = pool.acquireClient({ apiKey: 'valid', proxyUrl: '   ' });
    expect(createProxyAgent).not.toHaveBeenCalled();
    h.release();
    await pool.closeAll();
  });

  it('tracks bucket metadata, boundChannelCount across hot-reloads, 24h 429/authError counters, and PubgBucketMetric contract fields', async () => {
    let now = 5_000_000;
    const pool = new PubgKeyPool({
      nowMs: () => now,
      fetchImpl: async () =>
        new Response('unauthorized', { status: 401 }),
    });

    const sharedKey = 'sk-shared-bucket-test-key-0001';
    const byokKey = 'sk-byok-bucket-test-key-0002';

    const h1 = pool.acquireClient({
      apiKey: sharedKey,
      rateLimitRpm: 15,
      label: 'Shared Key #1',
      isSharedPool: true,
      healthStatus: 'healthy',
      channelId: 'ch-1',
      defaultPriority: 'shared_background',
    });
    // Re-acquiring same channelId during hot-reload keeps boundChannelCount === 1
    const h1Reload = pool.acquireClient({
      apiKey: sharedKey,
      channelId: 'ch-1',
    });
    const h2 = pool.acquireClient({
      apiKey: sharedKey,
      channelId: 'ch-2',
    });
    const hByok = pool.acquireClient({
      apiKey: byokKey,
      rateLimitRpm: 10,
      label: 'BYOK Alpha',
      isSharedPool: false,
      channelId: 'ch-3',
      defaultPriority: 'byok_or_boost',
    });

    // Trigger a real 401 via PubgClient (should increment authErrorCount24h automatically)
    await expect(h1.client.fetchPlayersByNames('steam', ['Alice'])).rejects.toThrow(/401/);

    pool.record429(h1.fingerprint);
    pool.record429(h1.fingerprint);
    pool.recordAuthError(hByok.fingerprint);
    // Unknown fingerprint is safely ignored
    pool.record429('000000000000');
    pool.recordAuthError('000000000000');

    let metrics = pool.getBucketMetrics();
    const sharedMetric = metrics.find((m) => m.fingerprint === h1.fingerprint)!;
    expect(sharedMetric).toEqual({
      fingerprint: fingerprintSecret(sharedKey),
      label: 'Shared Key #1',
      isSharedPool: true,
      rpmLimit: 15,
      recent1mRequests: 1,
      interactiveQueueDepth: 0,
      boostQueueDepth: 0,
      backgroundQueueDepth: 0,
      rateLimit429Count24h: 2,
      authErrorCount24h: 1,
      healthStatus: 'healthy',
      boundChannelCount: 2,
    });
    expect(sharedMetric.fingerprint).toMatch(/^[0-9a-f]{12}$/);

    // Release one of ch-1's two handles -> count remains 2
    h1.release();
    expect(pool.getBucketMetrics().find((m) => m.fingerprint === h1.fingerprint)!.boundChannelCount).toBe(2);

    // Release second handle for ch-1 -> drops to 1
    h1Reload.release();
    expect(pool.getBucketMetrics().find((m) => m.fingerprint === h1.fingerprint)!.boundChannelCount).toBe(1);

    // Advance > 24h -> rolling counters decay to 0
    now += 86_400_000 + 1;
    metrics = pool.getBucketMetrics();
    const decayedShared = metrics.find((m) => m.fingerprint === h1.fingerprint)!;
    expect(decayedShared.recent1mRequests).toBe(0);
    expect(decayedShared.rateLimit429Count24h).toBe(0);
    expect(decayedShared.authErrorCount24h).toBe(0);

    // Update bucket metadata explicitly
    pool.updateBucketMeta(h1.fingerprint, { healthStatus: 'auth_error', rateLimitRpm: 20 });
    const updated = pool.getBucketMetrics().find((m) => m.fingerprint === h1.fingerprint)!;
    expect(updated.healthStatus).toBe('auth_error');
    expect(updated.rpmLimit).toBe(20);

    h2.release();
    hByok.release();
    await pool.closeAll();
  });

  it('records 429 retries in rateLimit429Count24h on the pooled limiter bucket', async () => {
    let calls = 0;
    const now = 10_000;
    const pool = new PubgKeyPool({
      nowMs: () => now,
      sleep: async () => {},
      fetchImpl: async () => {
        calls += 1;
        if (calls === 1) {
          return new Response('rate limited', {
            status: 429,
            headers: { 'Retry-After': '0' },
          });
        }
        return playerOkResponse();
      },
    });

    const handle = pool.acquireClient({
      apiKey: 'sk-429-test-key',
      rateLimitRpm: 10,
      channelId: 'ch-429',
    });
    await handle.client.fetchPlayersByNames('steam', ['Alice']);

    const bucket = pool.getBucketMetrics().find((m) => m.fingerprint === handle.fingerprint)!;
    expect(bucket.rateLimit429Count24h).toBe(1);
    expect(bucket.authErrorCount24h).toBe(0);

    handle.release();
    await pool.closeAll();
  });
});

describe('PrioritySlidingWindowRateLimiter (Phase 5 3-tier & Round-Robin, RF-5)', () => {
  it('enforces strict priority interactive > byok_or_boost > shared_background (mapping legacy background), Round-Robin per channel, and reports queue depths', async () => {
    const { PrioritySlidingWindowRateLimiter } = await import('../../src/pubg/client.js');

    let now = 1_000;
    const pendingSleeps: Array<() => void> = [];
    const limiter = new PrioritySlidingWindowRateLimiter(
      1,
      60_000,
      () => now,
      () =>
        new Promise<void>((resolve) => {
          pendingSleeps.push(resolve);
        }),
    );

    const granted: string[] = [];

    // Consume initial slot immediately
    await limiter.acquire('shared_background', 'seed');

    // Enqueue waiters across all 3 tiers + legacy 'background' alias
    const tasks = [
      limiter.acquire('shared_background', 'bgA').then(() => granted.push('bgA-1')),
      limiter.acquire('shared_background', 'bgA').then(() => granted.push('bgA-2')),
      limiter.acquire('background', 'bgB').then(() => granted.push('bgB-1')),
      limiter.acquire('byok_or_boost', 'boostA').then(() => granted.push('boostA-1')),
      limiter.acquire('byok_or_boost', 'boostA').then(() => granted.push('boostA-2')),
      limiter.acquire('byok_or_boost', 'boostB').then(() => granted.push('boostB-1')),
      limiter.acquire('interactive', 'intA').then(() => granted.push('intA-1')),
      limiter.acquire('interactive', 'intB').then(() => granted.push('intB-1')),
      limiter.acquire('interactive', 'intA').then(() => granted.push('intA-2')),
    ];

    // Let pump start and block on sleep
    await Promise.resolve();
    await Promise.resolve();

    expect(limiter.getMetrics()).toEqual({
      rpmLimit: 1,
      recent1mRequests: 1,
      interactiveQueueDepth: 3,
      boostQueueDepth: 3,
      backgroundQueueDepth: 3,
      rateLimit429Count24h: 0,
      authErrorCount24h: 0,
    });

    // Release one slot at a time
    while (granted.length < tasks.length) {
      expect(pendingSleeps.length).toBeGreaterThan(0);
      now += 60_000;
      const wake = pendingSleeps.shift()!;
      wake();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    }

    await Promise.all(tasks);

    // Strict lane precedence + per-channel Round-Robin within every lane
    expect(granted).toEqual([
      'intA-1',
      'intB-1',
      'intA-2',
      'boostA-1',
      'boostB-1',
      'boostA-2',
      'bgA-1',
      'bgB-1',
      'bgA-2',
    ]);

    expect(limiter.getMetrics().interactiveQueueDepth).toBe(0);
    expect(limiter.getMetrics().boostQueueDepth).toBe(0);
    expect(limiter.getMetrics().backgroundQueueDepth).toBe(0);
  });
});
