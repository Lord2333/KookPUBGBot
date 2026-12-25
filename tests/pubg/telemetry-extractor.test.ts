import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  TELEMETRY_MAX_BYTES,
  readTelemetryArrayFromStream,
} from '../../src/pubg/json-stream.js';
import {
  extractSquadTelemetry,
  serializeNonGunBreakdown,
} from '../../src/pubg/telemetry-extractor.js';
import type { NonGunMatchBreakdown } from '../../src/pubg/types.js';

function sliceBytes(data: Uint8Array, chunkSize: number): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < data.byteLength; offset += chunkSize) {
    chunks.push(data.subarray(offset, Math.min(offset + chunkSize, data.byteLength)));
  }
  return chunks;
}

function toReadableStream(
  chunks: Uint8Array[],
  onCancel?: () => void,
): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index]!);
        index += 1;
      } else {
        controller.close();
      }
    },
    cancel() {
      onCancel?.();
    },
  });
}

async function* toAsyncIterable<T>(items: Iterable<T>): AsyncGenerator<T> {
  for (const item of items) {
    yield item;
  }
}

async function collectAll<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const results: T[] = [];
  for await (const item of iterable) {
    results.push(item);
  }
  return results;
}

const BANNED_CHEAT_WORDS = ['开挂', '外挂', '作弊', '封禁', 'cheat', 'hack', 'ban'];

describe('readTelemetryArrayFromStream (streaming JSON & gzip parser)', () => {
  it('exports TELEMETRY_MAX_BYTES as 80 MiB', () => {
    expect(TELEMETRY_MAX_BYTES).toBe(80 * 1024 * 1024);
  });

  it('parses gzip-compressed JSON sliced into 13-byte chunks splitting multi-byte Chinese/emoji and escaped quotes/brackets', async () => {
    const events: Array<Record<string, unknown>> = [
      {
        _T: 'LogMatchStart',
        _D: '2026-12-12T10:00:00.000Z',
        note: '中文玩家😀',
        escaped: '\\"[]{}',
        nested: { deep: [{ text: '带引号\\"和花括号{}以及\\反斜杠\\\\结尾' }] },
      },
      {
        _T: 'LogPlayerPosition',
        _D: '2026-12-12T10:01:00.000Z',
        character: {
          name: '中文玩家😀',
          accountId: 'account.cn1',
          location: { x: 123456.5, y: 654321.25, z: 100 },
        },
        tricky: '"[]{}\\',
      },
      {
        _T: 'LogMatchEnd',
        _D: '2026-12-12T10:20:00.000Z',
        summary: '大吉大利🎉今晚吃鸡\\"[]{}',
      },
    ];

    const compressed = gzipSync(Buffer.from(JSON.stringify(events), 'utf8'));
    const tinyChunks = sliceBytes(compressed, 13);
    expect(tinyChunks.length).toBeGreaterThan(5);

    const parsed = await collectAll(readTelemetryArrayFromStream(toReadableStream(tinyChunks)));
    expect(parsed).toEqual(events);
  });

  it('auto-detects gzip magic bytes when the first chunk is only 1 byte (0x1f) and second chunk starts with 0x8b', async () => {
    const events = [
      { _T: 'LogMatchStart', _D: '2026-12-12T10:00:00.000Z', player: '分片魔数测试😀' },
      { _T: 'LogMatchEnd', _D: '2026-12-12T10:10:00.000Z', ok: true },
    ];
    const compressed = gzipSync(Buffer.from(JSON.stringify(events), 'utf8'));
    expect(compressed[0]).toBe(0x1f);
    expect(compressed[1]).toBe(0x8b);

    const splitChunks = [
      compressed.subarray(0, 1),
      compressed.subarray(1, 2),
      ...sliceBytes(compressed.subarray(2), 7),
    ];

    const parsed = await collectAll(readTelemetryArrayFromStream(toAsyncIterable(splitChunks)));
    expect(parsed).toEqual(events);
  });

  it('parses uncompressed JSON arrays across tiny chunks including 1-byte initial chunk and handles empty array []', async () => {
    const events = [
      { _T: 'LogA', text: '普通未压缩JSON😀\\"[]{}' },
      { _T: 'LogB', arr: [{ k: 'v' }, { k: 'v2' }] },
    ];
    const raw = Buffer.from(`  \n${JSON.stringify(events)}  \n`, 'utf8');
    const chunks = [raw.subarray(0, 1), ...sliceBytes(raw.subarray(1), 5)];

    const parsed = await collectAll(readTelemetryArrayFromStream(toReadableStream(chunks)));
    expect(parsed).toEqual(events);

    const emptyParsed = await collectAll(
      readTelemetryArrayFromStream(toAsyncIterable([Buffer.from('  [  ]  ', 'utf8')])),
    );
    expect(emptyParsed).toEqual([]);
  });

  it('throws "Telemetry exceeds size limit" immediately when uncompressed stream exceeds maxBytes', async () => {
    const bigArray = Array.from({ length: 40 }, (_, i) => ({
      _T: 'LogPlayerPosition',
      idx: i,
      payload: 'A'.repeat(60),
    }));
    const raw = Buffer.from(JSON.stringify(bigArray), 'utf8');
    expect(raw.byteLength).toBeGreaterThan(1024);

    let pulledChunks = 0;
    const chunks = sliceBytes(raw, 128);
    async function* trackingSource() {
      for (const chunk of chunks) {
        pulledChunks += 1;
        yield chunk;
      }
    }

    await expect(
      collectAll(readTelemetryArrayFromStream(trackingSource(), 1024)),
    ).rejects.toThrow(/Telemetry exceeds size limit/i);
    expect(pulledChunks).toBeLessThan(chunks.length);
  });

  it('enforces maxBytes on UNCOMPRESSED byte count for gzipped streams (gzip bomb protection)', async () => {
    // Highly compressible payload: compressed size << 1024 bytes, uncompressed >> 1024 bytes
    const bigArray = Array.from({ length: 120 }, (_, i) => ({
      _T: 'LogPlayerPosition',
      idx: i,
      padding: '0'.repeat(100),
    }));
    const raw = Buffer.from(JSON.stringify(bigArray), 'utf8');
    const compressed = gzipSync(raw);
    expect(compressed.byteLength).toBeLessThan(1024);
    expect(raw.byteLength).toBeGreaterThan(10_000);

    await expect(
      collectAll(readTelemetryArrayFromStream(toReadableStream(sliceBytes(compressed, 64)), 1024)),
    ).rejects.toThrow(/Telemetry exceeds size limit/i);

    // Multi-chunk gzip stream whose compressed body is larger than highWaterMark cancels upstream on abort
    const variedArray = Array.from({ length: 400 }, (_, i) => ({
      _T: 'LogPlayerPosition',
      idx: i,
      token: `${(i * 2654435761).toString(36)}-${(i * 97 + 13).toString(16)}-${'xyz'.repeat(8)}`,
    }));
    const variedCompressed = gzipSync(Buffer.from(JSON.stringify(variedArray), 'utf8'));
    expect(variedCompressed.byteLength).toBeGreaterThan(2048);

    let cancelled = false;
    const variedStream = toReadableStream(sliceBytes(variedCompressed, 128), () => {
      cancelled = true;
    });

    await expect(
      collectAll(readTelemetryArrayFromStream(variedStream, 1024)),
    ).rejects.toThrow(/Telemetry exceeds size limit/i);
    expect(cancelled).toBe(true);
  });

  it('cancels the underlying stream cleanly when consumer breaks early', async () => {
    const events = Array.from({ length: 20 }, (_, i) => ({ _T: 'LogX', idx: i }));
    const raw = Buffer.from(JSON.stringify(events), 'utf8');
    let cancelled = false;
    const stream = toReadableStream(sliceBytes(raw, 16), () => {
      cancelled = true;
    });

    const received: Array<Record<string, unknown>> = [];
    for await (const obj of readTelemetryArrayFromStream(stream)) {
      received.push(obj);
      if (received.length === 2) {
        break;
      }
    }

    expect(received).toEqual([
      { _T: 'LogX', idx: 0 },
      { _T: 'LogX', idx: 1 },
    ]);
    expect(cancelled).toBe(true);
  });

  it('streams a large single-chunk gzip payload across many inflate outputs and cancels gzipped streams cleanly on early break', async () => {
    const events = Array.from({ length: 2000 }, (_, i) => ({
      _T: 'LogPlayerPosition',
      idx: i,
      payload: `玩家_${i}_${'data'.repeat(20)}`,
    }));
    const raw = Buffer.from(JSON.stringify(events), 'utf8');
    expect(raw.byteLength).toBeGreaterThan(200_000);
    const singleCompressedChunk = gzipSync(raw);

    // Entire gzip payload delivered in a single chunk exercises pause/resume across many 16KB inflate outputs
    const allParsed = await collectAll(
      readTelemetryArrayFromStream(toAsyncIterable([singleCompressedChunk])),
    );
    expect(allParsed).toHaveLength(events.length);
    expect(allParsed[0]).toEqual(events[0]);
    expect(allParsed[events.length - 1]).toEqual(events[events.length - 1]);

    // Early break on multi-chunk gzipped ReadableStream cancels upstream cleanly
    let gzipCancelled = false;
    const gzipStream = toReadableStream(sliceBytes(singleCompressedChunk, 256), () => {
      gzipCancelled = true;
    });
    let count = 0;
    for await (const _event of readTelemetryArrayFromStream(gzipStream)) {
      count += 1;
      if (count === 3) {
        break;
      }
    }
    expect(count).toBe(3);
    expect(gzipCancelled).toBe(true);
  });

  it('rejects truncated, non-array, empty, or corrupt gzip streams cleanly', async () => {
    const truncated = Buffer.from('[{"_T":"LogMatchStart"', 'utf8');
    await expect(
      collectAll(readTelemetryArrayFromStream(toAsyncIterable([truncated]))),
    ).rejects.toThrow();

    const notArray = Buffer.from('{"_T":"LogMatchStart"}', 'utf8');
    await expect(
      collectAll(readTelemetryArrayFromStream(toAsyncIterable([notArray]))),
    ).rejects.toThrow();

    await expect(
      collectAll(readTelemetryArrayFromStream(toAsyncIterable([]))),
    ).rejects.toThrow();

    const corruptGzip = new Uint8Array([0x1f, 0x8b, 0x08, 0xff, 0xde, 0xad, 0xbe, 0xef]);
    await expect(
      collectAll(readTelemetryArrayFromStream(toAsyncIterable([corruptGzip]))),
    ).rejects.toThrow();
  });
});

