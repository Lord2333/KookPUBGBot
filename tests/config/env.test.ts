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
});
