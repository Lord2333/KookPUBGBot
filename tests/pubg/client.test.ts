import { ProxyAgent, fetch as undiciFetch } from 'undici';
import { describe, expect, it, vi } from 'vitest';
import {
  classifyDamageCauser,
  getGameModeLabel,
  getMapLabel,
  getWeaponLabel,
} from '../../src/pubg/dictionaries.js';
import {
  MAX_RETRY_AFTER_MS,
  PrioritySlidingWindowRateLimiter,
  PubgApiError,
  PubgClient,
  PubgNotFoundError,
  type PubgFetchInit,
  type PubgResponseLike,
} from '../../src/pubg/client.js';

function jsonResponse(
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): PubgResponseLike {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: {
      'content-type': 'application/vnd.api+json',
      ...init.headers,
    },
  });
}

function makePlayerPayload(
  players: Array<{ id: string; name: string; matches?: string[]; shardId?: string }>,
) {
  return {
    data: players.map((p) => ({
      type: 'player',
      id: p.id,
      attributes: {
        name: p.name,
        shardId: p.shardId ?? 'steam',
      },
      relationships: {
        matches: {
          data: (p.matches ?? []).map((id) => ({ type: 'match', id })),
        },
      },
    })),
  };
}

describe('PUBG dictionaries', () => {
  describe('getMapLabel', () => {
    it('maps all major PUBG maps to Chinese and English names', () => {
      expect(getMapLabel('Baltic_Main')).toEqual({ zh: '艾伦格', en: 'Erangel' });
      expect(getMapLabel('Erangel_Main')).toEqual({ zh: '艾伦格', en: 'Erangel' });
      expect(getMapLabel('Desert_Main')).toEqual({ zh: '米拉玛', en: 'Miramar' });
      expect(getMapLabel('Savage_Main')).toEqual({ zh: '萨诺', en: 'Sanhok' });
      expect(getMapLabel('DihorOtok_Main')).toEqual({ zh: '维寒迪', en: 'Vikendi' });
      expect(getMapLabel('Summerland_Main')).toEqual({ zh: '卡拉金', en: 'Karakin' });
      expect(getMapLabel('Chimera_Main')).toEqual({ zh: '帕拉莫', en: 'Paramo' });
      expect(getMapLabel('Heaven_Main')).toEqual({ zh: '褐湾', en: 'Haven' });
      expect(getMapLabel('Tiger_Main')).toEqual({ zh: '泰戈', en: 'Taego' });
      expect(getMapLabel('Kiki_Main')).toEqual({ zh: '帝斯顿', en: 'Deston' });
      expect(getMapLabel('Neon_Main')).toEqual({ zh: '荣都', en: 'Rondo' });
      expect(getMapLabel('Range_Main')).toEqual({ zh: '训练场', en: 'Camp Jackal' });
    });

    it('falls back safely for unknown or empty map names', () => {
      expect(getMapLabel('FutureMap_Main')).toEqual({
        zh: 'FutureMap_Main',
        en: 'FutureMap_Main',
      });
      expect(getMapLabel('')).toEqual({ zh: '未知地图', en: 'Unknown' });
    });
  });

  describe('getGameModeLabel', () => {
    it('formats battle royale, competitive, casual, custom, and arcade modes', () => {
      expect(getGameModeLabel('squad-fpp', 'competitive')).toBe('竞技四排 FPP');
      expect(getGameModeLabel('squad', 'competitive')).toBe('竞技四排 TPP');
      expect(getGameModeLabel('squad', 'official')).toBe('四排 TPP');
      expect(getGameModeLabel('squad-fpp', 'official')).toBe('四排 FPP');
      expect(getGameModeLabel('squad', 'airoyale')).toBe('休闲四排 TPP');
      expect(getGameModeLabel('duo-fpp')).toBe('双排 FPP');
      expect(getGameModeLabel('duo')).toBe('双排 TPP');
      expect(getGameModeLabel('solo-fpp')).toBe('单排 FPP');
      expect(getGameModeLabel('solo')).toBe('单排 TPP');
      expect(getGameModeLabel('squad-fpp', 'custom')).toBe('自定义四排 FPP');
      expect(getGameModeLabel('tdm', 'arcade')).toBe('团队淘汰赛 (TDM)');
      expect(getGameModeLabel('ibr', 'arcade')).toBe('激战模式 · TPP');
      expect(getGameModeLabel('ibr', 'event')).toBe('激战模式 · TPP');
      expect(getGameModeLabel('ibr-fpp', 'event')).toBe('激战模式 · FPP');
      expect(getGameModeLabel('intense', 'event')).toBe('激战模式 · TPP');
    });
  });

  describe('getWeaponLabel', () => {
    it('returns localized labels for firearms, throwables, melee, crossbow, vehicles, and environment', () => {
      expect(getWeaponLabel('WeapHK416_C')).toBe('M416');
      expect(getWeaponLabel('WeapAK47_C')).toBe('AKM');
      expect(getWeaponLabel('WeapBerylM762_C')).toBe('M762');
      expect(getWeaponLabel('WeapKar98k_C')).toBe('Kar98k');
      expect(getWeaponLabel('WeapAWM_C')).toBe('AWM');
      expect(getWeaponLabel('ProjGrenade_C')).toBe('破片手雷');
      expect(getWeaponLabel('ProjMolotov_C')).toBe('燃烧瓶');
      expect(getWeaponLabel('ProjC4_C')).toBe('C4 炸药');
      expect(getWeaponLabel('ProjStickyGrenade_C')).toBe('粘性炸弹');
      expect(getWeaponLabel('BluezoneGrenade_C')).toBe('蓝圈手雷');
      expect(getWeaponLabel('WeapPanzerFaust100M1_C')).toBe('铁拳火箭筒');
      expect(getWeaponLabel('Mortar_Projectile_C')).toBe('迫击炮');
      expect(getWeaponLabel('WeapCrossbow_1_C')).toBe('十字弩');
      expect(getWeaponLabel('WeapPan_C')).toBe('平底锅');
      expect(getWeaponLabel('WeapMachete_C')).toBe('砍刀');
      expect(getWeaponLabel('WeapCowbar_C')).toBe('撬棍');
      expect(getWeaponLabel('WeapCrowbar_C')).toBe('撬棍');
      expect(getWeaponLabel('WeapSickle_C')).toBe('镰刀');
      expect(getWeaponLabel('PlayerMale_A_C')).toBe('拳头');
      expect(getWeaponLabel('Uaz_A_01_C')).toBe('UAZ 吉普车');
      expect(getWeaponLabel('Dacia_A_01_v2_C')).toBe('达西亚轿车');
      expect(getWeaponLabel('BP_BRDM_C')).toBe('BRDM 装甲车');
      expect(getWeaponLabel('Damage_BlueZone')).toBe('蓝圈');
      expect(getWeaponLabel('Damage_Instant_Fall')).toBe('摔落');
      expect(getWeaponLabel('Damage_Explosion_RedZone')).toBe('轰炸区');
    });

    it('supports case-insensitive weapon lookup and guards dictionary lookups against Object.prototype collisions', () => {
      expect(getWeaponLabel('weaphk416_c')).toBe('M416');
      expect(getWeaponLabel('PROJGRENADE_C')).toBe('破片手雷');
      expect(getWeaponLabel('toString')).toBe('toString');
      expect(getWeaponLabel('constructor')).toBe('constructor');
      expect(getWeaponLabel('__proto__')).toBe('__proto__');

      expect(getMapLabel('toString')).toEqual({ zh: 'toString', en: 'toString' });
      expect(getMapLabel('constructor')).toEqual({ zh: 'constructor', en: 'constructor' });
      expect(getGameModeLabel('toString', 'constructor')).toBe('toString');
      expect(getGameModeLabel('squad-fpp', 'valueOf')).toBe('四排 FPP');
    });
  });

  describe('classifyDamageCauser', () => {
    it('classifies throwables, explosives, crossbow, melee, vehicles, environment, and guns accurately', () => {
      // Throwables & explosives
      expect(classifyDamageCauser('ProjGrenade_C')).toBe('throwable');
      expect(classifyDamageCauser('ProjMolotov_C')).toBe('throwable');
      expect(classifyDamageCauser('ProjC4_C')).toBe('throwable');
      expect(classifyDamageCauser('ProjStickyGrenade_C')).toBe('throwable');
      expect(classifyDamageCauser('BluezoneGrenade_C')).toBe('throwable');
      expect(classifyDamageCauser('Bluezonebomb_EffectActor_C', 'Damage_BlueZoneGrenade')).toBe(
        'throwable',
      );
      expect(classifyDamageCauser('WeapPanzerFaust100M1_C')).toBe('throwable');
      expect(classifyDamageCauser('PanzerFaust100M_Projectile_C')).toBe('throwable');
      expect(classifyDamageCauser('Mortar_Projectile_C')).toBe('throwable');

      // Crossbow
      expect(classifyDamageCauser('WeapCrossbow_1_C')).toBe('crossbow');
      expect(classifyDamageCauser('WeapCrossbow_1_C', 'Damage_Gun')).toBe('crossbow');

      // Melee
      expect(classifyDamageCauser('WeapPan_C')).toBe('melee');
      expect(classifyDamageCauser('WeapMachete_C')).toBe('melee');
      expect(classifyDamageCauser('WeapCowbar_C')).toBe('melee');
      expect(classifyDamageCauser('WeapSickle_C')).toBe('melee');
      expect(classifyDamageCauser('WeapPanProjectile_C', 'Damage_MeleeThrow')).toBe('melee');
      expect(classifyDamageCauser('Damage_Melee')).toBe('melee');
      expect(classifyDamageCauser('PlayerMale_A_C', 'Damage_Punch')).toBe('melee');

      // Vehicles
      expect(classifyDamageCauser('Damage_VehicleHit')).toBe('vehicle');
      expect(classifyDamageCauser('Uaz_A_01_C', 'Damage_VehicleHit')).toBe('vehicle');
      expect(classifyDamageCauser('Dacia_A_01_v2_C', 'Damage_Explosion_Vehicle')).toBe('vehicle');
      expect(classifyDamageCauser('Buggy_A_01_C')).toBe('vehicle');

      // Environmental deaths
      expect(classifyDamageCauser('Damage_BlueZone')).toBe('bluezone');
      expect(classifyDamageCauser('BattleRoyaleModeController_Def_C', 'Damage_BlueZone')).toBe(
        'bluezone',
      );
      expect(classifyDamageCauser('Damage_Instant_Fall')).toBe('fall');
      expect(classifyDamageCauser('PlayerMale_A_C', 'Damage_Instant_Fall')).toBe('fall');
      expect(classifyDamageCauser('Damage_Explosion_RedZone')).toBe('redzone');
      expect(classifyDamageCauser('RedZoneBomb_C', 'Damage_Explosion_RedZone')).toBe('redzone');

      // Guns & other
      expect(classifyDamageCauser('WeapHK416_C', 'Damage_Gun')).toBe('gun');
      expect(classifyDamageCauser('WeapKar98k_C')).toBe('gun');
      expect(classifyDamageCauser('Damage_Drown')).toBe('other');
      expect(classifyDamageCauser('')).toBe('other');
    });

    it('maps and classifies modern PUBG telemetry causers observed in live matches (molotov fire actors, TslGameMode bluezone, RPD, Revo7 repeating crossbow, Jerrycan, pickaxe throw)', () => {
      // Molotov fire actors
      expect(getWeaponLabel('BP_FireEffectController_C')).toBe('燃烧瓶');
      expect(getWeaponLabel('BP_MolotovFireDebuff_C')).toBe('燃烧瓶');
      expect(classifyDamageCauser('BP_FireEffectController_C')).toBe('throwable');
      expect(classifyDamageCauser('BP_MolotovFireDebuff_C')).toBe('throwable');

      // Bare Jerrycan
      expect(getWeaponLabel('Jerrycan')).toBe('汽油桶');
      expect(classifyDamageCauser('Jerrycan', 'Damage_Explosion_JerryCan')).toBe('throwable');

      // Modern bluezone mode actors
      expect(getWeaponLabel('TslGameModeBase_BattleRoyaleBP_C')).toBe('蓝圈');
      expect(getWeaponLabel('TslGameMode_IntenseBattleRoyaleBP_C')).toBe('蓝圈');
      expect(classifyDamageCauser('TslGameModeBase_BattleRoyaleBP_C')).toBe('bluezone');
      expect(classifyDamageCauser('TslGameMode_IntenseBattleRoyaleBP_C')).toBe('bluezone');

      // Pickaxe throw, RPD, Repeating Crossbow (Revo7), Bluechip care package
      expect(getWeaponLabel('WeapPickaxeProjectile_C')).toBe('投掷镐');
      expect(classifyDamageCauser('WeapPickaxeProjectile_C', 'Damage_MeleeThrow')).toBe('melee');
      expect(getWeaponLabel('WeapRPD_C')).toBe('RPD');
      expect(classifyDamageCauser('WeapRPD_C', 'Damage_Gun')).toBe('gun');
      expect(getWeaponLabel('WeapRevo7_C')).toBe('连发十字弩');
      expect(classifyDamageCauser('WeapRevo7_C', 'Damage_Gun')).toBe('crossbow');
      expect(getWeaponLabel('BP_CarePackageDrop_Bluechip_C')).toBe('召回空投');
    });
  });
});

