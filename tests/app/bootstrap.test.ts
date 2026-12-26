import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Writable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  generateAdminSecret,
  generateRandomPathPrefix,
  hashAdminSecret,
  saveAdminApiConfigAtomic,
} from '../../src/admin/admin-config.js';
import type { AppConfig } from '../../src/config/env.js';
import type {
  KookWsClientOptions,
  WsLike,
  WsRawData,
} from '../../src/kook/ws-client.js';
import { MatchPoller } from '../../src/pipeline/poller.js';
import { PubgNotFoundError } from '../../src/pubg/client.js';
import { PubgKeyPool } from '../../src/pubg/key-pool.js';
import type {
  PubgMatchDetail,
  PubgPlatform,
  PubgPlayerSummary,
} from '../../src/pubg/types.js';
import type { MatchReportViewModel } from '../../src/render/card-html.js';
import { SecretBox } from '../../src/security/secret-box.js';
import { ChannelStore } from '../../src/storage/channel-store.js';
import { DailyStatsStore } from '../../src/storage/daily-stats-store.js';
import { openDatabase } from '../../src/storage/db.js';
import { MatchStore } from '../../src/storage/match-store.js';
import { RosterStore } from '../../src/storage/roster-store.js';
import {
  createApp,
  createAppLogger,
  createSigHupHandler,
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
  const kookChannelId =
    'kookChannelId' in overrides ? overrides.kookChannelId : 'chan-pubg-1';
  const pubgApiKey = 'pubgApiKey' in overrides ? overrides.pubgApiKey : 'test-pubg-key';
  const interactionMode = overrides.interactionMode ?? 'push_only';
  const superAdminKookIds = overrides.superAdminKookIds ?? [];
  const hasLegacyChannel = kookChannelId !== undefined && pubgApiKey !== undefined;
  const selfServeOnboardingExplicit = 'selfServeOnboardingEnabled' in overrides;
  const selfServeOnboardingEnabled = selfServeOnboardingExplicit
    ? Boolean(overrides.selfServeOnboardingEnabled)
    : !(
        superAdminKookIds.length === 0 &&
        hasLegacyChannel &&
        interactionMode === 'push_only'
      );
  const channelsFilePath =
    overrides.channelsFilePath ??
    (dbPath === ':memory:' || dbPath.startsWith('file:')
      ? join(tmpdir(), '__nonexistent_kook_pubg_channels__.json')
      : join(dirname(dbPath), 'channels.json'));
  const systemNotifyChannelId =
    'systemNotifyChannelId' in overrides
      ? overrides.systemNotifyChannelId
      : hasLegacyChannel
        ? kookChannelId
        : undefined;

  return {
    kookBotToken: 'test-kook-token',
    ...(kookChannelId !== undefined ? { kookChannelId } : {}),
    ...(pubgApiKey !== undefined ? { pubgApiKey } : {}),
    pubgPlatform: 'steam',
    interactionMode,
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
    channelsFilePath,
    configMasterKey: null,
    superAdminKookIds,
    selfServeOnboardingEnabled,
    selfServeOnboardingExplicit,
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
    ...(systemNotifyChannelId !== undefined ? { systemNotifyChannelId } : {}),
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
      async (_channelId: string, _content: string, _options?: unknown) => ({ msgId: 'msg-1' }),
    ),
    getGatewayUrl: vi.fn(async (): Promise<string> => 'wss://gateway.kookapp.cn/ws?compress=0'),
  };

  const cardRenderer = {
    render: vi.fn(async (_vm: MatchReportViewModel): Promise<Buffer> => Buffer.from('png-bytes')),
    renderDailySummary: vi.fn(async (): Promise<Buffer> => Buffer.from('daily-png-bytes')),
    renderMonthlySummary: vi.fn(async (): Promise<Buffer> => Buffer.from('monthly-png-bytes')),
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
      const setupRoster = new RosterStore(
        setupDb,
        'chan-pubg-1',
        () => new Date(BASE_NOW_MS - 60_000).toISOString(),
      );
      const setupMatches = new MatchStore(setupDb, 'chan-pubg-1', () => BASE_NOW_MS - 60_000);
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
        maxStartupJitterMs: 0,
        nowMs: () => Date.now(),
      });
      activeApps.push(app);

      await app.start();
      // Let the immediate startup poll cycle flush
      await vi.advanceTimersByTimeAsync(0);

      // 1. Only uncached Charlie was looked up by name; cached Alice was reused without API call
      expect(pubgClient.fetchPlayersByNames).toHaveBeenCalledTimes(1);
      expect(pubgClient.fetchPlayersByNames).toHaveBeenCalledWith('steam', ['Charlie'], {
        priority: 'byok_or_boost',
        channelId: 'chan-pubg-1',
      });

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
      const verifyRoster = new RosterStore(verifyDb, 'chan-pubg-1');
      const verifyMatches = new MatchStore(verifyDb, 'chan-pubg-1');

      const active = verifyRoster.listActive();
      expect(active.map((p) => p.pubgName)).toEqual(['Alice', 'Charlie']);
      expect(verifyRoster.findByAccountId('account.alice')?.displayName).toBe('新阿丽');
      expect(verifyRoster.findByAccountId('account.bob')?.isActive).toBe(false);
      expect(verifyRoster.findByAccountId('account.charlie')?.displayName).toBe('查理');

      expect(verifyMatches.isMatchFullyDone('match-charlie-old-1')).toBe(true);
      expect(verifyMatches.isMatchFullyDone('match-charlie-old-2')).toBe(true);

      // Crashed 'processing' row was recovered to 'retry_pending' (so claimRosterMatch now succeeds!)
      const crashedRow = verifyDb
        .prepare("SELECT status FROM processed_matches WHERE channel_id = 'chan-pubg-1' AND match_id = 'match-crashed' AND roster_id = 'roster-1'")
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

    it('isolates transient Mode A PUBG startup sync error into deferred needsDeclarativeSync without crashing startup, preserves existing players, and recovers automatically on subsequent poll', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_NOW_MS);

      const dbPath = createTempDbPath();
      const setupDb = openDatabase(dbPath);
      const setupRoster = new RosterStore(
        setupDb,
        'chan-pubg-1',
        () => new Date(BASE_NOW_MS - 60_000).toISOString(),
      );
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

      // Boot 1: steam lookup succeeds for Charlie, kakao lookup hits transient 503 -> must NOT crash or deactivate Bob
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
        .mockRejectedValueOnce(new Error('HTTP 503 Service Unavailable'))
        .mockResolvedValueOnce([
          {
            accountId: 'account.kakao',
            name: 'KakaoFriend',
            platform: 'kakao',
            matchIds: ['match-kakao-baseline-1'],
          },
        ]);
      const logger1 = createSilentLogger();

      const seedPlayers = [
        { pubgName: 'Alice', displayName: '阿丽', platform: 'steam' as const },
        { pubgName: 'Charlie', displayName: '查理', platform: 'steam' as const },
        { pubgName: 'KakaoFriend', displayName: '韩服好友', platform: 'kakao' as const },
      ];

      const app1 = await createApp(
        makeConfig(dbPath, {
          interactionMode: 'push_only',
          pollIntervalSec: 45,
          seedPlayers,
        }),
        {
          logger: logger1,
          pubgClient: boot1.pubgClient,
          kookClient: boot1.kookClient,
          cardRenderer: boot1.cardRenderer,
          maxStartupJitterMs: 0,
          nowMs: () => Date.now(),
        },
      );
      activeApps.push(app1);

      await expect(app1.start()).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(0);
      expect(logger1.error).toHaveBeenCalledWith(
        expect.objectContaining({
          channelId: 'chan-pubg-1',
          mode: 'push_only',
          hadTransientError: true,
        }),
        expect.any(String),
      );

      // Verify existing active player Bob was NOT deactivated and Charlie WAS cached & baselined
      const midDb = openDatabase(dbPath);
      const midRoster = new RosterStore(midDb, 'chan-pubg-1');
      const midMatches = new MatchStore(midDb, 'chan-pubg-1');
      expect(midRoster.findByAccountId('account.bob')?.isActive).toBe(true);
      expect(midRoster.findByAccountId('account.alice')?.isActive).toBe(true);
      expect(midRoster.findByAccountId('account.charlie')?.isActive).toBe(true);
      expect(midMatches.isMatchFullyDone('match-charlie-baseline-1')).toBe(true);
      midDb.close();

      // Advance past 30s backoff to next 45s poll -> beforePollSync retries ONLY KakaoFriend and completes sync
      await vi.advanceTimersByTimeAsync(45_000);
      expect(boot1.pubgClient.fetchPlayersByNames).toHaveBeenCalledTimes(3);
      expect(boot1.pubgClient.fetchPlayersByNames).toHaveBeenLastCalledWith(
        'kakao',
        ['KakaoFriend'],
        { priority: 'byok_or_boost', channelId: 'chan-pubg-1' },
      );

      await app1.stop();
      activeApps.pop();
      expect(vi.getTimerCount()).toBe(0);

      const finalDb = openDatabase(dbPath);
      openDbs.push(finalDb);
      const finalRoster = new RosterStore(finalDb, 'chan-pubg-1');
      const finalMatches = new MatchStore(finalDb, 'chan-pubg-1');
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
          maxStartupJitterMs: 0,
          nowMs: () => Date.now(),
        },
      );
      activeApps.push(app1);

      await app1.start();
      await vi.advanceTimersByTimeAsync(0);

      // Seeded via fetchPlayersByNames once on fresh DB
      expect(boot1Mocks.pubgClient.fetchPlayersByNames).toHaveBeenCalledTimes(1);
      expect(boot1Mocks.pubgClient.fetchPlayersByNames).toHaveBeenCalledWith(
        'steam',
        ['Alice', 'Bob'],
        { priority: 'byok_or_boost', channelId: 'chan-pubg-1' },
      );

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
        { replyMsgId: 'msg-remove-bob' },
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
        { replyMsgId: 'msg-list-1' },
      );
      const listReplyText = boot1Mocks.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1] as string;
      expect(listReplyText).not.toContain('Bob');

      await app1.stop();
      activeApps.pop();

      // Confirm seeded matches were baselined and initial_seed_completed='1'
      const checkDb1 = openDatabase(dbPath);
      const checkMatches1 = new MatchStore(checkDb1, 'chan-pubg-1');
      const checkRoster1 = new RosterStore(checkDb1, 'chan-pubg-1');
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
          maxStartupJitterMs: 0,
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
      expect(boot2Mocks.pubgClient.fetchPlayersByIds).toHaveBeenCalledWith(
        'steam',
        ['account.alice'],
        { priority: 'byok_or_boost', channelId: 'chan-pubg-1' },
      );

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

      // Externally injected overrides.db remains owned by caller (stays open after stop())
      expect(() => db.prepare('SELECT 1').get()).not.toThrow();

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
      // Caller-owned overrides.db remains open
      expect(() => db.prepare('SELECT 1').get()).not.toThrow();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('handles stop() safely while start() is awaiting seed resolution without leaking timers or throwing DB errors', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_NOW_MS);

      const db = openDatabase(':memory:');
      openDbs.push(db);
      const { pubgClient, kookClient, cardRenderer } = makeMockClients();

      let resolveLookup!: (value: PubgPlayerSummary[]) => void;
      let markLookupStarted!: () => void;
      const lookupStarted = new Promise<void>((resolve) => {
        markLookupStarted = resolve;
      });
      pubgClient.fetchPlayersByNames.mockImplementationOnce(
        () =>
          new Promise<PubgPlayerSummary[]>((resolve) => {
            resolveLookup = resolve;
            markLookupStarted();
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
      await lookupStarted;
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
      const setupRoster = new RosterStore(setupDb, 'chan-pubg-1');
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
      expect(pubgClient.fetchPlayersByIds).toHaveBeenCalledWith('steam', ['account.bob'], {
        priority: 'byok_or_boost',
        channelId: 'chan-pubg-1',
      });

      const verifyDb = openDatabase(dbPath);
      openDbs.push(verifyDb);
      expect(new RosterStore(verifyDb, 'chan-pubg-1').findByAccountId('account.bob')).toMatchObject({
        isActive: true,
        displayName: '回归老王',
      });
      expect(new MatchStore(verifyDb, 'chan-pubg-1').isMatchFullyDone('match-missed-while-inactive')).toBe(true);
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

      expect(boot1.pubgClient.fetchPlayersByNames).toHaveBeenCalledWith('steam', ['Alice'], {
        priority: 'byok_or_boost',
        channelId: 'chan-pubg-1',
      });
      expect(boot1.pubgClient.fetchPlayersByNames).toHaveBeenCalledWith('kakao', ['KakaoFriend'], {
        priority: 'byok_or_boost',
        channelId: 'chan-pubg-1',
      });

      const midDb = openDatabase(dbPath);
      const midRoster = new RosterStore(midDb, 'chan-pubg-1');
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
      expect(boot2.pubgClient.fetchPlayersByNames).toHaveBeenCalledWith('kakao', ['KakaoFriend'], {
        priority: 'byok_or_boost',
        channelId: 'chan-pubg-1',
      });

      const finalDb = openDatabase(dbPath);
      openDbs.push(finalDb);
      const finalRoster = new RosterStore(finalDb, 'chan-pubg-1');
      const finalMatches = new MatchStore(finalDb, 'chan-pubg-1');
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
        return new Response(JSON.stringify({ name: 'kook-pubg-bot', version: '1.2.0' }), {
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
      expect(msg).toContain('v1.1.0');
      expect(msg).toContain('v1.2.0');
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

      // Seed Alice and Bob with no historical matches (v1.1.0 requires >=2 consecutive squad matches to auto-push)
      pubgClient.fetchPlayersByNames.mockResolvedValueOnce([
        { accountId: 'acc-alice', name: 'Alice', platform: 'steam', matchIds: [] },
        { accountId: 'acc-bob', name: 'Bob', platform: 'steam', matchIds: [] },
      ]);

      // First poll discovers two consecutive squad matches; subsequent polls see no new matches
      pubgClient.fetchPlayersByIds.mockResolvedValue([
        {
          accountId: 'acc-alice',
          name: 'Alice',
          platform: 'steam',
          matchIds: ['match-e2e-2', 'match-e2e-1'],
        },
        {
          accountId: 'acc-bob',
          name: 'Bob',
          platform: 'steam',
          matchIds: ['match-e2e-2', 'match-e2e-1'],
        },
      ]);
      const makeSquadMatch = (matchId: string, createdAtMs: number, rosterId: string) => ({
        matchId,
        platform: 'steam' as const,
        createdAt: new Date(createdAtMs).toISOString(),
        durationSec: 1140,
        mapName: 'Baltic_Main',
        gameMode: 'squad',
        matchType: 'official',
        isCustomMatch: false,
        telemetryUrl: null,
        rosters: [
          {
            rosterId,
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
              {
                accountId: 'acc-bob',
                name: 'Bob',
                kills: 3,
                assists: 1,
                dbnos: 2,
                damageDealt: 420,
                revives: 1,
                survivalTimeSec: 1140,
                headshotKills: 1,
                longestKill: 110,
                winPlace: 1,
                heals: 2,
                boosts: 3,
                deathType: 'alive',
              },
            ],
          },
        ],
      });
      pubgClient.fetchMatch.mockImplementation(async (_platform, matchId) =>
        matchId === 'match-e2e-1'
          ? makeSquadMatch('match-e2e-1', startMs - 40 * 60_000, 'roster-e2e-1')
          : makeSquadMatch('match-e2e-2', startMs - 20 * 60_000, 'roster-e2e-2'),
      );

      const app = await createApp(
        makeConfig(dbPath, {
          interactionMode: 'interactive',
          startupNotifyEnabled: false,
          dailySummaryEnabled: true,
          seedPlayers: [
            { pubgName: 'Alice', displayName: '阿丽' },
            { pubgName: 'Bob', displayName: '阿波' },
          ],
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
          maxStartupJitterMs: 0,
          runPollerImmediatelyOnStart: true,
        },
      );
      activeApps.push(app);

      await app.start();
      await vi.advanceTimersByTimeAsync(0);

      // Two squad match cards pushed; daily summary NOT yet pushed
      expect(cardRenderer.render).toHaveBeenCalledTimes(2);
      expect(cardRenderer.renderDailySummary).toHaveBeenCalledTimes(0);

      // Advance 24 minutes (12 fast polls of 2 min each) -> still inside 26-min idle window
      for (let i = 0; i < 12; i += 1) {
        await vi.advanceTimersByTimeAsync(120_000);
      }
      expect(cardRenderer.renderDailySummary).toHaveBeenCalledTimes(0);

      // Advance final 2 minutes (total 26+ min idle since match-e2e-2 finished) -> auto-pushes 今日战况 once!
      await vi.advanceTimersByTimeAsync(120_000);
      expect(cardRenderer.renderDailySummary).toHaveBeenCalledTimes(1);
      expect(kookClient.uploadAsset).toHaveBeenLastCalledWith(
        expect.any(Buffer),
        'pubg-daily-summary-2026-12-15.png',
      );
      expect(kookClient.sendChannelImage).toHaveBeenCalledTimes(3);

      // Further idle polls (e.g. 20 minutes) must NOT re-send daily summary
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(cardRenderer.renderDailySummary).toHaveBeenCalledTimes(1);

      // Manual !pubg today over KOOK WebSocket (20m later, past 10m URL reuse TTL) renders on demand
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
      expect(kookClient.sendChannelImage).toHaveBeenCalledTimes(4);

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
          maxStartupJitterMs: 0,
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

      // 4. Advance past 10m AssetUrlCache TTL & 15s heavy-command cooldown; !pubg last Alice must skip LLM (scope=daily) and fall back to rules
      await vi.advanceTimersByTimeAsync(11 * 60_000);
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

      // 5. Advance past 10m AssetUrlCache TTL & 15s cooldown; !pubg today must call LLM with updated roast system prompt
      await vi.advanceTimersByTimeAsync(11 * 60_000);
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

  describe('Multi-channel end-to-end architecture (Phase 8 / RF-4 & RF-8)', () => {
    function makeMatchDetail(matchId: string, accountId: string, playerName: string, finishedAtMs: number): PubgMatchDetail {
      return {
        matchId,
        platform: 'steam',
        createdAt: new Date(finishedAtMs - 15 * 60_000).toISOString(),
        durationSec: 900,
        mapName: 'Baltic_Main',
        gameMode: 'squad',
        matchType: 'official',
        isCustomMatch: false,
        telemetryUrl: null,
        rosters: [
          {
            rosterId: `roster-${matchId}`,
            teamId: 1,
            rank: 1,
            won: true,
            participants: [
              {
                accountId,
                name: playerName,
                kills: 5,
                assists: 1,
                dbnos: 3,
                damageDealt: 620,
                revives: 1,
                survivalTimeSec: 900,
                headshotKills: 1,
                longestKill: 180,
                winPlace: 1,
                heals: 3,
                boosts: 3,
                deathType: 'alive',
              },
            ],
          },
        ],
      };
    }

    function extractButtonValueFromCard(content: string, matchLabel: string): string {
      const cards = JSON.parse(content) as Array<{
        modules?: Array<{
          type?: string;
          elements?: Array<{
            type?: string;
            value?: string;
            text?: { content?: string };
          }>;
        }>;
      }>;
      for (const card of cards) {
        for (const mod of card.modules ?? []) {
          if (mod.type !== 'action-group') {
            continue;
          }
          for (const el of mod.elements ?? []) {
            if (el.type === 'button' && el.value && el.text?.content?.includes(matchLabel)) {
              return el.value;
            }
          }
        }
      }
      throw new Error(`Button matching "${matchLabel}" not found in card: ${content}`);
    }

    it('boots mixed channels.json + encrypted SQLite dynamic channel with shared PubgKeyPool, independent LLM relays, and consolidated system notifications', async () => {
      vi.useFakeTimers();
      const startMs = Date.parse('2026-12-24T20:00:00+08:00');
      vi.setSystemTime(startMs);

      const dir = mkdtempSync(join(tmpdir(), 'kook-mc-mixed-'));
      tempDirs.push(dir);
      const dbPath = join(dir, 'bot.sqlite');
      const channelsFilePath = join(dir, 'channels.json');
      const masterKey = randomBytes(32);
      const sharedPubgKey = 'pubg-shared-jwt-key-value';
      const dynPubgKey = 'pubg-dyn-separate-key';

      // Pre-seed one encrypted dynamic channel in SQLite
      const setupDb = openDatabase(dbPath);
      const secretBox = new SecretBox(masterKey);
      const channelStore = new ChannelStore(setupDb, secretBox, () => new Date(startMs).toISOString());
      channelStore.insertChannel({
        channelId: 'chan-dyn',
        guildId: 'guild-dyn',
        channelName: '动态开黑房',
        pubgApiKey: dynPubgKey,
        ownerKookId: 'owner-dyn',
        adviceMode: 'llm',
        llmBaseUrl: 'https://relay-b.example.com/v1',
        llmApiKey: 'sk-dynamic-relay-b-secret',
        llmModel: 'model-b',
      });
      new RosterStore(setupDb, 'chan-dyn', () => new Date(startMs).toISOString()).upsertPlayer({
        accountId: 'acc-dyn',
        pubgName: 'DynPlayer',
        platform: 'steam',
      });
      setupDb.close();

      // Two file channels share the exact same PUBG API key via env: placeholders
      writeFileSync(
        channelsFilePath,
        JSON.stringify({
          version: 1,
          defaults: {
            pubgPlatform: 'steam',
            interactionMode: 'interactive',
            pollIntervalSec: 120,
            pollSchedule: {},
            includeIbr: true,
            dailySummaryEnabled: false,
            timezone: 'Asia/Shanghai',
          },
          channels: [
            {
              channelId: 'chan-file-1',
              guildId: 'guild-1',
              name: '文件频道一',
              enabled: true,
              pubgApiKey: 'env:SHARED_PUBG_KEY',
              adviceMode: 'llm',
              llm: {
                baseUrl: 'https://relay-a.example.com/v1',
                apiKey: 'env:RELAY_A_KEY',
                model: 'model-a',
                scope: 'match',
                style: 'balanced',
              },
              seedPlayers: [{ pubgName: 'FilePlayer1' }],
            },
            {
              channelId: 'chan-file-2',
              guildId: 'guild-2',
              name: '文件频道二',
              enabled: true,
              pubgApiKey: 'env:SHARED_PUBG_KEY',
              adviceMode: 'rules',
              seedPlayers: [{ pubgName: 'FilePlayer2' }],
            },
          ],
        }),
        { mode: 0o600 },
      );

      const pubgFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const auth = new Headers(init?.headers).get('Authorization') ?? '';
        if (url.includes('filter[playerNames]=FilePlayer1')) {
          return new Response(
            JSON.stringify({
              data: [{ id: 'acc-f1', attributes: { name: 'FilePlayer1' }, relationships: { matches: { data: [] } } }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('filter[playerNames]=FilePlayer2')) {
          return new Response(
            JSON.stringify({
              data: [{ id: 'acc-f2', attributes: { name: 'FilePlayer2' }, relationships: { matches: { data: [] } } }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('filter[playerIds]=acc-f1')) {
          return new Response(
            JSON.stringify({
              data: [{ id: 'acc-f1', attributes: { name: 'FilePlayer1' }, relationships: { matches: { data: [{ type: 'match', id: 'm-f1' }] } } }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('filter[playerIds]=acc-dyn')) {
          expect(auth).toBe(`Bearer ${dynPubgKey}`);
          return new Response(
            JSON.stringify({
              data: [{ id: 'acc-dyn', attributes: { name: 'DynPlayer' }, relationships: { matches: { data: [{ type: 'match', id: 'm-dyn' }] } } }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('filter[playerIds]=acc-f2')) {
          expect(auth).toBe(`Bearer ${sharedPubgKey}`);
          return new Response(
            JSON.stringify({ data: [] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('/matches/m-f1')) {
          const detail = makeMatchDetail('m-f1', 'acc-f1', 'FilePlayer1', startMs - 60_000);
          return new Response(
            JSON.stringify({
              data: {
                id: 'm-f1',
                attributes: {
                  createdAt: detail.createdAt,
                  duration: detail.durationSec,
                  mapName: detail.mapName,
                  gameMode: detail.gameMode,
                  matchType: detail.matchType,
                  isCustomMatch: false,
                },
              },
              included: [
                { type: 'roster', id: 'roster-m-f1', attributes: { won: 'true', stats: { rank: 1, teamId: 1 } }, relationships: { participants: { data: [{ type: 'participant', id: 'p-f1' }] } } },
                { type: 'participant', id: 'p-f1', attributes: { stats: { playerId: 'acc-f1', name: 'FilePlayer1', kills: 5, assists: 1, DBNOs: 3, damageDealt: 620, revives: 1, timeSurvived: 900, headshotKills: 1, longestKill: 180, winPlace: 1, heals: 3, boosts: 3, deathType: 'alive' } } },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('/matches/m-dyn')) {
          const detail = makeMatchDetail('m-dyn', 'acc-dyn', 'DynPlayer', startMs - 60_000);
          return new Response(
            JSON.stringify({
              data: {
                id: 'm-dyn',
                attributes: {
                  createdAt: detail.createdAt,
                  duration: detail.durationSec,
                  mapName: detail.mapName,
                  gameMode: detail.gameMode,
                  matchType: detail.matchType,
                  isCustomMatch: false,
                },
              },
              included: [
                { type: 'roster', id: 'roster-m-dyn', attributes: { won: 'true', stats: { rank: 1, teamId: 1 } }, relationships: { participants: { data: [{ type: 'participant', id: 'p-dyn' }] } } },
                { type: 'participant', id: 'p-dyn', attributes: { stats: { playerId: 'acc-dyn', name: 'DynPlayer', kills: 5, assists: 1, DBNOs: 3, damageDealt: 620, revives: 1, timeSurvived: 900, headshotKills: 1, longestKill: 180, winPlace: 1, heals: 3, boosts: 3, deathType: 'alive' } } },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      });

      const pubgKeyPool = new PubgKeyPool({
        fetchImpl: pubgFetch as unknown as typeof fetch,
        nowMs: () => Date.now(),
        sleepMs: async () => {},
      });
      const acquireSpy = vi.spyOn(pubgKeyPool, 'acquireClient');

      const llmCalls: Array<{ url: string; model: string }> = [];
      const llmFetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body ?? '{}')) as { model: string };
        llmCalls.push({ url, model: body.model });
        const accId = url.includes('relay-a') ? 'acc-f1' : 'acc-dyn';
        const label = url.includes('relay-a') ? 'RELAY_A_ADVICE' : 'RELAY_B_ADVICE';
        return new Response(
          JSON.stringify({
            model: body.model,
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    advices: [{ accountId: accId, tags: ['火力'], summary: label }],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as unknown as typeof fetch;

      const { kookClient, cardRenderer } = makeMockClients();
      const wsStub = { start: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
      const updateCheckFetch = vi.fn(async () => {
        return new Response(JSON.stringify({ name: 'kook-pubg-bot', version: '9.9.9' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      });

      const logger = createSilentLogger();
      const app = await createApp(
        makeConfig(dbPath, {
          kookChannelId: undefined,
          pubgApiKey: undefined,
          channelsFilePath,
          configMasterKey: masterKey,
          selfServeOnboardingEnabled: true,
          startupNotifyEnabled: true,
          updateCheckEnabled: true,
          systemNotifyChannelId: undefined, // Must NOT spam business channels!
        }),
        {
          logger,
          env: {
            SHARED_PUBG_KEY: sharedPubgKey,
            RELAY_A_KEY: 'sk-file-relay-a-secret',
          },
          pubgKeyPool,
          llmFetchImpl,
          kookClient,
          cardRenderer,
          createKookWsClient: () => wsStub,
          updateCheckFetch,
          maxStartupJitterMs: 0,
          nowMs: () => Date.now(),
        },
      );
      activeApps.push(app);

      await app.start();
      await vi.advanceTimersByTimeAsync(0);

      // All 3 channels acquired from shared PubgKeyPool; file channels share the exact same fingerprint
      expect(acquireSpy).toHaveBeenCalledTimes(3);
      const fp1 = acquireSpy.mock.results[0]?.value.fingerprint;
      const fp2 = acquireSpy.mock.results[1]?.value.fingerprint;
      const fpDyn = acquireSpy.mock.results[2]?.value.fingerprint;
      expect(fp1).toBe(fp2);
      expect(fpDyn).not.toBe(fp1);

      // Independent LLM endpoints invoked cleanly per channel
      expect(llmCalls).toEqual(
        expect.arrayContaining([
          { url: 'https://relay-a.example.com/v1/chat/completions', model: 'model-a' },
          { url: 'https://relay-b.example.com/v1/chat/completions', model: 'model-b' },
        ]),
      );

      // SYSTEM_NOTIFY_CHANNEL_ID unset -> neither startup notice nor update notice spams business channels!
      expect(kookClient.sendChannelMessage).not.toHaveBeenCalled();

      // Match cards rendered for both chan-file-1 and chan-dyn
      expect(cardRenderer.render).toHaveBeenCalledTimes(2);
      const renderedAdvices = cardRenderer.render.mock.calls.map((c) => c[0].advices[0]?.summary);
      expect(renderedAdvices).toEqual(expect.arrayContaining(['RELAY_A_ADVICE', 'RELAY_B_ADVICE']));

      // Shutdown cleans up WS, timers, renderer, pool, DB with zero hanging timers
      await app.stop();
      activeApps.pop();
      expect(wsStub.stop).toHaveBeenCalledTimes(1);
      expect(cardRenderer.close).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('fails fast when SQLite contains encrypted dynamic channel keys and CONFIG_MASTER_KEY is missing or wrong', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'kook-mc-masterkey-'));
      tempDirs.push(dir);
      const dbPath = join(dir, 'bot.sqlite');
      const goodKey = randomBytes(32);
      const wrongKey = randomBytes(32);
      const rawSecret = 'pubg-secret-encrypted-at-rest';

      const setupDb = openDatabase(dbPath);
      new ChannelStore(setupDb, new SecretBox(goodKey)).insertChannel({
        channelId: 'chan-enc-1',
        guildId: 'guild-enc-1',
        pubgApiKey: rawSecret,
        ownerKookId: 'owner-1',
      });
      setupDb.close();

      await expect(
        createApp(
          makeConfig(dbPath, {
            kookChannelId: undefined,
            pubgApiKey: undefined,
            configMasterKey: null,
            selfServeOnboardingEnabled: true,
          }),
          { logger: createSilentLogger() },
        ),
      ).rejects.toThrow(/CONFIG_MASTER_KEY/i);

      let wrongKeyErr: Error | undefined;
      try {
        await createApp(
          makeConfig(dbPath, {
            kookChannelId: undefined,
            pubgApiKey: undefined,
            configMasterKey: wrongKey,
            selfServeOnboardingEnabled: true,
          }),
          { logger: createSilentLogger() },
        );
      } catch (err) {
        wrongKeyErr = err instanceof Error ? err : new Error(String(err));
      }
      expect(wrongKeyErr?.message).toMatch(/CONFIG_MASTER_KEY/i);
      expect(wrongKeyErr?.message).not.toContain(rawSecret);
      expect(wrongKeyErr?.message).not.toContain(goodKey.toString('hex'));
      expect(wrongKeyErr?.message).not.toContain(wrongKey.toString('hex'));

      const okApp = await createApp(
        makeConfig(dbPath, {
          kookChannelId: undefined,
          pubgApiKey: undefined,
          configMasterKey: goodKey,
          selfServeOnboardingEnabled: true,
        }),
        { logger: createSilentLogger(), runPollerImmediatelyOnStart: false },
      );
      await expect(okApp.stop()).resolves.toBeUndefined();
    });

    it('hot-reloads channels.json via reloadFileChannels(), releases removed handles, and preserves running channels on invalid JSON', async () => {
      vi.useFakeTimers();
      const dir = mkdtempSync(join(tmpdir(), 'kook-mc-reload-'));
      tempDirs.push(dir);
      const dbPath = join(dir, 'bot.sqlite');
      const channelsFilePath = join(dir, 'channels.json');

      writeFileSync(
        channelsFilePath,
        JSON.stringify({
          version: 1,
          channels: [
            {
              channelId: 'chan-a',
              enabled: true,
              interactionMode: 'push_only',
              pubgApiKey: 'key-a',
              pubgHttpProxy: 'http://127.0.0.1:8081',
            },
            {
              channelId: 'chan-b',
              enabled: true,
              interactionMode: 'push_only',
              pubgApiKey: 'key-b',
            },
          ],
        }),
        { mode: 0o600 },
      );

      const releasedHandles: string[] = [];
      const mockClient = makeMockClients().pubgClient;
      const pubgKeyPool = {
        acquireClient: vi.fn((params: { apiKey: string }) => ({
          client: mockClient as never,
          fingerprint: `fp-${params.apiKey}`,
          release: () => {
            releasedHandles.push(params.apiKey);
          },
        })),
        closeAll: vi.fn(async () => {}),
      };

      const logger = createSilentLogger();
      const app = await createApp(
        makeConfig(dbPath, {
          kookChannelId: undefined,
          pubgApiKey: undefined,
          channelsFilePath,
          selfServeOnboardingEnabled: false,
        }),
        {
          logger,
          pubgKeyPool,
          kookClient: makeMockClients().kookClient,
          cardRenderer: makeMockClients().cardRenderer,
          runPollerImmediatelyOnStart: false,
        },
      );
      activeApps.push(app);
      await app.start();

      // Remove chan-a, keep chan-b, add chan-c
      writeFileSync(
        channelsFilePath,
        JSON.stringify({
          version: 1,
          channels: [
            {
              channelId: 'chan-b',
              enabled: true,
              interactionMode: 'push_only',
              pubgApiKey: 'key-b',
            },
            {
              channelId: 'chan-c',
              enabled: true,
              interactionMode: 'push_only',
              pubgApiKey: 'key-c',
            },
          ],
        }),
        { mode: 0o600 },
      );

      const res1 = await app.reloadFileChannels();
      expect(res1.removed).toEqual(['chan-a']);
      expect(res1.added).toEqual(['chan-c']);
      expect(res1.unchanged).toEqual(['chan-b']);
      expect(releasedHandles).toContain('key-a');

      // Write broken JSON -> reload logs error and preserves chan-b & chan-c without crashing
      writeFileSync(channelsFilePath, '{ broken json !!!', { mode: 0o600 });
      const resInvalid = await app.reloadFileChannels();
      expect(resInvalid.added).toEqual([]);
      expect(resInvalid.removed).toEqual([]);
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ channelsFilePath }),
        expect.stringContaining('Failed to reload channels config file'),
      );
      expect(releasedHandles).not.toContain('key-b');
      expect(releasedHandles).not.toContain('key-c');

      await app.stop();
      activeApps.pop();
      expect(pubgKeyPool.closeAll).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('supports zero-channel cold start -> !pubg setup DM wizard -> encrypted persistence -> live channel activation, and rejects empty config when onboarding is disabled', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(BASE_NOW_MS);

      const dir = mkdtempSync(join(tmpdir(), 'kook-mc-zerostart-'));
      tempDirs.push(dir);
      const dbPath = join(dir, 'bot.sqlite');
      const masterKey = randomBytes(32);

      // Fail-fast when zero channels AND onboarding disabled
      await expect(
        createApp(
          makeConfig(dbPath, {
            kookChannelId: undefined,
            pubgApiKey: undefined,
            selfServeOnboardingEnabled: false,
          }),
          { logger: createSilentLogger() },
        ),
      ).rejects.toThrow(/No channels are configured/i);

      // Zero-channel cold start with onboarding enabled
      const dmMessages: string[] = [];
      const { kookClient: baseKook, cardRenderer } = makeMockClients();
      const kookClient = {
        ...baseKook,
        deleteChannelMessage: vi.fn(async () => {}),
        createUserChat: vi.fn(async (_userId: string) => ({
          chatCode: 'chat-owner-1',
          isFriend: true,
          isBlocked: false,
          isTargetBlocked: false,
        })),
        sendDirectMessage: vi.fn(async (_chatCode: string, content: string) => {
          dmMessages.push(content);
          return { msgId: `dm-${dmMessages.length}` };
        }),
        getGuildView: vi.fn(async (guildId: string) => ({
          id: guildId,
          name: '新开黑服',
          userId: 'owner-1',
          roles: [],
          channels: [{ id: 'dyn-chan-1', name: '战绩播报', type: 1, isCategory: false }],
        })),
        getChannelView: vi.fn(async (channelId: string) => ({
          id: channelId,
          guildId: 'guild-new',
          name: '战绩播报',
          type: 1,
          permissionOverwrites: [],
          permissionUsers: [],
        })),
        getUserView: vi.fn(async (userId: string) => ({
          id: userId,
          username: 'Owner',
          roles: [],
        })),
      };

      const rawDynPubgKey = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.sig-value-1234';
      const wizardPubgClient = {
        verifyApiKey: vi.fn(async () => ({ ok: true, status: 200, rateLimitRpm: 10 })),
        fetchPlayersByNames: vi.fn(async () => [
          {
            accountId: 'acc-wizard-alice',
            name: 'Alice',
            platform: 'steam' as const,
            matchIds: ['m-old-1'],
          },
        ]),
        close: vi.fn(async () => {}),
      };

      const poolPubgClient = makeMockClients().pubgClient;
      const pubgKeyPool = {
        acquireClient: vi.fn((params: { apiKey: string }) => ({
          client: poolPubgClient as never,
          fingerprint: `fp-${params.apiKey.slice(-4)}`,
          release: () => {},
        })),
        closeAll: vi.fn(async () => {}),
      };

      let capturedOnEvent: KookWsClientOptions['onEvent'] | null = null;
      const wsStub = { start: vi.fn(async () => {}), stop: vi.fn(async () => {}) };

      const app = await createApp(
        makeConfig(dbPath, {
          kookChannelId: undefined,
          pubgApiKey: undefined,
          configMasterKey: masterKey,
          selfServeOnboardingEnabled: true,
          inviteCodeRequired: false,
          startupNotifyEnabled: true,
          systemNotifyChannelId: 'sys-notify-1',
        }),
        {
          logger: createSilentLogger(),
          kookClient,
          cardRenderer,
          pubgKeyPool,
          wizardCreatePubgClient: () => wizardPubgClient,
          createKookWsClient: (opts) => {
            capturedOnEvent = opts.onEvent;
            return wsStub;
          },
          maxStartupJitterMs: 0,
          nowMs: () => Date.now(),
        },
      );
      activeApps.push(app);

      await app.start();
      expect(capturedOnEvent).not.toBeNull();
      expect(kookClient.sendChannelMessage).toHaveBeenCalledWith(
        'sys-notify-1',
        expect.stringContaining('活跃频道**：0 / 8'),
      );

      // Step 1: owner sends !pubg setup in guild channel dyn-chan-1
      await capturedOnEvent!({
        channel_type: 'GROUP',
        type: 9,
        target_id: 'dyn-chan-1',
        author_id: 'owner-1',
        content: '!pubg setup',
        msg_id: 'msg-setup',
        msg_timestamp: Date.now(),
        extra: { type: 9, guild_id: 'guild-new', author: { id: 'owner-1', bot: false } },
      });
      // DM Step 1: send PUBG key
      await capturedOnEvent!({
        channel_type: 'PERSON',
        type: 9,
        target_id: 'owner-1',
        author_id: 'owner-1',
        content: rawDynPubgKey,
        msg_id: 'dm-in-1',
        msg_timestamp: Date.now(),
        extra: { type: 9, author: { id: 'owner-1', bot: false } },
      });
      expect(dmMessages.some((m) => m.includes('手动删除'))).toBe(true);

      // DM Step 2: click steam button & send player name
      const steamCard = [...dmMessages].reverse().find((m) => m.startsWith('[') && m.includes('steam'))!;
      await capturedOnEvent!({
        channel_type: 'PERSON',
        type: 255,
        target_id: 'owner-1',
        author_id: 'owner-1',
        content: '',
        msg_id: 'btn-steam',
        msg_timestamp: Date.now(),
        extra: {
          type: 'message_btn_click',
          body: { user_id: 'owner-1', value: extractButtonValueFromCard(steamCard, 'steam') },
        },
      });
      await capturedOnEvent!({
        channel_type: 'PERSON',
        type: 9,
        target_id: 'owner-1',
        author_id: 'owner-1',
        content: 'Alice',
        msg_id: 'dm-in-2',
        msg_timestamp: Date.now(),
        extra: { type: 9, author: { id: 'owner-1', bot: false } },
      });

      // DM Step sz (v1.1.0): click small channel size tier button (<= 10 players)
      const sizeCard = [...dmMessages].reverse().find((m) => m.startsWith('[') && m.includes('小型'))!;
      await capturedOnEvent!({
        channel_type: 'PERSON',
        type: 255,
        target_id: 'owner-1',
        author_id: 'owner-1',
        content: '',
        msg_id: 'btn-size-small',
        msg_timestamp: Date.now(),
        extra: {
          type: 'message_btn_click',
          body: { user_id: 'owner-1', value: extractButtonValueFromCard(sizeCard, '小型') },
        },
      });

      // DM Step 3: click smart schedule button
      const pollCard = [...dmMessages].reverse().find((m) => m.startsWith('[') && m.includes('智能'))!;
      await capturedOnEvent!({
        channel_type: 'PERSON',
        type: 255,
        target_id: 'owner-1',
        author_id: 'owner-1',
        content: '',
        msg_id: 'btn-poll',
        msg_timestamp: Date.now(),
        extra: {
          type: 'message_btn_click',
          body: { user_id: 'owner-1', value: extractButtonValueFromCard(pollCard, '智能') },
        },
      });

      // DM Step 4: click rules advice button -> commits encrypted channel & activates live runtime!
      const llmCard = [...dmMessages].reverse().find((m) => m.startsWith('[') && m.includes('规则'))!;
      await capturedOnEvent!({
        channel_type: 'PERSON',
        type: 255,
        target_id: 'owner-1',
        author_id: 'owner-1',
        content: '',
        msg_id: 'btn-rules',
        msg_timestamp: Date.now(),
        extra: {
          type: 'message_btn_click',
          body: { user_id: 'owner-1', value: extractButtonValueFromCard(llmCard, '规则') },
        },
      });

      // Flush immediate poll on newly activated dynamic channel
      await vi.advanceTimersByTimeAsync(0);
      expect(poolPubgClient.fetchPlayersByIds).toHaveBeenCalledWith('steam', ['acc-wizard-alice'], {
        priority: 'byok_or_boost',
        channelId: 'dyn-chan-1',
      });

      // Confirm !pubg list works live in the newly onboarded channel
      await capturedOnEvent!({
        channel_type: 'GROUP',
        type: 9,
        target_id: 'dyn-chan-1',
        author_id: 'member-1',
        content: '!pubg list',
        msg_id: 'msg-list-dyn',
        msg_timestamp: Date.now(),
        extra: { type: 9, guild_id: 'guild-new', author: { id: 'member-1', bot: false } },
      });
      expect(kookClient.sendChannelMessage).toHaveBeenCalledWith(
        'dyn-chan-1',
        expect.stringContaining('Alice'),
        { replyMsgId: 'msg-list-dyn' },
      );

      await app.stop();
      activeApps.pop();
      expect(vi.getTimerCount()).toBe(0);

      // Verify raw PUBG key is stored encrypted (enc:v1:...) in SQLite
      const checkDb = openDatabase(dbPath);
      openDbs.push(checkDb);
      const row = checkDb
        .prepare("SELECT pubg_api_key_enc FROM channels WHERE channel_id = 'dyn-chan-1'")
        .get() as { pubg_api_key_enc: string } | undefined;
      expect(row?.pubg_api_key_enc).toMatch(/^enc:v1:/);
      expect(row?.pubg_api_key_enc).not.toContain(rawDynPubgKey);
    });

    it('redacts all top-level and nested secret fields in pino logs', () => {
      const chunks: string[] = [];
      const stream = new Writable({
        write(chunk, _encoding, callback) {
          chunks.push(chunk.toString());
          callback();
        },
      });
      const logger = createAppLogger('info', stream);

      const secrets = [
        'TOP_API_KEY_SECRET',
        'TOP_PUBG_KEY_SECRET',
        'TOP_LLM_KEY_SECRET',
        'TOP_BOT_TOKEN_SECRET',
        'TOP_MASTER_KEY_SECRET',
        'TOP_AUTH_SECRET',
        'TOP_PUBG_ENC_SECRET',
        'TOP_LLM_ENC_SECRET',
        'NESTED_API_KEY_SECRET',
        'NESTED_PUBG_KEY_SECRET',
        'NESTED_LLM_KEY_SECRET',
        'NESTED_BOT_TOKEN_SECRET',
        'NESTED_MASTER_KEY_SECRET',
        'NESTED_AUTH_SECRET',
        'NESTED_PUBG_ENC_SECRET',
        'NESTED_LLM_ENC_SECRET',
        'HEADERS_AUTH_SECRET',
        'REQ_HEADERS_AUTH_SECRET',
      ];

      logger.info(
        {
          apiKey: secrets[0],
          pubgApiKey: secrets[1],
          llmApiKey: secrets[2],
          botToken: secrets[3],
          masterKey: secrets[4],
          authorization: secrets[5],
          pubg_api_key_enc: secrets[6],
          llm_api_key_enc: secrets[7],
          nested: {
            apiKey: secrets[8],
            pubgApiKey: secrets[9],
            llmApiKey: secrets[10],
            botToken: secrets[11],
            masterKey: secrets[12],
            authorization: secrets[13],
            pubg_api_key_enc: secrets[14],
            llm_api_key_enc: secrets[15],
          },
          headers: { authorization: secrets[16] },
          req: { headers: { authorization: secrets[17] } },
        },
        'redact check',
      );

      const output = chunks.join('');
      for (const secret of secrets) {
        expect(output).not.toContain(secret);
      }
      expect(output).toContain('[REDACTED]');
    });

    it('supports end-to-end !pubg last 1-day cache hit, !pubg month without polluting monthly_summary_sent, logs retention/monthly metadata, and stops DataRetentionService before db.close() (RF-4, RF-8)', async () => {
      vi.useFakeTimers();
      const nowAtBoot = Date.parse('2026-12-05T12:00:00+08:00');
      vi.setSystemTime(nowAtBoot);

      const dbPath = createTempDbPath();
      const matchFinishedIso = new Date(nowAtBoot - 35 * 60_000).toISOString();

      // Seed one November record (so !pubg month default queries 2026-11) without marking sent
      const seedDb = openDatabase(dbPath);
      const seedRoster = new RosterStore(seedDb, 'chan-pubg-1', () => new Date(nowAtBoot).toISOString());
      seedRoster.upsertPlayer({
        accountId: 'acc-alice',
        pubgName: 'Alice',
        platform: 'steam',
        displayName: '阿丽',
      });
      const seedStats = new DailyStatsStore(seedDb, 'chan-pubg-1', () => new Date(nowAtBoot).toISOString());
      seedStats.recordMatchPlayerStats([
        {
          matchId: 'match-nov-boot-1',
          rosterId: 'roster-nov-boot-1',
          gamingDate: '2026-11-25',
          startedAtMs: Date.parse('2026-11-25T20:35:00+08:00'),
          finishedAtMs: Date.parse('2026-11-25T21:00:00+08:00'),
          durationSec: 1500,
          mapZh: '艾伦格',
          modeLabel: '四排 FPP',
          rank: 1,
          totalTeams: 25,
          won: true,
          accountId: 'acc-alice',
          pubgName: 'Alice',
          displayName: '阿丽',
          kills: 6,
          assists: 2,
          deaths: 0,
          dbnos: 5,
          damageDealt: 780,
          revives: 1,
          survivalTimeSec: 1500,
          headshotKills: 2,
          longestKill: 210,
          heals: 4,
          boosts: 5,
          healAmount: 200,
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
      seedDb.close();

      const { pubgClient, kookClient, cardRenderer } = makeMockClients();
      pubgClient.fetchPlayersByNames.mockResolvedValue([
        {
          accountId: 'acc-alice',
          name: 'Alice',
          platform: 'steam',
          matchIds: ['match-cache-e2e-1'],
        },
      ]);
      pubgClient.fetchPlayersByIds.mockResolvedValue([
        {
          accountId: 'acc-alice',
          name: 'Alice',
          platform: 'steam',
          matchIds: ['match-cache-e2e-1'],
        },
      ]);
      pubgClient.fetchMatch.mockResolvedValue({
        matchId: 'match-cache-e2e-1',
        platform: 'steam',
        createdAt: matchFinishedIso,
        durationSec: 1500,
        gameMode: 'squad-fpp',
        mapName: 'Baltic_Main',
        matchType: 'official',
        isCustomMatch: false,
        telemetryUrl: 'https://telemetry-cdn.pubg.com/cache-e2e.json',
        rosters: [
          {
            rosterId: 'roster-cache-1',
            rank: 1,
            won: true,
            teamId: 1,
            participants: [
              {
                accountId: 'acc-alice',
                name: 'Alice',
                kills: 5,
                assists: 1,
                dbnos: 3,
                damageDealt: 610,
                revives: 1,
                survivalTimeSec: 1450,
                headshotKills: 2,
                longestKill: 180,
                winPlace: 1,
                heals: 3,
                boosts: 4,
                deathType: 'alive',
              },
            ],
          },
        ],
      });
      pubgClient.openTelemetryStream.mockImplementation(async () => {
        const compressed = gzipSync(Buffer.from('[]', 'utf8'));
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(compressed));
            controller.close();
          },
        });
      });

      const llmClient = {
        completeJson: vi.fn(async () => ({
          data: {
            advices: [
              {
                accountId: 'acc-alice',
                archetype: '突击手',
                summary: '枪线果断，节奏稳健。',
                tips: ['继续保持进圈控点。'],
              },
            ],
          },
          model: 'gpt-4o-mini',
          elapsedMs: 120,
          usedJsonMode: true,
        })),
        close: vi.fn(async () => {}),
      };

      const shutdownOrder: string[] = [];
      const dataRetentionService = {
        start: vi.fn(),
        stop: vi.fn(async () => {
          shutdownOrder.push('retention_stop');
        }),
      };

      const { DatabaseSync } = await import('node:sqlite');
      const origClose = DatabaseSync.prototype.close;
      vi.spyOn(DatabaseSync.prototype, 'close').mockImplementation(function (this: DatabaseSync) {
        shutdownOrder.push('db_close');
        return origClose.call(this);
      });

      let capturedOnEvent: KookWsClientOptions['onEvent'] | null = null;
      const logger = createSilentLogger();

      const app = await createApp(
        makeConfig(dbPath, {
          interactionMode: 'interactive',
          adviceMode: 'llm',
          pollIntervalSec: 3600,
          llm: {
            baseUrl: 'https://relay.example.com/v1',
            apiKey: 'sk-secret-bootstrap-check',
            model: 'gpt-4o-mini',
            scope: 'both',
            style: 'balanced',
            timeoutMs: 5000,
            maxRetries: 0,
          },
          retention: {
            matchCacheDays: 1,
            processedMatchDays: 15,
            dailyStatsMonths: 2,
            cleanupHour: 5,
          },
          monthlySummaryEnabled: true,
          monthlySummaryHour: 10,
        }),
        {
          logger,
          pubgClient,
          llmClient,
          kookClient,
          cardRenderer,
          dataRetentionService,
          createKookWsClient: (opts) => {
            capturedOnEvent = opts.onEvent;
            return {
              start: vi.fn(async () => {}),
              stop: vi.fn(async () => {}),
            };
          },
          nowMs: () => Date.now(),
          maxStartupJitterMs: 0,
          runPollerImmediatelyOnStart: false,
        },
      );
      activeApps.push(app);

      try {
        await app.start();
        expect(dataRetentionService.start).toHaveBeenCalledTimes(1);

        // Verify startup log prints retention & monthly metadata without secrets
        const startedCall = logger.info.mock.calls.find(
          (call) => call[1] === 'KookPUBGBot started',
        );
        expect(startedCall?.[0]).toMatchObject({
          retention: {
            matchCacheDays: 1,
            processedMatchDays: 15,
            dailyStatsMonths: 2,
            cleanupHour: 5,
          },
          monthlySummaryEnabled: true,
          monthlySummaryHour: 10,
        });

        // First !pubg last -> real fetch + telemetry + LLM + caches non-degraded ViewModel
        await capturedOnEvent!({
          channel_type: 'GROUP',
          type: 9,
          target_id: 'chan-pubg-1',
          author_id: 'u1',
          content: '!pubg last Alice',
          msg_id: 'msg-last-1',
          msg_timestamp: Date.now(),
          extra: { type: 9, author: { id: 'u1', bot: false } },
        });
        expect(pubgClient.fetchMatch).toHaveBeenCalledTimes(1);
        expect(pubgClient.openTelemetryStream).toHaveBeenCalledTimes(1);
        expect(llmClient.completeJson).toHaveBeenCalledTimes(1);
        expect(cardRenderer.render).toHaveBeenCalledTimes(1);

        // Second !pubg last from another user 1s later -> MUST hit 10m AssetUrlCache (0 extra fetchMatch / telemetry / LLM / render / upload!)
        await capturedOnEvent!({
          channel_type: 'GROUP',
          type: 9,
          target_id: 'chan-pubg-1',
          author_id: 'u2',
          content: '!pubg last Alice',
          msg_id: 'msg-last-2',
          msg_timestamp: Date.now() + 1000,
          extra: { type: 9, author: { id: 'u2', bot: false } },
        });
        expect(pubgClient.fetchMatch).toHaveBeenCalledTimes(1);
        expect(pubgClient.openTelemetryStream).toHaveBeenCalledTimes(1);
        expect(llmClient.completeJson).toHaveBeenCalledTimes(1);
        expect(cardRenderer.render).toHaveBeenCalledTimes(1);
        expect(kookClient.uploadAsset).toHaveBeenCalledTimes(1);
        expect(kookClient.sendChannelImage).toHaveBeenCalledTimes(2);

        // Third !pubg last after 11m (past 10m AssetUrlCache TTL, inside 1d MatchReportCacheStore TTL) -> re-renders without extra fetch/telemetry/LLM!
        await vi.advanceTimersByTimeAsync(11 * 60_000);
        await capturedOnEvent!({
          channel_type: 'GROUP',
          type: 9,
          target_id: 'chan-pubg-1',
          author_id: 'u1',
          content: '!pubg last Alice',
          msg_id: 'msg-last-3',
          msg_timestamp: Date.now(),
          extra: { type: 9, author: { id: 'u1', bot: false } },
        });
        expect(pubgClient.fetchMatch).toHaveBeenCalledTimes(1);
        expect(pubgClient.openTelemetryStream).toHaveBeenCalledTimes(1);
        expect(llmClient.completeJson).toHaveBeenCalledTimes(1);
        expect(cardRenderer.render).toHaveBeenCalledTimes(2);
        expect(kookClient.sendChannelImage).toHaveBeenCalledTimes(3);

        // Manual !pubg month (after 15s heavy-command cooldown) -> renders November report without polluting monthly_summary_sent:2026-11
        await vi.advanceTimersByTimeAsync(20_000);
        await capturedOnEvent!({
          channel_type: 'GROUP',
          type: 9,
          target_id: 'chan-pubg-1',
          author_id: 'u1',
          content: '!pubg month',
          msg_id: 'msg-month-1',
          msg_timestamp: Date.now(),
          extra: { type: 9, author: { id: 'u1', bot: false } },
        });
        expect(cardRenderer.renderMonthlySummary).toHaveBeenCalledTimes(1);
        expect(kookClient.uploadAsset).toHaveBeenLastCalledWith(
          expect.any(Buffer),
          'pubg-monthly-summary-2026-11.png',
        );

        await app.stop();
        activeApps.pop();

        // DataRetentionService.stop() MUST execute strictly BEFORE db.close()
        const retentionIdx = shutdownOrder.indexOf('retention_stop');
        const dbCloseIdx = shutdownOrder.indexOf('db_close');
        expect(retentionIdx).toBeGreaterThanOrEqual(0);
        expect(dbCloseIdx).toBeGreaterThan(retentionIdx);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.restoreAllMocks();
      }

      // Confirm manual !pubg month did NOT pollute monthly_summary_sent:2026-11
      const verifyDb = openDatabase(dbPath);
      openDbs.push(verifyDb);
      const verifyStats = new DailyStatsStore(verifyDb, 'chan-pubg-1');
      expect(verifyStats.getMonthlySummarySent('2026-11')).toBeNull();
    });
  });

  describe('v1.1.0 Public Profile, Admin API v1 Hot-Reload, SIGHUP Coexistence & Shutdown Order (RF-4, RF-8, RF-10)', () => {
    it('redacts v1.1.0 Admin API and shared-key secret fields in pino logs', () => {
      const chunks: string[] = [];
      const stream = new Writable({
        write(chunk, _encoding, callback) {
          chunks.push(chunk.toString());
          callback();
        },
      });
      const logger = createAppLogger('info', stream);
      logger.info(
        {
          secret: 'raw-secret-1',
          secretHash: 'hash-val-1',
          secretSalt: 'salt-val-1',
          adminSecret: 'admin-secret-1',
          apiKeyEnc: 'enc:v1:abc',
          pathPrefix: 'secretprefix123456',
          nested: {
            secretHash: 'hash-val-2',
            secretSalt: 'salt-val-2',
            adminSecret: 'admin-secret-2',
            apiKeyEnc: 'enc:v1:def',
            pathPrefix: 'nestedprefix123456',
          },
        },
        'v1.1.0 redact check',
      );
      const output = chunks.join('');
      for (const leak of [
        'raw-secret-1',
        'hash-val-1',
        'salt-val-1',
        'admin-secret-1',
        'enc:v1:abc',
        'secretprefix123456',
        'hash-val-2',
        'salt-val-2',
        'admin-secret-2',
        'enc:v1:def',
        'nestedprefix123456',
      ]) {
        expect(output).not.toContain(leak);
      }
      expect(output).toContain('[REDACTED]');
    });

    it('boots in public mode ignoring residual channels.json and legacy .env, serves Admin API v1 (/meta, /overview, PATCH /system/settings, reload-channels 409), hot-rotates prefix/secret and disables without dropping WS, and manages bot.pid lifecycle (RF-4, RF-8, RF-10)', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'kook-pubg-public-e2e-'));
      tempDirs.push(dir);
      const dbPath = join(dir, 'bot.sqlite');
      const channelsPath = join(dir, 'channels.json');
      const adminConfigPath = join(dir, 'admin-api.json');
      const pidFilePath = join(dir, 'bot.pid');

      // Place a residual channels.json that MUST be ignored in public mode
      writeFileSync(
        channelsPath,
        JSON.stringify({
          version: 1,
          channels: [
            {
              channelId: 'residual-file-chan',
              name: 'ShouldBeIgnored',
              pubgApiKey: 'file-key-should-be-ignored',
              interactionMode: 'interactive',
            },
          ],
        }),
      );

      const { createServer } = await import('node:net');
      const freePort = await new Promise<number>((resolvePort, rejectPort) => {
        const probe = createServer();
        probe.once('error', rejectPort);
        probe.listen(0, '127.0.0.1', () => {
          const info = probe.address();
          if (!info || typeof info === 'string') {
            probe.close(() => rejectPort(new Error('Failed to allocate ephemeral port')));
            return;
          }
          const allocated = info.port;
          probe.close((err) => (err ? rejectPort(err) : resolvePort(allocated)));
        });
      });

      const masterKey = randomBytes(32);
      const initialPrefix = generateRandomPathPrefix(20);
      const initialSecret = generateAdminSecret(32);
      const initialHash = hashAdminSecret(initialSecret);
      saveAdminApiConfigAtomic(adminConfigPath, {
        version: 1,
        enabled: true,
        host: '127.0.0.1',
        port: freePort,
        pathPrefix: initialPrefix,
        secretSalt: initialHash.salt,
        secretHash: initialHash.hash,
        corsOrigins: ['https://admin.example.com'],
        trustProxy: false,
        updatedAt: new Date().toISOString(),
      });

      const { pubgClient, kookClient, cardRenderer } = makeMockClients();
      const wsStart = vi.fn(async () => {});
      const wsStop = vi.fn(async () => {});
      const wsGetMetrics = vi.fn(() => ({
        connected: true,
        lastHeartbeatLatencyMs: 42,
        reconnectCount24h: 1,
      }));
      const fullKookClient = {
        ...kookClient,
        getCurrentUser: vi.fn(async () => ({
          id: 'bot-user-99',
          username: 'PUBGBot',
          clientId: 'client-id-99',
        })),
        getGuildList: vi.fn(async () => ({
          items: [],
          meta: { page: 1, pageTotal: 0, pageSize: 50, total: 0 },
        })),
        leaveGuild: vi.fn(async () => {}),
        deleteChannelMessage: vi.fn(async () => {}),
      };

      const shutdownOrder: string[] = [];
      const archiveBackupService = {
        start: vi.fn(),
        stop: vi.fn(async () => {
          shutdownOrder.push('archive_backup_stop');
        }),
        getLastBackupAt: vi.fn(() => '2026-12-26T03:30:00.000Z'),
      };
      const dataRetentionService = {
        start: vi.fn(),
        stop: vi.fn(async () => {
          shutdownOrder.push('retention_stop');
        }),
        runOnce: vi.fn(() => ({
          ranAtUtc: '2026-12-26T04:00:00.000Z',
          deletedMatchCache: 0,
          deletedProcessedMatches: 0,
          deletedDailyStats: 0,
          deletedDailySummaryPushes: 0,
          purgedExitedGuilds: 0,
          prunedAuditLogs: 0,
          prunedBroadcastJobs: 0,
          executedAtIso: '2026-12-26T04:00:00.000Z',
          matchReportCacheDeleted: 0,
          terminalErrorsCleared: 0,
          processedMatchesDeleted: 0,
          dailyStatsDeleted: 0,
          dailySummaryMetaDeleted: 0,
          monthlySentMetaDeleted: 0,
          totalDeletedRows: 0,
          purgedChannelMonths: [],
          skippedChannelMonths: [],
          autoVacuumMode: 2,
          freelistCountBeforeVacuum: 0,
          incrementalVacuumRan: false,
          walCheckpointed: false,
          optimized: false,
          durationMs: 0,
        })),
        getLastRunAtUtc: vi.fn(() => '2026-12-26T04:00:00.000Z'),
      };

      const { DatabaseSync } = await import('node:sqlite');
      const origClose = DatabaseSync.prototype.close;
      const closeSpy = vi
        .spyOn(DatabaseSync.prototype, 'close')
        .mockImplementation(function (this: DatabaseSync) {
          shutdownOrder.push('db_close');
          return origClose.call(this);
        });

      const logger = createSilentLogger();

      const app = await createApp(
        makeConfig(dbPath, {
          deploymentProfile: 'public',
          configMasterKey: masterKey,
          kookAppId: '123456789',
          kookChannelId: 'legacy-env-should-be-ignored',
          pubgApiKey: 'legacy-key-should-be-ignored',
          channelsFilePath: channelsPath,
          selfServeOnboardingEnabled: true,
          inviteCodeRequired: true,
          maxActiveChannels: 150,
          renderConcurrency: 2,
          retention: {
            matchCacheDays: 1,
            processedMatchDays: 15,
            dailyStatsMonths: 1,
            cleanupHour: 4,
          },
        }),
        {
          cwd: dir,
          logger,
          pubgClient,
          kookClient: fullKookClient,
          cardRenderer,
          archiveBackupService,
          dataRetentionService,
          adminApiConfigPath: adminConfigPath,
          adminApiWatcherPollMs: 60_000,
          botPidFilePath: pidFilePath,
          dailyMaintenanceIntervalMs: 60_000,
          createKookWsClient: () => ({
            start: wsStart,
            stop: wsStop,
            getMetrics: wsGetMetrics,
          }),
          maxStartupJitterMs: 0,
          runPollerImmediatelyOnStart: false,
        },
      );
      activeApps.push(app);

      try {
        await app.start();

        // 1. Public mode warned about residual channels.json & did NOT activate file or legacy_env channels
        expect(logger.warn).toHaveBeenCalledWith(
          expect.objectContaining({ channelsFilePath: channelsPath }),
          expect.stringContaining('DEPLOYMENT_PROFILE=public'),
        );
        expect(fullKookClient.getCurrentUser).toHaveBeenCalledTimes(1);
        expect(wsStart).toHaveBeenCalledTimes(1);
        expect(existsSync(pidFilePath)).toBe(true);
        expect(readFileSync(pidFilePath, 'utf8').trim()).toBe(String(process.pid));

        // 2. reloadFileChannels() in public mode ignores channels.json completely
        const reloadResult = await app.reloadFileChannels();
        expect(reloadResult).toEqual({
          added: [],
          updated: [],
          removed: [],
          unchanged: [],
          skippedOverCapacity: [],
        });

        // 3. Query Admin API v1 over real loopback HTTP
        const addr = app.getAdminApiAddress();
        expect(addr).not.toBeNull();
        const port = addr!.port;
        const baseUrl = `http://127.0.0.1:${port}`;

        const metaRes = await fetch(`${baseUrl}/${initialPrefix}/api/v1/meta`, {
          headers: { Authorization: `Bearer ${initialSecret}` },
        });
        expect(metaRes.status).toBe(200);
        const metaJson = (await metaRes.json()) as {
          ok: boolean;
          data: {
            deploymentProfile: string;
            botVersion: string;
            capabilities: string[];
            botIdentity: { userId: string | null; username: string | null };
          };
        };
        expect(metaJson.ok).toBe(true);
        expect(metaJson.data.deploymentProfile).toBe('public');
        expect(metaJson.data.botVersion).toBe('1.1.0');
        expect(metaJson.data.botIdentity.userId).toBe('bot-user-99');
        expect(metaJson.data.capabilities).not.toContain('reload_file_channels');

        const settingsRes = await fetch(`${baseUrl}/${initialPrefix}/api/v1/system/settings`, {
          headers: { Authorization: `Bearer ${initialSecret}` },
        });
        expect(settingsRes.status).toBe(200);
        const settingsJson = (await settingsRes.json()) as {
          data: { retentionPolicy: { processedMatchRetentionDays: number } };
        };
        expect(settingsJson.data.retentionPolicy.processedMatchRetentionDays).toBe(15);

        const overviewRes = await fetch(`${baseUrl}/${initialPrefix}/api/v1/overview`, {
          headers: { Authorization: `Bearer ${initialSecret}` },
        });
        expect(overviewRes.status).toBe(200);
        const overviewJson = (await overviewRes.json()) as {
          ok: boolean;
          data: {
            deploymentProfile: string;
            channelsSummary: { total: number; maxActive: number };
            system: {
              sqlite: {
                schemaVersion: number;
                lastRetentionRunAt: string | null;
                lastBackupAt: string | null;
              };
              ws: { connected: boolean; lastHeartbeatLatencyMs: number | null; reconnectCount24h: number };
            };
          };
        };
        expect(overviewJson.data.deploymentProfile).toBe('public');
        expect(overviewJson.data.channelsSummary.total).toBe(0);
        expect(overviewJson.data.channelsSummary.maxActive).toBe(150);
        expect(overviewJson.data.system.sqlite.schemaVersion).toBe(4);
        expect(overviewJson.data.system.sqlite.lastRetentionRunAt).toBe('2026-12-26T04:00:00.000Z');
        expect(overviewJson.data.system.sqlite.lastBackupAt).toBe('2026-12-26T03:30:00.000Z');
        expect(overviewJson.data.system.ws).toEqual({
          connected: true,
          lastHeartbeatLatencyMs: 42,
          reconnectCount24h: 1,
        });

        // POST /system/actions/reload-channels returns 409 CONFLICT in public mode
        const reloadApiRes = await fetch(
          `${baseUrl}/${initialPrefix}/api/v1/system/actions/reload-channels`,
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${initialSecret}` },
          },
        );
        expect(reloadApiRes.status).toBe(409);

        // PATCH /system/settings rejects retentionPolicy (403) and persists dynamic settings
        const forbidRes = await fetch(`${baseUrl}/${initialPrefix}/api/v1/system/settings`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${initialSecret}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ retentionPolicy: { processedMatchRetentionDays: 30 } }),
        });
        expect(forbidRes.status).toBe(403);

        const patchRes = await fetch(`${baseUrl}/${initialPrefix}/api/v1/system/settings`, {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${initialSecret}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            inviteCodeRequired: false,
            limits: { maxActiveChannels: 88 },
          }),
        });
        expect(patchRes.status).toBe(200);
        const patchJson = (await patchRes.json()) as {
          data: { inviteCodeRequired: boolean; limits: { maxActiveChannels: number } };
        };
        expect(patchJson.data.inviteCodeRequired).toBe(false);
        expect(patchJson.data.limits.maxActiveChannels).toBe(88);

        // 4. Hot-rotate pathPrefix (keep same port) -> old prefix immediately returns stealth 404, WS never drops
        const nextPrefix = generateRandomPathPrefix(20);
        saveAdminApiConfigAtomic(adminConfigPath, {
          version: 1,
          enabled: true,
          host: '127.0.0.1',
          port,
          pathPrefix: nextPrefix,
          secretSalt: initialHash.salt,
          secretHash: initialHash.hash,
          corsOrigins: ['https://admin.example.com'],
          trustProxy: false,
          updatedAt: new Date(Date.now() + 1000).toISOString(),
        });
        await app.reloadAdminApiConfig();

        const oldPrefixRes = await fetch(`${baseUrl}/${initialPrefix}/api/v1/meta`, {
          headers: { Authorization: `Bearer ${initialSecret}` },
        });
        expect(oldPrefixRes.status).toBe(404);
        expect(oldPrefixRes.headers.get('access-control-allow-origin')).toBeNull();
        expect(oldPrefixRes.headers.get('x-request-id')).toBeNull();

        const newPrefixRes = await fetch(`${baseUrl}/${nextPrefix}/api/v1/meta`, {
          headers: { Authorization: `Bearer ${initialSecret}` },
        });
        expect(newPrefixRes.status).toBe(200);

        // 5. Hot-rotate admin secret -> old secret returns 401, new secret returns 200
        const nextSecret = generateAdminSecret(32);
        const nextHash = hashAdminSecret(nextSecret);
        saveAdminApiConfigAtomic(adminConfigPath, {
          version: 1,
          enabled: true,
          host: '127.0.0.1',
          port,
          pathPrefix: nextPrefix,
          secretSalt: nextHash.salt,
          secretHash: nextHash.hash,
          corsOrigins: ['https://admin.example.com'],
          trustProxy: false,
          updatedAt: new Date(Date.now() + 2000).toISOString(),
        });
        await app.reloadAdminApiConfig();

        const oldSecretRes = await fetch(`${baseUrl}/${nextPrefix}/api/v1/meta`, {
          headers: { Authorization: `Bearer ${initialSecret}` },
        });
        expect(oldSecretRes.status).toBe(401);

        const newSecretRes = await fetch(`${baseUrl}/${nextPrefix}/api/v1/meta`, {
          headers: { Authorization: `Bearer ${nextSecret}` },
        });
        expect(newSecretRes.status).toBe(200);
        expect(wsStop).not.toHaveBeenCalled();

        // 6. Hot-disable Admin API -> releases listener without dropping WS
        saveAdminApiConfigAtomic(adminConfigPath, {
          version: 1,
          enabled: false,
          host: '127.0.0.1',
          port,
          pathPrefix: nextPrefix,
          secretSalt: nextHash.salt,
          secretHash: nextHash.hash,
          corsOrigins: [],
          trustProxy: false,
          updatedAt: new Date(Date.now() + 3000).toISOString(),
        });
        await app.reloadAdminApiConfig();
        expect(app.getAdminApiAddress()).toBeNull();
        expect(wsStop).not.toHaveBeenCalled();

        // 7. Strict graceful shutdown order: archiveBackup & retention stop strictly before db.close(); bot.pid removed
        await app.stop();
        activeApps.pop();

        expect(wsStop).toHaveBeenCalledTimes(1);
        const archiveIdx = shutdownOrder.indexOf('archive_backup_stop');
        const retentionIdx = shutdownOrder.indexOf('retention_stop');
        const dbCloseIdx = shutdownOrder.indexOf('db_close');
        expect(archiveIdx).toBeGreaterThanOrEqual(0);
        expect(retentionIdx).toBeGreaterThan(archiveIdx);
        expect(dbCloseIdx).toBeGreaterThan(retentionIdx);
        expect(existsSync(pidFilePath)).toBe(false);
      } finally {
        closeSpy.mockRestore();
      }
    });

    it('coexists cleanly on SIGHUP in both private (channels + admin API) and public (admin API only) modes (RF-8)', async () => {
      const logger = createSilentLogger();

      const privateApp = {
        reloadFileChannels: vi.fn(async () => ({
          added: [],
          updated: [],
          removed: [],
          unchanged: [],
          skippedOverCapacity: [],
        })),
        reloadAdminApiConfig: vi.fn(async () => {}),
      };
      const privateHandler = createSigHupHandler({
        deploymentProfile: 'private',
        app: privateApp,
        logger,
      });
      privateHandler();
      await Promise.resolve();
      await Promise.resolve();
      expect(privateApp.reloadFileChannels).toHaveBeenCalledTimes(1);
      expect(privateApp.reloadAdminApiConfig).toHaveBeenCalledTimes(1);

      const publicApp = {
        reloadFileChannels: vi.fn(async () => ({
          added: [],
          updated: [],
          removed: [],
          unchanged: [],
          skippedOverCapacity: [],
        })),
        reloadAdminApiConfig: vi.fn(async () => {}),
      };
      const publicHandler = createSigHupHandler({
        deploymentProfile: 'public',
        app: publicApp,
        logger,
      });
      publicHandler();
      await Promise.resolve();
      await Promise.resolve();
      expect(publicApp.reloadFileChannels).not.toHaveBeenCalled();
      expect(publicApp.reloadAdminApiConfig).toHaveBeenCalledTimes(1);
    });

    it('covers QA #133 fixes: hibernated autoPushPaused SQL, deleted_channel disable persistence, dynamic inviteCodeRequired, hot getBindMode, and shared key add/rotate/disable lifecycle', async () => {
      const { createServer } = await import('node:net');
      const { fingerprintSecret: fpSecret } = await import('../../src/security/secret-box.js');

      const dir = mkdtempSync(join(tmpdir(), 'kook-pubg-qa133-'));
      tempDirs.push(dir);
      const dbPath = join(dir, 'bot.sqlite');
      const adminConfigPath = join(dir, 'admin-api.json');
      const pidFilePath = join(dir, 'bot.pid');
      const masterKey = randomBytes(32);

      // Seed DB with: hibernated channel (no runtime), deletable active channel, and shared-pool channel awaiting its first key.
      const seedDb = openDatabase(dbPath);
      const seedSecretBox = new SecretBox(masterKey);
      const seedChannels = new ChannelStore(seedDb, seedSecretBox);
      seedChannels.insertChannel({
        channelId: 'ch-hib',
        guildId: 'g-1',
        channelName: 'Hibernated',
        enabled: true,
        hibernatedAt: '2026-12-01T00:00:00.000Z',
        pubgApiKey: 'byok-hib-key-1',
        ownerKookId: 'owner-1',
      });
      seedChannels.insertChannel({
        channelId: 'ch-del',
        guildId: 'g-del',
        channelName: 'ToDelete',
        enabled: true,
        pubgApiKey: 'byok-del-key-1',
        ownerKookId: 'owner-1',
      });
      seedChannels.insertChannel({
        channelId: 'ch-wait',
        guildId: 'g-wait',
        channelName: 'WaitingSharedKey',
        enabled: true,
        tier: 'shared_trial',
        useSharedPubgPool: true,
        ownerKookId: 'owner-1',
        pollIntervalSec: 300,
      });
      seedDb.close();

      const freePort = await new Promise<number>((resolvePort, rejectPort) => {
        const probe = createServer();
        probe.once('error', rejectPort);
        probe.listen(0, '127.0.0.1', () => {
          const info = probe.address();
          if (!info || typeof info === 'string') {
            probe.close(() => rejectPort(new Error('Failed to allocate ephemeral port')));
            return;
          }
          const allocated = info.port;
          probe.close((err) => (err ? rejectPort(err) : resolvePort(allocated)));
        });
      });

      const prefix = generateRandomPathPrefix(20);
      const secret = generateAdminSecret(32);
      const hash = hashAdminSecret(secret);
      saveAdminApiConfigAtomic(adminConfigPath, {
        version: 1,
        enabled: true,
        host: '127.0.0.1',
        port: freePort,
        pathPrefix: prefix,
        secretSalt: hash.salt,
        secretHash: hash.hash,
        corsOrigins: [],
        trustProxy: false,
        updatedAt: new Date().toISOString(),
      });

      const acquiredFingerprints: string[] = [];
      const mockPoolClient = {
        fetchPlayersByNames: vi.fn(async () => []),
        fetchPlayersByIds: vi.fn(async () => []),
        fetchMatch: vi.fn(async () => {
          throw new Error('Unexpected fetchMatch');
        }),
        openTelemetryStream: vi.fn(async () => {
          throw new Error('Unexpected openTelemetryStream');
        }),
        verifyApiKey: vi.fn(async () => ({
          ok: true,
          status: 200,
          latencyMs: 10,
          rateLimitRpm: 10,
        })),
      };
      const mockKeyPool = {
        acquireClient: vi.fn((params: { apiKey: string }) => {
          const fp = fpSecret(params.apiKey);
          acquiredFingerprints.push(fp);
          return {
            client: mockPoolClient as unknown as ReturnType<PubgKeyPool['acquireClient']>['client'],
            fingerprint: fp,
            release: () => {},
          };
        }),
        closeAll: vi.fn(async () => {}),
      };

      const dmMessages: string[] = [];
      const { kookClient, cardRenderer } = makeMockClients();
      const fullKook = {
        ...kookClient,
        deleteChannelMessage: vi.fn(async () => {}),
        createUserChat: vi.fn(async () => ({
          chatCode: 'chat-owner-1',
          isFriend: true,
          isBlocked: false,
          isTargetBlocked: false,
        })),
        sendDirectMessage: vi.fn(async (_code: string, content: string) => {
          dmMessages.push(content);
          return { msgId: `dm-${dmMessages.length}` };
        }),
        getGuildView: vi.fn(async (guildId: string) => ({
          id: guildId,
          name: 'QA Guild',
          userId: 'owner-qa',
          roles: [],
          channels: [{ id: 'ch-new-setup', name: 'general', type: 1, isCategory: false }],
        })),
        getChannelView: vi.fn(async (channelId: string) => ({
          id: channelId,
          guildId: 'g-setup',
          name: 'general',
          type: 1,
          permissionOverwrites: [],
          permissionUsers: [],
        })),
        getUserView: vi.fn(async () => ({
          id: 'owner-qa',
          username: 'Owner',
          roles: [],
        })),
        getGuildList: vi.fn(async () => ({
          items: [],
          meta: { page: 1, pageTotal: 0, pageSize: 50, total: 0 },
        })),
        leaveGuild: vi.fn(async () => {}),
        getCurrentUser: vi.fn(async () => ({
          id: 'bot-qa',
          username: 'PUBGBot',
          clientId: 'cid-qa',
        })),
      };

      let capturedOnEvent: KookWsClientOptions['onEvent'] | null = null;
      const app = await createApp(
        makeConfig(dbPath, {
          deploymentProfile: 'public',
          configMasterKey: masterKey,
          inviteCodeRequired: true,
          selfServeOnboardingEnabled: true,
          maxActiveChannels: 50,
          channelsFilePath: join(dir, 'missing-channels.json'),
        }),
        {
          cwd: dir,
          logger: createSilentLogger(),
          pubgKeyPool: mockKeyPool,
          kookClient: fullKook,
          cardRenderer,
          adminApiConfigPath: adminConfigPath,
          adminApiWatcherPollMs: 60_000,
          botPidFilePath: pidFilePath,
          dailyMaintenanceIntervalMs: 60_000,
          verifyPubgApiKey: vi.fn(async () => ({
            ok: true,
            status: 200,
            latencyMs: 12,
            rateLimitLimit: 10,
          })),
          createKookWsClient: (opts) => {
            capturedOnEvent = opts.onEvent;
            return {
              start: vi.fn(async () => {}),
              stop: vi.fn(async () => {}),
              getMetrics: () => ({ connected: true, lastHeartbeatLatencyMs: 10, reconnectCount24h: 0 }),
            };
          },
          maxStartupJitterMs: 0,
          runPollerImmediatelyOnStart: false,
        },
      );
      activeApps.push(app);

      await app.start();
      const baseUrl = `http://127.0.0.1:${freePort}/${prefix}/api/v1`;
      const headers = {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
      };

      // #1: PATCH /channels/ch-hib { autoPushPaused: true } must succeed (no channel_meta.updated_at crash)
      const pauseRes = await fetch(`${baseUrl}/channels/ch-hib`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ autoPushPaused: true }),
      });
      expect(pauseRes.status).toBe(200);
      const checkPauseDb = openDatabase(dbPath);
      const metaRow = checkPauseDb
        .prepare("SELECT value FROM channel_meta WHERE channel_id = 'ch-hib' AND key = 'auto_push_paused'")
        .get() as { value: string } | undefined;
      expect(metaRow?.value).toBe('1');
      checkPauseDb.close();

      // #3: deleted_channel event stops runtime AND sets enabled=false in SQLite
      await capturedOnEvent!({
        channel_type: 'GROUP',
        type: 255,
        target_id: 'g-del',
        author_id: 'system',
        content: '',
        msg_id: 'evt-del-ch',
        msg_timestamp: Date.now(),
        extra: { type: 'deleted_channel', body: { id: 'ch-del' } },
      });
      const checkDelDb = openDatabase(dbPath);
      const delRow = new ChannelStore(checkDelDb, seedSecretBox).findByChannelId('ch-del');
      expect(delRow?.enabled).toBe(false);
      checkDelDb.close();

      // #4: PATCH /system/settings { inviteCodeRequired: false } immediately disables invite-code Step 0 in !pubg setup
      const settingsPatchRes = await fetch(`${baseUrl}/system/settings`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ inviteCodeRequired: false }),
      });
      expect(settingsPatchRes.status).toBe(200);
      await capturedOnEvent!({
        channel_type: 'GROUP',
        type: 9,
        target_id: 'ch-new-setup',
        author_id: 'owner-qa',
        content: '!pubg setup',
        msg_id: 'msg-setup-no-invite',
        msg_timestamp: Date.now(),
        extra: { type: 9, guild_id: 'g-setup', author: { id: 'owner-qa', bot: false } },
      });
      expect(dmMessages.length).toBeGreaterThanOrEqual(1);
      const setupCard = dmMessages[dmMessages.length - 1]!;
      expect(setupCard).not.toContain('输入邀请码');
      expect(setupCard).toContain('PUBG');

      // #5: Hot-changing host 127.0.0.1 -> 0.0.0.0 updates /meta adminApi.bindMode from loopback to custom
      const metaBefore = (
        await (await fetch(`${baseUrl}/meta`, { headers: { ...headers, Connection: 'close' } })).json()
      ) as {
        data: { adminApi: { bindMode: string } };
      };
      expect(metaBefore.data.adminApi.bindMode).toBe('loopback');

      saveAdminApiConfigAtomic(adminConfigPath, {
        version: 1,
        enabled: true,
        host: '0.0.0.0',
        port: freePort,
        pathPrefix: prefix,
        secretSalt: hash.salt,
        secretHash: hash.hash,
        corsOrigins: [],
        trustProxy: false,
        updatedAt: new Date(Date.now() + 5000).toISOString(),
      });
      await app.reloadAdminApiConfig();

      const metaAfter = (
        await (await fetch(`${baseUrl}/meta`, { headers: { ...headers, Connection: 'close' } })).json()
      ) as {
        data: { adminApi: { bindMode: string } };
      };
      expect(metaAfter.data.adminApi.bindMode).toBe('custom');

      // #6: Adding first shared key activates ch-wait; rotating apiKey updates runtime fingerprint; disabling stops runtime
      const key1 = 'shared-key-alpha-secret';
      const createKeyRes = await fetch(`${baseUrl}/shared-keys`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          label: 'pool-1',
          apiKey: key1,
          configuredRpm: 10,
          verifyBeforeSave: false,
        }),
      });
      expect(createKeyRes.status).toBe(201);
      const createdKey = (await createKeyRes.json()) as { data: { id: string } };
      const keyId = createdKey.data.id;

      const waitAfterAdd = (await (
        await fetch(`${baseUrl}/channels/ch-wait`, { headers })
      ).json()) as { data: { status: string; sharedPubgKeyId: string | null } };
      expect(waitAfterAdd.data.status).toBe('running');
      expect(waitAfterAdd.data.sharedPubgKeyId).toBe(keyId);
      expect(acquiredFingerprints).toContain(fpSecret(key1));

      const key2 = 'shared-key-beta-rotated';
      const rotateRes = await fetch(`${baseUrl}/shared-keys/${keyId}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ apiKey: key2 }),
      });
      expect(rotateRes.status).toBe(200);
      expect(acquiredFingerprints).toContain(fpSecret(key2));

      const disableRes = await fetch(`${baseUrl}/shared-keys/${keyId}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ enabled: false }),
      });
      expect(disableRes.status).toBe(200);
      const waitAfterDisable = (await (
        await fetch(`${baseUrl}/channels/ch-wait`, { headers })
      ).json()) as { data: { status: string } };
      expect(waitAfterDisable.data.status).toBe('paused');

      await app.stop();
      activeApps.pop();
    });

    it('distributes channels across distinct backup shared keys during 401 failover in reassignChannelKey (#133)', async () => {
      const { SharedKeyStore } = await import('../../src/storage/shared-key-store.js');
      const { buildSharedKeyAad } = await import('../../src/pubg/shared-key-pool.js');
      const { fingerprintSecret: fpSecret } = await import('../../src/security/secret-box.js');
      const { PubgApiError } = await import('../../src/pubg/client.js');

      const dir = mkdtempSync(join(tmpdir(), 'kook-pubg-qa133-failover-'));
      tempDirs.push(dir);
      const dbPath = join(dir, 'bot.sqlite');
      const masterKey = randomBytes(32);
      const secretBox = new SecretBox(masterKey);

      const badRaw = 'shared-bad-key-401';
      const b1Raw = 'shared-backup-key-one';
      const b2Raw = 'shared-backup-key-two';

      const seedDb = openDatabase(dbPath);
      const skStore = new SharedKeyStore(seedDb);
      skStore.create({
        id: 'sk_bad',
        label: 'bad',
        apiKeyEnc: secretBox.encrypt(badRaw, buildSharedKeyAad('sk_bad')),
        keyFingerprint: fpSecret(badRaw),
        configuredRpm: 10,
      });
      skStore.create({
        id: 'sk_b1',
        label: 'backup-1',
        apiKeyEnc: secretBox.encrypt(b1Raw, buildSharedKeyAad('sk_b1')),
        keyFingerprint: fpSecret(b1Raw),
        configuredRpm: 10,
      });
      skStore.create({
        id: 'sk_b2',
        label: 'backup-2',
        apiKeyEnc: secretBox.encrypt(b2Raw, buildSharedKeyAad('sk_b2')),
        keyFingerprint: fpSecret(b2Raw),
        configuredRpm: 10,
      });

      const chStore = new ChannelStore(seedDb, secretBox);
      chStore.insertChannel({
        channelId: 'ch-f1',
        guildId: 'g-f1',
        channelName: 'Failover1',
        enabled: true,
        tier: 'shared_trial',
        useSharedPubgPool: true,
        sharedPubgKeyId: 'sk_bad',
        ownerKookId: 'owner-1',
        pollIntervalSec: 300,
      });
      chStore.insertChannel({
        channelId: 'ch-f2',
        guildId: 'g-f2',
        channelName: 'Failover2',
        enabled: true,
        tier: 'shared_trial',
        useSharedPubgPool: true,
        sharedPubgKeyId: 'sk_bad',
        ownerKookId: 'owner-1',
        pollIntervalSec: 300,
      });
      const r1 = new RosterStore(seedDb, 'ch-f1');
      r1.upsertPlayer({ accountId: 'acc-f1', pubgName: 'F1', platform: 'steam' });
      const r2 = new RosterStore(seedDb, 'ch-f2');
      r2.upsertPlayer({ accountId: 'acc-f2', pubgName: 'F2', platform: 'steam' });
      seedDb.close();

      const { kookClient, cardRenderer } = makeMockClients();

      const mockKeyPool = {
        acquireClient: vi.fn((params: { apiKey: string }) => {
          const isBad = params.apiKey === badRaw;
          const client = {
            fetchPlayersByNames: vi.fn(async () => []),
            fetchPlayersByIds: vi.fn(async () => {
              if (isBad) {
                throw new PubgApiError('Unauthorized', 401, 'https://api.pubg.com/players');
              }
              return [];
            }),
            fetchMatch: vi.fn(async () => {
              throw new Error('Unexpected fetchMatch');
            }),
            openTelemetryStream: vi.fn(async () => {
              throw new Error('Unexpected openTelemetryStream');
            }),
          };
          return {
            client: client as unknown as ReturnType<PubgKeyPool['acquireClient']>['client'],
            fingerprint: fpSecret(params.apiKey),
            release: () => {},
          };
        }),
        closeAll: vi.fn(async () => {}),
      };

      const app = await createApp(
        makeConfig(dbPath, {
          deploymentProfile: 'public',
          configMasterKey: masterKey,
          selfServeOnboardingEnabled: true,
          maxActiveChannels: 50,
          channelsFilePath: join(dir, 'missing-channels.json'),
        }),
        {
          cwd: dir,
          logger: createSilentLogger(),
          pubgKeyPool: mockKeyPool,
          kookClient,
          cardRenderer,
          createKookWsClient: () => ({
            start: vi.fn(async () => {}),
            stop: vi.fn(async () => {}),
          }),
          maxStartupJitterMs: 0,
          runPollerImmediatelyOnStart: true,
        },
      );
      activeApps.push(app);

      await app.start();
      // Poll until both channels have migrated off sk_bad (max 2s)
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        const inspect = openDatabase(dbPath);
        const s = new ChannelStore(inspect, secretBox);
        const id1 = s.findByChannelId('ch-f1')?.sharedPubgKeyId;
        const id2 = s.findByChannelId('ch-f2')?.sharedPubgKeyId;
        inspect.close();
        if (id1 && id1 !== 'sk_bad' && id2 && id2 !== 'sk_bad') {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }

      const verifyDb = openDatabase(dbPath);
      openDbs.push(verifyDb);
      const verifyStore = new ChannelStore(verifyDb, secretBox);
      const assigned1 = verifyStore.findByChannelId('ch-f1')?.sharedPubgKeyId;
      const assigned2 = verifyStore.findByChannelId('ch-f2')?.sharedPubgKeyId;
      expect(new Set([assigned1, assigned2])).toEqual(new Set(['sk_b1', 'sk_b2']));

      await app.stop();
      activeApps.pop();
    });
  });
});
