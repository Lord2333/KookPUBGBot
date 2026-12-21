import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../src/config/env.js';
import type {
  KookWsClientOptions,
  WsLike,
  WsRawData,
} from '../../src/kook/ws-client.js';
import { MatchPoller } from '../../src/pipeline/poller.js';
import { PubgNotFoundError } from '../../src/pubg/client.js';
import type {
  PubgMatchDetail,
  PubgPlatform,
  PubgPlayerSummary,
} from '../../src/pubg/types.js';
import type { MatchReportViewModel } from '../../src/render/card-html.js';
import { openDatabase } from '../../src/storage/db.js';
import { MatchStore } from '../../src/storage/match-store.js';
import { RosterStore } from '../../src/storage/roster-store.js';
import {
  createApp,
  type AppLogger,
  type BotApp,
} from '../../src/index.js';

const BASE_NOW_MS = Date.parse('2026-12-12T12:00:00.000Z');

class FakeWebSocket implements WsLike {
  readyState = 1;
  readonly sent: string[] = [];
  readonly closeCalls: Array<{ code?: number; reason?: string }> = [];
  terminated = false;
  private readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.closeCalls.push({ code, reason });
  }

  terminate(): void {
    this.readyState = 3;
    this.terminated = true;
  }

  on(event: 'open', listener: () => void): this;
  on(event: 'message', listener: (data: WsRawData) => void): this;
  on(event: 'close', listener: (code: number, reason: Buffer | string) => void): this;
  on(event: 'error', listener: (error: Error) => void): this;
  on(event: string, listener: (...args: any[]) => void): this {
    const existing = this.listeners.get(event) ?? [];
    existing.push(listener);
    this.listeners.set(event, existing);
    return this;
  }

  emitOpen(): void {
    for (const listener of this.listeners.get('open') ?? []) {
      listener();
    }
  }

  emitFrame(frame: Record<string, unknown>): void {
    const raw = JSON.stringify(frame);
    for (const listener of this.listeners.get('message') ?? []) {
      listener(raw);
    }
  }
}

function createSilentLogger(): AppLogger & {
  info: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
  debug: ReturnType<typeof vi.fn>;
} {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
}

function makeConfig(dbPath: string, overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    kookBotToken: 'test-kook-token',
    kookChannelId: 'chan-pubg-1',
    pubgApiKey: 'test-pubg-key',
    pubgPlatform: 'steam',
    interactionMode: 'push_only',
    adviceMode: 'rules',
    pollIntervalSec: 120,
    pollSchedule: [],
    pollScheduleFilePath: './data/poll-schedule.json',
    pollActiveIdleMinutes: 26,
    maxMatchAgeMinutes: 60,
    includeIbr: true,
    includeArcade: false,
    includeCustom: false,
    adminKookIds: [],
    dbPath,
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
    ...overrides,
  };
}

function makeMockClients() {
  const pubgClient = {
    fetchPlayersByNames: vi.fn(
      async (_platform: PubgPlatform, _names: string[]): Promise<PubgPlayerSummary[]> => [],
    ),
    fetchPlayersByIds: vi.fn(
      async (_platform: PubgPlatform, _ids: string[]): Promise<PubgPlayerSummary[]> => [],
    ),
    fetchMatch: vi.fn(
      async (_platform: PubgPlatform, _matchId: string): Promise<PubgMatchDetail> => {
        throw new Error('Unexpected fetchMatch call');
      },
    ),
    openTelemetryStream: vi.fn(async (_url: string): Promise<ReadableStream<Uint8Array>> => {
      throw new Error('Unexpected openTelemetryStream call');
    }),
    checkApiStatus: vi.fn(async () => ({
      ok: true,
      latencyMs: 128,
      httpStatus: 200,
      proxyEnabled: false,
    })),
    close: vi.fn(async (): Promise<void> => {}),
  };

  const kookClient = {
    uploadAsset: vi.fn(async (_png: Buffer, _filename: string): Promise<string> => {
      return 'https://img.kookapp.cn/assets/test.png';
    }),
    sendChannelImage: vi.fn(async (_channelId: string, _url: string) => ({ msgId: 'img-1' })),
    sendChannelMessage: vi.fn(
      async (_channelId: string, _content: string, _quoteMsgId?: string) => ({ msgId: 'msg-1' }),
    ),
    getGatewayUrl: vi.fn(async (): Promise<string> => 'wss://gateway.kookapp.cn/ws?compress=0'),
  };

  const cardRenderer = {
    render: vi.fn(async (_vm: MatchReportViewModel): Promise<Buffer> => Buffer.from('png-bytes')),
    renderDailySummary: vi.fn(async (): Promise<Buffer> => Buffer.from('daily-png-bytes')),
    close: vi.fn(async (): Promise<void> => {}),
  };

  return { pubgClient, kookClient, cardRenderer };
}

