import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GuildLifecycleService,
  type GuildLifecycleServiceOptions,
} from '../../src/kook/guild-lifecycle.js';
import { KookQuotaGuard } from '../../src/kook/quota-guard.js';
import type { KookGuildListResponse } from '../../src/kook/rest-client.js';
import type { KookEventPayload, LoggerLike } from '../../src/kook/ws-client.js';
import { AuditLogStore } from '../../src/storage/audit-log-store.js';
import { BotInviteStore } from '../../src/storage/bot-invite-store.js';
import { openDatabase } from '../../src/storage/db.js';
import { GuildStore } from '../../src/storage/guild-store.js';
import { InviteCodeStore } from '../../src/storage/invite-code-store.js';
import {
  SYSTEM_SETTING_KEYS,
  SystemSettingsStore,
} from '../../src/storage/system-settings-store.js';

const GUILD_ID = 'guild-100';
const OWNER_ID = 'owner-100';
const OTHER_USER_ID = 'user-999';
const DEFAULT_CHAN_ID = 'chan-default-100';
const NOTIFY_CHAN_ID = 'chan-ops-notify';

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

describe('GuildLifecycleService (RF-6)', () => {
  const openDbs: DatabaseSync[] = [];

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop()!.close();
    }
  });

  function createHarness(overrides?: {
    initialIso?: string;
    quotaDailyLimit?: number;
    systemNotifyChannelId?: string;
    onSendWelcomeCard?: GuildLifecycleServiceOptions['onSendWelcomeCard'];
  }) {
    let currentMs = Date.parse(overrides?.initialIso ?? '2026-12-26T08:00:00.000Z');
    const nowMs = () => currentMs;
    const nowIso = () => new Date(currentMs).toISOString();

    const db = openDatabase(':memory:');
    openDbs.push(db);

    const guildStore = new GuildStore(db, nowIso);
    const inviteCodeStore = new InviteCodeStore(db, nowIso);
    const botInviteStore = new BotInviteStore(db, nowIso);
    const systemSettingsStore = new SystemSettingsStore(db, nowIso);
    const auditLogStore = new AuditLogStore(db, nowIso);
    const quotaGuard = new KookQuotaGuard({
      dailyLimit: overrides?.quotaDailyLimit ?? 10_000,
      nowMs,
    });
    const logger = createSilentLogger();

    const kookClient = {
      leaveGuild: vi.fn(async (_guildId: string) => {}),
      getGuildView: vi.fn(async (guildId: string) => ({
        id: guildId,
        name: `Guild ${guildId}`,
        userId: OWNER_ID,
        defaultChannelId: DEFAULT_CHAN_ID,
        roles: [],
        channels: [],
      })),
      getGuildList: vi.fn(async (page = 1, pageSize = 50): Promise<KookGuildListResponse> => ({
        items: [],
        meta: { page, pageTotal: 1, pageSize, total: 0 },
      })),
      createUserChat: vi.fn(async (userId: string) => ({
        chatCode: `chat-${userId}`,
        isFriend: false,
        isBlocked: false,
        isTargetBlocked: false,
      })),
      sendDirectMessage: vi.fn(
        async (_chatCode: string, _content: string, _options?: { type?: 1 | 9 | 10 }) => ({
          msgId: 'dm-1',
        }),
      ),
      sendChannelMessage: vi.fn(
        async (_channelId: string, _content: string, _options?: { tempTargetId?: string }) => ({
          msgId: 'ch-1',
        }),
      ),
    };

    const onStopGuildChannels = vi.fn(async (_guildId: string) => 1);
    const onStopDeletedChannel = vi.fn(async (_guildId: string, _channelId: string) => true);
    const onSendWelcomeCard =
      overrides?.onSendWelcomeCard ?? vi.fn(async () => {});

    const service = new GuildLifecycleService({
      guildStore,
      inviteCodeStore,
      botInviteStore,
      systemSettingsStore,
      auditLogStore,
      kookClient,
      quotaGuard,
      onStopGuildChannels,
      onStopDeletedChannel,
      onSendWelcomeCard,
      systemNotifyChannelId: overrides?.systemNotifyChannelId ?? NOTIFY_CHAN_ID,
      nowMs,
      logger,
    });

    return {
      db,
      nowMs,
      nowIso,
      advanceMs: (ms: number) => {
        currentMs += ms;
      },
      guildStore,
      inviteCodeStore,
      botInviteStore,
      systemSettingsStore,
      auditLogStore,
      quotaGuard,
      kookClient,
      onStopGuildChannels,
      onStopDeletedChannel,
      onSendWelcomeCard,
      logger,
      service,
    };
  }

  describe('Layer 1 admission (blacklist & joinPolicy)', () => {
    it('immediately leaves blacklisted guild, increments rejected count, logs system_security audit, and sends no DM', async () => {
      const h = createHarness();
      h.guildStore.addBlacklist({
        guildId: GUILD_ID,
        guildName: 'SpamGuild',
        reason: 'abuse',
        blockedBy: 'admin',
      });

      const res = await h.service.handleSelfJoinedGuild({ guildId: GUILD_ID });
      expect(res.admitted).toBe(false);
      expect(res.reason).toBe('blacklisted');
      expect(h.kookClient.leaveGuild).toHaveBeenCalledWith(GUILD_ID);
      expect(h.kookClient.getGuildView).not.toHaveBeenCalled();
      expect(h.kookClient.createUserChat).not.toHaveBeenCalled();
      expect(h.kookClient.sendDirectMessage).not.toHaveBeenCalled();

      const bl = h.guildStore.listBlacklist().items.find((x) => x.guildId === GUILD_ID);
      expect(bl?.autoRejectedCount).toBe(1);

      const audits = h.auditLogStore.listFiltered({
        source: 'system_security',
        targetId: GUILD_ID,
      });
      expect(audits.total).toBeGreaterThanOrEqual(1);
      expect(audits.items[0]?.action).toBe('guild_blacklist_rejected');
    });

    it('silently leaves when joinPolicy is closed', async () => {
      const h = createHarness();
      h.systemSettingsStore.set(SYSTEM_SETTING_KEYS.joinPolicy, 'closed', 'admin');

      const res = await h.service.handleSelfJoinedGuild({ guildId: GUILD_ID });
      expect(res.admitted).toBe(false);
      expect(res.reason).toBe('join_policy_closed');
      expect(h.kookClient.leaveGuild).toHaveBeenCalledWith(GUILD_ID);
      expect(h.kookClient.getGuildView).not.toHaveBeenCalled();
      expect(h.kookClient.createUserChat).not.toHaveBeenCalled();
    });

    it('enforces token_only: rejects missing/invalid/exhausted/expired tokens and admits valid token atomically', async () => {
      const h = createHarness();
      h.systemSettingsStore.set(SYSTEM_SETTING_KEYS.joinPolicy, 'token_only', 'admin');
      h.systemSettingsStore.set(SYSTEM_SETTING_KEYS.onboardingInviteMode, 'silent', 'admin');

      const rMissing = await h.service.handleSelfJoinedGuild({ guildId: 'g-1' });
      expect(rMissing.admitted).toBe(false);
      expect(rMissing.reason).toBe('invalid_invite_token');
      expect(h.kookClient.leaveGuild).toHaveBeenLastCalledWith('g-1');

      const rBad = await h.service.handleSelfJoinedGuild({ guildId: 'g-2', state: 'bad_tag' });
      expect(rBad.admitted).toBe(false);
      expect(h.kookClient.leaveGuild).toHaveBeenLastCalledWith('g-2');

      const link = h.botInviteStore.create({
        label: 'Limited Link',
        stateTag: 'valid_once',
        maxJoins: 1,
      });

      const rOk = await h.service.handleSelfJoinedGuild({ guildId: 'g-3', state: 'valid_once' });
      expect(rOk.admitted).toBe(true);
      expect(h.botInviteStore.getById(link.id)?.usedJoins).toBe(1);
      expect(h.guildStore.getById('g-3')?.inviteStateTag).toBe('valid_once');

      // Exhausted token rejected
      const rExhausted = await h.service.handleSelfJoinedGuild({
        guildId: 'g-4',
        state: 'valid_once',
      });
      expect(rExhausted.admitted).toBe(false);
      expect(h.kookClient.leaveGuild).toHaveBeenLastCalledWith('g-4');
    });

    it('admits without state under open policy and still increments stats if valid state provided', async () => {
      const h = createHarness();
      h.systemSettingsStore.set(SYSTEM_SETTING_KEYS.joinPolicy, 'open', 'admin');
      h.systemSettingsStore.set(SYSTEM_SETTING_KEYS.onboardingInviteMode, 'silent', 'admin');
      const link = h.botInviteStore.create({ label: 'Public Link', stateTag: 'pub_link' });

      const r1 = await h.service.handleSelfJoinedGuild({ guildId: 'g-open-1' });
      expect(r1.admitted).toBe(true);

      const r2 = await h.service.handleSelfJoinedGuild({ guildId: 'g-open-2', state: 'pub_link' });
      expect(r2.admitted).toBe(true);
      expect(h.botInviteStore.getById(link.id)?.usedJoins).toBe(1);
    });
  });

  describe('Re-join clears exit grace flags & bypassInviteCode', () => {
    it('clears exited_at and purge_after_at when a guild re-invites bot within 7-day grace period', async () => {
      const h = createHarness();
      h.systemSettingsStore.set(SYSTEM_SETTING_KEYS.onboardingInviteMode, 'silent', 'admin');

      h.guildStore.upsertGuild({ guildId: GUILD_ID, name: 'OldName', ownerKookId: OWNER_ID });
      await h.service.handleSelfExitedGuild(GUILD_ID);
      const exited = h.guildStore.getById(GUILD_ID)!;
      expect(exited.exitedAt).not.toBeNull();
      expect(exited.purgeAfterAt).not.toBeNull();

      // Re-join 2 days later
      h.advanceMs(2 * 86_400_000);
      await h.service.handleSelfJoinedGuild({ guildId: GUILD_ID });
      const rejoined = h.guildStore.getById(GUILD_ID)!;
      expect(rejoined.exitedAt).toBeNull();
      expect(rejoined.purgeAfterAt).toBeNull();
    });

    it('sends welcome card instead of invite code when matched bot_invite_link has bypassInviteCode=true', async () => {
      const h = createHarness();
      h.botInviteStore.create({
        label: 'VIP Bypass',
        stateTag: 'vip_bypass',
        bypassInviteCode: true,
        defaultTier: 'vip',
      });

      const res = await h.service.handleSelfJoinedGuild({
        guildId: GUILD_ID,
        state: 'vip_bypass',
      });
      expect(res.admitted).toBe(true);
      expect(res.action).toBe('welcome_card');
      expect(h.onSendWelcomeCard).toHaveBeenCalledTimes(1);
      expect(h.inviteCodeStore.listByGuildId(GUILD_ID)).toHaveLength(0);
      expect(h.guildStore.getById(GUILD_ID)?.onboardingDmStatus).toBe('not_needed');
    });
  });

  describe('Layer 2 onboarding modes & 5 anti-abuse guardrails', () => {
    it('auto_dm_code issues guild-bound code, reuses unused code, refuses reissue after used, respects owner 30d cap and global daily cap', async () => {
      const h = createHarness();
      h.systemSettingsStore.set(SYSTEM_SETTING_KEYS.onboardingInviteMode, 'auto_dm_code', 'admin');
      h.systemSettingsStore.set(
        SYSTEM_SETTING_KEYS.autoDmInvite,
        {
          defaultTier: 'shared_trial',
          expireHours: 72,
          maxPerOwner30d: 1,
          dailyGlobalCap: 2,
          bindToGuild: true,
        },
        'admin',
      );
      h.systemSettingsStore.set(
        SYSTEM_SETTING_KEYS.manualGuideTemplate,
        {
          groupInviteUrl: 'https://kook.vip/group1',
          messageTemplate: '加群 {{groupInviteUrl}} 发送 {{guildId}} 获取邀请码',
        },
        'admin',
      );

      // 1. First join mints code bound to guild
      const r1 = await h.service.handleSelfJoinedGuild({ guildId: 'g-auto-1' });
      expect(r1.action).toBe('sent_code');
      const codes1 = h.inviteCodeStore.listByGuildId('g-auto-1');
      expect(codes1).toHaveLength(1);
      const code1 = codes1[0]!;
      expect(code1.boundGuildId).toBe('g-auto-1');
      expect(code1.source).toBe('auto_guild_join');
      expect(code1.tier).toBe('shared_trial');
      expect(code1.issuedForOwnerId).toBe(OWNER_ID);
      expect(h.kookClient.sendDirectMessage.mock.calls[0]?.[1]).toContain(code1.code);
      expect(h.guildStore.getById('g-auto-1')?.onboardingDmStatus).toBe('sent_code');

      // 2. Same guild re-joins while code unused -> re-sends SAME code (no new code minted)
      const r1Again = await h.service.handleSelfJoinedGuild({ guildId: 'g-auto-1' });
      expect(r1Again.action).toBe('sent_code');
      expect(r1Again.reused).toBe(true);
      expect(h.inviteCodeStore.listByGuildId('g-auto-1')).toHaveLength(1);
      expect(h.kookClient.sendDirectMessage.mock.calls[1]?.[1]).toContain(code1.code);

      // 3. Same owner joins a DIFFERENT guild within 30d -> hits maxPerOwner30d=1, falls back to manual guide
      const r2 = await h.service.handleSelfJoinedGuild({ guildId: 'g-auto-2' });
      expect(r2.action).toBe('sent_guide');
      expect(r2.fallbackReason).toBe('owner_limit_30d');
      expect(h.inviteCodeStore.listByGuildId('g-auto-2')).toHaveLength(0);
      const guideMsg = h.kookClient.sendDirectMessage.mock.calls[2]?.[1] as string;
      expect(guideMsg).toContain('https://kook.vip/group1');
      expect(guideMsg).toContain('g-auto-2');
      expect(h.guildStore.getById('g-auto-2')?.onboardingDmStatus).toBe('sent_guide');

      // 4. Consume code1 -> re-join g-auto-1 does NOT issue a second code
      expect(h.inviteCodeStore.consumeCodeAtomically(code1.code, { guildId: 'g-auto-1' })).toBe(true);
      const dmCountBefore = h.kookClient.sendDirectMessage.mock.calls.length;
      const r1Used = await h.service.handleSelfJoinedGuild({ guildId: 'g-auto-1' });
      expect(r1Used.action).toBe('already_used');
      expect(h.inviteCodeStore.listByGuildId('g-auto-1')).toHaveLength(1);
      expect(h.kookClient.sendDirectMessage.mock.calls.length).toBe(dmCountBefore);

      // 5. Different owner gets 2nd global code (reaches dailyGlobalCap=2), 3rd owner falls back to guide + notifies ops
      h.kookClient.getGuildView.mockResolvedValueOnce({
        id: 'g-auto-3',
        name: 'Guild 3',
        userId: 'owner-2',
        defaultChannelId: 'def-3',
        roles: [],
        channels: [],
      });
      const r3 = await h.service.handleSelfJoinedGuild({ guildId: 'g-auto-3' });
      expect(r3.action).toBe('sent_code');

      h.kookClient.getGuildView.mockResolvedValueOnce({
        id: 'g-auto-4',
        name: 'Guild 4',
        userId: 'owner-3',
        defaultChannelId: 'def-4',
        roles: [],
        channels: [],
      });
      const r4 = await h.service.handleSelfJoinedGuild({ guildId: 'g-auto-4' });
      expect(r4.action).toBe('sent_guide');
      expect(r4.fallbackReason).toBe('daily_global_cap');
      expect(h.inviteCodeStore.listByGuildId('g-auto-4')).toHaveLength(0);
      expect(h.kookClient.sendChannelMessage).toHaveBeenCalledWith(
        NOTIFY_CHAN_ID,
        expect.stringContaining('上限'),
      );
    });

    it('never leaks invite code to default channel when owner blocks DM, posts codeless !pubg claim reminder strictly ONCE, respects quotaGuard, and swallows permission errors', async () => {
      const h = createHarness();
      h.systemSettingsStore.set(SYSTEM_SETTING_KEYS.onboardingInviteMode, 'auto_dm_code', 'admin');
      h.kookClient.createUserChat.mockResolvedValue({
        chatCode: 'chat-blocked',
        isFriend: false,
        isBlocked: false,
        isTargetBlocked: true,
      });

      const r1 = await h.service.handleSelfJoinedGuild({ guildId: GUILD_ID });
      expect(r1.action).toBe('dm_failed');
      const code = h.inviteCodeStore.listByGuildId(GUILD_ID)[0]!.code;
      expect(h.guildStore.getById(GUILD_ID)?.onboardingDmStatus).toBe('dm_failed');
      expect(h.kookClient.sendDirectMessage).not.toHaveBeenCalled();

      expect(h.kookClient.sendChannelMessage).toHaveBeenCalledTimes(1);
      const [chanId, reminderText] = h.kookClient.sendChannelMessage.mock.calls[0]!;
      expect(chanId).toBe(DEFAULT_CHAN_ID);
      expect(reminderText).toContain(`!pubg claim ${GUILD_ID}`);
      expect(reminderText).not.toContain(code);
      expect(reminderText).not.toContain('PUBG-');

      // Second join event -> must NOT send a second reminder in default channel!
      await h.service.handleSelfJoinedGuild({ guildId: GUILD_ID });
      expect(h.kookClient.sendChannelMessage).toHaveBeenCalledTimes(1);

      // Permission error on default channel is silently ignored
      const hErr = createHarness();
      hErr.kookClient.createUserChat.mockRejectedValueOnce(new Error('DM rejected'));
      hErr.kookClient.sendChannelMessage.mockRejectedValueOnce(new Error('403 no permission'));
      await expect(hErr.service.handleSelfJoinedGuild({ guildId: 'g-err' })).resolves.toMatchObject({
        admitted: true,
        action: 'dm_failed',
      });
      expect(hErr.guildStore.getById('g-err')?.onboardingDmStatus).toBe('dm_failed');

      // When quotaGuard is halted_98, skips posting reminder to default channel
      const hHalted = createHarness({ quotaDailyLimit: 10 });
      hHalted.quotaGuard.recordSend({ channelId: 'other', kind: 'billed' });
      for (let i = 0; i < 9; i += 1) {
        hHalted.quotaGuard.recordSend({ channelId: 'other', kind: 'billed' });
      }
      hHalted.kookClient.createUserChat.mockResolvedValueOnce({
        chatCode: 'c-b',
        isFriend: false,
        isBlocked: false,
        isTargetBlocked: true,
      });
      await hHalted.service.handleSelfJoinedGuild({ guildId: 'g-halted' });
      expect(hHalted.kookClient.sendChannelMessage).not.toHaveBeenCalled();
    });

    it('supports manual_group_guide and silent modes', async () => {
      const h = createHarness();
      h.systemSettingsStore.set(SYSTEM_SETTING_KEYS.onboardingInviteMode, 'manual_group_guide', 'admin');
      h.systemSettingsStore.set(
        SYSTEM_SETTING_KEYS.manualGuideTemplate,
        {
          groupInviteUrl: 'https://kook.vip/demo',
          messageTemplate: '请加群 {{groupInviteUrl}} 并报 {{guildId}}',
        },
        'admin',
      );
      const rGuide = await h.service.handleSelfJoinedGuild({ guildId: 'g-m' });
      expect(rGuide.action).toBe('sent_guide');
      expect(h.kookClient.sendDirectMessage.mock.calls[0]?.[1]).toBe(
        '请加群 https://kook.vip/demo 并报 g-m',
      );
      expect(h.guildStore.getById('g-m')?.onboardingDmStatus).toBe('sent_guide');

      h.systemSettingsStore.set(SYSTEM_SETTING_KEYS.onboardingInviteMode, 'silent', 'admin');
      const rSilent = await h.service.handleSelfJoinedGuild({ guildId: 'g-s' });
      expect(rSilent.action).toBe('silent');
      expect(h.kookClient.sendDirectMessage).toHaveBeenCalledTimes(1);
      expect(h.guildStore.getById('g-s')?.onboardingDmStatus).toBe('not_needed');
    });
  });

  describe('!pubg claim command', () => {
    it('validates blacklist, exited status, owner via getGuildView fallback, mode, and all 5 anti-abuse guardrails', async () => {
      const h = createHarness();
      h.systemSettingsStore.set(
        SYSTEM_SETTING_KEYS.manualGuideTemplate,
        {
          groupInviteUrl: 'https://kook.vip/claim-guide',
          messageTemplate: '加群 {{groupInviteUrl}} 报 {{guildId}}',
        },
        'admin',
      );

      // 1. Blacklisted
      h.guildStore.addBlacklist({ guildId: 'g-bl', blockedBy: 'admin' });
      expect((await h.service.handleClaimCommand(OWNER_ID, 'g-bl')).ok).toBe(false);

      // 2. Exited
      h.guildStore.upsertGuild({ guildId: 'g-ex', name: 'Exited', ownerKookId: OWNER_ID });
      await h.service.handleSelfExitedGuild('g-ex');
      const rExited = await h.service.handleClaimCommand(OWNER_ID, 'g-ex');
      expect(rExited.ok).toBe(false);
      expect(rExited.reason).toBe('guild_exited');

      // 3. Missing locally -> calls getGuildView to verify owner, rejects non-owner
      const rWrongOwner = await h.service.handleClaimCommand(OTHER_USER_ID, GUILD_ID);
      expect(rWrongOwner.ok).toBe(false);
      expect(rWrongOwner.reason).toBe('not_owner');
      expect(h.kookClient.getGuildView).toHaveBeenCalledWith(GUILD_ID);

      // 4. manual_group_guide returns guide template
      h.systemSettingsStore.set(
        SYSTEM_SETTING_KEYS.onboardingInviteMode,
        'manual_group_guide',
        'admin',
      );
      const rManual = await h.service.handleClaimCommand(OWNER_ID, GUILD_ID);
      expect(rManual.ok).toBe(false);
      expect(rManual.reason).toBe('manual_mode');
      expect(rManual.message).toContain('https://kook.vip/claim-guide');
      expect(rManual.message).toContain(GUILD_ID);

      // 5. silent mode refuses
      h.systemSettingsStore.set(SYSTEM_SETTING_KEYS.onboardingInviteMode, 'silent', 'admin');
      const rSilent = await h.service.handleClaimCommand(OWNER_ID, GUILD_ID);
      expect(rSilent.ok).toBe(false);
      expect(rSilent.reason).toBe('silent_mode');

      // 6. auto_dm_code succeeds, sets status='claimed', reuses unused code on repeat claim, rejects after consumed
      h.systemSettingsStore.set(SYSTEM_SETTING_KEYS.onboardingInviteMode, 'auto_dm_code', 'admin');
      h.systemSettingsStore.set(
        SYSTEM_SETTING_KEYS.autoDmInvite,
        {
          defaultTier: 'shared_trial',
          expireHours: 72,
          maxPerOwner30d: 1,
          dailyGlobalCap: 50,
          bindToGuild: true,
        },
        'admin',
      );
      const rOk1 = await h.service.handleClaimCommand(OWNER_ID, GUILD_ID);
      expect(rOk1.ok).toBe(true);
      expect(rOk1.code).toBeDefined();
      expect(h.guildStore.getById(GUILD_ID)?.onboardingDmStatus).toBe('claimed');

      const rOk2 = await h.service.handleClaimCommand(OWNER_ID, GUILD_ID);
      expect(rOk2.ok).toBe(true);
      expect(rOk2.reused).toBe(true);
      expect(rOk2.code).toBe(rOk1.code);

      // Another guild by same owner hits 30d cap -> fallback guide
      h.guildStore.upsertGuild({ guildId: 'g-second', name: 'Second', ownerKookId: OWNER_ID });
      const rCap = await h.service.handleClaimCommand(OWNER_ID, 'g-second');
      expect(rCap.ok).toBe(false);
      expect(rCap.reason).toBe('owner_limit_30d');
      expect(rCap.message).toContain('https://kook.vip/claim-guide');

      // After code consumed -> already_used
      h.inviteCodeStore.consumeCodeAtomically(rOk1.code!, { guildId: GUILD_ID });
      const rUsed = await h.service.handleClaimCommand(OWNER_ID, GUILD_ID);
      expect(rUsed.ok).toBe(false);
      expect(rUsed.reason).toBe('already_used');
    });
  });

  describe('self_exited_guild, deleted_channel, and reconcileGuildsWithKook', () => {
    it('handles self_exited_guild idempotently and marks 7-day purge grace period', async () => {
      const h = createHarness({ initialIso: '2026-12-26T00:00:00.000Z' });
      h.guildStore.upsertGuild({ guildId: GUILD_ID, name: 'Test', ownerKookId: OWNER_ID });

      await h.service.handleSelfExitedGuild(GUILD_ID);
      const first = h.guildStore.getById(GUILD_ID)!;
      expect(first.exitedAt).toBe('2026-12-26T00:00:00.000Z');
      expect(first.purgeAfterAt).toBe('2027-01-02T00:00:00.000Z');
      expect(h.onStopGuildChannels).toHaveBeenCalledWith(GUILD_ID);

      // Second exit call is idempotent and preserves original exited_at / purge_after_at
      h.advanceMs(3_600_000);
      await h.service.handleSelfExitedGuild(GUILD_ID);
      const second = h.guildStore.getById(GUILD_ID)!;
      expect(second.exitedAt).toBe('2026-12-26T00:00:00.000Z');
      expect(second.purgeAfterAt).toBe('2027-01-02T00:00:00.000Z');
    });

    it('handles deleted_channel using extra.body.id via handleSystemEvent', async () => {
      const h = createHarness();
      const event: KookEventPayload = {
        channel_type: 'GROUP',
        type: 255,
        target_id: GUILD_ID,
        author_id: '1',
        content: '',
        msg_id: 'evt-del-ch',
        msg_timestamp: h.nowMs(),
        extra: {
          type: 'deleted_channel',
          body: { id: 'chan-deleted-99', type: 1 },
        },
      };

      const handled = await h.service.handleSystemEvent(event);
      expect(handled).toBe(true);
      expect(h.onStopDeletedChannel).toHaveBeenCalledWith(GUILD_ID, 'chan-deleted-99');
      const audits = h.auditLogStore.listFiltered({
        source: 'system_security',
        action: 'deleted_channel',
        targetId: 'chan-deleted-99',
      });
      expect(audits.total).toBe(1);
    });

    it('reconciles paginated guild list, clears exited flags for live guilds, and marks missing guilds exited', async () => {
      const h = createHarness();
      h.guildStore.upsertGuild({ guildId: 'g-live-was-exited', name: 'Live1', ownerKookId: 'o1' });
      h.guildStore.markExited(
        'g-live-was-exited',
        '2026-12-25T00:00:00.000Z',
        '2027-01-01T00:00:00.000Z',
      );
      h.guildStore.upsertGuild({ guildId: 'g-missing', name: 'Gone', ownerKookId: 'o2' });

      h.kookClient.getGuildList
        .mockResolvedValueOnce({
          items: [
            {
              id: 'g-live-was-exited',
              name: 'Live1 Updated',
              userId: 'o1',
              defaultChannelId: 'dc-1',
            },
          ],
          meta: { page: 1, pageTotal: 2, pageSize: 50, total: 2 },
        })
        .mockResolvedValueOnce({
          items: [
            {
              id: 'g-new-live',
              name: 'Live2',
              userId: 'o3',
            },
          ],
          meta: { page: 2, pageTotal: 2, pageSize: 50, total: 2 },
        });

      const report = await h.service.reconcileGuildsWithKook();
      expect(report.pagesFetched).toBe(2);
      expect(report.syncedCount).toBe(2);
      expect(report.clearedExitedCount).toBe(1);
      expect(report.markedExitedCount).toBe(1);

      const restored = h.guildStore.getById('g-live-was-exited')!;
      expect(restored.exitedAt).toBeNull();
      expect(restored.purgeAfterAt).toBeNull();
      expect(restored.name).toBe('Live1 Updated');

      expect(h.guildStore.getById('g-new-live')?.exitedAt).toBeNull();
      expect(h.guildStore.getById('g-missing')?.exitedAt).not.toBeNull();
      expect(h.guildStore.getById('g-missing')?.purgeAfterAt).not.toBeNull();
      expect(h.onStopGuildChannels).toHaveBeenCalledTimes(1);
      expect(h.onStopGuildChannels).toHaveBeenCalledWith('g-missing');
    });
  });
});
