import { randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkMaxMatchAgeAgainstRetention,
  loadConfig,
  resolveLegacyPrimaryChannelId,
} from '../../src/config/env.js';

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

  it('applies documented defaults when only legacy env vars are provided (Mode A keeps onboarding disabled)', () => {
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
      channelsFilePath: './data/channels.json',
      configMasterKey: null,
      superAdminKookIds: [],
      selfServeOnboardingEnabled: false,
      selfServeOnboardingExplicit: false,
      inviteCodeRequired: false,
      llmAllowPrivateUrl: undefined,
      dynamicAllowDefaultPubgKey: false,
      dynamicAllowDefaultLlm: false,
      maxActiveChannels: 8,
      minPollIntervalSec: 30,
      telemetryConcurrency: 1,
      renderTimeoutMs: 20000,
      renderMaxQueueSize: 50,
      browserMaxRendersBeforeRecycle: 50,
      systemNotifyChannelId: 'channel-123',
      retention: {
        matchCacheDays: 1,
        processedMatchDays: 15,
        dailyStatsMonths: 1,
        cleanupHour: 4,
      },
      monthlySummaryEnabled: true,
      monthlySummaryHour: 10,
      deploymentProfile: 'private',
      renderConcurrency: 1,
      adminApiConfigPath: './data/admin-api.json',
      botPidFilePath: './data/bot.pid',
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

  it('throws descriptive validation errors when KOOK_BOT_TOKEN is missing or onboarding is disabled without any channel source', () => {
    const cwd = makeTempDir();

    expect(() => loadConfig({}, cwd)).toThrow(/KOOK_BOT_TOKEN/);

    // Zero-channel cold start is allowed when onboarding is not explicitly disabled
    const coldStart = loadConfig({ KOOK_BOT_TOKEN: 'tok' }, cwd);
    expect(coldStart.kookChannelId).toBeUndefined();
    expect(coldStart.pubgApiKey).toBeUndefined();
    expect(coldStart.selfServeOnboardingEnabled).toBe(true);
    expect(coldStart.selfServeOnboardingExplicit).toBe(false);
    expect(coldStart.systemNotifyChannelId).toBeUndefined();

    // Explicitly disabling onboarding with neither legacy channel nor channels.json fails fast
    expect(() =>
      loadConfig(
        {
          KOOK_BOT_TOKEN: 'tok',
          SELF_SERVE_ONBOARDING_ENABLED: 'false',
        },
        cwd,
      ),
    ).toThrow(/KOOK_CHANNEL_ID|PUBG_API_KEY|channels\.json/i);

    expect(() =>
      loadConfig(
        {
          KOOK_BOT_TOKEN: 'tok',
          KOOK_CHANNEL_ID: 'ch',
          SELF_SERVE_ONBOARDING_ENABLED: 'false',
        },
        cwd,
      ),
    ).toThrow(/PUBG_API_KEY/);

    // Having an existing SQLite DB file satisfies the check so createApp can verify stored dynamic channels
    const dbCwd = makeTempDir();
    mkdirSync(join(dbCwd, 'data'), { recursive: true });
    writeFileSync(join(dbCwd, 'data', 'bot.sqlite'), '', 'utf8');
    const withExistingDb = loadConfig(
      {
        KOOK_BOT_TOKEN: 'tok',
        SELF_SERVE_ONBOARDING_ENABLED: 'false',
      },
      dbCwd,
    );
    expect(withExistingDb.selfServeOnboardingEnabled).toBe(false);
    expect(withExistingDb.selfServeOnboardingExplicit).toBe(true);
    expect(withExistingDb.systemNotifyChannelId).toBeUndefined();

    // :memory: and file: DB_PATH do not count as an existing persisted DB file
    expect(() =>
      loadConfig(
        {
          KOOK_BOT_TOKEN: 'tok',
          DB_PATH: ':memory:',
          SELF_SERVE_ONBOARDING_ENABLED: 'false',
        },
        makeTempDir(),
      ),
    ).toThrow(/KOOK_CHANNEL_ID|PUBG_API_KEY/i);
    expect(() =>
      loadConfig(
        {
          KOOK_BOT_TOKEN: 'tok',
          DB_PATH: 'file:memdb1?mode=memory&cache=shared',
          SELF_SERVE_ONBOARDING_ENABLED: 'false',
        },
        makeTempDir(),
      ),
    ).toThrow(/KOOK_CHANNEL_ID|PUBG_API_KEY/i);

    // Having channels.json present satisfies channel source even when onboarding is explicitly false
    mkdirSync(join(cwd, 'data'), { recursive: true });
    writeFileSync(join(cwd, 'data', 'channels.json'), '{"version":1,"channels":[]}', 'utf8');
    const withFile = loadConfig(
      {
        KOOK_BOT_TOKEN: 'tok',
        SELF_SERVE_ONBOARDING_ENABLED: 'false',
      },
      cwd,
    );
    expect(withFile.selfServeOnboardingEnabled).toBe(false);
    expect(withFile.selfServeOnboardingExplicit).toBe(true);
    expect(withFile.systemNotifyChannelId).toBeUndefined();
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

  it('parses all Phase 1 multi-channel global env vars and validates ranges and CONFIG_MASTER_KEY without leaking secrets', () => {
    const cwd = makeTempDir();
    const rawKey = randomBytes(32);
    const hexKey = rawKey.toString('hex');

    const config = loadConfig(
      {
        ...BASE_ENV,
        CHANNELS_FILE_PATH: './custom/channels.json',
        CONFIG_MASTER_KEY: hexKey,
        SUPER_ADMIN_KOOK_IDS: ' sa-1, sa-2 , sa-1 ',
        SELF_SERVE_ONBOARDING_ENABLED: 'true',
        INVITE_CODE_REQUIRED: 'true',
        LLM_ALLOW_PRIVATE_URL: 'false',
        DYNAMIC_ALLOW_DEFAULT_PUBG_KEY: 'true',
        DYNAMIC_ALLOW_DEFAULT_LLM: 'true',
        MAX_ACTIVE_CHANNELS: '24',
        MIN_POLL_INTERVAL_SEC: '15',
        TELEMETRY_CONCURRENCY: '2',
        RENDER_TIMEOUT_MS: '35000',
        RENDER_MAX_QUEUE_SIZE: '100',
        BROWSER_MAX_RENDERS_BEFORE_RECYCLE: '0',
        SYSTEM_NOTIFY_CHANNEL_ID: 'ops-channel-9',
      },
      cwd,
    );

    expect(config.channelsFilePath).toBe('./custom/channels.json');
    expect(config.configMasterKey).toEqual(rawKey);
    expect(config.superAdminKookIds).toEqual(['sa-1', 'sa-2']);
    expect(config.selfServeOnboardingEnabled).toBe(true);
    expect(config.selfServeOnboardingExplicit).toBe(true);
    expect(config.inviteCodeRequired).toBe(true);
    expect(config.llmAllowPrivateUrl).toBe(false);
    expect(config.dynamicAllowDefaultPubgKey).toBe(true);
    expect(config.dynamicAllowDefaultLlm).toBe(true);
    expect(config.maxActiveChannels).toBe(24);
    expect(config.minPollIntervalSec).toBe(15);
    expect(config.telemetryConcurrency).toBe(2);
    expect(config.renderTimeoutMs).toBe(35000);
    expect(config.renderMaxQueueSize).toBe(100);
    expect(config.browserMaxRendersBeforeRecycle).toBe(0);
    expect(config.systemNotifyChannelId).toBe('ops-channel-9');

    // Invalid CONFIG_MASTER_KEY must fail without echoing the secret
    const badKey = 'leaked-master-key-value-do-not-print';
    let keyErr: Error | undefined;
    try {
      loadConfig({ ...BASE_ENV, CONFIG_MASTER_KEY: badKey }, cwd);
    } catch (err) {
      keyErr = err as Error;
    }
    expect(keyErr?.message).toMatch(/CONFIG_MASTER_KEY/);
    expect(keyErr?.message).not.toContain(badKey);

    // Bounds validation
    expect(() => loadConfig({ ...BASE_ENV, MAX_ACTIVE_CHANNELS: '0' }, cwd)).toThrow(/MAX_ACTIVE_CHANNELS/);
    expect(() => loadConfig({ ...BASE_ENV, MAX_ACTIVE_CHANNELS: '501' }, cwd)).toThrow(/MAX_ACTIVE_CHANNELS/);
    expect(() => loadConfig({ ...BASE_ENV, MIN_POLL_INTERVAL_SEC: '14' }, cwd)).toThrow(/MIN_POLL_INTERVAL_SEC/);
    expect(() => loadConfig({ ...BASE_ENV, MIN_POLL_INTERVAL_SEC: '3601' }, cwd)).toThrow(/MIN_POLL_INTERVAL_SEC/);
    expect(() => loadConfig({ ...BASE_ENV, TELEMETRY_CONCURRENCY: '9' }, cwd)).toThrow(/TELEMETRY_CONCURRENCY/);
    expect(() => loadConfig({ ...BASE_ENV, RENDER_TIMEOUT_MS: '4999' }, cwd)).toThrow(/RENDER_TIMEOUT_MS/);
    expect(() => loadConfig({ ...BASE_ENV, RENDER_MAX_QUEUE_SIZE: '4' }, cwd)).toThrow(/RENDER_MAX_QUEUE_SIZE/);
    expect(() => loadConfig({ ...BASE_ENV, BROWSER_MAX_RENDERS_BEFORE_RECYCLE: '10001' }, cwd)).toThrow(/BROWSER_MAX_RENDERS_BEFORE_RECYCLE/);
    expect(() => loadConfig({ ...BASE_ENV, SELF_SERVE_ONBOARDING_ENABLED: 'maybe' }, cwd)).toThrow(/SELF_SERVE_ONBOARDING_ENABLED/);
    expect(() => loadConfig({ ...BASE_ENV, LLM_ALLOW_PRIVATE_URL: 'maybe' }, cwd)).toThrow(/LLM_ALLOW_PRIVATE_URL/);
  });

  it('infers selfServeOnboardingEnabled and systemNotifyChannelId accurately for Mode A vs multi-channel modes', () => {
    const cwd = makeTempDir();

    // Legacy Mode A without super admins or channels.json -> onboarding false, notify falls back to kookChannelId
    const modeA = loadConfig({ ...BASE_ENV, INTERACTION_MODE: 'push_only' }, cwd);
    expect(modeA.selfServeOnboardingEnabled).toBe(false);
    expect(modeA.selfServeOnboardingExplicit).toBe(false);
    expect(modeA.systemNotifyChannelId).toBe('channel-123');

    // Legacy Mode B (interactive) -> onboarding true
    const modeB = loadConfig({ ...BASE_ENV, INTERACTION_MODE: 'interactive' }, cwd);
    expect(modeB.selfServeOnboardingEnabled).toBe(true);
    expect(modeB.systemNotifyChannelId).toBe('channel-123');

    // Legacy Mode A WITH SUPER_ADMIN_KOOK_IDS -> onboarding true
    const modeAWithSuperAdmin = loadConfig(
      { ...BASE_ENV, INTERACTION_MODE: 'push_only', SUPER_ADMIN_KOOK_IDS: '99999' },
      cwd,
    );
    expect(modeAWithSuperAdmin.selfServeOnboardingEnabled).toBe(true);

    // Presence of channels.json -> onboarding true, systemNotifyChannelId does NOT fall back to kookChannelId
    mkdirSync(join(cwd, 'data'), { recursive: true });
    writeFileSync(join(cwd, 'data', 'channels.json'), '{"version":1,"channels":[]}', 'utf8');
    const withChannelsFile = loadConfig({ ...BASE_ENV, INTERACTION_MODE: 'push_only' }, cwd);
    expect(withChannelsFile.selfServeOnboardingEnabled).toBe(true);
    expect(withChannelsFile.systemNotifyChannelId).toBeUndefined();
  });

  it('resolves legacyPrimaryChannelId in documented precedence order', () => {
    expect(
      resolveLegacyPrimaryChannelId({ kookChannelId: 'env-ch' }, [
        { channelId: 'file-1' },
        { channelId: 'file-primary', legacyPrimary: true },
      ]),
    ).toBe('file-primary');

    expect(
      resolveLegacyPrimaryChannelId({ kookChannelId: 'env-ch' }, [
        { channelId: 'file-1' },
        { channelId: 'file-2' },
      ]),
    ).toBe('env-ch');

    expect(
      resolveLegacyPrimaryChannelId({ kookChannelId: undefined }, [{ channelId: 'only-one' }]),
    ).toBe('only-one');

    expect(
      resolveLegacyPrimaryChannelId({ kookChannelId: undefined }, [
        { channelId: 'a' },
        { channelId: 'b' },
      ]),
    ).toBeUndefined();
  });

  it('parses host-only retention and monthly summary env vars with strict bounds (RF-2)', () => {
    const cwd = makeTempDir();

    const custom = loadConfig(
      {
        ...BASE_ENV,
        MATCH_CACHE_RETENTION_DAYS: '30',
        PROCESSED_MATCH_RETENTION_DAYS: '15',
        DAILY_STATS_RETENTION_MONTHS: '36',
        DATA_CLEANUP_HOUR: '0',
        MONTHLY_SUMMARY_ENABLED: 'false',
        MONTHLY_SUMMARY_HOUR: '23',
      },
      cwd,
    );
    expect(custom.retention).toEqual({
      matchCacheDays: 30,
      processedMatchDays: 15,
      dailyStatsMonths: 36,
      cleanupHour: 0,
    });
    expect(custom.monthlySummaryEnabled).toBe(false);
    expect(custom.monthlySummaryHour).toBe(23);

    const upper = loadConfig(
      {
        ...BASE_ENV,
        MATCH_CACHE_RETENTION_DAYS: '1',
        PROCESSED_MATCH_RETENTION_DAYS: '365',
        DAILY_STATS_RETENTION_MONTHS: '1',
        DATA_CLEANUP_HOUR: '23',
        MONTHLY_SUMMARY_ENABLED: '1',
        MONTHLY_SUMMARY_HOUR: '0',
      },
      cwd,
    );
    expect(upper.retention).toEqual({
      matchCacheDays: 1,
      processedMatchDays: 365,
      dailyStatsMonths: 1,
      cleanupHour: 23,
    });
    expect(upper.monthlySummaryEnabled).toBe(true);
    expect(upper.monthlySummaryHour).toBe(0);

    // Hard floor: PROCESSED_MATCH_RETENTION_DAYS < 15 must fail fast
    expect(() =>
      loadConfig({ ...BASE_ENV, PROCESSED_MATCH_RETENTION_DAYS: '14' }, cwd),
    ).toThrow(/PROCESSED_MATCH_RETENTION_DAYS/);
    expect(() =>
      loadConfig({ ...BASE_ENV, PROCESSED_MATCH_RETENTION_DAYS: '0' }, cwd),
    ).toThrow(/PROCESSED_MATCH_RETENTION_DAYS/);
    expect(() =>
      loadConfig({ ...BASE_ENV, PROCESSED_MATCH_RETENTION_DAYS: '366' }, cwd),
    ).toThrow(/PROCESSED_MATCH_RETENTION_DAYS/);
    expect(() =>
      loadConfig({ ...BASE_ENV, PROCESSED_MATCH_RETENTION_DAYS: '15.5' }, cwd),
    ).toThrow(/PROCESSED_MATCH_RETENTION_DAYS/);

    // Other bounds
    expect(() =>
      loadConfig({ ...BASE_ENV, MATCH_CACHE_RETENTION_DAYS: '0' }, cwd),
    ).toThrow(/MATCH_CACHE_RETENTION_DAYS/);
    expect(() =>
      loadConfig({ ...BASE_ENV, MATCH_CACHE_RETENTION_DAYS: '31' }, cwd),
    ).toThrow(/MATCH_CACHE_RETENTION_DAYS/);
    expect(() =>
      loadConfig({ ...BASE_ENV, DAILY_STATS_RETENTION_MONTHS: '0' }, cwd),
    ).toThrow(/DAILY_STATS_RETENTION_MONTHS/);
    expect(() =>
      loadConfig({ ...BASE_ENV, DAILY_STATS_RETENTION_MONTHS: '37' }, cwd),
    ).toThrow(/DAILY_STATS_RETENTION_MONTHS/);
    expect(() =>
      loadConfig({ ...BASE_ENV, DATA_CLEANUP_HOUR: '24' }, cwd),
    ).toThrow(/DATA_CLEANUP_HOUR/);
    expect(() =>
      loadConfig({ ...BASE_ENV, DATA_CLEANUP_HOUR: '-1' }, cwd),
    ).toThrow(/DATA_CLEANUP_HOUR/);
    expect(() =>
      loadConfig({ ...BASE_ENV, MONTHLY_SUMMARY_ENABLED: 'maybe' }, cwd),
    ).toThrow(/MONTHLY_SUMMARY_ENABLED/);
    expect(() =>
      loadConfig({ ...BASE_ENV, MONTHLY_SUMMARY_HOUR: '24' }, cwd),
    ).toThrow(/MONTHLY_SUMMARY_HOUR/);
    expect(() =>
      loadConfig({ ...BASE_ENV, MONTHLY_SUMMARY_HOUR: '-1' }, cwd),
    ).toThrow(/MONTHLY_SUMMARY_HOUR/);
  });

  it('provides warning helper when maxMatchAgeMinutes >= processedMatchDays * 1440', () => {
    expect(checkMaxMatchAgeAgainstRetention(21599, 15, 'ch-1')).toBeNull();
    expect(checkMaxMatchAgeAgainstRetention(21600, 15, 'ch-1')).toMatch(/maxMatchAgeMinutes \(21600\).*ch-1/);
    expect(checkMaxMatchAgeAgainstRetention(30000, 15)).toMatch(/maxMatchAgeMinutes \(30000\).*global config/);
  });

  it('supports DEPLOYMENT_PROFILE=private|public, new 4C 8G/Admin env vars, and enforces public mode invariants (RF-4)', () => {
    const cwd = makeTempDir();
    const rawKey = randomBytes(32);
    const hexKey = rawKey.toString('hex');

    // Default profile is private; new fields accept valid overrides
    const priv = loadConfig(
      {
        ...BASE_ENV,
        MAX_ACTIVE_CHANNELS: '500',
        RENDER_CONCURRENCY: '4',
        KOOK_APP_ID: ' 12345678 ',
        ARCHIVE_DIR: ' /app/archive ',
        ADMIN_API_CONFIG_PATH: ' ./custom/admin-api.json ',
        BOT_PID_FILE_PATH: ' ./custom/bot.pid ',
      },
      cwd,
    );
    expect(priv.deploymentProfile).toBe('private');
    expect(priv.maxActiveChannels).toBe(500);
    expect(priv.renderConcurrency).toBe(4);
    expect(priv.kookAppId).toBe('12345678');
    expect(priv.archiveDir).toBe('/app/archive');
    expect(priv.adminApiConfigPath).toBe('./custom/admin-api.json');
    expect(priv.botPidFilePath).toBe('./custom/bot.pid');

    // Empty ARCHIVE_DIR and KOOK_APP_ID normalize to undefined (omitted)
    const blankOptional = loadConfig(
      { ...BASE_ENV, ARCHIVE_DIR: '   ', KOOK_APP_ID: '' },
      cwd,
    );
    expect(blankOptional.archiveDir).toBeUndefined();
    expect(blankOptional.kookAppId).toBeUndefined();

    // Public mode requires valid CONFIG_MASTER_KEY
    expect(() =>
      loadConfig({ KOOK_BOT_TOKEN: 'tok', DEPLOYMENT_PROFILE: 'public' }, cwd),
    ).toThrow(/CONFIG_MASTER_KEY/);

    const badMasterKey = 'do-not-leak-public-master-key';
    let badKeyErr: Error | undefined;
    try {
      loadConfig(
        {
          KOOK_BOT_TOKEN: 'tok',
          DEPLOYMENT_PROFILE: 'public',
          CONFIG_MASTER_KEY: badMasterKey,
        },
        cwd,
      );
    } catch (err) {
      badKeyErr = err as Error;
    }
    expect(badKeyErr?.message).toMatch(/CONFIG_MASTER_KEY/);
    expect(badKeyErr?.message).not.toContain(badMasterKey);

    // Public mode starts with only KOOK_BOT_TOKEN + CONFIG_MASTER_KEY, ignores legacy KOOK_CHANNEL_ID/PUBG_API_KEY, and defaults onboarding true
    const pub = loadConfig(
      {
        KOOK_BOT_TOKEN: 'tok',
        DEPLOYMENT_PROFILE: 'public',
        CONFIG_MASTER_KEY: hexKey,
        KOOK_CHANNEL_ID: 'ignored-legacy-ch',
        PUBG_API_KEY: 'ignored-legacy-key',
        INTERACTION_MODE: 'push_only',
        RENDER_CONCURRENCY: '2',
        MAX_ACTIVE_CHANNELS: '150',
        RENDER_MAX_QUEUE_SIZE: '120',
        BROWSER_MAX_RENDERS_BEFORE_RECYCLE: '150',
      },
      cwd,
    );
    expect(pub.deploymentProfile).toBe('public');
    expect(pub.configMasterKey).toEqual(rawKey);
    expect(pub.kookChannelId).toBeUndefined();
    expect(pub.pubgApiKey).toBeUndefined();
    expect(pub.systemNotifyChannelId).toBeUndefined();
    expect(pub.selfServeOnboardingEnabled).toBe(true);
    expect(pub.selfServeOnboardingExplicit).toBe(false);
    expect(pub.renderConcurrency).toBe(2);
    expect(pub.maxActiveChannels).toBe(150);
    expect(pub.renderMaxQueueSize).toBe(120);
    expect(pub.browserMaxRendersBeforeRecycle).toBe(150);

    // Explicit SELF_SERVE_ONBOARDING_ENABLED=false still allowed in public mode (Admin API managed)
    const pubNoSelfServe = loadConfig(
      {
        KOOK_BOT_TOKEN: 'tok',
        DEPLOYMENT_PROFILE: 'public',
        CONFIG_MASTER_KEY: hexKey,
        SELF_SERVE_ONBOARDING_ENABLED: 'false',
        SYSTEM_NOTIFY_CHANNEL_ID: 'ops-1',
      },
      cwd,
    );
    expect(pubNoSelfServe.selfServeOnboardingEnabled).toBe(false);
    expect(pubNoSelfServe.selfServeOnboardingExplicit).toBe(true);
    expect(pubNoSelfServe.systemNotifyChannelId).toBe('ops-1');

    // Validation bounds
    expect(() =>
      loadConfig({ ...BASE_ENV, DEPLOYMENT_PROFILE: 'hybrid' }, cwd),
    ).toThrow(/DEPLOYMENT_PROFILE/);
    expect(() =>
      loadConfig({ ...BASE_ENV, RENDER_CONCURRENCY: '0' }, cwd),
    ).toThrow(/RENDER_CONCURRENCY/);
    expect(() =>
      loadConfig({ ...BASE_ENV, RENDER_CONCURRENCY: '5' }, cwd),
    ).toThrow(/RENDER_CONCURRENCY/);
    expect(() =>
      loadConfig({ ...BASE_ENV, RENDER_CONCURRENCY: '1.5' }, cwd),
    ).toThrow(/RENDER_CONCURRENCY/);
  });
});
