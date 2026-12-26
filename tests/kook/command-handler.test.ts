import type { DatabaseSync } from 'node:sqlite';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../src/config/env.js';
import {
  KookCommandHandler,
  MultiChannelCommandRouter,
  PUBLIC_KEY_LEAK_WARNING,
  detectPublicKeyLeak,
  type ChannelManagerLike,
  type ChannelRuntimeLike,
  type KookCommandHandlerConfig,
  type KookCommandHandlerOptions,
} from '../../src/kook/command-handler.js';
import { KookQuotaGuard } from '../../src/kook/quota-guard.js';
import {
  KookApiError,
  type KookRestClient,
  type SendChannelMessageOptions,
} from '../../src/kook/rest-client.js';
import type {
  KookEventPayload,
  KookWsClientOptions,
  LoggerLike,
} from '../../src/kook/ws-client.js';
import type { PushDailySummaryResult } from '../../src/pipeline/daily-summary.js';
import type { MatchProcessor, ProcessMatchResult } from '../../src/pipeline/match-processor.js';
import type { MatchPoller } from '../../src/pipeline/poller.js';
import { PubgApiError, PubgNotFoundError, type PubgClient } from '../../src/pubg/client.js';
import type { PubgPlatform, PubgPlayerSummary } from '../../src/pubg/types.js';
import { openDatabase } from '../../src/storage/db.js';
import { LlmSettingsStore } from '../../src/storage/llm-settings-store.js';
import { MatchStore } from '../../src/storage/match-store.js';
import { RosterStore } from '../../src/storage/roster-store.js';
import { UserBindingStore } from '../../src/storage/user-binding-store.js';

const CHANNEL_ID = 'chan-pubg-1';

