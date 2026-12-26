import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SMART_POLL_SCHEDULE } from '../../src/config/channels-config.js';
import {
  OnboardingWizard,
  type ChannelManagerLike,
  type ChannelRuntimeLike,
  type OnboardingWizardConfig,
  type OnboardingWizardOptions,
} from '../../src/kook/onboarding-wizard.js';
import type { KookEventPayload, LoggerLike } from '../../src/kook/ws-client.js';
import type { PubgPlatform, PubgPlayerSummary } from '../../src/pubg/types.js';
import { fingerprintSecret, parseMasterKey, SecretBox } from '../../src/security/secret-box.js';
import { SsrfBlockedError } from '../../src/security/ssrf-guard.js';
import { ChannelStore, type DynamicChannelRecord } from '../../src/storage/channel-store.js';
import { DailyStatsStore } from '../../src/storage/daily-stats-store.js';
import { openDatabase } from '../../src/storage/db.js';
import { InviteCodeStore } from '../../src/storage/invite-code-store.js';
import { LlmSettingsStore } from '../../src/storage/llm-settings-store.js';
import { MatchStore } from '../../src/storage/match-store.js';
import { RosterStore } from '../../src/storage/roster-store.js';

const MASTER_KEY_HEX = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TEST_PUBG_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ0ZXN0LXB1YmctMTIzNCJ9.pubgSigValue9876';
const TEST_LLM_KEY = 'sk-test-llm-secret-value-1234567890abcdef';
const GUILD_ID = 'guild-1';
const CHANNEL_ID = 'chan-new-1';
const OWNER_ID = 'user-owner';
const ADMIN_ID = 'user-admin';
const OTHER_ADMIN_ID = 'user-admin-2';
const SUPER_ADMIN_ID = 'user-super';
const MEMBER_ID = 'user-member';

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

function makeButtonClickEvent(userId: string, value: string, authorId = '1'): KookEventPayload {
  return {
    channel_type: 'PERSON',
    type: 255,
    target_id: 'target-card',
    author_id: authorId,
    content: '',
    msg_id: 'sys-btn-1',
    msg_timestamp: 1_765_540_000_000,
    extra: {
      type: 'message_btn_click',
      body: {
        user_id: userId,
        value,
        msg_id: 'card-msg-1',
        target_id: 'chat-code-1',
      },
    },
  };
}

function makeDmEvent(userId: string, content: string, chatCode?: string): KookEventPayload {
  return {
    channel_type: 'PERSON',
    type: 9,
    target_id: 'bot-id',
    author_id: userId,
    content,
    msg_id: `dm-${Math.random().toString(36).slice(2, 8)}`,
    msg_timestamp: 1_765_540_000_000,
    extra: {
      type: 9,
      ...(chatCode ? { code: chatCode } : {}),
      author: { id: userId, bot: false },
    },
  };
}

function makeSetupEvent(
  overrides: Partial<KookEventPayload> & { roles?: number[]; guildId?: string } = {},
): KookEventPayload {
  const { roles, guildId = GUILD_ID, ...rest } = overrides;
  return {
    channel_type: 'GROUP',
    type: 9,
    target_id: CHANNEL_ID,
    author_id: OWNER_ID,
    content: '!pubg setup',
    msg_id: 'msg-setup-1',
    msg_timestamp: 1_765_540_000_000,
    extra: {
      type: 9,
      guild_id: guildId,
      channel_name: '开黑一区',
      author: {
        id: rest.author_id ?? OWNER_ID,
        bot: false,
        ...(roles !== undefined ? { roles } : {}),
      },
    },
    ...rest,
  };
}

function extractButtonValues(dmCallContent: string): string[] {
  const parsed = JSON.parse(dmCallContent) as Array<{
    modules?: Array<{ type: string; elements?: Array<{ type: string; value?: string }> }>;
  }>;
  const values: string[] = [];
  for (const card of parsed) {
    for (const mod of card.modules ?? []) {
      if (mod.type === 'action-group') {
        for (const el of mod.elements ?? []) {
          if (el.type === 'button' && typeof el.value === 'string') {
            values.push(el.value);
          }
        }
      }
    }
  }
  return values;
}

interface WizardHarness {
  db: DatabaseSync;
  secretBox: SecretBox | null;
  channelStore: ChannelStore;
  inviteCodeStore: InviteCodeStore;
  logger: ReturnType<typeof createSilentLogger>;
  nowMs: () => number;
  advanceMs: (ms: number) => void;
  restClient: {
    createUserChat: ReturnType<typeof vi.fn>;
    sendDirectMessage: ReturnType<typeof vi.fn>;
    sendChannelMessage: ReturnType<typeof vi.fn>;
    getGuildView: ReturnType<typeof vi.fn>;
    getChannelView: ReturnType<typeof vi.fn>;
    getUserView: ReturnType<typeof vi.fn>;
  };
  channelManager: ChannelManagerLike & {
    upsertDynamicChannel: ReturnType<typeof vi.fn>;
    disableDynamicChannel: ReturnType<typeof vi.fn>;
    removeDynamicChannel: ReturnType<typeof vi.fn>;
    getActiveChannelCount: ReturnType<typeof vi.fn>;
    getMaxActiveChannels: ReturnType<typeof vi.fn>;
    isFileManagedChannel: ReturnType<typeof vi.fn>;
    getChannelSource: ReturnType<typeof vi.fn>;
    getGlobalHealthSummary: ReturnType<typeof vi.fn>;
  };
  pubgClientMock: {
    verifyApiKey: ReturnType<typeof vi.fn>;
    fetchPlayersByNames: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  };
  createPubgClient: ReturnType<typeof vi.fn>;
  llmClientMock: {
    probeConnection: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  };
  createLlmClient: ReturnType<typeof vi.fn>;
  assertPublicLlmUrl: ReturnType<typeof vi.fn>;
  onReloadFileChannels: ReturnType<typeof vi.fn>;
  resetHealthError: ReturnType<typeof vi.fn>;
  resetCircuitBreaker: ReturnType<typeof vi.fn>;
  wizard: OnboardingWizard;
  lastDmContent: () => string;
}

