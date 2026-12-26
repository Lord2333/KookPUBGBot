import { gzipSync } from 'node:zlib';
import type { DatabaseSync } from 'node:sqlite';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RuleBasedAdviceProvider } from '../../src/advice/rule-provider.js';
import type { AppConfig } from '../../src/config/env.js';
import type { KookRestClient } from '../../src/kook/rest-client.js';
import { PubgApiError, type PubgClient } from '../../src/pubg/client.js';
import { PubgReadCache } from '../../src/pubg/match-cache.js';
import type {
  PubgMatchDetail,
  PubgParticipant,
  PubgPlatform,
  PubgPlayerSummary,
  PubgRoster,
} from '../../src/pubg/types.js';
import type { MatchReportViewModel } from '../../src/render/card-html.js';
import type { PlaywrightCardRenderer, RenderJobOptions } from '../../src/render/card-renderer.js';
import { DailyStatsStore } from '../../src/storage/daily-stats-store.js';
import { openDatabase } from '../../src/storage/db.js';
import { MatchReportCacheStore } from '../../src/storage/match-report-cache-store.js';
import { MatchStore } from '../../src/storage/match-store.js';
import { RosterStore } from '../../src/storage/roster-store.js';
import { shouldProcessMatch } from '../../src/pipeline/match-filter.js';
import {
  MatchProcessor,
  type MatchProcessorConfig,
  type MatchProcessorOptions,
  type PipelineLogger,
} from '../../src/pipeline/match-processor.js';
import { MatchPoller, type MatchPollerOptions } from '../../src/pipeline/poller.js';
import { TelemetrySemaphore } from '../../src/pipeline/telemetry-semaphore.js';

const BASE_NOW_MS = Date.parse('2026-12-12T12:00:00.000Z');

function createSilentLogger(): PipelineLogger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
}

function makeParticipant(overrides: Partial<PubgParticipant> = {}): PubgParticipant {
  return {
    accountId: 'account.alice',
    name: 'Alice',
    kills: 3,
    assists: 1,
    dbnos: 2,
    damageDealt: 350,
    revives: 1,
    survivalTimeSec: 1200,
    headshotKills: 1,
    longestKill: 95,
    winPlace: 1,
    ...overrides,
  };
}

function makeRoster(overrides: Partial<PubgRoster> = {}): PubgRoster {
  return {
    rosterId: 'roster-1',
    rank: 1,
    teamId: 1,
    won: true,
    participants: [makeParticipant()],
    ...overrides,
  };
}

function makeMatchDetail(overrides: Partial<PubgMatchDetail> = {}): PubgMatchDetail {
  return {
    matchId: 'match-001',
    platform: 'steam',
    mapName: 'Baltic_Main',
    gameMode: 'squad-fpp',
    matchType: 'official',
    isCustomMatch: false,
    // Started 40 min before BASE_NOW_MS, lasted 30 min => finished 10 min ago
    createdAt: new Date(BASE_NOW_MS - 40 * 60_000).toISOString(),
    durationSec: 30 * 60,
    telemetryUrl: 'https://telemetry-cdn.pubg.com/match-001.json',
    rosters: [makeRoster()],
    ...overrides,
  };
}

function makeGzipTelemetryStream(events: Array<Record<string, unknown>>): ReadableStream<Uint8Array> {
  const compressed = gzipSync(Buffer.from(JSON.stringify(events), 'utf8'));
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(compressed));
      controller.close();
    },
  });
}