function createSilentLogger(): LoggerLike & {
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

function makeEvent(overrides: Partial<KookEventPayload> = {}): KookEventPayload {
  return {
    channel_type: 'GROUP',
    type: 9,
    target_id: CHANNEL_ID,
    author_id: 'user-1',
    content: '!pubg help',
    msg_id: 'msg-100',
    msg_timestamp: 1_765_540_000_000,
    extra: {
      type: 9,
      author: {
        id: 'user-1',
        username: 'Tester',
        bot: false,
      },
    },
    ...overrides,
  };
}

function makeSummary(overrides: Partial<PubgPlayerSummary> = {}): PubgPlayerSummary {
  return {
    accountId: 'account.alice',
    name: 'Alice',
    platform: 'steam',
    matchIds: ['match-old-1', 'match-old-2'],
    ...overrides,
  };
}

interface TestHarness {
  db: DatabaseSync;
  rosterStore: RosterStore;
  matchStore: MatchStore;
  llmSettingsStore: LlmSettingsStore;
  pubgClient: {
    fetchPlayersByNames: ReturnType<typeof vi.fn>;
    fetchPlayersByIds: ReturnType<typeof vi.fn>;
    checkApiStatus: ReturnType<typeof vi.fn>;
  };
  kookClient: {
    sendChannelMessage: ReturnType<typeof vi.fn>;
  };
  matchProcessor: {
    processMatch: ReturnType<typeof vi.fn>;
  };
  dailySummaryService: {
    pushDailySummary: ReturnType<typeof vi.fn>;
  };
  monthlySummaryService: {
    pushMonthlySummary: ReturnType<typeof vi.fn>;
    getLastSentStatus: ReturnType<typeof vi.fn>;
  };
  poller: {
    bootstrapPlayerMatches: ReturnType<typeof vi.fn>;
    getScheduleStatus: ReturnType<typeof vi.fn>;
    activateFastPolling: ReturnType<typeof vi.fn>;
  };
  logger: ReturnType<typeof createSilentLogger>;
  handler: KookCommandHandler;
  config: KookCommandHandlerConfig;
}

describe('KookCommandHandler', () => {
  const openDbs: DatabaseSync[] = [];

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop()!.close();
    }
  });

  function createHarness(
    configOverrides: Partial<KookCommandHandlerConfig> = {},
    runtimeOverrides: {
      startedAtMs?: () => number | null;
      nowMs?: () => number;
      appVersion?: string;
      omitDailySummaryService?: boolean;
      omitMonthlySummaryService?: boolean;
      monthlySummaryEnabled?: boolean;
      omitLlmSettingsStore?: boolean;
    } = {},
  ): TestHarness {
    const db = openDatabase(':memory:');
    openDbs.push(db);
    const rosterStore = new RosterStore(db, CHANNEL_ID);
    const matchStore = new MatchStore(db, CHANNEL_ID);
    const llmSettingsStore = new LlmSettingsStore(db, CHANNEL_ID);

    const pubgClient = {
      fetchPlayersByNames: vi.fn(
        async (
          _platform: PubgPlatform,
          _names: string[],
          _options?: { priority?: 'interactive' | 'background' },
        ): Promise<PubgPlayerSummary[]> => [],
      ),
      fetchPlayersByIds: vi.fn(
        async (
          _platform: PubgPlatform,
          _ids: string[],
          _options?: { priority?: 'interactive' | 'background' },
        ): Promise<PubgPlayerSummary[]> => [],
      ),
      checkApiStatus: vi.fn(async () => ({
        ok: true,
        latencyMs: 142,
        httpStatus: 200,
        proxyEnabled: false,
      })),
    };

    const kookClient = {
      sendChannelMessage: vi.fn(
        async (
          _channelId: string,
          _content: string,
          _options?: string | { quoteMsgId?: string; replyMsgId?: string; tempTargetId?: string },
        ): Promise<{ msgId: string }> => ({ msgId: 'reply-msg-1' }),
      ),
      deleteChannelMessage: vi.fn(async (_msgId: string): Promise<void> => {}),
    };

    const matchProcessor = {
      processMatch: vi.fn(
        async (
          matchId: string,
          _platform: PubgPlatform,
          _options?: { force?: boolean; focusAccountId?: string },
        ): Promise<ProcessMatchResult> => ({
          matchId,
          pushedRosters: 1,
          failedRosters: 0,
        }),
      ),
    };

    const dailySummaryService = {
      pushDailySummary: vi.fn(async (): Promise<PushDailySummaryResult> => ({
        sent: true,
        status: 'sent',
        gamingDate: '2026-12-15',
        matchCount: 3,
        playerCount: 2,
      })),
    };

    const monthlySummaryService = {
      pushMonthlySummary: vi.fn(async (opts?: { yearMonth?: string }) => ({
        sent: true,
        yearMonth: opts?.yearMonth ?? '2026-11',
        matchCount: 20,
        playerCount: 4,
        isRealtime: opts?.yearMonth === '2026-12',
      })),
      getLastSentStatus: vi.fn(() => ({
        lastTargetMonth: '2026-11',
        sentValue: '2026-12-01T02:05:00.000Z',
      })),
    };

    const defaultScheduleStatus = {
      mode: 'fixed' as const,
      currentIntervalSec: 120,
      fastIntervalSec: 120,
      activeIdleMinutes: 26,
      scheduledIntervalSec: null,
      activeCron: null,
      boostExpiresAtMs: null,
      boostRemainingSec: null,
      nextTransitionAtMs: null,
    };

    const poller = {
      bootstrapPlayerMatches: vi.fn((matchIds: string[]) => matchStore.baselineMatches(matchIds)),
      getScheduleStatus: vi.fn(() => defaultScheduleStatus),
      activateFastPolling: vi.fn(() => ({
        activated: false,
        alreadyActive: false,
        rescheduled: false,
        status: defaultScheduleStatus,
      })),
    };

    const logger = createSilentLogger();

    const config: KookCommandHandlerConfig = {
      kookChannelId: CHANNEL_ID,
      pubgPlatform: 'steam',
      adminKookIds: [],
      interactionMode: 'interactive',
      adviceMode: 'rules',
      timezone: 'Asia/Shanghai',
      ...configOverrides,
    };

    const handler = new KookCommandHandler({
      rosterStore,
      matchStore,
      ...(runtimeOverrides.omitLlmSettingsStore ? {} : { llmSettingsStore }),
      pubgClient,
      kookClient,
      matchProcessor,
      ...(runtimeOverrides.omitDailySummaryService ? {} : { dailySummaryService }),
      ...(runtimeOverrides.omitMonthlySummaryService ? {} : { monthlySummaryService }),
      ...(runtimeOverrides.monthlySummaryEnabled !== undefined
        ? { monthlySummaryEnabled: runtimeOverrides.monthlySummaryEnabled }
        : {}),
      poller,
      config,
      logger,
      ...(runtimeOverrides.startedAtMs ? { startedAtMs: runtimeOverrides.startedAtMs } : {}),
      ...(runtimeOverrides.nowMs ? { nowMs: runtimeOverrides.nowMs } : {}),
      ...(runtimeOverrides.appVersion ? { appVersion: runtimeOverrides.appVersion } : {}),
    });

    return {
      db,
      rosterStore,
      matchStore,
      llmSettingsStore,
      pubgClient,
      kookClient,
      matchProcessor,
      dailySummaryService,
      monthlySummaryService,
      poller,
      logger,
      handler,
      config,
    };
  }

  describe('event filtering & command parsing', () => {
    it('ignores non-GROUP channels, bot authors, unsupported message types, other channels, empty author_id, and non-!pubg content', async () => {
      const h = createHarness();

      const ignoredEvents: KookEventPayload[] = [
        makeEvent({ channel_type: 'PERSON', content: '!pubg help' }),
        makeEvent({
          content: '!pubg help',
          extra: { type: 9, author: { id: 'bot-1', bot: true } },
        }),
        makeEvent({ type: 2, content: '!pubg help' }),
        makeEvent({ type: 10, content: '!pubg help' }),
        makeEvent({ type: 255, content: '!pubg help' }),
        makeEvent({ target_id: 'other-channel', content: '!pubg help' }),
        makeEvent({ author_id: '', content: '!pubg help' }),
        makeEvent({ author_id: '   ', content: '!pubg help' }),
        makeEvent({ content: 'hello world' }),
        makeEvent({ content: 'say !pubg help' }),
        makeEvent({ content: '!pubgfoo' }),
        makeEvent({ content: '!pubg_help' }),
        makeEvent({ content: '   ' }),
      ];

      for (const evt of ignoredEvents) {
        await h.handler.handleEvent(evt);
      }

      expect(h.kookClient.sendChannelMessage).not.toHaveBeenCalled();
      expect(h.pubgClient.fetchPlayersByNames).not.toHaveBeenCalled();
    });

    it('accepts type 1 plain text, type 9 KMarkdown, missing extra, case-insensitive prefix, and extra whitespace', async () => {
      const h = createHarness();

      await h.handler.handleEvent(
        makeEvent({
          type: 1,
          msg_id: 'msg-plain',
          content: '   !PUBG   HELP  ',
          extra: undefined,
        }),
      );

      expect(h.kookClient.sendChannelMessage).toHaveBeenCalledTimes(1);
      expect(h.kookClient.sendChannelMessage).toHaveBeenCalledWith(
        CHANNEL_ID,
        expect.stringContaining('!pubg add'),
        { tempTargetId: 'user-1' },
      );
    });

    it('treats bare !pubg as help and replies with guidance for unknown subcommands', async () => {
      const h = createHarness();

      await h.handler.handleEvent(makeEvent({ msg_id: 'msg-bare', content: '!pubg' }));
      await h.handler.handleEvent(makeEvent({ msg_id: 'msg-unk', content: '!pubg nonexistent' }));

      expect(h.kookClient.sendChannelMessage).toHaveBeenCalledTimes(2);
      expect(h.kookClient.sendChannelMessage.mock.calls[0]?.[1]).toContain('!pubg help');
      expect(h.kookClient.sendChannelMessage.mock.calls[1]?.[1]).toContain('!pubg help');
      expect(h.kookClient.sendChannelMessage.mock.calls[1]?.[2]).toEqual({
        tempTargetId: 'user-1',
      });
    });
  });

  describe('!pubg add', () => {
    it('looks up player, inserts with kookUserId=null, baselines matches, supports multi-word remark alias, and replies', async () => {
      const h = createHarness();
      h.pubgClient.fetchPlayersByNames.mockResolvedValueOnce([
        makeSummary({
          accountId: 'account.alice',
          name: 'Alice',
          platform: 'steam',
          matchIds: ['m-1', 'm-2'],
        }),
      ]);

      await h.handler.handleEvent(
        makeEvent({
          author_id: 'user-owner',
          msg_id: 'msg-add-1',
          content: '!pubg   add   Alice   阿丽   队长  ',
        }),
      );

      expect(h.pubgClient.fetchPlayersByNames).toHaveBeenCalledWith('steam', ['Alice'], {
        priority: 'interactive',
      });
      expect(h.poller.bootstrapPlayerMatches).toHaveBeenCalledWith(['m-1', 'm-2']);

      const stored = h.rosterStore.findByAccountId('account.alice');
      expect(stored).not.toBeNull();
      expect(stored?.pubgName).toBe('Alice');
      expect(stored?.displayName).toBe('阿丽 队长');
      expect(stored?.kookUserId).toBeNull();
      expect(stored?.isActive).toBe(true);
      expect(h.matchStore.isMatchFullyDone('m-1')).toBe(true);
      expect(h.matchStore.isMatchFullyDone('m-2')).toBe(true);

      expect(h.kookClient.sendChannelMessage).toHaveBeenCalledWith(
        CHANNEL_ID,
        expect.stringContaining('Alice'),
        { replyMsgId: 'msg-add-1' },
      );
      expect(h.kookClient.sendChannelMessage.mock.calls[0]?.[1]).toContain('阿丽 队长');
    });

    it('replies with clear Chinese not-found message on PubgNotFoundError or empty result', async () => {
      const h = createHarness();
      h.pubgClient.fetchPlayersByNames
        .mockRejectedValueOnce(new PubgNotFoundError('not found', 'https://api.pubg.com/players'))
        .mockResolvedValueOnce([]);

      await h.handler.handleEvent(makeEvent({ msg_id: 'msg-nf-1', content: '!pubg add Ghost404' }));
      await h.handler.handleEvent(
        makeEvent({ msg_id: 'msg-nf-2', content: '!pubg add GhostEmpty' }),
      );

      expect(h.rosterStore.listActive()).toHaveLength(0);
      expect(h.poller.bootstrapPlayerMatches).not.toHaveBeenCalled();
      expect(h.kookClient.sendChannelMessage).toHaveBeenCalledTimes(2);
      expect(h.kookClient.sendChannelMessage.mock.calls[0]?.[1]).toContain('未');
      expect(h.kookClient.sendChannelMessage.mock.calls[0]?.[1]).toContain('Ghost404');
      expect(h.kookClient.sendChannelMessage.mock.calls[1]?.[1]).toContain('GhostEmpty');
    });

    it('updates remark alias for already-active player without binding sender or re-baselining matches', async () => {
      const h = createHarness();
      h.rosterStore.upsertPlayer({
        accountId: 'account.alice',
        pubgName: 'Alice',
        platform: 'steam',
        displayName: '旧备注',
      });
      h.rosterStore.bindKookUser('account.alice', 'user-alice');

      h.pubgClient.fetchPlayersByNames.mockResolvedValueOnce([
        makeSummary({
          accountId: 'account.alice',
          name: 'Alice',
          matchIds: ['m-fresh-unpolled'],
        }),
      ]);

      await h.handler.handleEvent(
        makeEvent({
          author_id: 'user-other',
          msg_id: 'msg-add-dup',
          content: '!pubg add Alice 新备注',
        }),
      );

      const stored = h.rosterStore.findByAccountId('account.alice');
      expect(stored?.displayName).toBe('新备注');
      expect(stored?.kookUserId).toBe('user-alice');
      expect(h.poller.bootstrapPlayerMatches).not.toHaveBeenCalled();
      expect(h.matchStore.isMatchFullyDone('m-fresh-unpolled')).toBe(false);
    });

    it('reactivates a previously removed player and baselines matches on !pubg add', async () => {
      const h = createHarness();
      h.rosterStore.upsertPlayer({
        accountId: 'account.alice',
        pubgName: 'Alice',
        platform: 'steam',
      });
      h.rosterStore.deactivateByPubgName('Alice', 'steam');

      h.pubgClient.fetchPlayersByNames.mockResolvedValueOnce([
        makeSummary({
          accountId: 'account.alice',
          name: 'Alice',
          matchIds: ['m-while-removed'],
        }),
      ]);

      await h.handler.handleEvent(
        makeEvent({ msg_id: 'msg-readd', content: '!pubg add Alice 回归' }),
      );

      const stored = h.rosterStore.findByAccountId('account.alice');
      expect(stored?.isActive).toBe(true);
      expect(stored?.displayName).toBe('回归');
      expect(h.poller.bootstrapPlayerMatches).toHaveBeenCalledWith(['m-while-removed']);
      expect(h.matchStore.isMatchFullyDone('m-while-removed')).toBe(true);
    });

    it('replies with usage hint when PUBG_ID is missing', async () => {
      const h = createHarness();
      await h.handler.handleEvent(makeEvent({ msg_id: 'msg-add-empty', content: '!pubg add' }));
      expect(h.pubgClient.fetchPlayersByNames).not.toHaveBeenCalled();
      expect(h.kookClient.sendChannelMessage).toHaveBeenCalledWith(
        CHANNEL_ID,
        expect.stringContaining('!pubg add'),
        { tempTargetId: 'user-1' },
      );
    });
  });

  describe('!pubg bind & !pubg unbind', () => {
    it('claims existing unclaimed player, rejects second user without mutating row, and migrates sender binding to Bob', async () => {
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
      });

      // user-1 claims unclaimed Alice
      await h.handler.handleEvent(
        makeEvent({ author_id: 'user-1', msg_id: 'msg-b1', content: '!pubg bind Alice' }),
      );
      expect(h.pubgClient.fetchPlayersByNames).not.toHaveBeenCalled();
      expect(h.rosterStore.findByAccountId('account.alice')?.kookUserId).toBe('user-1');
      expect(h.rosterStore.findByAccountId('account.alice')?.displayName).toBe('阿丽');

      // user-2 tries to hijack Alice with a new alias -> rejected, no mutation!
      await h.handler.handleEvent(
        makeEvent({
          author_id: 'user-2',
          msg_id: 'msg-b2',
          content: '!pubg bind Alice 恶意备注',
        }),
      );
      const aliceAfterHijack = h.rosterStore.findByAccountId('account.alice');
      expect(aliceAfterHijack?.kookUserId).toBe('user-1');
      expect(aliceAfterHijack?.displayName).toBe('阿丽');
      expect(h.kookClient.sendChannelMessage.mock.calls[1]?.[1]).toMatch(/已被.*绑定/);

      // user-1 migrates binding from Alice to Bob with alias
      await h.handler.handleEvent(
        makeEvent({
          author_id: 'user-1',
          msg_id: 'msg-b3',
          content: '!pubg bind Bob 鲍勃',
        }),
      );
      expect(h.rosterStore.findByAccountId('account.alice')?.kookUserId).toBeNull();
      expect(h.rosterStore.findByAccountId('account.alice')?.isActive).toBe(true);
      expect(h.rosterStore.findByAccountId('account.bob')?.kookUserId).toBe('user-1');
      expect(h.rosterStore.findByAccountId('account.bob')?.displayName).toBe('鲍勃');
      expect(h.kookClient.sendChannelMessage.mock.calls[2]?.[1]).toContain('Bob');
    });

    it('rejects claiming a deactivated player still bound to another user without reactivating or mutating displayName', async () => {
      const h = createHarness();
      h.rosterStore.upsertPlayer({
        accountId: 'account.alice',
        pubgName: 'Alice',
        platform: 'steam',
        displayName: '原备注',
      });
      h.rosterStore.bindKookUser('account.alice', 'user-1');
      h.rosterStore.deactivateByPubgName('Alice', 'steam');

      // user-2 attempts to bind deactivated Alice with a new remark
      await h.handler.handleEvent(
        makeEvent({
          author_id: 'user-2',
          msg_id: 'msg-b-inactive',
          content: '!pubg bind Alice 篡改备注',
        }),
      );

      const alice = h.rosterStore.findByAccountId('account.alice');
      expect(alice?.isActive).toBe(false);
      expect(alice?.kookUserId).toBe('user-1');
      expect(alice?.displayName).toBe('原备注');
      expect(h.kookClient.sendChannelMessage.mock.calls[0]?.[1]).toMatch(/已被.*绑定/);
    });

    it('reactivates an unclaimed deactivated player on !pubg bind and allows original owner to unbind an inactive player', async () => {
      const h = createHarness();
      h.rosterStore.upsertPlayer({
        accountId: 'account.alice',
        pubgName: 'Alice',
        platform: 'steam',
      });
      h.rosterStore.bindKookUser('account.alice', 'user-1');
      h.rosterStore.deactivateByPubgName('Alice', 'steam');

      // user-1 unbinds even though Alice is inactive
      await h.handler.handleEvent(
        makeEvent({ author_id: 'user-1', msg_id: 'msg-u-inact', content: '!pubg unbind' }),
      );
      expect(h.rosterStore.findByAccountId('account.alice')?.kookUserId).toBeNull();
      expect(h.rosterStore.findByAccountId('account.alice')?.isActive).toBe(false);

      h.pubgClient.fetchPlayersByIds.mockResolvedValueOnce([
        makeSummary({
          accountId: 'account.alice',
          name: 'Alice',
          platform: 'steam',
          matchIds: ['m-while-inactive-1'],
        }),
      ]);

      // user-2 can now bind & reactivate Alice with alias
      await h.handler.handleEvent(
        makeEvent({ author_id: 'user-2', msg_id: 'msg-b-react', content: '!pubg bind Alice 新主' }),
      );
      const alice = h.rosterStore.findByAccountId('account.alice');
      expect(alice?.isActive).toBe(true);
      expect(alice?.kookUserId).toBe('user-2');
      expect(alice?.displayName).toBe('新主');
      expect(h.poller.bootstrapPlayerMatches).toHaveBeenCalledWith(['m-while-inactive-1']);
      expect(h.matchStore.isMatchFullyDone('m-while-inactive-1')).toBe(true);
    });

    it('reactivates a deactivated unclaimed player via !pubg bind without alias, calling upsertPlayer and baselining matches played while removed', async () => {
      const h = createHarness();
      h.rosterStore.upsertPlayer({
        accountId: 'account.alice',
        pubgName: 'Alice',
        platform: 'kakao',
        displayName: '原备注',
      });
      h.rosterStore.deactivateByPubgName('Alice', 'kakao');

      const upsertSpy = vi.spyOn(h.rosterStore, 'upsertPlayer');
      h.pubgClient.fetchPlayersByIds.mockResolvedValueOnce([
        makeSummary({
          accountId: 'account.alice',
          name: 'Alice',
          platform: 'kakao',
          matchIds: ['m-gap-1', 'm-gap-2'],
        }),
      ]);

      await h.handler.handleEvent(
        makeEvent({ author_id: 'user-2', msg_id: 'msg-b-noalias', content: '!pubg bind Alice' }),
      );

      expect(h.pubgClient.fetchPlayersByIds).toHaveBeenCalledWith('kakao', ['account.alice'], {
        priority: 'interactive',
      });
      expect(upsertSpy).toHaveBeenCalledWith({
        accountId: 'account.alice',
        pubgName: 'Alice',
        platform: 'kakao',
        autoWatch: true,
      });
      expect(h.poller.bootstrapPlayerMatches).toHaveBeenCalledWith(['m-gap-1', 'm-gap-2']);
      expect(h.matchStore.isMatchFullyDone('m-gap-1')).toBe(true);
      expect(h.matchStore.isMatchFullyDone('m-gap-2')).toBe(true);

      const alice = h.rosterStore.findByAccountId('account.alice');
      expect(alice?.isActive).toBe(true);
      expect(alice?.kookUserId).toBe('user-2');
      expect(alice?.displayName).toBe('原备注');
      expect(h.kookClient.sendChannelMessage).toHaveBeenCalledWith(
        CHANNEL_ID,
        expect.stringContaining('已基线化 2 场历史对局'),
        { replyMsgId: 'msg-b-noalias' },
      );
    });

    it('falls back to fetchPlayersByNames on existing platform when fetchPlayersByIds misses during deactivated player !pubg bind', async () => {
      const h = createHarness();
      h.rosterStore.upsertPlayer({
        accountId: 'account.bob-old',
        pubgName: 'Bob',
        platform: 'kakao',
      });
      h.rosterStore.deactivateByPubgName('Bob', 'kakao');

      h.pubgClient.fetchPlayersByIds.mockRejectedValueOnce(
        new PubgNotFoundError('not found by id', 'https://api.pubg.com/players'),
      );
      h.pubgClient.fetchPlayersByNames.mockResolvedValueOnce([
        makeSummary({
          accountId: 'account.bob-new',
          name: 'Bob',
          platform: 'kakao',
          matchIds: ['m-bob-gap'],
        }),
      ]);

      await h.handler.handleEvent(
        makeEvent({ author_id: 'user-5', msg_id: 'msg-b-fb', content: '!pubg bind Bob' }),
      );

      expect(h.pubgClient.fetchPlayersByIds).toHaveBeenCalledWith('kakao', ['account.bob-old'], {
        priority: 'interactive',
      });
      expect(h.pubgClient.fetchPlayersByNames).toHaveBeenCalledWith('kakao', ['Bob'], {
        priority: 'interactive',
      });
      expect(h.poller.bootstrapPlayerMatches).toHaveBeenCalledWith(['m-bob-gap']);

      const bob = h.rosterStore.findByAccountId('account.bob-new');
      expect(bob?.isActive).toBe(true);
      expect(bob?.kookUserId).toBe('user-5');
    });

    it('rejects claiming a renamed player whose resolved accountId belongs to another user without mutating row', async () => {
      const h = createHarness();
      h.rosterStore.upsertPlayer({
        accountId: 'account.alice',
        pubgName: 'OldAlice',
        platform: 'steam',
        displayName: '原备注',
      });
      h.rosterStore.bindKookUser('account.alice', 'user-1');
      h.rosterStore.deactivateByPubgName('OldAlice', 'steam');

      h.pubgClient.fetchPlayersByNames.mockResolvedValueOnce([
        makeSummary({
          accountId: 'account.alice',
          name: 'NewAlice',
          matchIds: ['m-new'],
        }),
      ]);

      await h.handler.handleEvent(
        makeEvent({
          author_id: 'user-2',
          msg_id: 'msg-b-renamed',
          content: '!pubg bind NewAlice 抢占',
        }),
      );

      const alice = h.rosterStore.findByAccountId('account.alice');
      expect(alice?.isActive).toBe(false);
      expect(alice?.pubgName).toBe('OldAlice');
      expect(alice?.displayName).toBe('原备注');
      expect(alice?.kookUserId).toBe('user-1');
      expect(h.poller.bootstrapPlayerMatches).not.toHaveBeenCalled();
      expect(h.kookClient.sendChannelMessage.mock.calls[0]?.[1]).toMatch(/已被.*绑定/);
    });

    it('adds, baselines, and binds a brand-new player not yet in RosterStore', async () => {
      const h = createHarness();
      h.pubgClient.fetchPlayersByNames.mockResolvedValueOnce([
        makeSummary({
          accountId: 'account.charlie',
          name: 'Charlie',
          platform: 'steam',
          matchIds: ['m-c1', 'm-c2'],
        }),
      ]);

      await h.handler.handleEvent(
        makeEvent({
          author_id: 'user-3',
          msg_id: 'msg-b-new',
          content: '!pubg bind Charlie 查理',
        }),
      );

      expect(h.pubgClient.fetchPlayersByNames).toHaveBeenCalledWith('steam', ['Charlie'], {
        priority: 'interactive',
      });
      expect(h.poller.bootstrapPlayerMatches).toHaveBeenCalledWith(['m-c1', 'm-c2']);

      const charlie = h.rosterStore.findByAccountId('account.charlie');
      expect(charlie?.kookUserId).toBe('user-3');
      expect(charlie?.displayName).toBe('查理');
      expect(charlie?.isActive).toBe(true);
      expect(h.matchStore.isMatchFullyDone('m-c1')).toBe(true);
      expect(h.kookClient.sendChannelMessage).toHaveBeenCalledWith(
        CHANNEL_ID,
        expect.stringContaining('Charlie'),
        { replyMsgId: 'msg-b-new' },
      );
    });

    it('replies with usage hint on missing PUBG_ID and not-found on PubgNotFoundError during !pubg bind', async () => {
      const h = createHarness();
      h.pubgClient.fetchPlayersByNames.mockRejectedValueOnce(
        new PubgNotFoundError('not found', 'https://api.pubg.com/players'),
      );

      await h.handler.handleEvent(makeEvent({ msg_id: 'msg-b-usage', content: '!pubg bind' }));
      await h.handler.handleEvent(makeEvent({ msg_id: 'msg-b-404', content: '!pubg bind Nobody' }));

      expect(h.kookClient.sendChannelMessage.mock.calls[0]?.[1]).toContain('!pubg bind');
      expect(h.kookClient.sendChannelMessage.mock.calls[1]?.[1]).toContain('Nobody');
      expect(h.kookClient.sendChannelMessage.mock.calls[1]?.[1]).toContain('未');
    });

    it('unbinds sender while keeping player active in RosterStore, and handles unbound sender cleanly', async () => {
      const h = createHarness();
      h.rosterStore.upsertPlayer({
        accountId: 'account.alice',
        pubgName: 'Alice',
        platform: 'steam',
      });
      h.rosterStore.bindKookUser('account.alice', 'user-1');

      await h.handler.handleEvent(
        makeEvent({ author_id: 'user-1', msg_id: 'msg-u1', content: '!pubg unbind' }),
      );

      const alice = h.rosterStore.findByAccountId('account.alice');
      expect(alice?.isActive).toBe(true);
      expect(alice?.kookUserId).toBeNull();
      expect(h.kookClient.sendChannelMessage.mock.calls[0]?.[1]).toContain('Alice');

      // Second unbind when already unbound
      await h.handler.handleEvent(
        makeEvent({ author_id: 'user-1', msg_id: 'msg-u2', content: '!pubg unbind' }),
      );
      expect(h.kookClient.sendChannelMessage.mock.calls[1]?.[1]).toContain('尚未绑定');
    });
  });

  describe('!pubg remove & admin guard', () => {
    it('deactivates player when adminKookIds is empty and handles missing arg / non-existent player clearly', async () => {
      const h = createHarness({ adminKookIds: [] });
      h.rosterStore.upsertPlayer({
        accountId: 'account.alice',
        pubgName: 'Alice',
        platform: 'steam',
      });

      await h.handler.handleEvent(
        makeEvent({ author_id: 'anyone', msg_id: 'msg-r0', content: '!pubg remove' }),
      );
      expect(h.kookClient.sendChannelMessage.mock.calls[0]?.[1]).toContain('!pubg remove');

      await h.handler.handleEvent(
        makeEvent({ author_id: 'anyone', msg_id: 'msg-r1', content: '!pubg remove Alice' }),
      );
      expect(h.rosterStore.findByAccountId('account.alice')?.isActive).toBe(false);
      expect(h.kookClient.sendChannelMessage.mock.calls[1]?.[1]).toContain('Alice');

      // Removing again reports not found
      await h.handler.handleEvent(
        makeEvent({ author_id: 'anyone', msg_id: 'msg-r2', content: '!pubg remove Alice' }),
      );
      expect(h.kookClient.sendChannelMessage.mock.calls[2]?.[1]).toContain('未找到');
    });

    it('restricts remove, pause, and resume to adminKookIds when configured, while allowing admins and non-admin commands', async () => {
      const h = createHarness({ adminKookIds: ['admin-1'] });
      h.rosterStore.upsertPlayer({
        accountId: 'account.alice',
        pubgName: 'Alice',
        platform: 'steam',
      });

      // Non-admin rejected for remove, pause, resume
      await h.handler.handleEvent(
        makeEvent({ author_id: 'member-1', msg_id: 'msg-deny-1', content: '!pubg remove Alice' }),
      );
      await h.handler.handleEvent(
        makeEvent({ author_id: 'member-1', msg_id: 'msg-deny-2', content: '!pubg pause' }),
      );
      await h.handler.handleEvent(
        makeEvent({ author_id: 'member-1', msg_id: 'msg-deny-3', content: '!pubg resume' }),
      );

      expect(h.rosterStore.findByAccountId('account.alice')?.isActive).toBe(true);
      expect(h.matchStore.isAutoPushPaused()).toBe(false);
      expect(h.kookClient.sendChannelMessage.mock.calls[0]?.[1]).toContain('管理员');
      expect(h.kookClient.sendChannelMessage.mock.calls[1]?.[1]).toContain('管理员');
      expect(h.kookClient.sendChannelMessage.mock.calls[2]?.[1]).toContain('管理员');

      // Non-admin can still run list/status/help
      await h.handler.handleEvent(
        makeEvent({ author_id: 'member-1', msg_id: 'msg-allow-list', content: '!pubg list' }),
      );
      expect(h.kookClient.sendChannelMessage.mock.calls[3]?.[1]).toContain('Alice');

      // Admin allowed for pause, resume, remove
      await h.handler.handleEvent(
        makeEvent({ author_id: 'admin-1', msg_id: 'msg-adm-1', content: '!pubg pause' }),
      );
      expect(h.matchStore.isAutoPushPaused()).toBe(true);

      await h.handler.handleEvent(
        makeEvent({ author_id: 'admin-1', msg_id: 'msg-adm-2', content: '!pubg resume' }),
      );
      expect(h.matchStore.isAutoPushPaused()).toBe(false);

      await h.handler.handleEvent(
        makeEvent({ author_id: 'admin-1', msg_id: 'msg-adm-3', content: '!pubg remove Alice' }),
      );
      expect(h.rosterStore.findByAccountId('account.alice')?.isActive).toBe(false);
    });
  });

  describe('!pubg list', () => {
    it('outputs active players with alias, platform, bound indicator, and pause state', async () => {
      const h = createHarness();
      h.rosterStore.upsertPlayer({
        accountId: 'account.alice',
        pubgName: 'Alice',
        platform: 'steam',
        displayName: '阿丽',
      });
      h.rosterStore.bindKookUser('account.alice', 'user-1');
      h.rosterStore.upsertPlayer({
        accountId: 'account.bob',
        pubgName: 'Bob',
        platform: 'kakao',
      });
      h.matchStore.setAutoPushPaused(true);

      await h.handler.handleEvent(makeEvent({ msg_id: 'msg-list-1', content: '!pubg list' }));

      const reply = h.kookClient.sendChannelMessage.mock.calls[0]?.[1] as string;
      expect(reply).toContain('Alice');
      expect(reply).toContain('阿丽');
      expect(reply).toContain('steam');
      expect(reply).toContain('已绑定');
      expect(reply).toContain('Bob');
      expect(reply).toContain('kakao');
      expect(reply).toContain('未绑定');
      expect(reply).toContain('已暂停');
    });

    it('outputs a friendly empty state message with pause state when no active players exist', async () => {
      const h = createHarness();
      await h.handler.handleEvent(makeEvent({ msg_id: 'msg-list-empty', content: '!pubg list' }));

      const reply = h.kookClient.sendChannelMessage.mock.calls[0]?.[1] as string;
      expect(reply).toContain('暂无');
      expect(reply).toContain('运行中');
    });
  });

  describe('!pubg last', () => {
    it('uses sender 1:1 bound account when no arg given, refreshes renamed pubgName, and calls processMatch with force=true', async () => {
      const h = createHarness();
      h.rosterStore.upsertPlayer({
        accountId: 'account.alice',
        pubgName: 'AliceOld',
        platform: 'steam',
      });
      h.rosterStore.bindKookUser('account.alice', 'user-1');

      h.pubgClient.fetchPlayersByIds.mockResolvedValueOnce([
        makeSummary({
          accountId: 'account.alice',
          name: 'AliceNew',
          platform: 'steam',
          matchIds: ['match-latest-1', 'match-older-2'],
        }),
      ]);

      await h.handler.handleEvent(
        makeEvent({ author_id: 'user-1', msg_id: 'msg-last-self', content: '!pubg last' }),
      );

      expect(h.pubgClient.fetchPlayersByIds).toHaveBeenCalledWith('steam', ['account.alice'], {
        priority: 'interactive',
      });
      expect(h.rosterStore.findByAccountId('account.alice')?.pubgName).toBe('AliceNew');
      expect(h.matchProcessor.processMatch).toHaveBeenCalledWith('match-latest-1', 'steam', {
        force: true,
        focusAccountId: 'account.alice',
        replyMsgId: 'msg-last-self',
      });
    });

    it('instructs unbound sender to pass PUBG_ID or run !pubg bind when no arg given', async () => {
      const h = createHarness();

      await h.handler.handleEvent(
        makeEvent({ author_id: 'user-unbound', msg_id: 'msg-last-ub', content: '!pubg last' }),
      );

      expect(h.pubgClient.fetchPlayersByIds).not.toHaveBeenCalled();
      expect(h.matchProcessor.processMatch).not.toHaveBeenCalled();
      const reply = h.kookClient.sendChannelMessage.mock.calls[0]?.[1] as string;
      expect(reply).toContain('!pubg bind');
      expect(reply).toContain('PUBG_ID');
    });

    it('fetches latest match for untracked player by name and pushes with force=true', async () => {
      const h = createHarness();
      h.pubgClient.fetchPlayersByNames.mockResolvedValueOnce([
        makeSummary({
          accountId: 'account.bob',
          name: 'Bob',
          platform: 'steam',
          matchIds: ['match-bob-99'],
        }),
      ]);

      await h.handler.handleEvent(
        makeEvent({ author_id: 'user-9', msg_id: 'msg-last-bob', content: '!pubg last Bob' }),
      );

      expect(h.pubgClient.fetchPlayersByNames).toHaveBeenCalledWith('steam', ['Bob'], {
        priority: 'interactive',
      });
      expect(h.matchProcessor.processMatch).toHaveBeenCalledWith('match-bob-99', 'steam', {
        force: true,
        focusAccountId: 'account.bob',
        replyMsgId: 'msg-last-bob',
      });
    });

    it('uses fetchPlayersByIds for tracked player name, updates renamed pubgName, and falls back to fetchPlayersByNames if needed', async () => {
      const h = createHarness();
      h.rosterStore.upsertPlayer({
        accountId: 'account.alice',
        pubgName: 'AliceOld',
        platform: 'steam',
      });
      h.rosterStore.upsertPlayer({
        accountId: 'account.bob',
        pubgName: 'Bob',
        platform: 'steam',
      });

      // Tracked player lookup by id succeeds and refreshes renamed pubgName
      h.pubgClient.fetchPlayersByIds.mockResolvedValueOnce([
        makeSummary({
          accountId: 'account.alice',
          name: 'AliceRenamed',
          platform: 'steam',
          matchIds: ['match-alice-1'],
        }),
      ]);

      await h.handler.handleEvent(
        makeEvent({ msg_id: 'msg-last-tracked', content: '!pubg last AliceOld' }),
      );

      expect(h.pubgClient.fetchPlayersByIds).toHaveBeenCalledWith('steam', ['account.alice'], {
        priority: 'interactive',
      });
      expect(h.rosterStore.findByAccountId('account.alice')?.pubgName).toBe('AliceRenamed');
      expect(h.matchProcessor.processMatch).toHaveBeenCalledWith('match-alice-1', 'steam', {
        force: true,
        focusAccountId: 'account.alice',
        replyMsgId: 'msg-last-tracked',
      });

      // Tracked player lookup by id returns 404 -> falls back to fetchPlayersByNames
      h.pubgClient.fetchPlayersByIds.mockRejectedValueOnce(
        new PubgNotFoundError('not found by id', 'https://api.pubg.com/players'),
      );
      h.pubgClient.fetchPlayersByNames.mockResolvedValueOnce([
        makeSummary({
          accountId: 'account.bob-v2',
          name: 'Bob',
          platform: 'steam',
          matchIds: ['match-fallback-1'],
        }),
      ]);

      await h.handler.handleEvent(
        makeEvent({ msg_id: 'msg-last-fb', content: '!pubg last Bob' }),
      );

      expect(h.pubgClient.fetchPlayersByIds).toHaveBeenCalledWith('steam', ['account.bob'], {
        priority: 'interactive',
      });
      expect(h.pubgClient.fetchPlayersByNames).toHaveBeenCalledWith('steam', ['Bob'], {
        priority: 'interactive',
      });
      expect(h.matchProcessor.processMatch).toHaveBeenCalledWith('match-fallback-1', 'steam', {
        force: true,
        focusAccountId: 'account.bob-v2',
        replyMsgId: 'msg-last-fb',
      });
    });

    it('replies clearly when player is not found, has no recent matches, no matching roster, or render/push fails', async () => {
      const h = createHarness();
      h.pubgClient.fetchPlayersByNames
        .mockRejectedValueOnce(new PubgNotFoundError('404', 'https://api.pubg.com/players'))
        .mockResolvedValueOnce([makeSummary({ accountId: 'account.empty', name: 'Empty', matchIds: [] })])
        .mockResolvedValueOnce([
          makeSummary({ accountId: 'account.noroster', name: 'NoRoster', matchIds: ['m-nr'] }),
        ])
        .mockResolvedValueOnce([
          makeSummary({ accountId: 'account.fail', name: 'FailOne', matchIds: ['m-fail'] }),
        ]);

      h.matchProcessor.processMatch
        .mockResolvedValueOnce({
          matchId: 'm-nr',
          pushedRosters: 0,
          skippedReason: 'no_matching_roster',
          failedRosters: 0,
        })
        .mockResolvedValueOnce({
          matchId: 'm-fail',
          pushedRosters: 0,
          failedRosters: 1,
        });

      await h.handler.handleEvent(makeEvent({ msg_id: 'msg-e0', content: '!pubg last Missing' }));
      await h.handler.handleEvent(makeEvent({ msg_id: 'msg-e1', content: '!pubg last Empty' }));
      await h.handler.handleEvent(makeEvent({ msg_id: 'msg-e2', content: '!pubg last NoRoster' }));
      await h.handler.handleEvent(makeEvent({ msg_id: 'msg-e3', content: '!pubg last FailOne' }));

      expect(h.matchProcessor.processMatch).toHaveBeenCalledTimes(2);
      expect(h.kookClient.sendChannelMessage).toHaveBeenCalledTimes(4);
      expect(h.kookClient.sendChannelMessage.mock.calls[0]?.[1]).toContain('Missing');
      expect(h.kookClient.sendChannelMessage.mock.calls[1]?.[1]).toContain('暂无');
      expect(h.kookClient.sendChannelMessage.mock.calls[2]?.[1]).toContain('未在');
      expect(h.kookClient.sendChannelMessage.mock.calls[3]?.[1]).toContain('失败');
    });
  });

  describe('!pubg pause, resume, status, help', () => {
    it('toggles persisted auto-push pause state and reports rich KMarkdown status including uptime, PUBG API connectivity/latency, schedule, and lastPollAt', async () => {
      const bootMs = Date.parse('2026-12-12T10:00:00.000Z');
      // 1 day, 2 hours, 3 minutes, 4 seconds after boot
      let currentMs = bootMs + ((1 * 24 + 2) * 3600 + 3 * 60 + 4) * 1000;
      const h = createHarness(
        {
          interactionMode: 'interactive',
          adviceMode: 'rules',
          timezone: 'Asia/Shanghai',
        },
        {
          startedAtMs: () => bootMs,
          nowMs: () => currentMs,
          appVersion: '1.0.2',
        },
      );
      h.poller.getScheduleStatus.mockReturnValue({
        mode: 'active_boost',
        currentIntervalSec: 120,
        fastIntervalSec: 120,
        activeIdleMinutes: 16,
        scheduledIntervalSec: 300,
        activeCron: '0 18 * * *',
        boostExpiresAtMs: currentMs + 12 * 60_000,
        boostRemainingSec: 12 * 60,
        nextTransitionAtMs: null,
      });

      h.rosterStore.upsertPlayer({ accountId: 'acc-1', pubgName: 'Alice' });
      h.rosterStore.upsertPlayer({ accountId: 'acc-2', pubgName: 'Bob' });
      h.matchStore.markPushed('m-1', 'r-1');
      h.matchStore.markPushed('m-2', 'r-2');
      h.matchStore.markPushed('m-3', 'r-3');

      // Initial status before any poll
      await h.handler.handleEvent(makeEvent({ msg_id: 'msg-st-1', content: '!pubg status' }));
      const statusBefore = h.kookClient.sendChannelMessage.mock.calls[0]?.[1] as string;
      expect(statusBefore).toContain('**📊 PUBG 战绩机器人运行状态** `v1.0.2`');
      expect(statusBefore).toContain('---');
      expect(statusBefore).toContain('**本次运行时长**：`1 天 2 小时 3 分 4 秒`');
      expect(statusBefore).toContain('**PUBG API 连通性**：✅ 正常 · 延迟 `142 ms`（直连）');
      expect(statusBefore).toContain('**当前检测频率**：`2 分钟`（🔥 对局活跃加速，约 12 分钟后恢复计划 `5 分钟`）');
      expect(statusBefore).toContain('`interactive`');
      expect(statusBefore).toContain('尚未轮询');
      expect(statusBefore).toContain('**监控玩家**：2 人');
      expect(statusBefore).toContain('**已推送战报**：3 场');
      expect(statusBefore).toContain('`rules`');
      expect(statusBefore).toContain('运行中');

      // Pause (twice to verify idempotent reply), set lastPollAt, and simulate PUBG API failure over proxy
      await h.handler.handleEvent(makeEvent({ msg_id: 'msg-p1', content: '!pubg pause' }));
      await h.handler.handleEvent(makeEvent({ msg_id: 'msg-p2', content: '!pubg pause' }));
      expect(h.matchStore.isAutoPushPaused()).toBe(true);
      h.matchStore.setLastPollAt('2026-12-12T12:00:00.000Z');
      h.pubgClient.checkApiStatus.mockResolvedValueOnce({
        ok: false,
        latencyMs: 5001,
        proxyEnabled: true,
        error: 'HTTP 503',
      });
      currentMs += 60_000;

      await h.handler.handleEvent(makeEvent({ msg_id: 'msg-st-2', content: '!pubg status' }));
      const statusPaused = h.kookClient.sendChannelMessage.mock.calls[3]?.[1] as string;
      expect(statusPaused).toContain('已暂停');
      expect(statusPaused).not.toContain('尚未轮询');
      expect(statusPaused).toContain('2026-12-12 20:00:00');
      expect(statusPaused).toContain('**PUBG API 连通性**：❌ 异常 · 耗时 `5001 ms`（代理 · HTTP 503）');
      expect(statusPaused).toContain('`1 天 2 小时 4 分 4 秒`');

      // Resume (twice to verify idempotent reply)
      await h.handler.handleEvent(makeEvent({ msg_id: 'msg-res-1', content: '!pubg resume' }));
      await h.handler.handleEvent(makeEvent({ msg_id: 'msg-res-2', content: '!pubg resume' }));
      expect(h.matchStore.isAutoPushPaused()).toBe(false);
    });

    it('supports !pubg start for all members: activates fast polling, refreshes active window, handles fixed mode, and warns when paused', async () => {
      const h = createHarness({ adminKookIds: ['admin-only'] });

      // 1. Fixed mode (no schedule)
      await h.handler.handleEvent(
        makeEvent({ msg_id: 'msg-start-fixed', author_id: 'member-1', content: '!pubg start' }),
      );
      expect(h.poller.activateFastPolling).toHaveBeenCalledTimes(1);
      expect(h.kookClient.sendChannelMessage.mock.calls[0]?.[1]).toContain('固定 `2 分钟`');

      // 2. Scheduled mode -> switches immediately to 2-min fast polling (26 min idle timeout)
      h.poller.activateFastPolling.mockReturnValueOnce({
        activated: true,
        alreadyActive: false,
        rescheduled: true,
        status: {
          mode: 'active_boost',
          currentIntervalSec: 120,
          fastIntervalSec: 120,
          activeIdleMinutes: 26,
          scheduledIntervalSec: 1800,
          activeCron: '30 13 * * 1-5',
          boostExpiresAtMs: Date.now() + 26 * 60_000,
          boostRemainingSec: 26 * 60,
          nextTransitionAtMs: null,
        },
      });
      await h.handler.handleEvent(
        makeEvent({ msg_id: 'msg-start-1', author_id: 'member-1', content: '!pubg start' }),
      );
      const reply1 = h.kookClient.sendChannelMessage.mock.calls[1]?.[1] as string;
      expect(reply1).toContain('已切换至高频检测模式');
      expect(reply1).toContain('`2 分钟`');
      expect(reply1).toContain('`26` 分钟');
      expect(reply1).toContain('`30 分钟`');

      // 3. Repeat !pubg start while already active + auto-push paused -> refreshes window and warns about pause
      h.matchStore.setAutoPushPaused(true);
      h.poller.activateFastPolling.mockReturnValueOnce({
        activated: true,
        alreadyActive: true,
        rescheduled: true,
        status: {
          mode: 'active_boost',
          currentIntervalSec: 120,
          fastIntervalSec: 120,
          activeIdleMinutes: 26,
          scheduledIntervalSec: 1800,
          activeCron: '30 13 * * 1-5',
          boostExpiresAtMs: Date.now() + 26 * 60_000,
          boostRemainingSec: 26 * 60,
          nextTransitionAtMs: null,
        },
      });
      await h.handler.handleEvent(
        makeEvent({ msg_id: 'msg-start-2', author_id: 'member-1', content: '!pubg start' }),
      );
      const reply2 = h.kookClient.sendChannelMessage.mock.calls[2]?.[1] as string;
      expect(reply2).toContain('已刷新高频检测窗口');
      expect(reply2).toContain('暂停状态');
      expect(reply2).toContain('!pubg resume');
    });

    it('returns help listing all 14 subcommands including !pubg today, !pubg month, and !pubg ai', async () => {
      const h = createHarness();
      await h.handler.handleEvent(makeEvent({ msg_id: 'msg-h1', content: '!pubg help' }));

      const helpText = h.kookClient.sendChannelMessage.mock.calls[0]?.[1] as string;
      for (const cmd of [
        'add',
        'bind',
        'unbind',
        'remove',
        'list',
        'last',
        'today',
        'month',
        'start',
        'pause',
        'resume',
        'status',
        'ai',
        'help',
      ]) {
        expect(helpText).toContain(`!pubg ${cmd}`);
      }
      expect(helpText).toContain('!pubg llm');
    });

    it('handles !pubg today for sent summary, no_matches, and unavailable service', async () => {
      const h = createHarness();

      // 1. Sent successfully -> calls pushDailySummary with auto scope, manual_today trigger, and replyMsgId
      await h.handler.handleEvent(makeEvent({ msg_id: 'msg-t1', content: '!pubg today' }));
      expect(h.dailySummaryService.pushDailySummary).toHaveBeenCalledWith({
        force: true,
        scope: 'auto',
        triggerType: 'manual_today',
        replyMsgId: 'msg-t1',
      });
      expect(h.kookClient.sendChannelMessage).not.toHaveBeenCalled();

      // 2. No matches recorded today -> replies with clear Chinese prompt
      h.dailySummaryService.pushDailySummary.mockResolvedValueOnce({
        sent: false,
        status: 'no_matches',
        gamingDate: '2026-12-15',
        matchCount: 0,
        playerCount: 0,
        skippedReason: 'no_matches',
      });
      await h.handler.handleEvent(makeEvent({ msg_id: 'msg-t2', content: '!pubg today' }));
      expect(h.kookClient.sendChannelMessage).toHaveBeenCalledWith(
        CHANNEL_ID,
        expect.stringContaining('暂无已统计的对局记录'),
        { replyMsgId: 'msg-t2' },
      );

      // 3. Service omitted -> replies with disabled message
      const disabledHarness = createHarness({}, { omitDailySummaryService: true });
      await disabledHarness.handler.handleEvent(
        makeEvent({ msg_id: 'msg-t3', content: '!pubg today' }),
      );
      expect(disabledHarness.kookClient.sendChannelMessage).toHaveBeenCalledWith(
        CHANNEL_ID,
        expect.stringContaining('暂未启用'),
        { replyMsgId: 'msg-t3' },
      );
    });

    it('handles !pubg month disabled state, 06:00 gaming-month default, explicit past/realtime months, invalid/future months, no_matches, and never marks sent', async () => {
      // 1. Explicitly disabled -> exact tempTargetId reply
      const disabledH = createHarness({}, { monthlySummaryEnabled: false });
      await disabledH.handler.handleEvent(
        makeEvent({ author_id: 'm-user', msg_id: 'msg-m-dis', content: '!pubg month' }),
      );
      expect(disabledH.monthlySummaryService.pushMonthlySummary).not.toHaveBeenCalled();
      expect(disabledH.kookClient.sendChannelMessage).toHaveBeenCalledWith(
        CHANNEL_ID,
        '本频道未启用月度战报功能。',
        { tempTargetId: 'm-user' },
      );

      // 2. Service omitted -> exact tempTargetId reply
      const omittedH = createHarness({}, { omitMonthlySummaryService: true });
      await omittedH.handler.handleEvent(
        makeEvent({ author_id: 'm-user', msg_id: 'msg-m-omit', content: '!pubg month 2026-11' }),
      );
      expect(omittedH.kookClient.sendChannelMessage).toHaveBeenCalledWith(
        CHANNEL_ID,
        '本频道未启用月度战报功能。',
        { tempTargetId: 'm-user' },
      );

      // 3. No arg at 2026-12-01 04:00+08:00 (before 06:00 gaming-day rollover -> gaming month 2026-11 -> default prev 2026-10)
      const preRolloverH = createHarness(
        { timezone: 'Asia/Shanghai' },
        { nowMs: () => Date.parse('2026-12-01T04:00:00+08:00') },
      );
      await preRolloverH.handler.handleEvent(
        makeEvent({ author_id: 'm-user', msg_id: 'msg-m-pre', content: '!pubg month' }),
      );
      expect(preRolloverH.monthlySummaryService.pushMonthlySummary).toHaveBeenCalledWith({
        yearMonth: '2026-10',
        force: true,
        markAsSent: false,
        priority: 'high',
        replyMsgId: 'msg-m-pre',
      });

      // 4. No arg at 2026-12-01 06:00+08:00 (gaming month 2026-12 -> default prev 2026-11), plus explicit past & realtime
      const h = createHarness(
        { timezone: 'Asia/Shanghai' },
        { nowMs: () => Date.parse('2026-12-01T06:00:00+08:00') },
      );
      await h.handler.handleEvent(
        makeEvent({ author_id: 'm-user', msg_id: 'msg-m-def', content: '!pubg month' }),
      );
      expect(h.monthlySummaryService.pushMonthlySummary).toHaveBeenLastCalledWith({
        yearMonth: '2026-11',
        force: true,
        markAsSent: false,
        priority: 'high',
        replyMsgId: 'msg-m-def',
      });

      await h.handler.handleEvent(
        makeEvent({ author_id: 'm-user', msg_id: 'msg-m-past', content: '!pubg month 2026-10' }),
      );
      expect(h.monthlySummaryService.pushMonthlySummary).toHaveBeenLastCalledWith({
        yearMonth: '2026-10',
        force: true,
        markAsSent: false,
        priority: 'high',
        replyMsgId: 'msg-m-past',
      });

      await h.handler.handleEvent(
        makeEvent({ author_id: 'm-user', msg_id: 'msg-m-cur', content: '!pubg month 2026-12' }),
      );
      expect(h.monthlySummaryService.pushMonthlySummary).toHaveBeenLastCalledWith({
        yearMonth: '2026-12',
        force: true,
        markAsSent: false,
        priority: 'high',
        replyMsgId: 'msg-m-cur',
      });
      expect(h.kookClient.sendChannelMessage).not.toHaveBeenCalled();

      // 5. Invalid format & future month -> tempTargetId friendly replies, zero service calls
      for (const badArg of ['2026-13', '2026-00', '2026/11', 'abc', '2026-11 extra']) {
        await h.handler.handleEvent(
          makeEvent({ author_id: 'm-user', content: `!pubg month ${badArg}` }),
        );
      }
      await h.handler.handleEvent(
        makeEvent({ author_id: 'm-user', content: '!pubg month 2027-01' }),
      );
      expect(h.monthlySummaryService.pushMonthlySummary).toHaveBeenCalledTimes(3);
      for (const call of h.kookClient.sendChannelMessage.mock.calls) {
        expect(call[2]).toEqual({ tempTargetId: 'm-user' });
      }
      expect(h.kookClient.sendChannelMessage.mock.calls[0]?.[1]).toContain('YYYY-MM');
      expect(h.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1]).toContain('未来月份');

      // 6. no_matches (historical & realtime) -> tempTargetId friendly prompt
      h.monthlySummaryService.pushMonthlySummary.mockResolvedValueOnce({
        sent: false,
        yearMonth: '2026-09',
        matchCount: 0,
        playerCount: 0,
        isRealtime: false,
        skippedReason: 'no_matches',
      });
      await h.handler.handleEvent(
        makeEvent({ author_id: 'm-user', content: '!pubg month 2026-09' }),
      );
      expect(h.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1]).toContain('2026-09');
      expect(h.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1]).toContain('暂无');
      expect(h.kookClient.sendChannelMessage.mock.calls.at(-1)?.[2]).toEqual({
        tempTargetId: 'm-user',
      });

      h.monthlySummaryService.pushMonthlySummary.mockResolvedValueOnce({
        sent: false,
        yearMonth: '2026-12',
        matchCount: 0,
        playerCount: 0,
        isRealtime: true,
        skippedReason: 'no_matches',
      });
      await h.handler.handleEvent(
        makeEvent({ author_id: 'm-user', content: '!pubg month 2026-12' }),
      );
      expect(h.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1]).toContain('本月');
      expect(h.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1]).toContain('暂无');
    });

    it('shows monthly report switch & last sent status in !pubg status and never exposes retention config', async () => {
      const h = createHarness();
      await h.handler.handleEvent(
        makeEvent({ author_id: 'viewer-1', msg_id: 'msg-st-m1', content: '!pubg status' }),
      );
      const statusText = h.kookClient.sendChannelMessage.mock.calls[0]?.[1] as string;
      expect(statusText).toContain('月度战报');
      expect(statusText).toContain('2026-11');
      expect(statusText).toContain('已推送');
      for (const forbidden of [
        'MATCH_CACHE_RETENTION_DAYS',
        'PROCESSED_MATCH_RETENTION_DAYS',
        'DAILY_STATS_RETENTION_MONTHS',
        'DATA_CLEANUP_HOUR',
        '保留期',
      ]) {
        expect(statusText).not.toContain(forbidden);
      }

      const offH = createHarness({}, { monthlySummaryEnabled: false });
      await offH.handler.handleEvent(
        makeEvent({ author_id: 'viewer-1', msg_id: 'msg-st-m2', content: '!pubg status' }),
      );
      const offStatusText = offH.kookClient.sendChannelMessage.mock.calls[0]?.[1] as string;
      expect(offStatusText).toContain('月度战报');
      expect(offStatusText).toContain('已关闭');
    });
  });

  describe('!pubg ai / !pubg llm', () => {
    it('shows non-sensitive status via !pubg ai, !pubg ai status, and !pubg llm, and enhances !pubg status with effective AI settings', async () => {
      const h = createHarness({
        adviceMode: 'llm',
        llm: {
          model: 'gpt-4o-mini',
          scope: 'both',
          style: 'balanced',
        },
      });

      await h.handler.handleEvent(makeEvent({ msg_id: 'msg-ai-1', content: '!pubg ai' }));
      await h.handler.handleEvent(makeEvent({ msg_id: 'msg-ai-2', content: '!pubg ai status' }));
      await h.handler.handleEvent(makeEvent({ msg_id: 'msg-ai-3', content: '!pubg llm' }));
      await h.handler.handleEvent(makeEvent({ msg_id: 'msg-st-ai', content: '!pubg status' }));

      for (let i = 0; i < 3; i += 1) {
        const reply = h.kookClient.sendChannelMessage.mock.calls[i]?.[1] as string;
        expect(reply).toContain('**🤖 AI 复盘点评设置**');
        expect(reply).toContain('`gpt-4o-mini`');
        expect(reply).toContain('每局 + 每日（`both` · 默认配置）');
        expect(reply).toContain('平衡风格（`balanced` · 默认配置）');
        expect(reply).not.toMatch(/sk-|apiKey|Authorization/i);
      }

      const statusReply = h.kookClient.sendChannelMessage.mock.calls[3]?.[1] as string;
      expect(statusReply).toContain('**复盘建议模式**：`llm`');
      expect(statusReply).toContain('`gpt-4o-mini`');
      expect(statusReply).toContain('每局 + 每日 `both`');
      expect(statusReply).toContain('平衡风格 `balanced`');
      expect(statusReply).not.toMatch(/sk-|apiKey|Authorization/i);
    });

    it('hot-switches scope and style using English, Chinese, case-insensitive aliases, shorthands, and resets back to defaults', async () => {
      const h = createHarness({
        adviceMode: 'llm',
        llm: {
          model: 'deepseek-chat',
          scope: 'both',
          style: 'balanced',
        },
      });
      const defaults = { scope: 'both' as const, style: 'balanced' as const };

      const scopeCases: Array<{ cmd: string; expected: 'both' | 'match' | 'daily'; label: string }> = [
        { cmd: '!pubg ai scope daily', expected: 'daily', label: '仅每日点评' },
        { cmd: '!pubg ai scope SINGLE', expected: 'match', label: '仅每局点评' },
        { cmd: '!pubg ai scope ALL', expected: 'both', label: '每局 + 每日' },
        { cmd: '!pubg llm scope 每日点评', expected: 'daily', label: '仅每日点评' },
        { cmd: '!pubg ai scope 每局+每日', expected: 'both', label: '每局 + 每日' },
        { cmd: '!pubg ai scope 双开', expected: 'both', label: '每局 + 每日' },
        { cmd: '!pubg ai scope 单局', expected: 'match', label: '仅每局点评' },
        { cmd: '!pubg ai 每日', expected: 'daily', label: '仅每日点评' },
        { cmd: '!pubg llm match', expected: 'match', label: '仅每局点评' },
        { cmd: '!pubg ai 全部点评', expected: 'both', label: '每局 + 每日' },
        { cmd: '!pubg ai 今日战况', expected: 'daily', label: '仅每日点评' },
      ];

      for (const testCase of scopeCases) {
        await h.handler.handleEvent(makeEvent({ content: testCase.cmd }));
        const reply = h.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1] as string;
        expect(h.llmSettingsStore.getEffectiveSettings(defaults)).toMatchObject({
          scope: testCase.expected,
          scopeSource: 'override',
        });
        expect(reply).toContain(testCase.label);
        expect(reply).toContain(`\`${testCase.expected}\``);
        expect(reply).toContain('热切换');
      }

      const styleCases: Array<{
        cmd: string;
        expected: 'tactical' | 'balanced' | 'roast';
        label: string;
      }> = [
        { cmd: '!pubg ai style tactical', expected: 'tactical', label: '专业战术' },
        { cmd: '!pubg ai style NORMAL', expected: 'balanced', label: '平衡风格' },
        { cmd: '!pubg ai style BANTER', expected: 'roast', label: '开黑互损' },
        { cmd: '!pubg llm style 专业战术', expected: 'tactical', label: '专业战术' },
        { cmd: '!pubg ai style 均衡', expected: 'balanced', label: '平衡风格' },
        { cmd: '!pubg ai style 吐槽', expected: 'roast', label: '开黑互损' },
        { cmd: '!pubg ai 互损', expected: 'roast', label: '开黑互损' },
        { cmd: '!pubg llm PRO', expected: 'tactical', label: '专业战术' },
        { cmd: '!pubg ai 平衡风格', expected: 'balanced', label: '平衡风格' },
        { cmd: '!pubg ai 锐评', expected: 'roast', label: '开黑互损' },
      ];

      for (const testCase of styleCases) {
        await h.handler.handleEvent(makeEvent({ content: testCase.cmd }));
        const reply = h.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1] as string;
        expect(h.llmSettingsStore.getEffectiveSettings(defaults)).toMatchObject({
          style: testCase.expected,
          styleSource: 'override',
        });
        expect(reply).toContain(testCase.label);
        expect(reply).toContain(`\`${testCase.expected}\``);
        expect(reply).toContain('热切换');
      }

      // !pubg status immediately reflects hot-switched values
      await h.handler.handleEvent(makeEvent({ content: '!pubg status' }));
      const updatedStatus = h.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1] as string;
      expect(updatedStatus).toContain('仅每日点评 `daily`');
      expect(updatedStatus).toContain('开黑互损 `roast`');

      // !pubg ai reset restores .env defaults
      await h.handler.handleEvent(makeEvent({ content: '!pubg ai reset' }));
      const resetReply = h.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1] as string;
      expect(h.llmSettingsStore.getEffectiveSettings(defaults)).toEqual({
        scope: 'both',
        style: 'balanced',
        scopeSource: 'env',
        styleSource: 'env',
      });
      expect(resetReply).toContain('默认配置');
      expect(resetReply).toContain('`both`');
      expect(resetReply).toContain('`balanced`');
    });

    it('enforces admin gating on mutations when adminKookIds is set while allowing read-only status', async () => {
      const h = createHarness({
        adviceMode: 'llm',
        adminKookIds: ['admin-1'],
        llm: {
          model: 'gpt-4o-mini',
          scope: 'both',
          style: 'balanced',
        },
      });
      const defaults = { scope: 'both' as const, style: 'balanced' as const };

      // Non-admin can view status
      await h.handler.handleEvent(makeEvent({ author_id: 'member-1', content: '!pubg ai' }));
      expect(h.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1]).toContain('`gpt-4o-mini`');

      // Non-admin rejected for scope, style, reset, and shorthand mutations
      for (const cmd of [
        '!pubg ai scope daily',
        '!pubg ai style roast',
        '!pubg ai reset',
        '!pubg ai 每日',
        '!pubg llm 互损',
      ]) {
        await h.handler.handleEvent(makeEvent({ author_id: 'member-1', content: cmd }));
        expect(h.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1]).toContain('管理员');
      }
      expect(h.llmSettingsStore.getEffectiveSettings(defaults)).toEqual({
        scope: 'both',
        style: 'balanced',
        scopeSource: 'env',
        styleSource: 'env',
      });

      // Admin succeeds
      await h.handler.handleEvent(
        makeEvent({ author_id: 'admin-1', content: '!pubg ai scope daily' }),
      );
      await h.handler.handleEvent(makeEvent({ author_id: 'admin-1', content: '!pubg ai 互损' }));
      expect(h.llmSettingsStore.getEffectiveSettings(defaults)).toEqual({
        scope: 'daily',
        style: 'roast',
        scopeSource: 'override',
        styleSource: 'override',
      });
    });

    it('guards disabled mode and missing store cleanly without pretending hot-switch succeeded', async () => {
      const disabledRules = createHarness({ adviceMode: 'rules' });
      await disabledRules.handler.handleEvent(makeEvent({ content: '!pubg ai' }));
      expect(disabledRules.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1]).toContain(
        'ADVICE_MODE=rules',
      );
      expect(disabledRules.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1]).toContain(
        'ADVICE_MODE=llm',
      );

      for (const cmd of ['!pubg ai scope daily', '!pubg ai style roast', '!pubg ai reset', '!pubg ai 每日']) {
        await disabledRules.handler.handleEvent(makeEvent({ content: cmd }));
        expect(disabledRules.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1]).toContain(
          'ADVICE_MODE=llm',
        );
      }
      expect(disabledRules.llmSettingsStore.getScopeOverride()).toBeNull();
      expect(disabledRules.llmSettingsStore.getStyleOverride()).toBeNull();

      const missingStore = createHarness(
        {
          adviceMode: 'llm',
          llm: { model: 'gpt-4o-mini', scope: 'both', style: 'balanced' },
        },
        { omitLlmSettingsStore: true },
      );
      await missingStore.handler.handleEvent(makeEvent({ content: '!pubg ai' }));
      expect(missingStore.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1]).toContain(
        '热切换存储未启用',
      );
      await missingStore.handler.handleEvent(makeEvent({ content: '!pubg ai scope daily' }));
      expect(missingStore.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1]).toContain(
        '未挂载 AI 热切换存储',
      );
    });

    it('replies with usage syntax and escapes KMarkdown on unknown or malformed sub-arguments', async () => {
      const h = createHarness({
        adviceMode: 'llm',
        llm: { model: 'gpt-4o-mini', scope: 'both', style: 'balanced' },
      });

      await h.handler.handleEvent(makeEvent({ content: '!pubg ai (met)all(met)' }));
      expect(h.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1]).toContain(
        '\\(met\\)all\\(met\\)',
      );
      expect(h.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1]).toContain('!pubg ai scope');

      await h.handler.handleEvent(makeEvent({ content: '!pubg ai scope' }));
      expect(h.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1]).toContain(
        '!pubg ai scope <both|match|daily>',
      );

      await h.handler.handleEvent(makeEvent({ content: '!pubg ai scope bogus' }));
      expect(h.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1]).toContain('未识别的点评范围');

      await h.handler.handleEvent(makeEvent({ content: '!pubg ai style' }));
      expect(h.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1]).toContain(
        '!pubg ai style <tactical|balanced|roast>',
      );

      await h.handler.handleEvent(makeEvent({ content: '!pubg ai style bogus' }));
      expect(h.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1]).toContain('未识别的点评风格');

      await h.handler.handleEvent(makeEvent({ content: '!pubg ai reset extra' }));
      expect(h.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1]).toContain('!pubg ai reset');

      await h.handler.handleEvent(makeEvent({ content: '!pubg ai 每日 extra' }));
      expect(h.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1]).toContain('未识别的 AI 子指令');

      // Prototype property names must be rejected cleanly instead of throwing inside LlmSettingsStore
      await h.handler.handleEvent(makeEvent({ content: '!pubg ai constructor' }));
      expect(h.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1]).toContain('未识别的 AI 子指令');

      await h.handler.handleEvent(makeEvent({ content: '!pubg ai scope __proto__' }));
      expect(h.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1]).toContain('未识别的点评范围');

      await h.handler.handleEvent(makeEvent({ content: '!pubg ai style constructor' }));
      expect(h.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1]).toContain('未识别的点评风格');

      await h.handler.handleEvent(makeEvent({ content: '!pubg ai toString' }));
      expect(h.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1]).toContain('未识别的 AI 子指令');

      expect(h.logger.error).not.toHaveBeenCalled();
      expect(h.llmSettingsStore.getScopeOverride()).toBeNull();
      expect(h.llmSettingsStore.getStyleOverride()).toBeNull();
    });
  });

  describe('error isolation & real type compatibility', () => {
    it('catches PUBG and MatchProcessor errors, sends concise Chinese error reply quoting msg_id, and never rejects', async () => {
      const h = createHarness();
      h.pubgClient.fetchPlayersByNames
        .mockRejectedValueOnce(new PubgApiError('server error', 503, 'https://api.pubg.com/players'))
        .mockResolvedValueOnce([
          makeSummary({ accountId: 'account.bob', name: 'Bob', matchIds: ['m-crash'] }),
        ]);
      h.matchProcessor.processMatch.mockRejectedValueOnce(new Error('Playwright crashed'));

      await expect(
        h.handler.handleEvent(makeEvent({ msg_id: 'msg-err-1', content: '!pubg add Alice' })),
      ).resolves.toBeUndefined();
      await expect(
        h.handler.handleEvent(makeEvent({ msg_id: 'msg-err-proc', content: '!pubg last Bob' })),
      ).resolves.toBeUndefined();

      expect(h.logger.error).toHaveBeenCalledTimes(2);
      expect(h.kookClient.sendChannelMessage).toHaveBeenNthCalledWith(
        1,
        CHANNEL_ID,
        expect.stringContaining('503'),
        { replyMsgId: 'msg-err-1' },
      );
      expect(h.kookClient.sendChannelMessage).toHaveBeenNthCalledWith(
        2,
        CHANNEL_ID,
        expect.stringContaining('指令执行失败'),
        { replyMsgId: 'msg-err-proc' },
      );
    });

    it('guards error-reply and normal-reply sending with try/catch so handleEvent never rejects even if KOOK REST fails', async () => {
      const h = createHarness();
      h.pubgClient.fetchPlayersByNames.mockRejectedValueOnce(new Error('unexpected failure'));
      h.kookClient.sendChannelMessage
        .mockRejectedValueOnce(
          new KookApiError('KOOK down', { endpoint: '/api/v3/message/create', status: 500 }),
        )
        .mockRejectedValueOnce(
          new KookApiError('KOOK down on help', { endpoint: '/api/v3/message/create', status: 500 }),
        );

      await expect(
        h.handler.handleEvent(makeEvent({ msg_id: 'msg-err-2', content: '!pubg add Alice' })),
      ).resolves.toBeUndefined();
      await expect(
        h.handler.handleEvent(makeEvent({ msg_id: 'msg-err-help', content: '!pubg help' })),
      ).resolves.toBeUndefined();

      // 2 error logs for failed add + failed error reply, and 1 error log for failed help reply (no duplicate retry)
      expect(h.logger.error).toHaveBeenCalledTimes(3);
      expect(h.kookClient.sendChannelMessage).toHaveBeenCalledTimes(2);
    });

    it('type-checks cleanly with real AppConfig, pino logger, concrete class types, and KookWsClient onEvent without casts', async () => {
      const db = openDatabase(':memory:');
      openDbs.push(db);
      const rosterStore = new RosterStore(db, CHANNEL_ID);
      const matchStore = new MatchStore(db, CHANNEL_ID);
      const pinoLogger = pino({ level: 'silent' });

      const appConfig: AppConfig = {
        kookBotToken: 'token',
        kookChannelId: CHANNEL_ID,
        pubgApiKey: 'key',
        pubgPlatform: 'steam',
        interactionMode: 'interactive',
        adviceMode: 'rules',
        pollIntervalSec: 120,
        pollSchedule: [],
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
        startupNotifyEnabled: true,
        dailySummaryEnabled: true,
        updateCheckEnabled: true,
        updateCheckRepo: 'Lord2333/KookPUBGBot',
        updateCheckBranch: 'main',
        updateCheckIntervalHours: 6,
        channelsFilePath: './data/channels.json',
        configMasterKey: null,
        superAdminKookIds: [],
        selfServeOnboardingEnabled: true,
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
      };

      const pubgClientStub: Pick<PubgClient, 'fetchPlayersByNames' | 'fetchPlayersByIds'> = {
        fetchPlayersByNames: vi.fn(async () => []),
        fetchPlayersByIds: vi.fn(async () => []),
      };
      const kookClientStub: Pick<KookRestClient, 'sendChannelMessage'> = {
        sendChannelMessage: vi.fn(async () => ({ msgId: 'ok' })),
      };
      const matchProcessorStub: Pick<MatchProcessor, 'processMatch'> = {
        processMatch: vi.fn(async (matchId) => ({
          matchId,
          pushedRosters: 1,
          failedRosters: 0,
        })),
      };
      const pollerStub: Pick<MatchPoller, 'bootstrapPlayerMatches'> = {
        bootstrapPlayerMatches: vi.fn(() => 0),
      };

      const options: KookCommandHandlerOptions = {
        rosterStore,
        matchStore,
        pubgClient: pubgClientStub,
        kookClient: kookClientStub,
        matchProcessor: matchProcessorStub,
        poller: pollerStub,
        config: appConfig,
        logger: pinoLogger,
      };
      const handler = new KookCommandHandler(options);

      const wsOnEvent: KookWsClientOptions['onEvent'] = (event) => handler.handleEvent(event);
      await wsOnEvent(makeEvent({ content: '!pubg help' }));

      expect(kookClientStub.sendChannelMessage).toHaveBeenCalledTimes(1);
    });

    it('strictly matches accountId in findSummaryByAccountId without falling back to unrelated summaries[0]', async () => {
      const h = createHarness();
      h.rosterStore.upsertPlayer({
        accountId: 'account.alice',
        pubgName: 'Alice',
        platform: 'steam',
      });
      h.rosterStore.bindKookUser('account.alice', 'user-1');

      // PUBG API returns a mismatched accountId summary -> must NOT fall back to summaries[0]
      h.pubgClient.fetchPlayersByIds.mockResolvedValueOnce([
        makeSummary({
          accountId: 'account.stranger',
          name: 'Stranger',
          platform: 'steam',
          matchIds: ['match-stranger-1'],
        }),
      ]);

      await h.handler.handleEvent(
        makeEvent({ author_id: 'user-1', msg_id: 'msg-mismatch-id', content: '!pubg last' }),
      );

      expect(h.matchProcessor.processMatch).not.toHaveBeenCalled();
      expect(h.rosterStore.findByAccountId('account.alice')?.pubgName).toBe('Alice');
      const reply = h.kookClient.sendChannelMessage.mock.calls[0]?.[1] as string;
      expect(reply).toContain('未能');
    });

    it('escapes KMarkdown control sequences like (met)all(met) in echoed tokens while preserving normal underscores', async () => {
      const h = createHarness();
      h.pubgClient.fetchPlayersByNames
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          makeSummary({
            accountId: 'account.ares',
            name: 'Ares_Sniper98k',
            platform: 'steam',
            matchIds: [],
          }),
        ]);

      await h.handler.handleEvent(
        makeEvent({ msg_id: 'msg-kmd-1', content: '!pubg (met)all(met)' }),
      );
      await h.handler.handleEvent(
        makeEvent({ msg_id: 'msg-kmd-2', content: '!pubg add (met)here(met)' }),
      );
      await h.handler.handleEvent(
        makeEvent({ msg_id: 'msg-kmd-3', content: '!pubg remove [click](https://evil.test)' }),
      );
      await h.handler.handleEvent(
        makeEvent({
          msg_id: 'msg-kmd-4',
          content: '!pubg add Ares_Sniper98k (met)all(met) **vip**',
        }),
      );
      await h.handler.handleEvent(
        makeEvent({
          msg_id: 'msg-kmd-5',
          content: '!pubg add Ares_Sniper98k **vip**',
        }),
      );

      const replyUnknown = h.kookClient.sendChannelMessage.mock.calls[0]?.[1] as string;
      const replyAddNotFound = h.kookClient.sendChannelMessage.mock.calls[1]?.[1] as string;
      const replyRemoveNotFound = h.kookClient.sendChannelMessage.mock.calls[2]?.[1] as string;
      const replyAddRejected = h.kookClient.sendChannelMessage.mock.calls[3]?.[1] as string;
      const replyAddOk = h.kookClient.sendChannelMessage.mock.calls[4]?.[1] as string;

      expect(replyUnknown).not.toContain('(met)all(met)');
      expect(replyUnknown).toContain('\\(met\\)all\\(met\\)');

      expect(replyAddNotFound).not.toContain('(met)here(met)');
      expect(replyAddNotFound).toContain('\\(met\\)here\\(met\\)');

      expect(replyRemoveNotFound).not.toContain('[click](https://evil.test)');
      expect(replyRemoveNotFound).toContain('\\[click\\]\\(https://evil.test\\)');

      expect(replyAddRejected).toContain('备注名不合规');
      expect(replyAddOk).toContain('Ares_Sniper98k');
      expect(replyAddOk).toContain('\\*\\*vip\\*\\*');
    });
  });
});

