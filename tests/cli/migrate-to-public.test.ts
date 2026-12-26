import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { loadAdminApiConfig, verifyAdminSecret } from '../../src/admin/admin-config.js';
import { runCli } from '../../src/cli.js';
import { runInitWizard } from '../../src/cli/init-wizard.js';
import {
  migrateFileConfigToPublicDb,
  parseEnvFileContent,
  upsertEnvFile,
} from '../../src/cli/migrate-to-public.js';
import { buildSharedKeyAad } from '../../src/pubg/shared-key-pool.js';
import {
  SECRET_CIPHERTEXT_PREFIX,
  SecretBox,
  fingerprintSecret,
  parseMasterKey,
} from '../../src/security/secret-box.js';
import { ChannelStore } from '../../src/storage/channel-store.js';
import { openDatabase } from '../../src/storage/db.js';
import { SCHEMA_VERSION } from '../../src/storage/migrations.js';
import { SharedKeyStore } from '../../src/storage/shared-key-store.js';

const TEST_MASTER_KEY_HEX = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
const TEST_PUBG_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.test_pubg_payload.signature12345';
const TEST_PUBG_KEY_2 = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.second_pubg_payload.signature67890';
const TEST_LLM_KEY = 'sk-test-llm-secret-key-9876543210';
const TEST_BOT_TOKEN = '1/test-bot-token-secret-value-xyz';

function createTempDirFactory() {
  const dirs: string[] = [];
  return {
    make(): string {
      const dir = mkdtempSync(join(tmpdir(), 'kook-migrate-cli-'));
      dirs.push(dir);
      return dir;
    },
    cleanup(): void {
      while (dirs.length > 0) {
        rmSync(dirs.pop()!, { recursive: true, force: true });
      }
    },
  };
}

function createScriptedAsker(answers: string[]) {
  const queue = [...answers];
  const prompts: string[] = [];
  return {
    prompts,
    ask: async (question: string): Promise<string> => {
      prompts.push(question);
      if (queue.length === 0) {
        throw new Error(`Unexpected prompt in test: ${question}`);
      }
      return queue.shift()!;
    },
  };
}

describe('env file helpers', () => {
  const temp = createTempDirFactory();
  afterEach(() => temp.cleanup());

  it('parses comments, export prefix, quotes, and inline comments', () => {
    const parsed = parseEnvFileContent(
      [
        '# comment line',
        '',
        'FOO=bar',
        'export QUOTED="hello world" # trailing comment',
        "SINGLE='value # not comment'",
        'ESCAPED="line1\\nline2\\"quoted\\""',
        'INLINE=abc # strip me',
      ].join('\n'),
    );

    expect(parsed).toEqual({
      FOO: 'bar',
      QUOTED: 'hello world',
      SINGLE: 'value # not comment',
      ESCAPED: 'line1\nline2"quoted"',
      INLINE: 'abc',
    });
  });

  it('upserts .env atomically with 0600 mode while preserving unrelated entries and comments', () => {
    const dir = temp.make();
    const envPath = join(dir, '.env');
    writeFileSync(
      envPath,
      '# Keep this comment\nUNRELATED_KEY=keep-me\nDEPLOYMENT_PROFILE=private\n',
      'utf8',
    );
    chmodSync(envPath, 0o644);

    upsertEnvFile(envPath, {
      DEPLOYMENT_PROFILE: 'public',
      CONFIG_MASTER_KEY: TEST_MASTER_KEY_HEX,
      SUPER_ADMIN_KOOK_IDS: '10001,10002',
      SKIPPED_KEY: undefined,
    });

    const content = readFileSync(envPath, 'utf8');
    expect(content).toContain('# Keep this comment');
    expect(content).toContain('UNRELATED_KEY=keep-me');
    expect(content).toContain('DEPLOYMENT_PROFILE=public');
    expect(content).toContain(`CONFIG_MASTER_KEY=${TEST_MASTER_KEY_HEX}`);
    expect(content).toContain('SUPER_ADMIN_KOOK_IDS=10001,10002');
    expect(content).not.toContain('SKIPPED_KEY');
    expect(statSync(envPath).mode & 0o777).toBe(0o600);
  });
});

