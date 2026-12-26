import type { ChannelTier } from '../config/channels-config.js';
import type { AuditLogStore } from '../storage/audit-log-store.js';
import type { BotInviteLinkRecord, BotInviteStore } from '../storage/bot-invite-store.js';
import type { GuildRecord, GuildStore } from '../storage/guild-store.js';
import type { InviteCodeStore } from '../storage/invite-code-store.js';
import type {
  DynamicSystemSettings,
  DynamicSystemSettingsEnvDefaults,
  ManualGuideTemplateSettings,
  SystemSettingsStore,
} from '../storage/system-settings-store.js';
import type { KookQuotaGuard } from './quota-guard.js';
import type { KookGuildView, KookRestClient } from './rest-client.js';
import {
  extractGuildLifecycleEvent,
  type KookEventPayload,
  type LoggerLike,
} from './ws-client.js';

const EXIT_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const OWNER_AUTO_CODE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const RECONCILE_PAGE_SIZE = 50;
const RECONCILE_MAX_PAGES = 200;

const NOOP_LOGGER: LoggerLike = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

export type SelfJoinedGuildAction =
  | 'rejected'
  | 'welcome_card'
  | 'sent_code'
  | 'sent_guide'
  | 'already_used'
  | 'dm_failed'
  | 'silent';

export interface SelfJoinedGuildInput {
  guildId: string;
  state?: string;
}

export interface SelfJoinedGuildResult {
  admitted: boolean;
  action: SelfJoinedGuildAction;
  reason?:
    | 'invalid_guild_id'
    | 'blacklisted'
    | 'join_policy_closed'
    | 'invalid_invite_token'
    | 'guild_view_failed';
  fallbackReason?: 'owner_limit_30d' | 'daily_global_cap';
  reused?: boolean;
  code?: string;
  matchedInviteId?: string;
}

export interface ClaimCommandResult {
  ok: boolean;
  message: string;
  reason?:
    | 'invalid_guild_id'
    | 'blacklisted'
    | 'guild_exited'
    | 'guild_not_found'
    | 'not_owner'
    | 'manual_mode'
    | 'silent_mode'
    | 'already_used'
    | 'owner_limit_30d'
    | 'daily_global_cap';
  code?: string;
  reused?: boolean;
  tier?: ChannelTier;
  boundGuildId?: string | null;
  expiresAt?: string | null;
}

export interface ReconcileGuildsResult {
  pagesFetched: number;
  syncedCount: number;
  clearedExitedCount: number;
  markedExitedCount: number;
}

export interface GuildLifecycleServiceOptions {
  guildStore: Pick<
    GuildStore,
    | 'getById'
    | 'upsertGuild'
    | 'markExited'
    | 'clearExited'
    | 'updateOnboardingDmStatus'
    | 'isBlacklisted'
    | 'incrementBlacklistRejected'
    | 'listFiltered'
  >;
  inviteCodeStore: Pick<
    InviteCodeStore,
    | 'createCode'
    | 'findUnusedAutoCodeForGuild'
    | 'hasUsedAutoCodeForGuild'
    | 'countAutoIssuedForOwnerSince'
    | 'countAutoIssuedSince'
  >;
  botInviteStore: Pick<BotInviteStore, 'getByStateTag' | 'tryConsumeJoin'>;
  systemSettingsStore: Pick<SystemSettingsStore, 'getMergedSettings'>;
  auditLogStore: Pick<AuditLogStore, 'append'>;
  kookClient: Pick<
    KookRestClient,
    | 'leaveGuild'
    | 'getGuildView'
    | 'getGuildList'
    | 'createUserChat'
    | 'sendDirectMessage'
    | 'sendChannelMessage'
  >;
  quotaGuard?: Pick<KookQuotaGuard, 'canSendInteractive'>;
  onStopGuildChannels: (guildId: string) => Promise<unknown>;
  onStopDeletedChannel: (guildId: string, channelId: string) => Promise<unknown>;
  onSendWelcomeCard?: (
    guild: KookGuildView,
    context: { guildId: string; stateTag?: string; matchedInvite?: BotInviteLinkRecord | null },
  ) => Promise<void>;
  systemNotifyChannelId?: string;
  settingsEnvDefaults?: DynamicSystemSettingsEnvDefaults;
  nowMs?: () => number;
  logger?: LoggerLike;
}