describe('detectPublicKeyLeak & MultiChannelCommandRouter (RF-4)', () => {
  const openDbs: DatabaseSync[] = [];

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop()!.close();
    }
  });

  const FAKE_JWT =
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJsZWFrZWQta2V5In0.signatureValue123456';
  const FAKE_SK = 'sk-leakedOpenAiKeyValue1234567890';

  function makeFakeRuntime(db: DatabaseSync, channelId: string, overrides?: {
    source?: 'file' | 'legacy_env' | 'dynamic';
    interactionMode?: 'interactive' | 'push_only';
    adviceMode?: 'rules' | 'llm' | 'off';
    adminKookIds?: string[];
    llmCircuitState?: 'closed' | 'open' | 'half_open';
    pubgKeyFingerprint?: string;
    pubgPlatform?: PubgPlatform;
  }): {
    runtime: ChannelRuntimeLike;
    rosterStore: RosterStore;
    matchStore: MatchStore;
    resetHealthError: ReturnType<typeof vi.fn>;
    pubgClient: {
      fetchPlayersByNames: ReturnType<typeof vi.fn>;
      fetchPlayersByIds: ReturnType<typeof vi.fn>;
      checkApiStatus: ReturnType<typeof vi.fn>;
    };
  } {
    const rosterStore = new RosterStore(db, channelId);
    const matchStore = new MatchStore(db, channelId);
    const llmSettingsStore = new LlmSettingsStore(db, channelId);
    const resetHealthError = vi.fn();
    const source = overrides?.source ?? 'dynamic';
    const adviceMode = overrides?.adviceMode ?? 'rules';
    const pubgKeyFingerprint = overrides?.pubgKeyFingerprint ?? 'a1b2c3d4e5f6';
    const pubgClient = {
      fetchPlayersByNames: vi.fn(async () => []),
      fetchPlayersByIds: vi.fn(async () => []),
      checkApiStatus: vi.fn(async () => ({
        ok: true,
        latencyMs: 88,
        httpStatus: 200,
        proxyEnabled: false,
      })),
    };

    const runtime: ChannelRuntimeLike = {
      channelId,
      config: {
        channelId,
        source,
        enabled: true,
        interactionMode: overrides?.interactionMode ?? 'interactive',
        pubgPlatform: overrides?.pubgPlatform ?? 'steam',
        pubgApiKey: 'super-secret-raw-pubg-key-do-not-expose',
        pubgRateLimitRpm: 10,
        adminKookIds: overrides?.adminKookIds ?? ['ch-admin-1'],
        pollIntervalSec: 120,
        pollSchedule: [],
        pollActiveIdleMinutes: 26,
        maxMatchAgeMinutes: 60,
        includeIbr: true,
        includeArcade: false,
        includeCustom: false,
        dailySummaryEnabled: true,
        timezone: 'Asia/Shanghai',
        adviceMode,
        ...(adviceMode === 'llm'
          ? {
              llm: {
                baseUrl: 'https://relay.example.com/v1',
                apiKey: 'sk-super-secret-raw-llm-key',
                model: 'deepseek-chat',
                scope: 'both' as const,
                style: 'balanced' as const,
                timeoutMs: 15_000,
                maxRetries: 1,
                allowPrivateUrl: false,
              },
            }
          : {}),
        seedPlayers: [],
      },
      pubgKeyFingerprint,
      rosterStore,
      matchStore,
      dailyStatsStore: {},
      llmSettingsStore,
      pubgClient,
      matchProcessor: {
        processMatch: vi.fn(async (matchId: string) => ({
          matchId,
          pushedRosters: 1,
          failedRosters: 0,
        })),
      },
      poller: {
        bootstrapPlayerMatches: vi.fn((ids: string[]) => matchStore.baselineMatches(ids)),
      },
      llmCircuitBreaker:
        adviceMode === 'llm'
          ? {
              getState: () => ({
                state: overrides?.llmCircuitState ?? 'open',
                consecutiveFailures: 3,
                openedAtMs: 1_000,
                cooldownRemainingMs: 500_000,
              }),
              reset: vi.fn(),
            }
          : null,
      getHealthSnapshot: () => ({
        status: 'running',
        source,
        activePlayers: rosterStore.listActive().length,
        pushedCount: matchStore.getStats().pushedCount,
        pubgKeyFingerprint,
        adviceMode,
        lastError: null,
      }),
      resetHealthError,
    };

    return { runtime, rosterStore, matchStore, resetHealthError, pubgClient };
  }

  function makeRouterHarness(runtimes: ChannelRuntimeLike[], awaitingUsers: Set<string> = new Set()) {
    const map = new Map(runtimes.map((r) => [r.channelId, r]));
    const restClient = {
      sendChannelMessage: vi.fn(
        async (
          _channelId: string,
          _content: string,
          _options?: string | { quoteMsgId?: string; replyMsgId?: string; tempTargetId?: string },
        ) => ({ msgId: 'msg-out-1' }),
      ),
      deleteChannelMessage: vi.fn(async (_msgId: string) => {}),
    };
    const onboardingWizard = {
      handleGuildJoined: vi.fn(async () => {}),
      handleSetupCommand: vi.fn(async () => {}),
      handleDirectMessage: vi.fn(async () => {}),
      handleButtonClick: vi.fn(async () => {}),
      handleAdminCommand: vi.fn(async () => {}),
      isUserAwaitingKey: vi.fn((userId: string) => awaitingUsers.has(userId)),
    };
    const channelManager: ChannelManagerLike = {
      getChannel: (id) => map.get(id),
      listChannels: () => [...map.values()],
      getActiveChannelCount: () => map.size,
      getMaxActiveChannels: () => 8,
      isFileManagedChannel: () => false,
      getChannelSource: (id) => map.get(id)?.config.source ?? null,
      upsertDynamicChannel: vi.fn(async () => null),
      disableDynamicChannel: vi.fn(async () => {}),
      removeDynamicChannel: vi.fn(async () => {}),
      getGlobalHealthSummary: () => ({
        activeChannels: map.size,
        maxActiveChannels: 8,
        totalTrackedPlayers: 0,
        channels: [],
      }),
    };
    const logger = createSilentLogger();
    const router = new MultiChannelCommandRouter({
      channelManager,
      restClient,
      onboardingWizard,
      superAdminKookIds: ['super-admin-1'],
      logger,
    });
    return { router, restClient, onboardingWizard, logger };
  }

  it('detects key-like !pubg subcommands, !pubg with JWT/sk-, and bare JWT/sk- only when user is awaiting a key', () => {
    expect(detectPublicKeyLeak('!pubg set-key abc', false)).toBe('pubg_key_subcommand');
    expect(detectPublicKeyLeak('!PUBG setkey abc', false)).toBe('pubg_key_subcommand');
    expect(detectPublicKeyLeak('!pubg apikey abc', false)).toBe('pubg_key_subcommand');
    expect(detectPublicKeyLeak('!pubg key abc', false)).toBe('pubg_key_subcommand');
    expect(detectPublicKeyLeak(`!pubg add ${FAKE_JWT}`, false)).toBe('pubg_secret_token');
    expect(detectPublicKeyLeak(`!pubg ai ${FAKE_SK}`, false)).toBe('pubg_secret_token');
    expect(detectPublicKeyLeak(FAKE_JWT, false)).toBeNull();
    expect(detectPublicKeyLeak(FAKE_SK, false)).toBeNull();
    expect(detectPublicKeyLeak(FAKE_JWT, true)).toBe('wizard_bare_secret');
    expect(detectPublicKeyLeak(FAKE_SK, true)).toBe('wizard_bare_secret');
    expect(detectPublicKeyLeak('hello world', true)).toBeNull();
  });

  it('intercepts public channel key leaks BEFORE channel lookup, deletes message, never logs content, and sends temp warning even if delete fails', async () => {
    const h = makeRouterHarness([], new Set(['awaiting-user']));

    // 1. !pubg set-key in an unregistered channel
    await h.router.handleEvent(
      makeEvent({
        target_id: 'unregistered-chan',
        author_id: 'random-user',
        msg_id: 'msg-leak-1',
        content: `!pubg set-key ${FAKE_JWT}`,
      }),
    );
    expect(h.restClient.deleteChannelMessage).toHaveBeenCalledWith('msg-leak-1');
    expect(h.restClient.sendChannelMessage).toHaveBeenCalledWith(
      'unregistered-chan',
      PUBLIC_KEY_LEAK_WARNING,
      { tempTargetId: 'random-user' },
    );

    // 2. Bare sk- key from active wizard user in ANY GROUP channel, even when deleteChannelMessage rejects
    h.restClient.deleteChannelMessage.mockRejectedValueOnce(new Error('missing manage_messages'));
    await h.router.handleEvent(
      makeEvent({
        target_id: 'another-unregistered-chan',
        author_id: 'awaiting-user',
        msg_id: 'msg-leak-2',
        content: FAKE_SK,
      }),
    );
    expect(h.restClient.deleteChannelMessage).toHaveBeenCalledWith('msg-leak-2');
    expect(h.restClient.sendChannelMessage).toHaveBeenLastCalledWith(
      'another-unregistered-chan',
      PUBLIC_KEY_LEAK_WARNING,
      { tempTargetId: 'awaiting-user' },
    );

    // 3. Ensure raw secrets NEVER appear in any log call
    const allLogs = JSON.stringify([
      ...h.logger.info.mock.calls,
      ...h.logger.warn.mock.calls,
      ...h.logger.error.mock.calls,
      ...h.logger.debug.mock.calls,
    ]);
    expect(allLogs).not.toContain(FAKE_JWT);
    expect(allLogs).not.toContain(FAKE_SK);
  });

  it('routes self_joined_guild, message_btn_click, PERSON admin/dm, GROUP setup, and ignores unregistered or push_only channels', async () => {
    const db = openDatabase(':memory:');
    openDbs.push(db);
    const pushOnly = makeFakeRuntime(db, 'chan-push-only', { interactionMode: 'push_only' });
    const h = makeRouterHarness([pushOnly.runtime]);

    await h.router.handleEvent({
      ...makeEvent({ type: 255, content: '', target_id: '' }),
      extra: { type: 'self_joined_guild', body: { guild_id: 'g-1' } },
    });
    expect(h.onboardingWizard.handleGuildJoined).toHaveBeenCalledTimes(1);

    await h.router.handleEvent({
      ...makeEvent({ type: 255, content: '', target_id: '' }),
      extra: { type: 'message_btn_click', body: { user_id: 'u-1', value: 'w:abcd1234:s1:cancel' } },
    });
    expect(h.onboardingWizard.handleButtonClick).toHaveBeenCalledTimes(1);

    await h.router.handleEvent(makeEvent({ channel_type: 'PERSON', content: '!pubg admin channels' }));
    expect(h.onboardingWizard.handleAdminCommand).toHaveBeenCalledTimes(1);

    await h.router.handleEvent(makeEvent({ channel_type: 'PERSON', content: '!pubg config' }));
    expect(h.onboardingWizard.handleDirectMessage).toHaveBeenCalledTimes(1);

    await h.router.handleEvent(makeEvent({ target_id: 'unregistered-chan', content: '!pubg setup' }));
    expect(h.onboardingWizard.handleSetupCommand).toHaveBeenCalledTimes(1);

    await h.router.handleEvent(makeEvent({ target_id: 'unregistered-chan', content: '!pubg list' }));
    await h.router.handleEvent(makeEvent({ target_id: 'chan-push-only', content: '!pubg list' }));
    expect(h.restClient.sendChannelMessage).not.toHaveBeenCalled();
  });

  it('isolates channels, enforces superAdmin bypass, resets health on resume, guides dynamic !pubg ai to !pubg config, and shows fingerprint/circuit in status', async () => {
    const db = openDatabase(':memory:');
    openDbs.push(db);
    const chA = makeFakeRuntime(db, 'chan-a', {
      source: 'dynamic',
      adviceMode: 'rules',
      adminKookIds: ['admin-a'],
      pubgKeyFingerprint: 'fp000000aaaa',
    });
    const chB = makeFakeRuntime(db, 'chan-b', {
      source: 'file',
      adviceMode: 'llm',
      adminKookIds: ['admin-b'],
      llmCircuitState: 'open',
      pubgKeyFingerprint: 'fp000000bbbb',
    });
    chA.rosterStore.upsertPlayer({ accountId: 'acc-a', pubgName: 'PlayerA' });
    chB.rosterStore.upsertPlayer({ accountId: 'acc-b', pubgName: 'PlayerB' });
    chA.matchStore.setAutoPushPaused(true);

    const h = makeRouterHarness([chA.runtime, chB.runtime]);

    // Channel isolation on !pubg list
    await h.router.handleEvent(makeEvent({ target_id: 'chan-a', msg_id: 'm1', content: '!pubg list' }));
    await h.router.handleEvent(makeEvent({ target_id: 'chan-b', msg_id: 'm2', content: '!pubg list' }));
    expect(h.restClient.sendChannelMessage.mock.calls[0]?.[1]).toContain('PlayerA');
    expect(h.restClient.sendChannelMessage.mock.calls[0]?.[1]).not.toContain('PlayerB');
    expect(h.restClient.sendChannelMessage.mock.calls[1]?.[1]).toContain('PlayerB');
    expect(h.restClient.sendChannelMessage.mock.calls[1]?.[1]).not.toContain('PlayerA');

    // super-admin-1 bypasses adminKookIds on chan-a and !pubg resume clears health error
    await h.router.handleEvent(
      makeEvent({ target_id: 'chan-a', author_id: 'super-admin-1', msg_id: 'm3', content: '!pubg resume' }),
    );
    expect(chA.matchStore.isAutoPushPaused()).toBe(false);
    expect(chA.resetHealthError).toHaveBeenCalledTimes(1);

    // Dynamic channel !pubg ai (rules mode) guides user to DM !pubg config chan-a
    await h.router.handleEvent(
      makeEvent({ target_id: 'chan-a', author_id: 'admin-a', msg_id: 'm4', content: '!pubg ai' }),
    );
    expect(h.restClient.sendChannelMessage.mock.calls[3]?.[1]).toContain('!pubg config chan-a');

    // !pubg status on chan-b shows source, key fingerprint, circuit state, uses tempTargetId, and never exposes raw keys
    await h.router.handleEvent(
      makeEvent({ target_id: 'chan-b', author_id: 'member-x', msg_id: 'm5', content: '!pubg status' }),
    );
    const [, statusText, statusOpts] = h.restClient.sendChannelMessage.mock.calls[4]!;
    expect(statusOpts).toEqual({ tempTargetId: 'member-x' });
    expect(statusText).toContain('`file`');
    expect(statusText).toContain('fp:fp000000bbbb');
    expect(statusText).toContain('`open`');
    expect(statusText).not.toContain('super-secret-raw-pubg-key');
    expect(statusText).not.toContain('sk-super-secret-raw-llm-key');
  });

  it('forwards monthlySummaryService and monthlySummaryEnabled from ChannelRuntimeLike in MultiChannelCommandRouter', async () => {
    const db = openDatabase(':memory:');
    openDbs.push(db);
    const chEnabled = makeFakeRuntime(db, 'chan-m-on', { source: 'file' });
    const chDisabled = makeFakeRuntime(db, 'chan-m-off', { source: 'dynamic' });

    const pushMonthlySummary = vi.fn(async (opts?: { yearMonth?: string }) => ({
      sent: true,
      yearMonth: opts?.yearMonth ?? '2026-11',
      matchCount: 5,
      playerCount: 2,
      isRealtime: false,
    }));
    const getLastSentStatus = vi.fn(() => ({ lastTargetMonth: '2026-11', sentValue: null }));

    const runtimeOn: ChannelRuntimeLike = {
      ...chEnabled.runtime,
      monthlySummaryEnabled: true,
      monthlySummaryService: { pushMonthlySummary, getLastSentStatus },
    };
    const runtimeOff: ChannelRuntimeLike = {
      ...chDisabled.runtime,
      monthlySummaryEnabled: false,
      monthlySummaryService: { pushMonthlySummary, getLastSentStatus },
    };

    const h = makeRouterHarness([runtimeOn, runtimeOff]);
    await h.router.handleEvent(
      makeEvent({ target_id: 'chan-m-on', author_id: 'u1', msg_id: 'mm-1', content: '!pubg month 2026-11' }),
    );
    expect(pushMonthlySummary).toHaveBeenCalledWith({
      yearMonth: '2026-11',
      force: true,
      markAsSent: false,
      priority: 'high',
      replyMsgId: 'mm-1',
    });

    await h.router.handleEvent(
      makeEvent({ target_id: 'chan-m-off', author_id: 'u2', msg_id: 'mm-2', content: '!pubg month' }),
    );
    expect(pushMonthlySummary).toHaveBeenCalledTimes(1);
    expect(h.restClient.sendChannelMessage).toHaveBeenCalledWith(
      'chan-m-off',
      '本频道未启用月度战报功能。',
      { tempTargetId: 'u2' },
    );
  });

  it('wakes hibernated channel on !pubg command, records command activity, routes self_exited_guild/deleted_channel/claim DM', async () => {
    const db = openDatabase(':memory:');
    openDbs.push(db);
    const chHiber = makeFakeRuntime(db, 'chan-hiber');
    chHiber.rosterStore.upsertPlayer({ accountId: 'acc-h', pubgName: 'HiberPlayer' });

    const runtimeMap = new Map<string, ChannelRuntimeLike>();
    const wakeChannelIfHibernated = vi.fn(async (channelId: string) => {
      if (channelId === 'chan-hiber') {
        runtimeMap.set('chan-hiber', chHiber.runtime);
        return chHiber.runtime;
      }
      return null;
    });
    const onCommandActivity = vi.fn();
    const guildLifecycleService = {
      handleSelfJoinedGuild: vi.fn(async () => ({ admitted: true, action: 'silent' as const })),
      handleSelfExitedGuild: vi.fn(async () => {}),
      handleDeletedChannel: vi.fn(async () => {}),
      handleClaimCommand: vi.fn(async (_uid: string, gid: string) => ({
        ok: true,
        message: `claimed:${gid}`,
      })),
    };
    const restClient = {
      sendChannelMessage: vi.fn(
        async (
          _channelId: string,
          _content: string,
          _options?: string | SendChannelMessageOptions,
        ) => ({ msgId: 'out-1' }),
      ),
      deleteChannelMessage: vi.fn(async () => {}),
      createUserChat: vi.fn(async () => ({
        chatCode: 'dm-code-1',
        isFriend: false,
        isBlocked: false,
        isTargetBlocked: false,
      })),
      sendDirectMessage: vi.fn(async () => ({ msgId: 'dm-out-1' })),
    };
    const router = new MultiChannelCommandRouter({
      channelManager: {
        getChannel: (id) => runtimeMap.get(id),
        listChannels: () => [...runtimeMap.values()],
        getActiveChannelCount: () => runtimeMap.size,
        getMaxActiveChannels: () => 10,
        isFileManagedChannel: () => false,
        getChannelSource: () => 'dynamic',
        upsertDynamicChannel: vi.fn(async () => null),
        disableDynamicChannel: vi.fn(async () => {}),
        removeDynamicChannel: vi.fn(async () => {}),
        getGlobalHealthSummary: () => ({
          activeChannels: runtimeMap.size,
          maxActiveChannels: 10,
          totalTrackedPlayers: 1,
          channels: [],
        }),
      },
      restClient,
      guildLifecycleService,
      wakeChannelIfHibernated,
      onCommandActivity,
    });

    // 1. Hibernated channel receives !pubg list -> woken first, activity recorded, command responds
    await router.handleEvent(makeEvent({ target_id: 'chan-hiber', msg_id: 'm-w', content: '!pubg list' }));
    expect(wakeChannelIfHibernated).toHaveBeenCalledWith('chan-hiber');
    expect(onCommandActivity).toHaveBeenCalledWith('chan-hiber');
    expect(restClient.sendChannelMessage.mock.calls[0]?.[1]).toContain('HiberPlayer');

    // 2. self_exited_guild & deleted_channel (reading extra.body.id)
    await router.handleEvent({
      ...makeEvent({ type: 255, content: '', target_id: '' }),
      extra: { type: 'self_exited_guild', body: { guild_id: 'g-exit' } },
    });
    expect(guildLifecycleService.handleSelfExitedGuild).toHaveBeenCalledWith('g-exit');

    await router.handleEvent({
      ...makeEvent({ type: 255, content: '', target_id: 'g-del' }),
      extra: { type: 'deleted_channel', body: { id: 'ch-del-1' } },
    });
    expect(guildLifecycleService.handleDeletedChannel).toHaveBeenCalledWith('g-del', 'ch-del-1');

    // 3. PERSON DM !pubg claim <guild_id>
    await router.handleEvent(
      makeEvent({ channel_type: 'PERSON', author_id: 'owner-1', content: '!pubg claim g-99' }),
    );
    expect(guildLifecycleService.handleClaimCommand).toHaveBeenCalledWith('owner-1', 'g-99');
    expect(restClient.sendDirectMessage).toHaveBeenCalledWith(
      'dm-code-1',
      'claimed:g-99',
      { type: 9 },
    );
  });
});

