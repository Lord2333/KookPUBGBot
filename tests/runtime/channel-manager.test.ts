import type { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import type { Dispatcher } from 'undici';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ChannelConfig,
  ChannelDefaultsConfig,
} from '../../src/config/channels-config.js';
import type { AppConfig } from '../../src/config/env.js';
import { TelemetrySemaphore } from '../../src/pipeline/telemetry-semaphore.js';
import { PubgKeyPool } from '../../src/pubg/key-pool.js';
import { PubgReadCache } from '../../src/pubg/match-cache.js';
import type { PubgResponseLike } from '../../src/pubg/client.js';
import {
  ChannelManager,
  type ChannelManagerOptions,
} from '../../src/runtime/channel-manager.js';
import {
  ChannelRuntime,
  type ChannelAuthErrorAlert,
  type ChannelKookErrorAlert,
  type ChannelRuntimeLogger,
} from '../../src/runtime/channel-runtime.js';
import { parseMasterKey, SecretBox } from '../../src/security/secret-box.js';
import { ChannelStore } from '../../src/storage/channel-store.js';
import { openDatabase } from '../../src/storage/db.js';
import type { MatchReportViewModel } from '../../src/render/card-html.js';
import type { DailySummaryCardViewModel } from '../../src/render/daily-card-html.js';

const BASE_NOW_MS = Date.parse('2026-12-20T12:00:00.000Z');
const TEST_MASTER_KEY_HEX = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function createSilentLogger(): ChannelRuntimeLogger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
}

function makeAppConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    kookBotToken: 'bot-token',
    pubgPlatform: 'steam',
    interactionMode: 'interactive',
    adviceMode: 'rules',
    pollIntervalSec: 120,
    pollSchedule: [{ cron: '0 18 * * *', intervalSec: 300 }],
    pollScheduleFilePath: './data/poll-schedule.json',
    pollActiveIdleMinutes: 26,
    maxMatchAgeMinutes: 60,
    includeIbr: true,
    includeArcade: false,
    includeCustom: false,
    adminKookIds: ['admin-1'],
    dbPath: ':memory:',
    playersFilePath: './data/players.json',
    seedPlayers: [],
    browserIdleTimeoutSec: 60,
    timezone: 'Asia/Shanghai',
    logLevel: 'silent',
    startupNotifyEnabled: false,
    dailySummaryEnabled: true,
    updateCheckEnabled: false,
    updateCheckRepo: 'Lord2333/KookPUBGBot',
    updateCheckBranch: 'main',
    updateCheckIntervalHours: 6,
    channelsFilePath: './data/channels.json',
    configMasterKey: parseMasterKey(TEST_MASTER_KEY_HEX),
    superAdminKookIds: ['super-1'],
    selfServeOnboardingEnabled: true,
    selfServeOnboardingExplicit: true,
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
    ...overrides,
  };
}

function makeDefaults(overrides: Partial<ChannelDefaultsConfig> = {}): ChannelDefaultsConfig {
  return {
    pubgPlatform: 'steam',
    interactionMode: 'interactive',
    pubgRateLimitRpm: 10,
    adminKookIds: ['admin-1'],
    pollIntervalSec: 120,
    pollSchedule: [{ cron: '0 18 * * *', intervalSec: 300 }],
    pollActiveIdleMinutes: 26,
    maxMatchAgeMinutes: 60,
    includeIbr: true,
    includeArcade: false,
    includeCustom: false,
    dailySummaryEnabled: true,
    timezone: 'Asia/Shanghai',
    adviceMode: 'rules',
    allowPrivateLlmUrl: false,
    ...overrides,
  };
}

function makeFileChannel(
  channelId: string,
  overrides: Partial<ChannelConfig> = {},
): ChannelConfig {
  return {
    channelId,
    name: `Channel-${channelId}`,
    source: 'file',
    enabled: true,
    interactionMode: 'interactive',
    pubgPlatform: 'steam',
    pubgApiKey: `eyJhbGciOiJIUzI1NiJ9.${channelId}.pubg_secret_token`,
    pubgRateLimitRpm: 10,
    adminKookIds: ['admin-1'],
    pollIntervalSec: 120,
    pollSchedule: [],
    pollActiveIdleMinutes: 26,
    maxMatchAgeMinutes: 60,
    includeIbr: true,
    includeArcade: false,
    includeCustom: false,
    dailySummaryEnabled: true,
    timezone: 'Asia/Shanghai',
    adviceMode: 'rules',
    seedPlayers: [],
    ...overrides,
  };
}

function makeJsonPubgResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): PubgResponseLike {
  const text = JSON.stringify(body);
  const headerMap = new Headers({
    'content-type': 'application/vnd.api+json',
    ...headers,
  });
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : `HTTP ${status}`,
    headers: headerMap,
    body: null,
    json: async () => body,
    text: async () => text,
  };
}

function makeGzipTelemetryResponse(events: Array<Record<string, unknown>>): PubgResponseLike {
  const compressed = gzipSync(Buffer.from(JSON.stringify(events), 'utf8'));
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(compressed));
      controller.close();
    },
  });
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    headers: new Headers({ 'content-encoding': 'gzip' }),
    body: stream,
    json: async () => events,
    text: async () => JSON.stringify(events),
  };
}

function makePlayerApiPayload(
  players: Array<{ accountId: string; name: string; matchIds: string[] }>,
) {
  return {
    data: players.map((p) => ({
      type: 'player',
      id: p.accountId,
      attributes: {
        name: p.name,
        shardId: 'steam',
      },
      relationships: {
        matches: {
          data: p.matchIds.map((id) => ({ type: 'match', id })),
        },
      },
    })),
  };
}