describe('extractSquadTelemetry (fun highlights & rule signals)', () => {
  const SQUAD = new Set(['acc.alice', 'acc.bob', 'acc.carol']);

  it('aggregates enemy throwable damage & kills while excluding self-damage and friendly-fire grenade damage', async () => {
    const events: Array<Record<string, unknown>> = [
      { _T: 'LogMatchStart', _D: '2026-12-12T10:00:00.000Z' },
      // Alice damages Enemy1 with Frag Grenade (60 dmg)
      {
        _T: 'LogPlayerTakeDamage',
        _D: '2026-12-12T10:05:00.000Z',
        attacker: { accountId: 'acc.alice', name: 'Alice' },
        victim: { accountId: 'acc.enemy1', name: 'Enemy1' },
        damage: 60,
        damageCauserName: 'ProjGrenade_C',
        damageTypeCategory: 'Damage_Explosion_Grenade',
      },
      // Alice damages Enemy2 with Molotov (45.5 dmg)
      {
        _T: 'LogPlayerTakeDamage',
        _D: '2026-12-12T10:05:05.000Z',
        attacker: { accountId: 'acc.alice', name: 'Alice' },
        victim: { accountId: 'acc.enemy2', name: 'Enemy2' },
        damage: 45.5,
        damageCauserName: 'ProjMolotov_C',
        damageTypeCategory: 'Damage_Molotov',
      },
      // Alice damages HERSELF with Frag Grenade (30 dmg) — MUST be excluded from enemy throwableDamage & friendlyFire
      {
        _T: 'LogPlayerTakeDamage',
        _D: '2026-12-12T10:05:06.000Z',
        attacker: { accountId: 'acc.alice', name: 'Alice' },
        victim: { accountId: 'acc.alice', name: 'Alice' },
        damage: 30,
        damageCauserName: 'ProjGrenade_C',
        damageTypeCategory: 'Damage_Explosion_Grenade',
      },
      // Alice damages teammate Bob with Frag Grenade (50 dmg) — MUST be excluded from enemy throwableDamage, tracked as friendlyFire
      {
        _T: 'LogPlayerTakeDamage',
        _D: '2026-12-12T10:05:07.000Z',
        attacker: { accountId: 'acc.alice', name: 'Alice' },
        victim: { accountId: 'acc.bob', name: 'Bob' },
        damage: 50,
        damageCauserName: 'ProjGrenade_C',
        damageTypeCategory: 'Damage_Explosion_Grenade',
      },
      // Alice kills Enemy1 with Frag Grenade
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-12T10:05:10.000Z',
        killer: { accountId: 'acc.alice', name: 'Alice' },
        victim: { accountId: 'acc.enemy1', name: 'Enemy1' },
        killerDamageInfo: {
          damageCauserName: 'ProjGrenade_C',
          damageTypeCategory: 'Damage_Explosion_Grenade',
          distance: 1800,
        },
      },
      // Bob damages and kills Enemy3 with Panzerfaust
      {
        _T: 'LogPlayerTakeDamage',
        _D: '2026-12-12T10:06:00.000Z',
        attacker: { accountId: 'acc.bob', name: 'Bob' },
        victim: { accountId: 'acc.enemy3', name: 'Enemy3' },
        damage: 100,
        damageCauserName: 'WeapPanzerFaust100M1_C',
        damageTypeCategory: 'Damage_Explosion_PanzerFaust',
      },
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-12T10:06:01.000Z',
        killer: { accountId: 'acc.bob', name: 'Bob' },
        victim: { accountId: 'acc.enemy3', name: 'Enemy3' },
        killerDamageInfo: {
          damageCauserName: 'WeapPanzerFaust100M1_C',
          damageTypeCategory: 'Damage_Explosion_PanzerFaust',
          distance: 4200,
        },
      },
    ];

    const result = await extractSquadTelemetry(toAsyncIterable(events), SQUAD, 1800);

    expect(result.totalEventsScanned).toBe(events.length);
    expect(result.playerSignals['acc.alice']!.throwableDamage).toBeCloseTo(105.5, 2);
    expect(result.playerSignals['acc.alice']!.throwableKills).toBe(1);
    expect(result.playerSignals['acc.alice']!.friendlyFireDamageDealt).toBeCloseTo(50, 2);

    expect(result.playerSignals['acc.bob']!.throwableDamage).toBeCloseTo(100, 2);
    expect(result.playerSignals['acc.bob']!.throwableKills).toBe(1);

    const throwableHighlights = result.highlights.filter((h) => h.category === 'throwable');
    expect(throwableHighlights).toHaveLength(2);
    expect(throwableHighlights.map((h) => h.accountId).sort()).toEqual(['acc.alice', 'acc.bob']);

    const ffHighlights = result.highlights.filter((h) => h.category === 'friendly_fire');
    expect(ffHighlights).toHaveLength(1);
    expect(ffHighlights[0]!.accountId).toBe('acc.alice');
  });

  it('emits vehicle, melee, and crossbow highlights with accurate signal counts', async () => {
    const events: Array<Record<string, unknown>> = [
      { _T: 'LogMatchStart', _D: '2026-12-12T10:00:00.000Z' },
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-12T10:04:00.000Z',
        killer: { accountId: 'acc.alice', name: 'Alice' },
        victim: { accountId: 'acc.enemy1', name: 'Enemy1' },
        killerDamageInfo: {
          damageCauserName: 'Dacia_A_01_v2_C',
          damageTypeCategory: 'Damage_VehicleHit',
          distance: 500,
        },
      },
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-12T10:05:00.000Z',
        killer: { accountId: 'acc.bob', name: 'Bob' },
        victim: { accountId: 'acc.enemy2', name: 'Enemy2' },
        killerDamageInfo: {
          damageCauserName: 'WeapPan_C',
          damageTypeCategory: 'Damage_Melee',
          distance: 150,
        },
      },
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-12T10:06:00.000Z',
        killer: { accountId: 'acc.carol', name: 'Carol' },
        victim: { accountId: 'acc.enemy3', name: 'Enemy3' },
        killerDamageInfo: {
          damageCauserName: 'WeapCrossbow_1_C',
          damageTypeCategory: 'Damage_Gun',
          distance: 3500,
        },
      },
    ];

    const result = await extractSquadTelemetry(toAsyncIterable(events), SQUAD, 1500);

    expect(result.playerSignals['acc.alice']!.vehicleKills).toBe(1);
    expect(result.playerSignals['acc.bob']!.meleeKills).toBe(1);
    expect(result.playerSignals['acc.carol']!.crossbowKills).toBe(1);

    const vehicleHl = result.highlights.find((h) => h.category === 'vehicle');
    const meleeHl = result.highlights.find((h) => h.category === 'melee');
    const crossbowHl = result.highlights.find((h) => h.category === 'crossbow');

    expect(vehicleHl).toBeDefined();
    expect(vehicleHl!.playerName).toBe('Alice');
    expect(vehicleHl!.accountId).toBe('acc.alice');

    expect(meleeHl).toBeDefined();
    expect(meleeHl!.playerName).toBe('Bob');
    expect(meleeHl!.description).toContain('平底锅');

    expect(crossbowHl).toBeDefined();
    expect(crossbowHl!.playerName).toBe('Carol');
    expect(crossbowHl!.description).toContain('十字弩');
  });

  it('emits friendly_fire for teammate damage/knock/kill and ignores self-damage', async () => {
    const events: Array<Record<string, unknown>> = [
      { _T: 'LogMatchStart', _D: '2026-12-12T10:00:00.000Z' },
      // Carol hurts herself with Molotov — must NOT emit friendly_fire or throwable
      {
        _T: 'LogPlayerTakeDamage',
        _D: '2026-12-12T10:02:00.000Z',
        attacker: { accountId: 'acc.carol', name: 'Carol' },
        victim: { accountId: 'acc.carol', name: 'Carol' },
        damage: 40,
        damageCauserName: 'ProjMolotov_C',
        damageTypeCategory: 'Damage_Molotov',
      },
      // Alice shoots and knocks Bob
      {
        _T: 'LogPlayerTakeDamage',
        _D: '2026-12-12T10:03:00.000Z',
        attacker: { accountId: 'acc.alice', name: 'Alice' },
        victim: { accountId: 'acc.bob', name: 'Bob' },
        damage: 85,
        damageCauserName: 'WeapHK416_C',
        damageTypeCategory: 'Damage_Gun',
      },
      {
        _T: 'LogPlayerMakeGroggy',
        _D: '2026-12-12T10:03:01.000Z',
        attacker: { accountId: 'acc.alice', name: 'Alice' },
        victim: { accountId: 'acc.bob', name: 'Bob' },
        damageCauserName: 'WeapHK416_C',
        damageTypeCategory: 'Damage_Gun',
      },
    ];

    const result = await extractSquadTelemetry(toAsyncIterable(events), SQUAD, 1500);

    expect(result.playerSignals['acc.carol']!.friendlyFireDamageDealt).toBe(0);
    expect(result.playerSignals['acc.carol']!.throwableDamage).toBe(0);

    expect(result.playerSignals['acc.alice']!.friendlyFireDamageDealt).toBe(85);
    expect(result.playerSignals['acc.alice']!.friendlyFireKnocks).toBe(1);
    expect(result.playerSignals['acc.alice']!.friendlyFireKills).toBe(0);

    const ffHighlights = result.highlights.filter((h) => h.category === 'friendly_fire');
    expect(ffHighlights).toHaveLength(1);
    expect(ffHighlights[0]!.accountId).toBe('acc.alice');
    expect(ffHighlights[0]!.playerName).toBe('Alice');
    expect(ffHighlights[0]!.description).toContain('85');
    expect(ffHighlights[0]!.description).toContain('1');

    // No throwable highlight for Carol's self-molotov
    expect(result.highlights.filter((h) => h.category === 'throwable')).toHaveLength(0);
  });

  it('emits a single longest_kill highlight with localized weapon label only when distance >= 150m (15000cm)', async () => {
    // Case 1: Only < 150m kills -> no longest_kill
    const shortEvents: Array<Record<string, unknown>> = [
      { _T: 'LogMatchStart', _D: '2026-12-12T10:00:00.000Z' },
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-12T10:05:00.000Z',
        killer: { accountId: 'acc.alice', name: 'Alice' },
        victim: { accountId: 'acc.enemy1', name: 'Enemy1' },
        killerDamageInfo: {
          damageCauserName: 'WeapKar98k_C',
          damageTypeCategory: 'Damage_Gun',
          distance: 14999,
        },
      },
    ];
    const shortResult = await extractSquadTelemetry(toAsyncIterable(shortEvents), SQUAD, 1500);
    expect(shortResult.highlights.filter((h) => h.category === 'longest_kill')).toHaveLength(0);

    // Case 2: Multiple >= 150m kills -> emits only the single longest kill
    const longEvents: Array<Record<string, unknown>> = [
      { _T: 'LogMatchStart', _D: '2026-12-12T10:00:00.000Z' },
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-12T10:05:00.000Z',
        killer: { accountId: 'acc.alice', name: 'Alice' },
        victim: { accountId: 'acc.enemy1', name: 'Enemy1' },
        killerDamageInfo: {
          damageCauserName: 'WeapKar98k_C',
          damageTypeCategory: 'Damage_Gun',
          distance: 15000,
        },
      },
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-12T10:08:00.000Z',
        killer: { accountId: 'acc.bob', name: 'Bob' },
        victim: { accountId: 'acc.enemy2', name: 'Enemy2' },
        killerDamageInfo: {
          damageCauserName: 'WeapDragunov_C',
          damageTypeCategory: 'Damage_Gun',
          distance: 31240,
        },
      },
    ];
    const longResult = await extractSquadTelemetry(toAsyncIterable(longEvents), SQUAD, 1500);
    const longestHighlights = longResult.highlights.filter((h) => h.category === 'longest_kill');
    expect(longestHighlights).toHaveLength(1);
    expect(longestHighlights[0]!.accountId).toBe('acc.bob');
    expect(longestHighlights[0]!.playerName).toBe('Bob');
    expect(longestHighlights[0]!.description).toContain('312');
    expect(longestHighlights[0]!.description).toContain('德拉贡诺夫');
  });

  it('emits unusual_death for bluezone, fall, redzone, and self-grenade deaths', async () => {
    const quad = new Set(['acc.p1', 'acc.p2', 'acc.p3', 'acc.p4']);
    const events: Array<Record<string, unknown>> = [
      { _T: 'LogMatchStart', _D: '2026-12-12T10:00:00.000Z' },
      // p1 dies to BlueZone (realistic PUBG payload: killer is null, killerDamageInfo Damage_Invalid, finishDamageInfo has BlueZone)
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-12T10:08:00.000Z',
        killer: null,
        victim: { accountId: 'acc.p1', name: 'PlayerOne', location: { x: 10000, y: 10000, z: 0 } },
        killerDamageInfo: { damageCauserName: '', damageTypeCategory: 'Damage_Invalid', distance: -1 },
        finishDamageInfo: {
          damageCauserName: 'BattleRoyaleModeController_Def_C',
          damageTypeCategory: 'Damage_BlueZone',
          distance: -1,
        },
      },
      // p2 dies to Fall
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-12T10:09:00.000Z',
        killer: { accountId: 'acc.p2', name: 'PlayerTwo' },
        victim: { accountId: 'acc.p2', name: 'PlayerTwo', location: { x: 20000, y: 20000, z: 0 } },
        killerDamageInfo: {
          damageCauserName: 'PlayerMale_A_C',
          damageTypeCategory: 'Damage_Instant_Fall',
          distance: 0,
        },
      },
      // p3 dies to RedZone
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-12T10:10:00.000Z',
        killer: null,
        victim: { accountId: 'acc.p3', name: 'PlayerThree' },
        finishDamageInfo: {
          damageCauserName: 'RedZoneBomb_C',
          damageTypeCategory: 'Damage_Explosion_RedZone',
          distance: -1,
        },
      },
      // p4 dies to own grenade (self-kill — must NOT count as throwableKill or friendlyFireKill)
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-12T10:11:00.000Z',
        killer: { accountId: 'acc.p4', name: 'PlayerFour' },
        victim: { accountId: 'acc.p4', name: 'PlayerFour' },
        killerDamageInfo: {
          damageCauserName: 'ProjGrenade_C',
          damageTypeCategory: 'Damage_Explosion_Grenade',
          distance: 200,
        },
        isSuicide: true,
      },
    ];

    const result = await extractSquadTelemetry(toAsyncIterable(events), quad, 1500);

    expect(result.playerSignals['acc.p1']!.deathCauseCategory).toBe('bluezone');
    expect(result.playerSignals['acc.p1']!.selfKilled).toBe(false);

    expect(result.playerSignals['acc.p2']!.deathCauseCategory).toBe('fall');
    expect(result.playerSignals['acc.p2']!.selfKilled).toBe(true);

    expect(result.playerSignals['acc.p3']!.deathCauseCategory).toBe('redzone');
    expect(result.playerSignals['acc.p3']!.selfKilled).toBe(false);

    expect(result.playerSignals['acc.p4']!.deathCauseCategory).toBe('throwable');
    expect(result.playerSignals['acc.p4']!.selfKilled).toBe(true);
    expect(result.playerSignals['acc.p4']!.throwableKills).toBe(0);
    expect(result.playerSignals['acc.p4']!.friendlyFireKills).toBe(0);

    const unusual = result.highlights.filter((h) => h.category === 'unusual_death');
    expect(unusual).toHaveLength(4);
    expect(unusual.map((h) => h.accountId).sort()).toEqual([
      'acc.p1',
      'acc.p2',
      'acc.p3',
      'acc.p4',
    ]);
    // Self-grenade must not emit a throwable or friendly_fire highlight
    expect(result.highlights.filter((h) => h.category === 'throwable')).toHaveLength(0);
    expect(result.highlights.filter((h) => h.category === 'friendly_fire')).toHaveLength(0);

    // Ensure no banned cheat/ban words appear anywhere
    for (const h of result.highlights) {
      const text = `${h.title} ${h.description}`.toLowerCase();
      for (const banned of BANNED_CHEAT_WORDS) {
        expect(text).not.toContain(banned);
      }
    }
  });

  it('returns highlights: [] when a match has only normal gunfights (< 150m) and normal deaths', async () => {
    const events: Array<Record<string, unknown>> = [
      { _T: 'LogMatchStart', _D: '2026-12-12T10:00:00.000Z' },
      {
        _T: 'LogPlayerTakeDamage',
        _D: '2026-12-12T10:04:00.000Z',
        attacker: { accountId: 'acc.alice', name: 'Alice' },
        victim: { accountId: 'acc.enemy1', name: 'Enemy1' },
        damage: 100,
        damageCauserName: 'WeapHK416_C',
        damageTypeCategory: 'Damage_Gun',
      },
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-12T10:04:02.000Z',
        killer: { accountId: 'acc.alice', name: 'Alice' },
        victim: { accountId: 'acc.enemy1', name: 'Enemy1' },
        killerDamageInfo: {
          damageCauserName: 'WeapHK416_C',
          damageTypeCategory: 'Damage_Gun',
          distance: 4500,
        },
      },
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-12T10:12:00.000Z',
        killer: { accountId: 'acc.enemy2', name: 'Enemy2' },
        victim: { accountId: 'acc.alice', name: 'Alice' },
        killerDamageInfo: {
          damageCauserName: 'WeapAK47_C',
          damageTypeCategory: 'Damage_Gun',
          distance: 8000,
        },
      },
    ];

    const result = await extractSquadTelemetry(toAsyncIterable(events), SQUAD, 1600);
    expect(result.highlights).toEqual([]);
    expect(result.playerSignals['acc.alice']!.deathTimeSec).toBe(720);
    expect(result.playerSignals['acc.alice']!.deathCauseCategory).toBe('gun');
    expect(result.playerSignals['acc.bob']!.deathTimeSec).toBeNull();
  });

  it('computes nearestAliveTeammateAtDeathM, diedOutsideSafeZone, deathTimeSec, and endgameThrowablesUsed accurately', async () => {
    // matchDurationSec = 1600 -> final 25% starts at 1200s (10:20:00Z)
    const events: Array<Record<string, unknown>> = [
      { _T: 'LogMatchStart', _D: '2026-12-12T10:00:00.000Z' },
      // Early game (t=300s, phase 2): Alice throws grenade -> should NOT count as endgame throwable
      {
        _T: 'LogGameStatePeriodic',
        _D: '2026-12-12T10:05:00.000Z',
        gameState: {
          elapsedTime: 300,
          phase: 2,
          safetyZonePosition: { x: 100000, y: 100000, z: 0 },
          safetyZoneRadius: 50000,
        },
      },
      {
        _T: 'LogPlayerAttack',
        _D: '2026-12-12T10:05:10.000Z',
        attacker: { accountId: 'acc.alice', name: 'Alice' },
        weapon: { itemId: 'Item_Weapon_Grenade_C', subCategory: 'Throwable' },
      },
      // Non-throwable weapon attack in endgame should NOT count
      // Positions at t=600s:
      // Safe zone center (100000, 100000), radius 50000 (500m)
      // Alice at (160000, 100000) -> 60000cm from center -> OUTSIDE safe zone (> 50000)
      // Bob at (130000, 100000) -> 30000cm from Alice (300m), INSIDE safe zone
      // Carol at (100000, 100000) -> 60000cm from Alice (600m), INSIDE safe zone
      {
        _T: 'LogPlayerPosition',
        _D: '2026-12-12T10:10:00.000Z',
        character: { accountId: 'acc.alice', name: 'Alice', location: { x: 160000, y: 100000, z: 0 } },
      },
      {
        _T: 'LogPlayerPosition',
        _D: '2026-12-12T10:10:00.000Z',
        character: { accountId: 'acc.bob', name: 'Bob', location: { x: 130000, y: 100000, z: 0 } },
      },
      {
        _T: 'LogPlayerPosition',
        _D: '2026-12-12T10:10:00.000Z',
        character: { accountId: 'acc.carol', name: 'Carol', location: { x: 100000, y: 100000, z: 0 } },
      },
      // Enemy position (ignored, must not pollute teammate distances!)
      {
        _T: 'LogPlayerPosition',
        _D: '2026-12-12T10:10:00.000Z',
        character: { accountId: 'acc.enemy1', name: 'Enemy1', location: { x: 160100, y: 100000, z: 0 } },
      },
      // Alice dies at t=610s outside safe zone; nearest alive teammate is Bob (300m)
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-12T10:10:10.000Z',
        killer: { accountId: 'acc.enemy1', name: 'Enemy1' },
        victim: { accountId: 'acc.alice', name: 'Alice', location: { x: 160000, y: 100000, z: 0 } },
        killerDamageInfo: {
          damageCauserName: 'WeapHK416_C',
          damageTypeCategory: 'Damage_Gun',
          distance: 5000,
        },
      },
      // Phase 5 begins at t=1100s (before final 25% of 1600s, so phase >= 5 triggers endgame!)
      {
        _T: 'LogGameStatePeriodic',
        _D: '2026-12-12T10:18:20.000Z',
        gameState: {
          elapsedTime: 1100,
          phase: 5,
          safetyZonePosition: { x: 100000, y: 100000, z: 0 },
          safetyZoneRadius: 20000,
        },
      },
      // Bob uses Smoke (LogItemUse) and FlashBang (LogPlayerAttack) during phase 5
      {
        _T: 'LogItemUse',
        _D: '2026-12-12T10:18:30.000Z',
        character: { accountId: 'acc.bob', name: 'Bob' },
        item: { itemId: 'Item_Weapon_SmokeBomb_C' },
      },
      {
        _T: 'LogPlayerAttack',
        _D: '2026-12-12T10:18:40.000Z',
        attacker: { accountId: 'acc.bob', name: 'Bob' },
        weapon: { itemId: 'Item_Weapon_FlashBang_C' },
      },
      // Bob uses FirstAid (NOT throwable) and shoots M416 (NOT throwable)
      {
        _T: 'LogItemUse',
        _D: '2026-12-12T10:18:45.000Z',
        character: { accountId: 'acc.bob', name: 'Bob' },
        item: { itemId: 'Item_Heal_FirstAid_C' },
      },
      {
        _T: 'LogPlayerAttack',
        _D: '2026-12-12T10:18:50.000Z',
        attacker: { accountId: 'acc.bob', name: 'Bob' },
        weapon: { itemId: 'Item_Weapon_HK416_C' },
      },
      // Bob moves inside phase-5 safe zone: (105000, 100000), Carol at (100000, 112000)
      // Distance between Bob and Carol = hypot(5000, 12000) = 13000cm = 130m
      {
        _T: 'LogPlayerPosition',
        _D: '2026-12-12T10:21:00.000Z',
        character: { accountId: 'acc.bob', name: 'Bob', location: { x: 105000, y: 100000, z: 0 } },
      },
      {
        _T: 'LogPlayerPosition',
        _D: '2026-12-12T10:21:00.000Z',
        character: { accountId: 'acc.carol', name: 'Carol', location: { x: 100000, y: 112000, z: 0 } },
      },
      // Final 25% (t=1260s >= 1200s): Carol throws Molotov & Grenade (phase reset test: even if phase were 4, final 25% counts)
      {
        _T: 'LogPlayerAttack',
        _D: '2026-12-12T10:21:05.000Z',
        attacker: { accountId: 'acc.carol', name: 'Carol' },
        weapon: { itemId: 'Item_Weapon_Molotov_C' },
      },
      {
        _T: 'LogItemUse',
        _D: '2026-12-12T10:21:10.000Z',
        character: { accountId: 'acc.carol', name: 'Carol' },
        item: { itemId: 'Item_Weapon_BluezoneGrenade_C' },
      },
      // Bob dies at t=1280s INSIDE safe zone; Alice is already dead so only Carol (130m) is alive!
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-12T10:21:20.000Z',
        killer: { accountId: 'acc.enemy1', name: 'Enemy1' },
        victim: { accountId: 'acc.bob', name: 'Bob', location: { x: 105000, y: 100000, z: 0 } },
        killerDamageInfo: {
          damageCauserName: 'WeapHK416_C',
          damageTypeCategory: 'Damage_Gun',
          distance: 3000,
        },
      },
      // Carol dies last at t=1300s -> no other alive teammate -> nearestAliveTeammateAtDeathM === null
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-12T10:21:40.000Z',
        killer: { accountId: 'acc.enemy1', name: 'Enemy1' },
        victim: { accountId: 'acc.carol', name: 'Carol', location: { x: 100000, y: 112000, z: 0 } },
        killerDamageInfo: {
          damageCauserName: 'WeapHK416_C',
          damageTypeCategory: 'Damage_Gun',
          distance: 2000,
        },
      },
    ];

    const result = await extractSquadTelemetry(toAsyncIterable(events), SQUAD, 1600);

    const alice = result.playerSignals['acc.alice']!;
    expect(alice.deathTimeSec).toBe(610);
    expect(alice.nearestAliveTeammateAtDeathM).toBe(300);
    expect(alice.diedOutsideSafeZone).toBe(true);
    expect(alice.endgameThrowablesUsed).toBe(0);

    const bob = result.playerSignals['acc.bob']!;
    expect(bob.deathTimeSec).toBe(1280);
    expect(bob.nearestAliveTeammateAtDeathM).toBe(130);
    expect(bob.diedOutsideSafeZone).toBe(false);
    expect(bob.endgameThrowablesUsed).toBe(2);

    const carol = result.playerSignals['acc.carol']!;
    expect(carol.deathTimeSec).toBe(1300);
    expect(carol.nearestAliveTeammateAtDeathM).toBeNull();
    expect(carol.diedOutsideSafeZone).toBe(false);
    expect(carol.endgameThrowablesUsed).toBe(2);
  });

  it('counts endgame throwables strictly from final 25% of matchDurationSec even without phase info', async () => {
    const squad = new Set(['acc.alice']);
    const events: Array<Record<string, unknown>> = [
      { _T: 'LogMatchStart', _D: '2026-12-12T10:00:00.000Z' },
      // t = 749s (< 750s of 1000s) -> not endgame
      {
        _T: 'LogPlayerAttack',
        _D: '2026-12-12T10:12:29.000Z',
        attacker: { accountId: 'acc.alice', name: 'Alice' },
        weapon: { itemId: 'Item_Weapon_Grenade_C' },
      },
      // t = 750s (exact 75% of 1000s) -> endgame!
      {
        _T: 'LogPlayerAttack',
        _D: '2026-12-12T10:12:30.000Z',
        attacker: { accountId: 'acc.alice', name: 'Alice' },
        weapon: { itemId: 'Item_Weapon_C4_C' },
      },
      {
        _T: 'LogItemUse',
        _D: '2026-12-12T10:14:00.000Z',
        character: { accountId: 'acc.alice', name: 'Alice' },
        item: { itemId: 'Item_Weapon_StickyGrenade_C' },
      },
    ];

    const result = await extractSquadTelemetry(toAsyncIterable(events), squad, 1000);
    expect(result.playerSignals['acc.alice']!.endgameThrowablesUsed).toBe(2);
  });

  it('streams gzipped chunked telemetry end-to-end from readTelemetryArrayFromStream into extractSquadTelemetry', async () => {
    const events: Array<Record<string, unknown>> = [
      { _T: 'LogMatchStart', _D: '2026-12-12T10:00:00.000Z' },
      {
        _T: 'LogPlayerTakeDamage',
        _D: '2026-12-12T10:05:00.000Z',
        attacker: { accountId: 'acc.alice', name: '吃鸡小队长😀' },
        victim: { accountId: 'acc.enemy1', name: '路人甲' },
        damage: 88,
        damageCauserName: 'ProjGrenade_C',
        damageTypeCategory: 'Damage_Explosion_Grenade',
      },
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-12T10:05:01.000Z',
        killer: { accountId: 'acc.alice', name: '吃鸡小队长😀' },
        victim: { accountId: 'acc.enemy1', name: '路人甲' },
        killerDamageInfo: {
          damageCauserName: 'WeapAWM_C',
          damageTypeCategory: 'Damage_Gun',
          distance: 24500,
        },
      },
    ];

    const compressed = gzipSync(Buffer.from(JSON.stringify(events), 'utf8'));
    const stream = toReadableStream(sliceBytes(compressed, 13));
    const parsedEvents = readTelemetryArrayFromStream(stream);
    const result = await extractSquadTelemetry(parsedEvents, new Set(['acc.alice']), 1200);

    expect(result.totalEventsScanned).toBe(3);
    expect(result.playerSignals['acc.alice']!.throwableDamage).toBe(88);
    expect(result.highlights.map((h) => h.category).sort()).toEqual(['longest_kill', 'throwable']);
    const sniperHl = result.highlights.find((h) => h.category === 'longest_kill');
    expect(sniperHl!.playerName).toBe('吃鸡小队长😀');
    expect(sniperHl!.description).toContain('AWM');
    expect(sniperHl!.description).toContain('245');
  });

  it('attributes friendly-fire grenade kill strictly to friendlyFireKills without inflating throwableKills or emitting unusual_death', async () => {
    const events: Array<Record<string, unknown>> = [
      { _T: 'LogMatchStart', _D: '2026-12-12T10:00:00.000Z' },
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-12T10:07:00.000Z',
        killer: { accountId: 'acc.alice', name: 'Alice' },
        victim: { accountId: 'acc.bob', name: 'Bob' },
        killerDamageInfo: {
          damageCauserName: 'ProjGrenade_C',
          damageTypeCategory: 'Damage_Explosion_Grenade',
          distance: 500,
        },
      },
    ];

    const result = await extractSquadTelemetry(toAsyncIterable(events), SQUAD, 1500);
    expect(result.playerSignals['acc.alice']!.friendlyFireKills).toBe(1);
    expect(result.playerSignals['acc.alice']!.throwableKills).toBe(0);
    expect(result.playerSignals['acc.bob']!.deathCauseCategory).toBe('throwable');
    expect(result.playerSignals['acc.bob']!.selfKilled).toBe(false);

    expect(result.highlights.filter((h) => h.category === 'friendly_fire')).toHaveLength(1);
    expect(result.highlights.filter((h) => h.category === 'throwable')).toHaveLength(0);
    expect(result.highlights.filter((h) => h.category === 'unusual_death')).toHaveLength(0);
  });

  it('recognizes real PUBG telemetry common.isGame >= 5 as phase 5+ for endgameThrowablesUsed', async () => {
    const squad = new Set(['acc.alice']);
    const events: Array<Record<string, unknown>> = [
      { _T: 'LogMatchStart', _D: '2026-12-12T10:00:00.000Z', common: { isGame: 1.0 } },
      // Early timestamp (t=600s < 75% of 1800s) but common.isGame = 5.0 (phase 5)
      {
        _T: 'LogPlayerAttack',
        _D: '2026-12-12T10:10:00.000Z',
        common: { isGame: 5.0 },
        attacker: { accountId: 'acc.alice', name: 'Alice' },
        weapon: { itemId: 'Item_Weapon_SmokeBomb_C' },
      },
    ];

    const result = await extractSquadTelemetry(toAsyncIterable(events), squad, 1800);
    expect(result.playerSignals['acc.alice']!.endgameThrowablesUsed).toBe(1);
  });

  it('normalizes Molotov fire actor causers into a single localized label instead of raw UE class names', async () => {
    const squad = new Set(['acc.alice']);
    const events: Array<Record<string, unknown>> = [
      { _T: 'LogMatchStart', _D: '2026-12-12T10:00:00.000Z' },
      {
        _T: 'LogPlayerTakeDamage',
        _D: '2026-12-12T10:05:00.000Z',
        attacker: { accountId: 'acc.alice', name: 'Alice' },
        victim: { accountId: 'acc.enemy1', name: 'Enemy1' },
        damage: 25,
        damageCauserName: 'BP_FireEffectController_C',
        damageTypeCategory: 'Damage_Molotov',
      },
      {
        _T: 'LogPlayerTakeDamage',
        _D: '2026-12-12T10:05:02.000Z',
        attacker: { accountId: 'acc.alice', name: 'Alice' },
        victim: { accountId: 'acc.enemy1', name: 'Enemy1' },
        damage: 23,
        damageCauserName: 'BP_MolotovFireDebuff_C',
        damageTypeCategory: 'Damage_Molotov',
      },
    ];

    const result = await extractSquadTelemetry(toAsyncIterable(events), squad, 1200);
    const hl = result.highlights.find((h) => h.category === 'throwable');
    expect(hl).toBeDefined();
    expect(hl!.description).toBe('Alice 投掷/爆破物造成 48 伤害（燃烧瓶）');
  });

  it('falls back past None/Damage_None in killerDamageInfo to finishDamageInfo and counts WeapRevo7_C kills as crossbow', async () => {
    const squad = new Set(['acc.alice', 'acc.bob']);
    const events: Array<Record<string, unknown>> = [
      { _T: 'LogMatchStart', _D: '2026-12-12T10:00:00.000Z' },
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-12T10:06:00.000Z',
        killer: { accountId: 'acc.alice', name: 'Alice' },
        victim: { accountId: 'acc.enemy1', name: 'Enemy1' },
        killerDamageInfo: {
          damageCauserName: 'WeapRevo7_C',
          damageTypeCategory: 'Damage_Gun',
          distance: 4200,
        },
      },
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-12T10:12:00.000Z',
        victim: { accountId: 'acc.bob', name: 'Bob', location: { x: 10000, y: 10000 } },
        killerDamageInfo: {
          damageCauserName: 'None',
          damageTypeCategory: 'Damage_None',
          distance: -1,
        },
        finishDamageInfo: {
          damageCauserName: 'TslGameModeBase_BattleRoyaleBP_C',
          damageTypeCategory: 'Damage_BlueZone',
          distance: 0,
        },
      },
    ];

    const result = await extractSquadTelemetry(toAsyncIterable(events), squad, 1200);
    expect(result.playerSignals['acc.alice']!.crossbowKills).toBe(1);
    expect(result.highlights.some((h) => h.category === 'crossbow')).toBe(true);
    expect(result.playerSignals['acc.bob']!.deathCauseCategory).toBe('bluezone');
    expect(result.highlights.some((h) => h.category === 'unusual_death' && h.title === '毒圈吞噬')).toBe(true);
  });

  it('restores recalled squadmates into alive tracking when LogPlayerPosition reports health > 0 after an earlier death', async () => {
    const squad = new Set(['acc.alice', 'acc.bob']);
    const events: Array<Record<string, unknown>> = [
      { _T: 'LogMatchStart', _D: '2026-12-12T10:00:00.000Z' },
      {
        _T: 'LogPlayerPosition',
        _D: '2026-12-12T10:02:00.000Z',
        character: { accountId: 'acc.bob', name: 'Bob', health: 100, location: { x: 10000, y: 10000 } },
      },
      // Bob dies early in phase 1
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-12T10:03:00.000Z',
        killer: { accountId: 'acc.enemy1', name: 'Enemy1' },
        victim: { accountId: 'acc.bob', name: 'Bob', health: 0, location: { x: 10000, y: 10000 } },
        killerDamageInfo: { damageCauserName: 'WeapHK416_C', damageTypeCategory: 'Damage_Gun', distance: 2000 },
      },
      // Bob gets recalled via Blue Chip and resumes alive position updates with health > 0
      {
        _T: 'LogPlayerPosition',
        _D: '2026-12-12T10:10:00.000Z',
        character: { accountId: 'acc.bob', name: 'Bob', health: 100, location: { x: 50000, y: 50000 } },
      },
      // Alice dies 10m (1000 cm) away from recalled Bob
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-12T10:11:00.000Z',
        killer: { accountId: 'acc.enemy2', name: 'Enemy2' },
        victim: { accountId: 'acc.alice', name: 'Alice', health: 0, location: { x: 51000, y: 50000 } },
        killerDamageInfo: { damageCauserName: 'WeapAK47_C', damageTypeCategory: 'Damage_Gun', distance: 3000 },
      },
    ];

    const result = await extractSquadTelemetry(toAsyncIterable(events), squad, 1500);
    expect(result.playerSignals['acc.alice']!.nearestAliveTeammateAtDeathM).toBe(10);
  });

  it('tracks LogHeal healAmount, LogItemPickup throwablePickups (ignoring duplicate LogItemPickupFromLootBox and non-throwables), and total throwablesUsed', async () => {
    const squad = new Set(['acc.alice']);
    const events: Array<Record<string, unknown>> = [
      { _T: 'LogMatchStart', _D: '2026-12-12T10:00:00.000Z' },
      {
        _T: 'LogHeal',
        _D: '2026-12-12T10:02:00.000Z',
        character: { accountId: 'acc.alice', name: 'Alice' },
        healAmount: 42.34,
      },
      {
        _T: 'LogHeal',
        _D: '2026-12-12T10:04:00.000Z',
        character: { accountId: 'acc.alice', name: 'Alice' },
        healamount: 17.66,
      },
      // Non-throwables should be ignored
      {
        _T: 'LogItemPickup',
        _D: '2026-12-12T10:01:00.000Z',
        character: { accountId: 'acc.alice', name: 'Alice' },
        item: { itemId: 'Item_Ammo_556mm_C', subCategory: 'None', stackCount: 30 },
      },
      // Ground throwable pickup (stackCount 2)
      {
        _T: 'LogItemPickup',
        _D: '2026-12-12T10:01:30.000Z',
        character: { accountId: 'acc.alice', name: 'Alice' },
        item: { itemId: 'Item_Weapon_SmokeBomb_C', subCategory: 'Throwable', stackCount: 2 },
      },
      // Lootbox pickup emits BOTH LogItemPickup and LogItemPickupFromLootBox -> must only count once (stack 3)
      {
        _T: 'LogItemPickup',
        _D: '2026-12-12T10:05:00.000Z',
        character: { accountId: 'acc.alice', name: 'Alice' },
        item: { itemId: 'Item_Weapon_Grenade_C', subCategory: 'Throwable', stackCount: 3 },
      },
      {
        _T: 'LogItemPickupFromLootBox',
        _D: '2026-12-12T10:05:00.000Z',
        character: { accountId: 'acc.alice', name: 'Alice' },
        item: { itemId: 'Item_Weapon_Grenade_C', subCategory: 'Throwable', stackCount: 3 },
      },
      // Early-game throwable use (counted in throwablesUsed, not in endgameThrowablesUsed)
      {
        _T: 'LogPlayerAttack',
        _D: '2026-12-12T10:03:00.000Z',
        attacker: { accountId: 'acc.alice', name: 'Alice' },
        weapon: { itemId: 'Item_Weapon_Grenade_C', subCategory: 'Throwable' },
      },
    ];

    const result = await extractSquadTelemetry(toAsyncIterable(events), squad, 1500);
    const sig = result.playerSignals['acc.alice']!;
    expect(sig.healAmount).toBe(60);
    expect(sig.throwablePickups).toBe(5);
    expect(sig.throwablesUsed).toBe(1);
    expect(sig.endgameThrowablesUsed).toBe(0);
  });

  it('tracks melee, crossbow, vehicle impact vs explosion damage and kills while excluding self and friendly fire', async () => {
    const events: Array<Record<string, unknown>> = [
      { _T: 'LogMatchStart', _D: '2026-12-20T10:00:00.000Z' },
      // Alice: Pan damage (35.5) + Pan kill on enemy1
      {
        _T: 'LogPlayerTakeDamage',
        _D: '2026-12-20T10:02:00.000Z',
        attacker: { accountId: 'acc.alice', name: 'Alice' },
        victim: { accountId: 'acc.enemy1', name: 'Enemy1' },
        damage: 35.5,
        damageCauserName: 'WeapPan_C',
        damageTypeCategory: 'Damage_Melee',
      },
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-20T10:02:01.000Z',
        killer: { accountId: 'acc.alice', name: 'Alice' },
        victim: { accountId: 'acc.enemy1', name: 'Enemy1' },
        killerDamageInfo: {
          damageCauserName: 'WeapPan_C',
          damageTypeCategory: 'Damage_Melee',
          distance: 150,
        },
      },
      // Alice: Crossbow damage (72.25) + Crossbow kill on enemy2 (at 64m -> 6400cm)
      {
        _T: 'LogPlayerTakeDamage',
        _D: '2026-12-20T10:03:00.000Z',
        attacker: { accountId: 'acc.alice', name: 'Alice' },
        victim: { accountId: 'acc.enemy2', name: 'Enemy2' },
        damage: 72.25,
        damageCauserName: 'WeapCrossbow_1_C',
        damageTypeCategory: 'Damage_Gun',
      },
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-20T10:03:01.000Z',
        killer: { accountId: 'acc.alice', name: 'Alice' },
        victim: { accountId: 'acc.enemy2', name: 'Enemy2' },
        killerDamageInfo: {
          damageCauserName: 'WeapCrossbow_1_C',
          damageTypeCategory: 'Damage_Gun',
          distance: 6400,
        },
      },
      // Alice: Repeating crossbow kill (WeapRevo7_C) -> also into nonGunBreakdown.meleeKills
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-20T10:03:30.000Z',
        killer: { accountId: 'acc.alice', name: 'Alice' },
        victim: { accountId: 'acc.enemy3', name: 'Enemy3' },
        killerDamageInfo: {
          damageCauserName: 'WeapRevo7_C',
          damageTypeCategory: 'Damage_Gun',
          distance: 2800,
        },
      },
      // Alice: Frag + Molotov kills
      {
        _T: 'LogPlayerTakeDamage',
        _D: '2026-12-20T10:04:00.000Z',
        attacker: { accountId: 'acc.alice', name: 'Alice' },
        victim: { accountId: 'acc.enemy4', name: 'Enemy4' },
        damage: 80.125,
        damageCauserName: 'ProjGrenade_C',
        damageTypeCategory: 'Damage_Explosion_Grenade',
      },
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-20T10:04:01.000Z',
        killer: { accountId: 'acc.alice', name: 'Alice' },
        victim: { accountId: 'acc.enemy4', name: 'Enemy4' },
        killerDamageInfo: {
          damageCauserName: 'ProjGrenade_C',
          damageTypeCategory: 'Damage_Explosion_Grenade',
          distance: 1500,
        },
      },
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-20T10:04:30.000Z',
        killer: { accountId: 'acc.alice', name: 'Alice' },
        victim: { accountId: 'acc.enemy5', name: 'Enemy5' },
        killerDamageInfo: {
          damageCauserName: 'ProjMolotov_C',
          damageTypeCategory: 'Damage_Molotov',
          distance: 900,
        },
      },
      // Bob: Vehicle impact damage + roadkill on enemy6
      {
        _T: 'LogPlayerTakeDamage',
        _D: '2026-12-20T10:05:00.000Z',
        attacker: { accountId: 'acc.bob', name: 'Bob' },
        victim: { accountId: 'acc.enemy6', name: 'Enemy6' },
        damage: 65,
        damageCauserName: 'Dacia_A_01_v2_C',
        damageTypeCategory: 'Damage_VehicleHit',
      },
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-20T10:05:01.000Z',
        killer: { accountId: 'acc.bob', name: 'Bob' },
        victim: { accountId: 'acc.enemy6', name: 'Enemy6' },
        killerDamageInfo: {
          damageCauserName: 'Dacia_A_01_v2_C',
          damageTypeCategory: 'Damage_VehicleHit',
          distance: 300,
        },
      },
      // Bob: Vehicle explosion damage + kill (causer is Uaz_A_01_C, dmgType carries Explosion!)
      {
        _T: 'LogPlayerTakeDamage',
        _D: '2026-12-20T10:06:00.000Z',
        attacker: { accountId: 'acc.bob', name: 'Bob' },
        victim: { accountId: 'acc.enemy7', name: 'Enemy7' },
        damage: 90.5,
        damageCauserName: 'Uaz_A_01_C',
        damageTypeCategory: 'Damage_Explosion_Vehicle',
      },
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-20T10:06:01.000Z',
        killer: { accountId: 'acc.bob', name: 'Bob' },
        victim: { accountId: 'acc.enemy7', name: 'Enemy7' },
        killerDamageInfo: {
          damageCauserName: 'Uaz_A_01_C',
          damageTypeCategory: 'Damage_Explosion_Vehicle',
          distance: 2200,
        },
      },
      // Excluded: Bob friendly-fire vehicle impact on Carol & self vehicle explosion damage
      {
        _T: 'LogPlayerTakeDamage',
        _D: '2026-12-20T10:06:30.000Z',
        attacker: { accountId: 'acc.bob', name: 'Bob' },
        victim: { accountId: 'acc.carol', name: 'Carol' },
        damage: 40,
        damageCauserName: 'Uaz_A_01_C',
        damageTypeCategory: 'Damage_VehicleHit',
      },
      {
        _T: 'LogPlayerTakeDamage',
        _D: '2026-12-20T10:06:35.000Z',
        attacker: { accountId: 'acc.bob', name: 'Bob' },
        victim: { accountId: 'acc.bob', name: 'Bob' },
        damage: 50,
        damageCauserName: 'Uaz_A_01_C',
        damageTypeCategory: 'Damage_Explosion_Vehicle',
      },
      // Excluded: Carol self-kill with pan
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-20T10:07:00.000Z',
        killer: { accountId: 'acc.carol', name: 'Carol' },
        victim: { accountId: 'acc.carol', name: 'Carol' },
        killerDamageInfo: {
          damageCauserName: 'WeapPan_C',
          damageTypeCategory: 'Damage_Melee',
          distance: 0,
        },
        isSuicide: true,
      },
      // Normal gun kill by Carol -> must NOT create nonGunBreakdown
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-20T10:08:00.000Z',
        killer: { accountId: 'acc.carol', name: 'Carol' },
        victim: { accountId: 'acc.enemy8', name: 'Enemy8' },
        killerDamageInfo: {
          damageCauserName: 'WeapHK416_C',
          damageTypeCategory: 'Damage_Gun',
          distance: 3500,
        },
      },
    ];

    const result = await extractSquadTelemetry(toAsyncIterable(events), SQUAD, 1600);
    const alice = result.playerSignals['acc.alice']!;
    const bob = result.playerSignals['acc.bob']!;
    const carol = result.playerSignals['acc.carol']!;

    // Alice non-gun signals
    expect(alice.meleeKills).toBe(1);
    expect(alice.meleeDamage).toBeCloseTo(35.5, 2);
    expect(alice.crossbowKills).toBe(2);
    expect(alice.crossbowDamage).toBeCloseTo(72.25, 2);
    expect(alice.throwableKills).toBe(2);
    expect(alice.throwableDamage).toBe(80.13);
    expect(alice.nonGunBreakdown).toBeDefined();
    expect(alice.nonGunBreakdown!.throwableKills).toEqual({
      破片手雷: 1,
      燃烧瓶: 1,
    });
    expect(alice.nonGunBreakdown!.meleeKills).toEqual({
      平底锅: 1,
      十字弩: 1,
      连发十字弩: 1,
    });
    expect(alice.nonGunBreakdown!.vehicleKills).toBeUndefined();
    expect(alice.nonGunBreakdown!.moments).toHaveLength(2);
    for (const m of alice.nonGunBreakdown!.moments!) {
      expect(m.isWinMatch).toBeUndefined();
    }
    const aliceMeleeMoment = alice.nonGunBreakdown!.moments!.find((m) => m.category === 'melee');
    expect(aliceMeleeMoment).toEqual({
      category: 'melee',
      weaponLabel: '十字弩',
      kills: 1,
      damage: 72.25,
      distanceM: 64,
    });

    // Bob vehicle impact + explosion split and sum invariant
    expect(bob.vehicleImpactKills).toBe(1);
    expect(bob.vehicleImpactDamage).toBe(65);
    expect(bob.vehicleExplosionKills).toBe(1);
    expect(bob.vehicleExplosionDamage).toBe(90.5);
    expect(bob.vehicleKills).toBe(2);
    expect(bob.friendlyFireDamageDealt).toBe(40);
    expect(bob.nonGunBreakdown).toBeDefined();
    expect(bob.nonGunBreakdown!.vehicleKills).toEqual({ impact: 1, explosion: 1 });
    expect(bob.nonGunBreakdown!.moments).toHaveLength(1);
    expect(bob.nonGunBreakdown!.moments![0]!.category).toBe('vehicle');
    expect(bob.nonGunBreakdown!.moments![0]!.isWinMatch).toBeUndefined();

    // Carol had only gun kill + self kill -> no nonGunBreakdown
    expect(carol.meleeKills).toBe(0);
    expect(carol.meleeDamage).toBe(0);
    expect(carol.crossbowKills).toBe(0);
    expect(carol.crossbowDamage).toBe(0);
    expect(carol.vehicleImpactKills).toBe(0);
    expect(carol.vehicleExplosionKills).toBe(0);
    expect(carol.nonGunBreakdown).toBeUndefined();
  });

  it('handles all 4 pickup event types, deduplicates overlapping LogItemPickup/From* pairs, and keeps smokePickups <= throwablePickups with M79', async () => {
    const squad = new Set(['acc.alice']);
    const events: Array<Record<string, unknown>> = [
      { _T: 'LogMatchStart', _D: '2026-12-20T10:00:00.000Z' },
      // Ground M79 pickup (MUST increment both throwablePickups and smokePickups)
      {
        _T: 'LogItemPickup',
        _D: '2026-12-20T10:01:00.000Z',
        character: { accountId: 'acc.alice', name: 'Alice' },
        item: { itemId: 'Item_Weapon_M79_C', subCategory: 'None', stackCount: 1 },
      },
      // Ground SmokeBomb stack 2
      {
        _T: 'LogItemPickup',
        _D: '2026-12-20T10:01:10.000Z',
        character: { accountId: 'acc.alice', name: 'Alice' },
        item: { itemId: 'Item_Weapon_SmokeBomb_C', subCategory: 'Throwable', stackCount: 2 },
      },
      // Carepackage standalone Lv3 Helmet + Lv3 Vest
      {
        _T: 'LogItemPickupFromCarepackage',
        _D: '2026-12-20T10:04:00.000Z',
        character: { accountId: 'acc.alice', name: 'Alice' },
        item: { itemId: 'Item_Head_G_01_Lv3_C', subCategory: 'Head', stackCount: 1 },
      },
      {
        _T: 'LogItemPickupFromCarepackage',
        _D: '2026-12-20T10:04:01.000Z',
        character: { accountId: 'acc.alice', name: 'Alice' },
        item: { itemId: 'Item_Armor_C_01_Lv3_C', subCategory: 'Vest', stackCount: 1 },
      },
      // Carepackage Lv3 Helmet duplicate pair with LogItemPickup -> count ONLY once
      {
        _T: 'LogItemPickup',
        _D: '2026-12-20T10:04:02.000Z',
        character: { accountId: 'acc.alice', name: 'Alice' },
        item: { itemId: 'Item_Back_C_01_Lv3_C', subCategory: 'Backpack', stackCount: 1 },
      },
      {
        _T: 'LogItemPickupFromCarepackage',
        _D: '2026-12-20T10:04:02.000Z',
        character: { accountId: 'acc.alice', name: 'Alice' },
        item: { itemId: 'Item_Back_C_01_Lv3_C', subCategory: 'Backpack', stackCount: 1 },
      },
      // LootBox standalone meds + smoke (no companion LogItemPickup)
      {
        _T: 'LogItemPickupFromLootBox',
        _D: '2026-12-20T10:05:00.000Z',
        character: { accountId: 'acc.alice', name: 'Alice' },
        item: { itemId: 'Item_Heal_FirstAid_C', subCategory: 'Heal', stackCount: 2 },
      },
      {
        _T: 'LogItemPickupFromLootBox',
        _D: '2026-12-20T10:05:01.000Z',
        character: { accountId: 'acc.alice', name: 'Alice' },
        item: { itemId: 'Item_Weapon_SmokeBomb_C', subCategory: 'Throwable', stackCount: 1 },
      },
      // VehicleTrunk standalone boosts + bandages + frag grenade
      {
        _T: 'LogItemPickupFromVehicleTrunk',
        _D: '2026-12-20T10:06:00.000Z',
        character: { accountId: 'acc.alice', name: 'Alice' },
        item: { itemId: 'Item_Boost_EnergyDrink_C', subCategory: 'Boost', stackCount: 3 },
      },
      {
        _T: 'LogItemPickupFromVehicleTrunk',
        _D: '2026-12-20T10:06:01.000Z',
        character: { accountId: 'acc.alice', name: 'Alice' },
        item: { itemId: 'Item_Boost_PainKiller_C', subCategory: 'Boost', stackCount: 2 },
      },
      {
        _T: 'LogItemPickupFromVehicleTrunk',
        _D: '2026-12-20T10:06:02.000Z',
        character: { accountId: 'acc.alice', name: 'Alice' },
        item: { itemId: 'Item_Heal_Bandage_C', subCategory: 'Heal', stackCount: 5 },
      },
      {
        _T: 'LogItemPickupFromVehicleTrunk',
        _D: '2026-12-20T10:06:03.000Z',
        character: { accountId: 'acc.alice', name: 'Alice' },
        item: { itemId: 'Item_Weapon_Grenade_C', subCategory: 'Throwable', stackCount: 2 },
      },
      // Duplicate pair reversed order (FromLootBox before LogItemPickup) -> count ONLY once
      {
        _T: 'LogItemPickupFromLootBox',
        _D: '2026-12-20T10:07:00.000Z',
        character: { accountId: 'acc.alice', name: 'Alice' },
        item: { itemId: 'Item_Boost_AdrenalineSyringe_C', subCategory: 'Boost', stackCount: 1 },
      },
      {
        _T: 'LogItemPickup',
        _D: '2026-12-20T10:07:00.000Z',
        character: { accountId: 'acc.alice', name: 'Alice' },
        item: { itemId: 'Item_Boost_AdrenalineSyringe_C', subCategory: 'Boost', stackCount: 1 },
      },
      // Two separate ground pickups of identical item & stack at same ms -> both count!
      {
        _T: 'LogItemPickup',
        _D: '2026-12-20T10:08:00.000Z',
        character: { accountId: 'acc.alice', name: 'Alice' },
        item: { itemId: 'Item_Heal_MedKit_C', subCategory: 'Heal', stackCount: 1 },
      },
      {
        _T: 'LogItemPickup',
        _D: '2026-12-20T10:08:00.000Z',
        character: { accountId: 'acc.alice', name: 'Alice' },
        item: { itemId: 'Item_Heal_MedKit_C', subCategory: 'Heal', stackCount: 1 },
      },
      // M79 attack counts in throwablesUsed
      {
        _T: 'LogPlayerAttack',
        _D: '2026-12-20T10:09:00.000Z',
        attacker: { accountId: 'acc.alice', name: 'Alice' },
        weapon: { itemId: 'Item_Weapon_M79_C' },
      },
    ];

    const result = await extractSquadTelemetry(toAsyncIterable(events), squad, 1500);
    const sig = result.playerSignals['acc.alice']!;

    // Throwables: M79(1) + SmokeBomb(2) + LootBox SmokeBomb(1) + Trunk Grenade(2) = 6
    expect(sig.throwablePickups).toBe(6);
    // Smokes: M79(1) + SmokeBomb(2) + LootBox SmokeBomb(1) = 4
    expect(sig.smokePickups).toBe(4);
    expect(sig.smokePickups!).toBeLessThanOrEqual(sig.throwablePickups);
    // Meds: FirstAid(2) + Bandage(5) + MedKit(1+1) = 9
    expect(sig.medPickups).toBe(9);
    // Boosts: EnergyDrink(3) + PainKiller(2) + Adrenaline(1 deduped) = 6
    expect(sig.boostPickups).toBe(6);
    // Lv3 gear: Head(1) + Armor(1) + Back(1 deduped) = 3
    expect(sig.lv3GearPickups).toBe(3);
    expect(sig.throwablesUsed).toBe(1);
  });
});