type IssueAutoCodeResult =
  | {
      outcome: 'issued' | 'reused';
      code: string;
      tier: ChannelTier;
      boundGuildId: string | null;
      expiresAt: string | null;
    }
  | {
      outcome: 'already_used';
    }
  | {
      outcome: 'fallback_guide';
      fallbackReason: 'owner_limit_30d' | 'daily_global_cap';
      guideMessage: string;
    };

function getUtcDayStartIso(nowMs: number): string {
  const d = new Date(nowMs);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())).toISOString();
}

function renderManualGuideMessage(
  template: ManualGuideTemplateSettings,
  guildId: string,
): string {
  const raw =
    template.messageTemplate.trim() ||
    '请加入交流群 {{groupInviteUrl}}，发送服务器 ID {{guildId}} 获取邀请码。';
  return raw
    .replaceAll('{{guildId}}', guildId)
    .replaceAll('{{groupInviteUrl}}', template.groupInviteUrl.trim());
}

function formatErrorSummary(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 200);
}

/**
 * Handles KOOK guild/channel lifecycle events with three-layer admission control,
 * dual-mode onboarding invite issuance (5 anti-abuse guardrails shared with `!pubg claim`),
 * 7-day exit grace period tracking, and guild/KOOK reconciliation.
 */
export class GuildLifecycleService {
  private readonly guildStore: GuildLifecycleServiceOptions['guildStore'];
  private readonly inviteCodeStore: GuildLifecycleServiceOptions['inviteCodeStore'];
  private readonly botInviteStore: GuildLifecycleServiceOptions['botInviteStore'];
  private readonly systemSettingsStore: GuildLifecycleServiceOptions['systemSettingsStore'];
  private readonly auditLogStore: GuildLifecycleServiceOptions['auditLogStore'];
  private readonly kookClient: GuildLifecycleServiceOptions['kookClient'];
  private readonly quotaGuard?: GuildLifecycleServiceOptions['quotaGuard'];
  private readonly onStopGuildChannels: GuildLifecycleServiceOptions['onStopGuildChannels'];
  private readonly onStopDeletedChannel: GuildLifecycleServiceOptions['onStopDeletedChannel'];
  private readonly onSendWelcomeCard?: GuildLifecycleServiceOptions['onSendWelcomeCard'];
  private readonly systemNotifyChannelId?: string;
  private readonly settingsEnvDefaults?: DynamicSystemSettingsEnvDefaults;
  private readonly nowMs: () => number;
  private readonly logger: LoggerLike;
  private readonly defaultChannelRemindedGuilds = new Set<string>();

  constructor(options: GuildLifecycleServiceOptions) {
    this.guildStore = options.guildStore;
    this.inviteCodeStore = options.inviteCodeStore;
    this.botInviteStore = options.botInviteStore;
    this.systemSettingsStore = options.systemSettingsStore;
    this.auditLogStore = options.auditLogStore;
    this.kookClient = options.kookClient;
    this.quotaGuard = options.quotaGuard;
    this.onStopGuildChannels = options.onStopGuildChannels;
    this.onStopDeletedChannel = options.onStopDeletedChannel;
    this.onSendWelcomeCard = options.onSendWelcomeCard;
    this.systemNotifyChannelId = options.systemNotifyChannelId?.trim() || undefined;
    this.settingsEnvDefaults = options.settingsEnvDefaults;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.logger = options.logger ?? NOOP_LOGGER;
  }

  /**
   * Dispatches KOOK system events (`self_joined_guild`, `self_exited_guild`, `deleted_channel`).
   */
  async handleSystemEvent(event: KookEventPayload): Promise<boolean> {
    const lifecycleEvent = extractGuildLifecycleEvent(event);
    if (!lifecycleEvent) {
      return false;
    }

    switch (lifecycleEvent.type) {
      case 'self_joined_guild':
        await this.handleSelfJoinedGuild({
          guildId: lifecycleEvent.guildId,
          ...(lifecycleEvent.state !== undefined ? { state: lifecycleEvent.state } : {}),
        });
        return true;
      case 'self_exited_guild':
        await this.handleSelfExitedGuild(lifecycleEvent.guildId);
        return true;
      case 'deleted_channel':
        await this.handleDeletedChannel(lifecycleEvent.guildId, lifecycleEvent.channelId);
        return true;
    }
  }