describe('migrateFileConfigToPublicDb', () => {
  const temp = createTempDirFactory();
  afterEach(() => temp.cleanup());

  it('rejects missing or invalid masterKey without leaking the key value', () => {
    const dir = temp.make();
    const badKey = 'not-a-valid-secret-master-key-leak-check';
    let caught = '';
    try {
      migrateFileConfigToPublicDb({
        masterKey: badKey,
        dbPath: join(dir, 'bot.sqlite'),
        channelsFilePath: join(dir, 'channels.json'),
        env: {},
      });
    } catch (err) {
      caught = err instanceof Error ? err.message : String(err);
    }
    expect(caught).toMatch(/CONFIG_MASTER_KEY/i);
    expect(caught).not.toContain(badKey);
  });

  it('creates a 0600 VACUUM INTO cold backup, migrates channels.json (env: placeholders + allowPrivateLlmUrl), preserves business tables, imports shared key, and archives channels.json', () => {
    const dir = temp.make();
    const dataDir = join(dir, 'data');
    mkdirSync(dataDir, { recursive: true });
    const dbPath = join(dataDir, 'bot.sqlite');
    const channelsPath = join(dataDir, 'channels.json');

    // Seed an existing DB with business table rows (channel_players, processed_matches, daily_match_stats)
    const seedDb = openDatabase(dbPath);
    seedDb
      .prepare(
        `INSERT INTO channel_players (
           channel_id, account_id, pubg_name, platform, display_name, kook_user_id, is_active, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(
        'ch-1',
        'acc-1',
        'AlphaPlayer',
        'steam',
        '阿杰',
        '20001',
        '2026-12-01T00:00:00.000Z',
        '2026-12-01T00:00:00.000Z',
      );
    seedDb
      .prepare(
        `INSERT INTO processed_matches (
           channel_id, match_id, roster_id, status, retry_count, last_error, updated_at
         ) VALUES (?, ?, ?, 'sent', 0, NULL, ?)`,
      )
      .run('ch-1', 'match-001', 'roster-1', '2026-12-01T01:00:00.000Z');
    seedDb
      .prepare(
        `INSERT INTO daily_match_stats (
           channel_id, match_id, account_id, gaming_date, pubg_name, display_name,
           roster_id, rank, total_teams, won, map_zh, mode_label, started_at_ms, finished_at_ms,
           duration_sec, kills, assists, deaths, dbnos, damage_dealt, revives, survival_time_sec,
           headshot_kills, longest_kill, heals, boosts, recorded_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 25, 1, '艾伦格', 'FPP 四排', ?, ?, 1500, 5, 2, 0, 4, 620, 1, 1500, 2, 120, 3, 4, ?)`,
      )
      .run(
        'ch-1',
        'match-001',
        'acc-1',
        '2026-12-01',
        'AlphaPlayer',
        '阿杰',
        'roster-1',
        1764549300000,
        1764550800000,
        '2026-12-01T01:00:00.000Z',
      );
    seedDb.close();

    writeFileSync(
      channelsPath,
      JSON.stringify(
        {
          version: 1,
          defaults: {
            pubgApiKey: 'env:PUBG_API_KEY',
            timezone: 'Asia/Shanghai',
          },
          channels: [
            {
              channelId: 'ch-1',
              guildId: 'guild-1',
              name: '一号车队频道',
              adminKookIds: ['30001', '30002'],
              pollSchedule: { '0 18 * * *': '5' },
              tier: 'vip',
              sizeTier: 'large',
              maxAutoWatch: 25,
              dailySummaryEnabled: false,
              monthlySummaryEnabled: true,
              adviceMode: 'llm',
              allowPrivateLlmUrl: true,
              llm: {
                baseUrl: 'http://host.docker.internal:11434/v1',
                apiKey: 'env:MY_LLM_KEY',
                model: 'qwen2.5:14b',
                scope: 'daily',
                style: 'tactical',
              },
            },
            {
              channelId: 'ch-2',
              name: '二号频道',
              pubgApiKey: TEST_PUBG_KEY_2,
              adminKookIds: ['30009'],
              adviceMode: 'rules',
              allowPrivateLlmUrl: true,
              dailySummaryEnabled: true,
              monthlySummaryEnabled: false,
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );

    const result = migrateFileConfigToPublicDb({
      masterKey: TEST_MASTER_KEY_HEX,
      dbPath,
      channelsFilePath: channelsPath,
      env: {
        PUBG_API_KEY: TEST_PUBG_KEY,
        MY_LLM_KEY: TEST_LLM_KEY,
      },
      nowIso: () => '2026-12-26T08:30:00.000Z',
    });

    // Cold backup generated with 0600 mode and readable SQLite contents
    expect(result.backupPath).not.toBeNull();
    expect(result.backupPath).toContain(`${dbPath}.bak.pre-public.`);
    expect(existsSync(result.backupPath!)).toBe(true);
    expect(statSync(result.backupPath!).mode & 0o777).toBe(0o600);
    const backupDb = new DatabaseSync(result.backupPath!);
    try {
      const chCount = (backupDb.prepare('SELECT COUNT(*) AS cnt FROM channels').get() as { cnt: number }).cnt;
      expect(chCount).toBe(0);
      const plCount = (backupDb.prepare('SELECT COUNT(*) AS cnt FROM channel_players').get() as { cnt: number }).cnt;
      expect(plCount).toBe(1);
    } finally {
      backupDb.close();
    }

    // Channels file archived cleanly
    expect(existsSync(channelsPath)).toBe(false);
    expect(result.archivedChannelsFilePath).toContain(`${channelsPath}.migrated.`);
    expect(existsSync(result.archivedChannelsFilePath!)).toBe(true);

    expect(result.migratedChannelIds).toEqual(['ch-1', 'ch-2']);
    expect(result.skippedChannelIds).toEqual([]);
    expect(result.importedSharedKeyId).toBeTruthy();

    // Verify encrypted DB storage and decrypted reads
    const box = new SecretBox(parseMasterKey(TEST_MASTER_KEY_HEX)!);
    const verifyDb = openDatabase(dbPath);
    try {
      const versionRow = verifyDb.prepare('PRAGMA user_version').get() as { user_version: number };
      expect(versionRow.user_version).toBe(SCHEMA_VERSION);

      // Raw ciphertext checks (no plaintext API keys in SQLite)
      const rawCh1 = verifyDb
        .prepare('SELECT pubg_api_key_enc, llm_api_key_enc, allow_private_llm_url FROM channels WHERE channel_id = ?')
        .get('ch-1') as { pubg_api_key_enc: string; llm_api_key_enc: string; allow_private_llm_url: number };
      expect(rawCh1.pubg_api_key_enc.startsWith(SECRET_CIPHERTEXT_PREFIX)).toBe(true);
      expect(rawCh1.pubg_api_key_enc).not.toContain(TEST_PUBG_KEY);
      expect(rawCh1.llm_api_key_enc.startsWith(SECRET_CIPHERTEXT_PREFIX)).toBe(true);
      expect(rawCh1.llm_api_key_enc).not.toContain(TEST_LLM_KEY);
      expect(rawCh1.allow_private_llm_url).toBe(1);

      // Decrypted channel store checks
      const channelStore = new ChannelStore(verifyDb, box);
      const ch1 = channelStore.findByChannelId('ch-1')!;
      expect(ch1.guildId).toBe('guild-1');
      expect(ch1.channelName).toBe('一号车队频道');
      expect(ch1.adminKookIds).toEqual(['30001', '30002']);
      expect(ch1.tier).toBe('vip');
      expect(ch1.sizeTier).toBe('large');
      expect(ch1.maxAutoWatch).toBe(25);
      expect(ch1.dailySummaryEnabled).toBe(false);
      expect(ch1.monthlySummaryEnabled).toBe(true);
      expect(ch1.pubgApiKey).toBe(TEST_PUBG_KEY);
      expect(ch1.llmApiKey).toBe(TEST_LLM_KEY);
      expect(ch1.llmBaseUrl).toBe('http://host.docker.internal:11434/v1');
      expect(ch1.llmModel).toBe('qwen2.5:14b');
      expect(ch1.llmScope).toBe('daily');
      expect(ch1.llmStyle).toBe('tactical');
      expect(ch1.allowPrivateLlmUrl).toBe(true);
      expect(ch1.pollSchedule).toEqual([{ cron: '0 18 * * *', intervalSec: 300 }]);

      const ch2 = channelStore.findByChannelId('ch-2')!;
      expect(ch2.pubgApiKey).toBe(TEST_PUBG_KEY_2);
      expect(ch2.allowPrivateLlmUrl).toBe(true);
      expect(ch2.monthlySummaryEnabled).toBe(false);

      // Business tables untouched
      const playerRow = verifyDb
        .prepare('SELECT channel_id, account_id, pubg_name, display_name FROM channel_players')
        .get() as { channel_id: string; account_id: string; pubg_name: string; display_name: string };
      expect(playerRow).toEqual({
        channel_id: 'ch-1',
        account_id: 'acc-1',
        pubg_name: 'AlphaPlayer',
        display_name: '阿杰',
      });
      const matchRow = verifyDb
        .prepare('SELECT channel_id, match_id, status FROM processed_matches')
        .get() as { channel_id: string; match_id: string; status: string };
      expect(matchRow).toEqual({
        channel_id: 'ch-1',
        match_id: 'match-001',
        status: 'sent',
      });
      const statRow = verifyDb
        .prepare('SELECT channel_id, match_id, kills, damage_dealt FROM daily_match_stats')
        .get() as { channel_id: string; match_id: string; kills: number; damage_dealt: number };
      expect(statRow).toEqual({
        channel_id: 'ch-1',
        match_id: 'match-001',
        kills: 5,
        damage_dealt: 620,
      });

      // Shared PUBG key encrypted with AAD shared_key:<id>:pubg_api_key
      const sharedStore = new SharedKeyStore(verifyDb);
      const sharedKey = sharedStore.getById(result.importedSharedKeyId!)!;
      expect(sharedKey.keyFingerprint).toBe(fingerprintSecret(TEST_PUBG_KEY));
      expect(sharedKey.apiKeyEnc.startsWith(SECRET_CIPHERTEXT_PREFIX)).toBe(true);
      expect(box.decrypt(sharedKey.apiKeyEnc, buildSharedKeyAad(sharedKey.id))).toBe(TEST_PUBG_KEY);
    } finally {
      verifyDb.close();
    }
  });

  it('migrates legacy .env single channel when channels.json does not exist, deduplicates shared key, and respects onConflict skip/update', () => {
    const dir = temp.make();
    const dbPath = join(dir, 'bot.sqlite');
    const missingChannelsPath = join(dir, 'channels.json');

    const first = migrateFileConfigToPublicDb({
      masterKey: TEST_MASTER_KEY_HEX,
      dbPath,
      channelsFilePath: missingChannelsPath,
      env: {
        DEPLOYMENT_PROFILE: 'public', // Even if env already switched, legacy single-channel migration still reads vars
        KOOK_CHANNEL_ID: 'legacy-ch-1',
        PUBG_API_KEY: TEST_PUBG_KEY,
        ADMIN_KOOK_IDS: '90001,90002',
        ADVICE_MODE: 'llm',
        LLM_BASE_URL: 'http://127.0.0.1:8080/v1',
        LLM_API_KEY: TEST_LLM_KEY,
        LLM_MODEL: 'gpt-4o-mini',
      },
      nowIso: () => '2026-12-26T09:00:00.000Z',
    });

    expect(first.backupPath).toBeNull(); // brand-new DB
    expect(first.archivedChannelsFilePath).toBeNull();
    expect(first.migratedChannelIds).toEqual(['legacy-ch-1']);
    expect(first.importedSharedKeyId).toBeTruthy();

    // Modify DB channel name to verify idempotent skip preserves DB edits
    const box = new SecretBox(parseMasterKey(TEST_MASTER_KEY_HEX)!);
    const db = openDatabase(dbPath);
    try {
      const store = new ChannelStore(db, box);
      store.updateChannel('legacy-ch-1', { channelName: 'Edited In DB' });
    } finally {
      db.close();
    }

    // Re-run migration: skip channel + deduplicate shared key
    const second = migrateFileConfigToPublicDb({
      masterKey: TEST_MASTER_KEY_HEX,
      dbPath,
      channelsFilePath: missingChannelsPath,
      env: {
        KOOK_CHANNEL_ID: 'legacy-ch-1',
        PUBG_API_KEY: TEST_PUBG_KEY,
        ADMIN_KOOK_IDS: '90001,90002',
      },
      nowIso: () => '2026-12-26T09:01:00.000Z',
    });

    expect(second.backupPath).toBeTruthy();
    expect(second.migratedChannelIds).toEqual([]);
    expect(second.skippedChannelIds).toEqual(['legacy-ch-1']);
    expect(second.importedSharedKeyId).toBeNull();
    expect(second.skippedSharedKeyId).toBe(first.importedSharedKeyId);

    const verifyDb = openDatabase(dbPath);
    try {
      const store = new ChannelStore(verifyDb, box);
      const ch = store.findByChannelId('legacy-ch-1')!;
      expect(ch.channelName).toBe('Edited In DB');
      expect(ch.allowPrivateLlmUrl).toBe(true);
      expect(ch.pubgApiKey).toBe(TEST_PUBG_KEY);
      expect(ch.llmApiKey).toBe(TEST_LLM_KEY);
      const sharedStore = new SharedKeyStore(verifyDb);
      expect(sharedStore.listAll()).toHaveLength(1);
    } finally {
      verifyDb.close();
    }

    // Update mode overwrites config while preserving existing owner_kook_id
    const third = migrateFileConfigToPublicDb({
      masterKey: TEST_MASTER_KEY_HEX,
      dbPath,
      channelsFilePath: missingChannelsPath,
      importDefaultSharedKey: false,
      onConflict: 'update',
      env: {
        KOOK_CHANNEL_ID: 'legacy-ch-1',
        PUBG_API_KEY: TEST_PUBG_KEY_2,
        ADMIN_KOOK_IDS: '99999', // does not include original owner 90001
      },
      nowIso: () => '2026-12-26T09:02:00.000Z',
    });

    expect(third.migratedChannelIds).toEqual(['legacy-ch-1']);
    expect(third.importedSharedKeyId).toBeNull();

    const verifyDb2 = openDatabase(dbPath);
    try {
      const store = new ChannelStore(verifyDb2, box);
      const ch = store.findByChannelId('legacy-ch-1')!;
      expect(ch.pubgApiKey).toBe(TEST_PUBG_KEY_2);
      expect(ch.ownerKookId).toBe('90001');
      expect(ch.adminKookIds).toContain('90001');
      expect(ch.adminKookIds).toContain('99999');
    } finally {
      verifyDb2.close();
    }
  });

  it('aborts cleanly without archiving channels.json when env placeholder is missing', () => {
    const dir = temp.make();
    const dbPath = join(dir, 'bot.sqlite');
    const channelsPath = join(dir, 'channels.json');
    writeFileSync(
      channelsPath,
      JSON.stringify({
        version: 1,
        channels: [
          {
            channelId: 'ch-missing-env',
            pubgApiKey: 'env:MISSING_PUBG_KEY_XYZ',
          },
        ],
      }),
      'utf8',
    );

    expect(() =>
      migrateFileConfigToPublicDb({
        masterKey: TEST_MASTER_KEY_HEX,
        dbPath,
        channelsFilePath: channelsPath,
        env: {},
      }),
    ).toThrow(/MISSING_PUBG_KEY_XYZ/);

    expect(existsSync(channelsPath)).toBe(true);
    expect(existsSync(dbPath)).toBe(false);
  });
});

describe('runInitWizard', () => {
  const temp = createTempDirFactory();
  afterEach(() => temp.cleanup());

  it('runs public mode wizard end-to-end: generates master key, migrates channels.json, enables Admin API with 0600 scrypt config, writes 0600 .env', async () => {
    const dir = temp.make();
    const dataDir = join(dir, 'data');
    mkdirSync(dataDir, { recursive: true });
    const envPath = join(dir, '.env');
    const dbPath = join(dataDir, 'bot.sqlite');
    const channelsPath = join(dataDir, 'channels.json');
    const adminApiConfigPath = join(dataDir, 'admin-api.json');
    const pidFilePath = join(dataDir, 'bot.pid');

    writeFileSync(envPath, '# existing comment\nKEEP_ME=123\nPUBG_API_KEY=' + TEST_PUBG_KEY + '\n', 'utf8');
    writeFileSync(
      channelsPath,
      JSON.stringify({
        version: 1,
        channels: [
          {
            channelId: 'wiz-ch-1',
            guildId: 'wiz-guild-1',
            pubgApiKey: 'env:PUBG_API_KEY',
            adminKookIds: ['50001'],
          },
        ],
      }),
      'utf8',
    );

    const outputLines: string[] = [];
    const asker = createScriptedAsker([
      '2', // Step 1: public
      TEST_BOT_TOKEN, // Step 2: KOOK_BOT_TOKEN
      '987654321', // Step 2: KOOK_APP_ID
      '50001,50002', // Step 2: SUPER_ADMIN_KOOK_IDS
      'y', // Step 3: confirm migrate channels.json
      'y', // Step 3: import default PUBG_API_KEY as shared key
      'y', // Step 4: enable Admin API
      '', // Step 4: default host 127.0.0.1
      '', // Step 4: default port 8787
      'https://admin.example.com', // Step 4: CORS origin
    ]);

    const res = await runInitWizard({
      cwd: dir,
      envFilePath: envPath,
      dbPath,
      channelsFilePath: channelsPath,
      adminApiConfigPath,
      pidFilePath,
      env: {},
      ask: asker.ask,
      output: (line) => outputLines.push(line),
      nowIso: () => '2026-12-26T10:00:00.000Z',
    });

    expect(res.deploymentProfile).toBe('public');
    expect(res.generatedMasterKey).toBe(true);
    expect(res.migrationResult?.migratedChannelIds).toEqual(['wiz-ch-1']);
    expect(res.migrationResult?.importedSharedKeyId).toBeTruthy();
    expect(res.migrationResult?.archivedChannelsFilePath).toBeTruthy();
    expect(res.adminApiEnabled).toBe(true);
    expect(res.adminApiExitCode).toBe(0);

    // .env updated with 0600 and preserves unrelated vars
    expect(statSync(envPath).mode & 0o777).toBe(0o600);
    const savedEnv = parseEnvFileContent(readFileSync(envPath, 'utf8'));
    expect(savedEnv.KEEP_ME).toBe('123');
    expect(savedEnv.DEPLOYMENT_PROFILE).toBe('public');
    expect(savedEnv.KOOK_BOT_TOKEN).toBe(TEST_BOT_TOKEN);
    expect(savedEnv.KOOK_APP_ID).toBe('987654321');
    expect(savedEnv.SUPER_ADMIN_KOOK_IDS).toBe('50001,50002');
    expect(savedEnv.CONFIG_MASTER_KEY).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(envPath, 'utf8')).toContain('# existing comment');

    // admin-api.json saved 0600 with scrypt hash matching printed plaintext secret
    expect(statSync(adminApiConfigPath).mode & 0o777).toBe(0o600);
    const adminCfg = loadAdminApiConfig(adminApiConfigPath)!;
    expect(adminCfg.enabled).toBe(true);
    expect(adminCfg.host).toBe('127.0.0.1');
    expect(adminCfg.port).toBe(8787);
    expect(adminCfg.corsOrigins).toEqual(['https://admin.example.com']);

    const joinedOut = outputLines.join('\n');
    expect(joinedOut).toContain('127.0.0.1:8787:8787');
    expect(joinedOut).toContain(`Endpoint: http://127.0.0.1:8787/${adminCfg.pathPrefix}`);
    expect(joinedOut).not.toContain(TEST_BOT_TOKEN);
    expect(joinedOut).not.toContain(TEST_PUBG_KEY);
    const secretLine = outputLines.find((l) => l.startsWith('Secret: '));
    expect(secretLine).toBeDefined();
    const printedSecret = secretLine!.slice('Secret: '.length).trim();
    expect(verifyAdminSecret(printedSecret, adminCfg.secretSalt, adminCfg.secretHash)).toBe(true);
    expect(joinedOut).toContain(savedEnv.CONFIG_MASTER_KEY!);
  });

  it('runs private mode wizard without generating master key or enabling Admin API by default', async () => {
    const dir = temp.make();
    const envPath = join(dir, '.env');
    writeFileSync(envPath, `KOOK_BOT_TOKEN=${TEST_BOT_TOKEN}\nEXISTING=yes\n`, 'utf8');
    const outputLines: string[] = [];
    const asker = createScriptedAsker([
      '', // Step 1: default private
      '', // Step 2: keep existing KOOK_BOT_TOKEN
      '', // Step 2: optional KOOK_APP_ID
      '', // Step 2: optional SUPER_ADMIN_KOOK_IDS
      '', // Step 4: Admin API default N
    ]);

    const res = await runInitWizard({
      cwd: dir,
      envFilePath: envPath,
      adminApiConfigPath: join(dir, 'admin-api.json'),
      env: {},
      ask: asker.ask,
      output: (line) => outputLines.push(line),
    });

    expect(res.deploymentProfile).toBe('private');
    expect(res.generatedMasterKey).toBe(false);
    expect(res.migrationResult).toBeNull();
    expect(res.adminApiEnabled).toBe(false);
    expect(existsSync(join(dir, 'admin-api.json'))).toBe(false);

    const savedEnv = parseEnvFileContent(readFileSync(envPath, 'utf8'));
    expect(savedEnv.DEPLOYMENT_PROFILE).toBe('private');
    expect(savedEnv.KOOK_BOT_TOKEN).toBe(TEST_BOT_TOKEN);
    expect(savedEnv.EXISTING).toBe('yes');
    expect(savedEnv.CONFIG_MASTER_KEY).toBeUndefined();
    expect(outputLines.join('\n')).not.toContain(TEST_BOT_TOKEN);
  });

  it('preserves existing CONFIG_MASTER_KEY and keeps channels.json untouched when user declines migration', async () => {
    const dir = temp.make();
    const envPath = join(dir, '.env');
    const channelsPath = join(dir, 'channels.json');
    const dbPath = join(dir, 'bot.sqlite');
    writeFileSync(
      envPath,
      `KOOK_BOT_TOKEN=${TEST_BOT_TOKEN}\nCONFIG_MASTER_KEY=${TEST_MASTER_KEY_HEX}\n`,
      'utf8',
    );
    writeFileSync(
      channelsPath,
      JSON.stringify({ version: 1, channels: [{ channelId: 'ch-keep', pubgApiKey: TEST_PUBG_KEY }] }),
      'utf8',
    );
    const outputLines: string[] = [];
    const asker = createScriptedAsker([
      '2', // public
      '', // keep KOOK_BOT_TOKEN
      '', // skip KOOK_APP_ID
      '', // skip SUPER_ADMIN_KOOK_IDS
      'n', // decline migration
      'n', // keep Admin API disabled
    ]);

    const res = await runInitWizard({
      cwd: dir,
      envFilePath: envPath,
      dbPath,
      channelsFilePath: channelsPath,
      adminApiConfigPath: join(dir, 'admin-api.json'),
      env: {},
      ask: asker.ask,
      output: (line) => outputLines.push(line),
    });

    expect(res.deploymentProfile).toBe('public');
    expect(res.generatedMasterKey).toBe(false);
    expect(res.migrationResult).toBeNull();
    expect(existsSync(channelsPath)).toBe(true);
    expect(existsSync(dbPath)).toBe(false);
    expect(outputLines.join('\n')).not.toContain(TEST_MASTER_KEY_HEX);
    expect(outputLines.join('\n')).not.toContain(TEST_BOT_TOKEN);
  });
});

describe('unified cli entrypoint (runCli)', () => {
  const temp = createTempDirFactory();
  afterEach(() => temp.cleanup());

  it('routes migrate-to-public flags, admin-api status, help, and unknown commands', async () => {
    const dir = temp.make();
    const dbPath = join(dir, 'bot.sqlite');
    const channelsPath = join(dir, 'channels.json');
    const envPath = join(dir, '.env');
    writeFileSync(
      envPath,
      `CONFIG_MASTER_KEY=${TEST_MASTER_KEY_HEX}\nPUBG_API_KEY=${TEST_PUBG_KEY}\n`,
      'utf8',
    );
    writeFileSync(
      channelsPath,
      JSON.stringify({
        version: 1,
        channels: [
          {
            channelId: 'cli-ch-1',
            guildId: 'cli-g-1',
            pubgApiKey: 'env:PUBG_API_KEY',
          },
        ],
      }),
      'utf8',
    );

    const out: string[] = [];
    const err: string[] = [];
    const migrateCode = await runCli(
      [
        'migrate-to-public',
        '--channels',
        channelsPath,
        '--db',
        dbPath,
        '--no-shared-key',
      ],
      {
        cwd: dir,
        env: {},
        envFilePath: envPath,
        stdout: (m) => out.push(m),
        stderr: (m) => err.push(m),
      },
    );
    expect(migrateCode).toBe(0);
    expect(err).toEqual([]);
    expect(out.join('\n')).toContain('cli-ch-1');
    expect(out.join('\n')).not.toContain(TEST_PUBG_KEY);
    expect(out.join('\n')).not.toContain(TEST_MASTER_KEY_HEX);

    const verifyDb = openDatabase(dbPath);
    try {
      expect((verifyDb.prepare('SELECT COUNT(*) AS cnt FROM channels').get() as { cnt: number }).cnt).toBe(1);
      expect((verifyDb.prepare('SELECT COUNT(*) AS cnt FROM shared_pubg_keys').get() as { cnt: number }).cnt).toBe(0);
    } finally {
      verifyDb.close();
    }

    // admin-api delegation
    const adminOut: string[] = [];
    const adminCode = await runCli(['admin-api', 'status'], {
      cwd: dir,
      env: { ADMIN_API_CONFIG_PATH: join(dir, 'admin-api.json') },
      stdout: (m) => adminOut.push(m),
      stderr: () => undefined,
    });
    expect(adminCode).toBe(0);
    expect(adminOut.join('\n')).toContain('not configured');

    // help command
    const helpOut: string[] = [];
    const helpCode = await runCli(['--help'], {
      stdout: (m) => helpOut.push(m),
      stderr: () => undefined,
    });
    expect(helpCode).toBe(0);
    expect(helpOut.join('\n')).toContain('migrate-to-public');

    // unknown command prints concise Chinese help and exits non-zero
    const badErr: string[] = [];
    const badCode = await runCli(['bogus-cmd'], {
      stdout: () => undefined,
      stderr: (m) => badErr.push(m),
    });
    expect(badCode).toBe(1);
    expect(badErr.join('\n')).toContain('未知命令');
    expect(badErr.join('\n')).toContain('admin-api');
  });
});
