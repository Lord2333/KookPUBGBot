import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/env.js';

const BASE_ENV: NodeJS.ProcessEnv = {
  KOOK_BOT_TOKEN: 'test-kook-token',
  KOOK_CHANNEL_ID: 'channel-123',
  PUBG_API_KEY: 'test-pubg-key',
};

describe('loadConfig', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'kook-pubg-env-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('applies documented defaults when only required env vars are provided', () => {
    const cwd = makeTempDir();
    const config = loadConfig({ ...BASE_ENV }, cwd);

    expect(config).toEqual({
      kookBotToken: 'test-kook-token',
      kookChannelId: 'channel-123',
      pubgApiKey: 'test-pubg-key',
      pubgPlatform: 'steam',
      interactionMode: 'push_only',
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
      dbPath: './data/bot.sqlite',
      playersFilePath: './data/players.json',
      seedPlayers: [],
      pubgHttpProxy: undefined,
      browserIdleTimeoutSec: 60,
      timezone: 'Asia/Shanghai',
      logLevel: 'info',
      startupNotifyEnabled: true,
      dailySummaryEnabled: true,
      updateCheckEnabled: true,
      updateCheckRepo: 'Lord2333/KookPUBGBot',
      updateCheckBranch: 'main',
      updateCheckIntervalHours: 6,
    });
  });

  it('parses optional overrides including booleans, admin IDs, and timezone', () => {
    const cwd = makeTempDir();
    const config = loadConfig(
      {
        ...BASE_ENV,
        PUBG_PLATFORM: 'kakao',
        INTERACTION_MODE: 'interactive',
        ADVICE_MODE: 'llm',
        LLM_BASE_URL: 'https://relay.example.com/v1',
        LLM_API_KEY: 'sk-test-relay-key',
        LLM_MODEL: 'gpt-4o-mini',
        POLL_INTERVAL_SEC: '45',
        MAX_MATCH_AGE_MINUTES: '30',
        INCLUDE_ARCADE: 'true',
        INCLUDE_CUSTOM: 'false',
        ADMIN_KOOK_IDS: ' admin-1, admin-2 , , admin-1 ',
        DB_PATH: '/var/lib/bot/custom.sqlite',
        PLAYERS_FILE_PATH: './custom-players.json',
        BROWSER_IDLE_TIMEOUT_SEC: '90',
        TZ: 'UTC',
        LOG_LEVEL: 'debug',
      },
      cwd,
    );

    expect(config.pubgPlatform).toBe('kakao');
    expect(config.interactionMode).toBe('interactive');
    expect(config.adviceMode).toBe('llm');
    expect(config.llm).toEqual({
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-test-relay-key',
      model: 'gpt-4o-mini',
      scope: 'both',
      style: 'balanced',
      timeoutMs: 15000,
      maxRetries: 1,
    });
    expect(config.pollIntervalSec).toBe(45);
    expect(config.maxMatchAgeMinutes).toBe(30);
    expect(config.includeArcade).toBe(true);
    expect(config.includeCustom).toBe(false);
    expect(config.adminKookIds).toEqual(['admin-1', 'admin-2']);
    expect(config.dbPath).toBe('/var/lib/bot/custom.sqlite');
    expect(config.playersFilePath).toBe('./custom-players.json');
    expect(config.browserIdleTimeoutSec).toBe(90);
    expect(config.timezone).toBe('UTC');
    expect(config.logLevel).toBe('debug');
  });

  it('parses SEED_PLAYERS as CSV', () => {
    const cwd = makeTempDir();
    const config = loadConfig(
      {
        ...BASE_ENV,
        SEED_PLAYERS: 'Alice, Bob , , Charlie',
      },
      cwd,
    );

    expect(config.seedPlayers).toEqual([
      { pubgName: 'Alice' },
      { pubgName: 'Bob' },
      { pubgName: 'Charlie' },
    ]);
  });

  it('parses SEED_PLAYERS as JSON array of objects or strings', () => {
    const cwd = makeTempDir();
    const config = loadConfig(
      {
        ...BASE_ENV,
        SEED_PLAYERS:
          '[{"pubgName":"Alice","displayName":"阿丽"},{"pubgName":"Bob","platform":"xbox"},"Charlie"]',
      },
      cwd,
    );

    expect(config.seedPlayers).toEqual([
      { pubgName: 'Alice', displayName: '阿丽' },
      { pubgName: 'Bob', platform: 'xbox' },
      { pubgName: 'Charlie' },
    ]);
  });

  it('gives data/players.json precedence over SEED_PLAYERS when file exists', () => {
    const cwd = makeTempDir();
    mkdirSync(join(cwd, 'data'), { recursive: true });
    writeFileSync(
      join(cwd, 'data', 'players.json'),
      JSON.stringify([
        { pubgName: 'FileAlice', displayName: '文件阿丽', platform: 'steam' },
        { pubgName: 'FileBob' },
      ]),
      'utf8',
    );

    const config = loadConfig(
      {
        ...BASE_ENV,
        SEED_PLAYERS: 'EnvOnlyPlayer',
      },
      cwd,
    );

    expect(config.seedPlayers).toEqual([
      { pubgName: 'FileAlice', displayName: '文件阿丽', platform: 'steam' },
      { pubgName: 'FileBob' },
    ]);
  });

  it('prefers PUBG_HTTP_PROXY over HTTPS_PROXY and falls back to HTTPS_PROXY', () => {
    const cwd = makeTempDir();

    const bothSet = loadConfig(
      {
        ...BASE_ENV,
        PUBG_HTTP_PROXY: 'http://pubg-proxy.local:8080',
        HTTPS_PROXY: 'http://general-proxy.local:3128',
      },
      cwd,
    );
    expect(bothSet.pubgHttpProxy).toBe('http://pubg-proxy.local:8080');

    const fallback = loadConfig(
      {
        ...BASE_ENV,
        PUBG_HTTP_PROXY: '   ',
        HTTPS_PROXY: 'http://general-proxy.local:3128',
      },
      cwd,
    );
    expect(fallback.pubgHttpProxy).toBe('http://general-proxy.local:3128');
  });

  it('throws descriptive validation errors when required keys are missing', () => {
    const cwd = makeTempDir();

    expect(() => loadConfig({}, cwd)).toThrow(/KOOK_BOT_TOKEN/);
    expect(() => loadConfig({}, cwd)).toThrow(/KOOK_CHANNEL_ID/);
    expect(() => loadConfig({}, cwd)).toThrow(/PUBG_API_KEY/);

    expect(() =>
      loadConfig(
        {
          KOOK_BOT_TOKEN: 'tok',
          KOOK_CHANNEL_ID: 'ch',
        },
        cwd,
      ),
    ).toThrow(/PUBG_API_KEY/);
  });

  it('throws descriptive errors for invalid enum, boolean, number, or JSON seed values', () => {
    const cwd = makeTempDir();

    expect(() =>
      loadConfig({ ...BASE_ENV, INTERACTION_MODE: 'webhook' }, cwd),
    ).toThrow(/INTERACTION_MODE/);

    expect(() =>
      loadConfig({ ...BASE_ENV, POLL_INTERVAL_SEC: '0' }, cwd),
    ).toThrow(/POLL_INTERVAL_SEC/);

    expect(() =>
      loadConfig({ ...BASE_ENV, INCLUDE_ARCADE: 'maybe' }, cwd),
    ).toThrow(/INCLUDE_ARCADE/);

    expect(() =>
      loadConfig({ ...BASE_ENV, SEED_PLAYERS: '[{"invalid":1}]' }, cwd),
    ).toThrow(/SEED_PLAYERS/);

    expect(() =>
      loadConfig({ ...BASE_ENV, SEED_PLAYERS: '{"pubgName":"Alice"}' }, cwd),
    ).toThrow(/SEED_PLAYERS/);

    expect(() =>
      loadConfig({ ...BASE_ENV, PUBG_HTTP_PROXY: 'ftp://proxy.local:21' }, cwd),
    ).toThrow(/PUBG_HTTP_PROXY/);
  });

  it('redacts proxy credentials in thrown configuration errors for invalid proxy URLs', () => {
    const cwd = makeTempDir();

    const invalidProxyCases = [
      {
        input: 'socks5://alice:super-secret-pass@proxy.local:1080',
        secret: 'super-secret-pass',
        user: 'alice',
      },
      {
        input: 'alice:raw-secret-123@proxy.local:7890',
        secret: 'raw-secret-123',
        user: 'alice',
      },
      {
        input: 'http://bob:p@ssword99@:badport',
        secret: 'p@ssword99',
        user: 'bob',
      },
    ];

    for (const testCase of invalidProxyCases) {
      let thrown: Error | undefined;
      try {
        loadConfig({ ...BASE_ENV, PUBG_HTTP_PROXY: testCase.input }, cwd);
      } catch (err) {
        thrown = err as Error;
      }

      expect(thrown).toBeInstanceOf(Error);
      expect(thrown?.message).toMatch(/PUBG_HTTP_PROXY/);
      expect(thrown?.message).toContain('***@');
      expect(thrown?.message).not.toContain(testCase.secret);
      expect(thrown?.message).not.toContain(testCase.user);
    }
  });

  it('loads data/players.example.json cleanly', () => {
    const config = loadConfig(
      {
        ...BASE_ENV,
        PLAYERS_FILE_PATH: './data/players.example.json',
      },
      process.cwd(),
    );

    expect(config.seedPlayers).toEqual([
      { pubgName: 'ExamplePlayer1', displayName: '队长', platform: 'steam' },
      { pubgName: 'ExamplePlayer2', displayName: '狙击手' },
    ]);
  });

  it('loads update check defaults, supports overrides, and validates UPDATE_CHECK_REPO format', () => {
    const cwd = makeTempDir();
    const defaults = loadConfig(BASE_ENV, cwd);
    expect(defaults.updateCheckEnabled).toBe(true);
    expect(defaults.updateCheckRepo).toBe('Lord2333/KookPUBGBot');
    expect(defaults.updateCheckBranch).toBe('main');
    expect(defaults.updateCheckIntervalHours).toBe(6);

    const custom = loadConfig(
      {
        ...BASE_ENV,
        INCLUDE_IBR: 'false',
        UPDATE_CHECK_ENABLED: 'false',
        UPDATE_CHECK_REPO: 'my-org/custom-bot',
        UPDATE_CHECK_BRANCH: 'release',
        UPDATE_CHECK_INTERVAL_HOURS: '12',
      },
      cwd,
    );
    expect(custom.includeIbr).toBe(false);
    expect(custom.updateCheckEnabled).toBe(false);
    expect(custom.updateCheckRepo).toBe('my-org/custom-bot');
    expect(custom.updateCheckBranch).toBe('release');
    expect(custom.updateCheckIntervalHours).toBe(12);

    expect(() =>
      loadConfig({ ...BASE_ENV, UPDATE_CHECK_REPO: 'invalid-repo-format' }, cwd),
    ).toThrow(/UPDATE_CHECK_REPO/);
  });

  it('loads POLL_SCHEDULE from env, gives POLL_SCHEDULE_FILE_PATH precedence, validates cron rules, and loads data/poll-schedule.example.json', () => {
    const cwd = makeTempDir();

    const fromEnv = loadConfig(
      {
        ...BASE_ENV,
        POLL_SCHEDULE: `'{"0 1 * * *":"60","30 13 * * 1-5":"30","30 13 * * 0,6":"10"}'`,
        POLL_ACTIVE_IDLE_MINUTES: '20',
        STARTUP_NOTIFY_ENABLED: 'false',
        DAILY_SUMMARY_ENABLED: 'false',
      },
      cwd,
    );
    expect(fromEnv.pollSchedule).toEqual([
      { cron: '0 1 * * *', intervalSec: 3600 },
      { cron: '30 13 * * 1-5', intervalSec: 1800 },
      { cron: '30 13 * * 0,6', intervalSec: 600 },
    ]);
    expect(fromEnv.pollActiveIdleMinutes).toBe(20);
    expect(fromEnv.startupNotifyEnabled).toBe(false);
    expect(fromEnv.dailySummaryEnabled).toBe(false);

    // File takes precedence over POLL_SCHEDULE env var
    mkdirSync(join(cwd, 'data'), { recursive: true });
    writeFileSync(
      join(cwd, 'data', 'poll-schedule.json'),
      JSON.stringify({ '0 18 * * *': '5' }),
      'utf8',
    );
    const fromFile = loadConfig(
      {
        ...BASE_ENV,
        POLL_SCHEDULE: '{"0 1 * * *":"60"}',
      },
      cwd,
    );
    expect(fromFile.pollSchedule).toEqual([{ cron: '0 18 * * *', intervalSec: 300 }]);

    // Shipped data/poll-schedule.example.json loads cleanly
    const fromExample = loadConfig(
      {
        ...BASE_ENV,
        POLL_SCHEDULE_FILE_PATH: './data/poll-schedule.example.json',
      },
      process.cwd(),
    );
    expect(fromExample.pollSchedule).toEqual([
      { cron: '0 1 * * *', intervalSec: 3600 },
      { cron: '0 8 * * *', intervalSec: 1800 },
      { cron: '30 13 * * 1-5', intervalSec: 1800 },
      { cron: '30 13 * * 0,6', intervalSec: 600 },
      { cron: '0 18 * * *', intervalSec: 300 },
    ]);

    expect(() =>
      loadConfig({ ...BASE_ENV, POLL_SCHEDULE: '{"bad cron":"30"}' }, makeTempDir()),
    ).toThrow(/POLL_SCHEDULE/);
    expect(() =>
      loadConfig({ ...BASE_ENV, POLL_ACTIVE_IDLE_MINUTES: '0' }, makeTempDir()),
    ).toThrow(/POLL_ACTIVE_IDLE_MINUTES/);
  });

  it('succeeds without LLM_* vars when ADVICE_MODE is rules or off and leaves config.llm undefined', () => {
    const cwd = makeTempDir();

    const rulesConfig = loadConfig({ ...BASE_ENV, ADVICE_MODE: 'rules' }, cwd);
    expect(rulesConfig.adviceMode).toBe('rules');
    expect(rulesConfig.llm).toBeUndefined();

    const offConfig = loadConfig({ ...BASE_ENV, ADVICE_MODE: 'off' }, cwd);
    expect(offConfig.adviceMode).toBe('off');
    expect(offConfig.llm).toBeUndefined();

    const rulesWithValidLlm = loadConfig(
      {
        ...BASE_ENV,
        ADVICE_MODE: 'rules',
        LLM_BASE_URL: 'https://relay.example.com/v1',
        LLM_API_KEY: 'sk-unused-in-rules',
        LLM_MODEL: 'deepseek-chat',
      },
      cwd,
    );
    expect(rulesWithValidLlm.llm).toBeUndefined();
  });

  it('fails fast when ADVICE_MODE=llm is missing required LLM vars without leaking secrets', () => {
    const cwd = makeTempDir();

    let missingAllErr: Error | undefined;
    try {
      loadConfig({ ...BASE_ENV, ADVICE_MODE: 'llm' }, cwd);
    } catch (err) {
      missingAllErr = err as Error;
    }
    expect(missingAllErr).toBeInstanceOf(Error);
    expect(missingAllErr?.message).toMatch(/LLM_BASE_URL/);
    expect(missingAllErr?.message).toMatch(/LLM_API_KEY/);
    expect(missingAllErr?.message).toMatch(/LLM_MODEL/);

    const secretKey = 'sk-never-leak-this-secret-98765';
    let missingSomeErr: Error | undefined;
    try {
      loadConfig(
        {
          ...BASE_ENV,
          ADVICE_MODE: 'llm',
          LLM_API_KEY: secretKey,
        },
        cwd,
      );
    } catch (err) {
      missingSomeErr = err as Error;
    }
    expect(missingSomeErr).toBeInstanceOf(Error);
    expect(missingSomeErr?.message).toMatch(/LLM_BASE_URL/);
    expect(missingSomeErr?.message).toMatch(/LLM_MODEL/);
    expect(missingSomeErr?.message).not.toContain(secretKey);

    expect(() =>
      loadConfig(
        {
          ...BASE_ENV,
          ADVICE_MODE: 'llm',
          LLM_BASE_URL: 'https://relay.example.com/v1',
          LLM_API_KEY: '   ',
          LLM_MODEL: 'deepseek-chat',
        },
        cwd,
      ),
    ).toThrow(/LLM_API_KEY/);
  });

  it('parses LLM_* defaults, overrides, boundary values, and does not inherit PUBG_HTTP_PROXY or HTTPS_PROXY', () => {
    const cwd = makeTempDir();

    const defaultsWithGlobalProxy = loadConfig(
      {
        ...BASE_ENV,
        ADVICE_MODE: 'llm',
        LLM_BASE_URL: '  https://relay.example.com/v1  ',
        LLM_API_KEY: '  sk-relay-key  ',
        LLM_MODEL: '  deepseek-chat  ',
        PUBG_HTTP_PROXY: 'http://pubg-proxy.local:8080',
        HTTPS_PROXY: 'http://general-proxy.local:3128',
      },
      cwd,
    );
    expect(defaultsWithGlobalProxy.pubgHttpProxy).toBe('http://pubg-proxy.local:8080');
    expect(defaultsWithGlobalProxy.llm).toEqual({
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-relay-key',
      model: 'deepseek-chat',
      scope: 'both',
      style: 'balanced',
      timeoutMs: 15000,
      maxRetries: 1,
    });
    expect(defaultsWithGlobalProxy.llm?.httpProxy).toBeUndefined();
    expect(defaultsWithGlobalProxy.llm?.extraPrompt).toBeUndefined();

    const maxExtraPrompt = '角'.repeat(300);
    const overridden = loadConfig(
      {
        ...BASE_ENV,
        ADVICE_MODE: 'llm',
        LLM_BASE_URL: 'http://127.0.0.1:3000/openai/v1',
        LLM_API_KEY: 'sk-custom',
        LLM_MODEL: 'gemini-2.5-flash',
        LLM_SCOPE: 'daily',
        LLM_STYLE: 'roast',
        LLM_EXTRA_PROMPT: `  ${maxExtraPrompt}  `,
        LLM_TIMEOUT_MS: '3000',
        LLM_MAX_RETRIES: '0',
        LLM_HTTP_PROXY: 'http://llm-proxy.local:7890',
        PUBG_HTTP_PROXY: 'http://pubg-proxy.local:8080',
      },
      cwd,
    );
    expect(overridden.llm).toEqual({
      baseUrl: 'http://127.0.0.1:3000/openai/v1',
      apiKey: 'sk-custom',
      model: 'gemini-2.5-flash',
      scope: 'daily',
      style: 'roast',
      extraPrompt: maxExtraPrompt,
      timeoutMs: 3000,
      maxRetries: 0,
      httpProxy: 'http://llm-proxy.local:7890',
    });

    const upperBounds = loadConfig(
      {
        ...BASE_ENV,
        ADVICE_MODE: 'llm',
        LLM_BASE_URL: 'https://relay.example.com',
        LLM_API_KEY: 'sk-upper',
        LLM_MODEL: 'gpt-4o-mini',
        LLM_SCOPE: 'match',
        LLM_STYLE: 'tactical',
        LLM_TIMEOUT_MS: '60000',
        LLM_MAX_RETRIES: '2',
      },
      cwd,
    );
    expect(upperBounds.llm).toMatchObject({
      scope: 'match',
      style: 'tactical',
      timeoutMs: 60000,
      maxRetries: 2,
    });
  });

  it('validates invalid LLM_* URLs, enums, numeric bounds, extraPrompt length, and redacts proxy/URL secrets', () => {
    const cwd = makeTempDir();
    const validLlmBase = {
      ...BASE_ENV,
      ADVICE_MODE: 'llm',
      LLM_BASE_URL: 'https://relay.example.com/v1',
      LLM_API_KEY: 'sk-safe-check-token',
      LLM_MODEL: 'gpt-4o-mini',
    };

    expect(() =>
      loadConfig({ ...validLlmBase, LLM_BASE_URL: 'ftp://relay.example.com/v1' }, cwd),
    ).toThrow(/LLM_BASE_URL/);
    expect(() =>
      loadConfig({ ...validLlmBase, LLM_BASE_URL: 'not-a-url' }, cwd),
    ).toThrow(/LLM_BASE_URL/);
    expect(() =>
      loadConfig({ ...validLlmBase, LLM_BASE_URL: 'http://' }, cwd),
    ).toThrow(/LLM_BASE_URL/);

    // Invalid LLM_BASE_URL redacts credentials and strips query params
    let badBaseErr: Error | undefined;
    try {
      loadConfig(
        {
          ...validLlmBase,
          LLM_BASE_URL: 'ftp://alice:url-secret@relay.example.com/v1?api_key=query-secret',
        },
        cwd,
      );
    } catch (err) {
      badBaseErr = err as Error;
    }
    expect(badBaseErr?.message).toMatch(/LLM_BASE_URL/);
    expect(badBaseErr?.message).not.toContain('alice');
    expect(badBaseErr?.message).not.toContain('url-secret');
    expect(badBaseErr?.message).not.toContain('query-secret');

    expect(() =>
      loadConfig({ ...validLlmBase, LLM_SCOPE: 'weekly' }, cwd),
    ).toThrow(/LLM_SCOPE/);
    expect(() =>
      loadConfig({ ...validLlmBase, LLM_STYLE: 'angry' }, cwd),
    ).toThrow(/LLM_STYLE/);

    expect(() =>
      loadConfig({ ...validLlmBase, LLM_TIMEOUT_MS: '2999' }, cwd),
    ).toThrow(/LLM_TIMEOUT_MS/);
    expect(() =>
      loadConfig({ ...validLlmBase, LLM_TIMEOUT_MS: '60001' }, cwd),
    ).toThrow(/LLM_TIMEOUT_MS/);
    expect(() =>
      loadConfig({ ...validLlmBase, LLM_TIMEOUT_MS: '-1' }, cwd),
    ).toThrow(/LLM_TIMEOUT_MS/);
    expect(() =>
      loadConfig({ ...validLlmBase, LLM_TIMEOUT_MS: '15.5' }, cwd),
    ).toThrow(/LLM_TIMEOUT_MS/);
    expect(() =>
      loadConfig({ ...validLlmBase, LLM_TIMEOUT_MS: 'fast' }, cwd),
    ).toThrow(/LLM_TIMEOUT_MS/);

    expect(() =>
      loadConfig({ ...validLlmBase, LLM_MAX_RETRIES: '-1' }, cwd),
    ).toThrow(/LLM_MAX_RETRIES/);
    expect(() =>
      loadConfig({ ...validLlmBase, LLM_MAX_RETRIES: '3' }, cwd),
    ).toThrow(/LLM_MAX_RETRIES/);
    expect(() =>
      loadConfig({ ...validLlmBase, LLM_MAX_RETRIES: 'once' }, cwd),
    ).toThrow(/LLM_MAX_RETRIES/);

    // Extra prompt > 300 chars fails without echoing prompt content
    const tooLongPrompt = `PRIVATE_PROMPT_${'x'.repeat(290)}`;
    let promptErr: Error | undefined;
    try {
      loadConfig({ ...validLlmBase, LLM_EXTRA_PROMPT: tooLongPrompt }, cwd);
    } catch (err) {
      promptErr = err as Error;
    }
    expect(promptErr?.message).toMatch(/LLM_EXTRA_PROMPT/);
    expect(promptErr?.message).not.toContain('PRIVATE_PROMPT_');

    // Invalid LLM_HTTP_PROXY redacts credentials
    let badProxyErr: Error | undefined;
    try {
      loadConfig(
        {
          ...validLlmBase,
          LLM_HTTP_PROXY: 'socks5://bob:llm-proxy-secret@proxy.local:1080',
        },
        cwd,
      );
    } catch (err) {
      badProxyErr = err as Error;
    }
    expect(badProxyErr?.message).toMatch(/LLM_HTTP_PROXY/);
    expect(badProxyErr?.message).toContain('***@');
    expect(badProxyErr?.message).not.toContain('bob');
    expect(badProxyErr?.message).not.toContain('llm-proxy-secret');

    // Explicitly provided invalid LLM_* values fail even when ADVICE_MODE=rules
    expect(() =>
      loadConfig({ ...BASE_ENV, ADVICE_MODE: 'rules', LLM_SCOPE: 'invalid' }, cwd),
    ).toThrow(/LLM_SCOPE/);
    expect(() =>
      loadConfig({ ...BASE_ENV, ADVICE_MODE: 'rules', LLM_TIMEOUT_MS: '100' }, cwd),
    ).toThrow(/LLM_TIMEOUT_MS/);
    expect(() =>
      loadConfig({ ...BASE_ENV, ADVICE_MODE: 'rules', LLM_BASE_URL: 'ftp://bad.local' }, cwd),
    ).toThrow(/LLM_BASE_URL/);
  });
});
