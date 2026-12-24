import { describe, expect, it, vi } from 'vitest';
import { TelemetrySemaphore } from '../../src/pipeline/telemetry-semaphore.js';
import { PubgReadCache, type TelemetryCacheEntry } from '../../src/pubg/match-cache.js';
import type { PubgMatchDetail } from '../../src/pubg/types.js';

function makeMatch(matchId: string, platform: 'steam' | 'kakao' = 'steam'): PubgMatchDetail {
  return {
    matchId,
    platform,
    mapName: 'Baltic_Main',
    gameMode: 'squad-fpp',
    matchType: 'official',
    isCustomMatch: false,
    createdAt: '2026-12-24T12:00:00Z',
    durationSec: 1600,
    telemetryUrl: `https://telemetry-cdn.pubg.com/${matchId}.json`,
    rosters: [],
  };
}

function makeTelemetry(degraded = false): TelemetryCacheEntry {
  return {
    highlights: [
      {
        category: 'throwable',
        title: '手雷双杀',
        description: '一颗手雷带走两名敌人',
        playerName: 'Alice',
        accountId: 'account.alice',
      },
    ],
    playerSignals: {},
    telemetryDegraded: degraded,
  };
}

describe('PubgReadCache (RF-3)', () => {
  it('caches L1 match details per platform:matchId with LRU eviction and TTL expiry', async () => {
    let now = 1_000_000;
    const cache = new PubgReadCache({
      maxMatches: 2,
      matchTtlMs: 10_000,
      nowMs: () => now,
    });

    const fetcher = vi.fn(async (id: string, platform: 'steam' | 'kakao' = 'steam') =>
      makeMatch(id, platform),
    );

    const m1 = await cache.getOrFetchMatch('steam', 'm1', () => fetcher('m1', 'steam'));
    const m1Hit = await cache.getOrFetchMatch('steam', 'm1', () => fetcher('m1', 'steam'));
    expect(m1Hit).toBe(m1);
    expect(fetcher).toHaveBeenCalledTimes(1);

    // Different platform uses a separate cache key
    await cache.getOrFetchMatch('kakao', 'm1', () => fetcher('m1', 'kakao'));
    expect(fetcher).toHaveBeenCalledTimes(2);

    // Touch steam:m1 so kakao:m1 becomes LRU, then insert steam:m2 -> evicts kakao:m1
    await cache.getOrFetchMatch('steam', 'm1', () => fetcher('m1', 'steam'));
    await cache.getOrFetchMatch('steam', 'm2', () => fetcher('m2', 'steam'));
    expect(cache.getStats()).toMatchObject({ matchSize: 2 });

    // steam:m1 is still cached; kakao:m1 was evicted
    await cache.getOrFetchMatch('steam', 'm1', () => fetcher('m1', 'steam'));
    expect(fetcher).toHaveBeenCalledTimes(3);
    await cache.getOrFetchMatch('kakao', 'm1', () => fetcher('m1', 'kakao'));
    expect(fetcher).toHaveBeenCalledTimes(4);

    // Advance past TTL -> all entries expire
    now += 10_000;
    expect(cache.getStats().matchSize).toBe(0);
    await cache.getOrFetchMatch('steam', 'm1', () => fetcher('m1', 'steam'));
    expect(fetcher).toHaveBeenCalledTimes(5);
  });

  it('coalesces concurrent L1 callers via Single-Flight and never caches failed or sync-throwing fetches', async () => {
    const cache = new PubgReadCache();

    let resolveFlight!: (m: PubgMatchDetail) => void;
    const fetcher = vi.fn(
      () =>
        new Promise<PubgMatchDetail>((resolve) => {
          resolveFlight = resolve;
        }),
    );

    const p1 = cache.getOrFetchMatch('steam', 'm-flight', fetcher);
    const p2 = cache.getOrFetchMatch('steam', 'm-flight', fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);

    const detail = makeMatch('m-flight');
    resolveFlight(detail);
    expect(await p1).toBe(detail);
    expect(await p2).toBe(detail);
    expect(cache.getStats()).toMatchObject({ matchHits: 1, matchMisses: 1, matchSize: 1 });

    // Async rejection must not be cached and must clear Single-Flight
    const asyncFail = vi.fn(async () => {
      throw new Error('transient 503');
    });
    await expect(cache.getOrFetchMatch('steam', 'm-err', asyncFail)).rejects.toThrow('transient 503');
    expect(cache.getStats().matchSize).toBe(1);

    // Synchronous throw must also clear Single-Flight cleanly
    const syncFail = vi.fn((): Promise<PubgMatchDetail> => {
      throw new Error('sync boom');
    });
    await expect(cache.getOrFetchMatch('steam', 'm-err', syncFail)).rejects.toThrow('sync boom');

    const recovered = makeMatch('m-err');
    const ok = await cache.getOrFetchMatch('steam', 'm-err', async () => recovered);
    expect(ok).toBe(recovered);
    expect(cache.getStats().matchSize).toBe(2);
  });

  it('enforces L2 LRU/TTL, Single-Flight, and anti-poisoning (never caches errors or telemetryDegraded: true)', async () => {
    let now = 5_000_000;
    const cache = new PubgReadCache({
      maxTelemetry: 2,
      telemetryTtlMs: 15_000,
      nowMs: () => now,
    });

    // Degraded result must NOT be cached
    const degradedRun = vi.fn(async () => makeTelemetry(true));
    const degraded = await cache.getOrExtractTelemetry('m1', 'r1', degradedRun);
    expect(degraded.telemetryDegraded).toBe(true);
    expect(cache.getStats().telemetrySize).toBe(0);

    // Next attempt runs extractor again and caches healthy result
    const healthy = makeTelemetry(false);
    const healthyRun = vi.fn(async () => healthy);
    expect(await cache.getOrExtractTelemetry('m1', 'r1', healthyRun)).toBe(healthy);
    expect(await cache.getOrExtractTelemetry('m1', 'r1', healthyRun)).toBe(healthy);
    expect(healthyRun).toHaveBeenCalledTimes(1);
    expect(cache.getStats().telemetrySize).toBe(1);

    // Async and sync errors are never cached
    await expect(
      cache.getOrExtractTelemetry('m-bad', 'r1', async () => {
        throw new Error('stream abort');
      }),
    ).rejects.toThrow('stream abort');
    await expect(
      cache.getOrExtractTelemetry('m-bad', 'r1', () => {
        throw new Error('sync parse fail');
      }),
    ).rejects.toThrow('sync parse fail');
    expect(cache.getStats().telemetrySize).toBe(1);

    // LRU eviction across maxTelemetry = 2
    await cache.getOrExtractTelemetry('m2', 'r2', async () => makeTelemetry(false));
    await cache.getOrExtractTelemetry('m1', 'r1', healthyRun); // touch m1:r1
    await cache.getOrExtractTelemetry('m3', 'r3', async () => makeTelemetry(false)); // evicts m2:r2
    expect(cache.getStats().telemetrySize).toBe(2);

    const m2Refetch = vi.fn(async () => makeTelemetry(false));
    await cache.getOrExtractTelemetry('m2', 'r2', m2Refetch);
    expect(m2Refetch).toHaveBeenCalledTimes(1);

    // TTL expiry
    now += 15_000;
    expect(cache.getStats().telemetrySize).toBe(0);
  });

  it('acquires TelemetrySemaphore zero times on L2 cache hit and Single-Flight coalesced waiters', async () => {
    const cache = new PubgReadCache();
    const semaphore = new TelemetrySemaphore(1);
    const runSpy = vi.spyOn(semaphore, 'run');

    let resolveExtract!: (entry: TelemetryCacheEntry) => void;
    const extract = () =>
      semaphore.run(
        () =>
          new Promise<TelemetryCacheEntry>((resolve) => {
            resolveExtract = resolve;
          }),
      );

    // Two concurrent channels request the same match:roster
    const p1 = cache.getOrExtractTelemetry('match-shared', 'roster-1', extract);
    const p2 = cache.getOrExtractTelemetry('match-shared', 'roster-1', extract);
    expect(runSpy).toHaveBeenCalledTimes(1);

    const entry = makeTelemetry(false);
    resolveExtract(entry);
    expect(await p1).toBe(entry);
    expect(await p2).toBe(entry);

    // Third channel hits L2 cache directly -> still only 1 semaphore acquisition total
    const p3 = await cache.getOrExtractTelemetry('match-shared', 'roster-1', extract);
    expect(p3).toBe(entry);
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(cache.getStats()).toMatchObject({
      telemetryHits: 2,
      telemetryMisses: 1,
      telemetrySize: 1,
    });
  });

  it('validates cache limits and TTL options', () => {
    expect(() => new PubgReadCache({ maxMatches: 0 })).toThrow(RangeError);
    expect(() => new PubgReadCache({ maxMatches: 1.5 })).toThrow(RangeError);
    expect(() => new PubgReadCache({ matchTtlMs: 0 })).toThrow(RangeError);
    expect(() => new PubgReadCache({ maxTelemetry: -1 })).toThrow(RangeError);
    expect(() => new PubgReadCache({ telemetryTtlMs: Number.NaN })).toThrow(RangeError);
  });
});