  /**
   * Processes `self_joined_guild` with strict 3-layer admission:
   * 1. Blacklist & `joinPolicy` (`closed` / `token_only` / `open`)
   * 2. Persist guild mirror with forced `exited_at = NULL, purge_after_at = NULL`
   * 3. `bypassInviteCode` welcome card OR `onboardingInviteMode` (`auto_dm_code` / `manual_group_guide` / `silent`)
   */
  async handleSelfJoinedGuild(input: SelfJoinedGuildInput): Promise<SelfJoinedGuildResult> {
    const guildId = input.guildId.trim();
    const stateTag = input.state?.trim() || undefined;
    if (!guildId) {
      return { admitted: false, action: 'rejected', reason: 'invalid_guild_id' };
    }

    // Layer 1a: Blacklist -> increment counter, audit, silent immediate leave
    if (this.guildStore.isBlacklisted(guildId)) {
      this.guildStore.incrementBlacklistRejected(guildId);
      this.guildStore.updateOnboardingDmStatus(guildId, 'blocked');
      this.auditLogStore.append({
        source: 'system_security',
        actor: 'system',
        action: 'guild_blacklist_rejected',
        targetType: 'guild',
        targetId: guildId,
        payloadSummary: { hasState: Boolean(stateTag) },
        result: 'ok',
      });
      await this.leaveGuildSafely(guildId);
      return { admitted: false, action: 'rejected', reason: 'blacklisted' };
    }

    const settings = this.systemSettingsStore.getMergedSettings(this.settingsEnvDefaults);
    const now = this.nowMs();
    const nowIso = new Date(now).toISOString();

    // Layer 1b: joinPolicy gate
    let matchedInvite: BotInviteLinkRecord | null = null;
    if (settings.joinPolicy === 'closed') {
      this.auditLogStore.append({
        source: 'system_security',
        actor: 'system',
        action: 'guild_join_rejected_closed',
        targetType: 'guild',
        targetId: guildId,
        result: 'ok',
      });
      await this.leaveGuildSafely(guildId);
      return { admitted: false, action: 'rejected', reason: 'join_policy_closed' };
    }

    if (settings.joinPolicy === 'token_only') {
      if (!stateTag) {
        this.auditLogStore.append({
          source: 'system_security',
          actor: 'system',
          action: 'guild_join_rejected_invalid_token',
          targetType: 'guild',
          targetId: guildId,
          payloadSummary: { hasState: false },
          result: 'ok',
        });
        await this.leaveGuildSafely(guildId);
        return { admitted: false, action: 'rejected', reason: 'invalid_invite_token' };
      }
      matchedInvite = this.botInviteStore.tryConsumeJoin(stateTag, nowIso);
      if (!matchedInvite) {
        this.auditLogStore.append({
          source: 'system_security',
          actor: 'system',
          action: 'guild_join_rejected_invalid_token',
          targetType: 'guild',
          targetId: guildId,
          payloadSummary: { hasState: true, stateTag },
          result: 'ok',
        });
        await this.leaveGuildSafely(guildId);
        return { admitted: false, action: 'rejected', reason: 'invalid_invite_token' };
      }
    } else if (stateTag) {
      // 'open': opportunistically attribute join stats when a valid state tag is supplied
      matchedInvite = this.botInviteStore.tryConsumeJoin(stateTag, nowIso);
    }

    // Layer 2: Fetch guild metadata and mirror into `guilds`, always clearing exit grace flags.
    const previousGuild = this.guildStore.getById(guildId);
    let guildView: KookGuildView;
    try {
      guildView = await this.kookClient.getGuildView(guildId);
    } catch (err) {
      this.logger.warn(
        { guildId, err: formatErrorSummary(err) },
        'Failed to fetch guild view during self_joined_guild',
      );
      return { admitted: true, action: 'silent', reason: 'guild_view_failed' };
    }

    const ownerId = guildView.userId.trim();
    const defaultChannelId = guildView.defaultChannelId?.trim() || null;
    this.guildStore.upsertGuild({
      guildId,
      name: guildView.name.trim() || guildId,
      ownerKookId: ownerId || null,
      defaultChannelId,
      joinedAt: previousGuild?.exitedAt ? nowIso : (previousGuild?.joinedAt ?? nowIso),
      inviteStateTag: matchedInvite?.stateTag ?? stateTag ?? null,
      lastSyncedAt: nowIso,
      clearExited: true,
    });

    // Matched invite link with bypassInviteCode -> send regular welcome card directly
    if (matchedInvite?.bypassInviteCode) {
      this.guildStore.updateOnboardingDmStatus(guildId, 'not_needed');
      if (this.onSendWelcomeCard) {
        try {
          await this.onSendWelcomeCard(guildView, { guildId, stateTag, matchedInvite });
        } catch (err) {
          this.logger.warn(
            { guildId, err: formatErrorSummary(err) },
            'Failed to send welcome card for bypassInviteCode link',
          );
        }
      }
      return {
        admitted: true,
        action: 'welcome_card',
        matchedInviteId: matchedInvite.id,
      };
    }

    if (settings.onboardingInviteMode === 'silent') {
      this.guildStore.updateOnboardingDmStatus(guildId, 'not_needed');
      return {
        admitted: true,
        action: 'silent',
        ...(matchedInvite ? { matchedInviteId: matchedInvite.id } : {}),
      };
    }

    if (settings.onboardingInviteMode === 'manual_group_guide') {
      const guideText = renderManualGuideMessage(settings.manualGuideTemplate, guildId);
      const dmOk = ownerId ? await this.trySendOwnerDm(ownerId, guideText) : false;
      this.guildStore.updateOnboardingDmStatus(guildId, dmOk ? 'sent_guide' : 'dm_failed');
      return {
        admitted: true,
        action: dmOk ? 'sent_guide' : 'dm_failed',
        ...(matchedInvite ? { matchedInviteId: matchedInvite.id } : {}),
      };
    }

    // Mode: 'auto_dm_code' (5 anti-abuse guardrails shared with !pubg claim)
    const issueResult = await this.issueAutoInviteCodeForGuild({
      guildId,
      ownerId,
      settings,
      nowMs: now,
      overrideTier: matchedInvite?.defaultTier ?? undefined,
    });

    if (issueResult.outcome === 'already_used') {
      return {
        admitted: true,
        action: 'already_used',
        ...(matchedInvite ? { matchedInviteId: matchedInvite.id } : {}),
      };
    }

    if (issueResult.outcome === 'fallback_guide') {
      const dmOk = ownerId ? await this.trySendOwnerDm(ownerId, issueResult.guideMessage) : false;
      this.guildStore.updateOnboardingDmStatus(guildId, dmOk ? 'sent_guide' : 'dm_failed');
      return {
        admitted: true,
        action: dmOk ? 'sent_guide' : 'dm_failed',
        fallbackReason: issueResult.fallbackReason,
        ...(matchedInvite ? { matchedInviteId: matchedInvite.id } : {}),
      };
    }

    const dmLines = [
      `🎉 感谢将 Bot 加入服务器「${guildView.name || guildId}」！`,
      `这是本服务器专属的开通邀请码：\`${issueResult.code}\``,
      issueResult.boundGuildId
        ? `- 绑定限制：仅限当前服务器（\`${issueResult.boundGuildId}\`）核销`
        : '- 绑定限制：未绑定特定服务器',
      `- 等级：\`${issueResult.tier}\``,
      ...(issueResult.expiresAt ? [`- 过期时间：\`${issueResult.expiresAt}\``] : []),
      '请前往目标文字频道发送 `!pubg setup` 并输入上方邀请码完成初始化。',
    ];
    const dmOk = ownerId ? await this.trySendOwnerDm(ownerId, dmLines.join('\n')) : false;

    if (dmOk) {
      this.guildStore.updateOnboardingDmStatus(guildId, 'sent_code');
      this.auditLogStore.append({
        source: 'system_security',
        actor: 'system',
        action: 'guild_onboarding_code_sent',
        targetType: 'guild',
        targetId: guildId,
        payloadSummary: {
          reused: issueResult.outcome === 'reused',
          tier: issueResult.tier,
          boundToGuild: Boolean(issueResult.boundGuildId),
        },
        result: 'ok',
      });
      return {
        admitted: true,
        action: 'sent_code',
        reused: issueResult.outcome === 'reused',
        code: issueResult.code,
        ...(matchedInvite ? { matchedInviteId: matchedInvite.id } : {}),
      };
    }

    // DM blocked/failed: NEVER post invite code in public channel!
    this.guildStore.updateOnboardingDmStatus(guildId, 'dm_failed');
    this.auditLogStore.append({
      source: 'system_security',
      actor: 'system',
      action: 'guild_onboarding_dm_failed',
      targetType: 'guild',
      targetId: guildId,
      payloadSummary: {
        reused: issueResult.outcome === 'reused',
        hasDefaultChannel: Boolean(defaultChannelId),
      },
      result: 'failed',
      errorMessage: 'owner_dm_unavailable',
    });

    await this.sendCodelessClaimReminderOnce(guildId, defaultChannelId, previousGuild);

    return {
      admitted: true,
      action: 'dm_failed',
      reused: issueResult.outcome === 'reused',
      ...(matchedInvite ? { matchedInviteId: matchedInvite.id } : {}),
    };
  }