function makeMatchApiPayload(matchId: string, createdAtIso: string) {
  return {
    data: {
      type: 'match',
      id: matchId,
      attributes: {
        createdAt: createdAtIso,
        duration: 1500,
        gameMode: 'squad-fpp',
        mapName: 'Baltic_Main',
        matchType: 'official',
        isCustomMatch: false,
      },
      relationships: {
        rosters: { data: [{ type: 'roster', id: 'roster-1' }] },
        assets: { data: [{ type: 'asset', id: 'asset-1' }] },
      },
    },
    included: [
      {
        type: 'participant',
        id: 'part-alice',
        attributes: {
          stats: {
            playerId: 'account.alice',
            name: 'Alice',
            kills: 5,
            assists: 2,
            DBNOs: 3,
            damageDealt: 620,
            revives: 1,
            timeSurvived: 1400,
            headshotKills: 2,
            longestKill: 210,
            winPlace: 1,
            heals: 4,
            boosts: 5,
            deathType: 'alive',
          },
        },
      },
      {
        type: 'roster',
        id: 'roster-1',
        attributes: {
          won: 'true',
          stats: { rank: 1, teamId: 1 },
        },
        relationships: {
          participants: { data: [{ type: 'participant', id: 'part-alice' }] },
        },
      },
      {
        type: 'asset',
        id: 'asset-1',
        attributes: {
          name: 'telemetry',
          URL: `https://telemetry-cdn.pubg.com/${matchId}.json`,
        },
      },
    ],
  };
}

function createMockDispatcher(closeSpy = vi.fn(async () => undefined)): Dispatcher {
  return { close: closeSpy } as unknown as Dispatcher;
}

