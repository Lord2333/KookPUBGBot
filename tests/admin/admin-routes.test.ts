import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import {
  generateAdminSecret,
  generateRandomPathPrefix,
  hashAdminSecret,
  type AdminApiFileConfig,
} from '../../src/admin/admin-config.js';
import { BroadcastService } from '../../src/admin/broadcast-service.js';
import { AdminHttpServer } from '../../src/admin/http-server.js';
import type { AdminApiDeps, AdminChannelConfigView } from '../../src/admin/routes.js';
import { PubgKeyPool } from '../../src/pubg/key-pool.js';
import { KookQuotaGuard } from '../../src/kook/quota-guard.js';
import { SecretBox, fingerprintSecret, maskSecret } from '../../src/security/secret-box.js';
import { AuditLogStore } from '../../src/storage/audit-log-store.js';
import { BotInviteStore } from '../../src/storage/bot-invite-store.js';
import { BroadcastStore } from '../../src/storage/broadcast-store.js';
import { ChannelStore } from '../../src/storage/channel-store.js';
import { openDatabase } from '../../src/storage/db.js';
import { RetentionAlreadyRunningError } from '../../src/storage/data-retention.js';
import { GuildStore } from '../../src/storage/guild-store.js';
import { InviteCodeStore } from '../../src/storage/invite-code-store.js';
import { SharedKeyStore } from '../../src/storage/shared-key-store.js';
import { SystemSettingsStore } from '../../src/storage/system-settings-store.js';
import { UserBindingStore } from '../../src/storage/user-binding-store.js';

const PLAINTEXT_PUBG_BYOK = 'eyJhbGciOiJIUzI1NiJ9.byok_secret_value_XYZ9';
const PLAINTEXT_PUBG_SHARED_1 = 'eyJhbGciOiJIUzI1NiJ9.shared_key_one_ABCD';
const PLAINTEXT_PUBG_SHARED_2 = 'eyJhbGciOiJIUzI1NiJ9.shared_key_two_EFGH';
const PLAINTEXT_LLM_KEY = 'sk-llm-super-secret-value-12345678';
const BOT_TOKEN_SECRET = '1/BOTTOKEN/supersecretvalue';
const MASTER_KEY_HEX = 'a'.repeat(64);

function createAdminServer(deps: AdminApiDeps): Promise<{
  server: AdminHttpServer;
  baseUrl: string;
  secret: string;
  prefix: string;
}> {
  const secret = generateAdminSecret(32);
  const prefix = generateRandomPathPrefix(20);
  const { salt, hash } = hashAdminSecret(secret);
  const config: AdminApiFileConfig = {
    version: 1,
    enabled: true,
    host: '127.0.0.1',
    port: 0,
    pathPrefix: prefix,
    secretSalt: salt,
    secretHash: hash,
    corsOrigins: [],
    trustProxy: false,
    updatedAt: new Date().toISOString(),
  };
  const server = new AdminHttpServer({ config, deps });
  return server.start().then(() => ({
    server,
    baseUrl: `http://127.0.0.1:${server.getAddress()!.port}/${prefix}/api/v1`,
    secret,
    prefix,
  }));
}

async function apiReq<T = any>(
  baseUrl: string,
  secret: string,
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
): Promise<{ status: number; json: any; data: T }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${secret}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const json = await res.json();
  return { status: res.status, json, data: json.data as T };
}

