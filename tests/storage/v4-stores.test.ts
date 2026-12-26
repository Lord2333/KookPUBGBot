import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../../src/storage/db.js';
import { UserBindingStore } from '../../src/storage/user-binding-store.js';
import { DailySummaryPushStore } from '../../src/storage/daily-summary-push-store.js';
import { SharedKeyDuplicateError, SharedKeyStore } from '../../src/storage/shared-key-store.js';
import {
  ForbiddenSystemSettingError,
  SYSTEM_SETTING_KEYS,
  SystemSettingsStore,
} from '../../src/storage/system-settings-store.js';
import {
  BotInviteDuplicateStateTagError,
  BotInviteStore,
} from '../../src/storage/bot-invite-store.js';
import {
  GuildAlreadyBlacklistedError,
  GuildStore,
} from '../../src/storage/guild-store.js';
import { BroadcastStore } from '../../src/storage/broadcast-store.js';
import { AuditLogStore } from '../../src/storage/audit-log-store.js';

describe('v4 SQLite stores (RF-1)', () => {
  const openDbs: DatabaseSync[] = [];
  const tempDirs: string[] = [];

  function createDb(): DatabaseSync {
    const db = openDatabase(':memory:');
    openDbs.push(db);
    return db;
  }

  function makeTempDir(prefix = 'kook-v4-stores-'): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop()!.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  describe('UserBindingStore', () => {
    it('supports upsert, lookups by kookUserId/accountId/pubgName, search, delete, and countAll', () => {
      const db = createDb();
      let tick = 0;
      const nowIso = () => new Date(Date.parse('2026-12-26T00:00:00.000Z') + tick++ * 1000).toISOString();
      const store = new UserBindingStore(db, nowIso);

      expect(store.countAll()).toBe(0);
      expect(store.getByKookUserId('100001')).toBeNull();

      const alice = store.upsert({
        kookUserId: '100001',
        accountId: 'acc-alice',
        pubgName: 'AlicePro',
        platform: 'steam',
        displayName: '阿丽',
      });
      expect(alice.displayName).toBe('阿丽');
      expect(alice.createdAt).toBe(alice.updatedAt);

      store.upsert({
        kookUserId: '100002',
        accountId: 'acc-bob',
        pubgName: 'Bob_FPS',
        platform: 'kakao',
        displayName: '老K',
      });
      expect(store.countAll()).toBe(2);

      // Updating same account preserves displayName when omitted
      const aliceRenamed = store.upsert({
        kookUserId: '100001',
        accountId: 'acc-alice',
        pubgName: 'AliceNew',
        platform: 'steam',
      });
      expect(aliceRenamed.pubgName).toBe('AliceNew');
      expect(aliceRenamed.displayName).toBe('阿丽');
      expect(aliceRenamed.createdAt).toBe(alice.createdAt);

      // Switching to a different account without displayName clears stale nickname
      const aliceSwitched = store.upsert({
        kookUserId: '100001',
        accountId: 'acc-alice-alt',
        pubgName: 'AliceAlt',
      });
      expect(aliceSwitched.displayName).toBeNull();
      expect(store.findByAccountId('acc-alice')).toHaveLength(0);
      expect(store.findByAccountId('acc-alice-alt')).toHaveLength(1);

      expect(store.findByPubgName('alicealt')).toHaveLength(1);
      expect(store.findByPubgName('bob_fps', 'steam')).toHaveLength(0);
      expect(store.findByPubgName('bob_fps', 'kakao')).toHaveLength(1);

      expect(store.search('老K').map((r) => r.kookUserId)).toEqual(['100002']);
      expect(store.search('acc-alice-alt').map((r) => r.kookUserId)).toEqual(['100001']);
      expect(store.search('100002').map((r) => r.pubgName)).toEqual(['Bob_FPS']);
      // LIKE wildcards must be escaped
      expect(store.search('%')).toHaveLength(0);

      expect(store.deleteByKookUserId('100002')).toBe(true);
      expect(store.deleteByKookUserId('100002')).toBe(false);
      expect(store.countAll()).toBe(1);
    });
  });

  describe('DailySummaryPushStore', () => {
    it('records pushes, lists by gamingDate, reuses matching asset URL within maxAgeMs, and batch-purges by month', () => {
      const db = createDb();
      let nowMs = Date.parse('2026-12-26T10:00:00.000Z');
      const store = new DailySummaryPushStore(db, () => nowMs);

      const p1 = store.recordPush({
        channelId: 'ch-1',
        gamingDate: '2026-12-26',
        scope: 'group',
        groupKey: 'grp-abc',
        coveredMatchIds: ['m-2', 'm-1', 'm-2'],
        latestFinishedAtMs: nowMs - 1800_000,
        uploadedAssetUrl: 'https://img.kookapp.cn/assets/card1.png',
        triggerType: 'manual_today',
      });
      expect(p1.coveredMatchIds).toEqual(['m-1', 'm-2']);

      nowMs += 60_000;
      store.recordPush({
        channelId: 'ch-1',
        gamingDate: '2026-12-26',
        scope: 'group',
        groupKey: 'grp-xyz',
        coveredMatchIds: ['m-3'],
        latestFinishedAtMs: nowMs - 1200_000,
        uploadedAssetUrl: null,
        triggerType: 'auto_idle',
      });

      const list = store.listByGamingDate('ch-1', '2026-12-26');
      expect(list).toHaveLength(2);
      expect(list[0]?.groupKey).toBe('grp-xyz');

      // Exact match set (order independent) within 10 minutes returns cached URL
      expect(
        store.findRecentMatchingUrl(
          'ch-1',
          '2026-12-26',
          'group',
          'grp-abc',
          ['m-2', 'm-1'],
          10 * 60_000,
          nowMs,
        ),
      ).toBe('https://img.kookapp.cn/assets/card1.png');

      // Different matchIds returns null
      expect(
        store.findRecentMatchingUrl(
          'ch-1',
          '2026-12-26',
          'group',
          'grp-abc',
          ['m-1', 'm-2', 'm-4'],
          10 * 60_000,
          nowMs,
        ),
      ).toBeNull();

      // Expired past maxAgeMs returns null
      expect(
        store.findRecentMatchingUrl(
          'ch-1',
          '2026-12-26',
          'group',
          'grp-abc',
          ['m-1', 'm-2'],
          10 * 60_000,
          nowMs + 10 * 60_000,
        ),
      ).toBeNull();

      // Older month batch delete
      store.recordPush({
        channelId: 'ch-1',
        gamingDate: '2026-10-05',
        scope: 'all',
        groupKey: 'all',
        coveredMatchIds: ['old-1'],
        latestFinishedAtMs: 1000,
        triggerType: 'auto_idle',
      });
      store.recordPush({
        channelId: 'ch-1',
        gamingDate: '2026-10-20',
        scope: 'all',
        groupKey: 'all',
        coveredMatchIds: ['old-2'],
        latestFinishedAtMs: 2000,
        triggerType: 'auto_idle',
      });
      expect(DailySummaryPushStore.listDistinctChannelMonthsGlobal(db)).toEqual([
        { channelId: 'ch-1', yearMonth: '2026-10' },
        { channelId: 'ch-1', yearMonth: '2026-12' },
      ]);
      expect(DailySummaryPushStore.deleteChannelMonthBatchGlobal(db, 'ch-1', '2026-10', 1)).toBe(1);
      expect(DailySummaryPushStore.deleteChannelMonthBatchGlobal(db, 'ch-1', '2026-10', 1)).toBe(1);
      expect(DailySummaryPushStore.deleteChannelMonthBatchGlobal(db, 'ch-1', '2026-10', 1)).toBe(0);
      expect(store.listByGamingDate('2026-12-26'.replace(/.*/, 'ch-1'), '2026-12-26')).toHaveLength(2);
    });
  });

  describe('SharedKeyStore', () => {
    it('supports full CRUD, fingerprint uniqueness, listAssignable, markHealth, and updateObservedRpm', () => {
      const db = createDb();
      let tick = 0;
      const nowIso = () => new Date(Date.parse('2026-12-26T00:00:00.000Z') + tick++ * 1000).toISOString();
      const store = new SharedKeyStore(db, nowIso);

      const k1 = store.create({
        id: 'sk_1',
        label: 'Pool Key 1',
        apiKeyEnc: 'enc:v1:iv:tag:payload1',
        keyFingerprint: 'aabbccddeeff',
        configuredRpm: 10,
        enabled: true,
        healthStatus: 'healthy',
        lastVerifiedAt: '2026-12-26T00:00:00.000Z',
      });
      expect(k1.id).toBe('sk_1');
      expect(k1.observedRpmLimit).toBeNull();

      store.create({
        id: 'sk_2',
        label: 'Pool Key 2',
        apiKeyEnc: 'enc:v1:iv:tag:payload2',
        keyFingerprint: '112233445566',
        configuredRpm: 20,
        enabled: true,
        healthStatus: 'rate_limited',
        lastVerifiedAt: null,
      });

      store.create({
        id: 'sk_3',
        label: 'Disabled Key',
        apiKeyEnc: 'enc:v1:iv:tag:payload3',
        keyFingerprint: '001122334455',
        configuredRpm: 10,
        enabled: false,
        healthStatus: 'healthy',
        lastVerifiedAt: null,
      });

      // Duplicate fingerprint rejected
      expect(() =>
        store.create({
          id: 'sk_dup',
          label: 'Dup',
          apiKeyEnc: 'enc:v1:x:y:z',
          keyFingerprint: 'aabbccddeeff',
          configuredRpm: 10,
          enabled: true,
          healthStatus: 'healthy',
          lastVerifiedAt: null,
        }),
      ).toThrow(SharedKeyDuplicateError);

      expect(store.listAll()).toHaveLength(3);
      expect(store.listAssignable().map((k) => k.id)).toEqual(['sk_1', 'sk_2']);
      expect(store.getById('sk_1')?.label).toBe('Pool Key 1');
      expect(store.getByFingerprint('112233445566')?.id).toBe('sk_2');

      expect(store.updateObservedRpm('sk_1', 30)).toBe(true);
      expect(store.getById('sk_1')?.observedRpmLimit).toBe(30);

      expect(store.markHealth('sk_1', 'auth_error', 'HTTP 401', '2026-12-26T00:05:00.000Z')).toBe(true);
      expect(store.getById('sk_1')).toMatchObject({
        healthStatus: 'auth_error',
        lastError: 'HTTP 401',
        lastVerifiedAt: '2026-12-26T00:05:00.000Z',
      });
      expect(store.listAssignable().map((k) => k.id)).toEqual(['sk_2']);

      const updated = store.update('sk_2', { label: 'Primary Key 2', configuredRpm: 60 });
      expect(updated).toMatchObject({ label: 'Primary Key 2', configuredRpm: 60 });

      expect(store.deleteById('sk_3')).toBe(true);
      expect(store.deleteById('sk_3')).toBe(false);
      expect(store.listAll()).toHaveLength(2);
    });
  });

  describe('SystemSettingsStore', () => {
    it('lets DB override envDefaults even for falsy values and forbids retentionPolicy keys', () => {
      const db = createDb();
      const store = new SystemSettingsStore(db, () => '2026-12-26T01:00:00.000Z');

      const mergedDefault = store.getMergedSettings({
        inviteCodeRequired: true,
        joinPolicy: 'token_only',
        limits: { maxActiveChannels: 120 },
      });
      expect(mergedDefault.inviteCodeRequired).toBe(true);
      expect(mergedDefault.joinPolicy).toBe('token_only');
      expect(mergedDefault.limits.maxActiveChannels).toBe(120);
      expect(mergedDefault.limits.idleHibernateDays).toBe(30);
      expect(mergedDefault).not.toHaveProperty('retentionPolicy');

      // Writing falsy DB value overrides envDefault truthy value
      store.set(SYSTEM_SETTING_KEYS.inviteCodeRequired, false, 'admin_api');
      store.set(SYSTEM_SETTING_KEYS.maintenanceMode, true, 'admin_api');
      store.set(SYSTEM_SETTING_KEYS.limits, { maxActiveChannels: 80 }, 'admin_api');
      store.set(SYSTEM_SETTING_KEYS.autoDmInvite, { bindToGuild: false, expireHours: 48 }, 'admin_api');

      expect(store.get<boolean>(SYSTEM_SETTING_KEYS.inviteCodeRequired)).toBe(false);
      expect(store.getAll()).toMatchObject({
        [SYSTEM_SETTING_KEYS.inviteCodeRequired]: false,
        [SYSTEM_SETTING_KEYS.maintenanceMode]: true,
      });

      const mergedAfter = store.getMergedSettings({
        inviteCodeRequired: true,
        maintenanceMode: false,
        joinPolicy: 'token_only',
        limits: { maxActiveChannels: 120, idleHibernateDays: 45 },
      });
      expect(mergedAfter.inviteCodeRequired).toBe(false);
      expect(mergedAfter.maintenanceMode).toBe(true);
      expect(mergedAfter.joinPolicy).toBe('token_only'); // untouched in DB -> keeps env default
      expect(mergedAfter.limits.maxActiveChannels).toBe(80);
      expect(mergedAfter.limits.idleHibernateDays).toBe(45);
      expect(mergedAfter.autoDmInvite.bindToGuild).toBe(false);
      expect(mergedAfter.autoDmInvite.expireHours).toBe(48);
      expect(mergedAfter.autoDmInvite.dailyGlobalCap).toBe(50);

      // Host-only retentionPolicy & secrets must be rejected unconditionally
      expect(() => store.set('retentionPolicy', { matchCacheDays: 99 }, 'admin_api')).toThrow(
        ForbiddenSystemSettingError,
      );
      expect(() => store.set('retention_policy', {}, 'admin_api')).toThrow(ForbiddenSystemSettingError);
      expect(() => store.set('kookBotToken', 'secret', 'admin_api')).toThrow(ForbiddenSystemSettingError);
      expect(() => store.set('configMasterKey', 'secret', 'admin_api')).toThrow(ForbiddenSystemSettingError);
    });
  });

  describe('BotInviteStore', () => {
    it('supports CRUD, unique stateTag enforcement, and atomic tryConsumeJoin with maxJoins/expiry/enabled checks', () => {
      const db = createDb();
      let nowIsoStr = '2026-12-26T00:00:00.000Z';
      const store = new BotInviteStore(db, () => nowIsoStr);

      const link = store.create({
        label: 'Community Campaign',
        permissions: 30720,
        stateTag: 'camp_2026',
        maxJoins: 2,
        expiresInHours: 2,
        defaultTier: 'shared_trial',
        bypassInviteCode: false,
      });
      expect(link.stateTag).toBe('camp_2026');
      expect(link.usedJoins).toBe(0);

      expect(() =>
        store.create({ label: 'Dup Tag', stateTag: 'camp_2026' }),
      ).toThrow(BotInviteDuplicateStateTagError);

      // Atomic consumption
      expect(store.tryConsumeJoin('camp_2026', nowIsoStr)?.usedJoins).toBe(1);
      expect(store.tryConsumeJoin('camp_2026', nowIsoStr)?.usedJoins).toBe(2);
      // Exhausted
      expect(store.tryConsumeJoin('camp_2026', nowIsoStr)).toBeNull();

      // Auto-generated tag & unlimited joins with expiry check
      const unlimited = store.create({ label: 'Partner Link', expiresInHours: 1, bypassInviteCode: true });
      expect(unlimited.stateTag).toMatch(/^ln_[a-z0-9]+$/);
      expect(store.tryConsumeJoin(unlimited.stateTag, '2026-12-26T00:30:00.000Z')?.usedJoins).toBe(1);
      expect(store.tryConsumeJoin(unlimited.stateTag, '2026-12-26T01:00:00.000Z')).toBeNull(); // expired

      // Disabled check
      const updated = store.update(unlimited.id, { enabled: false, expiresAt: null });
      expect(updated?.enabled).toBe(false);
      expect(store.tryConsumeJoin(unlimited.stateTag, '2026-12-26T00:30:00.000Z')).toBeNull();

      expect(store.listAll()).toHaveLength(2);
      expect(store.getById(link.id)?.label).toBe('Community Campaign');
      expect(store.deleteById(unlimited.id)).toBe(true);
      expect(store.deleteById(unlimited.id)).toBe(false);
    });
  });

  describe('GuildStore', () => {
    it('tracks exited grace period, clears exited_at/purge_after_at on re-join, and manages blacklist', () => {
      const db = createDb();
      let nowIsoStr = '2026-12-26T00:00:00.000Z';
      const store = new GuildStore(db, () => nowIsoStr);

      store.upsertGuild({
        guildId: 'g-1',
        name: 'Alpha Squad',
        ownerKookId: 'owner-1',
        defaultChannelId: 'ch-def-1',
        joinedAt: '2026-12-01T00:00:00.000Z',
        inviteStateTag: 'camp_2026',
      });
      store.upsertGuild({
        guildId: 'g-2',
        name: 'Beta Club',
        ownerKookId: 'owner-2',
      });

      expect(store.updateOnboardingDmStatus('g-1', 'dm_failed')).toBe(true);
      expect(store.getById('g-1')?.onboardingDmStatus).toBe('dm_failed');

      // Mark exited with 7-day purge window
      expect(
        store.markExited('g-1', '2026-12-20T00:00:00.000Z', '2026-12-27T00:00:00.000Z'),
      ).toBe(true);
      // Duplicate markExited preserves original exit/purge deadline (idempotent)
      expect(
        store.markExited('g-1', '2026-12-25T00:00:00.000Z', '2027-01-01T00:00:00.000Z'),
      ).toBe(true);
      expect(store.getById('g-1')).toMatchObject({
        exitedAt: '2026-12-20T00:00:00.000Z',
        purgeAfterAt: '2026-12-27T00:00:00.000Z',
      });

      expect(store.listExpiredExitedGuilds('2026-12-26T23:59:59.000Z')).toHaveLength(0);
      expect(store.listExpiredExitedGuilds('2026-12-27T00:00:00.000Z').map((g) => g.guildId)).toEqual(['g-1']);

      // Re-joining via clearExited forces both exited_at and purge_after_at to NULL
      expect(store.clearExited('g-1')).toBe(true);
      expect(store.getById('g-1')).toMatchObject({ exitedAt: null, purgeAfterAt: null });
      expect(store.listExpiredExitedGuilds('2027-12-01T00:00:00.000Z')).toHaveLength(0);

      // Re-joining via upsertGuild also forcibly clears exited_at and purge_after_at
      store.markExited('g-2', '2026-12-20T00:00:00.000Z', '2026-12-27T00:00:00.000Z');
      store.upsertGuild({ guildId: 'g-2', name: 'Beta Club Rejoined' });
      expect(store.getById('g-2')).toMatchObject({
        name: 'Beta Club Rejoined',
        exitedAt: null,
        purgeAfterAt: null,
      });

      // clearPurgeAfter keeps exited_at while clearing purge_after_at
      store.markExited('g-2', '2026-12-20T00:00:00.000Z', '2026-12-27T00:00:00.000Z');
      expect(store.clearPurgeAfter('g-2')).toBe(true);
      expect(store.getById('g-2')).toMatchObject({
        exitedAt: '2026-12-20T00:00:00.000Z',
        purgeAfterAt: null,
      });

      // Filtered listing
      const filtered = store.listFiltered({ search: 'alpha', onboardingDmStatus: 'dm_failed' });
      expect(filtered.total).toBe(1);
      expect(filtered.items[0]?.guildId).toBe('g-1');

      // Blacklist management
      expect(store.isBlacklisted('g-bad')).toBe(false);
      const bl = store.addBlacklist({
        guildId: 'g-bad',
        guildName: 'Spam Server',
        reason: 'abuse',
        blockedBy: 'admin_api',
      });
      expect(bl.autoRejectedCount).toBe(0);
      expect(() =>
        store.addBlacklist({ guildId: 'g-bad', blockedBy: 'admin_api' }),
      ).toThrow(GuildAlreadyBlacklistedError);
      expect(store.isBlacklisted('g-bad')).toBe(true);
      expect(store.incrementBlacklistRejected('g-bad')).toBe(true);
      expect(store.incrementBlacklistRejected('g-bad')).toBe(true);
      expect(store.listBlacklist({ search: 'spam' }).items[0]?.autoRejectedCount).toBe(2);
      expect(store.removeBlacklist('g-bad')).toBe(true);
      expect(store.isBlacklisted('g-bad')).toBe(false);
    });
  });

  describe('BroadcastStore', () => {
    it('manages jobs, deliveries, counts, recall candidates, and batch-purges old terminal jobs', () => {
      const db = createDb();
      const store = new BroadcastStore(db, () => '2026-12-26T00:00:00.000Z');

      const job = store.createJob({
        id: 'bc-1',
        title: 'Maintenance Notice',
        contentType: 'kmarkdown',
        content: 'Bot maintenance tonight at 03:00.',
        targetFilter: { scope: 'by_tier', tiers: ['shared_trial'] },
        totalTargets: 2,
        ratePerSec: 1.5,
        createdBy: 'admin_api',
      });
      expect(job.status).toBe('queued');
      expect(store.getJob('bc-1')?.targetFilter).toEqual({
        scope: 'by_tier',
        tiers: ['shared_trial'],
      });

      expect(
        store.insertDeliveries('bc-1', [
          { channelId: 'ch-1', guildId: 'g-1', channelName: 'One' },
          { channelId: 'ch-2', guildId: 'g-2', channelName: 'Two' },
          { channelId: 'ch-1', guildId: 'g-1', channelName: 'Dup Ignored' },
        ]),
      ).toBe(2);

      expect(store.listPendingDeliveries('bc-1')).toHaveLength(2);
      expect(store.updateJobStatus('bc-1', 'running', { startedAt: '2026-12-26T00:01:00.000Z' })).toBe(true);

      expect(
        store.updateDelivery('bc-1', 'ch-1', {
          status: 'sent',
          msgId: 'msg-101',
          sentAt: '2026-12-26T00:01:01.000Z',
        }),
      ).toBe(true);
      expect(
        store.updateDelivery('bc-1', 'ch-2', {
          status: 'failed',
          error: 'no permission',
        }),
      ).toBe(true);
      expect(store.incrementJobCounts('bc-1', { sent: 1, failed: 1 })).toBe(true);

      expect(store.listPendingDeliveries('bc-1')).toHaveLength(0);
      expect(store.listSentDeliveriesWithMsgId('bc-1').map((d) => d.msgId)).toEqual(['msg-101']);
      expect(store.listDeliveries('bc-1', { status: 'sent' }).total).toBe(1);

      expect(
        store.updateJobStatus('bc-1', 'completed', { finishedAt: '2026-12-26T00:02:00.000Z' }),
      ).toBe(true);
      expect(store.listJobs({ status: 'completed' }).items[0]).toMatchObject({
        id: 'bc-1',
        sentCount: 1,
        failedCount: 1,
      });

      // Seed an old completed job (>90d) and an old running job (must NOT be purged)
      const oldStore = new BroadcastStore(db, () => '2026-09-01T00:00:00.000Z');
      oldStore.createJob({
        id: 'bc-old-done',
        title: 'Old Done',
        contentType: 'kmarkdown',
        content: 'old',
        targetFilter: { scope: 'all_active' },
        status: 'completed',
        createdBy: 'admin_api',
      });
      oldStore.updateJobStatus('bc-old-done', 'completed', { finishedAt: '2026-09-01T00:05:00.000Z' });
      oldStore.insertDeliveries('bc-old-done', [
        { channelId: 'ch-old-1', guildId: 'g-1' },
        { channelId: 'ch-old-2', guildId: 'g-2' },
      ]);

      oldStore.createJob({
        id: 'bc-old-running',
        title: 'Old Running',
        contentType: 'kmarkdown',
        content: 'still running',
        targetFilter: { scope: 'all_active' },
        status: 'running',
        createdBy: 'admin_api',
      });
      oldStore.insertDeliveries('bc-old-running', [{ channelId: 'ch-r', guildId: 'g-1' }]);

      const purged = BroadcastStore.purgeOldJobsGlobal(db, '2026-09-27T00:00:00.000Z', 1);
      expect(purged).toEqual({ deletedJobs: 1, deletedDeliveries: 2 });
      expect(store.getJob('bc-old-done')).toBeNull();
      expect(store.listDeliveries('bc-old-done').total).toBe(0);
      expect(store.getJob('bc-old-running')).not.toBeNull();
      expect(store.listDeliveries('bc-old-running').total).toBe(1);
      expect(store.getJob('bc-1')).not.toBeNull();
    });
  });

  describe('AuditLogStore', () => {
    it('redacts secrets on append, filters by all dimensions including result, and exports/archives gzip NDJSON before purging', () => {
      const db = createDb();
      const dir = makeTempDir('kook-audit-arch-');
      const store = new AuditLogStore(db, () => '2026-12-26T00:00:00.000Z');

      const entry1 = store.append({
        source: 'admin_api',
        actor: 'admin_api',
        action: 'channel.update',
        targetType: 'channel',
        targetId: 'ch-1',
        payloadSummary: {
          pubgApiKey: 'super-secret-pubg-key-9999',
          llmApiKey: 'sk-1234567890abcdef123456',
          nested: {
            authorization: 'Bearer tok-secret-value',
            tokenText: 'got error with eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig12345',
            safeNote: 'updated dailyMsgCap',
            keyFingerprint: 'aabbccddeeff',
          },
          cipherLeak: 'enc:v1:abc:def:ghi',
        },
        ip: '127.0.0.1',
        result: 'ok',
      });
      const serialized = JSON.stringify(entry1.payloadSummary);
      expect(serialized).not.toContain('super-secret-pubg-key-9999');
      expect(serialized).not.toContain('sk-1234567890abcdef123456');
      expect(serialized).not.toContain('tok-secret-value');
      expect(serialized).not.toContain('eyJhbGciOiJIUzI1NiJ9');
      expect(serialized).not.toContain('enc:v1:abc:def:ghi');
      expect(serialized).toContain('updated dailyMsgCap');
      expect(serialized).toContain('aabbccddeeff');

      store.append({
        source: 'system_security',
        actor: 'system',
        action: 'auth.rate_limited',
        targetType: 'system',
        targetId: null,
        ip: '1.2.3.4',
        result: 'failed',
        errorMessage: 'Failed with Bearer leaky-token-xyz',
        createdAt: '2026-06-01T00:00:00.000Z',
      });
      store.append({
        source: 'system_security',
        actor: 'system',
        action: 'guild.blacklist_rejected',
        targetType: 'guild',
        targetId: 'g-bad',
        result: 'ok',
        createdAt: '2026-06-02T00:00:00.000Z',
      });

      const rawErr = db
        .prepare("SELECT error_message FROM admin_audit_logs WHERE action = 'auth.rate_limited'")
        .get() as { error_message: string };
      expect(rawErr.error_message).not.toContain('leaky-token-xyz');

      expect(store.listFiltered({ result: 'failed' }).total).toBe(1);
      expect(store.listFiltered({ source: 'system_security', result: 'ok' }).total).toBe(1);
      expect(store.listFiltered({ targetId: 'ch-1' }).total).toBe(1);
      expect(store.listFiltered({ actor: 'admin_api', action: 'channel.update' }).total).toBe(1);
      expect(
        store.listFiltered({
          fromUtc: '2026-06-01T12:00:00.000Z',
          toUtc: '2026-06-30T00:00:00.000Z',
        }).total,
      ).toBe(1);

      const purged = AuditLogStore.exportAndPurgeOlderThanGlobal(db, '2026-06-29T00:00:00.000Z', {
        archiveDir: dir,
        batchSize: 1,
      });
      expect(purged.archived).toBe(2);
      expect(purged.deleted).toBe(2);
      expect(purged.archivePath).not.toBeNull();
      expect(existsSync(purged.archivePath!)).toBe(true);

      const decompressed = gunzipSync(readFileSync(purged.archivePath!)).toString('utf8').trim();
      const lines = decompressed.split('\n').map((l) => JSON.parse(l) as { action: string });
      expect(lines.map((l) => l.action)).toEqual(['auth.rate_limited', 'guild.blacklist_rejected']);

      expect(store.listFiltered({}).total).toBe(1);
    });
  });
});