  /**
   * Handles DM `!pubg claim <guild_id>`, sharing all 5 anti-abuse guardrails with `self_joined_guild`.
   */
  async handleClaimCommand(authorIdRaw: string, guildIdRaw: string): Promise<ClaimCommandResult> {
    const authorId = authorIdRaw.trim();
    const guildId = guildIdRaw.trim();
    if (!authorId || !guildId) {
      return {
        ok: false,
        reason: 'invalid_guild_id',
        message: '用法：`!pubg claim <guild_id>`（请填写服务器 ID）。',
      };
    }

    // 1. Blacklist check
    if (this.guildStore.isBlacklisted(guildId)) {
      this.auditLogStore.append({
        source: 'kook_dm',
        actor: authorId,
        action: 'claim_invite_code',
        targetType: 'guild',
        targetId: guildId,
        result: 'failed',
        errorMessage: 'blacklisted',
      });
      return {
        ok: false,
        reason: 'blacklisted',
        message: '该服务器已被限制使用本机器人，无法领取邀请码。',
      };
    }

    const now = this.nowMs();
    const nowIso = new Date(now).toISOString();

    // 2. Exited check & local lookup / getGuildView fallback for owner verification
    let guild = this.guildStore.getById(guildId);
    if (guild && guild.exitedAt !== null) {
      return {
        ok: false,
        reason: 'guild_exited',
        message: '机器人当前已不在该服务器中，请重新拉入后再领取邀请码。',
      };
    }

    if (!guild || !guild.ownerKookId) {
      try {
        const view = await this.kookClient.getGuildView(guildId);
        guild = this.guildStore.upsertGuild({
          guildId,
          name: view.name.trim() || guildId,
          ownerKookId: view.userId.trim() || null,
          defaultChannelId: view.defaultChannelId?.trim() || null,
          lastSyncedAt: nowIso,
          clearExited: true,
        });
      } catch (err) {
        this.logger.warn(
          { guildId, authorId, err: formatErrorSummary(err) },
          'Failed to verify guild view during !pubg claim',
        );
        return {
          ok: false,
          reason: 'guild_not_found',
          message: `未找到服务器 \`${guildId}\` 或机器人不在该服务器中，请核对服务器 ID 后重试。`,
        };
      }
    }

    if (!guild.ownerKookId || guild.ownerKookId !== authorId) {
      this.auditLogStore.append({
        source: 'kook_dm',
        actor: authorId,
        action: 'claim_invite_code',
        targetType: 'guild',
        targetId: guildId,
        result: 'failed',
        errorMessage: 'not_guild_owner',
      });
      return {
        ok: false,
        reason: 'not_owner',
        message: '仅该服务器的服主（创建者）可领取专属邀请码。',
      };
    }

    // 3. Current onboardingInviteMode check
    const settings = this.systemSettingsStore.getMergedSettings(this.settingsEnvDefaults);
    if (settings.onboardingInviteMode === 'manual_group_guide') {
      return {
        ok: false,
        reason: 'manual_mode',
        message: renderManualGuideMessage(settings.manualGuideTemplate, guildId),
      };
    }
    if (settings.onboardingInviteMode === 'silent') {
      return {
        ok: false,
        reason: 'silent_mode',
        message: '当前暂未开放自动领取邀请码，请联系管理员获取。',
      };
    }

    // 4. Shared 5 anti-abuse guardrails
    const issueResult = await this.issueAutoInviteCodeForGuild({
      guildId,
      ownerId: authorId,
      settings,
      nowMs: now,
    });

    if (issueResult.outcome === 'already_used') {
      return {
        ok: false,
        reason: 'already_used',
        message: '该服务器此前已核销过自动发放的邀请码，不可重复领取。',
      };
    }

    if (issueResult.outcome === 'fallback_guide') {
      this.auditLogStore.append({
        source: 'kook_dm',
        actor: authorId,
        action: 'claim_invite_code',
        targetType: 'guild',
        targetId: guildId,
        payloadSummary: { fallbackReason: issueResult.fallbackReason },
        result: 'failed',
        errorMessage: issueResult.fallbackReason,
      });
      return {
        ok: false,
        reason: issueResult.fallbackReason,
        message: issueResult.guideMessage,
      };
    }

    this.guildStore.updateOnboardingDmStatus(guildId, 'claimed');
    this.auditLogStore.append({
      source: 'kook_dm',
      actor: authorId,
      action: 'claim_invite_code',
      targetType: 'guild',
      targetId: guildId,
      payloadSummary: {
        reused: issueResult.outcome === 'reused',
        tier: issueResult.tier,
        boundToGuild: Boolean(issueResult.boundGuildId),
      },
      result: 'ok',
    });

    const lines = [
      issueResult.outcome === 'reused'
        ? `以下是服务器 \`${guildId}\` 尚未使用的专属邀请码：`
        : `已为服务器 \`${guildId}\` 生成专属邀请码：`,
      `\`${issueResult.code}\``,
      `- 等级：\`${issueResult.tier}\``,
      ...(issueResult.boundGuildId
        ? [`- 绑定限制：仅限当前服务器（\`${issueResult.boundGuildId}\`）核销`]
        : []),
      ...(issueResult.expiresAt ? [`- 过期时间：\`${issueResult.expiresAt}\``] : []),
      '请前往目标文字频道发送 `!pubg setup` 并输入上方邀请码完成初始化。',
    ];
    return {
      ok: true,
      code: issueResult.code,
      reused: issueResult.outcome === 'reused',
      tier: issueResult.tier,
      boundGuildId: issueResult.boundGuildId,
      expiresAt: issueResult.expiresAt,
      message: lines.join('\n'),
    };
  }