describe('Application Bootstrap (Mode A / Mode B Lifecycle & Graceful Shutdown)', () => {
  const tempDirs: string[] = [];
  const activeApps: BotApp[] = [];
  const openDbs: DatabaseSync[] = [];

  function createTempDbPath(): string {
    const dir = mkdtempSync(join(tmpdir(), 'kook-pubg-bot-test-'));
    tempDirs.push(dir);
    return join(dir, 'bot.sqlite');
  }

  afterEach(async () => {
    vi.useRealTimers();
    while (activeApps.length > 0) {
      await activeApps.pop()!.stop();
    }
    while (openDbs.length > 0) {
      try {
        openDbs.pop()!.close();
      } catch {
        // Ignore already-closed test DB handles
      }
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  describe('Mode A (INTERACTION_MODE=push_only)', () => {
    it('resolves uncached seeds, reuses cached accountIds, syncs declaratively, baselines newly added players, recovers stale processing, starts poller, and never starts KookWsClient', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_NOW_MS);

      const dbPath = createTempDbPath();

      // Pre-seed SQLite with cached Alice (stays in config), Bob (removed from config),
      // and a crashed 'processing' match row from a previous run.
      const setupDb = openDatabase(dbPath);
      const setupRoster = new RosterStore(setupDb, () => new Date(BASE_NOW_MS - 60_000).toISOString());
      const setupMatches = new MatchStore(setupDb, () => BASE_NOW_MS - 60_000);
      setupRoster.upsertPlayer({
        accountId: 'account.alice',
        pubgName: 'Alice',
        platform: 'steam',
        displayName: '旧阿丽',
      });
      setupRoster.upsertPlayer({
        accountId: 'account.bob',
        pubgName: 'Bob',
        platform: 'steam',
        displayName: '老王',
      });
      expect(setupMatches.claimRosterMatch('match-crashed', 'roster-1')).toBe(true);
      setupDb.close();

      const { pubgClient, kookClient, cardRenderer } = makeMockClients();
      pubgClient.fetchPlayersByNames.mockResolvedValueOnce([
        {
          accountId: 'account.charlie',
          name: 'Charlie',
          platform: 'steam',
          matchIds: ['match-charlie-old-1', 'match-charlie-old-2'],
        },
      ]);
      pubgClient.fetchPlayersByIds.mockResolvedValue([
        {
          accountId: 'account.alice',
          name: 'Alice',
          platform: 'steam',
          matchIds: ['match-charlie-old-1'],
        },
        {
          accountId: 'account.charlie',
          name: 'Charlie',
          platform: 'steam',
          matchIds: ['match-charlie-old-1', 'match-charlie-old-2'],
        },
      ]);

      const createKookWsClient = vi.fn((_options: KookWsClientOptions) => ({
        start: vi.fn(async () => {}),
        stop: vi.fn(async () => {}),
      }));
      const logger = createSilentLogger();

      const config = makeConfig(dbPath, {
        interactionMode: 'push_only',
        pollIntervalSec: 60,
        seedPlayers: [
          { pubgName: 'Alice', displayName: '新阿丽' },
          { pubgName: 'Charlie', displayName: '查理' },
        ],
      });

      const app = await createApp(config, {
        logger,
        pubgClient,
        kookClient,
        cardRenderer,
        createKookWsClient,
        nowMs: () => Date.now(),
      });
      activeApps.push(app);

      await app.start();
      // Let the immediate startup poll cycle flush
      await vi.advanceTimersByTimeAsync(0);

      // 1. Only uncached Charlie was looked up by name; cached Alice was reused without API call
      expect(pubgClient.fetchPlayersByNames).toHaveBeenCalledTimes(1);
      expect(pubgClient.fetchPlayersByNames).toHaveBeenCalledWith('steam', ['Charlie']);

      // 2. Poller started and ran an immediate poll with Alice + Charlie (Bob deactivated)
      expect(pubgClient.fetchPlayersByIds).toHaveBeenCalledTimes(1);
      const [polledPlatform, polledIds] = pubgClient.fetchPlayersByIds.mock.calls[0]!;
      expect(polledPlatform).toBe('steam');
      expect(new Set(polledIds)).toEqual(new Set(['account.alice', 'account.charlie']));
      // Baselined Charlie matches were NOT fetched or pushed
      expect(pubgClient.fetchMatch).not.toHaveBeenCalled();

      // Advance one poll interval -> poller fires again
      await vi.advanceTimersByTimeAsync(60_000);
      expect(pubgClient.fetchPlayersByIds).toHaveBeenCalledTimes(2);

      // 3. Mode A must NEVER construct KookWsClient or call gateway API
      expect(createKookWsClient).not.toHaveBeenCalled();
      expect(kookClient.getGatewayUrl).not.toHaveBeenCalled();

      await app.stop();

      // 4. Verify persisted SQLite state: declarative sync, baselining, crash recovery
      const verifyDb = openDatabase(dbPath);
      openDbs.push(verifyDb);
      const verifyRoster = new RosterStore(verifyDb);
      const verifyMatches = new MatchStore(verifyDb);

      const active = verifyRoster.listActive();
      expect(active.map((p) => p.pubgName)).toEqual(['Alice', 'Charlie']);
      expect(verifyRoster.findByAccountId('account.alice')?.displayName).toBe('新阿丽');
      expect(verifyRoster.findByAccountId('account.bob')?.isActive).toBe(false);
      expect(verifyRoster.findByAccountId('account.charlie')?.displayName).toBe('查理');

      expect(verifyMatches.isMatchFullyDone('match-charlie-old-1')).toBe(true);
      expect(verifyMatches.isMatchFullyDone('match-charlie-old-2')).toBe(true);

      // Crashed 'processing' row was recovered to 'retry_pending' (so claimRosterMatch now succeeds!)
      const crashedRow = verifyDb
        .prepare("SELECT status FROM processed_matches WHERE match_id = 'match-crashed' AND roster_id = 'roster-1'")
        .get() as { status: string } | undefined;
      expect(crashedRow?.status).toBe('retry_pending');
      expect(verifyMatches.getStats().lastPollAt).not.toBeNull();
    });

    it('gracefully skips non-existent seed players on PubgNotFoundError without crashing startup', async () => {
      const dbPath = createTempDbPath();
      const { pubgClient, kookClient, cardRenderer } = makeMockClients();
      pubgClient.fetchPlayersByNames.mockRejectedValueOnce(
        new PubgNotFoundError('Not found', 'https://api.pubg.com/shards/steam/players'),
      );
      const logger = createSilentLogger();

      const app = await createApp(
        makeConfig(dbPath, {
          interactionMode: 'push_only',
          seedPlayers: [{ pubgName: 'GhostPlayer404' }],
        }),
        {
          logger,
          pubgClient,
          kookClient,
          cardRenderer,
          runPollerImmediatelyOnStart: false,
        },
      );
      activeApps.push(app);

      await expect(app.start()).resolves.toBeUndefined();
      expect(logger.warn).toHaveBeenCalled();
      expect(kookClient.getGatewayUrl).not.toHaveBeenCalled();
    });

    it('preserves existing active players, upserts/baselines resolved seeds, rejects start() on transient PUBG error, and syncs cleanly on subsequent boot', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_NOW_MS);

      const dbPath = createTempDbPath();
      const setupDb = openDatabase(dbPath);
      const setupRoster = new RosterStore(setupDb, () => new Date(BASE_NOW_MS - 60_000).toISOString());
      setupRoster.upsertPlayer({
        accountId: 'account.alice',
        pubgName: 'Alice',
        platform: 'steam',
        displayName: '阿丽',
      });
      setupRoster.upsertPlayer({
        accountId: 'account.bob',
        pubgName: 'Bob',
        platform: 'steam',
        displayName: '老王',
      });
      setupDb.close();

      // Boot 1: steam lookup succeeds for Charlie, kakao lookup hits transient 503 -> must NOT deactivate Bob
      const boot1 = makeMockClients();
      boot1.pubgClient.fetchPlayersByNames
        .mockResolvedValueOnce([
          {
            accountId: 'account.charlie',
            name: 'Charlie',
            platform: 'steam',
            matchIds: ['match-charlie-baseline-1'],
          },
        ])
        .mockRejectedValueOnce(new Error('HTTP 503 Service Unavailable'));
      const logger1 = createSilentLogger();

      const seedPlayers = [
        { pubgName: 'Alice', displayName: '阿丽', platform: 'steam' as const },
        { pubgName: 'Charlie', displayName: '查理', platform: 'steam' as const },
        { pubgName: 'KakaoFriend', displayName: '韩服好友', platform: 'kakao' as const },
      ];

      const app1 = await createApp(
        makeConfig(dbPath, {
          interactionMode: 'push_only',
          seedPlayers,
        }),
        {
          logger: logger1,
          pubgClient: boot1.pubgClient,
          kookClient: boot1.kookClient,
          cardRenderer: boot1.cardRenderer,
          nowMs: () => Date.now(),
        },
      );
      activeApps.push(app1);

      await expect(app1.start()).rejects.toThrow(/transient PUBG API error/i);
      expect(logger1.error).toHaveBeenCalledWith(
        expect.objectContaining({ mode: 'push_only', hadTransientError: true }),
        expect.any(String),
      );
      expect(vi.getTimerCount()).toBe(0);
      await app1.stop();
      activeApps.pop();

      // Verify existing active player Bob was NOT deactivated and Charlie WAS cached & baselined
      const midDb = openDatabase(dbPath);
      const midRoster = new RosterStore(midDb);
      const midMatches = new MatchStore(midDb);
      expect(midRoster.findByAccountId('account.bob')?.isActive).toBe(true);
      expect(midRoster.findByAccountId('account.alice')?.isActive).toBe(true);
      expect(midRoster.findByAccountId('account.charlie')?.isActive).toBe(true);
      expect(midMatches.isMatchFullyDone('match-charlie-baseline-1')).toBe(true);
      midDb.close();

      // Boot 2: PUBG recovers -> reuses cached Alice & Charlie, looks up only KakaoFriend, completes Mode A sync
      const boot2 = makeMockClients();
      boot2.pubgClient.fetchPlayersByNames.mockResolvedValueOnce([
        {
          accountId: 'account.kakao',
          name: 'KakaoFriend',
          platform: 'kakao',
          matchIds: ['match-kakao-baseline-1'],
        },
      ]);

      const app2 = await createApp(
        makeConfig(dbPath, {
          interactionMode: 'push_only',
          seedPlayers,
        }),
        {
          logger: createSilentLogger(),
          pubgClient: boot2.pubgClient,
          kookClient: boot2.kookClient,
          cardRenderer: boot2.cardRenderer,
          runPollerImmediatelyOnStart: false,
          nowMs: () => Date.now(),
        },
      );
      activeApps.push(app2);

      await expect(app2.start()).resolves.toBeUndefined();
      expect(boot2.pubgClient.fetchPlayersByNames).toHaveBeenCalledTimes(1);
      expect(boot2.pubgClient.fetchPlayersByNames).toHaveBeenCalledWith('kakao', ['KakaoFriend']);

      await app2.stop();
      activeApps.pop();

      const finalDb = openDatabase(dbPath);
      openDbs.push(finalDb);
      const finalRoster = new RosterStore(finalDb);
      const finalMatches = new MatchStore(finalDb);
      expect(finalRoster.findByAccountId('account.bob')?.isActive).toBe(false);
      expect(new Set(finalRoster.listActive().map((p) => p.pubgName))).toEqual(
        new Set(['Alice', 'Charlie', 'KakaoFriend']),
      );
      expect(finalMatches.isMatchFullyDone('match-kakao-baseline-1')).toBe(true);
    });
  });

  describe('Mode B (INTERACTION_MODE=interactive)', () => {
    it('seeds once on fresh DB, skips seed resolution on subsequent boot, baselines seeded players, starts poller and KookWsClient wired to KookCommandHandler', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_NOW_MS);

      const dbPath = createTempDbPath();

      // === First Boot (fresh DB) ===
      const boot1Mocks = makeMockClients();
      boot1Mocks.pubgClient.fetchPlayersByNames.mockResolvedValueOnce([
        {
          accountId: 'account.alice',
          name: 'Alice',
          platform: 'steam',
          matchIds: ['match-seed-1', 'match-seed-2'],
        },
        {
          accountId: 'account.bob',
          name: 'Bob',
          platform: 'steam',
          matchIds: ['match-seed-3'],
        },
      ]);
      boot1Mocks.pubgClient.fetchPlayersByIds.mockResolvedValue([]);

      const createdSockets1: FakeWebSocket[] = [];
      const logger1 = createSilentLogger();

      const app1 = await createApp(
        makeConfig(dbPath, {
          interactionMode: 'interactive',
          pollIntervalSec: 120,
          seedPlayers: [
            { pubgName: 'Alice', displayName: '阿丽' },
            { pubgName: 'Bob', displayName: '老王' },
          ],
        }),
        {
          logger: logger1,
          pubgClient: boot1Mocks.pubgClient,
          kookClient: boot1Mocks.kookClient,
          cardRenderer: boot1Mocks.cardRenderer,
          createWebSocket: (url) => {
            const ws = new FakeWebSocket(url);
            createdSockets1.push(ws);
            return ws;
          },
          nowMs: () => Date.now(),
        },
      );
      activeApps.push(app1);

      await app1.start();
      await vi.advanceTimersByTimeAsync(0);

      // Seeded via fetchPlayersByNames once on fresh DB
      expect(boot1Mocks.pubgClient.fetchPlayersByNames).toHaveBeenCalledTimes(1);
      expect(boot1Mocks.pubgClient.fetchPlayersByNames).toHaveBeenCalledWith('steam', ['Alice', 'Bob']);

      // Poller started and ran immediately
      expect(boot1Mocks.pubgClient.fetchPlayersByIds).toHaveBeenCalledTimes(1);

      // KookWsClient started and connected to gateway
      expect(boot1Mocks.kookClient.getGatewayUrl).toHaveBeenCalledTimes(1);
      expect(createdSockets1).toHaveLength(1);

      // Complete HELLO handshake and exercise wired KookCommandHandler through live WS frames
      const ws1 = createdSockets1[0]!;
      ws1.emitOpen();
      ws1.emitFrame({ s: 1, d: { code: 0, session_id: 'sess-boot-1' } });

      // Send `!pubg remove Bob` via WebSocket event to verify real command handler wiring
      ws1.emitFrame({
        s: 0,
        sn: 1,
        d: {
          channel_type: 'GROUP',
          type: 9,
          target_id: 'chan-pubg-1',
          author_id: 'kook-admin-1',
          content: '!pubg remove Bob',
          msg_id: 'msg-remove-bob',
          msg_timestamp: BASE_NOW_MS,
          extra: {
            type: 9,
            author: { id: 'kook-admin-1', username: 'Admin', bot: false },
          },
        },
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(boot1Mocks.kookClient.sendChannelMessage).toHaveBeenCalledWith(
        'chan-pubg-1',
        expect.stringContaining('已将玩家「Bob」移出监控名单'),
        'msg-remove-bob',
      );

      // Send `!pubg list` via WebSocket event -> confirms only Alice remains active
      ws1.emitFrame({
        s: 0,
        sn: 2,
        d: {
          channel_type: 'GROUP',
          type: 9,
          target_id: 'chan-pubg-1',
          author_id: 'kook-user-2',
          content: '!pubg list',
          msg_id: 'msg-list-1',
          msg_timestamp: BASE_NOW_MS + 1000,
          extra: {
            type: 9,
            author: { id: 'kook-user-2', username: 'Member', bot: false },
          },
        },
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(boot1Mocks.kookClient.sendChannelMessage).toHaveBeenLastCalledWith(
        'chan-pubg-1',
        expect.stringContaining('Alice（备注：阿丽）'),
        'msg-list-1',
      );
      const listReplyText = boot1Mocks.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1] as string;
      expect(listReplyText).not.toContain('Bob');

      await app1.stop();
      activeApps.pop();

      // Confirm seeded matches were baselined and initial_seed_completed='1'
      const checkDb1 = openDatabase(dbPath);
      const checkMatches1 = new MatchStore(checkDb1);
      const checkRoster1 = new RosterStore(checkDb1);
      expect(checkRoster1.isInitialSeedCompleted()).toBe(true);
      expect(checkMatches1.isMatchFullyDone('match-seed-1')).toBe(true);
      expect(checkMatches1.isMatchFullyDone('match-seed-2')).toBe(true);
      expect(checkMatches1.isMatchFullyDone('match-seed-3')).toBe(true);
      checkDb1.close();

      // === Second Boot (same SQLite DB, config still has Bob and even adds Charlie) ===
      const boot2Mocks = makeMockClients();
      boot2Mocks.pubgClient.fetchPlayersByIds.mockResolvedValue([]);
      const createdSockets2: FakeWebSocket[] = [];
      const logger2 = createSilentLogger();

      const app2 = await createApp(
        makeConfig(dbPath, {
          interactionMode: 'interactive',
          pollIntervalSec: 120,
          seedPlayers: [
            { pubgName: 'Alice', displayName: '阿丽' },
            { pubgName: 'Bob', displayName: '老王' },
            { pubgName: 'Charlie', displayName: '新人' },
          ],
        }),
        {
          logger: logger2,
          pubgClient: boot2Mocks.pubgClient,
          kookClient: boot2Mocks.kookClient,
          cardRenderer: boot2Mocks.cardRenderer,
          createWebSocket: (url) => {
            const ws = new FakeWebSocket(url);
            createdSockets2.push(ws);
            return ws;
          },
          nowMs: () => Date.now(),
        },
      );
      activeApps.push(app2);

      await app2.start();
      await vi.advanceTimersByTimeAsync(0);

      // MUST skip seed resolution completely on subsequent boot (ZERO fetchPlayersByNames calls!)
      expect(boot2Mocks.pubgClient.fetchPlayersByNames).not.toHaveBeenCalled();

      // Poller only polls Alice (Bob stays deactivated; Charlie was not imported)
      expect(boot2Mocks.pubgClient.fetchPlayersByIds).toHaveBeenCalledTimes(1);
      expect(boot2Mocks.pubgClient.fetchPlayersByIds).toHaveBeenCalledWith('steam', ['account.alice']);

      // WebSocket still started on subsequent boot
      expect(boot2Mocks.kookClient.getGatewayUrl).toHaveBeenCalledTimes(1);
      expect(createdSockets2).toHaveLength(1);

      await app2.stop();
    });
  });

  describe('Graceful shutdown (stop())', () => {
    it('cleanly stops WebSocket, stops poller, closes renderer, closes PubgClient, closes SQLite DB, and leaves zero hanging timers (idempotently)', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_NOW_MS);

      const db = openDatabase(':memory:');
      openDbs.push(db);
      const { pubgClient, kookClient, cardRenderer } = makeMockClients();
      const sockets: FakeWebSocket[] = [];
      const logger = createSilentLogger();

      const app = await createApp(
        makeConfig(':memory:', {
          interactionMode: 'interactive',
          adviceMode: 'llm', // also verifies llm warning + fallback works cleanly at bootstrap
          pollIntervalSec: 30,
          seedPlayers: [],
        }),
        {
          db,
          logger,
          pubgClient,
          kookClient,
          cardRenderer,
          createWebSocket: (url) => {
            const ws = new FakeWebSocket(url);
            sockets.push(ws);
            return ws;
          },
          nowMs: () => Date.now(),
        },
      );
      activeApps.push(app);

      await app.start();
      await vi.advanceTimersByTimeAsync(0);

      // Complete HELLO so heartbeat timers are also armed in KookWsClient
      const ws = sockets[0]!;
      ws.emitOpen();
      ws.emitFrame({ s: 1, d: { code: 0, session_id: 'sess-shutdown' } });

      // Both poller interval timer and WS ping timer are active
      expect(vi.getTimerCount()).toBeGreaterThanOrEqual(2);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('ADVICE_MODE=llm'));

      // Stop twice (concurrent + sequential) to confirm full idempotency
      await Promise.all([app.stop(), app.stop()]);
      await app.stop();

      // WebSocket closed, renderer closed, PubgClient closed exactly once
      expect(ws.closeCalls).toHaveLength(1);
      expect(cardRenderer.close).toHaveBeenCalledTimes(1);
      expect(pubgClient.close).toHaveBeenCalledTimes(1);

      // SQLite DB is closed (attempting to query throws)
      expect(() => db.prepare('SELECT 1').get()).toThrow();

      // Zero hanging timers remain
      expect(vi.getTimerCount()).toBe(0);

      // Advancing timers triggers zero additional polls or gateway calls
      const prevPollCalls = pubgClient.fetchPlayersByIds.mock.calls.length;
      const prevGatewayCalls = kookClient.getGatewayUrl.mock.calls.length;
      await vi.advanceTimersByTimeAsync(180_000);
      expect(pubgClient.fetchPlayersByIds).toHaveBeenCalledTimes(prevPollCalls);
      expect(kookClient.getGatewayUrl).toHaveBeenCalledTimes(prevGatewayCalls);
    });

    it('stops cleanly in Mode A even when overridden PubgClient does not expose close()', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_NOW_MS);

      const db = openDatabase(':memory:');
      openDbs.push(db);
      const { pubgClient, kookClient, cardRenderer } = makeMockClients();
      const { close: _omittedClose, ...pubgClientWithoutClose } = pubgClient;

      const app = await createApp(
        makeConfig(':memory:', {
          interactionMode: 'push_only',
          pollIntervalSec: 45,
        }),
        {
          db,
          logger: createSilentLogger(),
          pubgClient: pubgClientWithoutClose,
          kookClient,
          cardRenderer,
        },
      );
      activeApps.push(app);

      await app.start();
      expect(vi.getTimerCount()).toBeGreaterThanOrEqual(1);

      await app.stop();
      expect(cardRenderer.close).toHaveBeenCalledTimes(1);
      expect(() => db.prepare('SELECT 1').get()).toThrow();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('handles stop() safely while start() is awaiting seed resolution without leaking timers or throwing DB errors', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_NOW_MS);

      const db = openDatabase(':memory:');
      openDbs.push(db);
      const { pubgClient, kookClient, cardRenderer } = makeMockClients();

      let resolveLookup!: (value: PubgPlayerSummary[]) => void;
      pubgClient.fetchPlayersByNames.mockImplementationOnce(
        () =>
          new Promise<PubgPlayerSummary[]>((resolve) => {
            resolveLookup = resolve;
          }),
      );

      const createKookWsClient = vi.fn((_options: KookWsClientOptions) => ({
        start: vi.fn(async () => {}),
        stop: vi.fn(async () => {}),
      }));

      const app = await createApp(
        makeConfig(':memory:', {
          interactionMode: 'interactive',
          seedPlayers: [{ pubgName: 'SlowPlayer' }],
        }),
        {
          db,
          logger: createSilentLogger(),
          pubgClient,
          kookClient,
          cardRenderer,
          createKookWsClient,
        },
      );
      activeApps.push(app);

      const startPromise = app.start();
      const stopPromise = app.stop();

      resolveLookup([
        {
          accountId: 'account.slow',
          name: 'SlowPlayer',
          platform: 'steam',
          matchIds: ['m-slow-1'],
        },
      ]);

      await expect(startPromise).resolves.toBeUndefined();
      await expect(stopPromise).resolves.toBeUndefined();

      const wsMock = createKookWsClient.mock.results[0]?.value as
        | { start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> }
        | undefined;
      expect(wsMock?.start).not.toHaveBeenCalled();
      expect(wsMock?.stop).toHaveBeenCalledTimes(1);
      expect(pubgClient.fetchPlayersByIds).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('stops MatchPoller and leaves zero dangling timers when wsClient.start() rejects during start()', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_NOW_MS);

      const db = openDatabase(':memory:');
      openDbs.push(db);
      const { pubgClient, kookClient, cardRenderer } = makeMockClients();
      const wsStop = vi.fn(async () => {});
      const wsStart = vi.fn(async () => {
        throw new Error('WS gateway boot failure');
      });

      const pollerStopSpy = vi.spyOn(MatchPoller.prototype, 'stop');

      try {
        const app = await createApp(
          makeConfig(':memory:', {
            interactionMode: 'interactive',
            pollIntervalSec: 30,
            seedPlayers: [],
          }),
          {
            db,
            logger: createSilentLogger(),
            pubgClient,
            kookClient,
            cardRenderer,
            createKookWsClient: () => ({ start: wsStart, stop: wsStop }),
            runPollerImmediatelyOnStart: false,
            nowMs: () => Date.now(),
          },
        );
        activeApps.push(app);

        await expect(app.start()).rejects.toThrow('WS gateway boot failure');

        // Poller and WS client must already be stopped before caller ever calls app.stop()
        expect(pollerStopSpy).toHaveBeenCalledTimes(1);
        expect(wsStop).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);

        // Advancing timers must not trigger any leaked poll intervals
        await vi.advanceTimersByTimeAsync(180_000);
        expect(pubgClient.fetchPlayersByIds).not.toHaveBeenCalled();
      } finally {
        pollerStopSpy.mockRestore();
      }
    });
  });

  describe('Seed edge cases & concrete wiring smoke tests', () => {
    it('reuses cached accountId and baselines missed matches when reactivating a previously deactivated Mode A player', async () => {
      const dbPath = createTempDbPath();
      const setupDb = openDatabase(dbPath);
      const setupRoster = new RosterStore(setupDb);
      setupRoster.upsertPlayer({
        accountId: 'account.bob',
        pubgName: 'Bob',
        platform: 'steam',
        displayName: '老王',
      });
      setupRoster.deactivateByPubgName('Bob', 'steam');
      setupDb.close();

      const { pubgClient, kookClient, cardRenderer } = makeMockClients();
      pubgClient.fetchPlayersByIds.mockResolvedValueOnce([
        {
          accountId: 'account.bob',
          name: 'Bob',
          platform: 'steam',
          matchIds: ['match-missed-while-inactive'],
        },
      ]);

      const app = await createApp(
        makeConfig(dbPath, {
          interactionMode: 'push_only',
          seedPlayers: [{ pubgName: 'bob', displayName: '回归老王' }],
        }),
        {
          logger: createSilentLogger(),
          pubgClient,
          kookClient,
          cardRenderer,
          runPollerImmediatelyOnStart: false,
        },
      );
      activeApps.push(app);

      await app.start();
      await app.stop();

      expect(pubgClient.fetchPlayersByNames).not.toHaveBeenCalled();
      expect(pubgClient.fetchPlayersByIds).toHaveBeenCalledWith('steam', ['account.bob']);

      const verifyDb = openDatabase(dbPath);
      openDbs.push(verifyDb);
      expect(new RosterStore(verifyDb).findByAccountId('account.bob')).toMatchObject({
        isActive: true,
        displayName: '回归老王',
      });
      expect(new MatchStore(verifyDb).isMatchFullyDone('match-missed-while-inactive')).toBe(true);
    });

    it('groups uncached seed lookups by platform and retries Mode B initial seed after a transient API failure', async () => {
      const dbPath = createTempDbPath();

      // First boot hits transient error -> initial_seed_completed stays false
      const boot1 = makeMockClients();
      boot1.pubgClient.fetchPlayersByNames
        .mockResolvedValueOnce([
          {
            accountId: 'account.alice',
            name: 'Alice',
            platform: 'steam',
            matchIds: ['m-steam-1'],
          },
        ])
        .mockRejectedValueOnce(new Error('HTTP 503 Service Unavailable'));

      const wsStub1 = { start: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
      const app1 = await createApp(
        makeConfig(dbPath, {
          interactionMode: 'interactive',
          seedPlayers: [
            { pubgName: 'Alice', platform: 'steam' },
            { pubgName: 'KakaoFriend', platform: 'kakao' },
          ],
        }),
        {
          logger: createSilentLogger(),
          pubgClient: boot1.pubgClient,
          kookClient: boot1.kookClient,
          cardRenderer: boot1.cardRenderer,
          createKookWsClient: () => wsStub1,
          runPollerImmediatelyOnStart: false,
        },
      );
      activeApps.push(app1);

      await app1.start();
      await app1.stop();
      activeApps.pop();

      expect(boot1.pubgClient.fetchPlayersByNames).toHaveBeenCalledWith('steam', ['Alice']);
      expect(boot1.pubgClient.fetchPlayersByNames).toHaveBeenCalledWith('kakao', ['KakaoFriend']);

      const midDb = openDatabase(dbPath);
      const midRoster = new RosterStore(midDb);
      expect(midRoster.isInitialSeedCompleted()).toBe(false);
      expect(midRoster.listActive().map((p) => p.pubgName)).toEqual(['Alice']);
      midDb.close();

      // Second boot reuses cached Alice and resolves only KakaoFriend, then marks initial_seed_completed='1'
      const boot2 = makeMockClients();
      boot2.pubgClient.fetchPlayersByNames.mockResolvedValueOnce([
        {
          accountId: 'account.kakao',
          name: 'KakaoFriend',
          platform: 'kakao',
          matchIds: ['m-kakao-1'],
        },
      ]);

      const wsStub2 = { start: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
      const app2 = await createApp(
        makeConfig(dbPath, {
          interactionMode: 'interactive',
          seedPlayers: [
            { pubgName: 'Alice', platform: 'steam' },
            { pubgName: 'KakaoFriend', platform: 'kakao' },
          ],
        }),
        {
          logger: createSilentLogger(),
          pubgClient: boot2.pubgClient,
          kookClient: boot2.kookClient,
          cardRenderer: boot2.cardRenderer,
          createKookWsClient: () => wsStub2,
          runPollerImmediatelyOnStart: false,
        },
      );
      activeApps.push(app2);

      await app2.start();
      await app2.stop();

      expect(boot2.pubgClient.fetchPlayersByNames).toHaveBeenCalledTimes(1);
      expect(boot2.pubgClient.fetchPlayersByNames).toHaveBeenCalledWith('kakao', ['KakaoFriend']);

      const finalDb = openDatabase(dbPath);
      openDbs.push(finalDb);
      const finalRoster = new RosterStore(finalDb);
      const finalMatches = new MatchStore(finalDb);
      expect(finalRoster.isInitialSeedCompleted()).toBe(true);
      expect(finalRoster.listActive().map((p) => p.pubgName)).toEqual(['Alice', 'KakaoFriend']);
      expect(finalMatches.isMatchFullyDone('m-steam-1')).toBe(true);
      expect(finalMatches.isMatchFullyDone('m-kakao-1')).toBe(true);
    });

    it('constructs and tears down all default concrete dependencies cleanly in Mode A and Mode B (including PubgClient proxy)', async () => {
      const modeAApp = await createApp(
        makeConfig(':memory:', {
          interactionMode: 'push_only',
          pubgHttpProxy: 'http://127.0.0.1:7890',
          logLevel: 'silent',
        }),
      );
      await expect(modeAApp.stop()).resolves.toBeUndefined();

      const modeBApp = await createApp(
        makeConfig(':memory:', {
          interactionMode: 'interactive',
          adviceMode: 'off',
          pubgHttpProxy: 'http://127.0.0.1:7890',
          logLevel: 'silent',
        }),
      );
      await expect(modeBApp.stop()).resolves.toBeUndefined();
    });

    it('runs GitHub package.json update checker on startup, notifies KOOK channel once with release link, and cleans up timers on stop()', async () => {
      vi.useFakeTimers();
      const dbPath = createTempDbPath();
      const fetchCalls: string[] = [];

      const updateCheckFetch = vi.fn(async (url: string | URL) => {
        fetchCalls.push(String(url));
        return new Response(JSON.stringify({ name: 'kook-pubg-bot', version: '1.0.3' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });

      const boot1 = makeMockClients();
      const app1 = await createApp(
        makeConfig(dbPath, {
          interactionMode: 'push_only',
          updateCheckEnabled: true,
          updateCheckRepo: 'Lord2333/KookPUBGBot',
          updateCheckBranch: 'main',
          updateCheckIntervalHours: 6,
        }),
        {
          logger: createSilentLogger(),
          pubgClient: boot1.pubgClient,
          kookClient: boot1.kookClient,
          cardRenderer: boot1.cardRenderer,
          runPollerImmediatelyOnStart: false,
          updateCheckFetch,
        },
      );
      activeApps.push(app1);

      await app1.start();
      await vi.advanceTimersByTimeAsync(0);

      expect(fetchCalls).toEqual([
        'https://raw.githubusercontent.com/Lord2333/KookPUBGBot/main/package.json',
      ]);
      expect(boot1.kookClient.sendChannelMessage).toHaveBeenCalledTimes(1);
      const [chanId, msg] = boot1.kookClient.sendChannelMessage.mock.calls[0] as unknown as [
        string,
        string,
      ];
      expect(chanId).toBe('chan-pubg-1');
      expect(msg).toContain('v1.0.2');
      expect(msg).toContain('v1.0.3');
      expect(msg).toContain('https://github.com/Lord2333/KookPUBGBot/releases/latest');

      await app1.stop();
      activeApps.pop();
      expect(vi.getTimerCount()).toBe(0);

      // Second boot on same SQLite DB must NOT re-send the same 1.0.2 update notice
      const boot2 = makeMockClients();
      const app2 = await createApp(
        makeConfig(dbPath, {
          interactionMode: 'push_only',
          updateCheckEnabled: true,
          updateCheckRepo: 'Lord2333/KookPUBGBot',
          updateCheckBranch: 'main',
          updateCheckIntervalHours: 6,
        }),
        {
          logger: createSilentLogger(),
          pubgClient: boot2.pubgClient,
          kookClient: boot2.kookClient,
          cardRenderer: boot2.cardRenderer,
          runPollerImmediatelyOnStart: false,
          updateCheckFetch,
        },
      );
      activeApps.push(app2);

      await app2.start();
      await vi.advanceTimersByTimeAsync(0);

      expect(boot2.kookClient.sendChannelMessage).not.toHaveBeenCalled();

      await app2.stop();
      activeApps.pop();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('sends KMarkdown startup online notice on boot, survives KOOK notification error cleanly, and wires uptime + PUBG latency into !pubg status', async () => {
      vi.useFakeTimers();
      // Saturday 2026-12-12 20:00:00 CST (evening 5m schedule slot)
      const startMs = Date.parse('2026-12-12T20:00:00+08:00');
      vi.setSystemTime(startMs);

      const dbPath = createTempDbPath();
      const { pubgClient, kookClient, cardRenderer } = makeMockClients();
      const sockets: FakeWebSocket[] = [];
      const logger = createSilentLogger();

      const app = await createApp(
        makeConfig(dbPath, {
          interactionMode: 'interactive',
          startupNotifyEnabled: true,
          pollIntervalSec: 120,
          pollSchedule: [
            { cron: '0 1 * * *', intervalSec: 3600 },
            { cron: '0 18 * * *', intervalSec: 300 },
          ],
          pollActiveIdleMinutes: 26,
        }),
        {
          logger,
          pubgClient,
          kookClient,
          cardRenderer,
          createWebSocket: (url) => {
            const ws = new FakeWebSocket(url);
            sockets.push(ws);
            return ws;
          },
          nowMs: () => Date.now(),
          runPollerImmediatelyOnStart: false,
          currentVersion: '1.0.2',
        },
      );
      activeApps.push(app);

      await app.start();

      // Startup KMarkdown notice sent to channel with version, mode, schedule, and command tip
      expect(kookClient.sendChannelMessage).toHaveBeenCalledTimes(1);
      const [chanId, onlineMsg] = kookClient.sendChannelMessage.mock.calls[0] as [string, string];
      expect(chanId).toBe('chan-pubg-1');
      expect(onlineMsg).toContain('**🚀 KookPUBGBot 已上线运行** `v1.0.2`');
      expect(onlineMsg).toContain('---');
      expect(onlineMsg).toContain('`interactive`');
      expect(onlineMsg).toContain('`5 分钟`');
      expect(onlineMsg).toContain('`0 18 * * *`');
      expect(onlineMsg).toContain('`2026-12-12 20:00:00`');
      expect(onlineMsg).toContain('!pubg start');
      expect(onlineMsg).toContain('!pubg status');

      // Advance clock 3m 25s, then emit !pubg status over WebSocket
      const ws = sockets[0]!;
      ws.emitOpen();
      ws.emitFrame({ s: 1, d: { code: 0, session_id: 'sess-online-status' } });

      vi.setSystemTime(startMs + (3 * 60 + 25) * 1000);
      ws.emitFrame({
        s: 0,
        sn: 1,
        d: {
          channel_type: 'GROUP',
          type: 9,
          target_id: 'chan-pubg-1',
          author_id: 'user-42',
          content: '!pubg status',
          msg_id: 'msg-status-live',
          msg_timestamp: Date.now(),
          extra: { type: 9, author: { id: 'user-42', username: 'Player42', bot: false } },
        },
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(pubgClient.checkApiStatus).toHaveBeenCalledTimes(1);
      expect(kookClient.sendChannelMessage).toHaveBeenCalledTimes(2);
      const statusMsg = kookClient.sendChannelMessage.mock.calls[1]![1] as string;
      expect(statusMsg).toContain('**📊 PUBG 战绩机器人运行状态** `v1.0.2`');
      expect(statusMsg).toContain('**本次运行时长**：`3 分 25 秒`');
      expect(statusMsg).toContain('**PUBG API 连通性**：✅ 正常 · 延迟 `128 ms`（直连）');
      expect(statusMsg).toContain('**当前检测频率**：`5 分钟`');

      // Emit !pubg start -> switches live poller immediately to 2-min fast polling for 26 min
      ws.emitFrame({
        s: 0,
        sn: 2,
        d: {
          channel_type: 'GROUP',
          type: 9,
          target_id: 'chan-pubg-1',
          author_id: 'user-42',
          content: '!pubg start',
          msg_id: 'msg-start-live',
          msg_timestamp: Date.now(),
          extra: { type: 9, author: { id: 'user-42', username: 'Player42', bot: false } },
        },
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(kookClient.sendChannelMessage).toHaveBeenCalledTimes(3);
      const startReply = kookClient.sendChannelMessage.mock.calls[2]![1] as string;
      expect(startReply).toContain('已切换至高频检测模式');
      expect(startReply).toContain('`2 分钟`');
      expect(startReply).toContain('`26` 分钟');

      // Follow-up !pubg status now reports active_boost (2 min fast polling)
      ws.emitFrame({
        s: 0,
        sn: 3,
        d: {
          channel_type: 'GROUP',
          type: 9,
          target_id: 'chan-pubg-1',
          author_id: 'user-42',
          content: '!pubg status',
          msg_id: 'msg-status-after-start',
          msg_timestamp: Date.now(),
          extra: { type: 9, author: { id: 'user-42', username: 'Player42', bot: false } },
        },
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(kookClient.sendChannelMessage).toHaveBeenCalledTimes(4);
      const boostedStatusMsg = kookClient.sendChannelMessage.mock.calls[3]![1] as string;
      expect(boostedStatusMsg).toContain('**当前检测频率**：`2 分钟`（🔥 对局活跃加速');

      await app.stop();
      activeApps.pop();

      // Startup notice failure must be non-fatal (logs warning and app still starts cleanly)
      const failMocks = makeMockClients();
      failMocks.kookClient.sendChannelMessage.mockRejectedValueOnce(new Error('KOOK 502'));
      const failLogger = createSilentLogger();
      const appFailNotice = await createApp(
        makeConfig(createTempDbPath(), {
          interactionMode: 'push_only',
          startupNotifyEnabled: true,
        }),
        {
          logger: failLogger,
          pubgClient: failMocks.pubgClient,
          kookClient: failMocks.kookClient,
          cardRenderer: failMocks.cardRenderer,
          runPollerImmediatelyOnStart: false,
        },
      );
      activeApps.push(appFailNotice);
      await expect(appFailNotice.start()).resolves.toBeUndefined();
      expect(failLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ channelId: 'chan-pubg-1' }),
        expect.stringContaining('startup online notification'),
      );
      await appFailNotice.stop();
      activeApps.pop();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('auto-pushes Daily Battle Summary ("今日战况") after 26 min idle post-match without duplicating, and supports manual !pubg today', async () => {
      vi.useFakeTimers();
      // 2026-12-15 20:00:00 CST (evening 5m schedule slot -> accelerates to 2m after match)
      const startMs = Date.parse('2026-12-15T20:00:00+08:00');
      vi.setSystemTime(startMs);

      const dbPath = createTempDbPath();
      const { pubgClient, kookClient, cardRenderer } = makeMockClients();
      let capturedOnEvent: KookWsClientOptions['onEvent'] | null = null;
      const logger = createSilentLogger();

      // Seed Alice with no historical matches
      pubgClient.fetchPlayersByNames.mockResolvedValueOnce([
        { accountId: 'acc-alice', name: 'Alice', platform: 'steam', matchIds: [] },
      ]);

      // First poll discovers match-e2e-1; subsequent polls see no new matches
      pubgClient.fetchPlayersByIds.mockResolvedValue([
        { accountId: 'acc-alice', name: 'Alice', platform: 'steam', matchIds: ['match-e2e-1'] },
      ]);
      pubgClient.fetchMatch.mockResolvedValue({
        matchId: 'match-e2e-1',
        platform: 'steam',
        createdAt: new Date(startMs - 20 * 60_000).toISOString(),
        durationSec: 1140,
        mapName: 'Baltic_Main',
        gameMode: 'squad',
        matchType: 'official',
        isCustomMatch: false,
        telemetryUrl: null,
        rosters: [
          {
            rosterId: 'roster-e2e-1',
            teamId: 1,
            rank: 1,
            won: true,
            participants: [
              {
                accountId: 'acc-alice',
                name: 'Alice',
                kills: 6,
                assists: 2,
                dbnos: 5,
                damageDealt: 780,
                revives: 1,
                survivalTimeSec: 1140,
                headshotKills: 2,
                longestKill: 210,
                winPlace: 1,
                heals: 4,
                boosts: 5,
                deathType: 'alive',
              },
            ],
          },
        ],
      });

      const app = await createApp(
        makeConfig(dbPath, {
          interactionMode: 'interactive',
          startupNotifyEnabled: false,
          dailySummaryEnabled: true,
          seedPlayers: [{ pubgName: 'Alice', displayName: '阿丽' }],
          pollIntervalSec: 120,
          pollSchedule: [{ cron: '0 18 * * *', intervalSec: 300 }],
          pollActiveIdleMinutes: 26,
        }),
        {
          logger,
          pubgClient,
          kookClient,
          cardRenderer,
          createKookWsClient: (wsOpts) => {
            capturedOnEvent = wsOpts.onEvent;
            return {
              start: vi.fn(async () => {}),
              stop: vi.fn(async () => {}),
            };
          },
          nowMs: () => Date.now(),
          runPollerImmediatelyOnStart: true,
        },
      );
      activeApps.push(app);

      await app.start();
      await vi.advanceTimersByTimeAsync(0);

      // Match card pushed once; daily summary NOT yet pushed
      expect(cardRenderer.render).toHaveBeenCalledTimes(1);
      expect(cardRenderer.renderDailySummary).toHaveBeenCalledTimes(0);

      // Advance 24 minutes (12 fast polls of 2 min each) -> still inside 26-min idle window
      for (let i = 0; i < 12; i += 1) {
        await vi.advanceTimersByTimeAsync(120_000);
      }
      expect(cardRenderer.renderDailySummary).toHaveBeenCalledTimes(0);

      // Advance final 2 minutes (total 26 min idle since match finished) -> auto-pushes 今日战况 once!
      await vi.advanceTimersByTimeAsync(120_000);
      expect(cardRenderer.renderDailySummary).toHaveBeenCalledTimes(1);
      expect(kookClient.uploadAsset).toHaveBeenLastCalledWith(
        expect.any(Buffer),
        'pubg-daily-summary-2026-12-15.png',
      );
      expect(kookClient.sendChannelImage).toHaveBeenCalledTimes(2);

      // Further idle polls (e.g. 20 minutes) must NOT re-send daily summary
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(cardRenderer.renderDailySummary).toHaveBeenCalledTimes(1);

      // Manual !pubg today over KOOK WebSocket bypasses watermark and renders on demand
      expect(capturedOnEvent).not.toBeNull();
      await capturedOnEvent!({
        channel_type: 'GROUP',
        type: 9,
        target_id: 'chan-pubg-1',
        author_id: 'user-42',
        content: '!pubg today',
        msg_id: 'msg-today-1',
        msg_timestamp: Date.now(),
        extra: { type: 9, author: { id: 'user-42', username: 'Player42', bot: false } },
      });

      expect(cardRenderer.renderDailySummary).toHaveBeenCalledTimes(2);
      expect(kookClient.sendChannelImage).toHaveBeenCalledTimes(3);

      await app.stop();
      activeApps.pop();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('wires ADVICE_MODE=llm shared llmClient, logs only non-sensitive metadata, hot-switches scope/style immediately via !pubg ai, persists across restart, and closes llmClient on stop()', async () => {
      vi.useFakeTimers();
      const startMs = Date.parse('2026-12-16T20:00:00+08:00');
      vi.setSystemTime(startMs);

      const dbPath = createTempDbPath();
      const secretKey = 'sk-super-secret-relay-key-never-log';
      const extraPromptSentinel = 'PRIVATE_EXTRA_PROMPT_SENTINEL_XYZ';

      const llmConfig = {
        baseUrl: 'https://relay.example.com/v1',
        apiKey: secretKey,
        model: 'gpt-4o-mini',
        scope: 'both' as const,
        style: 'balanced' as const,
        extraPrompt: extraPromptSentinel,
        timeoutMs: 15_000,
        maxRetries: 1,
      };

      const sampleMatch: PubgMatchDetail = {
        matchId: 'match-llm-1',
        platform: 'steam',
        createdAt: new Date(startMs - 20 * 60_000).toISOString(),
        durationSec: 1140,
        mapName: 'Baltic_Main',
        gameMode: 'squad',
        matchType: 'official',
        isCustomMatch: false,
        telemetryUrl: null,
        rosters: [
          {
            rosterId: 'roster-llm-1',
            teamId: 1,
            rank: 1,
            won: true,
            participants: [
              {
                accountId: 'acc-alice',
                name: 'Alice',
                kills: 6,
                assists: 2,
                dbnos: 5,
                damageDealt: 780,
                revives: 1,
                survivalTimeSec: 1140,
                headshotKills: 2,
                longestKill: 210,
                winPlace: 1,
                heals: 4,
                boosts: 5,
                deathType: 'alive',
              },
            ],
          },
        ],
      };

      // First boot (ADVICE_MODE=llm, default scope=both, style=balanced)
      const boot1 = makeMockClients();
      boot1.pubgClient.fetchPlayersByNames.mockResolvedValueOnce([
        { accountId: 'acc-alice', name: 'Alice', platform: 'steam', matchIds: [] },
      ]);
      boot1.pubgClient.fetchPlayersByIds.mockResolvedValue([
        { accountId: 'acc-alice', name: 'Alice', platform: 'steam', matchIds: ['match-llm-1'] },
      ]);
      boot1.pubgClient.fetchMatch.mockResolvedValue(sampleMatch);

      const llmClient1 = {
        completeJson: vi.fn(async (req: { messages: Array<{ role: string; content: string }> }) => {
          const isDaily = req.messages.some((m) => m.content.includes('今日战况'));
          if (isDaily) {
            return {
              data: {
                overallHeadline: 'AI 今日吃鸡 1 局状态火热',
                playerReviews: [
                  {
                    accountId: 'acc-alice',
                    tags: ['火力核心'],
                    comment: 'AI 日评：全场 780 伤害稳定输出。',
                  },
                ],
              },
              model: 'gpt-4o-mini',
              elapsedMs: 120,
              usedJsonMode: true,
            };
          }
          return {
            data: {
              advices: [
                {
                  accountId: 'acc-alice',
                  tags: ['输出核心'],
                  summary: 'AI 单局评：6 杀 780 伤害成功吃鸡。',
                },
              ],
            },
            model: 'gpt-4o-mini',
            elapsedMs: 110,
            usedJsonMode: true,
          };
        }),
        close: vi.fn(async () => {}),
      };

      const logger1 = createSilentLogger();
      let capturedOnEvent1: KookWsClientOptions['onEvent'] | null = null;

      const app1 = await createApp(
        makeConfig(dbPath, {
          interactionMode: 'interactive',
          adviceMode: 'llm',
          llm: llmConfig,
          startupNotifyEnabled: true,
          dailySummaryEnabled: true,
          seedPlayers: [{ pubgName: 'Alice', displayName: '阿丽' }],
        }),
        {
          logger: logger1,
          pubgClient: boot1.pubgClient,
          llmClient: llmClient1,
          kookClient: boot1.kookClient,
          cardRenderer: boot1.cardRenderer,
          createKookWsClient: (wsOpts) => {
            capturedOnEvent1 = wsOpts.onEvent;
            return {
              start: vi.fn(async () => {}),
              stop: vi.fn(async () => {}),
            };
          },
          runPollerImmediatelyOnStart: true,
          nowMs: () => Date.now(),
        },
      );
      activeApps.push(app1);

      await app1.start();
      // 1. Let the immediate startup poll process match-llm-1 -> invokes shared llmClient & persists daily stats
      await vi.advanceTimersByTimeAsync(0);
      expect(capturedOnEvent1).not.toBeNull();

      // Verify startup log has non-sensitive LLM metadata and NEVER leaks secrets/extraPrompt
      const startedCall = logger1.info.mock.calls.find(
        (call) => call[1] === 'KookPUBGBot started',
      );
      expect(startedCall?.[0]).toMatchObject({
        adviceMode: 'llm',
        llmEnabled: true,
        llmModel: 'gpt-4o-mini',
        llmScope: 'both',
        llmStyle: 'balanced',
        llmBaseHost: 'relay.example.com',
      });
      const allLogsBoot1 = JSON.stringify(logger1.info.mock.calls) + JSON.stringify(logger1.warn.mock.calls);
      expect(allLogsBoot1).not.toContain(secretKey);
      expect(allLogsBoot1).not.toContain(extraPromptSentinel);

      // Verify startup online message mentions model/scope/style without secrets
      const onlineMsg = boot1.kookClient.sendChannelMessage.mock.calls[0]?.[1] as string;
      expect(onlineMsg).toContain('gpt-4o-mini');
      expect(onlineMsg).toContain('both');
      expect(onlineMsg).toContain('balanced');
      expect(onlineMsg).not.toContain(secretKey);
      expect(onlineMsg).not.toContain(extraPromptSentinel);

      expect(llmClient1.completeJson).toHaveBeenCalledTimes(1);
      expect(boot1.cardRenderer.render).toHaveBeenCalledTimes(1);
      expect(boot1.cardRenderer.render.mock.calls[0]?.[0].advices[0]?.summary).toContain(
        'AI 单局评',
      );

      // 2. Trigger !pubg today -> invokes shared llmClient for daily summary review (balanced prompt)
      await capturedOnEvent1!({
        channel_type: 'GROUP',
        type: 9,
        target_id: 'chan-pubg-1',
        author_id: 'user-1',
        content: '!pubg today',
        msg_id: 'msg-today-llm-1',
        msg_timestamp: Date.now(),
        extra: { type: 9, author: { id: 'user-1', bot: false } },
      });
      expect(llmClient1.completeJson).toHaveBeenCalledTimes(2);
      const initialDailySystemPrompt = llmClient1.completeJson.mock.calls[1]![0].messages.find(
        (m) => m.role === 'system',
      )?.content as string;
      expect(boot1.cardRenderer.renderDailySummary).toHaveBeenCalledTimes(1);

      // 3. Hot-switch scope to daily and style to roast via KOOK commands (NO restart!)
      await capturedOnEvent1!({
        channel_type: 'GROUP',
        type: 9,
        target_id: 'chan-pubg-1',
        author_id: 'user-1',
        content: '!pubg ai 每日',
        msg_id: 'msg-ai-scope-daily',
        msg_timestamp: Date.now(),
        extra: { type: 9, author: { id: 'user-1', bot: false } },
      });
      await capturedOnEvent1!({
        channel_type: 'GROUP',
        type: 9,
        target_id: 'chan-pubg-1',
        author_id: 'user-1',
        content: '!pubg ai 互损',
        msg_id: 'msg-ai-style-roast',
        msg_timestamp: Date.now(),
        extra: { type: 9, author: { id: 'user-1', bot: false } },
      });

      // 4. Subsequent !pubg last Alice must skip LLM (scope=daily) and fall back to rules
      await capturedOnEvent1!({
        channel_type: 'GROUP',
        type: 9,
        target_id: 'chan-pubg-1',
        author_id: 'user-1',
        content: '!pubg last Alice',
        msg_id: 'msg-last-llm-2',
        msg_timestamp: Date.now(),
        extra: { type: 9, author: { id: 'user-1', bot: false } },
      });
      expect(llmClient1.completeJson).toHaveBeenCalledTimes(2);
      expect(boot1.cardRenderer.render).toHaveBeenCalledTimes(2);
      expect(boot1.cardRenderer.render.mock.calls[1]?.[0].advices[0]?.summary).not.toContain(
        'AI 单局评',
      );

      // 5. Subsequent !pubg today must call LLM with updated roast system prompt
      await capturedOnEvent1!({
        channel_type: 'GROUP',
        type: 9,
        target_id: 'chan-pubg-1',
        author_id: 'user-1',
        content: '!pubg today',
        msg_id: 'msg-today-llm-2',
        msg_timestamp: Date.now(),
        extra: { type: 9, author: { id: 'user-1', bot: false } },
      });
      expect(llmClient1.completeJson).toHaveBeenCalledTimes(3);
      const updatedDailySystemPrompt = llmClient1.completeJson.mock.calls[2]![0].messages.find(
        (m) => m.role === 'system',
      )?.content as string;
      expect(updatedDailySystemPrompt).not.toBe(initialDailySystemPrompt);

      await app1.stop();
      activeApps.pop();
      expect(llmClient1.close).toHaveBeenCalledTimes(1);

      // Second boot on same SQLite DB: hot-switched scope=daily & style=roast MUST persist
      const boot2 = makeMockClients();
      const llmClient2 = {
        completeJson: vi.fn(),
        close: vi.fn(async () => {}),
      };
      const logger2 = createSilentLogger();
      let capturedOnEvent2: KookWsClientOptions['onEvent'] | null = null;

      const app2 = await createApp(
        makeConfig(dbPath, {
          interactionMode: 'interactive',
          adviceMode: 'llm',
          llm: llmConfig,
          startupNotifyEnabled: false,
          dailySummaryEnabled: true,
        }),
        {
          logger: logger2,
          pubgClient: boot2.pubgClient,
          llmClient: llmClient2,
          kookClient: boot2.kookClient,
          cardRenderer: boot2.cardRenderer,
          createKookWsClient: (wsOpts) => {
            capturedOnEvent2 = wsOpts.onEvent;
            return {
              start: vi.fn(async () => {}),
              stop: vi.fn(async () => {}),
            };
          },
          runPollerImmediatelyOnStart: false,
          nowMs: () => Date.now(),
        },
      );
      activeApps.push(app2);

      await app2.start();
      const startedCall2 = logger2.info.mock.calls.find(
        (call) => call[1] === 'KookPUBGBot started',
      );
      expect(startedCall2?.[0]).toMatchObject({
        adviceMode: 'llm',
        llmEnabled: true,
        llmModel: 'gpt-4o-mini',
        llmScope: 'daily',
        llmStyle: 'roast',
        llmBaseHost: 'relay.example.com',
      });

      await capturedOnEvent2!({
        channel_type: 'GROUP',
        type: 9,
        target_id: 'chan-pubg-1',
        author_id: 'user-1',
        content: '!pubg ai status',
        msg_id: 'msg-ai-status-boot2',
        msg_timestamp: Date.now(),
        extra: { type: 9, author: { id: 'user-1', bot: false } },
      });
      const statusAfterRestart = boot2.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1] as string;
      expect(statusAfterRestart).toContain('仅每日点评（`daily` · 热切换）');
      expect(statusAfterRestart).toContain('开黑互损（`roast` · 热切换）');
      expect(statusAfterRestart).not.toContain(secretKey);
      expect(statusAfterRestart).not.toContain(extraPromptSentinel);

      await app2.stop();
      activeApps.pop();
      expect(llmClient2.close).toHaveBeenCalledTimes(1);

      // ADVICE_MODE=rules startup log reports llmEnabled=false without llm* metadata
      const bootRules = makeMockClients();
      const loggerRules = createSilentLogger();
      const appRules = await createApp(
        makeConfig(createTempDbPath(), {
          interactionMode: 'push_only',
          adviceMode: 'rules',
          startupNotifyEnabled: false,
        }),
        {
          logger: loggerRules,
          pubgClient: bootRules.pubgClient,
          kookClient: bootRules.kookClient,
          cardRenderer: bootRules.cardRenderer,
          runPollerImmediatelyOnStart: false,
        },
      );
      activeApps.push(appRules);
      await appRules.start();
      const startedRules = loggerRules.info.mock.calls.find(
        (call) => call[1] === 'KookPUBGBot started',
      )?.[0] as Record<string, unknown>;
      expect(startedRules.llmEnabled).toBe(false);
      expect(startedRules).not.toHaveProperty('llmModel');
      expect(startedRules).not.toHaveProperty('llmScope');
      expect(startedRules).not.toHaveProperty('llmStyle');
      expect(startedRules).not.toHaveProperty('llmBaseHost');

      await appRules.stop();
      activeApps.pop();
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