describe('RF-3: global binding, proxy-bind auth, @mention anti-spoof, displayName sanitization, sizeTier/watch, temp watch & quota cooldown', () => {
  const openDbs: DatabaseSync[] = [];

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop()!.close();
    }
  });

  function createRf3Harness(options?: {
    sizeTier?: 'small' | 'large';
    tier?: 'shared_trial' | 'byok_standard' | 'vip';
    maxAutoWatch?: number;
    adminKookIds?: string[];
    botUserId?: string;
    dailyMsgCap?: number;
    nowMs?: () => number;
  }) {
    const db = openDatabase(':memory:');
    openDbs.push(db);
    const nowMs = options?.nowMs ?? (() => Date.parse('2026-12-26T08:00:00.000Z'));
    const rosterStore = new RosterStore(db, CHANNEL_ID, () => new Date(nowMs()).toISOString());
    const matchStore = new MatchStore(db, CHANNEL_ID, nowMs);
    const userBindingStore = new UserBindingStore(db, () => new Date(nowMs()).toISOString());
    const quotaGuard = new KookQuotaGuard({ dailyLimit: 1000, heavyCommandCooldownMs: 15_000, nowMs });

    const pubgClient = {
      fetchPlayersByNames: vi.fn(async (platform: PubgPlatform, names: string[]) =>
        names.map((name) => ({
          accountId: `account.${name.toLowerCase()}`,
          name,
          platform,
          matchIds: [`m-${name.toLowerCase()}-1`],
        })),
      ),
      fetchPlayersByIds: vi.fn(async (platform: PubgPlatform, ids: string[]) =>
        ids.map((id) => ({
          accountId: id,
          name: id.replace('account.', ''),
          platform,
          matchIds: [`m-${id}-latest`],
        })),
      ),
      checkApiStatus: vi.fn(async () => ({
        ok: true,
        latencyMs: 50,
        httpStatus: 200,
        proxyEnabled: false,
      })),
    };

    const kookClient = {
      sendChannelMessage: vi.fn(
        async (
          _channelId: string,
          _content: string,
          _options?: string | SendChannelMessageOptions,
        ) => ({ msgId: 'out-msg-1' }),
      ),
    };

    const matchProcessor = {
      processMatch: vi.fn(async (matchId: string) => ({
        matchId,
        pushedRosters: 1,
        failedRosters: 0,
      })),
    };

    const dailySummaryService = {
      pushDailySummary: vi.fn(async () => ({
        sent: true,
        status: 'sent' as const,
        gamingDate: '2026-12-26',
        matchCount: 3,
        playerCount: 3,
      })),
      getActiveGroupCount: vi.fn(() => 2),
    };

    const poller = {
      bootstrapPlayerMatches: vi.fn((ids: string[]) => matchStore.baselineMatches(ids)),
      activateFastPolling: vi.fn(() => ({
        activated: true,
        alreadyActive: false,
        rescheduled: true,
        status: {
          mode: 'active_boost' as const,
          currentIntervalSec: 120,
          fastIntervalSec: 120,
          activeIdleMinutes: 26,
          scheduledIntervalSec: 600,
          activeCron: '0 18 * * *',
          boostExpiresAtMs: nowMs() + 26 * 60_000,
          boostRemainingSec: 26 * 60,
          nextTransitionAtMs: null,
        },
      })),
    };

    const onCommandActivity = vi.fn();
    const handler = new KookCommandHandler({
      rosterStore,
      matchStore,
      userBindingStore,
      pubgClient,
      kookClient,
      matchProcessor,
      dailySummaryService,
      poller,
      quotaGuard,
      botUserId: options?.botUserId ?? '88888888',
      onCommandActivity,
      nowMs,
      config: {
        kookChannelId: CHANNEL_ID,
        pubgPlatform: 'steam',
        adminKookIds: options?.adminKookIds ?? ['100001'],
        interactionMode: 'interactive',
        adviceMode: 'rules',
        sizeTier: options?.sizeTier ?? 'small',
        tier: options?.tier ?? 'byok_standard',
        maxAutoWatch: options?.maxAutoWatch ?? 10,
        dailyMsgCap: options?.dailyMsgCap ?? 200,
        timezone: 'Asia/Shanghai',
      },
    });

    return {
      db,
      rosterStore,
      matchStore,
      userBindingStore,
      quotaGuard,
      pubgClient,
      kookClient,
      matchProcessor,
      dailySummaryService,
      poller,
      onCommandActivity,
      handler,
    };
  }

  it('enforces sizeTier auto_watch linkage on bind, global binding fallback on last/today, and admin-only proxy-bind with @mention anti-spoof & displayName sanitization', async () => {
    // Small channel -> autoWatch = true
    const small = createRf3Harness({ sizeTier: 'small', maxAutoWatch: 2 });
    await small.handler.handleEvent(
      makeEvent({ author_id: '200001', msg_id: 'm1', content: '!pubg bind Alice 阿丽' }),
    );
    expect(small.rosterStore.findByAccountId('account.alice')?.autoWatch).toBe(true);
    expect(small.userBindingStore.getByKookUserId('200001')?.accountId).toBe('account.alice');

    // URL and (met)all(met) rejected in displayName
    await small.handler.handleEvent(
      makeEvent({ author_id: '200002', msg_id: 'm-url', content: '!pubg bind Bob https://spam.io' }),
    );
    expect(small.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1]).toContain('备注名不合规');
    expect(small.kookClient.sendChannelMessage.mock.calls.at(-1)?.[2]).toEqual({ tempTargetId: '200002' });

    await small.handler.handleEvent(
      makeEvent({ author_id: '200002', msg_id: 'm-met', content: '!pubg bind Bob (met)all(met)' }),
    );
    expect(small.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1]).toContain('备注名不合规');
    expect(small.rosterStore.findByAccountId('account.bob')).toBeNull();

    // Non-admin proxy-bind rejected via @mention AND explicit 6-12 digit KOOK ID
    await small.handler.handleEvent(
      makeEvent({
        author_id: '200002',
        msg_id: 'm-p1',
        content: '!pubg bind Bob (met)200099(met)',
        extra: { mention: ['200099'], author: { id: '200002', bot: false } },
      }),
    );
    expect(small.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1]).toContain('权限不足');
    expect(small.kookClient.sendChannelMessage.mock.calls.at(-1)?.[2]).toEqual({ tempTargetId: '200002' });

    await small.handler.handleEvent(
      makeEvent({
        author_id: '200002',
        msg_id: 'm-p2',
        content: '!pubg bind Bob 200099',
      }),
    );
    expect(small.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1]).toContain('权限不足');

    // Spoofed mention (not in extra.mention) is ignored and binds sender itself
    await small.handler.handleEvent(
      makeEvent({
        author_id: '200002',
        msg_id: 'm-spoof',
        content: '!pubg bind Bob (met)200099(met)',
        extra: { mention: [], author: { id: '200002', bot: false } },
      }),
    );
    expect(small.rosterStore.findByAccountId('account.bob')?.kookUserId).toBe('200002');
    expect(small.userBindingStore.getByKookUserId('200099')).toBeNull();

    // Admin proxy-bind succeeds and respects maxAutoWatch (already 2/2 -> autoWatch = false!)
    await small.handler.handleEvent(
      makeEvent({
        author_id: '100001',
        msg_id: 'm-admin-bind',
        content: '!pubg bind Charlie (met)200099(met) 查理',
        extra: { mention: ['200099'], author: { id: '100001', bot: false } },
      }),
    );
    const charlie = small.rosterStore.findByAccountId('account.charlie')!;
    expect(charlie.kookUserId).toBe('200099');
    expect(charlie.displayName).toBe('查理');
    expect(charlie.autoWatch).toBe(false);
    expect(small.userBindingStore.getByKookUserId('200099')?.accountId).toBe('account.charlie');

    // Global binding fallback in a brand-new large channel with zero channel_players rows
    const large = createRf3Harness({ sizeTier: 'large', maxAutoWatch: 5 });
    large.userBindingStore.upsert({
      kookUserId: '300001',
      accountId: 'account.crossguild',
      pubgName: 'CrossGuildPro',
      platform: 'steam',
    });
    await large.handler.handleEvent(
      makeEvent({ author_id: '300001', msg_id: 'm-cross-last', content: '!pubg last' }),
    );
    expect(large.matchProcessor.processMatch).toHaveBeenCalledWith(
      'm-account.crossguild-latest',
      'steam',
      {
        force: true,
        focusAccountId: 'account.crossguild',
        replyMsgId: 'm-cross-last',
      },
    );

    // Unbind --global rejected for proxy, allowed for self
    await large.handler.handleEvent(
      makeEvent({
        author_id: '100001',
        msg_id: 'm-ug-deny',
        content: '!pubg unbind 300001 --global',
      }),
    );
    expect(large.userBindingStore.getByKookUserId('300001')).not.toBeNull();

    await large.handler.handleEvent(
      makeEvent({
        author_id: '300001',
        msg_id: 'm-ug-ok',
        content: '!pubg unbind --global',
      }),
    );
    expect(large.userBindingStore.getByKookUserId('300001')).toBeNull();
  });

  it('activates temp watch on !pubg start in large channel, expires after 26m, partitions !pubg watch list, handles ambiguous_groups on !pubg today, cooldown, and rich !pubg status', async () => {
    let currentMs = Date.parse('2026-12-26T10:00:00.000Z');
    const h = createRf3Harness({ sizeTier: 'large', maxAutoWatch: 10, nowMs: () => currentMs });

    // Bind player in large channel -> autoWatch = false
    await h.handler.handleEvent(
      makeEvent({ author_id: '400001', msg_id: 'mb1', content: '!pubg bind BigChanUser' }),
    );
    expect(h.rosterStore.findByAccountId('account.bigchanuser')?.autoWatch).toBe(false);
    expect(h.rosterStore.listActiveForPolling(currentMs)).toHaveLength(0);

    // !pubg start activates 26-minute temp watch
    await h.handler.handleEvent(
      makeEvent({ author_id: '400001', msg_id: 'ms1', content: '!pubg start' }),
    );
    expect(h.rosterStore.listActiveForPolling(currentMs)).toHaveLength(1);
    expect(h.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1]).toContain('临时激活');

    // !pubg watch list shows partitioned sections
    await h.handler.handleEvent(
      makeEvent({ author_id: '400001', msg_id: 'ml1', content: '!pubg watch list' }),
    );
    const listText = h.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1] as string;
    expect(listText).toContain('常驻自动监控 (0/10)');
    expect(listText).toContain('临时激活 (1/10)');

    // After 26m + 1ms, temp watch expires and leaves polling pool
    currentMs += 26 * 60_000 + 1;
    expect(h.rosterStore.listActiveForPolling(currentMs)).toHaveLength(0);

    // Admin promotes player with !pubg watch add, then removes with !pubg watch remove (keeps binding!)
    await h.handler.handleEvent(
      makeEvent({
        author_id: '100001',
        msg_id: 'mw-add',
        content: '!pubg watch add (met)400001(met)',
        extra: { mention: ['400001'], author: { id: '100001', bot: false } },
      }),
    );
    expect(h.rosterStore.findByAccountId('account.bigchanuser')?.autoWatch).toBe(true);

    await h.handler.handleEvent(
      makeEvent({
        author_id: '100001',
        msg_id: 'mw-rm',
        content: '!pubg watch remove (met)400001(met)',
        extra: { mention: ['400001'], author: { id: '100001', bot: false } },
      }),
    );
    const afterWatchRm = h.rosterStore.findByAccountId('account.bigchanuser')!;
    expect(afterWatchRm.autoWatch).toBe(false);
    expect(afterWatchRm.isActive).toBe(true);
    expect(afterWatchRm.kookUserId).toBe('400001');

    // !pubg today ambiguous_groups sends temp_target_id listing squads and hinting !pubg today all
    h.dailySummaryService.pushDailySummary.mockResolvedValueOnce({
      sent: false,
      status: 'ambiguous_groups',
      gamingDate: '2026-12-26',
      matchCount: 4,
      playerCount: 6,
      skippedReason: 'ambiguous_groups',
      groups: [
        { groupKey: 'g1', label: '车队 A', matchCount: 2, coreAccountIds: [], allAccountIds: [], lastMatchFinishedAtMs: currentMs },
        { groupKey: 'g2', label: '车队 B', matchCount: 2, coreAccountIds: [], allAccountIds: [], lastMatchFinishedAtMs: currentMs },
      ],
    } as never);
    await h.handler.handleEvent(makeEvent({ author_id: '400002', msg_id: 'mt-amb', content: '!pubg today' }));
    const ambReply = h.kookClient.sendChannelMessage.mock.calls.at(-1)!;
    expect(ambReply[1]).toContain('车队 A');
    expect(ambReply[1]).toContain('!pubg today all');
    expect(ambReply[2]).toEqual({ tempTargetId: '400002' });

    // 15s heavy command cooldown: 2nd call notifies once via temp_target_id, 3rd call silent
    const callsBeforeCd = h.kookClient.sendChannelMessage.mock.calls.length;
    await h.handler.handleEvent(makeEvent({ author_id: '400002', msg_id: 'mt-cd1', content: '!pubg today all' }));
    await h.handler.handleEvent(makeEvent({ author_id: '400002', msg_id: 'mt-cd2', content: '!pubg today all' }));
    expect(h.kookClient.sendChannelMessage.mock.calls.length).toBe(callsBeforeCd + 1);
    expect(h.kookClient.sendChannelMessage.mock.calls.at(-1)?.[2]).toEqual({ tempTargetId: '400002' });

    // !pubg status displays sizeTier, tier, watch slots, active group count, and quota without retention keys
    h.quotaGuard.recordSend({ channelId: CHANNEL_ID, kind: 'billed', dailyCap: 200 });
    await h.handler.handleEvent(makeEvent({ author_id: '400001', msg_id: 'mst', content: '!pubg status' }));
    const statusText = h.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1] as string;
    expect(statusText).toContain('large');
    expect(statusText).toContain('byok_standard');
    expect(statusText).toContain('0/10');
    expect(statusText).toContain('2 组');
    expect(statusText).toContain('1/200');

    // When >10 busier channels push this channel out of topChannels, !pubg status must still report real usage via getChannelUsedToday
    for (let i = 1; i <= 11; i += 1) {
      const busyId = `busy-chan-${i}`;
      h.quotaGuard.recordSend({ channelId: busyId, kind: 'billed', dailyCap: 200 });
      h.quotaGuard.recordSend({ channelId: busyId, kind: 'billed', dailyCap: 200 });
    }
    expect(h.quotaGuard.getSnapshot().topChannels.some((c) => c.channelId === CHANNEL_ID)).toBe(false);
    await h.handler.handleEvent(makeEvent({ author_id: '400001', msg_id: 'mst-top10', content: '!pubg status' }));
    const statusOverflowText = h.kookClient.sendChannelMessage.mock.calls.at(-1)?.[1] as string;
    expect(statusOverflowText).toContain('1/200');
  });
});