  /**
   * Idempotently handles `self_exited_guild`: stops guild runtimes and marks 7-day grace window.
   */
  async handleSelfExitedGuild(guildIdRaw: string): Promise<void> {
    const guildId = guildIdRaw.trim();
    if (!guildId) {
      return;
    }

    await this.onStopGuildChannels(guildId);

    const now = this.nowMs();
    const exitedAtIso = new Date(now).toISOString();
    const purgeAfterAtIso = new Date(now + EXIT_GRACE_MS).toISOString();
    this.guildStore.markExited(guildId, exitedAtIso, purgeAfterAtIso);

    this.auditLogStore.append({
      source: 'system_security',
      actor: 'system',
      action: 'self_exited_guild',
      targetType: 'guild',
      targetId: guildId,
      payloadSummary: { exitedAt: exitedAtIso, purgeAfterAt: purgeAfterAtIso },
      result: 'ok',
    });
  }

  /**
   * Idempotently handles `deleted_channel`: stops and disables the deleted channel runtime.
   */
  async handleDeletedChannel(guildIdRaw: string, channelIdRaw: string): Promise<void> {
    const guildId = guildIdRaw.trim();
    const channelId = channelIdRaw.trim();
    if (!channelId) {
      return;
    }

    await this.onStopDeletedChannel(guildId, channelId);

    this.auditLogStore.append({
      source: 'system_security',
      actor: 'system',
      action: 'deleted_channel',
      targetType: 'channel',
      targetId: channelId,
      payloadSummary: { guildId },
      result: 'ok',
    });
  }

