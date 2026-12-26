import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/env.js';
import {
  DEFAULT_SMART_POLL_SCHEDULE,
  loadFileChannelsConfig,
  resolveEnvPlaceholder,
} from '../../src/config/channels-config.js';

describe('resolveEnvPlaceholder', () => {
  it('returns literal strings unchanged', () => {
    expect(resolveEnvPlaceholder('literal-key', {}, 'pubgApiKey')).toBe('literal-key');
  });

  it('resolves valid env:VAR_NAME placeholders from provided env', () => {
    expect(
      resolveEnvPlaceholder('env:MY_PUBG_KEY_1', { MY_PUBG_KEY_1: '  secret-123  ' }, 'pubgApiKey'),
    ).toBe('secret-123');
  });

  it('rejects missing, blank, or malformed env placeholders without leaking other env vars', () => {
    const otherSecret = 'super-unrelated-env-secret-999';
    const env = { OTHER_KEY: otherSecret, BLANK_KEY: '   ' };

    for (const bad of ['env:', 'env:lower_case', 'env:BAD-NAME', 'env:123ABC']) {
      expect(() => resolveEnvPlaceholder(bad, env, 'pubgApiKey')).toThrow(/env placeholder/i);
    }

    let missingErr: Error | undefined;
    try {
      resolveEnvPlaceholder('env:MISSING_KEY', env, 'pubgApiKey');
    } catch (err) {
      missingErr = err as Error;
    }
    expect(missingErr?.message).toMatch(/MISSING_KEY/);
    expect(missingErr?.message).not.toContain(otherSecret);

    expect(() => resolveEnvPlaceholder('env:BLANK_KEY', env, 'pubgApiKey')).toThrow(/BLANK_KEY/);
  });
});