describe('Admin API v1 routes (all 9 modules)', () => {
  let db: DatabaseSync;
  let secretBox: SecretBox;
  let channelStore: ChannelStore;
  let sharedKeyStore: SharedKeyStore;
  let systemSettingsStore: SystemSettingsStore;
  let botInviteStore: BotInviteStore;
  let guildStore: GuildStore;
  let inviteCodeStore: InviteCodeStore;
  let userBindingStore: UserBindingStore;
  let broadcastStore: BroadcastStore;
  let auditLogStore: AuditLogStore;
  let broadcastService: BroadcastService;
  let quotaGuard: KookQuotaGuard;
  let keyPool: PubgKeyPool;
  let server: AdminHttpServer;
  let baseUrl: string;
  let secret: string;
  let now: number;
  let fileChannels: AdminChannelConfigView[];
  let retentionRunning: boolean;
  let kookGetGuildList: ReturnType<typeof vi.fn>;
  let kookGetGuildView: ReturnType<typeof vi.fn>;
  let kookLeaveGuild: ReturnType<typeof vi.fn>;
  let verifyPubgApiKey: ReturnType<typeof vi.fn>;

  function buildDeps(profile: 'public' | 'private'): AdminApiDeps {
    return {
      db,
      deploymentProfile: profile,
      botVersion: '1.0.3',
      timezone: 'Asia/Shanghai',
      bindMode: 'loopback',
      kookAppIdConfigured: true,
      kookAppId: '998877',
      retentionPolicy: {
        matchCacheRetentionDays: 1,
        processedMatchRetentionDays: 15,
        dailyStatsRetentionMonths: 1,
        dataCleanupHour: 4,
      },
      systemNotifyChannelId: 'sys_notify_1',
      extraSecretsToRedact: () => [
        BOT_TOKEN_SECRET,
        MASTER_KEY_HEX,
        PLAINTEXT_PUBG_BYOK,
        PLAINTEXT_PUBG_SHARED_1,
        PLAINTEXT_PUBG_SHARED_2,
        PLAINTEXT_LLM_KEY,
      ],
      nowMs: () => now,
      channelStore,
      sharedKeyStore,
      systemSettingsStore,
      botInviteStore,
      guildStore,
      inviteCodeStore,
      userBindingStore,
      broadcastStore,
      auditLogStore,
      secretBox,
      pubgKeyPool: keyPool,
      quotaGuard,
      cardRenderer: {
        getMetrics: () => ({
          browserAlive: true,
          concurrency: 2,
          activeRenders: 0,
          highQueueDepth: 0,
          normalQueueDepth: 0,
          maxQueueSize: 120,
          avgRenderMs: 950,
          timeoutCount24h: 0,
        }),
      },
      wsClient: {
        getMetrics: () => ({
          connected: true,
          lastHeartbeatLatencyMs: 32,
          reconnectCount24h: 1,
        }),
      },
      kookClient: {
        getGuildList: kookGetGuildList,
        getGuildView: kookGetGuildView,
        leaveGuild: kookLeaveGuild,
        sendChannelMessage: async (ch) => ({ msgId: `msg_${ch}` }),
        deleteChannelMessage: async () => {},
      },
      getBotIdentity: () => ({
        userId: '57655610',
        username: 'PUBG战绩助手',
        clientId: 'clientXYZ',
      }),
      verifyPubgApiKey,
      dataRetentionService: {
        getLastRunAtUtc: () => '2026-12-25T20:00:00.000Z',
        runOnce: () => {
          if (retentionRunning) {
            throw new RetentionAlreadyRunningError();
          }
          return {
            ranAtUtc: new Date(now).toISOString(),
            deletedMatchCache: 3,
            deletedProcessedMatches: 4,
            deletedDailyStats: 5,
            deletedDailySummaryPushes: 2,
            purgedExitedGuilds: 1,
            prunedAuditLogs: 6,
            prunedBroadcastJobs: 1,
            executedAtIso: new Date(now).toISOString(),
            matchReportCacheDeleted: 3,
            terminalErrorsCleared: 0,
            processedMatchesDeleted: 4,
            dailyStatsDeleted: 5,
            dailySummaryMetaDeleted: 0,
            monthlySentMetaDeleted: 0,
            totalDeletedRows: 21,
            purgedChannelMonths: [],
            skippedChannelMonths: [],
            autoVacuumMode: 2,
            freelistCountBeforeVacuum: 0,
            incrementalVacuumRan: false,
            walCheckpointed: true,
            optimized: true,
            durationMs: 12,
          };
        },
      },
      archiveBackupService: {
        getLastBackupAt: () => '2026-12-25T19:30:00.000Z',
      },
      broadcastService,
      telemetryConcurrency: 3,
      listAllChannels: () => [
        ...fileChannels,
        ...channelStore.listAll().map((c) => ({
          channelId: c.channelId,
          guildId: c.guildId,
          channelName: c.channelName,
          source: c.source,
          enabled: c.enabled,
          autoPushPaused: false,
          tier: c.tier,
          sizeTier: c.sizeTier,
          maxAutoWatch: c.maxAutoWatch,
          useSharedPubgPool: c.useSharedPubgPool,
          sharedPubgKeyId: c.sharedPubgKeyId,
          pubgPlatform: c.pubgPlatform,
          pubgApiKey: c.pubgApiKey,
          useDefaultPubgKey: c.useDefaultPubgKey,
          llmApiKey: c.llmApiKey,
          useDefaultLlm: c.useDefaultLlm,
          adviceMode: c.adviceMode,
          dailySummaryEnabled: c.dailySummaryEnabled,
          monthlySummaryEnabled: c.monthlySummaryEnabled,
          pollIntervalSec: c.pollIntervalSec,
          pollActiveIdleMinutes: c.pollActiveIdleMinutes,
          maxMatchAgeMinutes: c.maxMatchAgeMinutes,
          includeIbr: c.includeIbr,
          includeArcade: c.includeArcade,
          includeCustom: c.includeCustom,
          timezone: c.timezone,
          llmBaseUrl: c.llmBaseUrl,
          llmModel: c.llmModel,
          llmScope: c.llmScope,
          llmStyle: c.llmStyle,
          allowPrivateLlmUrl: c.allowPrivateLlmUrl,
          dailyMsgCap: c.dailyMsgCap,
          ownerKookId: c.ownerKookId,
          adminKookIds: c.adminKookIds,
          inviteCodeUsed: c.inviteCodeUsed,
          hibernatedAt: c.hibernatedAt,
          lastMatchAt: c.lastMatchAt,
          lastCommandAt: c.lastCommandAt,
          createdAt: c.createdAt,
          updatedAt: c.updatedAt,
        })),
      ],
      getChannelRuntimeSnapshot: (chId) =>
        chId === 'ch_dyn_byok'
          ? { status: 'running', llmCircuitState: 'closed', pushedCount: 12, lastError: null }
          : { status: 'auth_error', lastError: `Bad key ${PLAINTEXT_PUBG_BYOK}` },
      reloadFileChannels: async () => ({
        added: ['ch_file_2'],
        updated: [],
        removed: [],
        unchanged: ['ch_file_1'],
        skippedOverCapacity: [],
        totalFileChannels: 2,
      }),
    };
  }

  beforeEach(async () => {
    now = Date.parse('2026-12-26T05:30:00.000Z');
    db = openDatabase(':memory:');
    secretBox = new SecretBox(Buffer.from(MASTER_KEY_HEX, 'hex'));
    const iso = () => new Date(now).toISOString();
    channelStore = new ChannelStore(db, secretBox, iso);
    sharedKeyStore = new SharedKeyStore(db, iso);
    systemSettingsStore = new SystemSettingsStore(db, iso);
    botInviteStore = new BotInviteStore(db, iso);
    guildStore = new GuildStore(db, iso);
    inviteCodeStore = new InviteCodeStore(db, iso);
    userBindingStore = new UserBindingStore(db, iso);
    broadcastStore = new BroadcastStore(db, iso);
    auditLogStore = new AuditLogStore(db, iso);
    quotaGuard = new KookQuotaGuard({ dailyLimit: 10000, nowMs: () => now });
    keyPool = new PubgKeyPool({ nowMs: () => now });
    retentionRunning = false;
    fileChannels = [];
    kookGetGuildList = vi.fn(async () => ({
      items: [
        {
          id: 'g_sync_1',
          name: '同步测试服',
          userId: 'owner_1',
          icon: 'https://img.kookapp.cn/icon.png',
          defaultChannelId: 'ch_def_1',
        },
      ],
      meta: { page: 1, pageTotal: 1, pageSize: 50, total: 1 },
    }));
    kookGetGuildView = vi.fn(async () => {
      throw new Error('upstream down');
    });
    kookLeaveGuild = vi.fn(async () => {});
    verifyPubgApiKey = vi.fn(async () => ({ ok: true, status: 200, rateLimitRpm: 10 }));

    broadcastService = new BroadcastService({
      broadcastStore,
      kookClient: {
        sendChannelMessage: async (ch) => ({ msgId: `msg_${ch}` }),
        deleteChannelMessage: async () => {},
      },
      listCandidateChannels: () => [],
      systemNotifyChannelId: 'sys_notify_1',
      getQuotaSnapshot: () => quotaGuard.getSnapshot(),
      sleepMs: async () => {},
    });

    // Seed channels
    channelStore.insertChannel({
      channelId: 'ch_dyn_byok',
      guildId: 'g_1',
      channelName: '自带Key战绩群',
      ownerKookId: 'owner_1',
      tier: 'byok_standard',
      sizeTier: 'small',
      maxAutoWatch: 20,
      pubgApiKey: PLAINTEXT_PUBG_BYOK,
      llmApiKey: PLAINTEXT_LLM_KEY,
      adviceMode: 'llm',
      llmBaseUrl: 'https://api.openai.com/v1',
      llmModel: 'gpt-4o-mini',
    });

    const created = await createAdminServer(buildDeps('public'));
    server = created.server;
    baseUrl = created.baseUrl;
    secret = created.secret;
  });

  afterEach(async () => {
    await server.stop();
    await broadcastService.stop();
    db.close();
  });

  it('GET /meta returns contract shape without reload_file_channels in public mode, includes it in private', async () => {
    const res = await apiReq(baseUrl, secret, 'GET', '/meta');
    expect(res.status).toBe(200);
    expect(res.data.apiVersion).toBe('1.0');
    expect(res.data.deploymentProfile).toBe('public');
    expect(res.data.capabilities).not.toContain('reload_file_channels');
    expect(res.data.botIdentity.clientId).toBe('clientXYZ');
    expect(res.data.botIdentity.appIdConfigured).toBe(true);
    expect(res.data.adminApi.bindMode).toBe('loopback');
    expect(res.data.kookQuotaResetUtc).toBe('2026-12-27T04:00:00.000Z');

    // Public mode reload-channels -> 409 CONFLICT
    const reloadPublic = await apiReq(baseUrl, secret, 'POST', '/system/actions/reload-channels', {});
    expect(reloadPublic.status).toBe(409);
    expect(reloadPublic.json.error.code).toBe('CONFLICT');

    // Private mode includes reload_file_channels and succeeds
    const priv = await createAdminServer(buildDeps('private'));
    try {
      const privMeta = await apiReq(priv.baseUrl, priv.secret, 'GET', '/meta');
      expect(privMeta.data.capabilities).toContain('reload_file_channels');
      const privReload = await apiReq(
        priv.baseUrl,
        priv.secret,
        'POST',
        '/system/actions/reload-channels',
        {},
      );
      expect(privReload.status).toBe(200);
      expect(privReload.data.added).toEqual(['ch_file_2']);
    } finally {
      await priv.server.stop();
    }
  });

  it('GET /overview, GET/PATCH /system/settings (403 on retentionPolicy), run-retention 409, and pause-shared-pool', async () => {
    const ov = await apiReq(baseUrl, secret, 'GET', '/overview');
    expect(ov.status).toBe(200);
    expect(ov.data.kookQuota.dailyLimit).toBe(10000);
    expect(ov.data.system.sqlite.schemaVersion).toBe(4);
    expect(ov.data.system.playwright.concurrency).toBe(2);
    expect(ov.data.system.ws.lastHeartbeatLatencyMs).toBe(32);

    const getSettings = await apiReq(baseUrl, secret, 'GET', '/system/settings');
    expect(getSettings.status).toBe(200);
    expect(getSettings.data.retentionPolicy.envReadOnly).toBe(true);

    // Modifying retentionPolicy -> 403 FORBIDDEN_ACTION
    const forbidden = await apiReq(baseUrl, secret, 'PATCH', '/system/settings', {
      retentionPolicy: { matchCacheRetentionDays: 30 },
    });
    expect(forbidden.status).toBe(403);
    expect(forbidden.json.error.code).toBe('FORBIDDEN_ACTION');

    // Valid hot update persists to DB
    const updated = await apiReq(baseUrl, secret, 'PATCH', '/system/settings', {
      maintenanceMode: true,
      limits: { maxActiveChannels: 88 },
    });
    expect(updated.status).toBe(200);
    expect(updated.data.maintenanceMode).toBe(true);
    expect(updated.data.limits.maxActiveChannels).toBe(88);

    // run-retention success & 409 when already running
    const retOk = await apiReq(baseUrl, secret, 'POST', '/system/actions/run-retention', {});
    expect(retOk.status).toBe(200);
    expect(retOk.data.purgedExitedGuilds).toBe(1);
    retentionRunning = true;
    const retConflict = await apiReq(baseUrl, secret, 'POST', '/system/actions/run-retention', {});
    expect(retConflict.status).toBe(409);

    // pause-shared-pool
    const pause = await apiReq(baseUrl, secret, 'POST', '/system/actions/pause-shared-pool', {
      paused: true,
      reason: 'spike',
    });
    expect(pause.status).toBe(200);
    expect(pause.data.sharedPoolPaused).toBe(true);
  });

  it('supports bot-invites CRUD with OAuth2 URL presets and duplicate stateTag 409', async () => {
    const createRes = await apiReq(baseUrl, secret, 'POST', '/bot-invites', {
      label: 'NGA宣传链接',
      permissions: 30720,
      stateTag: 'nga_2026',
      maxJoins: 50,
    });
    expect(createRes.status).toBe(201);
    expect(createRes.data.inviteUrl).toBe(
      'https://www.kookapp.cn/app/oauth2/authorize?id=998877&permissions=30720&client_id=clientXYZ&redirect_uri=&scope=bot&state=nga_2026',
    );

    const noAppIdServer = await createAdminServer({
      ...buildDeps('public'),
      kookAppIdConfigured: false,
      kookAppId: null,
    });
    try {
      const nullUrlRes = await apiReq(
        noAppIdServer.baseUrl,
        noAppIdServer.secret,
        'GET',
        '/bot-invites',
      );
      expect(nullUrlRes.status).toBe(200);
      expect(nullUrlRes.data.appIdConfigured).toBe(false);
      expect(nullUrlRes.data.items[0].inviteUrl).toBeNull();
    } finally {
      await noAppIdServer.server.stop();
    }

    const dupRes = await apiReq(baseUrl, secret, 'POST', '/bot-invites', {
      label: 'dup',
      stateTag: 'nga_2026',
    });
    expect(dupRes.status).toBe(409);

    const listRes = await apiReq(baseUrl, secret, 'GET', '/bot-invites');
    expect(listRes.status).toBe(200);
    expect(listRes.data.permissionPresets.map((p: any) => p.permissions)).toEqual([
      22528, 30720, 292864,
    ]);
    expect(listRes.data.items).toHaveLength(1);

    const patchRes = await apiReq(baseUrl, secret, 'PATCH', `/bot-invites/${createRes.data.id}`, {
      enabled: false,
    });
    expect(patchRes.status).toBe(200);
    expect(patchRes.data.enabled).toBe(false);

    const delRes = await apiReq(baseUrl, secret, 'DELETE', `/bot-invites/${createRes.data.id}`);
    expect(delRes.status).toBe(200);
    expect(delRes.data).toEqual({ deleted: true, id: createRes.data.id });
  });

  it('supports guilds refresh cooldown, detail graceful fallback, leave confirmation, and blacklist CRUD', async () => {
    const firstSync = await apiReq(baseUrl, secret, 'GET', '/guilds?refresh=true');
    expect(firstSync.status).toBe(200);
    expect(firstSync.data.items).toHaveLength(1);
    expect(kookGetGuildList).toHaveBeenCalledTimes(1);

    // Within 30s cooldown, refresh=true must not re-hit KOOK API
    const secondSync = await apiReq(baseUrl, secret, 'GET', '/guilds?refresh=true');
    expect(secondSync.status).toBe(200);
    expect(kookGetGuildList).toHaveBeenCalledTimes(1);

    // Detail gracefully degrades when KOOK guild/view fails
    const detail = await apiReq(baseUrl, secret, 'GET', '/guilds/g_sync_1');
    expect(detail.status).toBe(200);
    expect(detail.data.kookSyncError).toBeTruthy();

    // Leave with wrong confirmGuildId -> 400
    const badLeave = await apiReq(baseUrl, secret, 'POST', '/guilds/g_sync_1/leave', {
      confirmGuildId: 'wrong_id',
    });
    expect(badLeave.status).toBe(400);

    const goodLeave = await apiReq(baseUrl, secret, 'POST', '/guilds/g_sync_1/leave', {
      confirmGuildId: 'g_sync_1',
      addToBlacklist: true,
      reason: 'spam',
    });
    expect(goodLeave.status).toBe(200);
    expect(goodLeave.data.leftKookGuild).toBe(true);
    expect(goodLeave.data.blacklisted).toBe(true);
    expect(kookLeaveGuild).toHaveBeenCalledWith('g_sync_1');

    // Duplicate blacklist -> 409
    const dupBl = await apiReq(baseUrl, secret, 'POST', '/blacklist/guilds', {
      guildId: 'g_sync_1',
    });
    expect(dupBl.status).toBe(409);

    const listBl = await apiReq(baseUrl, secret, 'GET', '/blacklist/guilds');
    expect(listBl.status).toBe(200);
    expect(listBl.data).toHaveLength(1);

    const delBl = await apiReq(baseUrl, secret, 'DELETE', '/blacklist/guilds/g_sync_1');
    expect(delBl.status).toBe(200);
  });

  it('enforces channel status priority, secret zero-egress, tier maxAutoWatch cap, mutual exclusion, and read-only file channel 409', async () => {
    // Add file-managed channel and exited guild channel
    fileChannels.push({
      channelId: 'ch_file_1',
      guildId: 'g_file',
      channelName: '文件托管频道',
      source: 'file',
      enabled: true,
      autoPushPaused: false,
      tier: 'byok_standard',
      sizeTier: 'small',
      maxAutoWatch: 20,
      useSharedPubgPool: false,
      sharedPubgKeyId: null,
      pubgPlatform: 'steam',
      pubgApiKey: PLAINTEXT_PUBG_BYOK,
      useDefaultPubgKey: false,
      llmApiKey: null,
      useDefaultLlm: false,
      adviceMode: 'rules',
      dailySummaryEnabled: true,
      monthlySummaryEnabled: true,
      pollIntervalSec: 120,
      pollActiveIdleMinutes: 26,
      maxMatchAgeMinutes: 60,
      includeIbr: true,
      includeArcade: false,
      includeCustom: false,
      timezone: 'Asia/Shanghai',
      llmBaseUrl: null,
      llmModel: null,
      llmScope: 'both',
      llmStyle: 'balanced',
      allowPrivateLlmUrl: true,
      dailyMsgCap: 400,
      ownerKookId: null,
      adminKookIds: [],
      inviteCodeUsed: null,
      hibernatedAt: '2026-12-01T00:00:00.000Z',
      lastMatchAt: null,
      lastCommandAt: null,
      createdAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
    });
    guildStore.upsertGuild({ guildId: 'g_file', name: '文件服' });
    guildStore.markExited(
      'g_file',
      '2026-12-20T00:00:00.000Z',
      '2026-12-27T00:00:00.000Z',
    );

    const listRes = await apiReq(baseUrl, secret, 'GET', '/channels');
    expect(listRes.status).toBe(200);
    const fileItem = listRes.data.find((c: any) => c.channelId === 'ch_file_1');
    // exited > hibernated > runtime auth_error
    expect(fileItem.status).toBe('exited');
    expect(fileItem.readOnlyConfig).toBe(true);

    // Clear exited -> hibernated > runtime auth_error
    guildStore.clearExited('g_file');
    const detailFile = await apiReq(baseUrl, secret, 'GET', '/channels/ch_file_1');
    expect(detailFile.data.status).toBe('hibernated');

    // Secret summary strictly uses fingerprintSecret + maskSecret
    const detailDyn = await apiReq(baseUrl, secret, 'GET', '/channels/ch_dyn_byok');
    expect(detailDyn.data.pubgKey).toEqual({
      configured: true,
      source: 'custom',
      fingerprint: fingerprintSecret(PLAINTEXT_PUBG_BYOK),
      maskedPreview: maskSecret(PLAINTEXT_PUBG_BYOK),
    });
    expect(detailDyn.data.llmKey).toEqual({
      configured: true,
      source: 'custom',
      fingerprint: fingerprintSecret(PLAINTEXT_LLM_KEY),
      maskedPreview: maskSecret(PLAINTEXT_LLM_KEY),
    });

    // Editing read-only field on file channel -> 409 READ_ONLY_FILE_CHANNEL
    const roEdit = await apiReq(baseUrl, secret, 'PATCH', '/channels/ch_file_1', {
      pollIntervalSec: 300,
    });
    expect(roEdit.status).toBe(409);
    expect(roEdit.json.error.code).toBe('READ_ONLY_FILE_CHANNEL');

    // Editing autoPushPaused/wake on file channel -> 200
    const roPause = await apiReq(baseUrl, secret, 'PATCH', '/channels/ch_file_1', {
      autoPushPaused: true,
      wake: true,
    });
    expect(roPause.status).toBe(200);

    // Deleting file channel -> 409 READ_ONLY_FILE_CHANNEL
    const roDel = await apiReq(baseUrl, secret, 'DELETE', '/channels/ch_file_1', {
      confirmChannelId: 'ch_file_1',
    });
    expect(roDel.status).toBe(409);
    expect(roDel.json.error.code).toBe('READ_ONLY_FILE_CHANNEL');

    // Dynamic channel validations: maxAutoWatch cap, empty string secret, mutual exclusion
    const overCap = await apiReq(baseUrl, secret, 'PATCH', '/channels/ch_dyn_byok', {
      tier: 'shared_trial',
      maxAutoWatch: 11,
    });
    expect(overCap.status).toBe(400);
    expect(overCap.json.error.code).toBe('INVALID_PARAMS');

    const emptyKey = await apiReq(baseUrl, secret, 'PATCH', '/channels/ch_dyn_byok', {
      pubgApiKey: '',
    });
    expect(emptyKey.status).toBe(400);

    const mutualExcl = await apiReq(baseUrl, secret, 'PATCH', '/channels/ch_dyn_byok', {
      useSharedPubgPool: true,
      pubgApiKey: 'some-plaintext-key',
    });
    expect(mutualExcl.status).toBe(400);

    const resetHealth = await apiReq(baseUrl, secret, 'POST', '/channels/ch_dyn_byok/reset-health');
    expect(resetHealth.status).toBe(200);

    // Delete dynamic channel requires exact confirmChannelId
    const badDel = await apiReq(baseUrl, secret, 'DELETE', '/channels/ch_dyn_byok', {
      confirmChannelId: 'wrong',
    });
    expect(badDel.status).toBe(400);
    const okDel = await apiReq(baseUrl, secret, 'DELETE', '/channels/ch_dyn_byok', {
      confirmChannelId: 'ch_dyn_byok',
      purgeData: true,
    });
    expect(okDel.status).toBe(200);
    expect(channelStore.findByChannelId('ch_dyn_byok')).toBeNull();
  });

  it('supports shared-keys CRUD, verify probe, and DELETE only via ?force=true query param', async () => {
    // verifyBeforeSave returning 401 -> 400 INVALID_PARAMS
    verifyPubgApiKey.mockResolvedValueOnce({ ok: false, status: 401, error: 'Unauthorized' });
    const badKey = await apiReq(baseUrl, secret, 'POST', '/shared-keys', {
      label: '坏Key',
      apiKey: 'bad_pubg_key_value',
      verifyBeforeSave: true,
    });
    expect(badKey.status).toBe(400);
    expect(badKey.json.error.details.pubgStatus).toBe(401);

    // Create shared key 1
    const k1 = await apiReq(baseUrl, secret, 'POST', '/shared-keys', {
      label: '共享主Key',
      apiKey: PLAINTEXT_PUBG_SHARED_1,
      configuredRpm: 10,
      verifyBeforeSave: true,
    });
    expect(k1.status).toBe(201);
    expect(k1.data.keySummary).toEqual({
      configured: true,
      source: 'custom',
      fingerprint: fingerprintSecret(PLAINTEXT_PUBG_SHARED_1),
      maskedPreview: maskSecret(PLAINTEXT_PUBG_SHARED_1),
    });

    // Duplicate fingerprint -> 409 CONFLICT
    const dup = await apiReq(baseUrl, secret, 'POST', '/shared-keys', {
      label: '重复',
      apiKey: PLAINTEXT_PUBG_SHARED_1,
      verifyBeforeSave: false,
    });
    expect(dup.status).toBe(409);

    // Mount a channel on k1
    channelStore.insertChannel({
      channelId: 'ch_shared_1',
      guildId: 'g_s',
      ownerKookId: 'u_s',
      tier: 'shared_trial',
      maxAutoWatch: 10,
      useSharedPubgPool: true,
      sharedPubgKeyId: k1.data.id,
    });

    // DELETE without ?force=true (even if body tries to smuggle force:true!) -> 409 CONFLICT
    const blockedDel = await apiReq(baseUrl, secret, 'DELETE', `/shared-keys/${k1.data.id}`, {
      force: true,
    });
    expect(blockedDel.status).toBe(409);

    // Verify endpoint updates observedRpmLimit
    verifyPubgApiKey.mockResolvedValueOnce({ ok: true, status: 200, rateLimitRpm: 20 });
    const verifyRes = await apiReq(baseUrl, secret, 'POST', `/shared-keys/${k1.data.id}/verify`);
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.data.observedRpmLimit).toBe(20);

    // Add k2 so deleting k1 migrates ch_shared_1 to k2
    const k2 = await apiReq(baseUrl, secret, 'POST', '/shared-keys', {
      label: '备Key',
      apiKey: PLAINTEXT_PUBG_SHARED_2,
      verifyBeforeSave: false,
    });
    expect(k2.status).toBe(201);

    const migratedDel = await apiReq(baseUrl, secret, 'DELETE', `/shared-keys/${k1.data.id}`);
    expect(migratedDel.status).toBe(200);
    expect(migratedDel.data.migratedChannels).toBe(1);
    expect(channelStore.findByChannelId('ch_shared_1')?.sharedPubgKeyId).toBe(k2.data.id);

    // Now k2 is the last key with ch_shared_1 -> force via query param succeeds
    const forceDel = await apiReq(baseUrl, secret, 'DELETE', `/shared-keys/${k2.data.id}?force=true`);
    expect(forceDel.status).toBe(200);
    expect(forceDel.data.deleted).toBe(true);
    expect(channelStore.findByChannelId('ch_shared_1')?.sharedPubgKeyId).toBeNull();
  });

  it('supports invite-codes batch create (boundGuildId rule) and revoke with disableBoundChannels', async () => {
    const badBatch = await apiReq(baseUrl, secret, 'POST', '/invite-codes', {
      count: 2,
      boundGuildId: 'g_1',
    });
    expect(badBatch.status).toBe(400);

    const created = await apiReq(baseUrl, secret, 'POST', '/invite-codes', {
      count: 2,
      tier: 'vip',
      maxUses: 3,
      expireHours: 48,
      note: '活动码',
    });
    expect(created.status).toBe(201);
    expect(created.data.count).toBe(2);
    const code = created.data.items[0].code;

    channelStore.insertChannel({
      channelId: 'ch_invited',
      guildId: 'g_inv',
      ownerKookId: 'u_inv',
      inviteCodeUsed: code,
      tier: 'vip',
      pubgApiKey: PLAINTEXT_PUBG_BYOK,
    });

    const revoke = await apiReq(baseUrl, secret, 'POST', `/invite-codes/${code}/revoke`, {
      disableBoundChannels: true,
      reason: 'leak',
    });
    expect(revoke.status).toBe(200);
    expect(revoke.data.disabledChannelIds).toEqual(['ch_invited']);
    expect(revoke.data.item.status).toBe('revoked');
    expect(channelStore.findByChannelId('ch_invited')?.enabled).toBe(false);
  });

  it('supports audit-logs result filter, lookup aggregation, and zero plaintext secret leaks across all GETs', async () => {
    userBindingStore.upsert({
      kookUserId: '11223344',
      accountId: 'acc_alpha',
      pubgName: 'AlphaPlayer',
      platform: 'steam',
      displayName: '阿杰',
    });
    db.prepare(
      `INSERT INTO channel_players (channel_id, account_id, pubg_name, platform, display_name, kook_user_id, is_active, auto_watch, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?, ?)`,
    ).run(
      'ch_dyn_byok',
      'acc_alpha',
      'AlphaPlayer',
      'steam',
      '阿杰',
      '11223344',
      new Date(now).toISOString(),
      new Date(now).toISOString(),
    );
    db.prepare(
      `INSERT INTO processed_matches (channel_id, match_id, roster_id, status, retry_count, last_error, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, ?)`,
    ).run(
      'ch_dyn_byok',
      'match_1',
      'roster_1',
      'failed',
      `Err ${PLAINTEXT_PUBG_BYOK}`,
      new Date(now).toISOString(),
    );

    auditLogStore.append({
      source: 'admin_api',
      actor: 'admin_api',
      action: 'channel.update',
      result: 'ok',
    });
    auditLogStore.append({
      source: 'system_security',
      actor: 'system',
      action: 'security.test_fail',
      result: 'failed',
      errorMessage: `leak ${PLAINTEXT_LLM_KEY}`,
    });

    const failedLogs = await apiReq(baseUrl, secret, 'GET', '/audit-logs?result=failed');
    expect(failedLogs.status).toBe(200);
    expect(failedLogs.data).toHaveLength(1);
    expect(failedLogs.data[0].result).toBe('failed');

    const lookup = await apiReq(baseUrl, secret, 'GET', '/lookup?q=alpha');
    expect(lookup.status).toBe(200);
    expect(lookup.data.globalBindings).toHaveLength(1);
    expect(lookup.data.channelPlayers).toHaveLength(1);

    // Exhaustive secret zero-egress scan across all GET endpoints
    const allResponses = await Promise.all([
      apiReq(baseUrl, secret, 'GET', '/meta'),
      apiReq(baseUrl, secret, 'GET', '/overview'),
      apiReq(baseUrl, secret, 'GET', '/system/settings'),
      apiReq(baseUrl, secret, 'GET', '/channels'),
      apiReq(baseUrl, secret, 'GET', '/channels/ch_dyn_byok'),
      apiReq(baseUrl, secret, 'GET', '/shared-keys'),
      apiReq(baseUrl, secret, 'GET', '/audit-logs'),
      apiReq(baseUrl, secret, 'GET', '/lookup?q=ch_dyn_byok'),
    ]);
    const serialized = allResponses.map((r) => JSON.stringify(r.json)).join('\n');
    for (const forbiddenSecret of [
      PLAINTEXT_PUBG_BYOK,
      PLAINTEXT_PUBG_SHARED_1,
      PLAINTEXT_PUBG_SHARED_2,
      PLAINTEXT_LLM_KEY,
      BOT_TOKEN_SECRET,
      MASTER_KEY_HEX,
    ]) {
      expect(serialized).not.toContain(forbiddenSecret);
    }

    // Confirm no HTTP endpoint mutates Admin API credentials/config
    const patchAdmin = await apiReq(baseUrl, secret, 'PATCH', '/admin-api', { enabled: false });
    expect(patchAdmin.status).toBe(404);
  });

  it('supports broadcast routes end-to-end (dryRun, card validation, create, detail, cancel, recall)', async () => {
    const badCard = await apiReq(baseUrl, secret, 'POST', '/broadcasts', {
      title: 'Bad card',
      contentType: 'card',
      content: '{"not":"array"}',
      target: { scope: 'all_active' },
      confirmSend: true,
    });
    expect(badCard.status).toBe(400);

    const dry = await apiReq(baseUrl, secret, 'POST', '/broadcasts', {
      title: 'Dry',
      contentType: 'kmarkdown',
      content: 'test',
      target: { scope: 'all_active' },
      dryRun: true,
    });
    expect(dry.status).toBe(200);
    expect(dry.data.dryRun).toBe(true);

    const testMsg = await apiReq(baseUrl, secret, 'POST', '/broadcasts', {
      title: 'Test',
      contentType: 'kmarkdown',
      content: 'preview',
      target: { scope: 'all_active' },
      testToSystemChannel: true,
    });
    expect(testMsg.status).toBe(200);
    expect(testMsg.data.testSent).toBe(true);

    const created = await apiReq(baseUrl, secret, 'POST', '/broadcasts', {
      title: 'Real',
      contentType: 'kmarkdown',
      content: 'hello',
      target: { scope: 'channel_ids', channelIds: ['ch_missing'] },
      confirmSend: true,
    });
    expect(created.status).toBe(202);

    const list = await apiReq(baseUrl, secret, 'GET', '/broadcasts');
    expect(list.status).toBe(200);
    expect(list.data).toHaveLength(1);

    const detail = await apiReq(baseUrl, secret, 'GET', `/broadcasts/${created.data.id}`);
    expect(detail.status).toBe(200);
    expect(detail.data.deliveries).toEqual([]);

    const cancel = await apiReq(baseUrl, secret, 'POST', `/broadcasts/${created.data.id}/cancel`);
    expect(cancel.status).toBe(200);

    const recall = await apiReq(baseUrl, secret, 'POST', `/broadcasts/${created.data.id}/recall`, {
      confirmRecall: true,
    });
    expect(recall.status).toBe(202);
    expect(recall.data.recallQueuedCount).toBe(0);
  });

  it('QA regressions: blacklist leaveNow stops guild channels, getChannelUsedToday works beyond top 10, env-default keys report configured, and getBindMode is dynamic', async () => {
    // 1. Dynamic getBindMode
    let dynamicBindMode: 'loopback' | 'custom' = 'loopback';
    const dynamicMetaServer = await createAdminServer({
      ...buildDeps('public'),
      getBindMode: () => dynamicBindMode,
    });
    try {
      const m1 = await apiReq(dynamicMetaServer.baseUrl, dynamicMetaServer.secret, 'GET', '/meta');
      expect(m1.data.adminApi.bindMode).toBe('loopback');
      dynamicBindMode = 'custom';
      const m2 = await apiReq(dynamicMetaServer.baseUrl, dynamicMetaServer.secret, 'GET', '/meta');
      expect(m2.data.adminApi.bindMode).toBe('custom');
    } finally {
      await dynamicMetaServer.server.stop();
    }

    // 2. Env-default PUBG & LLM keys report source: 'env', configured: true (even with null plaintext)
    channelStore.insertChannel({
      channelId: 'ch_env_default',
      guildId: 'g_env',
      ownerKookId: 'u_env',
      useDefaultPubgKey: true,
      pubgApiKey: null,
      adviceMode: 'llm',
      useDefaultLlm: true,
      llmApiKey: null,
    });
    channelStore.insertChannel({
      channelId: 'ch_rules_default_llm',
      guildId: 'g_env',
      ownerKookId: 'u_env',
      useDefaultPubgKey: false,
      pubgApiKey: null,
      adviceMode: 'rules',
      useDefaultLlm: true,
      llmApiKey: null,
    });

    // 3. quotaGuard.getChannelUsedToday resolves channels outside topChannels (top 10 cap)
    const getChannelUsedToday = vi.fn((chId: string) => (chId === 'ch_env_default' ? 42 : 0));
    const quotaServer = await createAdminServer({
      ...buildDeps('public'),
      quotaGuard: {
        getSnapshot: () => ({
          windowStartUtc: '2026-12-26T04:00:00.000Z',
          windowResetUtc: '2026-12-27T04:00:00.000Z',
          dailyLimit: 10000,
          billedCount: 500,
          discountedReplyCount: 0,
          freeTempCount: 0,
          estimatedEffectiveUsed: 500,
          usageRatio: 0.05,
          guardLevel: 'normal',
          topChannels: [],
        }),
        getChannelUsedToday,
      },
    });
    try {
      const chList = await apiReq(quotaServer.baseUrl, quotaServer.secret, 'GET', '/channels');
      expect(chList.status).toBe(200);
      const envCh = chList.data.find((c: any) => c.channelId === 'ch_env_default');
      expect(envCh.dailyMsgUsedToday).toBe(42);
      expect(envCh.pubgKey).toEqual({
        configured: true,
        source: 'env',
        fingerprint: null,
        maskedPreview: null,
      });
      expect(envCh.llmKey).toEqual({
        configured: true,
        source: 'env',
        fingerprint: null,
        maskedPreview: null,
      });
      const rulesCh = chList.data.find((c: any) => c.channelId === 'ch_rules_default_llm');
      expect(rulesCh.llmKey).toEqual({
        configured: false,
        source: 'none',
        fingerprint: null,
        maskedPreview: null,
      });

      const chDetail = await apiReq(
        quotaServer.baseUrl,
        quotaServer.secret,
        'GET',
        '/channels/ch_env_default',
      );
      expect(chDetail.status).toBe(200);
      expect(chDetail.data.dailyMsgUsedToday).toBe(42);
      expect(getChannelUsedToday).toHaveBeenCalledWith('ch_env_default');
    } finally {
      await quotaServer.server.stop();
    }

    // 4a. POST /blacklist/guilds leaveNow=true invokes onGuildLeft when provided
    const onGuildLeft = vi.fn(async () => ({ stoppedChannels: 1 }));
    const blHookServer = await createAdminServer({
      ...buildDeps('public'),
      onGuildLeft,
    });
    try {
      const res = await apiReq(blHookServer.baseUrl, blHookServer.secret, 'POST', '/blacklist/guilds', {
        guildId: 'g_bl_hook',
        leaveNow: true,
        reason: 'abuse',
      });
      expect(res.status).toBe(201);
      expect(res.data.leftKookGuild).toBe(true);
      expect(onGuildLeft).toHaveBeenCalledWith('g_bl_hook', {
        purgeLocalData: false,
        addToBlacklist: false,
        reason: 'abuse',
      });
      expect(guildStore.getById('g_bl_hook')).toBeNull();
    } finally {
      await blHookServer.server.stop();
    }

    // 4b. POST /blacklist/guilds leaveNow=true falls back to stopChannel + setEnabled(false)
    channelStore.insertChannel({
      channelId: 'ch_bl_fb',
      guildId: 'g_bl_fb',
      ownerKookId: 'u_fb',
      pubgApiKey: PLAINTEXT_PUBG_BYOK,
    });
    guildStore.upsertGuild({ guildId: 'g_bl_fb', name: '待拉黑服' });
    const stopChannel = vi.fn(async () => {});
    const blFallbackServer = await createAdminServer({
      ...buildDeps('public'),
      stopChannel,
    });
    try {
      const res = await apiReq(
        blFallbackServer.baseUrl,
        blFallbackServer.secret,
        'POST',
        '/blacklist/guilds',
        { guildId: 'g_bl_fb', leaveNow: true },
      );
      expect(res.status).toBe(201);
      expect(res.data.leftKookGuild).toBe(true);
      expect(stopChannel).toHaveBeenCalledWith('ch_bl_fb');
      expect(channelStore.findByChannelId('ch_bl_fb')?.enabled).toBe(false);
      expect(guildStore.getById('g_bl_fb')?.exitedAt).not.toBeNull();
    } finally {
      await blFallbackServer.server.stop();
    }
  });
});