  /**
   * Paginates `GET /api/v3/guild/list`, clearing exit grace flags on all live guilds
   * and marking locally tracked guilds absent from KOOK as exited (7-day grace).
   */
  async reconcileGuildsWithKook(): Promise<ReconcileGuildsResult> {
    const now = this.nowMs();
    const nowIso = new Date(now).toISOString();
    const purgeAfterAtIso = new Date(now + EXIT_GRACE_MS).toISOString();

    const liveGuildIds = new Set<string>();
    let pagesFetched = 0;
    let syncedCount = 0;
    let clearedExitedCount = 0;

    let page = 1;
    while (page <= RECONCILE_MAX_PAGES) {
      const resp = await this.kookClient.getGuildList(page, RECONCILE_PAGE_SIZE);
      pagesFetched += 1;

      for (const item of resp.items) {
        const guildId = item.id.trim();
        if (!guildId) {
          continue;
        }
        liveGuildIds.add(guildId);
        const existing = this.guildStore.getById(guildId);
        if (existing?.exitedAt) {
          clearedExitedCount += 1;
        }
        this.guildStore.upsertGuild({
          guildId,
          name: item.name.trim() || guildId,
          icon: item.icon ?? null,
          topic: item.topic ?? null,
          region: item.region ?? null,
          ownerKookId: item.userId.trim() || null,
          defaultChannelId: item.defaultChannelId ?? item.welcomeChannelId ?? null,
          lastSyncedAt: nowIso,
          clearExited: true,
        });
        syncedCount += 1;
      }

      if (page >= resp.meta.pageTotal || resp.items.length === 0) {
        break;
      }
      page += 1;
    }

    // Collect all local non-exited guilds before mutating so pagination does not skip rows.
    const missingGuildIds: string[] = [];
    let localPage = 1;
    while (localPage <= RECONCILE_MAX_PAGES) {
      const localRes = this.guildStore.listFiltered({
        includeExited: false,
        page: localPage,
        pageSize: 100,
      });
      for (const guild of localRes.items) {
        if (!liveGuildIds.has(guild.guildId)) {
          missingGuildIds.push(guild.guildId);
        }
      }
      if (localPage >= localRes.pageTotal || localRes.items.length === 0) {
        break;
      }
      localPage += 1;
    }

    let markedExitedCount = 0;
    for (const guildId of missingGuildIds) {
      if (this.guildStore.markExited(guildId, nowIso, purgeAfterAtIso)) {
        markedExitedCount += 1;
        await this.onStopGuildChannels(guildId);
      }
    }

    return {
      pagesFetched,
      syncedCount,
      clearedExitedCount,
      markedExitedCount,
    };
  }