function makeRawStream(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('shouldProcessMatch', () => {
  const defaultOpts = {
    includeArcade: false,
    includeCustom: false,
    maxMatchAgeMinutes: 60,
    nowMs: BASE_NOW_MS,
  };

  it('accepts standard battle royale modes with official, competitive, airoyale, and seasonal match types', () => {
    const modes = ['squad', 'squad-fpp', 'duo', 'duo-fpp', 'solo', 'solo-fpp'];
    const types = ['official', 'competitive', 'airoyale', 'seasonal'];

    for (const gameMode of modes) {
      for (const matchType of types) {
        const match = makeMatchDetail({ gameMode, matchType, isCustomMatch: false });
        expect(shouldProcessMatch(match, defaultOpts), `${gameMode}/${matchType}`).toEqual({
          ok: true,
        });
      }
    }
  });

  it('rejects tdm, ibr, training, and arcade as skipped_mode when includeArcade is false and accepts when true', () => {
    const arcadeCases: Array<Partial<PubgMatchDetail>> = [
      { gameMode: 'tdm', matchType: 'arcade' },
      { gameMode: 'ibr', matchType: 'arcade' },
      { gameMode: 'training', matchType: 'training' },
      { gameMode: 'arcade', matchType: 'arcade' },
      { gameMode: 'squad-fpp', matchType: 'arcade' },
    ];

    for (const patch of arcadeCases) {
      const match = makeMatchDetail(patch);
      expect(
        shouldProcessMatch(match, { ...defaultOpts, includeArcade: false }),
        `reject ${patch.gameMode}/${patch.matchType}`,
      ).toEqual({ ok: false, reason: 'skipped_mode' });

      expect(
        shouldProcessMatch(match, { ...defaultOpts, includeArcade: true }),
        `accept ${patch.gameMode}/${patch.matchType}`,
      ).toEqual({ ok: true });
    }
  });

  it('allows IBR (Intense Battle Royale) matches when includeIbr is true while still rejecting tdm, training, and custom', () => {
    const ibrOpts = { ...defaultOpts, includeIbr: true, includeArcade: false, includeCustom: false };

    const acceptedIbrCases: Array<Partial<PubgMatchDetail>> = [
      { gameMode: 'ibr', matchType: 'event' },
      { gameMode: 'ibr-fpp', matchType: 'event' },
      { gameMode: 'ibr', matchType: 'arcade' },
      { gameMode: 'intense', matchType: 'event' },
    ];
    for (const patch of acceptedIbrCases) {
      expect(
        shouldProcessMatch(makeMatchDetail(patch), ibrOpts),
        `accept IBR ${patch.gameMode}/${patch.matchType}`,
      ).toEqual({ ok: true });
    }

    const rejectedNonIbrCases: Array<Partial<PubgMatchDetail>> = [
      { gameMode: 'tdm', matchType: 'arcade' },
      { gameMode: 'training', matchType: 'training' },
      { gameMode: 'arcade', matchType: 'arcade' },
      { gameMode: 'ibr', matchType: 'event', isCustomMatch: true },
    ];
    for (const patch of rejectedNonIbrCases) {
      expect(
        shouldProcessMatch(makeMatchDetail(patch), ibrOpts),
        `reject non-IBR ${patch.gameMode}/${patch.matchType}`,
      ).toEqual({ ok: false, reason: 'skipped_mode' });
    }
  });

  it('rejects custom matches as skipped_mode when includeCustom is false and accepts when true', () => {
    const customFlagMatch = makeMatchDetail({
      gameMode: 'squad-fpp',
      matchType: 'official',
      isCustomMatch: true,
    });
    const customNormalModeMatch = makeMatchDetail({
      gameMode: 'normal-squad-fpp',
      matchType: 'custom',
      isCustomMatch: true,
    });

    expect(shouldProcessMatch(customFlagMatch, { ...defaultOpts, includeCustom: false })).toEqual({
      ok: false,
      reason: 'skipped_mode',
    });
    expect(shouldProcessMatch(customFlagMatch, { ...defaultOpts, includeCustom: true })).toEqual({
      ok: true,
    });

    expect(
      shouldProcessMatch(customNormalModeMatch, { ...defaultOpts, includeCustom: false }),
    ).toEqual({
      ok: false,
      reason: 'skipped_mode',
    });
    expect(
      shouldProcessMatch(customNormalModeMatch, { ...defaultOpts, includeCustom: true }),
    ).toEqual({
      ok: true,
    });
  });

  it('uses createdAt + durationSec as match finish timestamp when evaluating maxMatchAgeMinutes', () => {
    // Started 75 min ago, lasted 30 min => finished 45 min ago (within 60 min) => accepted
    const recentlyFinished = makeMatchDetail({
      createdAt: new Date(BASE_NOW_MS - 75 * 60_000).toISOString(),
      durationSec: 30 * 60,
    });
    expect(shouldProcessMatch(recentlyFinished, defaultOpts)).toEqual({ ok: true });

    // Started 95 min ago, lasted 30 min => finished 65 min ago (> 60 min) => skipped_old
    const tooOld = makeMatchDetail({
      createdAt: new Date(BASE_NOW_MS - 95 * 60_000).toISOString(),
      durationSec: 30 * 60,
    });
    expect(shouldProcessMatch(tooOld, defaultOpts)).toEqual({
      ok: false,
      reason: 'skipped_old',
    });
  });
});

describe('MatchProcessor & MatchPoller', () => {
  const openDbs: DatabaseSync[] = [];
  const activePollers: MatchPoller[] = [];

  function createStores(nowMs: () => number = () => BASE_NOW_MS): {
    db: DatabaseSync;
    rosterStore: RosterStore;
    matchStore: MatchStore;
    dailyStatsStore: DailyStatsStore;
  } {
    const db = openDatabase(':memory:');
    openDbs.push(db);
    const rosterStore = new RosterStore(db, 'channel-999', () => new Date(nowMs()).toISOString());
    const matchStore = new MatchStore(db, 'channel-999', nowMs);
    const dailyStatsStore = new DailyStatsStore(db, 'channel-999', () => new Date(nowMs()).toISOString());
    return { db, rosterStore, matchStore, dailyStatsStore };
  }

  function createHarness(overrides?: {
    config?: Partial<MatchProcessorConfig>;
    nowMs?: () => number;
    pollIntervalSec?: number;
    pollSchedule?: MatchPollerOptions['pollSchedule'];
    timezone?: string;
    activeIdleMinutes?: number;
    onSessionIdle?: MatchPollerOptions['onSessionIdle'];
    runImmediatelyOnStart?: boolean;
  }) {
    const nowMs = overrides?.nowMs ?? (() => BASE_NOW_MS);
    const { db, rosterStore, matchStore, dailyStatsStore } = createStores(nowMs);
    const logger = createSilentLogger();

    const fetchPlayersByIds = vi.fn<
      (
        platform: PubgPlatform,
        accountIds: string[],
        options?: { priority?: 'interactive' | 'background' },
      ) => Promise<PubgPlayerSummary[]>
    >(async () => []);
    const fetchMatch = vi.fn<(platform: PubgPlatform, matchId: string) => Promise<PubgMatchDetail>>();
    const openTelemetryStream = vi.fn<(url: string) => Promise<ReadableStream<Uint8Array>>>(
      async () => makeGzipTelemetryStream([]),
    );
    const render = vi.fn<
      (vm: MatchReportViewModel, options?: RenderJobOptions) => Promise<Buffer>
    >(async () => Buffer.from('fake-png-bytes'));
    const uploadAsset = vi.fn<(png: Buffer, filename: string) => Promise<string>>(
      async (_png, filename) => `https://img.kookapp.cn/assets/${filename}`,
    );
    const sendChannelImage = vi.fn<
      (channelId: string, imageUrl: string) => Promise<{ msgId: string }>
    >(async () => ({ msgId: 'msg-1' }));

    const config: MatchProcessorConfig = {
      kookChannelId: 'channel-999',
      includeArcade: false,
      includeCustom: false,
      maxMatchAgeMinutes: 60,
      timezone: 'Asia/Shanghai',
      ...overrides?.config,
    };

    const processorOpts: MatchProcessorOptions = {
      rosterStore,
      matchStore,
      dailyStatsStore,
      pubgClient: { fetchMatch, openTelemetryStream },
      adviceProvider: new RuleBasedAdviceProvider(),
      cardRenderer: { render },
      kookClient: { uploadAsset, sendChannelImage },
      config,
      logger,
      nowMs,
    };

    const processor = new MatchProcessor(processorOpts);

    const pollerOpts: MatchPollerOptions = {
      rosterStore,
      matchStore,
      pubgClient: { fetchPlayersByIds },
      matchProcessor: processor,
      pollIntervalSec: overrides?.pollIntervalSec ?? 120,
      ...(overrides?.pollSchedule ? { pollSchedule: overrides.pollSchedule } : {}),
      ...(overrides?.timezone ? { timezone: overrides.timezone } : {}),
      ...(overrides?.activeIdleMinutes !== undefined
        ? { activeIdleMinutes: overrides.activeIdleMinutes }
        : {}),
      ...(overrides?.onSessionIdle ? { onSessionIdle: overrides.onSessionIdle } : {}),
      logger,
      nowMs,
      runImmediatelyOnStart: overrides?.runImmediatelyOnStart ?? false,
    };

    const poller = new MatchPoller(pollerOpts);
    activePollers.push(poller);

    return {
      db,
      rosterStore,
      matchStore,
      dailyStatsStore,
      logger,
      processor,
      poller,
      mocks: {
        fetchPlayersByIds,
        fetchMatch,
        openTelemetryStream,
        render,
        uploadAsset,
        sendChannelImage,
      },
    };
  }

  afterEach(async () => {
    vi.useRealTimers();
    while (activePollers.length > 0) {
      const poller = activePollers.pop()!;
      await poller.stop();
    }
    while (openDbs.length > 0) {
      const db = openDbs.pop()!;
      db.close();
    }
  });

  it('deduplicates 3 tracked friends in the same squad roster into strictly 1 card with sorted members, MVP, telemetry highlights, and zh-CN time', async () => {
    const h = createHarness();
    h.rosterStore.upsertPlayer({
      accountId: 'account.alice',
      pubgName: 'Alice',
      platform: 'steam',
      displayName: '阿丽',
    });
    h.rosterStore.upsertPlayer({
      accountId: 'account.bob',
      pubgName: 'Bob',
      platform: 'steam',
      displayName: '老鲍',
    });
    h.rosterStore.upsertPlayer({
      accountId: 'account.charlie',
      pubgName: 'Charlie',
      platform: 'steam',
    });

    // Finish time: 2026-12-12T11:50:00Z => Asia/Shanghai 12-12 19:50
    const createdAt = '2026-12-12T11:20:00.000Z';
    const durationSec = 1800;

    const squadRoster = makeRoster({
      rosterId: 'roster-squad-1',
      rank: 1,
      won: true,
      participants: [
        makeParticipant({
          accountId: 'account.random',
          name: 'RandomGuy',
          kills: 1,
          damageDealt: 180,
          survivalTimeSec: 1200,
        }),
        makeParticipant({
          accountId: 'account.charlie',
          name: 'Charlie',
          kills: 2,
          damageDealt: 290,
          revives: 2,
          survivalTimeSec: 1800,
        }),
        makeParticipant({
          accountId: 'account.alice',
          name: 'Alice',
          kills: 6,
          damageDealt: 780,
          revives: 0,
          survivalTimeSec: 1800,
        }),
        makeParticipant({
          accountId: 'account.bob',
          name: 'Bob',
          kills: 4,
          damageDealt: 510,
          revives: 1,
          survivalTimeSec: 1750,
        }),
      ],
    });

    const match = makeMatchDetail({
      matchId: 'match-squad-dedup',
      mapName: 'Baltic_Main',
      gameMode: 'squad-fpp',
      matchType: 'official',
      createdAt,
      durationSec,
      rosters: [
        squadRoster,
        makeRoster({ rosterId: 'roster-enemy-1', rank: 2, won: false, participants: [] }),
      ],
    });

    const telemetryEvents: Array<Record<string, unknown>> = [
      { _T: 'LogMatchStart', _D: createdAt },
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-12T11:45:00.000Z',
        killer: { accountId: 'account.alice', name: 'Alice' },
        victim: { accountId: 'account.enemy1', name: 'Enemy1' },
        killerDamageInfo: {
          damageCauserName: 'WeapKar98k_C',
          damageTypeCategory: 'Damage_Gun',
          distance: 23_400, // 234m
        },
      },
      {
        _T: 'LogPlayerTakeDamage',
        _D: '2026-12-12T11:46:00.000Z',
        attacker: { accountId: 'account.bob', name: 'Bob' },
        victim: { accountId: 'account.enemy2', name: 'Enemy2' },
        damage: 95,
        damageCauserName: 'ProjGrenade_C',
        damageTypeCategory: 'Damage_Explosion_Grenade',
      },
    ];

    h.mocks.fetchPlayersByIds.mockResolvedValue([
      { accountId: 'account.alice', name: 'Alice', platform: 'steam', matchIds: ['match-squad-dedup'] },
      { accountId: 'account.bob', name: 'Bob', platform: 'steam', matchIds: ['match-squad-dedup'] },
      { accountId: 'account.charlie', name: 'Charlie', platform: 'steam', matchIds: ['match-squad-dedup'] },
    ]);
    h.mocks.fetchMatch.mockResolvedValue(match);
    h.mocks.openTelemetryStream.mockResolvedValue(makeGzipTelemetryStream(telemetryEvents));

    const summary = await h.poller.pollOnce();
    expect(summary).toEqual({
      polledPlayers: 3,
      candidateMatches: 1,
      pushedReports: 1,
    });

    expect(h.mocks.fetchMatch).toHaveBeenCalledTimes(1);
    expect(h.mocks.render).toHaveBeenCalledTimes(1);
    expect(h.mocks.uploadAsset).toHaveBeenCalledTimes(1);
    expect(h.mocks.sendChannelImage).toHaveBeenCalledTimes(1);
    expect(h.mocks.sendChannelImage).toHaveBeenCalledWith(
      'channel-999',
      expect.stringContaining('https://img.kookapp.cn/assets/'),
    );

    const vm = h.mocks.render.mock.calls[0]![0];
    expect(vm.matchId).toBe('match-squad-dedup');
    expect(vm.rank).toBe(1);
    expect(vm.totalTeams).toBe(2);
    expect(vm.mapZh).toBe('艾伦格');
    expect(vm.mapEn).toBe('Erangel');
    expect(vm.modeLabel).toBe('四排 FPP');
    expect(vm.durationSec).toBe(1800);
    expect(vm.finishedAtText).toBe('12-12 19:50');
    expect(vm.telemetryDegraded).toBe(false);

    // Tracked friends first (damage desc), random teammate last
    expect(vm.members.map((m) => m.accountId)).toEqual([
      'account.alice',
      'account.bob',
      'account.charlie',
      'account.random',
    ]);
    expect(vm.members[0]).toMatchObject({
      pubgName: 'Alice',
      displayName: '阿丽',
      isTracked: true,
      isMvp: true,
    });
    expect(vm.members[1]).toMatchObject({
      pubgName: 'Bob',
      displayName: '老鲍',
      isTracked: true,
      isMvp: false,
    });
    expect(vm.members[2]).toMatchObject({
      pubgName: 'Charlie',
      isTracked: true,
      isMvp: false,
    });
    expect(vm.members[2]!.displayName).toBeUndefined();
    expect(vm.members[3]).toMatchObject({
      pubgName: 'RandomGuy',
      isTracked: false,
      isMvp: false,
    });

    // Highlights extracted from telemetry
    expect(vm.highlights.map((hl) => hl.category)).toContain('longest_kill');
    expect(vm.highlights.map((hl) => hl.category)).toContain('throwable');

    // Advice generated only for tracked friends
    expect(vm.advices.map((a) => a.accountId)).toEqual([
      'account.alice',
      'account.bob',
      'account.charlie',
    ]);

    // Subsequent poll must not re-fetch or re-push
    const secondSummary = await h.poller.pollOnce();
    expect(secondSummary).toEqual({
      polledPlayers: 3,
      candidateMatches: 0,
      pushedReports: 0,
    });
    expect(h.mocks.fetchMatch).toHaveBeenCalledTimes(1);
    expect(h.mocks.sendChannelImage).toHaveBeenCalledTimes(1);
  });

  it('marks highest-damage random teammate as MVP while keeping tracked friends pinned first, and sets no MVP when all damage is 0', async () => {
    const h = createHarness();
    h.rosterStore.upsertPlayer({ accountId: 'account.alice', pubgName: 'Alice', platform: 'steam' });

    // Match 1: random teammate has highest damage
    const match1 = makeMatchDetail({
      matchId: 'match-random-mvp',
      telemetryUrl: null,
      rosters: [
        makeRoster({
          rosterId: 'roster-r1',
          participants: [
            makeParticipant({ accountId: 'account.alice', name: 'Alice', damageDealt: 120 }),
            makeParticipant({ accountId: 'account.rand1', name: 'CarryRand', damageDealt: 650 }),
            makeParticipant({ accountId: 'account.rand2', name: 'OtherRand', damageDealt: 200 }),
          ],
        }),
      ],
    });
    h.mocks.fetchMatch.mockResolvedValueOnce(match1);

    await h.processor.processMatch('match-random-mvp', 'steam');
    const vm1 = h.mocks.render.mock.calls[0]![0];
    expect(vm1.members.map((m) => m.accountId)).toEqual([
      'account.alice',
      'account.rand1',
      'account.rand2',
    ]);
    expect(vm1.members.map((m) => m.isMvp)).toEqual([false, true, false]);

    // Match 2: all members have 0 damage => nobody gets MVP
    const match2 = makeMatchDetail({
      matchId: 'match-zero-dmg',
      telemetryUrl: null,
      rosters: [
        makeRoster({
          rosterId: 'roster-z1',
          participants: [
            makeParticipant({ accountId: 'account.alice', name: 'Alice', damageDealt: 0, kills: 0 }),
            makeParticipant({ accountId: 'account.rand1', name: 'Rand0', damageDealt: 0, kills: 0 }),
          ],
        }),
      ],
    });
    h.mocks.fetchMatch.mockResolvedValueOnce(match2);

    await h.processor.processMatch('match-zero-dmg', 'steam');
    const vm2 = h.mocks.render.mock.calls[1]![0];
    expect(vm2.members.every((m) => m.isMvp === false)).toBe(true);
  });

  it('sends 2 separate cards when 2 tracked friends are on 2 different rosters in the same match', async () => {
    const h = createHarness();
    h.rosterStore.upsertPlayer({ accountId: 'account.alice', pubgName: 'Alice', platform: 'steam' });
    h.rosterStore.upsertPlayer({ accountId: 'account.bob', pubgName: 'Bob', platform: 'steam' });

    const match = makeMatchDetail({
      matchId: 'match-multi-roster',
      rosters: [
        makeRoster({
          rosterId: 'roster-A',
          rank: 2,
          won: false,
          participants: [
            makeParticipant({ accountId: 'account.alice', name: 'Alice', damageDealt: 410 }),
            makeParticipant({ accountId: 'account.randA', name: 'RandA', damageDealt: 100 }),
          ],
        }),
        makeRoster({
          rosterId: 'roster-B',
          rank: 7,
          won: false,
          participants: [
            makeParticipant({ accountId: 'account.bob', name: 'Bob', damageDealt: 320 }),
            makeParticipant({ accountId: 'account.randB', name: 'RandB', damageDealt: 90 }),
          ],
        }),
        makeRoster({
          rosterId: 'roster-C',
          rank: 1,
          won: true,
          participants: [
            makeParticipant({ accountId: 'account.stranger', name: 'Stranger', damageDealt: 900 }),
          ],
        }),
      ],
    });

    h.mocks.fetchPlayersByIds.mockResolvedValue([
      { accountId: 'account.alice', name: 'Alice', platform: 'steam', matchIds: ['match-multi-roster'] },
      { accountId: 'account.bob', name: 'Bob', platform: 'steam', matchIds: ['match-multi-roster'] },
    ]);
    h.mocks.fetchMatch.mockResolvedValue(match);
    h.mocks.openTelemetryStream.mockImplementation(async () => makeGzipTelemetryStream([]));

    const result = await h.poller.pollOnce();
    expect(result).toEqual({
      polledPlayers: 2,
      candidateMatches: 1,
      pushedReports: 2,
    });
    expect(h.mocks.render).toHaveBeenCalledTimes(2);
    expect(h.mocks.sendChannelImage).toHaveBeenCalledTimes(2);
    expect(h.mocks.render.mock.calls[0]![0].rank).toBe(2);
    expect(h.mocks.render.mock.calls[0]![0].members.map((m) => m.accountId)).toEqual([
      'account.alice',
      'account.randA',
    ]);
    expect(h.mocks.render.mock.calls[1]![0].rank).toBe(7);
    expect(h.mocks.render.mock.calls[1]![0].members.map((m) => m.accountId)).toEqual([
      'account.bob',
      'account.randB',
    ]);

    expect(h.matchStore.isMatchFullyDone('match-multi-roster')).toBe(true);
    expect(h.matchStore.getStats().pushedCount).toBe(2);
  });

  it('gracefully degrades and still renders, sends, and marks pushed when telemetry fails (network error, corrupt JSON, or missing URL)', async () => {
    const h = createHarness();
    h.rosterStore.upsertPlayer({ accountId: 'account.alice', pubgName: 'Alice', platform: 'steam' });

    // 1) Network rejection on openTelemetryStream
    h.mocks.fetchMatch.mockResolvedValueOnce(
      makeMatchDetail({
        matchId: 'match-tel-err',
        rosters: [
          makeRoster({
            rosterId: 'roster-tel-1',
            participants: [
              makeParticipant({
                accountId: 'account.alice',
                name: 'Alice',
                kills: 4,
                damageDealt: 500,
              }),
            ],
          }),
        ],
      }),
    );
    h.mocks.openTelemetryStream.mockRejectedValueOnce(new Error('Telemetry exceeds size limit (83886080 bytes)'));

    const res1 = await h.processor.processMatch('match-tel-err', 'steam');
    expect(res1).toEqual({ matchId: 'match-tel-err', pushedRosters: 1, failedRosters: 0 });
    expect(h.mocks.sendChannelImage).toHaveBeenCalledTimes(1);
    const vm1 = h.mocks.render.mock.calls[0]![0];
    expect(vm1.telemetryDegraded).toBe(true);
    expect(vm1.highlights).toEqual([]);
    expect(vm1.advices.length).toBe(1);
    expect(h.matchStore.isMatchFullyDone('match-tel-err')).toBe(true);
    expect(h.logger.warn).toHaveBeenCalled();

    // 2) Corrupt JSON stream causes readTelemetryArrayFromStream to throw
    h.mocks.fetchMatch.mockResolvedValueOnce(
      makeMatchDetail({
        matchId: 'match-tel-corrupt',
        rosters: [
          makeRoster({
            rosterId: 'roster-tel-2',
            participants: [makeParticipant({ accountId: 'account.alice', name: 'Alice' })],
          }),
        ],
      }),
    );
    h.mocks.openTelemetryStream.mockResolvedValueOnce(makeRawStream('{not-a-json-array'));

    const res2 = await h.processor.processMatch('match-tel-corrupt', 'steam');
    expect(res2).toEqual({ matchId: 'match-tel-corrupt', pushedRosters: 1, failedRosters: 0 });
    expect(h.mocks.render.mock.calls[1]![0].telemetryDegraded).toBe(true);
    expect(h.matchStore.isMatchFullyDone('match-tel-corrupt')).toBe(true);

    // 3) Null telemetryUrl skips openTelemetryStream completely
    h.mocks.openTelemetryStream.mockClear();
    h.mocks.fetchMatch.mockResolvedValueOnce(
      makeMatchDetail({
        matchId: 'match-tel-null',
        telemetryUrl: null,
        rosters: [
          makeRoster({
            rosterId: 'roster-tel-3',
            participants: [makeParticipant({ accountId: 'account.alice', name: 'Alice' })],
          }),
        ],
      }),
    );

    const res3 = await h.processor.processMatch('match-tel-null', 'steam');
    expect(res3).toEqual({ matchId: 'match-tel-null', pushedRosters: 1, failedRosters: 0 });
    expect(h.mocks.openTelemetryStream).not.toHaveBeenCalled();
    expect(h.mocks.render.mock.calls[2]![0].telemetryDegraded).toBe(true);
    expect(h.matchStore.isMatchFullyDone('match-tel-null')).toBe(true);
  });

  it('baselines existing matches via bootstrapPlayerMatches and suppresses spam until a brand-new match appears', async () => {
    const h = createHarness();
    h.rosterStore.upsertPlayer({ accountId: 'account.alice', pubgName: 'Alice', platform: 'steam' });

    const baselined = h.poller.bootstrapPlayerMatches(['match-old-1', 'match-old-2']);
    expect(baselined).toBe(2);

    h.mocks.fetchPlayersByIds.mockResolvedValueOnce([
      {
        accountId: 'account.alice',
        name: 'Alice',
        platform: 'steam',
        matchIds: ['match-old-1', 'match-old-2'],
      },
    ]);

    const firstPoll = await h.poller.pollOnce();
    expect(firstPoll).toEqual({ polledPlayers: 1, candidateMatches: 0, pushedReports: 0 });
    expect(h.mocks.fetchMatch).not.toHaveBeenCalled();
    expect(h.mocks.sendChannelImage).not.toHaveBeenCalled();

    // Now a brand-new match appears alongside the baselined ones
    h.mocks.fetchPlayersByIds.mockResolvedValueOnce([
      {
        accountId: 'account.alice',
        name: 'Alice',
        platform: 'steam',
        matchIds: ['match-brand-new', 'match-old-1', 'match-old-2'],
      },
    ]);
    h.mocks.fetchMatch.mockResolvedValueOnce(
      makeMatchDetail({
        matchId: 'match-brand-new',
        telemetryUrl: null,
        rosters: [
          makeRoster({
            rosterId: 'roster-new',
            participants: [makeParticipant({ accountId: 'account.alice', name: 'Alice' })],
          }),
        ],
      }),
    );

    const secondPoll = await h.poller.pollOnce();
    expect(secondPoll).toEqual({ polledPlayers: 1, candidateMatches: 1, pushedReports: 1 });
    expect(h.mocks.fetchMatch).toHaveBeenCalledTimes(1);
    expect(h.mocks.fetchMatch).toHaveBeenCalledWith('steam', 'match-brand-new');
    expect(h.mocks.sendChannelImage).toHaveBeenCalledTimes(1);
  });

  it('refreshes renamed players in RosterStore when pollOnce receives an updated pubgName', async () => {
    const h = createHarness();
    h.rosterStore.upsertPlayer({
      accountId: 'account.alice',
      pubgName: 'OldAliceName',
      platform: 'steam',
    });

    h.mocks.fetchPlayersByIds.mockResolvedValueOnce([
      {
        accountId: 'account.alice',
        name: 'NewAliceName',
        platform: 'steam',
        matchIds: [],
      },
    ]);

    await h.poller.pollOnce();

    expect(h.rosterStore.findByAccountId('account.alice')?.pubgName).toBe('NewAliceName');
    expect(h.matchStore.getStats().lastPollAt).toBe(new Date(BASE_NOW_MS).toISOString());
  });

  it('skips polling when auto-push is paused and guards against overlapping concurrent pollOnce calls', async () => {
    const h = createHarness();
    h.rosterStore.upsertPlayer({ accountId: 'account.alice', pubgName: 'Alice', platform: 'steam' });

    // 1) Pause guard
    h.matchStore.setAutoPushPaused(true);
    const pausedResult = await h.poller.pollOnce();
    expect(pausedResult).toEqual({ polledPlayers: 0, candidateMatches: 0, pushedReports: 0 });
    expect(h.mocks.fetchPlayersByIds).not.toHaveBeenCalled();

    // 2) Overlap guard after resuming
    h.matchStore.setAutoPushPaused(false);
    const gate = createDeferred<PubgPlayerSummary[]>();
    h.mocks.fetchPlayersByIds.mockImplementationOnce(() => gate.promise);

    const firstCall = h.poller.pollOnce();
    const overlappingCall = await h.poller.pollOnce();
    expect(overlappingCall).toEqual({ polledPlayers: 0, candidateMatches: 0, pushedReports: 0 });
    expect(h.mocks.fetchPlayersByIds).toHaveBeenCalledTimes(1);

    gate.resolve([{ accountId: 'account.alice', name: 'Alice', platform: 'steam', matchIds: [] }]);
    const firstResult = await firstCall;
    expect(firstResult).toEqual({ polledPlayers: 1, candidateMatches: 0, pushedReports: 0 });
  });

  it('supports force re-send (!pubg last) bypassing age, mode, pushed, and baselined state without mutating MatchStore, and respects focusAccountId even for untracked players', async () => {
    const h = createHarness();
    h.rosterStore.upsertPlayer({
      accountId: 'account.alice',
      pubgName: 'Alice',
      platform: 'steam',
      displayName: '阿丽',
    });
    h.rosterStore.upsertPlayer({
      accountId: 'account.other',
      pubgName: 'OtherFriend',
      platform: 'steam',
    });

    // Old TDM match that is BOTH >60 min old AND arcade AND already pushed & baselined
    const oldTdmMatch = makeMatchDetail({
      matchId: 'match-force-old',
      gameMode: 'tdm',
      matchType: 'arcade',
      createdAt: new Date(BASE_NOW_MS - 180 * 60_000).toISOString(),
      durationSec: 600,
      telemetryUrl: null,
      rosters: [
        makeRoster({
          rosterId: 'roster-other',
          rank: 1,
          participants: [makeParticipant({ accountId: 'account.other', name: 'OtherFriend' })],
        }),
        makeRoster({
          rosterId: 'roster-focus',
          rank: 2,
          won: false,
          participants: [
            makeParticipant({ accountId: 'account.untracked', name: 'GuestBob', damageDealt: 420 }),
            makeParticipant({ accountId: 'account.alice', name: 'Alice', damageDealt: 280 }),
          ],
        }),
      ],
    });

    // Pre-mark as baselined
    h.matchStore.baselineMatches(['match-force-old']);
    h.mocks.fetchMatch.mockResolvedValue(oldTdmMatch);

    // Normal call skips because old/mode
    const normalRes = await h.processor.processMatch('match-force-old', 'steam');
    expect(normalRes.pushedRosters).toBe(0);
    expect(h.mocks.sendChannelImage).not.toHaveBeenCalled();

    // Force call with untracked focusAccountId selects ONLY roster-focus, keeps Alice tracked with displayName
    const forceRes = await h.processor.processMatch('match-force-old', 'steam', {
      force: true,
      focusAccountId: 'account.untracked',
    });
    expect(forceRes).toEqual({
      matchId: 'match-force-old',
      pushedRosters: 1,
      failedRosters: 0,
    });
    expect(h.mocks.render).toHaveBeenCalledTimes(1);
    expect(h.mocks.sendChannelImage).toHaveBeenCalledTimes(1);

    const vm = h.mocks.render.mock.calls[0]![0];
    expect(vm.rank).toBe(2);
    expect(vm.members.map((m) => m.accountId)).toEqual(['account.alice', 'account.untracked']);
    expect(vm.members[0]).toMatchObject({
      isTracked: true,
      displayName: '阿丽',
      isMvp: false,
    });
    expect(vm.members[1]).toMatchObject({
      isTracked: false,
      isMvp: true,
    });

    // Deduplication store was NOT altered (still 0 pushedCount, no roster-focus row added)
    expect(h.matchStore.getStats().pushedCount).toBe(0);

    // Also works when a roster is already 'pushed'
    h.matchStore.markPushed('match-already-pushed', 'roster-p1');
    h.mocks.fetchMatch.mockResolvedValueOnce(
      makeMatchDetail({
        matchId: 'match-already-pushed',
        telemetryUrl: null,
        rosters: [
          makeRoster({
            rosterId: 'roster-p1',
            participants: [makeParticipant({ accountId: 'account.alice', name: 'Alice' })],
          }),
        ],
      }),
    );
    const resendRes = await h.processor.processMatch('match-already-pushed', 'steam', {
      force: true,
      focusAccountId: 'account.alice',
    });
    expect(resendRes).toEqual({
      matchId: 'match-already-pushed',
      pushedRosters: 1,
      failedRosters: 0,
    });
    expect(h.mocks.sendChannelImage).toHaveBeenCalledTimes(2);

    // focusAccountId not present in any roster returns no_matching_roster
    const missingRes = await h.processor.processMatch('match-force-old', 'steam', {
      force: true,
      focusAccountId: 'account.nobody',
    });
    expect(missingRes).toEqual({
      matchId: 'match-force-old',
      pushedRosters: 0,
      skippedReason: 'no_matching_roster',
      failedRosters: 0,
    });
  });

  it('retries failed sendChannelImage attempts up to 3 times, recovers on retry, and stops retrying after 3 failures', async () => {
    const h = createHarness();
    h.rosterStore.upsertPlayer({ accountId: 'account.alice', pubgName: 'Alice', platform: 'steam' });

    const recoverableMatch = makeMatchDetail({
      matchId: 'match-retry-ok',
      telemetryUrl: null,
      rosters: [
        makeRoster({
          rosterId: 'roster-retry-1',
          participants: [makeParticipant({ accountId: 'account.alice', name: 'Alice' })],
        }),
      ],
    });

    h.mocks.fetchPlayersByIds.mockResolvedValue([
      { accountId: 'account.alice', name: 'Alice', platform: 'steam', matchIds: ['match-retry-ok'] },
    ]);
    h.mocks.fetchMatch.mockResolvedValue(recoverableMatch);

    // Attempt 1 fails -> retry_pending -> isMatchFullyDone is false
    h.mocks.sendChannelImage.mockRejectedValueOnce(new Error('KOOK 502 temporary outage'));
    const poll1 = await h.poller.pollOnce();
    expect(poll1).toEqual({ polledPlayers: 1, candidateMatches: 1, pushedReports: 0 });
    expect(h.matchStore.isMatchFullyDone('match-retry-ok')).toBe(false);

    // Attempt 2 succeeds -> pushed -> isMatchFullyDone is true
    h.mocks.sendChannelImage.mockResolvedValueOnce({ msgId: 'msg-ok' });
    const poll2 = await h.poller.pollOnce();
    expect(poll2).toEqual({ polledPlayers: 1, candidateMatches: 1, pushedReports: 1 });
    expect(h.matchStore.isMatchFullyDone('match-retry-ok')).toBe(true);

    // Attempt 3 sees done -> skips
    const poll3 = await h.poller.pollOnce();
    expect(poll3).toEqual({ polledPlayers: 1, candidateMatches: 0, pushedReports: 0 });

    // Now test terminal failure after 3 consecutive errors
    const permanentFailMatch = makeMatchDetail({
      matchId: 'match-retry-exhausted',
      telemetryUrl: null,
      rosters: [
        makeRoster({
          rosterId: 'roster-fail-1',
          participants: [makeParticipant({ accountId: 'account.alice', name: 'Alice' })],
        }),
      ],
    });
    h.mocks.fetchPlayersByIds.mockResolvedValue([
      {
        accountId: 'account.alice',
        name: 'Alice',
        platform: 'steam',
        matchIds: ['match-retry-exhausted'],
      },
    ]);
    h.mocks.fetchMatch.mockClear();
    h.mocks.fetchMatch.mockResolvedValue(permanentFailMatch);
    h.mocks.sendChannelImage.mockRejectedValue(new Error('Persistent KOOK error'));

    await h.poller.pollOnce(); // fail #1 -> retry_pending
    expect(h.matchStore.isMatchFullyDone('match-retry-exhausted')).toBe(false);
    await h.poller.pollOnce(); // fail #2 -> retry_pending
    expect(h.matchStore.isMatchFullyDone('match-retry-exhausted')).toBe(false);
    await h.poller.pollOnce(); // fail #3 -> failed (terminal)
    expect(h.matchStore.isMatchFullyDone('match-retry-exhausted')).toBe(true);
    expect(h.mocks.fetchMatch).toHaveBeenCalledTimes(3);

    // Poll #4 must NOT retry anymore
    const poll4 = await h.poller.pollOnce();
    expect(poll4).toEqual({ polledPlayers: 1, candidateMatches: 0, pushedReports: 0 });
    expect(h.mocks.fetchMatch).toHaveBeenCalledTimes(3);
  });

  it('persists skipped_old / skipped_mode matches, isolates per-match errors, groups players by platform, and formats midnight zh-CN time cleanly', async () => {
    // 2026-12-12T16:15:00Z => Asia/Shanghai 12-13 00:15 (tests midnight hour 00, not 24)
    const midnightNowMs = Date.parse('2026-12-12T16:20:00.000Z');
    const h = createHarness({ nowMs: () => midnightNowMs });

    h.rosterStore.upsertPlayer({ accountId: 'account.steam1', pubgName: 'SteamOne', platform: 'steam' });
    h.rosterStore.upsertPlayer({ accountId: 'account.kakao1', pubgName: 'KakaoOne', platform: 'kakao' });

    h.mocks.fetchPlayersByIds.mockImplementation(async (platform) => {
      if (platform === 'steam') {
        return [
          {
            accountId: 'account.steam1',
            name: 'SteamOne',
            platform: 'steam',
            matchIds: ['match-bad-fetch', 'match-tdm-skip', 'match-midnight-ok'],
          },
        ];
      }
      return [
        {
          accountId: 'account.kakao1',
          name: 'KakaoOne',
          platform: 'kakao',
          matchIds: [],
        },
      ];
    });

    h.mocks.fetchMatch.mockImplementation(async (_platform, matchId) => {
      if (matchId === 'match-bad-fetch') {
        throw new Error('PUBG 503 temporary');
      }
      if (matchId === 'match-tdm-skip') {
        return makeMatchDetail({
          matchId: 'match-tdm-skip',
          gameMode: 'tdm',
          matchType: 'arcade',
          createdAt: new Date(midnightNowMs - 15 * 60_000).toISOString(),
          durationSec: 600,
          telemetryUrl: null,
        });
      }
      return makeMatchDetail({
        matchId: 'match-midnight-ok',
        createdAt: '2026-12-12T15:45:00.000Z',
        durationSec: 30 * 60, // finishes at 16:15Z => 12-13 00:15 CST
        telemetryUrl: null,
        rosters: [
          makeRoster({
            rosterId: 'roster-midnight',
            participants: [makeParticipant({ accountId: 'account.steam1', name: 'SteamOne' })],
          }),
        ],
      });
    });

    const summary = await h.poller.pollOnce();
    expect(summary).toEqual({
      polledPlayers: 2,
      candidateMatches: 3,
      pushedReports: 1,
    });
    expect(h.mocks.fetchPlayersByIds).toHaveBeenCalledWith('steam', ['account.steam1'], {
      priority: 'background',
    });
    expect(h.mocks.fetchPlayersByIds).toHaveBeenCalledWith('kakao', ['account.kakao1'], {
      priority: 'background',
    });
    expect(h.matchStore.isMatchFullyDone('match-tdm-skip')).toBe(true);
    expect(h.matchStore.isMatchFullyDone('match-bad-fetch')).toBe(false);
    expect(h.matchStore.isMatchFullyDone('match-midnight-ok')).toBe(true);

    const vm = h.mocks.render.mock.calls[0]![0];
    expect(vm.finishedAtText).toBe('12-13 00:15');
  });

  it('schedules periodic polling via start() and cleanly cancels timers & awaits in-flight polls on stop()', async () => {
    vi.useFakeTimers();
    const h = createHarness({ pollIntervalSec: 30, runImmediatelyOnStart: false });
    h.rosterStore.upsertPlayer({ accountId: 'account.alice', pubgName: 'Alice', platform: 'steam' });

    const gate = createDeferred<PubgPlayerSummary[]>();
    let callCount = 0;
    h.mocks.fetchPlayersByIds.mockImplementation(() => {
      callCount += 1;
      if (callCount === 1) {
        return gate.promise;
      }
      return Promise.resolve([]);
    });

    h.poller.start();
    // Idempotent second start() must not register a duplicate timer
    h.poller.start();

    expect(callCount).toBe(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(callCount).toBe(1);

    // Call stop() while poll #1 is still in flight; stop() must wait for it
    let stopResolved = false;
    const stopPromise = h.poller.stop().then(() => {
      stopResolved = true;
    });
    await Promise.resolve();
    expect(stopResolved).toBe(false);

    gate.resolve([]);
    await stopPromise;
    expect(stopResolved).toBe(true);

    // Advancing time after stop() must NOT trigger additional polls
    await vi.advanceTimersByTimeAsync(120_000);
    expect(callCount).toBe(1);
  });

  it('retries only the failed roster in a multi-roster match without resending the already-pushed roster, and returns already_processed on direct re-calls', async () => {
    const h = createHarness();
    h.rosterStore.upsertPlayer({ accountId: 'account.alice', pubgName: 'Alice', platform: 'steam' });
    h.rosterStore.upsertPlayer({ accountId: 'account.bob', pubgName: 'Bob', platform: 'steam' });

    const match = makeMatchDetail({
      matchId: 'match-partial-retry',
      telemetryUrl: null,
      rosters: [
        makeRoster({
          rosterId: 'roster-ok',
          rank: 1,
          participants: [makeParticipant({ accountId: 'account.alice', name: 'Alice' })],
        }),
        makeRoster({
          rosterId: 'roster-flaky',
          rank: 4,
          won: false,
          participants: [makeParticipant({ accountId: 'account.bob', name: 'Bob' })],
        }),
      ],
    });

    h.mocks.fetchMatch.mockResolvedValue(match);
    h.mocks.sendChannelImage
      .mockResolvedValueOnce({ msgId: 'msg-r1' })
      .mockRejectedValueOnce(new Error('transient error on roster 2'))
      .mockResolvedValueOnce({ msgId: 'msg-r2-retry' });

    const first = await h.processor.processMatch('match-partial-retry', 'steam');
    expect(first).toEqual({
      matchId: 'match-partial-retry',
      pushedRosters: 1,
      failedRosters: 1,
    });
    expect(h.matchStore.isMatchFullyDone('match-partial-retry')).toBe(false);

    // Retry pushes ONLY roster-flaky (roster-ok is already pushed)
    const second = await h.processor.processMatch('match-partial-retry', 'steam');
    expect(second).toEqual({
      matchId: 'match-partial-retry',
      pushedRosters: 1,
      failedRosters: 0,
    });
    expect(h.mocks.render).toHaveBeenCalledTimes(3);
    expect(h.mocks.render.mock.calls[2]![0].rank).toBe(4);
    expect(h.matchStore.isMatchFullyDone('match-partial-retry')).toBe(true);

    // Direct call after both rosters pushed returns already_processed
    const third = await h.processor.processMatch('match-partial-retry', 'steam');
    expect(third).toEqual({
      matchId: 'match-partial-retry',
      pushedRosters: 0,
      skippedReason: 'already_processed',
      failedRosters: 0,
    });
  });

  it('degrades cleanly on mid-stream telemetry I/O error and handles immediate start() safely even when polling throws', async () => {
    const h = createHarness({ pollIntervalSec: 60, runImmediatelyOnStart: true });
    h.rosterStore.upsertPlayer({ accountId: 'account.alice', pubgName: 'Alice', platform: 'steam' });

    // Mid-stream I/O error on telemetry stream
    const failingStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('[{"_T":"LogMatchStart"}'));
      },
      pull(controller) {
        controller.error(new Error('ECONNRESET mid-stream'));
      },
    });
    h.mocks.fetchMatch.mockResolvedValueOnce(
      makeMatchDetail({
        matchId: 'match-stream-reset',
        rosters: [
          makeRoster({
            rosterId: 'roster-sr',
            participants: [makeParticipant({ accountId: 'account.alice', name: 'Alice' })],
          }),
        ],
      }),
    );
    h.mocks.openTelemetryStream.mockResolvedValueOnce(failingStream);

    const res = await h.processor.processMatch('match-stream-reset', 'steam');
    expect(res).toEqual({ matchId: 'match-stream-reset', pushedRosters: 1, failedRosters: 0 });
    expect(h.mocks.render.mock.calls[0]![0].telemetryDegraded).toBe(true);

    // start() with runImmediatelyOnStart: true and failing fetchPlayersByIds produces zero unhandled rejections
    h.mocks.fetchPlayersByIds.mockRejectedValueOnce(new Error('PUBG API down'));
    h.poller.start();
    await h.poller.stop();
    expect(h.mocks.fetchPlayersByIds).toHaveBeenCalledTimes(1);
    expect(h.logger.error).toHaveBeenCalled();
  });

  it('handles empty active roster cleanly and accepts pino logger and real AppConfig/client types without casts', async () => {
    const { rosterStore, matchStore } = createStores();
    const pinoLogger = pino({ level: 'silent' });

    const sampleAppConfig: AppConfig = {
      kookBotToken: 'token',
      kookChannelId: 'channel-1',
      pubgApiKey: 'key',
      pubgPlatform: 'steam',
      interactionMode: 'push_only',
      adviceMode: 'rules',
      pollIntervalSec: 120,
      pollSchedule: [],
      pollScheduleFilePath: './data/poll-schedule.json',
      pollActiveIdleMinutes: 16,
      maxMatchAgeMinutes: 60,
      includeIbr: true,
      includeArcade: false,
      includeCustom: false,
      adminKookIds: [],
      dbPath: ':memory:',
      playersFilePath: './data/players.json',
      seedPlayers: [],
      browserIdleTimeoutSec: 60,
      timezone: 'Asia/Shanghai',
      logLevel: 'silent',
      startupNotifyEnabled: true,
      dailySummaryEnabled: true,
      updateCheckEnabled: true,
      updateCheckRepo: 'Lord2333/KookPUBGBot',
      updateCheckBranch: 'main',
      updateCheckIntervalHours: 6,
      channelsFilePath: './data/channels.json',
      configMasterKey: null,
      superAdminKookIds: [],
      selfServeOnboardingEnabled: false,
      selfServeOnboardingExplicit: false,
      inviteCodeRequired: false,
      llmAllowPrivateUrl: undefined,
      dynamicAllowDefaultPubgKey: false,
      dynamicAllowDefaultLlm: false,
      maxActiveChannels: 8,
      minPollIntervalSec: 30,
      telemetryConcurrency: 1,
      renderTimeoutMs: 20_000,
      renderMaxQueueSize: 50,
      browserMaxRendersBeforeRecycle: 50,
      systemNotifyChannelId: 'channel-1',
    };

    const pubgClientStub: Pick<
      PubgClient,
      'fetchMatch' | 'openTelemetryStream' | 'fetchPlayersByIds'
    > = {
      fetchMatch: vi.fn(),
      openTelemetryStream: vi.fn(),
      fetchPlayersByIds: vi.fn(async () => []),
    };
    const rendererStub: Pick<PlaywrightCardRenderer, 'render'> = {
      render: vi.fn(async () => Buffer.from('png')),
    };
    const kookStub: Pick<KookRestClient, 'uploadAsset' | 'sendChannelImage'> = {
      uploadAsset: vi.fn(async () => 'https://img.kookapp.cn/a.png'),
      sendChannelImage: vi.fn(async () => ({ msgId: 'm1' })),
    };

    const processor = new MatchProcessor({
      rosterStore,
      matchStore,
      pubgClient: pubgClientStub,
      adviceProvider: new RuleBasedAdviceProvider(),
      cardRenderer: rendererStub,
      kookClient: kookStub,
      config: {
        ...sampleAppConfig,
        kookChannelId: sampleAppConfig.kookChannelId!,
      },
      logger: pinoLogger,
      nowMs: () => BASE_NOW_MS,
    });

    const poller = new MatchPoller({
      rosterStore,
      matchStore,
      pubgClient: pubgClientStub,
      matchProcessor: processor,
      pollIntervalSec: sampleAppConfig.pollIntervalSec,
      logger: pinoLogger,
      nowMs: () => BASE_NOW_MS,
      runImmediatelyOnStart: false,
    });
    activePollers.push(poller);

    expect(poller.bootstrapPlayerMatches(['  m-1  ', '', '   '])).toBe(1);
    const result = await poller.pollOnce();
    expect(result).toEqual({ polledPlayers: 0, candidateMatches: 0, pushedReports: 0 });
    expect(pubgClientStub.fetchPlayersByIds).not.toHaveBeenCalled();
    expect(matchStore.getStats().lastPollAt).toBe(new Date(BASE_NOW_MS).toISOString());
  });

  it('keeps the polling timer ref\'d while running so push_only mode stays alive, and clears it cleanly on stop()', async () => {
    const h = createHarness({ pollIntervalSec: 60, runImmediatelyOnStart: false });
    const capturedTimers: ReturnType<typeof setTimeout>[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;

    const setTimeoutSpy = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation(((...args: Parameters<typeof setTimeout>) => {
        const handle = realSetTimeout(...args);
        capturedTimers.push(handle);
        return handle;
      }) as typeof setTimeout);
    const clearTimeoutSpy = vi
      .spyOn(globalThis, 'clearTimeout')
      .mockImplementation((handle) => realClearTimeout(handle));

    try {
      h.poller.start();

      expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
      expect(capturedTimers).toHaveLength(1);
      const timer = capturedTimers[0]!;
      expect(timer.hasRef()).toBe(true);

      await h.poller.stop();
      expect(clearTimeoutSpy).toHaveBeenCalledWith(timer);
    } finally {
      for (const timer of capturedTimers) {
        realClearTimeout(timer);
      }
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    }
  });

  it('does not set or overwrite lastPollAt when all platform player lookups fail in a poll cycle', async () => {
    let now = BASE_NOW_MS;
    const h = createHarness({ nowMs: () => now });
    h.rosterStore.upsertPlayer({ accountId: 'account.alice', pubgName: 'Alice', platform: 'steam' });

    // Initial poll fails completely -> lastPollAt remains null
    h.mocks.fetchPlayersByIds.mockRejectedValueOnce(new Error('PUBG 503 outage'));
    const failedFirst = await h.poller.pollOnce();
    expect(failedFirst).toEqual({ polledPlayers: 0, candidateMatches: 0, pushedReports: 0 });
    expect(h.matchStore.getStats().lastPollAt).toBeNull();

    // Next poll succeeds -> records lastPollAt at T1
    now = BASE_NOW_MS + 60_000;
    h.mocks.fetchPlayersByIds.mockResolvedValueOnce([
      { accountId: 'account.alice', name: 'Alice', platform: 'steam', matchIds: [] },
    ]);
    await h.poller.pollOnce();
    const t1Iso = new Date(now).toISOString();
    expect(h.matchStore.getStats().lastPollAt).toBe(t1Iso);

    // Subsequent poll fails completely at T2 -> must NOT overwrite T1
    now = BASE_NOW_MS + 120_000;
    h.mocks.fetchPlayersByIds.mockRejectedValueOnce(new Error('PUBG timeout'));
    const failedLater = await h.poller.pollOnce();
    expect(failedLater).toEqual({ polledPlayers: 0, candidateMatches: 0, pushedReports: 0 });
    expect(h.matchStore.getStats().lastPollAt).toBe(t1Iso);
  });

  it('processes multiple rapid IBR matches discovered in a single poll cycle in chronological order (older match first)', async () => {
    const h = createHarness({
      config: { includeIbr: true, includeArcade: false, includeCustom: false },
    });
    h.rosterStore.upsertPlayer({ accountId: 'account.alice', pubgName: 'Alice', platform: 'steam' });

    // PUBG /players returns newest match first: [newer-1955, older-1952]
    h.mocks.fetchPlayersByIds.mockResolvedValueOnce([
      {
        accountId: 'account.alice',
        name: 'Alice',
        platform: 'steam',
        matchIds: ['match-ibr-1955', 'match-ibr-1952'],
      },
    ]);

    const pushedOrder: string[] = [];
    h.mocks.fetchMatch.mockImplementation(async (_platform, matchId) =>
      makeMatchDetail({
        matchId,
        gameMode: 'ibr',
        matchType: 'event',
        mapName: matchId === 'match-ibr-1952' ? 'DihorOtok_Main' : 'Kiki_Main',
        durationSec: 420,
        createdAt: new Date(
          BASE_NOW_MS - (matchId === 'match-ibr-1952' ? 15 : 10) * 60_000,
        ).toISOString(),
        telemetryUrl: null,
        rosters: [
          makeRoster({
            rosterId: `roster-${matchId}`,
            rank: 5,
            participants: [
              makeParticipant({
                accountId: 'account.alice',
                name: 'Alice',
                survivalTimeSec: matchId === 'match-ibr-1952' ? 42 : 97,
              }),
            ],
          }),
        ],
      }),
    );

    h.mocks.render.mockImplementation(async (vm) => {
      pushedOrder.push(vm.matchId);
      return Buffer.from(`png-${vm.matchId}`);
    });

    const pollRes = await h.poller.pollOnce();
    expect(pollRes).toEqual({ polledPlayers: 1, candidateMatches: 2, pushedReports: 2 });
    expect(pushedOrder).toEqual(['match-ibr-1952', 'match-ibr-1955']);
  });

  it('follows dynamic cron poll schedule, wakes up right on slot transitions, boosts to 2 min after a completed match, and reverts after 26 idle minutes', async () => {
    vi.useFakeTimers();
    // Saturday 2026-12-12 13:20 CST (morning 30m slot, 10m before weekend afternoon 13:30 10m slot)
    const startMs = Date.parse('2026-12-12T13:20:00+08:00');
    vi.setSystemTime(startMs);

    const schedule = [
      { cron: '0 1 * * *', intervalSec: 3600 },
      { cron: '0 8 * * *', intervalSec: 1800 },
      { cron: '30 13 * * 1-5', intervalSec: 1800 },
      { cron: '30 13 * * 0,6', intervalSec: 600 },
      { cron: '0 18 * * *', intervalSec: 300 },
    ];

    const h = createHarness({
      nowMs: () => Date.now(),
      pollIntervalSec: 120,
      pollSchedule: schedule,
      timezone: 'Asia/Shanghai',
      runImmediatelyOnStart: false,
    });
    h.rosterStore.upsertPlayer({ accountId: 'account.alice', pubgName: 'Alice', platform: 'steam' });

    expect(h.poller.getScheduleStatus()).toMatchObject({
      mode: 'scheduled',
      currentIntervalSec: 1800,
      activeIdleMinutes: 26,
      activeCron: '0 8 * * *',
    });

    // At 13:30 (boundary wakeup after 10 min, not 30 min!), return a completed match
    h.mocks.fetchPlayersByIds.mockImplementation(async () => {
      const now = Date.now();
      if (now === Date.parse('2026-12-12T13:30:00+08:00')) {
        return [
          {
            accountId: 'account.alice',
            name: 'Alice',
            platform: 'steam',
            matchIds: ['match-boost-1'],
          },
        ];
      }
      return [{ accountId: 'account.alice', name: 'Alice', platform: 'steam', matchIds: [] }];
    });

    h.mocks.fetchMatch.mockImplementation(async (_platform, matchId) =>
      makeMatchDetail({
        matchId,
        createdAt: new Date(Date.now() - 25 * 60_000).toISOString(),
        durationSec: 20 * 60,
        telemetryUrl: null,
        rosters: [
          makeRoster({
            rosterId: `roster-${matchId}`,
            rank: 3,
            participants: [makeParticipant({ accountId: 'account.alice', name: 'Alice' })],
          }),
        ],
      }),
    );

    h.poller.start();

    // Advance 9m59s -> should NOT have polled yet
    await vi.advanceTimersByTimeAsync(10 * 60_000 - 1_000);
    expect(h.mocks.fetchPlayersByIds).toHaveBeenCalledTimes(0);

    // Advance 1s to 13:30:00 -> boundary wakeup fires and detects match-boost-1!
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.mocks.fetchPlayersByIds).toHaveBeenCalledTimes(1);
    expect(h.mocks.sendChannelImage).toHaveBeenCalledTimes(1);
    expect(h.poller.getScheduleStatus()).toMatchObject({
      mode: 'active_boost',
      currentIntervalSec: 120,
      scheduledIntervalSec: 600,
      activeCron: '30 13 * * 0,6',
    });

    // During the next 26 minutes (13:32..13:56), fast polling runs every 2 minutes (13 polls)
    for (let step = 1; step <= 13; step += 1) {
      await vi.advanceTimersByTimeAsync(120_000);
      expect(h.mocks.fetchPlayersByIds).toHaveBeenCalledTimes(1 + step);
    }

    // At 13:56 (26 min elapsed with no new match), boost expires -> reverts to 10-min weekend slot!
    expect(h.poller.getScheduleStatus()).toMatchObject({
      mode: 'scheduled',
      currentIntervalSec: 600,
      activeCron: '30 13 * * 0,6',
    });

    // Advancing 9 minutes (to 14:05) must NOT poll yet
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(h.mocks.fetchPlayersByIds).toHaveBeenCalledTimes(14);

    // Advancing 1 more minute (to 14:06, 10 min after 13:56) triggers the scheduled poll
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.mocks.fetchPlayersByIds).toHaveBeenCalledTimes(15);

    await h.poller.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('manually switches from slow schedule to 2-min fast polling immediately via activateFastPolling() (!pubg start), refreshes window on repeat, and reverts after 26 idle minutes', async () => {
    vi.useFakeTimers();
    // Monday 2026-12-14 02:00 CST (60m late-night slot)
    const startMs = Date.parse('2026-12-14T02:00:00+08:00');
    vi.setSystemTime(startMs);

    const h = createHarness({
      nowMs: () => Date.now(),
      pollIntervalSec: 120,
      pollSchedule: [
        { cron: '0 1 * * *', intervalSec: 3600 },
        { cron: '0 8 * * *', intervalSec: 1800 },
      ],
      timezone: 'Asia/Shanghai',
      runImmediatelyOnStart: false,
    });
    h.rosterStore.upsertPlayer({ accountId: 'account.alice', pubgName: 'Alice', platform: 'steam' });
    h.mocks.fetchPlayersByIds.mockResolvedValue([
      { accountId: 'account.alice', name: 'Alice', platform: 'steam', matchIds: [] },
    ]);

    h.poller.start();
    // 5 minutes pass inside the 60m sleep; no poll yet
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(h.mocks.fetchPlayersByIds).toHaveBeenCalledTimes(0);

    // User runs !pubg start -> immediately reschedules sleep timer from 55m down to 2m!
    const firstActivation = h.poller.activateFastPolling();
    expect(firstActivation.activated).toBe(true);
    expect(firstActivation.alreadyActive).toBe(false);
    expect(firstActivation.rescheduled).toBe(true);
    expect(firstActivation.status).toMatchObject({
      mode: 'active_boost',
      currentIntervalSec: 120,
      scheduledIntervalSec: 3600,
      activeIdleMinutes: 26,
    });

    // After 2 minutes (02:07), fast poll fires!
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.mocks.fetchPlayersByIds).toHaveBeenCalledTimes(1);

    // Calling activateFastPolling again refreshes the 26-minute window
    const repeatActivation = h.poller.activateFastPolling();
    expect(repeatActivation.activated).toBe(true);
    expect(repeatActivation.alreadyActive).toBe(true);

    // 13 fast polls over the refreshed 26-minute window (02:09..02:33)
    for (let step = 1; step <= 13; step += 1) {
      await vi.advanceTimersByTimeAsync(120_000);
      expect(h.mocks.fetchPlayersByIds).toHaveBeenCalledTimes(1 + step);
    }

    // At 02:33 (26 min idle since 02:07), automatically reverts to 60-minute night schedule!
    expect(h.poller.getScheduleStatus()).toMatchObject({
      mode: 'scheduled',
      currentIntervalSec: 3600,
      activeCron: '0 1 * * *',
    });

    await h.poller.stop();
    expect(vi.getTimerCount()).toBe(0);

    // Fixed-interval poller (no schedule) reports activated: false
    const fixed = createHarness({ pollIntervalSec: 120, runImmediatelyOnStart: false });
    expect(fixed.poller.activateFastPolling().activated).toBe(false);
  });

  it('does not trigger active fast-poll boost when discovered candidate matches are skipped as old or unsupported mode', async () => {
    vi.useFakeTimers();
    const startMs = Date.parse('2026-12-14T10:00:00+08:00');
    vi.setSystemTime(startMs);

    const h = createHarness({
      nowMs: () => Date.now(),
      pollIntervalSec: 120,
      pollSchedule: [{ cron: '0 8 * * *', intervalSec: 1800 }],
      timezone: 'Asia/Shanghai',
      activeIdleMinutes: 26,
      runImmediatelyOnStart: false,
    });
    h.rosterStore.upsertPlayer({ accountId: 'account.alice', pubgName: 'Alice', platform: 'steam' });

    h.mocks.fetchPlayersByIds.mockResolvedValueOnce([
      {
        accountId: 'account.alice',
        name: 'Alice',
        platform: 'steam',
        matchIds: ['match-too-old'],
      },
    ]);
    h.mocks.fetchMatch.mockResolvedValueOnce(
      makeMatchDetail({
        matchId: 'match-too-old',
        createdAt: new Date(startMs - 180 * 60_000).toISOString(),
        durationSec: 1200,
      }),
    );

    await h.poller.pollOnce();
    expect(h.poller.getScheduleStatus().mode).toBe('scheduled');
    expect(h.poller.getScheduleStatus().currentIntervalSec).toBe(1800);
  });

  it('persists tracked player stats to dailyStatsStore on push and triggers onSessionIdle after 26 min idle in both fixed and scheduled modes (never after matchless !pubg start)', async () => {
    vi.useFakeTimers();
    const startMs = Date.parse('2026-12-15T20:00:00+08:00');
    vi.setSystemTime(startMs);

    // 1. Fixed polling mode (no POLL_SCHEDULE): match completes -> recorded to dailyStatsStore -> 26 min idle fires onSessionIdle once
    const onSessionIdleFixed = vi.fn(async (_refMs: number) => {});
    const fixed = createHarness({
      nowMs: () => Date.now(),
      pollIntervalSec: 120,
      activeIdleMinutes: 26,
      onSessionIdle: onSessionIdleFixed,
      runImmediatelyOnStart: false,
    });
    fixed.rosterStore.upsertPlayer({
      accountId: 'account.alice',
      pubgName: 'Alice',
      displayName: '阿丽',
      platform: 'steam',
    });

    fixed.mocks.fetchPlayersByIds.mockResolvedValueOnce([
      { accountId: 'account.alice', name: 'Alice', platform: 'steam', matchIds: ['match-daily-1'] },
    ]);
    fixed.mocks.fetchMatch.mockResolvedValueOnce(
      makeMatchDetail({
        matchId: 'match-daily-1',
        createdAt: new Date(startMs - 25 * 60_000).toISOString(),
        durationSec: 1320,
        rosters: [
          makeRoster({
            rosterId: 'r-1',
            rank: 1,
            participants: [
              makeParticipant({
                accountId: 'account.alice',
                name: 'Alice',
                kills: 5,
                assists: 2,
                damageDealt: 640,
                heals: 4,
                boosts: 5,
                deathType: 'alive',
              }),
              makeParticipant({
                accountId: 'account.random',
                name: 'RandomMate',
                kills: 1,
                damageDealt: 100,
              }),
            ],
          }),
        ],
      }),
    );

    await fixed.poller.pollOnce();

    // Only tracked member Alice is stored in dailyStatsStore
    const stored = fixed.dailyStatsStore.listByGamingDate('2026-12-15');
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      matchId: 'match-daily-1',
      accountId: 'account.alice',
      displayName: '阿丽',
      won: true,
      deaths: 0,
      kills: 5,
      assists: 2,
      damageDealt: 640,
      heals: 4,
      boosts: 5,
    });

    // Advance 24 minutes -> still within 26 min idle window, should NOT trigger yet
    fixed.mocks.fetchPlayersByIds.mockResolvedValue([
      { accountId: 'account.alice', name: 'Alice', platform: 'steam', matchIds: ['match-daily-1'] },
    ]);
    vi.setSystemTime(startMs + 24 * 60_000);
    await fixed.poller.pollOnce();
    expect(onSessionIdleFixed).not.toHaveBeenCalled();

    // Advance to 26 minutes -> triggers onSessionIdle once with referenceMatchMs === startMs
    vi.setSystemTime(startMs + 26 * 60_000);
    await fixed.poller.pollOnce();
    expect(onSessionIdleFixed).toHaveBeenCalledTimes(1);
    expect(onSessionIdleFixed).toHaveBeenCalledWith(startMs);

    // Further idle polls do NOT fire again
    vi.setSystemTime(startMs + 52 * 60_000);
    await fixed.poller.pollOnce();
    expect(onSessionIdleFixed).toHaveBeenCalledTimes(1);

    // 2. Scheduled mode: manual !pubg start with ZERO matches played must NOT trigger onSessionIdle
    const onSessionIdleScheduled = vi.fn(async (_refMs: number) => {});
    const scheduled = createHarness({
      nowMs: () => Date.now(),
      pollIntervalSec: 120,
      pollSchedule: [{ cron: '0 18 * * *', intervalSec: 300 }],
      timezone: 'Asia/Shanghai',
      activeIdleMinutes: 26,
      onSessionIdle: onSessionIdleScheduled,
      runImmediatelyOnStart: false,
    });
    scheduled.rosterStore.upsertPlayer({
      accountId: 'account.alice',
      pubgName: 'Alice',
      platform: 'steam',
    });
    scheduled.mocks.fetchPlayersByIds.mockResolvedValue([
      { accountId: 'account.alice', name: 'Alice', platform: 'steam', matchIds: [] },
    ]);

    scheduled.poller.activateFastPolling();
    vi.setSystemTime(Date.now() + 26 * 60_000);
    await scheduled.poller.pollOnce();
    expect(onSessionIdleScheduled).not.toHaveBeenCalled();
  });

  it('wraps TelemetrySemaphore.run() inside PubgReadCache.getOrExtractTelemetry() so cache hits and Single-Flight waiters consume zero slots and degraded telemetry is never cached (RF-3 & RF-7)', async () => {
    const db = openDatabase(':memory:');
    openDbs.push(db);
    const matchCache = new PubgReadCache({ nowMs: () => BASE_NOW_MS });
    const semaphore = new TelemetrySemaphore(1);
    const semaphoreRunSpy = vi.spyOn(semaphore, 'run');

    const streamGate = createDeferred<ReadableStream<Uint8Array>>();
    const fetchMatch = vi.fn(async () =>
      makeMatchDetail({
        matchId: 'match-cache-nest',
        rosters: [
          makeRoster({
            rosterId: 'roster-shared',
            participants: [makeParticipant({ accountId: 'account.alice', name: 'Alice' })],
          }),
        ],
      }),
    );
    let telemetryCalls = 0;
    const openTelemetryStream = vi.fn(async () => {
      telemetryCalls += 1;
      if (telemetryCalls === 1) {
        return streamGate.promise;
      }
      return makeGzipTelemetryStream([]);
    });
    const render = vi.fn(async (_vm: MatchReportViewModel, _opts?: RenderJobOptions) =>
      Buffer.from('png'),
    );
    const kookClient = {
      uploadAsset: vi.fn(async () => 'https://img.kookapp.cn/a.png'),
      sendChannelImage: vi.fn(async () => ({ msgId: 'm1' })),
    };

    const mkProcessor = (channelId: string, alias: string) => {
      const rosterStore = new RosterStore(db, channelId);
      rosterStore.upsertPlayer({
        accountId: 'account.alice',
        pubgName: 'Alice',
        platform: 'steam',
        displayName: alias,
      });
      return new MatchProcessor({
        rosterStore,
        matchStore: new MatchStore(db, channelId, () => BASE_NOW_MS),
        dailyStatsStore: new DailyStatsStore(db, channelId),
        pubgClient: { fetchMatch, openTelemetryStream },
        matchCache,
        telemetrySemaphore: semaphore,
        adviceProvider: new RuleBasedAdviceProvider(),
        cardRenderer: { render },
        kookClient,
        config: {
          kookChannelId: channelId,
          includeArcade: false,
          includeCustom: false,
          maxMatchAgeMinutes: 60,
          timezone: 'Asia/Shanghai',
        },
        logger: createSilentLogger(),
        nowMs: () => BASE_NOW_MS,
      });
    };

    const procA = mkProcessor('ch-a', '阿丽');
    const procB = mkProcessor('ch-b', '小丽');

    const pA = procA.processMatch('match-cache-nest', 'steam');
    const pB = procB.processMatch('match-cache-nest', 'steam');

    // Allow microtasks to reach telemetry extraction
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    // Both channels coalesced into 1 Single-Flight call => semaphore.run entered only ONCE
    expect(semaphoreRunSpy).toHaveBeenCalledTimes(1);
    expect(fetchMatch).toHaveBeenCalledTimes(1);
    expect(openTelemetryStream).toHaveBeenCalledTimes(1);

    // Resolve with corrupt stream -> degraded result must NOT be cached
    streamGate.resolve(makeRawStream('{bad-json'));
    const [resA, resB] = await Promise.all([pA, pB]);
    expect(resA.pushedRosters).toBe(1);
    expect(resB.pushedRosters).toBe(1);
    expect(render.mock.calls[0]![0].telemetryDegraded).toBe(true);
    expect(render.mock.calls[1]![0].telemetryDegraded).toBe(true);
    expect(matchCache.getStats().telemetrySize).toBe(0);

    // Next forced call retries telemetry extraction, succeeds, and caches it
    const procC = mkProcessor('ch-c', '丽姐');
    await procC.processMatch('match-cache-nest', 'steam', { force: true });
    expect(openTelemetryStream).toHaveBeenCalledTimes(2);
    expect(semaphoreRunSpy).toHaveBeenCalledTimes(2);
    expect(matchCache.getStats().telemetrySize).toBe(1);

    // Subsequent call hits L2 cache => ZERO additional semaphore slots consumed!
    await procC.processMatch('match-cache-nest', 'steam', { force: true });
    expect(openTelemetryStream).toHaveBeenCalledTimes(2);
    expect(semaphoreRunSpy).toHaveBeenCalledTimes(2);
    expect(render).toHaveBeenNthCalledWith(4, expect.any(Object), {
      priority: 'high',
      channelId: 'ch-c',
    });
    expect(render).toHaveBeenNthCalledWith(1, expect.any(Object), {
      priority: 'normal',
      channelId: expect.stringMatching(/^ch-[ab]$/),
    });
  });

  it('catches unexpected adviceProvider errors, emits empty advices, and reports KOOK push success/error callbacks', async () => {
    const { rosterStore, matchStore } = createStores();
    rosterStore.upsertPlayer({ accountId: 'account.alice', pubgName: 'Alice', platform: 'steam' });
    const logger = createSilentLogger();
    const onKookPushSuccess = vi.fn();
    const onKookPushError = vi.fn();
    const render = vi.fn(async (_vm: MatchReportViewModel, _opts?: RenderJobOptions) =>
      Buffer.from('png'),
    );
    const sendChannelImage = vi
      .fn<() => Promise<{ msgId: string }>>()
      .mockRejectedValueOnce(new Error('KOOK 500'))
      .mockResolvedValueOnce({ msgId: 'msg-ok' });

    const processor = new MatchProcessor({
      rosterStore,
      matchStore,
      pubgClient: {
        fetchMatch: vi.fn(async () => makeMatchDetail({ matchId: 'match-adv-err', telemetryUrl: null })),
        openTelemetryStream: vi.fn(),
      },
      adviceProvider: {
        name: 'broken-custom',
        generate: vi.fn(async () => {
          throw new Error('custom advice crash Bearer secret_token_123');
        }),
      },
      cardRenderer: { render },
      kookClient: {
        uploadAsset: vi.fn(async () => 'https://img.kookapp.cn/a.png'),
        sendChannelImage,
      },
      onKookPushSuccess,
      onKookPushError,
      config: {
        kookChannelId: 'channel-999',
        includeArcade: false,
        includeCustom: false,
        maxMatchAgeMinutes: 60,
        timezone: 'Asia/Shanghai',
      },
      logger,
      nowMs: () => BASE_NOW_MS,
    });

    const first = await processor.processMatch('match-adv-err', 'steam', { force: true });
    expect(first.failedRosters).toBe(1);
    expect(render.mock.calls[0]![0].advices).toEqual([]);
    expect(logger.warn).toHaveBeenCalled();
    expect(onKookPushError).toHaveBeenCalledTimes(1);
    expect(onKookPushSuccess).not.toHaveBeenCalled();

    const second = await processor.processMatch('match-adv-err', 'steam', { force: true });
    expect(second.pushedRosters).toBe(1);
    expect(onKookPushSuccess).toHaveBeenCalledTimes(1);
  });

  it('applies exponential 15m->30m->60m auth cooldown on 401/403, honors beforePollSync & initialJitterMs, and resets immediately on resetAuthCooldown()', async () => {
    vi.useFakeTimers();
    let now = BASE_NOW_MS;
    const { rosterStore, matchStore } = createStores(() => now);
    rosterStore.upsertPlayer({ accountId: 'account.alice', pubgName: 'Alice', platform: 'steam' });

    const onAuthError = vi.fn();
    const onAuthRecovered = vi.fn();
    const beforePollSync = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error('sync retry'));
    const fetchPlayersByIds = vi
      .fn<() => Promise<PubgPlayerSummary[]>>()
      .mockRejectedValueOnce(new PubgApiError('Unauthorized', 401, 'https://api.pubg.com'))
      .mockRejectedValueOnce(new PubgApiError('Forbidden', 403, 'https://api.pubg.com'))
      .mockRejectedValueOnce(new PubgApiError('Unauthorized', 401, 'https://api.pubg.com'))
      .mockResolvedValueOnce([]);

    const poller = new MatchPoller({
      rosterStore,
      matchStore,
      pubgClient: { fetchPlayersByIds },
      matchProcessor: { processMatch: vi.fn() },
      pollIntervalSec: 120,
      beforePollSync,
      onAuthError,
      onAuthRecovered,
      initialJitterMs: 5_000,
      logger: createSilentLogger(),
      nowMs: () => now,
      runImmediatelyOnStart: true,
    });
    activePollers.push(poller);

    // beforePollSync failure skips poll cleanly without calling PUBG /players
    await poller.pollOnce();
    expect(beforePollSync).toHaveBeenCalledTimes(1);
    expect(fetchPlayersByIds).not.toHaveBeenCalled();

    // 1st 401 => 15m cooldown
    beforePollSync.mockResolvedValue(undefined);
    await poller.pollOnce();
    expect(onAuthError).toHaveBeenCalledTimes(1);
    expect(fetchPlayersByIds).toHaveBeenCalledTimes(1);

    now += 14 * 60_000;
    await poller.pollOnce();
    expect(fetchPlayersByIds).toHaveBeenCalledTimes(1);

    // After 15m => 2nd 403 => 30m cooldown
    now += 60_000;
    await poller.pollOnce();
    expect(onAuthError).toHaveBeenCalledTimes(2);
    expect(fetchPlayersByIds).toHaveBeenCalledTimes(2);

    now += 29 * 60_000;
    await poller.pollOnce();
    expect(fetchPlayersByIds).toHaveBeenCalledTimes(2);

    // After 30m => 3rd 401 => 60m cooldown
    now += 60_000;
    await poller.pollOnce();
    expect(onAuthError).toHaveBeenCalledTimes(3);
    expect(fetchPlayersByIds).toHaveBeenCalledTimes(3);

    now += 59 * 60_000;
    await poller.pollOnce();
    expect(fetchPlayersByIds).toHaveBeenCalledTimes(3);

    // After 60m => natural probe succeeds and triggers onAuthRecovered
    now += 60_000;
    await poller.pollOnce();
    expect(fetchPlayersByIds).toHaveBeenCalledTimes(4);
    expect(onAuthRecovered).toHaveBeenCalledTimes(1);

    // Another 401 followed by manual resetAuthCooldown() immediately clears cooldown without waiting 15m
    fetchPlayersByIds
      .mockRejectedValueOnce(new PubgApiError('Unauthorized', 401, 'https://api.pubg.com'))
      .mockResolvedValueOnce([]);
    await poller.pollOnce();
    expect(fetchPlayersByIds).toHaveBeenCalledTimes(5);
    await poller.pollOnce();
    expect(fetchPlayersByIds).toHaveBeenCalledTimes(5);
    poller.resetAuthCooldown();
    await poller.pollOnce();
    expect(fetchPlayersByIds).toHaveBeenCalledTimes(6);

    // initialJitterMs delays start poll and stop() cancels pending jitter timer cleanly
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      poller.start();
      expect(fetchPlayersByIds).toHaveBeenCalledTimes(6);
      await vi.advanceTimersByTimeAsync(2_499);
      expect(fetchPlayersByIds).toHaveBeenCalledTimes(6);
      await poller.stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      randomSpy.mockRestore();
    }
  });

  it('hits 1-day match report cache on force+focusAccountId with zero PUBG/Telemetry/LLM calls, blocks degraded writes, and heals corrupt JSON (RF-4)', async () => {
    let now = BASE_NOW_MS;
    const { db, rosterStore, matchStore, dailyStatsStore } = createStores(() => now);
    rosterStore.upsertPlayer({ accountId: 'account.alice', pubgName: 'Alice', platform: 'steam' });
    const cacheStore = new MatchReportCacheStore(db, 'channel-999', () => now);
    const logger = createSilentLogger();

    const fetchMatch = vi.fn<(platform: PubgPlatform, matchId: string) => Promise<PubgMatchDetail>>();
    const openTelemetryStream = vi.fn<(url: string) => Promise<ReadableStream<Uint8Array>>>(
      async () => makeGzipTelemetryStream([]),
    );
    const render = vi.fn<(vm: MatchReportViewModel, options?: RenderJobOptions) => Promise<Buffer>>(
      async () => Buffer.from('png'),
    );
    const uploadAsset = vi.fn(async () => 'https://img.kookapp.cn/assets/cached.png');
    const sendChannelImage = vi.fn(async () => ({ msgId: 'msg-cached' }));
    const generateAdvice = vi.fn(async () => []);
    const onKookPushSuccess = vi.fn();
    const onKookPushError = vi.fn();

    const processor = new MatchProcessor({
      rosterStore,
      matchStore,
      dailyStatsStore,
      matchReportCacheStore: cacheStore,
      matchCacheRetentionDays: 2,
      pubgClient: { fetchMatch, openTelemetryStream },
      adviceProvider: { name: 'spy-advice', generate: generateAdvice },
      cardRenderer: { render },
      kookClient: { uploadAsset, sendChannelImage },
      onKookPushSuccess,
      onKookPushError,
      config: {
        kookChannelId: 'channel-999',
        includeArcade: false,
        includeCustom: false,
        maxMatchAgeMinutes: 60,
        timezone: 'Asia/Shanghai',
      },
      logger,
      nowMs: () => now,
    });

    // 1) Normal non-degraded push writes cache with configured ttlDays=2
    fetchMatch.mockResolvedValueOnce(
      makeMatchDetail({
        matchId: 'match-cache-ok',
        rosters: [
          makeRoster({
            rosterId: 'roster-ok',
            participants: [makeParticipant({ accountId: 'account.alice', name: 'Alice' })],
          }),
        ],
      }),
    );
    const first = await processor.processMatch('match-cache-ok', 'steam');
    expect(first).toEqual({ matchId: 'match-cache-ok', pushedRosters: 1, failedRosters: 0 });
    expect(fetchMatch).toHaveBeenCalledTimes(1);
    expect(openTelemetryStream).toHaveBeenCalledTimes(1);
    expect(generateAdvice).toHaveBeenCalledTimes(1);
    expect(onKookPushSuccess).toHaveBeenCalledTimes(1);

    const cacheRow = db
      .prepare("SELECT created_at, expires_at FROM match_report_cache WHERE match_id = 'match-cache-ok'")
      .get() as { created_at: string; expires_at: string } | undefined;
    expect(cacheRow).toBeDefined();
    expect(Date.parse(cacheRow!.expires_at) - Date.parse(cacheRow!.created_at)).toBe(2 * 86_400_000);

    // 2) force + focusAccountId hits cache: 0 PUBG / Telemetry / LLM calls, high priority render, triggers onKookPushSuccess
    fetchMatch.mockClear();
    openTelemetryStream.mockClear();
    generateAdvice.mockClear();
    render.mockClear();
    onKookPushSuccess.mockClear();

    const cachedHit = await processor.processMatch('match-cache-ok', 'steam', {
      force: true,
      focusAccountId: 'account.alice',
    });
    expect(cachedHit).toEqual({ matchId: 'match-cache-ok', pushedRosters: 1, failedRosters: 0 });
    expect(fetchMatch).not.toHaveBeenCalled();
    expect(openTelemetryStream).not.toHaveBeenCalled();
    expect(generateAdvice).not.toHaveBeenCalled();
    expect(render).toHaveBeenCalledTimes(1);
    expect(render.mock.calls[0]![1]).toEqual({ priority: 'high', channelId: 'channel-999' });
    expect(onKookPushSuccess).toHaveBeenCalledTimes(1);

    // 3) Cache hit KOOK send failure triggers onKookPushError and returns failedRosters: 1
    sendChannelImage.mockRejectedValueOnce(new Error('kook 502'));
    const failedHit = await processor.processMatch('match-cache-ok', 'steam', {
      force: true,
      focusAccountId: 'account.alice',
    });
    expect(failedHit).toEqual({ matchId: 'match-cache-ok', pushedRosters: 0, failedRosters: 1 });
    expect(fetchMatch).not.toHaveBeenCalled();
    expect(onKookPushError).toHaveBeenCalledTimes(1);

    // 4) telemetryDegraded === true MUST NOT write to match_report_cache
    fetchMatch.mockResolvedValueOnce(
      makeMatchDetail({
        matchId: 'match-cache-degraded',
        telemetryUrl: null,
        rosters: [
          makeRoster({
            rosterId: 'roster-deg',
            participants: [makeParticipant({ accountId: 'account.alice', name: 'Alice' })],
          }),
        ],
      }),
    );
    const degradedRes = await processor.processMatch('match-cache-degraded', 'steam');
    expect(degradedRes).toEqual({ matchId: 'match-cache-degraded', pushedRosters: 1, failedRosters: 0 });
    const degRow = db
      .prepare("SELECT 1 FROM match_report_cache WHERE match_id = 'match-cache-degraded'")
      .get();
    expect(degRow).toBeUndefined();

    // 5) Corrupt JSON row is silently deleted and falls back seamlessly to live fetch
    fetchMatch.mockClear();
    db.prepare(
      "UPDATE match_report_cache SET view_model_json = '{corrupt' WHERE match_id = 'match-cache-ok'",
    ).run();
    fetchMatch.mockResolvedValueOnce(
      makeMatchDetail({
        matchId: 'match-cache-ok',
        rosters: [
          makeRoster({
            rosterId: 'roster-ok',
            participants: [makeParticipant({ accountId: 'account.alice', name: 'Alice' })],
          }),
        ],
      }),
    );
    const healed = await processor.processMatch('match-cache-ok', 'steam', {
      force: true,
      focusAccountId: 'account.alice',
    });
    expect(healed).toEqual({ matchId: 'match-cache-ok', pushedRosters: 1, failedRosters: 0 });
    expect(fetchMatch).toHaveBeenCalledTimes(1);
    expect(cacheStore.findValidByMatchAndAccount('match-cache-ok', 'account.alice')).not.toBeNull();

    // 6) Cache write failure logs warn and does not fail push
    const failingCacheStore = {
      findValidByMatchAndAccount: vi.fn(() => null),
      put: vi.fn(() => {
        throw new Error('disk full');
      }),
    };
    const warnLogger = createSilentLogger();
    const resilientProcessor = new MatchProcessor({
      rosterStore,
      matchStore,
      dailyStatsStore,
      matchReportCacheStore: failingCacheStore,
      pubgClient: { fetchMatch, openTelemetryStream },
      adviceProvider: new RuleBasedAdviceProvider(),
      cardRenderer: { render },
      kookClient: { uploadAsset, sendChannelImage },
      config: {
        kookChannelId: 'channel-999',
        includeArcade: false,
        includeCustom: false,
        maxMatchAgeMinutes: 60,
        timezone: 'Asia/Shanghai',
      },
      logger: warnLogger,
      nowMs: () => now,
    });
    fetchMatch.mockResolvedValueOnce(
      makeMatchDetail({
        matchId: 'match-cache-write-fail',
        rosters: [
          makeRoster({
            rosterId: 'roster-wf',
            participants: [makeParticipant({ accountId: 'account.alice', name: 'Alice' })],
          }),
        ],
      }),
    );
    const wfRes = await resilientProcessor.processMatch('match-cache-write-fail', 'steam');
    expect(wfRes).toEqual({ matchId: 'match-cache-write-fail', pushedRosters: 1, failedRosters: 0 });
    expect(failingCacheStore.put).toHaveBeenCalledTimes(1);
    expect(warnLogger.warn).toHaveBeenCalled();
  });

  it('persists all 21 new daily_match_stats columns and clones nonGunBreakdown to backfill isWinMatch (RF-5)', async () => {
    const h = createHarness();
    h.rosterStore.upsertPlayer({ accountId: 'account.alice', pubgName: 'Alice', platform: 'steam' });
    const createdAt = '2026-12-12T11:20:00.000Z';

    const match = makeMatchDetail({
      matchId: 'match-21-cols',
      createdAt,
      durationSec: 1800,
      rosters: [
        makeRoster({
          rosterId: 'roster-win',
          rank: 1,
          won: true,
          participants: [
            makeParticipant({
              accountId: 'account.alice',
              name: 'Alice',
              kills: 4,
              damageDealt: 500,
              weaponsAcquired: 7,
              walkDistance: 1450.5,
              rideDistance: 2800.2,
              swimDistance: 35.4,
              roadKills: 1,
              vehicleDestroys: 2,
              deathType: 'byplayer',
            }),
            makeParticipant({
              accountId: 'account.bob',
              name: 'Bob',
              kills: 1,
              damageDealt: 100,
              deathType: 'alive',
            }),
          ],
        }),
      ],
    });

    const telemetryEvents: Array<Record<string, unknown>> = [
      { _T: 'LogMatchStart', _D: createdAt },
      {
        _T: 'LogItemPickup',
        _D: '2026-12-12T11:22:00.000Z',
        character: { accountId: 'account.alice', name: 'Alice' },
        item: { itemId: 'Item_Heal_FirstAid_C', stackCount: 2, subCategory: 'Heal' },
      },
      {
        _T: 'LogItemPickup',
        _D: '2026-12-12T11:22:05.000Z',
        character: { accountId: 'account.alice', name: 'Alice' },
        item: { itemId: 'Item_Boost_EnergyDrink_C', stackCount: 3, subCategory: 'Boost' },
      },
      {
        _T: 'LogItemPickup',
        _D: '2026-12-12T11:22:10.000Z',
        character: { accountId: 'account.alice', name: 'Alice' },
        item: { itemId: 'Item_Weapon_SmokeBomb_C', stackCount: 2, subCategory: 'Throwable' },
      },
      {
        _T: 'LogItemPickupFromCarepackage',
        _D: '2026-12-12T11:25:00.000Z',
        character: { accountId: 'account.alice', name: 'Alice' },
        item: { itemId: 'Item_Head_G_01_Lv3_C', stackCount: 1 },
      },
      {
        _T: 'LogPlayerAttack',
        _D: '2026-12-12T11:48:00.000Z',
        attacker: { accountId: 'account.alice', name: 'Alice' },
        weapon: { itemId: 'Item_Weapon_Grenade_C' },
      },
      {
        _T: 'LogPlayerTakeDamage',
        _D: '2026-12-12T11:30:00.000Z',
        attacker: { accountId: 'account.alice', name: 'Alice' },
        victim: { accountId: 'account.e1', name: 'E1' },
        damage: 45,
        damageCauserName: 'WeapPan_C',
        damageTypeCategory: 'Damage_Melee',
      },
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-12T11:30:01.000Z',
        killer: { accountId: 'account.alice', name: 'Alice' },
        victim: { accountId: 'account.e1', name: 'E1' },
        killerDamageInfo: {
          damageCauserName: 'WeapPan_C',
          damageTypeCategory: 'Damage_Melee',
          distance: 150,
        },
      },
      {
        _T: 'LogPlayerTakeDamage',
        _D: '2026-12-12T11:32:00.000Z',
        attacker: { accountId: 'account.alice', name: 'Alice' },
        victim: { accountId: 'account.e2', name: 'E2' },
        damage: 105,
        damageCauserName: 'WeapCrossbow_1_C',
        damageTypeCategory: 'Damage_Gun',
      },
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-12T11:32:01.000Z',
        killer: { accountId: 'account.alice', name: 'Alice' },
        victim: { accountId: 'account.e2', name: 'E2' },
        killerDamageInfo: {
          damageCauserName: 'WeapCrossbow_1_C',
          damageTypeCategory: 'Damage_Gun',
          distance: 4200,
        },
      },
      {
        _T: 'LogPlayerTakeDamage',
        _D: '2026-12-12T11:35:00.000Z',
        attacker: { accountId: 'account.alice', name: 'Alice' },
        victim: { accountId: 'account.e3', name: 'E3' },
        damage: 100,
        damageCauserName: 'Uaz_A_01_C',
        damageTypeCategory: 'Damage_VehicleHit',
      },
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-12T11:35:01.000Z',
        killer: { accountId: 'account.alice', name: 'Alice' },
        victim: { accountId: 'account.e3', name: 'E3' },
        killerDamageInfo: {
          damageCauserName: 'Uaz_A_01_C',
          damageTypeCategory: 'Damage_VehicleHit',
          distance: 200,
        },
      },
      {
        _T: 'LogPlayerTakeDamage',
        _D: '2026-12-12T11:38:00.000Z',
        attacker: { accountId: 'account.alice', name: 'Alice' },
        victim: { accountId: 'account.e4', name: 'E4' },
        damage: 80,
        damageCauserName: 'Uaz_A_01_C',
        damageTypeCategory: 'Damage_Explosion_Vehicle',
      },
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-12T11:38:01.000Z',
        killer: { accountId: 'account.alice', name: 'Alice' },
        victim: { accountId: 'account.e4', name: 'E4' },
        killerDamageInfo: {
          damageCauserName: 'Uaz_A_01_C',
          damageTypeCategory: 'Damage_Explosion_Vehicle',
          distance: 2500,
        },
      },
      {
        _T: 'LogPlayerPosition',
        _D: '2026-12-12T11:49:00.000Z',
        character: { accountId: 'account.bob', name: 'Bob', location: { x: 1000, y: 0, z: 0 }, health: 100 },
      },
      {
        _T: 'LogPlayerKillV2',
        _D: '2026-12-12T11:49:01.000Z',
        killer: { accountId: 'account.enemy', name: 'Enemy' },
        victim: { accountId: 'account.alice', name: 'Alice', location: { x: 0, y: 0, z: 0 } },
        killerDamageInfo: {
          damageCauserName: 'WeapM416_C',
          damageTypeCategory: 'Damage_Gun',
          distance: 3000,
        },
      },
    ];

    h.mocks.fetchMatch.mockResolvedValueOnce(match);
    h.mocks.openTelemetryStream.mockResolvedValueOnce(makeGzipTelemetryStream(telemetryEvents));

    const res = await h.processor.processMatch('match-21-cols', 'steam');
    expect(res).toEqual({ matchId: 'match-21-cols', pushedRosters: 1, failedRosters: 0 });

    const stored = h.dailyStatsStore.listByMonth('2026-12');
    expect(stored).toHaveLength(1);
    const rec = stored[0]!;
    expect(rec).toMatchObject({
      weaponsAcquired: 7,
      walkDistance: 1450.5,
      rideDistance: 2800.2,
      swimDistance: 35.4,
      roadKills: 1,
      vehicleDestroys: 2,
      meleeKills: 1,
      meleeDamage: 45,
      crossbowKills: 1,
      crossbowDamage: 105,
      vehicleImpactKills: 1,
      vehicleImpactDamage: 100,
      vehicleExplosionKills: 1,
      vehicleExplosionDamage: 80,
      medPickups: 2,
      boostPickups: 3,
      smokePickups: 2,
      lv3GearPickups: 1,
      endgameThrowablesUsed: 1,
      nearestTeammateAtDeathM: 10,
    });
    expect(rec.nonGunBreakdownJson).toBeTruthy();
    const breakdown = JSON.parse(rec.nonGunBreakdownJson!) as {
      meleeKills?: Record<string, number>;
      vehicleKills?: { impact?: number; explosion?: number };
      moments?: Array<{ isWinMatch?: boolean }>;
    };
    expect(breakdown.vehicleKills).toEqual({ impact: 1, explosion: 1 });
    expect(breakdown.moments && breakdown.moments.length).toBeGreaterThan(0);
    expect(breakdown.moments!.every((m) => m.isWinMatch === true)).toBe(true);
  });

  it('prefers listActiveForPolling(nowMs), invokes onPollCycleComplete (even with 0 active players) without double-firing onSessionIdle, and propagates channelId/priority', async () => {
    vi.useFakeTimers();
    let now = Date.parse('2026-12-15T20:00:00+08:00');
    vi.setSystemTime(now);

    const { rosterStore, matchStore, dailyStatsStore } = createStores(() => now);
    const listActiveForPolling = vi.spyOn(rosterStore, 'listActiveForPolling');
    const logger = createSilentLogger();

    // Alice has autoWatch=false with temp watch active for 10 min; Bob has autoWatch=false with no temp watch
    rosterStore.upsertPlayer({
      accountId: 'account.alice',
      pubgName: 'Alice',
      platform: 'steam',
      autoWatch: false,
      tempWatchExpiresAtMs: now + 10 * 60_000,
    });
    rosterStore.upsertPlayer({
      accountId: 'account.bob',
      pubgName: 'Bob',
      platform: 'steam',
      autoWatch: false,
      tempWatchExpiresAtMs: null,
    });

    const fetchPlayersByIds = vi.fn(async () => [] as PubgPlayerSummary[]);
    const onPollCycleComplete = vi.fn(async () => {});
    const onSessionIdle = vi.fn(async () => {});

    const processor = new MatchProcessor({
      rosterStore,
      matchStore,
      dailyStatsStore,
      pubgClient: {
        fetchMatch: vi.fn(async () => makeMatchDetail()),
        openTelemetryStream: vi.fn(async () => makeGzipTelemetryStream([])),
      },
      adviceProvider: new RuleBasedAdviceProvider(),
      cardRenderer: { render: vi.fn(async () => Buffer.from('png')) },
      kookClient: {
        uploadAsset: vi.fn(async () => 'https://img.kookapp.cn/a.png'),
        sendChannelImage: vi.fn(async () => ({ msgId: 'm1' })),
      },
      config: {
        kookChannelId: 'channel-shared',
        includeArcade: false,
        includeCustom: false,
        maxMatchAgeMinutes: 60,
        timezone: 'Asia/Shanghai',
      },
      logger,
      nowMs: () => now,
    });

    const poller = new MatchPoller({
      rosterStore,
      matchStore,
      pubgClient: { fetchPlayersByIds },
      matchProcessor: processor,
      pollIntervalSec: 120,
      pollSchedule: [{ cron: '0 18 * * *', intervalSec: 300 }],
      timezone: 'Asia/Shanghai',
      activeIdleMinutes: 26,
      channelId: 'channel-shared',
      tier: 'shared_trial',
      useSharedPubgPool: true,
      onPollCycleComplete,
      onSessionIdle,
      logger,
      nowMs: () => now,
      runImmediatelyOnStart: false,
    });
    activePollers.push(poller);

    // 1. Shared pool idle -> shared_background + channelId
    await poller.pollOnce();
    expect(listActiveForPolling).toHaveBeenCalledWith(now);
    expect(fetchPlayersByIds).toHaveBeenCalledWith('steam', ['account.alice'], {
      priority: 'shared_background',
      channelId: 'channel-shared',
    });
    expect(onPollCycleComplete).toHaveBeenCalledTimes(1);
    expect(onSessionIdle).not.toHaveBeenCalled();

    // 2. Active boost window -> byok_or_boost + channelId
    poller.activateFastPolling();
    await poller.pollOnce();
    expect(fetchPlayersByIds).toHaveBeenLastCalledWith('steam', ['account.alice'], {
      priority: 'byok_or_boost',
      channelId: 'channel-shared',
    });
    expect(onPollCycleComplete).toHaveBeenCalledTimes(2);

    // 3. Temp watch expires -> 0 active players, yet onPollCycleComplete STILL runs so idle groups push
    now += 15 * 60_000;
    vi.setSystemTime(now);
    fetchPlayersByIds.mockClear();
    await poller.pollOnce();
    expect(fetchPlayersByIds).not.toHaveBeenCalled();
    expect(onPollCycleComplete).toHaveBeenCalledTimes(3);
    expect(onSessionIdle).not.toHaveBeenCalled();

    // 4. BYOK channel always uses byok_or_boost even outside boost window
    const byokPoller = new MatchPoller({
      rosterStore,
      matchStore,
      pubgClient: { fetchPlayersByIds },
      matchProcessor: processor,
      pollIntervalSec: 120,
      channelId: 'channel-byok',
      tier: 'byok_standard',
      useSharedPubgPool: false,
      logger,
      nowMs: () => now,
      runImmediatelyOnStart: false,
    });
    activePollers.push(byokPoller);
    rosterStore.setAutoWatch('account.bob', true);
    await byokPoller.pollOnce();
    expect(fetchPlayersByIds).toHaveBeenLastCalledWith('steam', ['account.bob'], {
      priority: 'byok_or_boost',
      channelId: 'channel-byok',
    });
  });
});