describe('PubgClient', () => {
  it('batches 12 player IDs into 2 HTTP calls (10 + 2), returns renamed names, and parses matchIds', async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (url: string): Promise<PubgResponseLike> => {
      requestedUrls.push(url);
      const queryPart = url.split('filter[playerIds]=')[1] ?? '';
      const ids = queryPart.split(',').map(decodeURIComponent);

      return jsonResponse(
        makePlayerPayload(
          ids.map((id, idx) => ({
            id,
            name: id === 'account.01' ? 'RenamedAlice' : `Player_${id}`,
            matches: [`match-${id}-a`, `match-${id}-b`, ...(idx === 0 ? [`match-${id}-c`] : [])],
          })),
        ),
      );
    });

    const client = new PubgClient({
      apiKey: 'secret-pubg-key',
      fetchImpl: fetchMock,
    });

    const ids = Array.from({ length: 12 }, (_, i) => `account.${String(i + 1).padStart(2, '0')}`);
    const players = await client.fetchPlayersByIds('steam', ids);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(requestedUrls[0]).toBe(
      `https://api.pubg.com/shards/steam/players?filter[playerIds]=${ids.slice(0, 10).join(',')}`,
    );
    expect(requestedUrls[1]).toBe(
      `https://api.pubg.com/shards/steam/players?filter[playerIds]=${ids.slice(10, 12).join(',')}`,
    );

    expect(players).toHaveLength(12);
    expect(players[0]).toEqual({
      accountId: 'account.01',
      name: 'RenamedAlice',
      platform: 'steam',
      matchIds: ['match-account.01-a', 'match-account.01-b', 'match-account.01-c'],
    });
    expect(players[11]).toEqual({
      accountId: 'account.12',
      name: 'Player_account.12',
      platform: 'steam',
      matchIds: ['match-account.12-a', 'match-account.12-b'],
    });
  });

  it('deduplicates, URL-encodes player names, batches by 10, and skips empty input with 0 HTTP calls', async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (url: string): Promise<PubgResponseLike> => {
      requestedUrls.push(url);
      return jsonResponse(
        makePlayerPayload([
          { id: 'account.a', name: 'Alice+1', matches: ['m-1'] },
          { id: 'account.b', name: 'Bob Smith', matches: [] },
        ]),
      );
    });

    const client = new PubgClient({
      apiKey: 'secret-pubg-key',
      fetchImpl: fetchMock,
    });

    expect(await client.fetchPlayersByNames('steam', [])).toEqual([]);
    expect(await client.fetchPlayersByNames('steam', ['   ', ''])).toEqual([]);
    expect(await client.fetchPlayersByIds('steam', [])).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();

    const result = await client.fetchPlayersByNames('kakao', [
      'Alice+1',
      'Bob Smith',
      'Alice+1',
      ' ',
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(requestedUrls[0]).toBe(
      'https://api.pubg.com/shards/kakao/players?filter[playerNames]=Alice%2B1,Bob%20Smith',
    );
    expect(result).toEqual([
      { accountId: 'account.a', name: 'Alice+1', platform: 'kakao', matchIds: ['m-1'] },
      { accountId: 'account.b', name: 'Bob Smith', platform: 'kakao', matchIds: [] },
    ]);
  });

  it('enforces 10 req/min sliding window on /players while fetchMatch and openTelemetryStream bypass it', async () => {
    let now = 1_000_000;
    const sleeps: number[] = [];

    const fetchMock = vi.fn(async (url: string): Promise<PubgResponseLike> => {
      if (url.includes('/players')) {
        return jsonResponse(makePlayerPayload([{ id: 'account.1', name: 'Alice', matches: [] }]));
      }
      if (url.includes('/matches/')) {
        return jsonResponse({
          data: {
            type: 'match',
            id: 'match-1',
            attributes: {
              mapName: 'Baltic_Main',
              gameMode: 'squad-fpp',
              matchType: 'official',
              isCustomMatch: false,
              createdAt: '2026-12-12T04:00:00Z',
              duration: 1500,
            },
          },
          included: [],
        });
      }
      return new Response('[]', { status: 200 });
    });

    const client = new PubgClient({
      apiKey: 'test-key',
      fetchImpl: fetchMock,
      nowMs: () => now,
      sleepMs: async (ms: number) => {
        sleeps.push(ms);
        now += ms;
      },
      maxPlayersRequestsPerMin: 10,
    });

    // First 10 /players requests happen at t = 1_000_000..1_009_000 with zero sleeps
    for (let i = 0; i < 10; i++) {
      await client.fetchPlayersByIds('steam', [`account.${i}`]);
      now += 1_000;
    }
    expect(sleeps).toEqual([]);

    // Now at t = 1_010_000 with /players window saturated, fetchMatch and openTelemetryStream MUST NOT sleep
    await client.fetchMatch('steam', 'match-1');
    const stream = await client.openTelemetryStream('https://telemetry-cdn.pubg.com/t.json');
    await stream.cancel();
    expect(sleeps).toEqual([]);

    // 11th /players request must sleep until oldest timestamp (1_000_000) + 60_000 = 1_060_000 -> 50_000 ms
    await client.fetchPlayersByIds('steam', ['account.10']);
    expect(sleeps).toEqual([50_000]);
  });

  it('serializes concurrent /players rate-limit reservations so parallel calls cannot exceed window', async () => {
    let now = 5_000_000;
    const sleeps: number[] = [];
    const callTimes: number[] = [];

    const fetchMock = vi.fn(async (): Promise<PubgResponseLike> => {
      callTimes.push(now);
      return jsonResponse(makePlayerPayload([{ id: 'account.1', name: 'Alice', matches: [] }]));
    });

    const client = new PubgClient({
      apiKey: 'test-key',
      fetchImpl: fetchMock,
      nowMs: () => now,
      sleepMs: async (ms: number) => {
        await new Promise((resolve) => setImmediate(resolve));
        sleeps.push(ms);
        now += ms;
      },
      maxPlayersRequestsPerMin: 3,
    });

    await Promise.all([
      client.fetchPlayersByIds('steam', ['account.1']),
      client.fetchPlayersByIds('steam', ['account.2']),
      client.fetchPlayersByIds('steam', ['account.3']),
      client.fetchPlayersByIds('steam', ['account.4']),
      client.fetchPlayersByIds('steam', ['account.5']),
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(sleeps).toEqual([60_000]);
    expect(callTimes.filter((t) => t === 5_000_000)).toHaveLength(3);
    expect(callTimes.filter((t) => t === 5_060_000)).toHaveLength(2);
  });

  it('throws PubgNotFoundError immediately on HTTP 404 with zero retries', async () => {
    const sleeps: number[] = [];
    const fetchMock = vi.fn(async (): Promise<PubgResponseLike> => {
      return jsonResponse(
        { errors: [{ title: 'Not Found', detail: 'No Players Found Matching Criteria' }] },
        { status: 404 },
      );
    });

    const client = new PubgClient({
      apiKey: 'test-key',
      fetchImpl: fetchMock,
      sleepMs: async (ms) => {
        sleeps.push(ms);
      },
    });

    await expect(client.fetchPlayersByNames('steam', ['NoSuchPlayer'])).rejects.toBeInstanceOf(
      PubgNotFoundError,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });

  it('throws PubgApiError immediately on non-retryable 4xx (e.g. 401)', async () => {
    const sleeps: number[] = [];
    const fetchMock = vi.fn(async (): Promise<PubgResponseLike> => {
      return jsonResponse({ errors: [{ title: 'Unauthorized' }] }, { status: 401 });
    });

    const client = new PubgClient({
      apiKey: 'bad-key',
      fetchImpl: fetchMock,
      sleepMs: async (ms) => {
        sleeps.push(ms);
      },
    });

    await expect(client.fetchMatch('steam', 'match-1')).rejects.toBeInstanceOf(PubgApiError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleeps).toEqual([]);
  });

  it('retries HTTP 429 respecting Retry-After header and retries HTTP 503 up to 3 times with backoff', async () => {
    let now = 2_000_000;
    const sleeps: number[] = [];

    // Case 1: 429 with Retry-After: 3, then 503, then 200 OK
    let attempt = 0;
    const fetchRecover = vi.fn(async (): Promise<PubgResponseLike> => {
      attempt += 1;
      if (attempt === 1) {
        return jsonResponse({ error: 'rate limited' }, { status: 429, headers: { 'Retry-After': '3' } });
      }
      if (attempt === 2) {
        return jsonResponse({ error: 'service unavailable' }, { status: 503 });
      }
      return jsonResponse(makePlayerPayload([{ id: 'account.1', name: 'Alice', matches: ['m1'] }]));
    });

    const client1 = new PubgClient({
      apiKey: 'test-key',
      fetchImpl: fetchRecover,
      nowMs: () => now,
      sleepMs: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });

    const players = await client1.fetchPlayersByNames('steam', ['Alice']);
    expect(players).toHaveLength(1);
    expect(fetchRecover).toHaveBeenCalledTimes(3);
    expect(sleeps[0]).toBe(3_000);
    expect(sleeps[1]).toBeGreaterThan(0);

    // Case 2: Persistent 503 exhausts exactly 3 retries (4 total attempts)
    const sleepsExhausted: number[] = [];
    const fetchAlways503 = vi.fn(async (): Promise<PubgResponseLike> => {
      return jsonResponse({ error: 'down' }, { status: 503 });
    });

    const client2 = new PubgClient({
      apiKey: 'test-key',
      fetchImpl: fetchAlways503,
      nowMs: () => now,
      sleepMs: async (ms) => {
        sleepsExhausted.push(ms);
        now += ms;
      },
    });

    await expect(client2.fetchMatch('steam', 'match-503')).rejects.toBeInstanceOf(PubgApiError);
    expect(fetchAlways503).toHaveBeenCalledTimes(4);
    expect(sleepsExhausted).toHaveLength(3);
    // Exponential backoff increases across retries
    expect(sleepsExhausted[1]!).toBeGreaterThan(sleepsExhausted[0]!);
    expect(sleepsExhausted[2]!).toBeGreaterThan(sleepsExhausted[1]!);
  });

  it('fetchMatch parses attributes, stitches rosters and participants from included, and extracts telemetry URL', async () => {
    const telemetryUrl =
      'https://telemetry-cdn.pubg.com/bluehole-pubg/steam/2026/12/12/05/00/asset-1-telemetry.json';

    const fetchMock = vi.fn(async (): Promise<PubgResponseLike> => {
      return jsonResponse({
        data: {
          type: 'match',
          id: 'match-abc',
          attributes: {
            mapName: 'Baltic_Main',
            gameMode: 'squad-fpp',
            matchType: 'competitive',
            isCustomMatch: false,
            createdAt: '2026-12-12T04:15:00Z',
            duration: 1842,
          },
          relationships: {
            assets: {
              data: [{ type: 'asset', id: 'asset-1' }],
            },
            rosters: {
              data: [
                { type: 'roster', id: 'roster-1' },
                { type: 'roster', id: 'roster-2' },
              ],
            },
          },
        },
        included: [
          {
            type: 'participant',
            id: 'p-1',
            attributes: {
              stats: {
                playerId: 'account.alice',
                name: 'Alice',
                kills: 6,
                assists: 2,
                DBNOs: 5,
                damageDealt: 712.5,
                revives: 1,
                timeSurvived: 1842,
                headshotKills: 3,
                longestKill: 215.4,
                winPlace: 1,
              },
            },
          },
          {
            type: 'participant',
            id: 'p-2',
            attributes: {
              stats: {
                playerId: 'account.bob',
                name: 'Bob',
                kills: 3,
                assists: 4,
                DBNOs: 2,
                damageDealt: 430.1,
                revives: 2,
                timeSurvived: 1842,
                headshotKills: 1,
                longestKill: 98.2,
                winPlace: 1,
              },
            },
          },
          {
            type: 'participant',
            id: 'p-3',
            attributes: {
              stats: {
                playerId: 'account.charlie',
                name: 'Charlie',
                kills: 1,
                assists: 0,
                DBNOs: 1,
                damageDealt: 180,
                revives: 0,
                timeSurvived: 1790,
                headshotKills: 0,
                longestKill: 45,
                winPlace: 2,
              },
            },
          },
          {
            type: 'roster',
            id: 'roster-1',
            attributes: {
              won: 'true',
              stats: {
                rank: 1,
                teamId: 7,
              },
            },
            relationships: {
              participants: {
                data: [
                  { type: 'participant', id: 'p-1' },
                  { type: 'participant', id: 'p-2' },
                ],
              },
            },
          },
          {
            type: 'roster',
            id: 'roster-2',
            attributes: {
              won: 'false',
              stats: {
                rank: 2,
                teamId: 14,
              },
            },
            relationships: {
              participants: {
                data: [{ type: 'participant', id: 'p-3' }],
              },
            },
          },
          {
            type: 'asset',
            id: 'asset-1',
            attributes: {
              name: 'telemetry',
              URL: telemetryUrl,
            },
          },
        ],
      });
    });

    const client = new PubgClient({
      apiKey: 'test-key',
      fetchImpl: fetchMock,
    });

    const detail = await client.fetchMatch('steam', 'match-abc');
    expect(detail).toEqual({
      matchId: 'match-abc',
      platform: 'steam',
      mapName: 'Baltic_Main',
      gameMode: 'squad-fpp',
      matchType: 'competitive',
      isCustomMatch: false,
      createdAt: '2026-12-12T04:15:00Z',
      durationSec: 1842,
      telemetryUrl,
      rosters: [
        {
          rosterId: 'roster-1',
          rank: 1,
          teamId: 7,
          won: true,
          participants: [
            {
              accountId: 'account.alice',
              name: 'Alice',
              kills: 6,
              assists: 2,
              dbnos: 5,
              damageDealt: 712.5,
              revives: 1,
              survivalTimeSec: 1842,
              headshotKills: 3,
              longestKill: 215.4,
              winPlace: 1,
              heals: 0,
              boosts: 0,
              deathType: '',
              weaponsAcquired: 0,
              walkDistance: 0,
              rideDistance: 0,
              swimDistance: 0,
              roadKills: 0,
              vehicleDestroys: 0,
            },
            {
              accountId: 'account.bob',
              name: 'Bob',
              kills: 3,
              assists: 4,
              dbnos: 2,
              damageDealt: 430.1,
              revives: 2,
              survivalTimeSec: 1842,
              headshotKills: 1,
              longestKill: 98.2,
              winPlace: 1,
              heals: 0,
              boosts: 0,
              deathType: '',
              weaponsAcquired: 0,
              walkDistance: 0,
              rideDistance: 0,
              swimDistance: 0,
              roadKills: 0,
              vehicleDestroys: 0,
            },
          ],
        },
        {
          rosterId: 'roster-2',
          rank: 2,
          teamId: 14,
          won: false,
          participants: [
            {
              accountId: 'account.charlie',
              name: 'Charlie',
              kills: 1,
              assists: 0,
              dbnos: 1,
              damageDealt: 180,
              revives: 0,
              survivalTimeSec: 1790,
              headshotKills: 0,
              longestKill: 45,
              winPlace: 2,
              heals: 0,
              boosts: 0,
              deathType: '',
              weaponsAcquired: 0,
              walkDistance: 0,
              rideDistance: 0,
              swimDistance: 0,
              roadKills: 0,
              vehicleDestroys: 0,
            },
          ],
        },
      ],
    });
  });

  it('fetchMatch parses extended participant movement, weapon, and vehicle stats with 0 defaults when absent', async () => {
    const fetchMock = vi.fn(async (): Promise<PubgResponseLike> => {
      return jsonResponse({
        data: {
          type: 'match',
          id: 'match-ext',
          attributes: {
            mapName: 'Desert_Main',
            gameMode: 'squad-fpp',
            matchType: 'official',
            isCustomMatch: false,
            createdAt: '2026-12-20T12:00:00Z',
            duration: 1620,
          },
          relationships: {
            rosters: { data: [{ type: 'roster', id: 'r-1' }] },
          },
        },
        included: [
          {
            type: 'participant',
            id: 'p-full',
            attributes: {
              stats: {
                playerId: 'account.driver',
                name: 'Driver',
                kills: 4,
                assists: 1,
                DBNOs: 3,
                damageDealt: 520.5,
                revives: 1,
                timeSurvived: 1620,
                headshotKills: 1,
                longestKill: 112.3,
                winPlace: 1,
                heals: 3,
                boosts: 5,
                deathType: 'alive',
                weaponsAcquired: 7,
                walkDistance: 1456.78,
                rideDistance: 3290.5,
                swimDistance: 42.25,
                roadKills: 2,
                vehicleDestroys: 1,
              },
            },
          },
          {
            type: 'participant',
            id: 'p-missing',
            attributes: {
              stats: {
                playerId: 'account.minimal',
                name: 'Minimal',
                kills: 0,
                assists: 0,
                DBNOs: 0,
                damageDealt: 0,
                revives: 0,
                timeSurvived: 300,
                headshotKills: 0,
                longestKill: 0,
                winPlace: 12,
                weaponsAcquired: null,
                walkDistance: 'invalid',
              },
            },
          },
          {
            type: 'roster',
            id: 'r-1',
            attributes: { won: 'true', stats: { rank: 1, teamId: 3 } },
            relationships: {
              participants: {
                data: [
                  { type: 'participant', id: 'p-full' },
                  { type: 'participant', id: 'p-missing' },
                ],
              },
            },
          },
        ],
      });
    });

    const client = new PubgClient({ apiKey: 'test-key', fetchImpl: fetchMock });
    const detail = await client.fetchMatch('steam', 'match-ext');
    const [driver, minimal] = detail.rosters[0]!.participants;

    expect(driver).toMatchObject({
      weaponsAcquired: 7,
      walkDistance: 1456.78,
      rideDistance: 3290.5,
      swimDistance: 42.25,
      roadKills: 2,
      vehicleDestroys: 1,
    });
    expect(minimal).toMatchObject({
      weaponsAcquired: 0,
      walkDistance: 0,
      rideDistance: 0,
      swimDistance: 0,
      roadKills: 0,
      vehicleDestroys: 0,
    });
  });

  it('passes ProxyAgent dispatcher when proxyUrl is set and sends proper headers (no Authorization on telemetry CDN)', async () => {
    const calls: Array<{ url: string; init?: PubgFetchInit }> = [];
    const fetchMock = vi.fn(async (url: string, init?: PubgFetchInit): Promise<PubgResponseLike> => {
      calls.push({ url, init });
      if (url.includes('/players')) {
        return jsonResponse(makePlayerPayload([{ id: 'account.1', name: 'Alice', matches: [] }]));
      }
      if (url.includes('/matches/')) {
        return jsonResponse({
          data: {
            type: 'match',
            id: 'match-1',
            attributes: {
              mapName: 'Neon_Main',
              gameMode: 'squad',
              matchType: 'official',
              isCustomMatch: false,
              createdAt: '2026-12-12T04:00:00Z',
              duration: 1200,
            },
          },
          included: [],
        });
      }
      return new Response('[{"_T":"LogMatchStart"}]', { status: 200 });
    });

    const client = new PubgClient({
      apiKey: 'my-secret-api-key',
      proxyUrl: 'http://127.0.0.1:7890',
      fetchImpl: fetchMock,
    });

    await client.fetchPlayersByNames('steam', ['Alice']);
    await client.fetchMatch('steam', 'match-1');
    const stream = await client.openTelemetryStream(
      'https://telemetry-cdn.pubg.com/bluehole-pubg/steam/t.json',
    );
    const reader = stream.getReader();
    const { value } = await reader.read();
    expect(new TextDecoder().decode(value)).toBe('[{"_T":"LogMatchStart"}]');
    await reader.cancel();

    expect(calls).toHaveLength(3);

    // /players headers + ProxyAgent
    expect(calls[0]!.init?.headers).toEqual({
      Authorization: 'Bearer my-secret-api-key',
      Accept: 'application/vnd.api+json',
    });
    expect(calls[0]!.init?.dispatcher).toBeInstanceOf(ProxyAgent);

    // /matches headers + ProxyAgent
    expect(calls[1]!.init?.headers).toEqual({
      Authorization: 'Bearer my-secret-api-key',
      Accept: 'application/vnd.api+json',
    });
    expect(calls[1]!.init?.dispatcher).toBeInstanceOf(ProxyAgent);

    // telemetry CDN headers (NO Authorization!) + ProxyAgent
    expect(calls[2]!.init?.headers).toEqual({
      'Accept-Encoding': 'gzip',
    });
    expect(calls[2]!.init?.headers?.Authorization).toBeUndefined();
    expect(calls[2]!.init?.dispatcher).toBeInstanceOf(ProxyAgent);

    await client.close();
  });

  it('omits dispatcher when proxyUrl is not configured', async () => {
    const calls: Array<{ url: string; init?: PubgFetchInit }> = [];
    const fetchMock = vi.fn(async (url: string, init?: PubgFetchInit): Promise<PubgResponseLike> => {
      calls.push({ url, init });
      return jsonResponse(makePlayerPayload([{ id: 'account.1', name: 'Alice', matches: [] }]));
    });

    const client = new PubgClient({
      apiKey: 'my-secret-api-key',
      fetchImpl: fetchMock,
    });

    await client.fetchPlayersByNames('steam', ['Alice']);
    expect(calls[0]!.init?.dispatcher).toBeUndefined();
  });

  it('retries transient network failures and supports HTTP-date Retry-After headers', async () => {
    const baseMs = Date.parse('2026-12-12T06:00:00Z');
    let now = baseMs;
    const sleeps: number[] = [];
    let attempt = 0;

    const fetchMock = vi.fn(async (): Promise<PubgResponseLike> => {
      attempt += 1;
      if (attempt === 1) {
        throw new TypeError('fetch failed: ECONNRESET');
      }
      if (attempt === 2) {
        return jsonResponse(
          { error: 'too many requests' },
          {
            status: 429,
            headers: { 'Retry-After': new Date(now + 4_000).toUTCString() },
          },
        );
      }
      return jsonResponse(makePlayerPayload([{ id: 'account.1', name: 'Alice', matches: [] }]));
    });

    const client = new PubgClient({
      apiKey: 'test-key',
      fetchImpl: fetchMock,
      nowMs: () => now,
      sleepMs: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
    });

    const players = await client.fetchPlayersByNames('steam', ['Alice']);
    expect(players).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sleeps[0]).toBe(500);
    // HTTP-date has 1-second resolution so delta is ~3500ms or 4000ms
    expect(sleeps[1]).toBeGreaterThanOrEqual(3_000);
    expect(sleeps[1]).toBeLessThanOrEqual(4_500);
  });

  it('handles missing telemetry asset cleanly and throws on 404 or null telemetry body', async () => {
    const fetchMock = vi.fn(async (url: string): Promise<PubgResponseLike> => {
      if (url.includes('/matches/match-no-asset')) {
        return jsonResponse({
          data: {
            type: 'match',
            id: 'match-no-asset',
            attributes: {
              mapName: 'Tiger_Main',
              gameMode: 'duo-fpp',
              matchType: 'official',
              isCustomMatch: false,
              createdAt: '2026-12-12T05:00:00Z',
              duration: 900,
            },
          },
          included: [],
        });
      }
      if (url.includes('/missing-telemetry')) {
        return new Response('Not Found', { status: 404 });
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        body: null,
        json: async () => ({}),
        text: async () => '',
      };
    });

    const client = new PubgClient({
      apiKey: 'test-key',
      fetchImpl: fetchMock,
    });

    const detail = await client.fetchMatch('steam', 'match-no-asset');
    expect(detail.telemetryUrl).toBeNull();
    expect(detail.rosters).toEqual([]);

    await expect(
      client.openTelemetryStream('https://telemetry-cdn.pubg.com/missing-telemetry'),
    ).rejects.toBeInstanceOf(PubgNotFoundError);

    await expect(
      client.openTelemetryStream('https://telemetry-cdn.pubg.com/empty-body'),
    ).rejects.toBeInstanceOf(PubgApiError);
  });

  it('splits fetchPlayersByNames with 11 distinct names into 2 batches (10 + 1)', async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (url: string): Promise<PubgResponseLike> => {
      requestedUrls.push(url);
      const queryPart = url.split('filter[playerNames]=')[1] ?? '';
      const names = queryPart.split(',').map(decodeURIComponent);
      return jsonResponse(
        makePlayerPayload(names.map((name) => ({ id: `account.${name}`, name, matches: [] }))),
      );
    });

    const client = new PubgClient({
      apiKey: 'test-key',
      fetchImpl: fetchMock,
    });

    const names = Array.from({ length: 11 }, (_, i) => `User_${i + 1}`);
    const players = await client.fetchPlayersByNames('steam', names);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(requestedUrls[0]!.split('filter[playerNames]=')[1]!.split(',')).toHaveLength(10);
    expect(requestedUrls[1]!.split('filter[playerNames]=')[1]!.split(',')).toHaveLength(1);
    expect(players).toHaveLength(11);
  });

  it('accepts both globalThis.fetch and undici.fetch for fetchImpl and validates rate limit and timeout config', () => {
    const withGlobalFetch = new PubgClient({ apiKey: 'k', fetchImpl: globalThis.fetch });
    const withUndiciFetch = new PubgClient({ apiKey: 'k', fetchImpl: undiciFetch });
    expect(withGlobalFetch).toBeInstanceOf(PubgClient);
    expect(withUndiciFetch).toBeInstanceOf(PubgClient);
    expect(() => new PubgClient({ apiKey: 'k', maxPlayersRequestsPerMin: 0 })).toThrow(RangeError);
    expect(() => new PubgClient({ apiKey: 'k', requestTimeoutMs: 0 })).toThrow(RangeError);
    expect(() => new PubgClient({ apiKey: 'k', requestTimeoutMs: Number.NaN })).toThrow(RangeError);
    expect(() => new PubgClient({ apiKey: 'k', telemetryTimeoutMs: 0 })).toThrow(RangeError);
    expect(() => new PubgClient({ apiKey: 'k', telemetryTimeoutMs: -5 })).toThrow(RangeError);
  });

  it('attaches a fresh per-attempt AbortSignal, promptly aborts hung /players or /matches requests, retries with backoff, and recovers', async () => {
    const seenSignals: Array<AbortSignal | undefined> = [];
    const fetchMock = vi.fn(
      async (url: string, init?: PubgFetchInit): Promise<PubgResponseLike> => {
        const signal = init?.signal;
        seenSignals.push(signal);

        // Attempt 1 hangs until per-attempt AbortSignal.timeout fires
        if (seenSignals.length === 1) {
          return new Promise<PubgResponseLike>((_resolve, reject) => {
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

        // Attempt 2 returns ok response whose .json() body read stalls and rejects with TimeoutError
        if (seenSignals.length === 2) {
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            body: null,
            json: async () => {
              throw new DOMException('Body read timed out', 'TimeoutError');
            },
            text: async () => '',
          };
        }

        if (url.includes('/matches/')) {
          return jsonResponse({
            data: {
              type: 'match',
              id: 'match-timeout-recover',
              attributes: {
                mapName: 'Baltic_Main',
                gameMode: 'squad-fpp',
                matchType: 'official',
                isCustomMatch: false,
                createdAt: '2026-12-12T05:00:00Z',
                duration: 1200,
              },
            },
            included: [],
          });
        }

        return jsonResponse(makePlayerPayload([{ id: 'account.1', name: 'Alice', matches: [] }]));
      },
    );

    const sleeps: number[] = [];
    const client = new PubgClient({
      apiKey: 'test-key',
      requestTimeoutMs: 40,
      telemetryTimeoutMs: 80,
      fetchImpl: fetchMock,
      sleepMs: async (ms) => {
        sleeps.push(ms);
      },
    });

    const detail = await client.fetchMatch('steam', 'match-timeout-recover');
    expect(detail.matchId).toBe('match-timeout-recover');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([500, 1_000]);
    expect(seenSignals[0]).toBeInstanceOf(AbortSignal);
    expect(seenSignals[1]).toBeInstanceOf(AbortSignal);
    expect(seenSignals[2]).toBeInstanceOf(AbortSignal);
    expect(seenSignals[0]).not.toBe(seenSignals[1]);
    expect(seenSignals[1]).not.toBe(seenSignals[2]);
    expect(seenSignals[0]!.aborted).toBe(true);
    expect(seenSignals[2]!.aborted).toBe(false);

    // Also confirm openTelemetryStream attaches an AbortSignal
    const telemetrySignals: Array<AbortSignal | undefined> = [];
    const telemetryFetch = vi.fn(
      async (_url: string, init?: PubgFetchInit): Promise<PubgResponseLike> => {
        telemetrySignals.push(init?.signal);
        return new Response('[]', { status: 200 });
      },
    );
    const telemetryClient = new PubgClient({
      apiKey: 'test-key',
      telemetryTimeoutMs: 500,
      fetchImpl: telemetryFetch,
    });
    const stream = await telemetryClient.openTelemetryStream('https://telemetry-cdn.pubg.com/t.json');
    await stream.cancel();
    expect(telemetrySignals[0]).toBeInstanceOf(AbortSignal);
  });

  it('probes PUBG API /status connectivity and latency with proxy support and never throws on errors', async () => {
    let now = 1_000;
    const calls: Array<{ url: string; init?: PubgFetchInit }> = [];
    const fetchMock = vi.fn(async (url: string, init?: PubgFetchInit): Promise<PubgResponseLike> => {
      calls.push({ url, init });
      if (calls.length === 1) {
        now += 186;
        return jsonResponse({ data: { type: 'status', id: 'pubg-api' } }, { status: 200 });
      }
      if (calls.length === 2) {
        now += 412;
        return jsonResponse({ error: 'service unavailable' }, { status: 503 });
      }
      now += 5_001;
      throw new Error('The operation was aborted due to timeout');
    });

    const client = new PubgClient({
      apiKey: 'test-key',
      proxyUrl: 'http://127.0.0.1:7890',
      fetchImpl: fetchMock,
      nowMs: () => now,
    });

    const okRes = await client.checkApiStatus();
    expect(okRes).toEqual({
      ok: true,
      latencyMs: 186,
      httpStatus: 200,
      proxyEnabled: true,
    });
    expect(calls[0]!.url).toBe('https://api.pubg.com/status');
    expect(calls[0]!.init?.dispatcher).toBeInstanceOf(ProxyAgent);
    expect(calls[0]!.init?.headers?.Authorization).toBeUndefined();

    const httpErrRes = await client.checkApiStatus();
    expect(httpErrRes).toEqual({
      ok: false,
      latencyMs: 412,
      httpStatus: 503,
      proxyEnabled: true,
      error: 'HTTP 503',
    });

    const netErrRes = await client.checkApiStatus(5_000);
    expect(netErrRes).toEqual({
      ok: false,
      latencyMs: 5_001,
      proxyEnabled: true,
      error: 'The operation was aborted due to timeout',
    });

    await client.close();
  });

  it('forwards priority option and syncs X-RateLimit-* headers on /players 200, 404, and 429 (including final attempt)', async () => {
    const acquiredPriorities: Array<string | undefined> = [];
    const syncedSnapshots: Array<{ limit: string | null; remaining: string | null; reset: string | null }> = [];
    const fakeLimiter = {
      acquire: vi.fn(async (priority?: 'interactive' | 'background') => {
        acquiredPriorities.push(priority);
      }),
      syncFromHeaders: vi.fn((headers: Headers) => {
        syncedSnapshots.push({
          limit: headers.get('X-RateLimit-Limit'),
          remaining: headers.get('X-RateLimit-Remaining'),
          reset: headers.get('X-RateLimit-Reset'),
        });
      }),
    };

    let callCount = 0;
    const fetchMock = vi.fn(async (): Promise<PubgResponseLike> => {
      callCount += 1;
      if (callCount === 1) {
        // Non-Headers plain { get } object on 200
        const plainHeaders: Record<string, string> = {
          'x-ratelimit-limit': '15',
          'x-ratelimit-remaining': '14',
        };
        return {
          ok: true,
          status: 200,
          headers: { get: (name: string) => plainHeaders[name.toLowerCase()] ?? null },
          body: null,
          json: async () => makePlayerPayload([{ id: 'account.1', name: 'Alice', matches: [] }]),
          text: async () => '',
        };
      }
      if (callCount === 2) {
        return jsonResponse(
          { errors: [{ title: 'Not Found' }] },
          {
            status: 404,
            headers: {
              'X-RateLimit-Limit': '12',
              'X-RateLimit-Remaining': '11',
            },
          },
        );
      }
      // Persistent 429 across all 4 attempts (initial + 3 retries)
      return jsonResponse(
        { error: 'too many requests' },
        {
          status: 429,
          headers: {
            'X-RateLimit-Limit': '10',
            'X-RateLimit-Remaining': '0',
            'X-RateLimit-Reset': '2000',
          },
        },
      );
    });

    const client = new PubgClient({
      apiKey: 'test-key',
      playersRateLimiter: fakeLimiter,
      fetchImpl: fetchMock,
      sleepMs: async () => {},
    });

    await client.fetchPlayersByNames('steam', ['Alice'], { priority: 'interactive' });
    await expect(
      client.fetchPlayersByIds('steam', ['missing-id'], { priority: 'background' }),
    ).rejects.toBeInstanceOf(PubgNotFoundError);
    await expect(client.fetchPlayersByNames('steam', ['Bob'])).rejects.toBeInstanceOf(PubgApiError);

    expect(acquiredPriorities).toEqual([
      'interactive',
      'background',
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(syncedSnapshots).toEqual([
      { limit: '15', remaining: '14', reset: null },
      { limit: '12', remaining: '11', reset: null },
      { limit: '10', remaining: '0', reset: '2000' },
      { limit: '10', remaining: '0', reset: '2000' },
      { limit: '10', remaining: '0', reset: '2000' },
      { limit: '10', remaining: '0', reset: '2000' },
    ]);
  });

  it('uses an externally injected dispatcher and never closes it on client.close()', async () => {
    const closeSpy = vi.fn(async () => {});
    const externalDispatcher = { close: closeSpy } as unknown as ProxyAgent;
    const seenDispatchers: unknown[] = [];

    const fetchMock = vi.fn(async (_url: string, init?: PubgFetchInit): Promise<PubgResponseLike> => {
      seenDispatchers.push(init?.dispatcher);
      return jsonResponse(makePlayerPayload([{ id: 'account.1', name: 'Alice', matches: [] }]));
    });

    const client = new PubgClient({
      apiKey: 'test-key',
      dispatcher: externalDispatcher,
      proxyUrl: 'http://127.0.0.1:9999',
      fetchImpl: fetchMock,
    });

    await client.fetchPlayersByNames('steam', ['Alice']);
    await client.close();

    expect(seenDispatchers).toEqual([externalDispatcher]);
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it('verifyApiKey treats 200/404/429 as ok with rateLimitRpm, rejects 401/403, and never leaks apiKey', async () => {
    const secretKey = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJwbGF5ZXIifQ.super_secret_sig_123';
    const calls: Array<{ url: string; init?: PubgFetchInit }> = [];
    const responses: Array<PubgResponseLike | Error> = [
      jsonResponse({}, { status: 200, headers: { 'X-RateLimit-Limit': '10' } }),
      jsonResponse({}, { status: 404, headers: { 'X-RateLimit-Limit': '20' } }),
      jsonResponse({}, { status: 429, headers: { 'X-RateLimit-Limit': '10' } }),
      jsonResponse({}, { status: 401 }),
      jsonResponse({}, { status: 403 }),
      jsonResponse({}, { status: 503 }),
      new Error(`connect failed with Bearer ${secretKey}`),
    ];

    const fakeDispatcher = { close: vi.fn(async () => {}) } as unknown as ProxyAgent;
    const fetchMock = vi.fn(async (url: string, init?: PubgFetchInit): Promise<PubgResponseLike> => {
      calls.push({ url, init });
      const next = responses.shift();
      if (next instanceof Error) {
        throw next;
      }
      return next!;
    });

    const client = new PubgClient({
      apiKey: secretKey,
      dispatcher: fakeDispatcher,
      fetchImpl: fetchMock,
    });

    expect(await client.verifyApiKey()).toEqual({ ok: true, status: 200, rateLimitRpm: 10 });
    expect(await client.verifyApiKey()).toEqual({ ok: true, status: 404, rateLimitRpm: 20 });
    expect(await client.verifyApiKey()).toEqual({ ok: true, status: 429, rateLimitRpm: 10 });
    expect(await client.verifyApiKey()).toEqual({
      ok: false,
      status: 401,
      error: 'PUBG API Key 无效或无权限',
    });
    expect(await client.verifyApiKey()).toEqual({
      ok: false,
      status: 403,
      error: 'PUBG API Key 无效或无权限',
    });
    expect(await client.verifyApiKey()).toEqual({
      ok: false,
      status: 503,
      error: 'HTTP 503',
    });

    const netErr = await client.verifyApiKey(3_000);
    expect(netErr.ok).toBe(false);
    expect(netErr.status).toBeUndefined();
    expect(netErr.error).not.toContain(secretKey);
    expect(netErr.error).toContain('[REDACTED]');

    expect(calls[0]!.url).toBe(
      'https://api.pubg.com/shards/steam/players?filter[playerNames]=__kook_key_probe__',
    );
    expect(calls[0]!.init?.headers?.Authorization).toBe(`Bearer ${secretKey}`);
    expect(calls[0]!.init?.dispatcher).toBe(fakeDispatcher);
    expect(calls[0]!.init?.signal).toBeInstanceOf(AbortSignal);
  });
});

describe('PrioritySlidingWindowRateLimiter', () => {
  it('dequeues interactive requests strictly before background requests while preserving FIFO within each lane', async () => {
    let now = 1_000_000;
    const order: string[] = [];
    let releaseFirstSleep!: () => void;
    let firstSleep = true;

    const limiter = new PrioritySlidingWindowRateLimiter(1, 60_000, () => now, async (ms) => {
      if (firstSleep) {
        firstSleep = false;
        await new Promise<void>((resolve) => {
          releaseFirstSleep = resolve;
        });
      }
      now += ms;
    });

    // Consume initial slot
    await limiter.acquire('background');

    // Enqueue background waiter that enters sleep immediately on microtask
    const bg1 = limiter.acquire('background').then(() => order.push('bg1'));
    await Promise.resolve();
    await Promise.resolve();

    // While bg1 is sleeping, enqueue more background and interactive waiters
    const bg2 = limiter.acquire('background').then(() => order.push('bg2'));
    const bg3 = limiter.acquire('background').then(() => order.push('bg3'));
    const int1 = limiter.acquire('interactive').then(() => order.push('int1'));
    const int2 = limiter.acquire('interactive').then(() => order.push('int2'));

    releaseFirstSleep();
    await Promise.all([bg1, bg2, bg3, int1, int2]);

    expect(order).toEqual(['int1', 'int2', 'bg1', 'bg2', 'bg3']);
  });

  it('syncs X-RateLimit-Limit bidirectionally and clamps X-RateLimit-Reset wait to 120s', async () => {
    let now = 1_000_000;
    const sleeps: number[] = [];

    const limiter = new PrioritySlidingWindowRateLimiter(5, 60_000, () => now, async (ms) => {
      sleeps.push(ms);
      now += ms;
    });

    // Record 3 calls at t = 1_000_000, 1_001_000, 1_002_000
    await limiter.acquire();
    now += 1_000;
    await limiter.acquire();
    now += 1_000;
    await limiter.acquire();
    now += 1_000;

    // Server shrinks limit DOWN from 5 to 2 -> next call must wait until index (3 - 2 = 1) expires at 1_061_000 (58s wait)
    limiter.syncFromHeaders(new Headers({ 'X-RateLimit-Limit': '2' }));
    expect(limiter.getMaxRequestsPerWindow()).toBe(2);

    // Invalid limit values are ignored
    limiter.syncFromHeaders(new Headers({ 'X-RateLimit-Limit': '0' }));
    limiter.syncFromHeaders(new Headers({ 'X-RateLimit-Limit': 'abc' }));
    expect(limiter.getMaxRequestsPerWindow()).toBe(2);

    await limiter.acquire();
    expect(sleeps).toEqual([58_000]);

    // Server raises limit UP from 2 to 4 -> next 2 calls run with no extra sleep
    limiter.syncFromHeaders(new Headers({ 'X-RateLimit-Limit': '4' }));
    expect(limiter.getMaxRequestsPerWindow()).toBe(4);
    await limiter.acquire();
    await limiter.acquire();
    expect(sleeps).toEqual([58_000]);

    // X-RateLimit-Remaining: 0 with reset far in the future (600s) MUST clamp wait strictly to 120_000ms
    const farFutureEpochSec = Math.ceil((now + 600_000) / 1000);
    limiter.syncFromHeaders(
      new Headers({
        'X-RateLimit-Remaining': '0',
        'X-RateLimit-Reset': String(farFutureEpochSec),
      }),
    );

    await limiter.acquire();
    expect(sleeps).toEqual([58_000, MAX_RETRY_AFTER_MS]);
  });

  it('keeps processing subsequent waiters when sleepMs rejects for one waiter', async () => {
    let now = 0;
    let sleepCalls = 0;
    const limiter = new PrioritySlidingWindowRateLimiter(1, 60_000, () => now, async (ms) => {
      sleepCalls += 1;
      if (sleepCalls === 1) {
        throw new Error('timer cancelled');
      }
      now += ms;
    });

    await limiter.acquire();
    const failing = limiter.acquire('interactive');
    const succeeding = limiter.acquire('background');

    await expect(failing).rejects.toThrow('timer cancelled');
    await expect(succeeding).resolves.toBeUndefined();
    expect(now).toBe(60_000);
  });
});