  private async issueAutoInviteCodeForGuild(params: {
    guildId: string;
    ownerId: string;
    settings: DynamicSystemSettings;
    nowMs: number;
    overrideTier?: ChannelTier;
  }): Promise<IssueAutoCodeResult> {
    const { guildId, ownerId, settings, nowMs, overrideTier } = params;

    // Guardrail 1a: If this guild already redeemed an auto-issued code, never issue again.
    if (this.inviteCodeStore.hasUsedAutoCodeForGuild(guildId)) {
      return { outcome: 'already_used' };
    }

    // Guardrail 1b: If this guild already has an active unused auto-issued code, reuse it.
    const existingUnused = this.inviteCodeStore.findUnusedAutoCodeForGuild(guildId);
    if (existingUnused) {
      return {
        outcome: 'reused',
        code: existingUnused.code,
        tier: existingUnused.tier,
        boundGuildId: existingUnused.boundGuildId,
        expiresAt: existingUnused.expiresAt,
      };
    }

    // Guardrail 2: Per-owner 30-day cap -> fallback to manual group guide.
    if (ownerId) {
      const ownerSinceIso = new Date(nowMs - OWNER_AUTO_CODE_WINDOW_MS).toISOString();
      const ownerCount = this.inviteCodeStore.countAutoIssuedForOwnerSince(ownerId, ownerSinceIso);
      if (ownerCount >= settings.autoDmInvite.maxPerOwner30d) {
        this.auditLogStore.append({
          source: 'system_security',
          actor: 'system',
          action: 'auto_invite_owner_limit_fallback',
          targetType: 'guild',
          targetId: guildId,
          payloadSummary: {
            ownerId,
            ownerCount,
            maxPerOwner30d: settings.autoDmInvite.maxPerOwner30d,
          },
          result: 'ok',
        });
        return {
          outcome: 'fallback_guide',
          fallbackReason: 'owner_limit_30d',
          guideMessage: renderManualGuideMessage(settings.manualGuideTemplate, guildId),
        };
      }
    }

    // Guardrail 3: Global daily cap -> fallback to manual group guide + notify ops.
    const dayStartIso = getUtcDayStartIso(nowMs);
    const globalCount = this.inviteCodeStore.countAutoIssuedSince(dayStartIso);
    if (globalCount >= settings.autoDmInvite.dailyGlobalCap) {
      this.auditLogStore.append({
        source: 'system_security',
        actor: 'system',
        action: 'auto_invite_daily_cap_reached',
        targetType: 'guild',
        targetId: guildId,
        payloadSummary: {
          globalCount,
          dailyGlobalCap: settings.autoDmInvite.dailyGlobalCap,
        },
        result: 'ok',
      });
      await this.notifyOpsSafely(
        `⚠️ **自动发码达到每日全局上限**：今日已自动发放 \`${globalCount}/${settings.autoDmInvite.dailyGlobalCap}\` 枚，服务器 \`${guildId}\` 已自动回落为加群指引模式。`,
      );
      return {
        outcome: 'fallback_guide',
        fallbackReason: 'daily_global_cap',
        guideMessage: renderManualGuideMessage(settings.manualGuideTemplate, guildId),
      };
    }

    // Guardrail 4: Create guild-bound code with tier & source tracking.
    const tier: ChannelTier = overrideTier ?? settings.autoDmInvite.defaultTier;
    const boundGuildId = settings.autoDmInvite.bindToGuild ? guildId : null;
    const created = this.inviteCodeStore.createCode({
      tier,
      source: 'auto_guild_join',
      maxUses: 1,
      expiresInHours: settings.autoDmInvite.expireHours,
      boundGuildId,
      issuedForOwnerId: ownerId || null,
      createdBy: 'system:auto_guild_join',
      note: `auto_join:${guildId}`,
    });

    return {
      outcome: 'issued',
      code: created.code,
      tier: created.tier,
      boundGuildId: created.boundGuildId,
      expiresAt: created.expiresAt,
    };
  }