describe('OnboardingWizard', () => {
  const openDbs: DatabaseSync[] = [];

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop()!.close();
    }
  });

  function createHarness(options: {
    hasMasterKey?: boolean;
    config?: Partial<OnboardingWizardConfig>;
    activeCount?: number;
    maxActive?: number;
    fileManagedIds?: string[];
  } = {}): WizardHarness {
    let currentMs = Date.parse('2026-12-24T12:00:00.000Z');
    const nowMs = () => currentMs;
    const nowIso = () => new Date(currentMs).toISOString();

    const db = openDatabase(':memory:');
    openDbs.push(db);
    const hasMasterKey = options.hasMasterKey ?? true;
    const secretBox = hasMasterKey ? new SecretBox(parseMasterKey(MASTER_KEY_HEX)!) : null;
    const channelStore = new ChannelStore(db, secretBox, nowIso);
    const inviteCodeStore = new InviteCodeStore(db, nowIso);
    const logger = createSilentLogger();

    const resetHealthError = vi.fn();
    const resetCircuitBreaker = vi.fn();
    const runtimeMap = new Map<string, ChannelRuntimeLike>();
    const fileManagedSet = new Set(options.fileManagedIds ?? []);

    const restClient = {
      createUserChat: vi.fn(async (targetUserId: string) => ({
        chatCode: `chat-${targetUserId}`,
        isFriend: false,
        isBlocked: false,
        isTargetBlocked: false,
      })),
      sendDirectMessage: vi.fn(
        async (
          _chatCode: string,
          _content: string,
          _options?: { type?: 1 | 9 | 10 },
        ) => ({ msgId: 'dm-msg-1' }),
      ),
      sendChannelMessage: vi.fn(async () => ({ msgId: 'ch-msg-1' })),
      getGuildView: vi.fn(async (guildId: string) => ({
        id: guildId,
        name: 'Test Guild',
        userId: OWNER_ID,
        defaultChannelId: 'chan-default',
        roles: [
          { roleId: 0, name: '@everyone', permissions: 0 },
          { roleId: 10, name: 'Admin', permissions: 1 },
        ],
        channels: Array.from({ length: 10 }, (_, idx) => ({
          id: `text-${idx + 1}`,
          name: `频道-${idx + 1}`,
          type: 1,
          isCategory: false,
        })).concat([{ id: 'cat-1', name: '分类', type: 1, isCategory: true }]),
      })),
      getChannelView: vi.fn(async (channelId: string) => ({
        id: channelId,
        guildId: GUILD_ID,
        name: '开黑一区',
        type: 1,
        permissionOverwrites: [],
        permissionUsers: [],
      })),
      getUserView: vi.fn(async (userId: string) => ({
        id: userId,
        username: userId,
        roles: userId === ADMIN_ID ? [10] : [],
      })),
    };

    const channelManager: WizardHarness['channelManager'] = {
      getChannel: (id: string) => runtimeMap.get(id),
      listChannels: () => [...runtimeMap.values()],
      getActiveChannelCount: vi.fn(() => options.activeCount ?? runtimeMap.size),
      getMaxActiveChannels: vi.fn(() => options.maxActive ?? 8),
      isFileManagedChannel: vi.fn((id: string) => fileManagedSet.has(id)),
      getChannelSource: vi.fn((id: string) =>
        fileManagedSet.has(id) ? 'file' : runtimeMap.has(id) ? 'dynamic' : null,
      ),
      upsertDynamicChannel: vi.fn(async (record: DynamicChannelRecord) => {
        const fakeRuntime = {
          channelId: record.channelId,
          resetHealthError,
          llmCircuitBreaker: {
            getState: () => ({
              state: 'closed' as const,
              consecutiveFailures: 0,
              openedAtMs: null,
              cooldownRemainingMs: 0,
            }),
            reset: resetCircuitBreaker,
          },
        } as unknown as ChannelRuntimeLike;
        runtimeMap.set(record.channelId, fakeRuntime);
        return fakeRuntime;
      }),
      disableDynamicChannel: vi.fn(async (id: string) => {
        runtimeMap.delete(id);
      }),
      removeDynamicChannel: vi.fn(async (id: string) => {
        runtimeMap.delete(id);
      }),
      getGlobalHealthSummary: vi.fn(() => ({
        activeChannels: 2,
        maxActiveChannels: 8,
        totalTrackedPlayers: 5,
        channels: [
          {
            channelId: 'chan-file-1',
            name: '宿主机主频道',
            source: 'file' as const,
            status: 'running',
            activePlayers: 3,
            pubgKeyFingerprint: 'aabbccddeeff',
            adviceMode: 'llm' as const,
            llmModel: 'gpt-4o-mini',
          },
          {
            channelId: 'chan-dyn-1',
            name: '动态频道',
            source: 'dynamic' as const,
            status: 'running',
            activePlayers: 2,
            pubgKeyFingerprint: '112233445566',
            adviceMode: 'rules' as const,
          },
        ],
      })),
    };

    const pubgClientMock = {
      verifyApiKey: vi.fn(async () => ({ ok: true, status: 404, rateLimitRpm: 15 })),
      fetchPlayersByNames: vi.fn(
        async (platform: PubgPlatform, names: string[]): Promise<PubgPlayerSummary[]> =>
          names.map((name) => ({
            accountId: `acc.${name.toLowerCase()}`,
            name,
            platform,
            matchIds: [`m-${name.toLowerCase()}-1`, `m-${name.toLowerCase()}-2`],
          })),
      ),
      close: vi.fn(async () => {}),
    };
    const createPubgClient = vi.fn(() => pubgClientMock);

    const llmClientMock = {
      probeConnection: vi.fn(async () => ({ ok: true, latencyMs: 120, status: 200 })),
      close: vi.fn(async () => {}),
    };
    const createLlmClient = vi.fn(() => llmClientMock);

    const assertPublicLlmUrl = vi.fn(async (rawUrl: string) => {
      if (rawUrl.includes('127.0.0.1') || rawUrl.startsWith('http://')) {
        throw new SsrfBlockedError('blocked private or insecure URL');
      }
      return new URL(rawUrl);
    });

    const onReloadFileChannels = vi.fn(async () => ({
      added: ['chan-new'],
      updated: ['chan-file-1'],
      removed: [],
      totalFileChannels: 2,
    }));

    const wizardConfig: OnboardingWizardConfig = {
      selfServeOnboardingEnabled: true,
      inviteCodeRequired: false,
      hasMasterKey,
      superAdminKookIds: [SUPER_ADMIN_ID],
      dynamicAllowDefaultPubgKey: false,
      dynamicAllowDefaultLlm: false,
      defaultPubgHttpProxy: 'http://127.0.0.1:7890',
      defaults: {
        pubgPlatform: 'steam',
        interactionMode: 'interactive',
        pubgRateLimitRpm: 10,
        pollIntervalSec: 120,
        pollSchedule: [],
        pollActiveIdleMinutes: 26,
        maxMatchAgeMinutes: 60,
        includeIbr: true,
        includeArcade: false,
        includeCustom: false,
        dailySummaryEnabled: true,
        timezone: 'Asia/Shanghai',
      },
      minPollIntervalSec: 30,
      ...options.config,
    };

    const opts: OnboardingWizardOptions = {
      db,
      restClient,
      channelStore,
      inviteCodeStore,
      channelManager,
      config: wizardConfig,
      createPubgClient,
      createLlmClient,
      assertPublicLlmUrl,
      onReloadFileChannels,
      nowMs,
      logger,
    };

    const wizard = new OnboardingWizard(opts);

    return {
      db,
      secretBox,
      channelStore,
      inviteCodeStore,
      logger,
      nowMs,
      advanceMs: (ms: number) => {
        currentMs += ms;
      },
      restClient,
      channelManager,
      pubgClientMock,
      createPubgClient,
      llmClientMock,
      createLlmClient,
      assertPublicLlmUrl,
      onReloadFileChannels,
      resetHealthError,
      resetCircuitBreaker,
      wizard,
      lastDmContent: () => restClient.sendDirectMessage.mock.calls.at(-1)?.[1] as string,
    };
  }

  describe('!pubg setup entry & concurrency lock', () => {
    it('rejects when disabled, file-managed, unauthorized, or capacity full (uniformly for super admin)', async () => {
      const disabled = createHarness({ config: { selfServeOnboardingEnabled: false } });
      await disabled.wizard.handleSetupCommand(makeSetupEvent());
      expect(disabled.restClient.sendChannelMessage).toHaveBeenCalledWith(
        CHANNEL_ID,
        expect.stringContaining('未开启'),
        { tempTargetId: OWNER_ID },
      );

      const fileManaged = createHarness({ fileManagedIds: [CHANNEL_ID] });
      await fileManaged.wizard.handleSetupCommand(makeSetupEvent());
      expect(fileManaged.restClient.sendChannelMessage).toHaveBeenCalledWith(
        CHANNEL_ID,
        expect.stringContaining('宿主机'),
        { tempTargetId: OWNER_ID },
      );

      const denied = createHarness();
      await denied.wizard.handleSetupCommand(makeSetupEvent({ author_id: MEMBER_ID, roles: [] }));
      expect(denied.restClient.sendChannelMessage).toHaveBeenCalledWith(
        CHANNEL_ID,
        expect.stringContaining('仅服务器主'),
        { tempTargetId: MEMBER_ID },
      );

      // MAX_ACTIVE_CHANNELS applies uniformly even to super admin
      const full = createHarness({ activeCount: 8, maxActive: 8 });
      await full.wizard.handleSetupCommand(makeSetupEvent({ author_id: SUPER_ADMIN_ID }));
      expect(full.restClient.sendChannelMessage).toHaveBeenCalledWith(
        CHANNEL_ID,
        expect.stringContaining('上限'),
        { tempTargetId: SUPER_ADMIN_ID },
      );
      expect(full.restClient.createUserChat).not.toHaveBeenCalled();
    });

    it('enforces concurrent channel mutex between two admins including during async DM creation', async () => {
      const h = createHarness();
      let resolveFirstChat!: (val: {
        chatCode: string;
        isFriend: boolean;
        isBlocked: boolean;
        isTargetBlocked: boolean;
      }) => void;
      h.restClient.createUserChat.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstChat = resolve;
          }),
      );

      const firstPromise = h.wizard.handleSetupCommand(makeSetupEvent({ author_id: OWNER_ID }));
      // Wait a microtask so first call acquires the lock before createUserChat resolves
      await Promise.resolve();
      await Promise.resolve();

      await h.wizard.handleSetupCommand(makeSetupEvent({ author_id: ADMIN_ID, roles: [10] }));
      expect(h.restClient.sendChannelMessage).toHaveBeenCalledWith(
        CHANNEL_ID,
        expect.stringContaining('另一位管理员'),
        { tempTargetId: ADMIN_ID },
      );

      resolveFirstChat({
        chatCode: `chat-${OWNER_ID}`,
        isFriend: false,
        isBlocked: false,
        isTargetBlocked: false,
      });
      await firstPromise;
      expect(h.wizard.isUserAwaitingKey(OWNER_ID)).toBe(true);
      expect(h.wizard.isUserAwaitingKey(ADMIN_ID)).toBe(false);
    });

    it('releases lock and sends temp DM guide when is_target_blocked is true or createUserChat throws', async () => {
      const h = createHarness();
      h.restClient.createUserChat
        .mockResolvedValueOnce({
          chatCode: 'chat-blocked',
          isFriend: false,
          isBlocked: false,
          isTargetBlocked: true,
        })
        .mockRejectedValueOnce(new Error('DM API failure'));

      await h.wizard.handleSetupCommand(makeSetupEvent({ author_id: OWNER_ID }));
      expect(h.restClient.sendChannelMessage).toHaveBeenLastCalledWith(
        CHANNEL_ID,
        expect.stringContaining('hi'),
        { tempTargetId: OWNER_ID },
      );

      await h.wizard.handleSetupCommand(makeSetupEvent({ author_id: ADMIN_ID, roles: [10] }));
      expect(h.restClient.sendChannelMessage).toHaveBeenLastCalledWith(
        CHANNEL_ID,
        expect.stringContaining('hi'),
        { tempTargetId: ADMIN_ID },
      );

      // Lock was released both times, so retry succeeds
      await h.wizard.handleSetupCommand(makeSetupEvent({ author_id: OWNER_ID }));
      expect(h.restClient.sendDirectMessage).toHaveBeenCalledTimes(1);
    });

    it('cleans up expired sessions and channel locks after 15-minute TTL', async () => {
      const h = createHarness();
      await h.wizard.handleSetupCommand(makeSetupEvent({ author_id: OWNER_ID }));
      expect(h.wizard.isUserAwaitingKey(OWNER_ID)).toBe(true);

      h.advanceMs(15 * 60_000 + 1);
      expect(h.wizard.cleanupExpiredSessions()).toBeGreaterThanOrEqual(1);
      expect(h.wizard.isUserAwaitingKey(OWNER_ID)).toBe(false);

      // Another admin can now acquire the channel lock
      await h.wizard.handleSetupCommand(makeSetupEvent({ author_id: ADMIN_ID, roles: [10] }));
      expect(h.wizard.isUserAwaitingKey(ADMIN_ID)).toBe(true);
    });
  });

  describe('self_joined_guild & w:pick re-verification', () => {
    it('sends owner welcome card with up to 8 text channels (4 per action-group) and never posts in default channel when blocked', async () => {
      const h = createHarness();
      await h.wizard.handleGuildJoined({
        channel_type: 'GROUP',
        type: 255,
        target_id: '',
        author_id: '1',
        content: '',
        msg_id: 'evt-join-1',
        msg_timestamp: 1_765_540_000_000,
        extra: { type: 'self_joined_guild', body: { guild_id: GUILD_ID } },
      });

      expect(h.restClient.createUserChat).toHaveBeenCalledWith(OWNER_ID);
      expect(h.restClient.sendDirectMessage).toHaveBeenCalledTimes(1);
      const [chatCode, rawCard, dmOpts] = h.restClient.sendDirectMessage.mock.calls[0]!;
      expect(chatCode).toBe(`chat-${OWNER_ID}`);
      expect(dmOpts).toEqual({ type: 10 });

      const cards = JSON.parse(rawCard as string) as Array<{
        modules: Array<{ type: string; elements?: Array<{ value?: string }> }>;
      }>;
      const actionGroups = cards[0]!.modules.filter((m) => m.type === 'action-group');
      expect(actionGroups).toHaveLength(2);
      expect(actionGroups[0]!.elements).toHaveLength(4);
      expect(actionGroups[1]!.elements).toHaveLength(4);
      expect(actionGroups[0]!.elements![0]!.value).toBe(`w:pick:${GUILD_ID}:text-1`);
      expect(rawCard as string).toContain('!pubg setup');

      // When owner blocks DM, log quietly and NEVER post to default channel
      const blocked = createHarness();
      blocked.restClient.createUserChat.mockResolvedValueOnce({
        chatCode: 'chat-x',
        isFriend: false,
        isBlocked: false,
        isTargetBlocked: true,
      });
      await blocked.wizard.handleGuildJoined({
        channel_type: 'GROUP',
        type: 255,
        target_id: '',
        author_id: '1',
        content: '',
        msg_id: 'evt-join-2',
        msg_timestamp: 1_765_540_000_000,
        extra: { type: 'self_joined_guild', body: { guild_id: GUILD_ID } },
      });
      expect(blocked.restClient.sendDirectMessage).not.toHaveBeenCalled();
      expect(blocked.restClient.sendChannelMessage).not.toHaveBeenCalled();
    });

    it('re-verifies all 5 checks on w:pick using extra.body.user_id (never event.author_id)', async () => {
      // 1. Guild mismatch / non-text channel
      const h1 = createHarness();
      h1.restClient.getChannelView.mockResolvedValueOnce({
        id: 'voice-1',
        guildId: GUILD_ID,
        name: '语音频道',
        type: 2,
        permissionOverwrites: [],
        permissionUsers: [],
      });
      await h1.wizard.handleButtonClick(
        makeButtonClickEvent(OWNER_ID, `w:pick:${GUILD_ID}:voice-1`, OWNER_ID),
      );
      expect(h1.wizard.isUserAwaitingKey(OWNER_ID)).toBe(false);

      // 2. Spoofed event.author_id = OWNER_ID while real clicker extra.body.user_id = MEMBER_ID -> denied
      const h2 = createHarness();
      await h2.wizard.handleButtonClick(
        makeButtonClickEvent(MEMBER_ID, `w:pick:${GUILD_ID}:${CHANNEL_ID}`, OWNER_ID),
      );
      expect(h2.wizard.isUserAwaitingKey(MEMBER_ID)).toBe(false);
      expect(h2.wizard.isUserAwaitingKey(OWNER_ID)).toBe(false);

      // 3. File-managed channel rejected
      const h3 = createHarness({ fileManagedIds: [CHANNEL_ID] });
      await h3.wizard.handleButtonClick(
        makeButtonClickEvent(OWNER_ID, `w:pick:${GUILD_ID}:${CHANNEL_ID}`),
      );
      expect(h3.wizard.isUserAwaitingKey(OWNER_ID)).toBe(false);

      // 4. Already registered channel rejected
      const h4 = createHarness();
      h4.channelStore.insertChannel({
        channelId: CHANNEL_ID,
        guildId: GUILD_ID,
        ownerKookId: OWNER_ID,
        useDefaultPubgKey: true,
      });
      await h4.wizard.handleButtonClick(
        makeButtonClickEvent(OWNER_ID, `w:pick:${GUILD_ID}:${CHANNEL_ID}`),
      );
      expect(h4.wizard.isUserAwaitingKey(OWNER_ID)).toBe(false);

      // 5. Capacity cap rejected
      const h5 = createHarness({ activeCount: 8, maxActive: 8 });
      await h5.wizard.handleButtonClick(
        makeButtonClickEvent(OWNER_ID, `w:pick:${GUILD_ID}:${CHANNEL_ID}`),
      );
      expect(h5.wizard.isUserAwaitingKey(OWNER_ID)).toBe(false);

      // Happy path: all 5 checks pass
      const hOk = createHarness();
      await hOk.wizard.handleButtonClick(
        makeButtonClickEvent(OWNER_ID, `w:pick:${GUILD_ID}:${CHANNEL_ID}`, '1'),
      );
      expect(hOk.wizard.isUserAwaitingKey(OWNER_ID)).toBe(true);
    });
  });

  describe('4/5-step DM wizard flow, replay rejection & invite race', () => {
    it('completes full 4-step custom PUBG + custom LLM flow with probes, SSRF block, delete reminders, encryption, baseline, and masked summary', async () => {
      const h = createHarness();
      await h.wizard.handleSetupCommand(makeSetupEvent({ author_id: OWNER_ID }));

      const s1Buttons = extractButtonValues(h.lastDmContent());
      const sid8 = s1Buttons[0]!.split(':')[1]!;

      // Reject replay click for wrong step / wrong sid8 / wrong user
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid8}:s2:steam`));
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:deadbeef:s1:cancel`));
      await h.wizard.handleButtonClick(makeButtonClickEvent(MEMBER_ID, `w:${sid8}:s1:cancel`));
      expect(h.wizard.isUserAwaitingKey(OWNER_ID)).toBe(true);

      // Step 1: 401 rejected (no raw key echo), then 404 accepted with host proxy inherited
      h.pubgClientMock.verifyApiKey
        .mockResolvedValueOnce({ ok: false, status: 401, error: `Invalid ${TEST_PUBG_KEY}` })
        .mockResolvedValueOnce({ ok: true, status: 404, rateLimitRpm: 20 });

      await h.wizard.handleDirectMessage(makeDmEvent(OWNER_ID, TEST_PUBG_KEY));
      expect(h.lastDmContent()).not.toContain(TEST_PUBG_KEY);
      expect(h.wizard.isUserAwaitingKey(OWNER_ID)).toBe(true);

      await h.wizard.handleDirectMessage(makeDmEvent(OWNER_ID, TEST_PUBG_KEY));
      expect(h.createPubgClient).toHaveBeenCalledWith({
        apiKey: TEST_PUBG_KEY,
        proxyUrl: 'http://127.0.0.1:7890',
      });
      // Manual delete warning sent and key never echoed
      const allDmsAfterPubg = h.restClient.sendDirectMessage.mock.calls
        .map((c) => c[1] as string)
        .join('\n');
      expect(allDmsAfterPubg).toContain('手动删除');
      expect(allDmsAfterPubg).not.toContain(TEST_PUBG_KEY);
      expect(h.wizard.isUserAwaitingKey(OWNER_ID)).toBe(false);

      // Step 2: choose kakao, resolve players (priority: interactive)
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid8}:s2:kakao`));
      await h.wizard.handleDirectMessage(makeDmEvent(OWNER_ID, 'Alice, Bob'));
      expect(h.pubgClientMock.fetchPlayersByNames).toHaveBeenCalledWith(
        'kakao',
        ['Alice', 'Bob'],
        { priority: 'interactive' },
      );

      // Step 3 (sz): pick small channel (<= 10) -> enables dailySummaryEnabled by default
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid8}:sz:small`));

      // Not persisted yet before final commit
      expect(h.channelStore.findByChannelId(CHANNEL_ID)).toBeNull();

      // Step 4 (s3): reject too-small custom interval, then pick smart schedule
      await h.wizard.handleDirectMessage(makeDmEvent(OWNER_ID, '10'));
      expect(h.lastDmContent()).toContain('30');
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid8}:s3:smart`));

      // Step 4: custom LLM -> SSRF blocked on 127.0.0.1 -> valid https -> key -> model -> probe -> roast
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid8}:s4:custom`));
      await h.wizard.handleDirectMessage(makeDmEvent(OWNER_ID, 'http://127.0.0.1:11434/v1'));
      expect(h.lastDmContent()).toContain('安全拦截');

      await h.wizard.handleDirectMessage(makeDmEvent(OWNER_ID, 'https://relay.example.com/v1'));
      expect(h.wizard.isUserAwaitingKey(OWNER_ID)).toBe(true);

      await h.wizard.handleDirectMessage(makeDmEvent(OWNER_ID, TEST_LLM_KEY));
      expect(h.wizard.isUserAwaitingKey(OWNER_ID)).toBe(false);

      await h.wizard.handleDirectMessage(makeDmEvent(OWNER_ID, 'gpt-4o-mini'));
      expect(h.createLlmClient).toHaveBeenCalledWith(
        expect.objectContaining({
          baseUrl: 'https://relay.example.com/v1',
          apiKey: TEST_LLM_KEY,
          model: 'gpt-4o-mini',
          allowPrivateUrl: false,
        }),
      );
      // Dynamic LLM client must NOT receive httpProxy
      expect(h.createLlmClient.mock.calls[0]![0]).not.toHaveProperty('httpProxy');
      expect(h.llmClientMock.probeConnection).toHaveBeenCalledWith(10_000);

      // Check manual-delete reminder for LLM key
      const dmCallsBeforeStyle = h.restClient.sendDirectMessage.mock.calls
        .map((c) => c[1] as string)
        .join('\n');
      expect(dmCallsBeforeStyle).toContain('含 LLM Key');
      expect(dmCallsBeforeStyle).not.toContain(TEST_LLM_KEY);

      // Select style 'roast' -> COMMIT_AND_ACTIVATE!
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid8}:s4s:roast`));

      const rawRow = h.db
        .prepare('SELECT pubg_api_key_enc, llm_api_key_enc, owner_kook_id FROM channels WHERE channel_id = ?')
        .get(CHANNEL_ID) as { pubg_api_key_enc: string; llm_api_key_enc: string; owner_kook_id: string };
      expect(rawRow.pubg_api_key_enc.startsWith('enc:v1:')).toBe(true);
      expect(rawRow.llm_api_key_enc.startsWith('enc:v1:')).toBe(true);
      expect(rawRow.owner_kook_id).toBe(OWNER_ID);

      const stored = h.channelStore.findByChannelId(CHANNEL_ID)!;
      expect(stored.pubgPlatform).toBe('kakao');
      expect(stored.pubgApiKey).toBe(TEST_PUBG_KEY);
      expect(stored.pubgRateLimitRpm).toBe(20);
      expect(stored.pollSchedule).toEqual(DEFAULT_SMART_POLL_SCHEDULE);
      expect(stored.adviceMode).toBe('llm');
      expect(stored.llmModel).toBe('gpt-4o-mini');
      expect(stored.llmStyle).toBe('roast');
      expect(stored.allowPrivateLlmUrl).toBe(false);
      expect(stored.llmExtraPrompt).toBeNull();
      expect(stored.sizeTier).toBe('small');
      expect(stored.dailySummaryEnabled).toBe(true);
      expect(stored.adminKookIds).toEqual([OWNER_ID]);

      // Players inserted & historical matches baselined
      const rosterStore = new RosterStore(h.db, CHANNEL_ID);
      const matchStore = new MatchStore(h.db, CHANNEL_ID);
      expect(rosterStore.listActive()).toHaveLength(2);
      expect(matchStore.isMatchFullyDone('m-alice-1')).toBe(true);
      expect(matchStore.isMatchFullyDone('m-bob-2')).toBe(true);

      // Runtime hot-activated & masked summary sent & ready notice posted to target channel
      expect(h.channelManager.upsertDynamicChannel).toHaveBeenCalledTimes(1);
      const summaryDm = h.lastDmContent();
      expect(summaryDm).toContain(fingerprintSecret(TEST_PUBG_KEY));
      expect(summaryDm).not.toContain(TEST_PUBG_KEY);
      expect(summaryDm).not.toContain(TEST_LLM_KEY);
      expect(h.restClient.sendChannelMessage).toHaveBeenLastCalledWith(
        CHANNEL_ID,
        expect.stringContaining('已就绪'),
      );
    });

    it('supports default PUBG Key & default LLM reuse without CONFIG_MASTER_KEY, and aborts custom key when master key is absent', async () => {
      const h = createHarness({
        hasMasterKey: false,
        config: {
          dynamicAllowDefaultPubgKey: true,
          dynamicAllowDefaultLlm: true,
          defaultPubgApiKey: TEST_PUBG_KEY,
          defaultLlm: {
            baseUrl: 'https://relay.example.com/v1',
            apiKey: TEST_LLM_KEY,
            model: 'gpt-4o-mini',
          },
        },
      });

      await h.wizard.handleSetupCommand(makeSetupEvent({ author_id: OWNER_ID }));
      const sid8 = extractButtonValues(h.lastDmContent())[0]!.split(':')[1]!;

      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid8}:s1:default`));
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid8}:s2:skip`));
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid8}:sz:small`));
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid8}:s3:120`));
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid8}:s4:default`));

      const saved = h.channelStore.findByChannelId(CHANNEL_ID)!;
      expect(saved.useDefaultPubgKey).toBe(true);
      expect(saved.pubgApiKey).toBeNull();
      expect(saved.pollSchedule).toEqual([]);
      expect(saved.pollScheduleRawJson).toBe('{}');
      expect(saved.useDefaultLlm).toBe(true);
      expect(saved.adviceMode).toBe('llm');

      // Custom key without CONFIG_MASTER_KEY aborts cleanly & releases lock
      const noMaster = createHarness({ hasMasterKey: false });
      await noMaster.wizard.handleSetupCommand(makeSetupEvent({ author_id: OWNER_ID }));
      await noMaster.wizard.handleDirectMessage(makeDmEvent(OWNER_ID, TEST_PUBG_KEY));
      expect(noMaster.lastDmContent()).toContain('CONFIG_MASTER_KEY');
      expect(noMaster.lastDmContent()).not.toContain(TEST_PUBG_KEY);
      expect(noMaster.wizard.isUserAwaitingKey(OWNER_ID)).toBe(false);
    });

    it('preserves Step 1-4 state on invite code race during commit and succeeds with a new valid code without wasting prior code', async () => {
      const h = createHarness({ config: { inviteCodeRequired: true } });
      const code1 = h.inviteCodeStore.createCode({
        maxUses: 1,
        tier: 'byok_standard',
        createdBy: SUPER_ADMIN_ID,
      });
      const code2 = h.inviteCodeStore.createCode({
        maxUses: 1,
        tier: 'byok_standard',
        createdBy: SUPER_ADMIN_ID,
      });

      await h.wizard.handleSetupCommand(makeSetupEvent({ author_id: OWNER_ID }));
      const sid8 = extractButtonValues(h.lastDmContent())[0]!.split(':')[1]!;

      // Step 0: pre-check code1 (must NOT consume yet)
      await h.wizard.handleDirectMessage(makeDmEvent(OWNER_ID, `  ${code1.code.toLowerCase()}  `));
      expect(h.inviteCodeStore.listCodes().find((c) => c.code === code1.code)?.usedCount).toBe(0);

      // Step 1-4
      await h.wizard.handleDirectMessage(makeDmEvent(OWNER_ID, TEST_PUBG_KEY));
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid8}:s2:kakao`));
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid8}:s2:skip`));
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid8}:sz:small`));
      await h.wizard.handleDirectMessage(makeDmEvent(OWNER_ID, '240'));

      // Simulate concurrent race exhausting code1 right before Step 4 commit!
      expect(h.inviteCodeStore.consumeCodeAtomically(code1.code)).toBe(true);

      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid8}:s4:rules`));

      // Rolled back cleanly, Step 1-4 preserved, rewound to Step 0
      expect(h.channelStore.findByChannelId(CHANNEL_ID)).toBeNull();
      expect(h.lastDmContent()).toContain('步骤 1–4');

      // Supply fresh code2 -> commits IMMEDIATELY using preserved Step 1-4 config!
      await h.wizard.handleDirectMessage(makeDmEvent(OWNER_ID, code2.code));
      const saved = h.channelStore.findByChannelId(CHANNEL_ID)!;
      expect(saved.pubgPlatform).toBe('kakao');
      expect(saved.pollIntervalSec).toBe(240);
      expect(saved.pollScheduleRawJson).toBe('{}');
      expect(saved.inviteCodeUsed).toBe(code2.code);
      expect(h.inviteCodeStore.listCodes().find((c) => c.code === code2.code)?.usedCount).toBe(1);
    });

    it('rolls back invite code consumption when insertChannel hits ChannelAlreadyExistsError', async () => {
      const h = createHarness({ config: { inviteCodeRequired: true } });
      const code = h.inviteCodeStore.createCode({ maxUses: 1, createdBy: SUPER_ADMIN_ID });

      await h.wizard.handleSetupCommand(makeSetupEvent({ author_id: OWNER_ID }));
      const sid8 = extractButtonValues(h.lastDmContent())[0]!.split(':')[1]!;

      await h.wizard.handleDirectMessage(makeDmEvent(OWNER_ID, code.code));
      await h.wizard.handleDirectMessage(makeDmEvent(OWNER_ID, TEST_PUBG_KEY));
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid8}:s2:skip`));
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid8}:sz:small`));
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid8}:s3:120`));

      // Another actor inserts the channel right before commit
      h.channelStore.insertChannel({
        channelId: CHANNEL_ID,
        guildId: GUILD_ID,
        ownerKookId: ADMIN_ID,
        useDefaultPubgKey: true,
      });

      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid8}:s4:off`));
      expect(h.inviteCodeStore.listCodes().find((c) => c.code === code.code)?.usedCount).toBe(0);
      expect(h.lastDmContent()).toContain('未被扣减');
    });
  });

  describe('!pubg config governance, disable vs 2-step delete', () => {
    function seedDynamicChannel(h: WizardHarness): DynamicChannelRecord {
      const record = h.channelStore.insertChannel({
        channelId: CHANNEL_ID,
        guildId: GUILD_ID,
        channelName: '开黑频道',
        ownerKookId: OWNER_ID,
        adminKookIds: [OWNER_ID, OTHER_ADMIN_ID],
        pubgApiKey: TEST_PUBG_KEY,
        adviceMode: 'rules',
      });
      new RosterStore(h.db, CHANNEL_ID).upsertPlayer({ accountId: 'acc-1', pubgName: 'Alice' });
      new MatchStore(h.db, CHANNEL_ID).markPushed('m-1', 'r-1');
      new LlmSettingsStore(h.db, CHANNEL_ID).setStyleOverride('roast');
      new DailyStatsStore(h.db, CHANNEL_ID).recordMatchPlayerStats([
        {
          matchId: 'm-1',
          accountId: 'acc-1',
          gamingDate: '2026-12-24',
          pubgName: 'Alice',
          displayName: '阿丽',
          rosterId: 'r-1',
          rank: 1,
          totalTeams: 25,
          won: true,
          mapZh: '艾伦格',
          modeLabel: '四排',
          startedAtMs: 1_000,
          finishedAtMs: 2_000,
          durationSec: 1200,
          kills: 5,
          assists: 1,
          deaths: 0,
          dbnos: 4,
          damageDealt: 600,
          revives: 1,
          survivalTimeSec: 1200,
          headshotKills: 2,
          longestKill: 150,
          heals: 3,
          boosts: 4,
          healAmount: 180,
          throwablePickups: 2,
          throwablesUsed: 1,
          throwableDamage: 50,
          throwableKills: 0,
          friendlyFireDamage: 0,
          diedOutsideSafeZone: false,
          selfKilled: false,
          telemetryDegraded: false,
        },
      ]);
      return record;
    }

    it('rejects file-managed channels, splits routine vs high-risk permissions, and protects owner/empty admins', async () => {
      const h = createHarness({ fileManagedIds: ['chan-file-1'] });
      seedDynamicChannel(h);

      await h.wizard.handleDirectMessage(makeDmEvent(OWNER_ID, '!pubg config chan-file-1'));
      expect(h.lastDmContent()).toContain('宿主机');

      // Co-admin can open menu, sees no high-risk buttons, and cannot force high-risk action
      await h.wizard.handleDirectMessage(makeDmEvent(OTHER_ADMIN_ID, `!pubg config ${CHANNEL_ID}`));
      const coAdminButtons = extractButtonValues(h.lastDmContent());
      const coSid = coAdminButtons[0]!.split(':')[1]!;
      expect(coAdminButtons.some((v) => v.endsWith(':admins') || v.endsWith(':del'))).toBe(false);

      await h.wizard.handleButtonClick(makeButtonClickEvent(OTHER_ADMIN_ID, `w:${coSid}:cm:del`));
      expect(h.lastDmContent()).toContain('权限不足');
      expect(h.channelStore.findByChannelId(CHANNEL_ID)).not.toBeNull();

      // Co-admin CAN perform routine update (change poll policy)
      await h.wizard.handleButtonClick(makeButtonClickEvent(OTHER_ADMIN_ID, `w:${coSid}:cm:poll`));
      await h.wizard.handleButtonClick(makeButtonClickEvent(OTHER_ADMIN_ID, `w:${coSid}:s3:300`));
      expect(h.channelStore.findByChannelId(CHANNEL_ID)?.pollIntervalSec).toBe(300);
      expect(h.channelManager.upsertDynamicChannel).toHaveBeenCalled();

      // Owner adds new admin, cannot remove owner
      await h.wizard.handleDirectMessage(makeDmEvent(OWNER_ID, `!pubg config ${CHANNEL_ID}`));
      const ownerSid = extractButtonValues(h.lastDmContent())[0]!.split(':')[1]!;
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${ownerSid}:cm:admins`));
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${ownerSid}:ca:add`));
      await h.wizard.handleDirectMessage(makeDmEvent(OWNER_ID, 'co-admin-3'));
      expect(h.channelStore.findByChannelId(CHANNEL_ID)?.adminKookIds).toContain('co-admin-3');

      await h.wizard.handleButtonClick(
        makeButtonClickEvent(OWNER_ID, `w:${ownerSid}:ca:rm:${OWNER_ID}`),
      );
      expect(h.lastDmContent()).toContain('禁止移出');
      expect(h.channelStore.findByChannelId(CHANNEL_ID)?.adminKookIds).toContain(OWNER_ID);
    });

    it('preserves 4 business tables on disable and cascades full purge on 2-step confirmed delete', async () => {
      const h = createHarness();
      seedDynamicChannel(h);

      // Disable preserves business tables
      await h.wizard.handleDirectMessage(makeDmEvent(OWNER_ID, `!pubg config ${CHANNEL_ID}`));
      const sid1 = extractButtonValues(h.lastDmContent())[0]!.split(':')[1]!;
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid1}:cm:disable`));
      expect(h.channelStore.findByChannelId(CHANNEL_ID)?.enabled).toBe(false);
      expect(h.channelManager.disableDynamicChannel).toHaveBeenCalledWith(CHANNEL_ID);
      expect(new RosterStore(h.db, CHANNEL_ID).listActive()).toHaveLength(1);
      expect(new MatchStore(h.db, CHANNEL_ID).getStats().pushedCount).toBe(1);

      // Delete requires 2-step confirmation
      await h.wizard.handleDirectMessage(makeDmEvent(OWNER_ID, `!pubg config ${CHANNEL_ID}`));
      const sid2 = extractButtonValues(h.lastDmContent())[0]!.split(':')[1]!;
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid2}:cm:del`));
      expect(h.channelStore.findByChannelId(CHANNEL_ID)).not.toBeNull();
      expect(h.lastDmContent()).toContain('确认永久删除');

      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid2}:cd:confirm`));
      expect(h.channelStore.findByChannelId(CHANNEL_ID)).toBeNull();
      expect(h.channelManager.removeDynamicChannel).toHaveBeenCalledWith(CHANNEL_ID);
      expect(new RosterStore(h.db, CHANNEL_ID).listActive()).toHaveLength(0);
      expect(new MatchStore(h.db, CHANNEL_ID).getStats().pushedCount).toBe(0);
      expect(new LlmSettingsStore(h.db, CHANNEL_ID).getStyleOverride()).toBeNull();
      expect(new DailyStatsStore(h.db, CHANNEL_ID).listByGamingDate('2026-12-24')).toHaveLength(0);
    });

    it('reverts enabled=false and notifies user when re-enabling returns null runtime from upsertDynamicChannel', async () => {
      const h = createHarness();
      seedDynamicChannel(h);
      h.channelStore.setEnabled(CHANNEL_ID, false);
      h.channelManager.upsertDynamicChannel.mockResolvedValueOnce(null);

      await h.wizard.handleDirectMessage(makeDmEvent(OWNER_ID, `!pubg config ${CHANNEL_ID}`));
      const sid = extractButtonValues(h.lastDmContent())[0]!.split(':')[1]!;
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid}:cm:enable`));

      expect(h.channelManager.upsertDynamicChannel).toHaveBeenCalledTimes(1);
      expect(h.channelStore.findByChannelId(CHANNEL_ID)?.enabled).toBe(false);
      expect(h.lastDmContent()).toContain('失败');
      expect(h.lastDmContent()).not.toContain('已重新启用');
    });

    it('always persists newly onboarded dynamic channels as interactive even when defaults.interactionMode is push_only', async () => {
      const h = createHarness({
        config: {
          defaults: {
            pubgPlatform: 'steam',
            interactionMode: 'push_only',
            pubgRateLimitRpm: 10,
            pollIntervalSec: 120,
            pollSchedule: [],
            pollActiveIdleMinutes: 26,
            maxMatchAgeMinutes: 60,
            includeIbr: true,
            includeArcade: false,
            includeCustom: false,
            dailySummaryEnabled: true,
            timezone: 'Asia/Shanghai',
          },
        },
      });

      await h.wizard.handleSetupCommand(makeSetupEvent({ author_id: OWNER_ID }));
      const sid8 = extractButtonValues(h.lastDmContent())[0]!.split(':')[1]!;
      await h.wizard.handleDirectMessage(makeDmEvent(OWNER_ID, TEST_PUBG_KEY));
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid8}:s2:skip`));
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid8}:sz:small`));
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid8}:s3:120`));
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid8}:s4:rules`));

      expect(h.channelStore.findByChannelId(CHANNEL_ID)?.interactionMode).toBe('interactive');
    });
  });

  describe('super-admin !pubg admin commands', () => {
    it('rejects non-super-admins and handles invite create/list/revoke, channels, and reload', async () => {
      const h = createHarness();

      await h.wizard.handleAdminCommand(makeDmEvent(MEMBER_ID, '!pubg admin channels'));
      expect(h.lastDmContent()).toContain('权限不足');
      expect(h.channelManager.getGlobalHealthSummary).not.toHaveBeenCalled();

      await h.wizard.handleAdminCommand(
        makeDmEvent(SUPER_ADMIN_ID, '!pubg admin invite create 3 24 VIP好友群'),
      );
      const createMsg = h.lastDmContent();
      const codeMatch = /(PUBG-[A-Z2-9]{4}-[A-Z2-9]{4})/.exec(createMsg);
      expect(codeMatch).not.toBeNull();
      const code = codeMatch![1]!;
      expect(createMsg).toContain('0/3');
      expect(createMsg).toContain('VIP好友群');

      await h.wizard.handleAdminCommand(makeDmEvent(SUPER_ADMIN_ID, '!pubg admin invite list'));
      expect(h.lastDmContent()).toContain(code);
      expect(h.lastDmContent()).toContain('有效');

      await h.wizard.handleAdminCommand(
        makeDmEvent(SUPER_ADMIN_ID, `!pubg admin invite revoke ${code.toLowerCase()}`),
      );
      expect(h.lastDmContent()).toContain('已吊销');
      expect(h.inviteCodeStore.validateCode(code).valid).toBe(false);

      await h.wizard.handleAdminCommand(makeDmEvent(SUPER_ADMIN_ID, '!pubg admin channels'));
      expect(h.lastDmContent()).toContain('活跃 2 / 8');
      expect(h.lastDmContent()).toContain('fp:aabbccddeeff');
      expect(h.lastDmContent()).toContain('chan-dyn-1');

      await h.wizard.handleAdminCommand(makeDmEvent(SUPER_ADMIN_ID, '!pubg admin reload'));
      expect(h.onReloadFileChannels).toHaveBeenCalledTimes(1);
      expect(h.lastDmContent()).toContain('chan-new');
    });
  });

  describe('RF-3 & RF-6: sizeTier linkage, bound_guild_id redemption, shared_trial boundaries & !pubg claim', () => {
    it('maps numeric input on sz step to small/large, sets default dailySummaryEnabled=false for large, and never overwrites dailySummaryEnabled or auto_watch when changing sizeTier in !pubg config', async () => {
      const h = createHarness();
      await h.wizard.handleSetupCommand(makeSetupEvent({ author_id: OWNER_ID }));
      const sid8 = extractButtonValues(h.lastDmContent())[0]!.split(':')[1]!;

      await h.wizard.handleDirectMessage(makeDmEvent(OWNER_ID, TEST_PUBG_KEY));
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid8}:s2:skip`));
      // Numeric input 25 > 10 -> maps to 'large' with dailySummaryEnabled=false
      await h.wizard.handleDirectMessage(makeDmEvent(OWNER_ID, '25'));
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid8}:s3:120`));
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid8}:s4:rules`));

      const created = h.channelStore.findByChannelId(CHANNEL_ID)!;
      expect(created.sizeTier).toBe('large');
      expect(created.dailySummaryEnabled).toBe(false);

      // Seed an existing player with autoWatch=true and manually enable dailySummaryEnabled=true
      h.channelStore.updateChannel(CHANNEL_ID, { dailySummaryEnabled: true });
      const roster = new RosterStore(h.db, CHANNEL_ID);
      roster.upsertPlayer({ accountId: 'acc-keep', pubgName: 'KeepMe', autoWatch: true });

      // Modify sizeTier via !pubg config -> MUST NOT overwrite dailySummaryEnabled or auto_watch!
      await h.wizard.handleDirectMessage(makeDmEvent(OWNER_ID, `!pubg config ${CHANNEL_ID}`));
      const cfgSid = extractButtonValues(h.lastDmContent())[0]!.split(':')[1]!;
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${cfgSid}:cm:size`));
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${cfgSid}:sz:small`));
      expect(h.channelStore.findByChannelId(CHANNEL_ID)?.sizeTier).toBe('small');
      expect(h.channelStore.findByChannelId(CHANNEL_ID)?.dailySummaryEnabled).toBe(true);
      expect(roster.findByAccountId('acc-keep')?.autoWatch).toBe(true);
      expect(h.lastDmContent()).toContain('保持原状');

      // Explicit button opt-in changes dailySummaryEnabled
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${cfgSid}:sd:daily_off`));
      expect(h.channelStore.findByChannelId(CHANNEL_ID)?.dailySummaryEnabled).toBe(false);
    });

    it('rejects invite code bound to another guild and enforces shared_trial boundaries (poll>=300, maxAutoWatch<=10, rules default, shared pool, allowPrivateLlmUrl=false, llmExtraPrompt=null)', async () => {
      const h = createHarness({
        hasMasterKey: false,
        config: {
          inviteCodeRequired: true,
          sharedPubgPoolAvailable: true,
          dynamicAllowDefaultLlm: true,
          defaultLlm: {
            baseUrl: 'https://relay.example.com/v1',
            apiKey: TEST_LLM_KEY,
            model: 'gpt-4o-mini',
          },
        },
      });
      const wrongGuildCode = h.inviteCodeStore.createCode({
        tier: 'shared_trial',
        boundGuildId: 'other-guild',
        createdBy: SUPER_ADMIN_ID,
      });
      const rightGuildCode = h.inviteCodeStore.createCode({
        tier: 'shared_trial',
        boundGuildId: GUILD_ID,
        createdBy: SUPER_ADMIN_ID,
      });

      await h.wizard.handleSetupCommand(makeSetupEvent({ author_id: OWNER_ID }));
      const sid8 = extractButtonValues(h.lastDmContent())[0]!.split(':')[1]!;

      // Reject mismatched bound_guild_id
      await h.wizard.handleDirectMessage(makeDmEvent(OWNER_ID, wrongGuildCode.code));
      expect(h.lastDmContent()).toContain('其他服务器');

      // Accept matching bound_guild_id code -> inherits shared_trial
      await h.wizard.handleDirectMessage(makeDmEvent(OWNER_ID, rightGuildCode.code));
      const s1Buttons = extractButtonValues(h.lastDmContent());
      expect(s1Buttons.some((v) => v.endsWith(':s1:shared_pool'))).toBe(true);
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid8}:s1:shared_pool`));
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid8}:s2:skip`));
      await h.wizard.handleDirectMessage(makeDmEvent(OWNER_ID, '8')); // <= 10 -> small

      // Poll step must NOT offer 120s and must reject custom < 300s
      const s3Buttons = extractButtonValues(h.lastDmContent());
      expect(s3Buttons.some((v) => v.endsWith(':s3:120'))).toBe(false);
      await h.wizard.handleDirectMessage(makeDmEvent(OWNER_ID, '120'));
      expect(h.lastDmContent()).toContain('300');
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid8}:s3:300`));

      // LLM step for shared_trial must NOT offer host default LLM
      const s4Buttons = extractButtonValues(h.lastDmContent());
      expect(s4Buttons.some((v) => v.endsWith(':s4:default'))).toBe(false);
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${sid8}:s4:rules`));

      const saved = h.channelStore.findByChannelId(CHANNEL_ID)!;
      expect(saved.tier).toBe('shared_trial');
      expect(saved.useSharedPubgPool).toBe(true);
      expect(saved.useDefaultPubgKey).toBe(false);
      expect(saved.pollIntervalSec).toBe(300);
      expect(saved.maxAutoWatch).toBeLessThanOrEqual(10);
      expect(saved.adviceMode).toBe('rules');
      expect(saved.useDefaultLlm).toBe(false);
      expect(saved.allowPrivateLlmUrl).toBe(false);
      expect(saved.llmExtraPrompt).toBeNull();
      expect(h.inviteCodeStore.getCode(rightGuildCode.code)?.usedCount).toBe(1);
    });

    it('routes DM !pubg claim <guild_id> through handleClaimDm / guildLifecycleService', async () => {
      const h = createHarness();
      const handleClaimDm = vi.fn(async (uid: string, gid: string) => ({
        ok: true,
        message: `issued for ${uid} / ${gid}`,
      }));
      const wizardWithClaim = new OnboardingWizard({
        db: h.db,
        restClient: h.restClient,
        channelStore: h.channelStore,
        inviteCodeStore: h.inviteCodeStore,
        channelManager: h.channelManager,
        config: {
          selfServeOnboardingEnabled: true,
          inviteCodeRequired: true,
          hasMasterKey: true,
          superAdminKookIds: [SUPER_ADMIN_ID],
          dynamicAllowDefaultPubgKey: false,
          dynamicAllowDefaultLlm: false,
          defaults: {
            pubgPlatform: 'steam',
            interactionMode: 'interactive',
            pubgRateLimitRpm: 10,
            pollIntervalSec: 120,
            pollSchedule: [],
            pollActiveIdleMinutes: 26,
            maxMatchAgeMinutes: 60,
            includeIbr: true,
            includeArcade: false,
            includeCustom: false,
            dailySummaryEnabled: true,
            timezone: 'Asia/Shanghai',
          },
          minPollIntervalSec: 30,
        },
        handleClaimDm,
        nowMs: h.nowMs,
        logger: h.logger,
      });

      await wizardWithClaim.handleDirectMessage(makeDmEvent(OWNER_ID, '!pubg claim guild-777', 'dm-claim'));
      expect(handleClaimDm).toHaveBeenCalledWith(OWNER_ID, 'guild-777');
      expect(h.restClient.sendDirectMessage).toHaveBeenCalledWith(
        'dm-claim',
        'issued for user-owner / guild-777',
        { type: 9 },
      );
    });

    it('hydrates existing shared_trial/large record on !pubg setup update, cleanly switches from shared pool to BYOK key, and honors dynamic isInviteCodeRequired callback', async () => {
      const h = createHarness({
        config: { sharedPubgPoolAvailable: true },
      });
      h.channelStore.insertChannel({
        channelId: CHANNEL_ID,
        guildId: GUILD_ID,
        channelName: '体验大群',
        ownerKookId: OWNER_ID,
        adminKookIds: [OWNER_ID],
        tier: 'shared_trial',
        sizeTier: 'large',
        dailySummaryEnabled: false,
        useSharedPubgPool: true,
        sharedPubgKeyId: 'sk-pool-1',
        useDefaultPubgKey: false,
        pubgApiKey: null,
        pollIntervalSec: 300,
      });

      // Open update menu via !pubg setup (not !pubg config) to verify hydration
      await h.wizard.handleSetupCommand(makeSetupEvent({ author_id: OWNER_ID }));
      const cmSid = extractButtonValues(h.lastDmContent())[0]!.split(':')[1]!;

      // Switch PUBG key step -> must show shared_pool button for hydrated shared_trial channel
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${cmSid}:cm:pubg`));
      const s1Buttons = extractButtonValues(h.lastDmContent());
      expect(s1Buttons.some((v) => v.endsWith(':s1:shared_pool'))).toBe(true);

      // Provide a BYOK PUBG key -> must clear useSharedPubgPool & sharedPubgKeyId without throwing
      await h.wizard.handleDirectMessage(makeDmEvent(OWNER_ID, TEST_PUBG_KEY));
      const updated = h.channelStore.findByChannelId(CHANNEL_ID)!;
      expect(updated.useSharedPubgPool).toBe(false);
      expect(updated.sharedPubgKeyId).toBeNull();
      expect(updated.pubgApiKey).toBe(TEST_PUBG_KEY);

      // Re-open !pubg setup and open size step -> must reflect hydrated 'large'
      await h.wizard.handleSetupCommand(makeSetupEvent({ author_id: OWNER_ID }));
      const cmSid2 = extractButtonValues(h.lastDmContent())[0]!.split(':')[1]!;
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${cmSid2}:cm:size`));
      expect(h.lastDmContent()).toContain('large');
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${cmSid2}:sz:cancel`));

      // Poll step via !pubg setup must hydrate shared_trial (hide 120s button)
      await h.wizard.handleSetupCommand(makeSetupEvent({ author_id: OWNER_ID }));
      const cmSid3 = extractButtonValues(h.lastDmContent())[0]!.split(':')[1]!;
      await h.wizard.handleButtonClick(makeButtonClickEvent(OWNER_ID, `w:${cmSid3}:cm:poll`));
      expect(extractButtonValues(h.lastDmContent()).some((v) => v.endsWith(':s3:120'))).toBe(false);

      // Dynamic isInviteCodeRequired overrides static config.inviteCodeRequired
      let requiredFlag = false;
      const dynH = createHarness({ config: { inviteCodeRequired: true } });
      const dynWizard = new OnboardingWizard({
        db: dynH.db,
        restClient: dynH.restClient,
        channelStore: dynH.channelStore,
        inviteCodeStore: dynH.inviteCodeStore,
        channelManager: dynH.channelManager,
        config: {
          selfServeOnboardingEnabled: true,
          inviteCodeRequired: true,
          hasMasterKey: true,
          superAdminKookIds: [SUPER_ADMIN_ID],
          dynamicAllowDefaultPubgKey: false,
          dynamicAllowDefaultLlm: false,
          defaults: {
            pubgPlatform: 'steam',
            interactionMode: 'interactive',
            pubgRateLimitRpm: 10,
            pollIntervalSec: 120,
            pollSchedule: [],
            pollActiveIdleMinutes: 26,
            maxMatchAgeMinutes: 60,
            includeIbr: true,
            includeArcade: false,
            includeCustom: false,
            dailySummaryEnabled: true,
            timezone: 'Asia/Shanghai',
          },
          minPollIntervalSec: 30,
        },
        isInviteCodeRequired: () => requiredFlag,
        nowMs: dynH.nowMs,
        logger: dynH.logger,
      });

      // Flag=false skips step s0 straight to s1
      await dynWizard.handleSetupCommand(makeSetupEvent({ author_id: OWNER_ID }));
      expect(extractButtonValues(dynH.lastDmContent())[0]).toContain(':s1:');

      // Flag toggled to true requires step s0
      requiredFlag = true;
      await dynWizard.handleSetupCommand(makeSetupEvent({ author_id: OWNER_ID }));
      expect(extractButtonValues(dynH.lastDmContent())[0]).toContain(':s0:');
    });
  });
});