describe('ChannelManager & ChannelRuntime', () => {
  const openDbs: DatabaseSync[] = [];
  const activeManagers: ChannelManager[] = [];
  const activePools: PubgKeyPool[] = [];

  afterEach(async () => {
    while (activeManagers.length > 0) {
      await activeManagers.pop()!.stopAll();
    }
    while (activePools.length > 0) {
      await activePools.pop()!.closeAll();
    }
    while (openDbs.length > 0) {
      openDbs.pop()!.close();
    }
  });

  function setupDb() {
    const db = openDatabase(':memory:');
    openDbs.push(db);
    const secretBox = new SecretBox(parseMasterKey(TEST_MASTER_KEY_HEX)!);
    const channelStore = new ChannelStore(db, secretBox);
    return { db, secretBox, channelStore };
  }

  it('isolates PUBG 401 auth errors per channel (RF-2), emits 1 sanitized alert, and supports resetHealthError()', async () => {
    let now = BASE_NOW_MS;
    const { db, channelStore } = setupDb();
    const keyA = 'eyJhbGciOiJIUzI1NiJ9.bad_key_channel_a.super_secret_sig';
    const keyB = 'eyJhbGciOiJIUzI1NiJ9.good_key_channel_b.super_secret_sig';

    const matchCreatedAt = new Date(BASE_NOW_MS - 35 * 60_000).toISOString();
    const fetchImpl = vi.fn(async (url: string, init?: { headers?: Record<string, string> }) => {
      const auth = init?.headers?.Authorization ?? '';
      if (auth.includes(keyA)) {
        return makeJsonPubgResponse({ errors: [{ title: 'Unauthorized' }] }, 401);
      }
      if (url.includes('/players')) {
        return makeJsonPubgResponse(
          makePlayerApiPayload([
            { accountId: 'account.alice', name: 'Alice', matchIds: ['match-iso-1'] },
          ]),
        );
      }
      if (url.includes('/matches/match-iso-1')) {
        return makeJsonPubgResponse(makeMatchApiPayload('match-iso-1', matchCreatedAt));
      }
      return makeGzipTelemetryResponse([]);
    });

    const pubgKeyPool = new PubgKeyPool({ fetchImpl, nowMs: () => now, sleepMs: async () => {} });
    activePools.push(pubgKeyPool);

    const authAlerts: ChannelAuthErrorAlert[] = [];
    const kookClient = {
      uploadAsset: vi.fn(async () => 'https://img.kookapp.cn/card.png'),
      sendChannelImage: vi.fn(async () => ({ msgId: 'msg-b' })),
      sendChannelMessage: vi.fn(async () => ({ msgId: 'msg-warn' })),
    };
    const cardRenderer = {
      render: vi.fn(async (_vm: MatchReportViewModel) => Buffer.from('png')),
      renderDailySummary: vi.fn(async (_vm: DailySummaryCardViewModel) => Buffer.from('daily')),
      renderMonthlySummary: vi.fn(async () => Buffer.from('monthly')),
    };

    const manager = new ChannelManager({
      db,
      appConfig: makeAppConfig(),
      defaults: makeDefaults(),
      fileChannels: [
        makeFileChannel('ch-a', { pubgApiKey: keyA }),
        makeFileChannel('ch-b', { pubgApiKey: keyB }),
      ],
      channelStore,
      pubgKeyPool,
      matchCache: new PubgReadCache({ nowMs: () => now }),
      telemetrySemaphore: new TelemetrySemaphore(1),
      cardRenderer,
      kookClient,
      logger: createSilentLogger(),
      nowMs: () => now,
      runPollersImmediatelyOnStart: false,
      maxStartupJitterMs: 0,
      onAuthErrorAlert: (alert) => {
        authAlerts.push(alert);
      },
    });
    activeManagers.push(manager);

    await manager.startAll();
    const rtA = manager.getChannel('ch-a')!;
    const rtB = manager.getChannel('ch-b')!;
    rtA.rosterStore.upsertPlayer({ accountId: 'account.alice', pubgName: 'Alice', platform: 'steam' });
    rtB.rosterStore.upsertPlayer({ accountId: 'account.alice', pubgName: 'Alice', platform: 'steam' });

    const resA1 = await rtA.poller.pollOnce();
    expect(resA1).toEqual({ polledPlayers: 0, candidateMatches: 0, pushedReports: 0 });
    expect(rtA.getHealthSnapshot().status).toBe('auth_error');
    expect(rtA.getHealthSnapshot().lastError).not.toContain(keyA);
    expect(authAlerts).toHaveLength(1);
    expect(authAlerts[0]?.channelId).toBe('ch-a');
    expect(authAlerts[0]?.message).not.toContain(keyA);

    // Repeating poll during 15m cooldown skips network request cleanly
    const callsAfterFirst = fetchImpl.mock.calls.length;
    await rtA.poller.pollOnce();
    expect(fetchImpl.mock.calls.length).toBe(callsAfterFirst);

    // Channel B continues working completely unaffected
    const resB = await rtB.poller.pollOnce();
    expect(resB).toEqual({ polledPlayers: 1, candidateMatches: 1, pushedReports: 1 });
    expect(rtB.getHealthSnapshot().status).toBe('running');
    expect(kookClient.sendChannelImage).toHaveBeenCalledWith('ch-b', 'https://img.kookapp.cn/card.png');

    // resetHealthError() clears auth_error and cooldown so next poll probes immediately
    rtA.resetHealthError();
    expect(rtA.getHealthSnapshot().status).toBe('running');
    expect(rtA.getHealthSnapshot().consecutiveFailures).toBe(0);
    expect(rtA.getHealthSnapshot().lastError).toBeNull();
    await rtA.poller.pollOnce();
    expect(fetchImpl.mock.calls.length).toBeGreaterThan(callsAfterFirst);
    expect(rtA.getHealthSnapshot().status).toBe('auth_error');
    expect(authAlerts).toHaveLength(2);
  });

  it('transitions to kook_error and pauses auto-push after 3 consecutive KOOK send failures', async () => {
    const { db, channelStore } = setupDb();
    const matchCreatedAt = new Date(BASE_NOW_MS - 35 * 60_000).toISOString();
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes('/matches/')) {
        return makeJsonPubgResponse(makeMatchApiPayload('match-kook-err', matchCreatedAt));
      }
      return makeGzipTelemetryResponse([]);
    });
    const pubgKeyPool = new PubgKeyPool({ fetchImpl, nowMs: () => BASE_NOW_MS });
    activePools.push(pubgKeyPool);

    const kookErrors: ChannelKookErrorAlert[] = [];
    const kookClient = {
      uploadAsset: vi.fn(async () => 'https://img.kookapp.cn/card.png'),
      sendChannelImage: vi.fn(async () => {
        throw new Error('KOOK 40300 missing channel permission');
      }),
      sendChannelMessage: vi.fn(async () => ({ msgId: 'm1' })),
    };
    const cardRenderer = {
      render: vi.fn(async (_vm: MatchReportViewModel) => Buffer.from('png')),
      renderDailySummary: vi.fn(async (_vm: DailySummaryCardViewModel) => Buffer.from('daily')),
      renderMonthlySummary: vi.fn(async () => Buffer.from('monthly')),
    };

    const manager = new ChannelManager({
      db,
      appConfig: makeAppConfig(),
      defaults: makeDefaults(),
      fileChannels: [makeFileChannel('ch-k')],
      channelStore,
      pubgKeyPool,
      matchCache: new PubgReadCache({ nowMs: () => BASE_NOW_MS }),
      telemetrySemaphore: new TelemetrySemaphore(1),
      cardRenderer,
      kookClient,
      logger: createSilentLogger(),
      nowMs: () => BASE_NOW_MS,
      runPollersImmediatelyOnStart: false,
      onKookError: (alert) => {
        kookErrors.push(alert);
      },
    });
    activeManagers.push(manager);

    await manager.startAll();
    const rt = manager.getChannel('ch-k')!;
    rt.rosterStore.upsertPlayer({ accountId: 'account.alice', pubgName: 'Alice', platform: 'steam' });

    await rt.matchProcessor.processMatch('match-kook-err', 'steam', { force: true });
    expect(rt.getHealthSnapshot().status).toBe('running');
    await rt.matchProcessor.processMatch('match-kook-err', 'steam', { force: true });
    expect(rt.getHealthSnapshot().status).toBe('running');
    await rt.matchProcessor.processMatch('match-kook-err', 'steam', { force: true });

    expect(rt.getHealthSnapshot().status).toBe('kook_error');
    expect(rt.matchStore.isAutoPushPaused()).toBe(true);
    expect(kookErrors).toHaveLength(1);
    expect(kookErrors[0]?.consecutiveFailures).toBe(3);

    // Simulating !pubg resume: unpause + resetHealthError
    rt.matchStore.setAutoPushPaused(false);
    rt.resetHealthError();
    expect(rt.getHealthSnapshot().status).toBe('running');
    expect(rt.getHealthSnapshot().consecutiveFailures).toBe(0);
    expect(rt.getHealthSnapshot().lastError).toBeNull();
  });

  it('shares L1/L2 PubgReadCache across channels while isolating player nicknames and daily stats (RF-3)', async () => {
    const { db, channelStore } = setupDb();
    const matchCreatedAt = new Date(BASE_NOW_MS - 35 * 60_000).toISOString();

    let matchFetchCount = 0;
    let telemetryFetchCount = 0;
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes('/matches/match-shared')) {
        matchFetchCount += 1;
        return makeJsonPubgResponse(makeMatchApiPayload('match-shared', matchCreatedAt));
      }
      if (url.includes('telemetry-cdn.pubg.com')) {
        telemetryFetchCount += 1;
        return makeGzipTelemetryResponse([]);
      }
      return makeJsonPubgResponse(makePlayerApiPayload([]));
    });

    const pubgKeyPool = new PubgKeyPool({ fetchImpl, nowMs: () => BASE_NOW_MS });
    activePools.push(pubgKeyPool);
    const matchCache = new PubgReadCache({ nowMs: () => BASE_NOW_MS });
    const semaphore = new TelemetrySemaphore(1);

    const renderedByChannel = new Map<string, MatchReportViewModel>();
    const cardRenderer = {
      render: vi.fn(async (vm: MatchReportViewModel, opts?: { channelId?: string }) => {
        if (opts?.channelId) {
          renderedByChannel.set(opts.channelId, vm);
        }
        return Buffer.from('png');
      }),
      renderDailySummary: vi.fn(async (_vm: DailySummaryCardViewModel) => Buffer.from('daily')),
      renderMonthlySummary: vi.fn(async () => Buffer.from('monthly')),
    };
    const kookClient = {
      uploadAsset: vi.fn(async () => 'https://img.kookapp.cn/card.png'),
      sendChannelImage: vi.fn(async () => ({ msgId: 'msg-1' })),
      sendChannelMessage: vi.fn(async () => ({ msgId: 'msg-2' })),
    };

    const manager = new ChannelManager({
      db,
      appConfig: makeAppConfig(),
      defaults: makeDefaults(),
      fileChannels: [makeFileChannel('ch-1'), makeFileChannel('ch-2')],
      channelStore,
      pubgKeyPool,
      matchCache,
      telemetrySemaphore: semaphore,
      cardRenderer,
      kookClient,
      logger: createSilentLogger(),
      nowMs: () => BASE_NOW_MS,
      runPollersImmediatelyOnStart: false,
    });
    activeManagers.push(manager);

    await manager.startAll();
    const ch1 = manager.getChannel('ch-1')!;
    const ch2 = manager.getChannel('ch-2')!;
    ch1.rosterStore.upsertPlayer({
      accountId: 'account.alice',
      pubgName: 'Alice',
      platform: 'steam',
      displayName: '阿丽',
    });
    ch2.rosterStore.upsertPlayer({
      accountId: 'account.alice',
      pubgName: 'Alice',
      platform: 'steam',
      displayName: '丽姐',
    });

    const [r1, r2] = await Promise.all([
      ch1.matchProcessor.processMatch('match-shared', 'steam'),
      ch2.matchProcessor.processMatch('match-shared', 'steam'),
    ]);

    expect(r1.pushedRosters).toBe(1);
    expect(r2.pushedRosters).toBe(1);
    expect(matchFetchCount).toBe(1);
    expect(telemetryFetchCount).toBe(1);
    expect(renderedByChannel.get('ch-1')?.members[0]?.displayName).toBe('阿丽');
    expect(renderedByChannel.get('ch-2')?.members[0]?.displayName).toBe('丽姐');

    // Daily stats are completely isolated per channel
    const ch1Daily = ch1.dailyStatsStore.listByGamingDate('2026-12-20');
    const ch2Daily = ch2.dailyStatsStore.listByGamingDate('2026-12-20');
    expect(ch1Daily).toHaveLength(1);
    expect(ch1Daily[0]?.displayName).toBe('阿丽');
    expect(ch2Daily).toHaveLength(1);
    expect(ch2Daily[0]?.displayName).toBe('丽姐');
  });

  it('isolates Mode A startup sync failures without crashing other channels and recovers on deferred poll (RF-8)', async () => {
    let now = BASE_NOW_MS;
    const { db, channelStore } = setupDb();
    let chAShouldFail = true;

    const fetchImpl = vi.fn(async (url: string, init?: { headers?: Record<string, string> }) => {
      const auth = init?.headers?.Authorization ?? '';
      if (url.includes('ModeAPlayer')) {
        if (chAShouldFail && auth.includes('key-a')) {
          return makeJsonPubgResponse({ errors: [{ title: 'Service Unavailable' }] }, 503);
        }
        return makeJsonPubgResponse(
          makePlayerApiPayload([
            { accountId: 'account.modea', name: 'ModeAPlayer', matchIds: ['hist-1'] },
          ]),
        );
      }
      if (url.includes('ModeBPlayer')) {
        return makeJsonPubgResponse(
          makePlayerApiPayload([
            { accountId: 'account.modeb', name: 'ModeBPlayer', matchIds: [] },
          ]),
        );
      }
      return makeJsonPubgResponse(makePlayerApiPayload([]));
    });

    const pubgKeyPool = new PubgKeyPool({ fetchImpl, nowMs: () => now, sleepMs: async () => {} });
    activePools.push(pubgKeyPool);

    const manager = new ChannelManager({
      db,
      appConfig: makeAppConfig(),
      defaults: makeDefaults(),
      fileChannels: [
        makeFileChannel('ch-mode-a', {
          pubgApiKey: 'key-a',
          interactionMode: 'push_only',
          seedPlayers: [{ pubgName: 'ModeAPlayer', displayName: '甲' }],
        }),
        makeFileChannel('ch-mode-b', {
          pubgApiKey: 'key-b',
          interactionMode: 'interactive',
          seedPlayers: [{ pubgName: 'ModeBPlayer', displayName: '乙' }],
        }),
      ],
      channelStore,
      pubgKeyPool,
      matchCache: new PubgReadCache({ nowMs: () => now }),
      telemetrySemaphore: new TelemetrySemaphore(1),
      cardRenderer: {
        render: vi.fn(async () => Buffer.from('png')),
        renderDailySummary: vi.fn(async () => Buffer.from('daily')),
        renderMonthlySummary: vi.fn(async () => Buffer.from('monthly')),
      },
      kookClient: {
        uploadAsset: vi.fn(async () => 'https://img.kookapp.cn/a.png'),
        sendChannelImage: vi.fn(async () => ({ msgId: 'm1' })),
        sendChannelMessage: vi.fn(async () => ({ msgId: 'm2' })),
      },
      logger: createSilentLogger(),
      nowMs: () => now,
      runPollersImmediatelyOnStart: false,
      maxStartupJitterMs: 0,
    });
    activeManagers.push(manager);

    // Must NOT throw even though ch-mode-a failed Mode A startup sync
    await expect(manager.startAll()).resolves.toBeUndefined();

    const rtA = manager.getChannel('ch-mode-a')!;
    const rtB = manager.getChannel('ch-mode-b')!;
    expect(rtA.getHealthSnapshot().needsDeclarativeSync).toBe(true);
    expect(rtA.rosterStore.listActive()).toHaveLength(0);
    expect(rtB.getHealthSnapshot().needsInitialSeed).toBe(false);
    expect(rtB.rosterStore.listActive()).toHaveLength(1);

    // Before backoff elapses (30s), pollOnce skips deferred sync
    chAShouldFail = false;
    await rtA.poller.pollOnce();
    expect(rtA.getHealthSnapshot().needsDeclarativeSync).toBe(true);

    // After backoff elapses, deferred sync runs, populates ModeAPlayer, baselines hist-1, and clears flag
    now += 31_000;
    await rtA.poller.pollOnce();
    expect(rtA.getHealthSnapshot().needsDeclarativeSync).toBe(false);
    expect(rtA.rosterStore.listActive().map((p) => p.accountId)).toEqual(['account.modea']);
    expect(rtA.matchStore.isMatchFullyDone('hist-1')).toBe(true);
  });

  it('enforces MAX_ACTIVE_CHANNELS across all sources, resolves dynamic defaults/security invariants, reconciles file hot-reloads, restores removed overrides, and releases old proxy handles (RF-8)', async () => {
    const { db, channelStore } = setupDb();
    const proxyCloseSpies = new Map<string, ReturnType<typeof vi.fn>>();
    const pubgKeyPool = new PubgKeyPool({
      fetchImpl: vi.fn(async () => makeJsonPubgResponse(makePlayerApiPayload([]))),
      createProxyAgent: (proxyUrl) => {
        const closeSpy = vi.fn(async () => undefined);
        proxyCloseSpies.set(proxyUrl, closeSpy);
        return createMockDispatcher(closeSpy);
      },
    });
    activePools.push(pubgKeyPool);

    const defaults = makeDefaults({
      pubgApiKey: 'host-default-pubg',
      pubgHttpProxy: 'http://host-proxy.internal:7890',
      pollSchedule: [{ cron: '0 20 * * *', intervalSec: 300 }],
      llm: {
        baseUrl: 'https://host-llm.example.com/v1',
        apiKey: 'host-default-llm-key',
        model: 'gpt-4o-mini',
        scope: 'both',
        style: 'balanced',
        timeoutMs: 15_000,
        maxRetries: 1,
        allowPrivateUrl: true,
      },
    });

    // Dynamic channel overridden by file channel 'ch-override'
    channelStore.insertChannel({
      channelId: 'ch-override',
      guildId: 'guild-1',
      ownerKookId: 'owner-1',
      pubgApiKey: 'dyn-override-key',
      pollSchedule: [], // explicit fixed interval when restored
    });
    // Dynamic channel inheriting host proxy & default pollSchedule, but NOT allowed default keys
    const dynNoDefault = channelStore.insertChannel({
      channelId: 'ch-dyn-nodefault',
      guildId: 'guild-2',
      ownerKookId: 'owner-2',
      useDefaultPubgKey: true,
    });
    // Dynamic channel with own PUBG key and custom LLM
    const dynValid = channelStore.insertChannel({
      channelId: 'ch-dyn-valid',
      guildId: 'guild-3',
      ownerKookId: 'owner-3',
      pubgApiKey: 'dyn-own-key',
      pubgHttpProxy: null, // inherits host PUBG_HTTP_PROXY
      pollSchedule: null, // inherits defaults.pollSchedule
      adviceMode: 'llm',
      llmBaseUrl: 'https://custom-llm.example.com/v1',
      llmApiKey: 'sk-custom-dynamic-llm-key-123456',
      llmModel: 'deepseek-chat',
    });

    const appConfig = makeAppConfig({
      maxActiveChannels: 3,
      pubgHttpProxy: 'http://host-proxy.internal:7890',
      dynamicAllowDefaultPubgKey: false,
      dynamicAllowDefaultLlm: false,
    });

    const opts: ChannelManagerOptions = {
      db,
      appConfig,
      defaults,
      fileChannels: [
        makeFileChannel('ch-override', {
          pubgApiKey: 'file-key-1',
          pubgHttpProxy: 'http://old-proxy.internal:8080',
        }),
        makeFileChannel('ch-keep', {
          pubgApiKey: 'file-key-2',
        }),
      ],
      channelStore,
      pubgKeyPool,
      matchCache: new PubgReadCache(),
      telemetrySemaphore: new TelemetrySemaphore(1),
      cardRenderer: {
        render: vi.fn(async () => Buffer.from('png')),
        renderDailySummary: vi.fn(async () => Buffer.from('daily')),
        renderMonthlySummary: vi.fn(async () => Buffer.from('monthly')),
      },
      kookClient: {
        uploadAsset: vi.fn(async () => 'https://img.kookapp.cn/a.png'),
        sendChannelImage: vi.fn(async () => ({ msgId: 'm1' })),
        sendChannelMessage: vi.fn(async () => ({ msgId: 'm2' })),
      },
      logger: createSilentLogger(),
      runPollersImmediatelyOnStart: false,
      maxStartupJitterMs: 0,
    };

    const manager = new ChannelManager(opts);
    activeManagers.push(manager);

    await manager.startAll();

    // Priority: file beats dynamic for ch-override; dynNoDefault skipped because default key forbidden;
    // ch-dyn-valid starts as #3 (reaching maxActiveChannels = 3).
    expect(manager.getActiveChannelCount()).toBe(3);
    expect(manager.getMaxActiveChannels()).toBe(3);
    expect(manager.isFileManagedChannel('ch-override')).toBe(true);
    expect(manager.getChannelSource('ch-override')).toBe('file');
    expect(manager.getChannel('ch-override')?.config.pubgApiKey).toBe('file-key-1');
    expect(manager.getChannel('ch-dyn-nodefault')).toBeUndefined();
    expect(manager.getChannelSource(dynNoDefault.channelId)).toBe('dynamic');

    const rtDyn = manager.getChannel(dynValid.channelId)!;
    expect(rtDyn.config.pubgHttpProxy).toBe('http://host-proxy.internal:7890');
    expect(rtDyn.config.pollSchedule).toEqual([{ cron: '0 20 * * *', intervalSec: 300 }]);
    expect(rtDyn.config.llm?.allowPrivateUrl).toBe(false);
    expect(rtDyn.config.llm?.httpProxy).toBeUndefined();

    // Global health summary counts all sources
    const summary = manager.getGlobalHealthSummary();
    expect(summary.activeChannels).toBe(3);
    expect(summary.maxActiveChannels).toBe(3);

    // Refuses to overwrite file-managed channel dynamically
    expect(
      await manager.upsertDynamicChannel({
        ...dynValid,
        channelId: 'ch-override',
      }),
    ).toBeNull();

    // Refuses new dynamic channel when at MAX_ACTIVE_CHANNELS
    const extraDyn = channelStore.insertChannel({
      channelId: 'ch-dyn-over',
      guildId: 'guild-4',
      ownerKookId: 'owner-4',
      pubgApiKey: 'extra-key',
    });
    expect(await manager.upsertDynamicChannel(extraDyn)).toBeNull();
    expect(manager.getActiveChannelCount()).toBe(3);

    // Hot-reload: remove 'ch-override' file override (restores dynamic 'ch-override' with pollSchedule: []),
    // keep 'ch-keep' unchanged, and add 'ch-new-file' which exceeds capacity (3) because 'ch-override' is replaced?
    // Wait: step 2 runs BEFORE step 3, so 'ch-new-file' fills slot #3 and 'ch-override' stays skipped over capacity.
    const oldProxyClose = proxyCloseSpies.get('http://old-proxy.internal:8080/')!;
    const reload1 = await manager.reconcileFileChannels([
      makeFileChannel('ch-keep', { pubgApiKey: 'file-key-2' }),
      makeFileChannel('ch-new-file', { pubgApiKey: 'file-key-new' }),
    ]);
    expect(reload1).toEqual({
      added: ['ch-new-file'],
      updated: [],
      removed: ['ch-override'],
      unchanged: ['ch-keep'],
      skippedOverCapacity: [],
    });
    // Old proxy refcount hit 0 and closed
    await Promise.resolve();
    expect(oldProxyClose).toHaveBeenCalledTimes(1);

    // Now remove 'ch-new-file' -> ch-keep updated, ch-override restored as dynamic when removed from file earlier
    const reload2 = await manager.reconcileFileChannels([
      makeFileChannel('ch-keep', { pubgApiKey: 'file-key-2-rotated' }),
    ]);
    expect(reload2).toEqual({
      added: [],
      updated: ['ch-keep'],
      removed: ['ch-new-file'],
      unchanged: [],
      skippedOverCapacity: [],
    });
    expect(manager.getChannel('ch-keep')?.config.pubgApiKey).toBe('file-key-2-rotated');

    // Direct override removal test: add ch-override back as file, then remove it completely -> dynamic restored with fixed schedule []
    const reload3 = await manager.reconcileFileChannels([
      makeFileChannel('ch-keep', { pubgApiKey: 'file-key-2-rotated' }),
      makeFileChannel('ch-override', { pubgApiKey: 'file-override-v2' }),
    ]);
    expect(reload3.added).toEqual(['ch-override']);
    expect(manager.getChannel('ch-override')?.config.source).toBe('file');

    const reload4 = await manager.reconcileFileChannels([
      makeFileChannel('ch-keep', { pubgApiKey: 'file-key-2-rotated' }),
    ]);
    expect(reload4.removed).toEqual(['ch-override']);
    expect(manager.getChannel('ch-override')?.config.source).toBe('dynamic');
    expect(manager.getChannel('ch-override')?.config.pollSchedule).toEqual([]);
    expect(manager.getChannel('ch-override')?.config.pubgApiKey).toBe('dyn-override-key');

    // Disable & remove dynamic channel cleans runtime
    await manager.disableDynamicChannel('ch-override');
    expect(manager.getChannel('ch-override')).toBeUndefined();

    // Dynamic channel with allowPrivateUrl in ChannelRuntime still forced to false
    const dynamicRt = new ChannelRuntime({
      db,
      config: {
        ...makeFileChannel('ch-dyn-guard', {
          source: 'dynamic',
          adviceMode: 'llm',
          llm: {
            baseUrl: 'https://guard-llm.example.com/v1',
            apiKey: 'sk-guard-1234567890',
            model: 'deepseek-chat',
            scope: 'both',
            style: 'balanced',
            timeoutMs: 10_000,
            maxRetries: 0,
            allowPrivateUrl: true,
          },
        }),
      },
      pubgKeyPool,
      matchCache: new PubgReadCache(),
      telemetrySemaphore: new TelemetrySemaphore(1),
      cardRenderer: {
        render: vi.fn(async () => Buffer.from('png')),
        renderDailySummary: vi.fn(async () => Buffer.from('daily')),
        renderMonthlySummary: vi.fn(async () => Buffer.from('monthly')),
      },
      kookClient: {
        uploadAsset: vi.fn(async () => 'https://img.kookapp.cn/a.png'),
        sendChannelImage: vi.fn(async () => ({ msgId: 'm1' })),
        sendChannelMessage: vi.fn(async () => ({ msgId: 'm2' })),
      },
      llmFetchImpl: vi.fn(async () => new Response('{}', { status: 200 })),
    });
    expect(dynamicRt.llmCircuitBreaker).not.toBeNull();
    await dynamicRt.stop();
  });

  it('stops active dynamic channel when overridden by enabled:false file entry and isolates createRuntime errors during reconcileFileChannels', async () => {
    const { db, channelStore } = setupDb();
    const pubgKeyPool = new PubgKeyPool({
      fetchImpl: vi.fn(async () => makeJsonPubgResponse(makePlayerApiPayload([]))),
    });
    activePools.push(pubgKeyPool);
    const logger = createSilentLogger();

    const dynRec = channelStore.insertChannel({
      channelId: 'ch-dyn-shadow',
      guildId: 'guild-s',
      ownerKookId: 'owner-s',
      pubgApiKey: 'dyn-shadow-key',
    });

    const manager = new ChannelManager({
      db,
      appConfig: makeAppConfig({ maxActiveChannels: 4 }),
      defaults: makeDefaults(),
      fileChannels: [makeFileChannel('ch-file-a', { pubgApiKey: 'file-a-key' })],
      channelStore,
      pubgKeyPool,
      matchCache: new PubgReadCache(),
      telemetrySemaphore: new TelemetrySemaphore(1),
      cardRenderer: {
        render: vi.fn(async () => Buffer.from('png')),
        renderDailySummary: vi.fn(async () => Buffer.from('daily')),
        renderMonthlySummary: vi.fn(async () => Buffer.from('monthly')),
      },
      kookClient: {
        uploadAsset: vi.fn(async () => 'https://img.kookapp.cn/a.png'),
        sendChannelImage: vi.fn(async () => ({ msgId: 'm1' })),
        sendChannelMessage: vi.fn(async () => ({ msgId: 'm2' })),
      },
      logger,
      runPollersImmediatelyOnStart: false,
      maxStartupJitterMs: 0,
    });
    activeManagers.push(manager);

    await manager.startAll();
    expect(manager.getChannel(dynRec.channelId)?.config.source).toBe('dynamic');

    // Hot-reload introduces a disabled file override for the active dynamic channel,
    // plus one invalid entry (empty apiKey throws in PubgKeyPool.acquireClient) and one valid entry.
    const reload = await manager.reconcileFileChannels([
      makeFileChannel('ch-file-a', { pubgApiKey: 'file-a-key' }),
      makeFileChannel('ch-dyn-shadow', { enabled: false, pubgApiKey: 'file-disabled-key' }),
      makeFileChannel('ch-file-bad', { pubgApiKey: '   ' }),
      makeFileChannel('ch-file-good', { pubgApiKey: 'file-good-key' }),
    ]);

    expect(reload).toEqual({
      added: ['ch-file-good'],
      updated: [],
      removed: ['ch-dyn-shadow'],
      unchanged: ['ch-file-a'],
      skippedOverCapacity: [],
    });
    expect(manager.isFileManagedChannel('ch-dyn-shadow')).toBe(true);
    expect(manager.getChannel('ch-dyn-shadow')).toBeUndefined();
    expect(manager.getChannel('ch-file-bad')).toBeUndefined();
    expect(manager.getChannel('ch-file-good')?.config.source).toBe('file');
    expect(logger.error).toHaveBeenCalled();

    // Removing the disabled override completely restores the dynamic channel
    const reloadRestore = await manager.reconcileFileChannels([
      makeFileChannel('ch-file-a', { pubgApiKey: 'file-a-key' }),
      makeFileChannel('ch-file-good', { pubgApiKey: 'file-good-key' }),
    ]);
    expect(reloadRestore.unchanged).toEqual(['ch-file-a', 'ch-file-good']);
    expect(manager.isFileManagedChannel('ch-dyn-shadow')).toBe(false);
    expect(manager.getChannel('ch-dyn-shadow')?.config.source).toBe('dynamic');
  });

  it('wires MatchReportCacheStore for !pubg last acceleration, resolves monthlySummaryEnabled, exposes getChannelRetentionPolicy, and warns on maxMatchAge >= processedMatchDays * 1440', async () => {
    const { db, channelStore } = setupDb();
    const matchCreatedAt = new Date(BASE_NOW_MS - 35 * 60_000).toISOString();
    let matchFetchCount = 0;
    let telemetryFetchCount = 0;

    const pubgKeyPool = new PubgKeyPool({
      fetchImpl: vi.fn(async (url: string) => {
        if (url.includes('/matches/match-cached-rt')) {
          matchFetchCount += 1;
          return makeJsonPubgResponse(makeMatchApiPayload('match-cached-rt', matchCreatedAt));
        }
        if (url.includes('telemetry-cdn.pubg.com')) {
          telemetryFetchCount += 1;
          return makeGzipTelemetryResponse([]);
        }
        return makeJsonPubgResponse(makePlayerApiPayload([]));
      }),
      nowMs: () => BASE_NOW_MS,
    });
    activePools.push(pubgKeyPool);
    const logger = createSilentLogger();

    const dynOff = channelStore.insertChannel({
      channelId: 'ch-dyn-monthly-off',
      guildId: 'g-1',
      ownerKookId: 'owner-1',
      pubgApiKey: 'key-dyn-1',
      monthlySummaryEnabled: false,
      maxMatchAgeMinutes: 15 * 1440,
      timezone: 'America/New_York',
    });
    channelStore.insertChannel({
      channelId: 'ch-dyn-disabled',
      guildId: 'g-2',
      ownerKookId: 'owner-2',
      pubgApiKey: 'key-dyn-2',
      enabled: false,
      monthlySummaryEnabled: true,
      timezone: 'Asia/Tokyo',
    });

    const manager = new ChannelManager({
      db,
      appConfig: makeAppConfig({
        monthlySummaryEnabled: true,
        retention: { matchCacheDays: 1, processedMatchDays: 15, dailyStatsMonths: 1, cleanupHour: 4 },
      }),
      defaults: makeDefaults(),
      fileChannels: [makeFileChannel('ch-file-cache', { maxMatchAgeMinutes: 22_000 })],
      channelStore,
      pubgKeyPool,
      matchCache: new PubgReadCache({ nowMs: () => BASE_NOW_MS }),
      telemetrySemaphore: new TelemetrySemaphore(1),
      cardRenderer: {
        render: vi.fn(async () => Buffer.from('png')),
        renderDailySummary: vi.fn(async () => Buffer.from('daily')),
        renderMonthlySummary: vi.fn(async () => Buffer.from('monthly')),
      },
      kookClient: {
        uploadAsset: vi.fn(async () => 'https://img.kookapp.cn/a.png'),
        sendChannelImage: vi.fn(async () => ({ msgId: 'm1' })),
        sendChannelMessage: vi.fn(async () => ({ msgId: 'm2' })),
      },
      logger,
      nowMs: () => BASE_NOW_MS,
      runPollersImmediatelyOnStart: false,
      maxStartupJitterMs: 0,
    });
    activeManagers.push(manager);

    await manager.startAll();

    // 1. maxMatchAgeMinutes >= processedMatchDays * 1440 warns for both file & dynamic channels
    const warnPayloads = (logger.warn as ReturnType<typeof vi.fn>).mock.calls
      .map((call) => call.join(' '))
      .join('\n');
    expect(warnPayloads).toContain('maxMatchAgeMinutes');
    expect(warnPayloads).toContain('ch-file-cache');
    expect(warnPayloads).toContain(dynOff.channelId);

    // 2. monthlySummaryEnabled forwarded & getter exposed
    const rtFile = manager.getChannel('ch-file-cache')!;
    const rtDynOff = manager.getChannel(dynOff.channelId)!;
    expect(rtFile.monthlySummaryEnabled).toBe(true);
    expect(rtDynOff.monthlySummaryEnabled).toBe(false);

    // 3. getChannelRetentionPolicy returns active policy, disabled policy (enabled: false), and undefined for missing
    expect(manager.getChannelRetentionPolicy('ch-file-cache')).toEqual({
      timezone: 'Asia/Shanghai',
      monthlySummaryEnabled: true,
      enabled: true,
    });
    expect(manager.getChannelRetentionPolicy(dynOff.channelId)).toEqual({
      timezone: 'America/New_York',
      monthlySummaryEnabled: false,
      enabled: true,
    });
    expect(manager.getChannelRetentionPolicy('ch-dyn-disabled')).toEqual({
      timezone: 'Asia/Tokyo',
      monthlySummaryEnabled: true,
      enabled: false,
    });
    expect(manager.getChannelRetentionPolicy('ch-nonexistent')).toBeUndefined();

    // 4. Non-degraded match is cached in match_report_cache; second !pubg last hits cache with 0 extra fetches
    rtFile.rosterStore.upsertPlayer({
      accountId: 'account.alice',
      pubgName: 'Alice',
      platform: 'steam',
    });
    const first = await rtFile.matchProcessor.processMatch('match-cached-rt', 'steam');
    expect(first.pushedRosters).toBe(1);
    expect(matchFetchCount).toBe(1);
    expect(telemetryFetchCount).toBe(1);

    const second = await rtFile.matchProcessor.processMatch('match-cached-rt', 'steam', {
      force: true,
      focusAccountId: 'account.alice',
    });
    expect(second.pushedRosters).toBe(1);
    expect(matchFetchCount).toBe(1);
    expect(telemetryFetchCount).toBe(1);
  });

  it('schedules monthly summary non-blockingly and waits for in-flight monthly push in ChannelRuntime.stop() to prevent hot-reload double sends (RF-8)', async () => {
    vi.useFakeTimers();
    const firstOfMonthAt10 = Date.parse('2026-12-01T10:05:00+08:00');
    vi.setSystemTime(firstOfMonthAt10);

    try {
      const { db, channelStore } = setupDb();
      const pubgKeyPool = new PubgKeyPool({
        fetchImpl: vi.fn(async () => makeJsonPubgResponse(makePlayerApiPayload([]))),
        nowMs: () => Date.now(),
      });
      activePools.push(pubgKeyPool);

      const dyn = channelStore.insertChannel({
        channelId: 'ch-monthly-lock',
        guildId: 'g-lock',
        ownerKookId: 'owner-lock',
        pubgApiKey: 'key-lock',
        monthlySummaryEnabled: true,
        timezone: 'Asia/Shanghai',
      });

      // Seed one November match record so scheduled push on Dec 1 10:05 actually renders
      const seedRt = new ChannelRuntime({
        db,
        config: makeFileChannel(dyn.channelId, { source: 'dynamic', timezone: 'Asia/Shanghai' }),
        pubgKeyPool,
        matchCache: new PubgReadCache(),
        telemetrySemaphore: new TelemetrySemaphore(1),
        cardRenderer: {
          render: vi.fn(async () => Buffer.from('png')),
          renderDailySummary: vi.fn(async () => Buffer.from('daily')),
          renderMonthlySummary: vi.fn(async () => Buffer.from('monthly')),
        },
        kookClient: {
          uploadAsset: vi.fn(async () => 'https://img.kookapp.cn/m.png'),
          sendChannelImage: vi.fn(async () => ({ msgId: 'm1' })),
          sendChannelMessage: vi.fn(async () => ({ msgId: 'm2' })),
        },
        nowMs: () => Date.now(),
      });
      seedRt.dailyStatsStore.recordMatchPlayerStats([
        {
          matchId: 'match-nov-1',
          rosterId: 'roster-nov-1',
          gamingDate: '2026-11-20',
          startedAtMs: Date.parse('2026-11-20T19:35:00+08:00'),
          finishedAtMs: Date.parse('2026-11-20T20:00:00+08:00'),
          durationSec: 1500,
          mapZh: '艾伦格',
          modeLabel: '四排 FPP',
          rank: 1,
          totalTeams: 25,
          won: true,
          accountId: 'account.alice',
          pubgName: 'Alice',
          displayName: '阿丽',
          kills: 5,
          assists: 2,
          deaths: 0,
          dbnos: 4,
          damageDealt: 600,
          revives: 1,
          survivalTimeSec: 1500,
          headshotKills: 2,
          longestKill: 200,
          heals: 3,
          boosts: 4,
          healAmount: 180,
          throwablePickups: 5,
          throwablesUsed: 3,
          throwableDamage: 120,
          throwableKills: 1,
          friendlyFireDamage: 0,
          diedOutsideSafeZone: false,
          selfKilled: false,
          telemetryDegraded: false,
        },
      ]);
      await seedRt.stop();

      let resolveRender!: (buf: Buffer) => void;
      let markRenderStarted!: () => void;
      const renderStarted = new Promise<void>((resolve) => {
        markRenderStarted = resolve;
      });
      const renderMonthlySummary = vi.fn(async () => {
        markRenderStarted();
        return new Promise<Buffer>((resolve) => {
          resolveRender = resolve;
        });
      });

      const sendChannelImage = vi.fn(async () => ({ msgId: 'monthly-img-1' }));

      const manager = new ChannelManager({
        db,
        appConfig: makeAppConfig({ monthlySummaryEnabled: true, monthlySummaryHour: 10 }),
        defaults: makeDefaults(),
        fileChannels: [],
        channelStore,
        pubgKeyPool,
        matchCache: new PubgReadCache(),
        telemetrySemaphore: new TelemetrySemaphore(1),
        cardRenderer: {
          render: vi.fn(async () => Buffer.from('png')),
          renderDailySummary: vi.fn(async () => Buffer.from('daily')),
          renderMonthlySummary,
        },
        kookClient: {
          uploadAsset: vi.fn(async () => 'https://img.kookapp.cn/monthly.png'),
          sendChannelImage,
          sendChannelMessage: vi.fn(async () => ({ msgId: 'txt' })),
        },
        logger: createSilentLogger(),
        nowMs: () => Date.now(),
        runPollersImmediatelyOnStart: false,
        maxStartupJitterMs: 0,
        monthlyInitialJitterMs: 1_000,
        monthlyCheckIntervalMs: 15 * 60_000,
      });
      activeManagers.push(manager);

      // startAll() must NOT block on the 1s jitter timer
      await manager.startAll();
      expect(renderMonthlySummary).not.toHaveBeenCalled();

      // Advance past jitter -> monthly render starts and stays in-flight
      await vi.advanceTimersByTimeAsync(1_000);
      await renderStarted;
      expect(renderMonthlySummary).toHaveBeenCalledTimes(1);

      // Trigger hot-reload while monthly report is still in flight
      let reloadResolved = false;
      const updatedRec = channelStore.updateChannel(dyn.channelId, { pollIntervalSec: 180 });
      const reloadPromise = manager.upsertDynamicChannel(updatedRec).then((rt) => {
        reloadResolved = true;
        return rt;
      });

      // Reload MUST wait for existing runtime's in-flight monthly push to finish
      await Promise.resolve();
      await Promise.resolve();
      expect(reloadResolved).toBe(false);

      resolveRender(Buffer.from('monthly-png'));
      await reloadPromise;
      expect(reloadResolved).toBe(true);
      expect(sendChannelImage).toHaveBeenCalledTimes(1);

      // Replacement runtime starts with jitter and sees monthly_summary_sent already recorded -> NO double push!
      await vi.advanceTimersByTimeAsync(1_500);
      expect(renderMonthlySummary).toHaveBeenCalledTimes(1);
      expect(sendChannelImage).toHaveBeenCalledTimes(1);

      await manager.stopAll();
      activeManagers.pop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