  private async trySendOwnerDm(ownerId: string, content: string): Promise<boolean> {
    try {
      const chat = await this.kookClient.createUserChat(ownerId);
      if (chat.isTargetBlocked || chat.isBlocked) {
        return false;
      }
      await this.kookClient.sendDirectMessage(chat.chatCode, content, { type: 9 });
      return true;
    } catch (err) {
      this.logger.warn(
        { ownerId, err: formatErrorSummary(err) },
        'Failed to deliver onboarding DM to guild owner',
      );
      return false;
    }
  }

  private async sendCodelessClaimReminderOnce(
    guildId: string,
    defaultChannelId: string | null,
    previousGuild: GuildRecord | null,
  ): Promise<void> {
    if (!defaultChannelId) {
      return;
    }
    if (
      this.defaultChannelRemindedGuilds.has(guildId) ||
      previousGuild?.onboardingDmStatus === 'dm_failed'
    ) {
      return;
    }
    if (this.quotaGuard && !this.quotaGuard.canSendInteractive(defaultChannelId).allowed) {
      this.logger.warn(
        { guildId, defaultChannelId },
        'Skipping default-channel codeless claim reminder due to KOOK quota guard',
      );
      return;
    }

    // Record before awaiting so concurrent join events cannot emit duplicate reminders.
    this.defaultChannelRemindedGuilds.add(guildId);
    const reminderText =
      `👋 你好！由于服主可能开启了私信拒收，我未能发送初始化指引。` +
      `请服主点击我的头像主动私聊发送 \`!pubg claim ${guildId}\` 领取专属邀请码（不会在公开频道展示邀请码）。`;
    try {
      await this.kookClient.sendChannelMessage(defaultChannelId, reminderText);
    } catch (err) {
      this.logger.warn(
        { guildId, defaultChannelId, err: formatErrorSummary(err) },
        'Failed to send codeless claim reminder to default channel (ignored)',
      );
    }
  }

  private async leaveGuildSafely(guildId: string): Promise<void> {
    try {
      await this.kookClient.leaveGuild(guildId);
    } catch (err) {
      this.logger.warn(
        { guildId, err: formatErrorSummary(err) },
        'Failed to leave rejected guild',
      );
    }
  }

  private async notifyOpsSafely(content: string): Promise<void> {
    if (!this.systemNotifyChannelId) {
      return;
    }
    try {
      await this.kookClient.sendChannelMessage(this.systemNotifyChannelId, content);
    } catch (err) {
      this.logger.warn(
        { channelId: this.systemNotifyChannelId, err: formatErrorSummary(err) },
        'Failed to send system notify alert',
      );
    }
  }
}