describe('loadFileChannelsConfig', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'kook-pubg-channels-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('exports the exact 5-entry DEFAULT_SMART_POLL_SCHEDULE matching .env.example', () => {
    expect(DEFAULT_SMART_POLL_SCHEDULE).toEqual([
      { cron: '0 1 * * *', intervalSec: 3600 },
      { cron: '0 8 * * *', intervalSec: 1800 },
      { cron: '30 13 * * 1-5', intervalSec: 1800 },
      { cron: '30 13 * * 0,6', intervalSec: 600 },
      { cron: '0 18 * * *', intervalSec: 300 },
    ]);
  });

  it('synthesizes a legacy_env channel when channels.json does not exist', () => {
    const cwd = makeTempDir();
    const env: NodeJS.ProcessEnv = {
      KOOK_BOT_TOKEN: 'tok',
      KOOK_CHANNEL_ID: 'legacy-ch-1',
      PUBG_API_KEY: 'legacy-pubg-key',
      ADVICE_MODE: 'llm',
      LLM_BASE_URL: 'http://host.docker.internal:11434/v1',
      LLM_API_KEY: 'sk-ollama',
      LLM_MODEL: 'qwen2.5',
      ADMIN_KOOK_IDS: 'u1,u2',
      SEED_PLAYERS: 'Alice,Bob',
      POLL_SCHEDULE: '{"0 18 * * *":"5"}',
    };
    const config = loadConfig(env, cwd);
    const loaded = loadFileChannelsConfig(config, env, cwd);

    expect(loaded.fileExists).toBe(false);
    expect(loaded.legacyPrimaryChannelId).toBe('legacy-ch-1');
    expect(loaded.warnings).toEqual([]);
    expect(loaded.channels).toHaveLength(1);
    expect(loaded.channels[0]).toMatchObject({
      channelId: 'legacy-ch-1',
      source: 'legacy_env',
      legacyPrimary: true,
      enabled: true,
      interactionMode: 'push_only',
      pubgPlatform: 'steam',
      pubgApiKey: 'legacy-pubg-key',
      pubgRateLimitRpm: 10,
      adminKookIds: ['u1', 'u2'],
      pollSchedule: [{ cron: '0 18 * * *', intervalSec: 300 }],
      adviceMode: 'llm',
      seedPlayers: [{ pubgName: 'Alice' }, { pubgName: 'Bob' }],
    });
    // Legacy .env defaults allowPrivateUrl to true
    expect(loaded.channels[0]?.llm?.allowPrivateUrl).toBe(true);
  });

  it('returns empty channels list in zero-channel cold start mode', () => {
    const cwd = makeTempDir();
    const env: NodeJS.ProcessEnv = { KOOK_BOT_TOKEN: 'tok' };
    const config = loadConfig(env, cwd);
    const loaded = loadFileChannelsConfig(config, env, cwd);

    expect(loaded.fileExists).toBe(false);
    expect(loaded.channels).toEqual([]);
    expect(loaded.legacyPrimaryChannelId).toBeUndefined();
  });

  it('merges defaults (.env < channels.json.defaults < channels[]), resolves env: placeholders, and applies layered allowPrivateLlmUrl', () => {
    const cwd = makeTempDir();
    mkdirSync(join(cwd, 'data'), { recursive: true });
    const filePath = join(cwd, 'data', 'channels.json');
    writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        defaults: {
          pubgPlatform: 'kakao',
          interactionMode: 'interactive',
          pollIntervalSec: 90,
          pollSchedule: { '0 1 * * *': '60' },
          pubgApiKey: 'env:DEFAULT_PUBG_KEY',
          pubgHttpProxy: 'env:DEFAULT_PROXY',
          adminKookIds: ['default-admin'],
          adviceMode: 'llm',
          llm: {
            baseUrl: 'https://default-relay.example.com/v1',
            apiKey: 'env:DEFAULT_LLM_KEY',
            model: 'deepseek-chat',
            scope: 'daily',
          },
        },
        channels: [
          {
            channelId: 'ch-1',
            guildId: 'g-1',
            name: '今天你鸡了吗',
            legacyPrimary: true,
            enabled: true,
            pubgApiKey: 'env:PUBG_KEY_CH1',
            pubgRateLimitRpm: 15,
            pollSchedule: { '0 18 * * *': '5' },
            llm: {
              apiKey: 'env:LLM_KEY_CH1',
              style: 'roast',
            },
            seedPlayers: [{ pubgName: 'Alice', displayName: '阿丽' }],
          },
          {
            channelId: 'ch-2',
            guildId: 'g-2',
            name: 'Local Ollama Channel',
            enabled: true,
            pollSchedule: {}, // explicitly disable schedule
            llm: {
              baseUrl: 'http://host.docker.internal:11434/v1',
              allowPrivateLlmUrl: true,
            },
          },
          {
            channelId: 'ch-3',
            enabled: false,
            adviceMode: 'rules',
          },
        ],
      }),
      'utf8',
    );
    chmodSync(filePath, 0o600);

    const env: NodeJS.ProcessEnv = {
      KOOK_BOT_TOKEN: 'tok',
      TIMEZONE: 'UTC',
      DEFAULT_PUBG_KEY: 'pubg-default-secret',
      PUBG_KEY_CH1: 'pubg-ch1-secret',
      DEFAULT_PROXY: 'http://proxy.local:7890',
      DEFAULT_LLM_KEY: 'sk-default-llm',
      LLM_KEY_CH1: 'sk-ch1-llm',
    };

    const config = loadConfig(env, cwd);
    const loaded = loadFileChannelsConfig(config, env, cwd);

    expect(loaded.fileExists).toBe(true);
    expect(loaded.warnings).toEqual([]);
    expect(loaded.legacyPrimaryChannelId).toBe('ch-1');
    expect(loaded.channels).toHaveLength(3);

    expect(loaded.channels[0]).toMatchObject({
      channelId: 'ch-1',
      source: 'file',
      legacyPrimary: true,
      pubgPlatform: 'kakao',
      interactionMode: 'interactive',
      pubgApiKey: 'pubg-ch1-secret',
      pubgRateLimitRpm: 15,
      pubgHttpProxy: 'http://proxy.local:7890',
      adminKookIds: ['default-admin'],
      pollIntervalSec: 90,
      pollSchedule: [{ cron: '0 18 * * *', intervalSec: 300 }],
      timezone: 'UTC',
      adviceMode: 'llm',
      seedPlayers: [{ pubgName: 'Alice', displayName: '阿丽' }],
    });
    expect(loaded.channels[0]?.llm).toMatchObject({
      baseUrl: 'https://default-relay.example.com/v1',
      apiKey: 'sk-ch1-llm',
      model: 'deepseek-chat',
      scope: 'daily',
      style: 'roast',
      allowPrivateUrl: false, // channels.json default is false!
    });
    // LLM must NOT inherit pubgHttpProxy
    expect(loaded.channels[0]?.llm?.httpProxy).toBeUndefined();

    // Channel 2 opts into allowPrivateLlmUrl: true and disables pollSchedule
    expect(loaded.channels[1]?.pollSchedule).toEqual([]);
    expect(loaded.channels[1]?.pubgApiKey).toBe('pubg-default-secret');
    expect(loaded.channels[1]?.llm?.baseUrl).toBe('http://host.docker.internal:11434/v1');
    expect(loaded.channels[1]?.llm?.allowPrivateUrl).toBe(true);

    // Channel 3 disables adviceMode
    expect(loaded.channels[2]?.enabled).toBe(false);
    expect(loaded.channels[2]?.adviceMode).toBe('rules');
    expect(loaded.channels[2]?.llm).toBeUndefined();
  });

  it('warns when plaintext keys are stored in a group/world-readable channels.json', () => {
    const cwd = makeTempDir();
    mkdirSync(join(cwd, 'data'), { recursive: true });
    const filePath = join(cwd, 'data', 'channels.json');
    writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        channels: [
          {
            channelId: 'ch-plain',
            pubgApiKey: 'plaintext-secret-key',
          },
        ],
      }),
      'utf8',
    );
    chmodSync(filePath, 0o644);

    const env: NodeJS.ProcessEnv = { KOOK_BOT_TOKEN: 'tok' };
    const config = loadConfig(env, cwd);
    const loaded = loadFileChannelsConfig(config, env, cwd);

    expect(loaded.warnings.length).toBeGreaterThan(0);
    expect(loaded.warnings[0]).toMatch(/chmod 600|env:/i);
    expect(loaded.warnings[0]).not.toContain('plaintext-secret-key');

    // Also warn if a plaintext llm.apiKey sits on disk while adviceMode !== 'llm'
    const llmPlainCwd = makeTempDir();
    mkdirSync(join(llmPlainCwd, 'data'), { recursive: true });
    const llmFilePath = join(llmPlainCwd, 'data', 'channels.json');
    writeFileSync(
      llmFilePath,
      JSON.stringify({
        version: 1,
        channels: [
          {
            channelId: 'ch-plain-llm',
            pubgApiKey: 'env:PUBG_KEY',
            adviceMode: 'rules',
            llm: {
              apiKey: 'sk-plaintext-unused-key-1234',
            },
          },
        ],
      }),
      'utf8',
    );
    chmodSync(llmFilePath, 0o644);
    const llmEnv: NodeJS.ProcessEnv = { KOOK_BOT_TOKEN: 'tok', PUBG_KEY: 'ok-pubg' };
    const llmLoaded = loadFileChannelsConfig(loadConfig(llmEnv, llmPlainCwd), llmEnv, llmPlainCwd);
    expect(llmLoaded.warnings.length).toBeGreaterThan(0);
    expect(llmLoaded.warnings[0]).toMatch(/chmod 600|env:/i);
    expect(llmLoaded.warnings[0]).not.toContain('sk-plaintext-unused-key-1234');
  });

  it('rejects duplicate channelIds, multiple legacyPrimary flags, invalid http LLM URL when allowPrivateLlmUrl is false, and bad env placeholders', () => {
    const cwd = makeTempDir();
    mkdirSync(join(cwd, 'data'), { recursive: true });
    const filePath = join(cwd, 'data', 'channels.json');
    const env: NodeJS.ProcessEnv = { KOOK_BOT_TOKEN: 'tok', KEY_OK: 'pubg-ok' };

    // Duplicate channelId
    writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        channels: [
          { channelId: 'dup-1', pubgApiKey: 'env:KEY_OK' },
          { channelId: 'dup-1', pubgApiKey: 'env:KEY_OK' },
        ],
      }),
    );
    expect(() => loadFileChannelsConfig(loadConfig(env, cwd), env, cwd)).toThrow(/duplicate.*dup-1/i);

    // Multiple legacyPrimary
    writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        channels: [
          { channelId: 'c1', legacyPrimary: true, pubgApiKey: 'env:KEY_OK' },
          { channelId: 'c2', legacyPrimary: true, pubgApiKey: 'env:KEY_OK' },
        ],
      }),
    );
    expect(() => loadFileChannelsConfig(loadConfig(env, cwd), env, cwd)).toThrow(/legacyPrimary/i);

    // http:// rejected when allowPrivateLlmUrl defaults to false
    writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        channels: [
          {
            channelId: 'c1',
            pubgApiKey: 'env:KEY_OK',
            adviceMode: 'llm',
            llm: {
              baseUrl: 'http://relay.example.com/v1',
              apiKey: 'env:KEY_OK',
              model: 'gpt-4o-mini',
            },
          },
        ],
      }),
    );
    expect(() => loadFileChannelsConfig(loadConfig(env, cwd), env, cwd)).toThrow(/https/i);

    // Missing env placeholder
    writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        channels: [{ channelId: 'c1', pubgApiKey: 'env:NOT_SET_VAR' }],
      }),
    );
    expect(() => loadFileChannelsConfig(loadConfig(env, cwd), env, cwd)).toThrow(/NOT_SET_VAR/);

    // Invalid JSON
    writeFileSync(filePath, '{bad json');
    expect(() => loadFileChannelsConfig(loadConfig(env, cwd), env, cwd)).toThrow(/JSON/i);
  });

  it('loads data/channels.example.json cleanly when referenced env vars are set', () => {
    const env: NodeJS.ProcessEnv = {
      KOOK_BOT_TOKEN: 'tok',
      CHANNELS_FILE_PATH: './data/channels.example.json',
      PUBG_API_KEY: 'env-default-pubg',
      PUBG_KEY_CH1: 'env-ch1-pubg',
      PUBG_HTTP_PROXY: 'http://host.docker.internal:7890',
      LLM_KEY_CH1: 'sk-ch1-example',
    };
    const config = loadConfig(env, process.cwd());
    const loaded = loadFileChannelsConfig(config, env, process.cwd());

    expect(loaded.fileExists).toBe(true);
    expect(loaded.legacyPrimaryChannelId).toBe('1111111111111111');
    expect(loaded.channels).toHaveLength(1);
    expect(loaded.channels[0]?.pubgApiKey).toBe('env-ch1-pubg');
    expect(loaded.channels[0]?.llm?.apiKey).toBe('sk-ch1-example');
    expect(loaded.channels[0]?.llm?.allowPrivateUrl).toBe(false);
  });

  it('inherits and overrides monthlySummaryEnabled across .env, defaults, and channels[]', () => {
    const cwd = makeTempDir();
    mkdirSync(join(cwd, 'data'), { recursive: true });
    writeFileSync(
      join(cwd, 'data', 'channels.json'),
      JSON.stringify({
        version: 1,
        defaults: {
          monthlySummaryEnabled: false,
        },
        channels: [
          { channelId: 'ch-inherit', pubgApiKey: 'env:PUBG_KEY' },
          { channelId: 'ch-override', pubgApiKey: 'env:PUBG_KEY', monthlySummaryEnabled: true },
        ],
      }),
      'utf8',
    );
    const env: NodeJS.ProcessEnv = {
      KOOK_BOT_TOKEN: 'tok',
      PUBG_KEY: 'ok-pubg',
      MONTHLY_SUMMARY_ENABLED: 'true',
    };
    const loaded = loadFileChannelsConfig(loadConfig(env, cwd), env, cwd);
    expect(loaded.defaults.monthlySummaryEnabled).toBe(false);
    expect(loaded.channels[0]?.monthlySummaryEnabled).toBe(false);
    expect(loaded.channels[1]?.monthlySummaryEnabled).toBe(true);

    // Without channels.json, legacy channel inherits global MONTHLY_SUMMARY_ENABLED
    const legacyCwd = makeTempDir();
    const legacyEnv: NodeJS.ProcessEnv = {
      KOOK_BOT_TOKEN: 'tok',
      KOOK_CHANNEL_ID: 'legacy-1',
      PUBG_API_KEY: 'ok-pubg',
      MONTHLY_SUMMARY_ENABLED: 'false',
    };
    const legacyLoaded = loadFileChannelsConfig(loadConfig(legacyEnv, legacyCwd), legacyEnv, legacyCwd);
    expect(legacyLoaded.defaults.monthlySummaryEnabled).toBe(false);
    expect(legacyLoaded.channels[0]?.monthlySummaryEnabled).toBe(false);
  });

  it('strictly rejects any retention fields and monthlySummaryHour in channels.json (RF-2)', () => {
    const cwd = makeTempDir();
    mkdirSync(join(cwd, 'data'), { recursive: true });
    const filePath = join(cwd, 'data', 'channels.json');
    const env: NodeJS.ProcessEnv = { KOOK_BOT_TOKEN: 'tok', PUBG_KEY: 'ok-pubg' };

    const forbiddenFields: Array<[string, unknown]> = [
      ['retention', { matchCacheDays: 2 }],
      ['matchCacheRetentionDays', 2],
      ['processedMatchRetentionDays', 30],
      ['dailyStatsRetentionMonths', 3],
      ['dataCleanupHour', 5],
      ['monthlySummaryHour', 9],
      ['matchCacheDays', 2],
      ['processedMatchDays', 30],
      ['dailyStatsMonths', 3],
      ['cleanupHour', 5],
    ];

    for (const [key, val] of forbiddenFields) {
      // Root
      writeFileSync(
        filePath,
        JSON.stringify({
          version: 1,
          [key]: val,
          channels: [{ channelId: 'ch-1', pubgApiKey: 'env:PUBG_KEY' }],
        }),
      );
      expect(() => loadFileChannelsConfig(loadConfig(env, cwd), env, cwd)).toThrow(/unrecognized/i);

      // Defaults
      writeFileSync(
        filePath,
        JSON.stringify({
          version: 1,
          defaults: { [key]: val },
          channels: [{ channelId: 'ch-1', pubgApiKey: 'env:PUBG_KEY' }],
        }),
      );
      expect(() => loadFileChannelsConfig(loadConfig(env, cwd), env, cwd)).toThrow(/unrecognized/i);

      // Channel entry
      writeFileSync(
        filePath,
        JSON.stringify({
          version: 1,
          channels: [{ channelId: 'ch-1', pubgApiKey: 'env:PUBG_KEY', [key]: val }],
        }),
      );
      expect(() => loadFileChannelsConfig(loadConfig(env, cwd), env, cwd)).toThrow(/unrecognized/i);
    }
  });

  it('emits warning when channel maxMatchAgeMinutes >= processedMatchDays * 1440', () => {
    const cwd = makeTempDir();
    mkdirSync(join(cwd, 'data'), { recursive: true });
    writeFileSync(
      join(cwd, 'data', 'channels.json'),
      JSON.stringify({
        version: 1,
        channels: [
          { channelId: 'ch-warn', pubgApiKey: 'env:PUBG_KEY', maxMatchAgeMinutes: 21600 },
          { channelId: 'ch-ok', pubgApiKey: 'env:PUBG_KEY', maxMatchAgeMinutes: 21599 },
        ],
      }),
    );
    const env: NodeJS.ProcessEnv = {
      KOOK_BOT_TOKEN: 'tok',
      PUBG_KEY: 'ok-pubg',
      PROCESSED_MATCH_RETENTION_DAYS: '15',
    };
    const loaded = loadFileChannelsConfig(loadConfig(env, cwd), env, cwd);
    expect(loaded.warnings).toHaveLength(1);
    expect(loaded.warnings[0]).toMatch(/maxMatchAgeMinutes \(21600\).*ch-warn/);
  });

  it('supports public-bot optional fields with backward-compatible defaults and validates bounds', () => {
    const cwd = makeTempDir();
    mkdirSync(join(cwd, 'data'), { recursive: true });
    const filePath = join(cwd, 'data', 'channels.json');
    const env: NodeJS.ProcessEnv = { KOOK_BOT_TOKEN: 'tok', PUBG_KEY: 'ok-pubg' };

    writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        defaults: {
          tier: 'byok_standard',
          sizeTier: 'small',
          useSharedPubgPool: false,
          dailyMsgCap: 350,
        },
        channels: [
          {
            channelId: 'ch-default',
            pubgApiKey: 'env:PUBG_KEY',
          },
          {
            channelId: 'ch-trial',
            pubgApiKey: 'env:PUBG_KEY',
            tier: 'shared_trial',
            sizeTier: 'large',
            useSharedPubgPool: true,
            sharedPubgKeyId: 'sk_01',
            dailyMsgCap: 150,
          },
          {
            channelId: 'ch-vip',
            pubgApiKey: 'env:PUBG_KEY',
            tier: 'vip',
            maxAutoWatch: 50,
            sharedPubgKeyId: null,
            dailyMsgCap: 5000,
          },
        ],
      }),
      'utf8',
    );

    const loaded = loadFileChannelsConfig(loadConfig(env, cwd), env, cwd);
    expect(loaded.defaults).toMatchObject({
      tier: 'byok_standard',
      sizeTier: 'small',
      maxAutoWatch: 20,
      useSharedPubgPool: false,
      sharedPubgKeyId: null,
      dailyMsgCap: 350,
    });
    expect(loaded.channels[0]).toMatchObject({
      channelId: 'ch-default',
      tier: 'byok_standard',
      sizeTier: 'small',
      maxAutoWatch: 20,
      useSharedPubgPool: false,
      sharedPubgKeyId: null,
      dailyMsgCap: 350,
    });
    expect(loaded.channels[1]).toMatchObject({
      channelId: 'ch-trial',
      tier: 'shared_trial',
      sizeTier: 'large',
      maxAutoWatch: 10,
      useSharedPubgPool: true,
      sharedPubgKeyId: 'sk_01',
      dailyMsgCap: 150,
    });
    expect(loaded.channels[2]).toMatchObject({
      channelId: 'ch-vip',
      tier: 'vip',
      sizeTier: 'small',
      maxAutoWatch: 50,
      useSharedPubgPool: false,
      sharedPubgKeyId: null,
      dailyMsgCap: 5000,
    });

    // Legacy env channel populates safe backward-compatible defaults
    const legacyCwd = makeTempDir();
    const legacyEnv: NodeJS.ProcessEnv = {
      KOOK_BOT_TOKEN: 'tok',
      KOOK_CHANNEL_ID: 'legacy-1',
      PUBG_API_KEY: 'ok-pubg',
    };
    const legacyLoaded = loadFileChannelsConfig(
      loadConfig(legacyEnv, legacyCwd),
      legacyEnv,
      legacyCwd,
    );
    expect(legacyLoaded.channels[0]).toMatchObject({
      tier: 'byok_standard',
      sizeTier: 'small',
      maxAutoWatch: 20,
      useSharedPubgPool: false,
      sharedPubgKeyId: null,
      dailyMsgCap: 400,
    });

    // Validation bounds
    const invalidEntries: Array<Record<string, unknown>> = [
      { tier: 'enterprise' },
      { sizeTier: 'huge' },
      { maxAutoWatch: 0 },
      { maxAutoWatch: 101 },
      { maxAutoWatch: 1.5 },
      { useSharedPubgPool: 'yes' },
      { sharedPubgKeyId: '   ' },
      { dailyMsgCap: 9 },
      { dailyMsgCap: 5001 },
    ];
    for (const bad of invalidEntries) {
      writeFileSync(
        filePath,
        JSON.stringify({
          version: 1,
          channels: [{ channelId: 'ch-bad', pubgApiKey: 'env:PUBG_KEY', ...bad }],
        }),
      );
      expect(() => loadFileChannelsConfig(loadConfig(env, cwd), env, cwd)).toThrow(
        /schema validation failed/i,
      );
    }
  });
});