describe('serializeNonGunBreakdown (structured <= 512B pruning)', () => {
  it('returns null for undefined, null, or empty breakdowns', () => {
    expect(serializeNonGunBreakdown(undefined)).toBeNull();
    expect(serializeNonGunBreakdown(null)).toBeNull();
    expect(serializeNonGunBreakdown({})).toBeNull();
    expect(
      serializeNonGunBreakdown({
        throwableKills: {},
        meleeKills: {},
        vehicleKills: {},
        moments: [],
      }),
    ).toBeNull();
  });

  it('preserves full breakdown JSON when UTF-8 byte length <= 512', () => {
    const breakdown: NonGunMatchBreakdown = {
      throwableKills: { 破片手雷: 2 },
      meleeKills: { 十字弩: 1 },
      vehicleKills: { impact: 1 },
      moments: [
        { category: 'throwable', weaponLabel: '破片手雷', kills: 2, damage: 185.5, isWinMatch: true },
        { category: 'melee', weaponLabel: '十字弩', kills: 1, damage: 100, distanceM: 75 },
      ],
    };

    const json = serializeNonGunBreakdown(breakdown);
    expect(json).not.toBeNull();
    expect(Buffer.byteLength(json!, 'utf8')).toBeLessThanOrEqual(512);
    expect(JSON.parse(json!)).toEqual(breakdown);
  });

  it('drops moments first when payload exceeds 512 bytes', () => {
    const breakdown: NonGunMatchBreakdown = {
      throwableKills: { 破片手雷: 3, 燃烧瓶: 2, C4炸药: 1 },
      meleeKills: { 平底锅: 1, 十字弩: 2 },
      vehicleKills: { impact: 1, explosion: 1 },
      moments: [
        {
          category: 'throwable',
          weaponLabel: '超级无敌破片手雷说明文本'.repeat(6),
          kills: 3,
          damage: 250,
          isWinMatch: true,
        },
        {
          category: 'melee',
          weaponLabel: '超级无敌十字弩说明文本'.repeat(6),
          kills: 2,
          damage: 200,
          distanceM: 90,
        },
      ],
    };

    const rawBytes = Buffer.byteLength(JSON.stringify(breakdown), 'utf8');
    expect(rawBytes).toBeGreaterThan(512);

    const json = serializeNonGunBreakdown(breakdown);
    expect(json).not.toBeNull();
    expect(Buffer.byteLength(json!, 'utf8')).toBeLessThanOrEqual(512);
    const parsed = JSON.parse(json!) as NonGunMatchBreakdown;
    expect(parsed.moments).toBeUndefined();
    expect(parsed.throwableKills).toEqual(breakdown.throwableKills);
    expect(parsed.meleeKills).toEqual(breakdown.meleeKills);
    expect(parsed.vehicleKills).toEqual(breakdown.vehicleKills);
  });

  it('prunes throwableKills and meleeKills to Top 4 descending and further compacts extreme UTF-8 keys to guarantee <= 512 bytes valid JSON', () => {
    const manyThrowables: Record<string, number> = {};
    const manyMelees: Record<string, number> = {};
    for (let i = 1; i <= 12; i += 1) {
      manyThrowables[`超长投掷道具名称_${i}_测试字段`] = i;
      manyMelees[`超长冷兵器名称_${i}_测试字段`] = i;
    }
    const breakdown: NonGunMatchBreakdown = {
      throwableKills: manyThrowables,
      meleeKills: manyMelees,
      vehicleKills: { impact: 2, explosion: 1 },
      moments: [{ category: 'vehicle', weaponLabel: '载具爆炸', kills: 1, damage: 100 }],
    };

    const json = serializeNonGunBreakdown(breakdown);
    expect(json).not.toBeNull();
    expect(Buffer.byteLength(json!, 'utf8')).toBeLessThanOrEqual(512);
    const parsed = JSON.parse(json!) as NonGunMatchBreakdown;
    expect(parsed.moments).toBeUndefined();
    expect(Object.keys(parsed.throwableKills ?? {}).length).toBeLessThanOrEqual(4);
    expect(Object.keys(parsed.meleeKills ?? {}).length).toBeLessThanOrEqual(4);
    expect(parsed.throwableKills!['超长投掷道具名称_12_测试字段']).toBe(12);
    expect(parsed.meleeKills!['超长冷兵器名称_12_测试字段']).toBe(12);
    expect(parsed.vehicleKills).toEqual({ impact: 2, explosion: 1 });

    // Extreme single oversized multi-byte weapon key must still return valid JSON <= 512 bytes
    const extreme: NonGunMatchBreakdown = {
      throwableKills: { ['雷'.repeat(300)]: 5 },
      vehicleKills: { explosion: 1 },
    };
    const extremeJson = serializeNonGunBreakdown(extreme);
    expect(extremeJson).not.toBeNull();
    expect(Buffer.byteLength(extremeJson!, 'utf8')).toBeLessThanOrEqual(512);
    expect(JSON.parse(extremeJson!)).toEqual({ vehicleKills: { explosion: 1 } });

    // Extreme key with nothing else fits -> valid JSON '{}'
    const extremeOnly: NonGunMatchBreakdown = {
      throwableKills: { ['雷'.repeat(300)]: 5 },
    };
    const extremeOnlyJson = serializeNonGunBreakdown(extremeOnly);
    expect(extremeOnlyJson).not.toBeNull();
    expect(Buffer.byteLength(extremeOnlyJson!, 'utf8')).toBeLessThanOrEqual(512);
    expect(JSON.parse(extremeOnlyJson!)).toEqual({});
  });
});
