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
});
