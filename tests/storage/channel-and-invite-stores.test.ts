import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { buildSecretAad, isEncryptedValue, SecretBox } from '../../src/security/secret-box.js';
import {
  ChannelAlreadyExistsError,
  ChannelStore,
} from '../../src/storage/channel-store.js';
import { DailyStatsStore } from '../../src/storage/daily-stats-store.js';
import { openDatabase, withTransaction } from '../../src/storage/db.js';
import { InviteCodeStore } from '../../src/storage/invite-code-store.js';
import { LlmSettingsStore } from '../../src/storage/llm-settings-store.js';
import { MatchReportCacheStore } from '../../src/storage/match-report-cache-store.js';
import { MatchStore } from '../../src/storage/match-store.js';
import { RosterStore } from '../../src/storage/roster-store.js';

function makeSecretBox(): SecretBox {
  return new SecretBox(randomBytes(32));
}

describe('ChannelStore & InviteCodeStore (RF-1 / RF-4 / RF-6)', () => {
  const openDbs: DatabaseSync[] = [];

  function createDb(): DatabaseSync {
    const db = openDatabase(':memory:');
    openDbs.push(db);
    return db;
  }

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop()!.close();
    }
  });

  describe('ChannelStore encryption, CRUD, constraints, and purge semantics', () => {
    it('encrypts secrets once with per-channel AAD, round-trips decrypt, and detects tampering / missing SecretBox', () => {
      const db = createDb();
      const box = makeSecretBox();
      let tick = 0;
      const nowIso = () => new Date(Date.parse('2026-12-24T16:00:00.000Z') + tick++ * 1000).toISOString();
      const store = new ChannelStore(db, box, nowIso);

      expect(store.hasEncryptedRecords()).toBe(false);

      const created = store.insertChannel({
        channelId: 'ch-100',
        guildId: 'g-1',
        channelName: '开黑频道',
        ownerKookId: 'owner-1',
        adminKookIds: ['co-admin-1'], // owner must be auto-included
        pubgApiKey: 'pubg-secret-jwt-123456',
        llmApiKey: 'sk-llm-secret-1234567890',
        adviceMode: 'llm',
        llmBaseUrl: 'https://relay.example.com/v1',
        llmModel: 'deepseek-chat',
        pollSchedule: [
          { cron: '0 1 * * *', intervalSec: 3600 },
          { cron: '0 18 * * *', intervalSec: 90 },
        ],
        inviteCodeUsed: 'PUBG-AAAA-BBBB',
      });

      expect(store.hasEncryptedRecords()).toBe(true);
      expect(created.pubgApiKey).toBe('pubg-secret-jwt-123456');
      expect(created.llmApiKey).toBe('sk-llm-secret-1234567890');
      expect(created.adminKookIds).toEqual(['owner-1', 'co-admin-1']);
      expect(created.pollSchedule).toEqual([
        { cron: '0 1 * * *', intervalSec: 3600 },
        { cron: '0 18 * * *', intervalSec: 90 },
      ]);
      expect(created.pollScheduleRawJson).toBe('{"0 1 * * *":"60","0 18 * * *":"90s"}');

      // Raw DB columns must store enc:v1: ciphertext, never plaintext
      const raw = db
        .prepare('SELECT pubg_api_key_enc, llm_api_key_enc FROM channels WHERE channel_id = ?')
        .get('ch-100') as { pubg_api_key_enc: string; llm_api_key_enc: string };
      expect(isEncryptedValue(raw.pubg_api_key_enc)).toBe(true);
      expect(isEncryptedValue(raw.llm_api_key_enc)).toBe(true);
      expect(raw.pubg_api_key_enc).not.toContain('pubg-secret-jwt-123456');
      expect(raw.llm_api_key_enc).not.toContain('sk-llm-secret-1234567890');

      // Passing pre-encrypted enc:v1: value must be rejected to prevent double encryption
      expect(() =>
        store.updateChannel('ch-100', { pubgApiKey: raw.pubg_api_key_enc }),
      ).toThrow(/double-encrypt/i);

      // Update secrets & disable poll schedule explicitly with [] -> '{}'
      const updated = store.updateChannel('ch-100', {
        pubgApiKey: 'pubg-rotated-999999',
        pollSchedule: [],
      });
      expect(updated.pubgApiKey).toBe('pubg-rotated-999999');
      expect(updated.llmApiKey).toBe('sk-llm-secret-1234567890');
      expect(updated.pollSchedule).toEqual([]);
      expect(updated.pollScheduleRawJson).toBe('{}');

      // Reading encrypted records without SecretBox must fail fast
      const storeWithoutBox = new ChannelStore(db, null);
      expect(storeWithoutBox.hasEncryptedRecords()).toBe(true);
      expect(() => storeWithoutBox.findByChannelId('ch-100')).toThrow(/CONFIG_MASTER_KEY/);

      // Writing plaintext key without SecretBox must fail fast
      expect(() =>
        storeWithoutBox.insertChannel({
          channelId: 'ch-no-box',
          guildId: 'g-1',
          ownerKookId: 'owner-1',
          pubgApiKey: 'plain-key',
        }),
      ).toThrow(/CONFIG_MASTER_KEY/);

      // Cross-channel / cross-field AAD swap tamper detection
      const crossAadCiphertext = box.encrypt('stolen-key', buildSecretAad('ch-other', 'pubg_api_key'));
      db.prepare('UPDATE channels SET pubg_api_key_enc = ? WHERE channel_id = ?').run(
        crossAadCiphertext,
        'ch-100',
      );
      expect(() => store.findByChannelId('ch-100')).toThrow(/authentication failed/i);
    });

    it('allows default-key channels without SecretBox and rejects conflicting key + default flag', () => {
      const db = createDb();
      const store = new ChannelStore(db, null);

      const ch = store.insertChannel({
        channelId: 'ch-default',
        guildId: 'g-2',
        ownerKookId: 'owner-2',
        useDefaultPubgKey: true,
        useDefaultLlm: true,
        adviceMode: 'llm',
        pollSchedule: null,
      });

      expect(store.hasEncryptedRecords()).toBe(false);
      expect(ch.useDefaultPubgKey).toBe(true);
      expect(ch.pubgApiKey).toBeNull();
      expect(ch.useDefaultLlm).toBe(true);
      expect(ch.llmApiKey).toBeNull();
      expect(ch.pollSchedule).toBeNull();
      expect(ch.pollScheduleRawJson).toBeNull();
      expect(ch.monthlySummaryEnabled).toBe(true);
      expect(store.countEnabledDynamic()).toBe(1);

      const disabledMonthly = store.insertChannel({
        channelId: 'ch-monthly-off',
        guildId: 'g-2',
        ownerKookId: 'owner-2',
        useDefaultPubgKey: true,
        monthlySummaryEnabled: false,
      });
      expect(disabledMonthly.monthlySummaryEnabled).toBe(false);
      expect(store.findByChannelId('ch-monthly-off')?.monthlySummaryEnabled).toBe(false);
      const reenabled = store.updateChannel('ch-monthly-off', { monthlySummaryEnabled: true });
      expect(reenabled.monthlySummaryEnabled).toBe(true);
      expect(store.updateChannel('ch-monthly-off', { monthlySummaryEnabled: false }).monthlySummaryEnabled).toBe(false);

      expect(() =>
        store.insertChannel({
          channelId: 'ch-conflict',
          guildId: 'g-2',
          ownerKookId: 'owner-2',
          useDefaultPubgKey: true,
          pubgApiKey: 'should-fail',
        }),
      ).toThrow(/Cannot specify pubgApiKey/);
    });

    it('throws ChannelAlreadyExistsError on duplicate insert without overwriting existing channel or consuming invite code inside a transaction', () => {
      const db = createDb();
      const box = makeSecretBox();
      const channels = new ChannelStore(db, box);
      const invites = new InviteCodeStore(db, () => '2026-12-24T16:00:00.000Z');

      invites.createCode({ code: 'pubg-race-0001', maxUses: 1, createdBy: 'super-1' });
      channels.insertChannel({
        channelId: 'ch-dup',
        guildId: 'g-1',
        ownerKookId: 'owner-original',
        pubgApiKey: 'orig-key',
      });

      expect(() =>
        withTransaction(db, () => {
          expect(invites.consumeCodeAtomically('  pubg-race-0001 ')).toBe(true);
          channels.insertChannel({
            channelId: 'ch-dup',
            guildId: 'g-1',
            ownerKookId: 'owner-attacker',
            pubgApiKey: 'attacker-key',
          });
        }),
      ).toThrow(ChannelAlreadyExistsError);

      // Original owner intact AND invite consumption rolled back
      expect(channels.findByChannelId('ch-dup')?.ownerKookId).toBe('owner-original');
      expect(channels.findByChannelId('ch-dup')?.pubgApiKey).toBe('orig-key');
      expect(invites.validateCode('PUBG-RACE-0001')).toMatchObject({
        valid: true,
        record: { usedCount: 0 },
      });
    });

    it('forbids removing ownerKookId or setting empty adminKookIds via updateChannel and updateAdmins', () => {
      const db = createDb();
      const store = new ChannelStore(db, null);

      store.insertChannel({
        channelId: 'ch-admin',
        guildId: 'g-1',
        ownerKookId: 'owner-1',
        adminKookIds: ['owner-1', 'co-1'],
        useDefaultPubgKey: true,
      });

      expect(() => store.updateAdmins('ch-admin', [])).toThrow(/must not be empty/);
      expect(() => store.updateAdmins('ch-admin', ['co-1'])).toThrow(/Cannot remove ownerKookId/);
      expect(() => store.updateChannel('ch-admin', { adminKookIds: [] })).toThrow(/must not be empty/);
      expect(() => store.updateChannel('ch-admin', { adminKookIds: ['co-1', 'co-2'] })).toThrow(
        /Cannot remove ownerKookId/,
      );

      const ok = store.updateAdmins('ch-admin', [' co-2 ', 'owner-1', 'co-2']);
      expect(ok.adminKookIds).toEqual(['co-2', 'owner-1']);
    });

    it('preserves all 5 business tables on setEnabled(false) and cascades purge across all 5 tables including match_report_cache on deleteChannel', () => {
      const db = createDb();
      const channels = new ChannelStore(db, null);
      channels.insertChannel({ channelId: 'ch-a', guildId: 'g-1', ownerKookId: 'u1', useDefaultPubgKey: true });
      channels.insertChannel({ channelId: 'ch-b', guildId: 'g-2', ownerKookId: 'u2', useDefaultPubgKey: true });

      const nowMs = Date.parse('2026-12-24T12:00:00.000Z');
      const seedChannelData = (channelId: string) => {
        new RosterStore(db, channelId).upsertPlayer({ accountId: 'acc-1', pubgName: 'Alice' });
        new MatchStore(db, channelId).markPushed('m-1', 'r-1');
        new DailyStatsStore(db, channelId).recordMatchPlayerStats([
          {
            matchId: 'm-1',
            accountId: 'acc-1',
            gamingDate: '2026-12-24',
            pubgName: 'Alice',
            displayName: null,
            rosterId: 'r-1',
            rank: 1,
            totalTeams: 20,
            won: true,
            mapZh: '艾伦格',
            modeLabel: '经典四排 FPP',
            startedAtMs: 1000,
            finishedAtMs: 2000,
            durationSec: 1000,
            kills: 2,
            assists: 0,
            deaths: 0,
            dbnos: 1,
            damageDealt: 200,
            revives: 0,
            survivalTimeSec: 1000,
            headshotKills: 0,
            longestKill: 50,
            heals: 1,
            boosts: 1,
            healAmount: 50,
            throwablePickups: 0,
            throwablesUsed: 0,
            throwableDamage: 0,
            throwableKills: 0,
            friendlyFireDamage: 0,
            diedOutsideSafeZone: false,
            selfKilled: false,
            telemetryDegraded: false,
          },
        ]);
        new LlmSettingsStore(db, channelId).setScopeOverride('daily');
        new MatchReportCacheStore(db, channelId, () => nowMs).put({
          matchId: 'm-1',
          rosterId: 'r-1',
          finishedAtMs: 2000,
          ttlDays: 1,
          viewModel: {
            matchId: 'm-1',
            rank: 1,
            totalTeams: 20,
            mapZh: '艾伦格',
            mapEn: 'Erangel',
            modeLabel: '经典四排 FPP',
            durationSec: 1000,
            finishedAtText: '2026-12-24 20:00',
            members: [
              {
                accountId: 'acc-1',
                pubgName: 'Alice',
                isTracked: true,
                isMvp: true,
                kills: 2,
                assists: 0,
                dbnos: 1,
                damageDealt: 200,
                revives: 0,
                survivalTimeSec: 1000,
                headshotKills: 0,
                longestKill: 50,
              },
            ],
            highlights: [],
            advices: [],
            telemetryDegraded: false,
          },
        });
      };

      seedChannelData('ch-a');
      seedChannelData('ch-b');

      // Disabling preserves all 5 business tables
      expect(channels.setEnabled('ch-a', false)).toBe(true);
      expect(channels.countEnabledDynamic()).toBe(1);
      expect(channels.listEnabled().map((c) => c.channelId)).toEqual(['ch-b']);
      expect(channels.listAll().map((c) => c.channelId)).toEqual(['ch-a', 'ch-b']);
      expect(new RosterStore(db, 'ch-a').listActive()).toHaveLength(1);
      expect(new MatchStore(db, 'ch-a').isMatchFullyDone('m-1')).toBe(true);
      expect(new DailyStatsStore(db, 'ch-a').listByGamingDate('2026-12-24')).toHaveLength(1);
      expect(new LlmSettingsStore(db, 'ch-a').getScopeOverride()).toBe('daily');
      expect(new MatchReportCacheStore(db, 'ch-a', () => nowMs).findValidByMatchAndAccount('m-1', 'acc-1')).not.toBeNull();

      // Deleting with default purgeData: true removes ch-a from all 6 tables, leaves ch-b untouched
      expect(channels.deleteChannel('ch-a')).toBe(true);
      expect(channels.findByChannelId('ch-a')).toBeNull();
      expect(new RosterStore(db, 'ch-a').listActive()).toHaveLength(0);
      expect(new MatchStore(db, 'ch-a').isMatchFullyDone('m-1')).toBe(false);
      expect(new DailyStatsStore(db, 'ch-a').listByGamingDate('2026-12-24')).toHaveLength(0);
      expect(new LlmSettingsStore(db, 'ch-a').getScopeOverride()).toBeNull();
      expect(new MatchReportCacheStore(db, 'ch-a', () => nowMs).findValidByMatchAndAccount('m-1', 'acc-1')).toBeNull();

      expect(channels.findByChannelId('ch-b')).not.toBeNull();
      expect(new RosterStore(db, 'ch-b').listActive()).toHaveLength(1);
      expect(new MatchStore(db, 'ch-b').isMatchFullyDone('m-1')).toBe(true);
      expect(new DailyStatsStore(db, 'ch-b').listByGamingDate('2026-12-24')).toHaveLength(1);
      expect(new LlmSettingsStore(db, 'ch-b').getScopeOverride()).toBe('daily');
      expect(new MatchReportCacheStore(db, 'ch-b', () => nowMs).findValidByMatchAndAccount('m-1', 'acc-1')).not.toBeNull();

      // Deleting with purgeData: false keeps business table rows
      expect(channels.deleteChannel('ch-b', { purgeData: false })).toBe(true);
      expect(channels.findByChannelId('ch-b')).toBeNull();
      expect(new RosterStore(db, 'ch-b').listActive()).toHaveLength(1);
      expect(new MatchReportCacheStore(db, 'ch-b', () => nowMs).findValidByMatchAndAccount('m-1', 'acc-1')).not.toBeNull();
    });
  });

  describe('InviteCodeStore normalization, expiry, revocation, and atomic consumption', () => {
    it('generates high-entropy uppercase codes and normalizes input whitespace/casing across all methods', () => {
      let nowMs = Date.parse('2026-12-24T16:00:00.000Z');
      const db = createDb();
      const invites = new InviteCodeStore(db, () => new Date(nowMs).toISOString());

      const generated = invites.createCode({
        maxUses: 2,
        expiresInHours: 1,
        createdBy: 'super-1',
        note: 'friends server',
      });
      expect(generated.code).toMatch(/^PUBG-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
      expect(generated.maxUses).toBe(2);
      expect(generated.usedCount).toBe(0);
      expect(generated.note).toBe('friends server');

      const lowered = `  ${generated.code.toLowerCase()}  `;
      expect(invites.validateCode(lowered).valid).toBe(true);
      expect(invites.consumeCodeAtomically(lowered)).toBe(true);
      expect(invites.consumeCodeAtomically(lowered)).toBe(true);
      // Third consumption must fail atomically (exhausted)
      expect(invites.consumeCodeAtomically(lowered)).toBe(false);
      expect(invites.validateCode(lowered)).toMatchObject({ valid: false, reason: 'exhausted' });

      // Not found
      expect(invites.validateCode('PUBG-NOPE-0000')).toEqual({ valid: false, reason: 'not_found' });

      // Expiration
      const expiring = invites.createCode({
        code: ' pubg-exp-1 ',
        expiresInHours: 2,
        createdBy: 'super-1',
      });
      expect(expiring.code).toBe('PUBG-EXP-1');
      nowMs += 2 * 3_600_000;
      expect(invites.validateCode('pubg-exp-1')).toMatchObject({ valid: false, reason: 'expired' });
      expect(invites.consumeCodeAtomically('pubg-exp-1')).toBe(false);

      // Revocation
      invites.createCode({ code: 'pubg-rev-1', createdBy: 'super-1' });
      expect(invites.revokeCode('  pubg-rev-1 ')).toBe(true);
      expect(invites.revokeCode('PUBG-REV-1')).toBe(false);
      expect(invites.validateCode('pubg-rev-1')).toMatchObject({ valid: false, reason: 'revoked' });
      expect(invites.consumeCodeAtomically('pubg-rev-1')).toBe(false);

      // List returns all codes
      expect(invites.listCodes()).toHaveLength(3);
    });
  });
});
