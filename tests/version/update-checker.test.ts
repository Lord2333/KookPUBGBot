import { ProxyAgent } from 'undici';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../../src/storage/db.js';
import { GlobalMetaStore } from '../../src/storage/global-meta-store.js';
import { MatchStore } from '../../src/storage/match-store.js';
import {
  buildReleasePageUrl,
  UpdateChecker,
  type UpdateCheckerFetch,
} from '../../src/version/update-checker.js';
import {
  compareVersions,
  formatDisplayVersion,
  isNewerVersion,
  normalizeVersion,
  parseSemver,
  readLocalVersion,
} from '../../src/version/version.js';

function createSilentLogger() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
}

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('version utilities', () => {
  it('reads current package.json version as 1.0.3 and formats display version as v1.0.3', () => {
    const localVersion = readLocalVersion();
    expect(localVersion).toBe('1.0.3');
    expect(formatDisplayVersion(localVersion)).toBe('v1.0.3');
    expect(normalizeVersion('v1.0.3')).toBe('1.0.3');
    expect(normalizeVersion('  V1.0.3  ')).toBe('1.0.3');
  });

  it('compares semver versions numerically including v-prefix and prereleases', () => {
    expect(parseSemver('v1.0.1')).toEqual({
      major: 1,
      minor: 0,
      patch: 1,
      prerelease: null,
    });
    expect(compareVersions('1.0.2', '1.0.1')).toBe(1);
    expect(compareVersions('v1.0.10', '1.0.2')).toBe(1);
    expect(compareVersions('1.1.0', '1.0.9')).toBe(1);
    expect(compareVersions('2.0.0', '1.9.9')).toBe(1);
    expect(compareVersions('v1.0.1', '1.0.1')).toBe(0);
    expect(compareVersions('1.0.0', '1.0.1')).toBe(-1);

    expect(isNewerVersion('1.0.2', '1.0.1')).toBe(true);
    expect(isNewerVersion('v1.0.2', '1.0.1')).toBe(true);
    expect(isNewerVersion('1.0.2', '1.0.2-beta.1')).toBe(true);
    expect(isNewerVersion('1.0.2-beta.2', '1.0.2-beta.1')).toBe(true);
    expect(isNewerVersion('1.0.2-beta.1', '1.0.1')).toBe(true);
    expect(isNewerVersion('1.0.1', '1.0.1')).toBe(false);
    expect(isNewerVersion('0.9.9', '1.0.1')).toBe(false);
    expect(isNewerVersion('not-a-version', '1.0.1')).toBe(false);
    expect(isNewerVersion('1.0.2', 'invalid')).toBe(false);
  });
});

describe('UpdateChecker', () => {
  const openDbs: Array<{ close: () => void }> = [];
  const activeCheckers: UpdateChecker[] = [];

  afterEach(async () => {
    while (activeCheckers.length > 0) {
      await activeCheckers.pop()?.stop();
    }
    while (openDbs.length > 0) {
      openDbs.pop()?.close();
    }
    vi.useRealTimers();
  });

  function createMetaStore() {
    const db = openDatabase(':memory:');
    openDbs.push(db);
    return { db, metaStore: new GlobalMetaStore(db) };
  }

  it('notifies systemNotifyChannelId once with latest release URL when GitHub package.json has a newer version, and deduplicates across restarts', async () => {
    const { metaStore } = createMetaStore();
    const sendChannelMessage = vi.fn(async () => ({ msgId: 'msg-update-1' }));
    const logger = createSilentLogger();
    const fetchedUrls: string[] = [];

    const fetchImpl: UpdateCheckerFetch = vi.fn(async (url) => {
      fetchedUrls.push(String(url));
      return makeJsonResponse({ name: 'kook-pubg-bot', version: '1.0.2' });
    });

    const checker = new UpdateChecker({
      currentVersion: '1.0.1',
      repo: 'Lord2333/KookPUBGBot',
      branch: 'main',
      systemNotifyChannelId: 'sys-chan-1',
      kookClient: { sendChannelMessage },
      globalMetaStore: metaStore,
      logger,
      fetchImpl,
    });
    activeCheckers.push(checker);

    const first = await checker.checkOnce();
    expect(first).toEqual({
      checked: true,
      currentVersion: '1.0.1',
      latestVersion: '1.0.2',
      hasUpdate: true,
      notified: true,
      releaseUrl: buildReleasePageUrl('Lord2333/KookPUBGBot'),
    });
    expect(fetchedUrls).toEqual([
      'https://raw.githubusercontent.com/Lord2333/KookPUBGBot/main/package.json',
    ]);
    expect(sendChannelMessage).toHaveBeenCalledTimes(1);
    const [channelId, content] = sendChannelMessage.mock.calls[0] as unknown as [string, string];
    expect(channelId).toBe('sys-chan-1');
    expect(content).toContain('v1.0.1');
    expect(content).toContain('v1.0.2');
    expect(content).toContain('https://github.com/Lord2333/KookPUBGBot/releases/latest');
    expect(metaStore.getLastNotifiedVersion()).toBe('1.0.2');

    // Second check (simulating fresh restart with same SQLite DB) does not re-notify for 1.0.2
    const restartedChecker = new UpdateChecker({
      currentVersion: '1.0.1',
      repo: 'Lord2333/KookPUBGBot',
      branch: 'main',
      systemNotifyChannelId: 'sys-chan-1',
      kookClient: { sendChannelMessage },
      globalMetaStore: metaStore,
      logger,
      fetchImpl,
    });
    activeCheckers.push(restartedChecker);

    const second = await restartedChecker.checkOnce();
    expect(second.hasUpdate).toBe(true);
    expect(second.notified).toBe(false);
    expect(sendChannelMessage).toHaveBeenCalledTimes(1);

    // When remote version advances to v1.0.3 (with leading v), notifies again once
    const fetchV103: UpdateCheckerFetch = vi.fn(async () =>
      makeJsonResponse({ name: 'kook-pubg-bot', version: 'v1.0.3' }),
    );
    const thirdChecker = new UpdateChecker({
      currentVersion: '1.0.1',
      repo: 'Lord2333/KookPUBGBot',
      branch: 'main',
      systemNotifyChannelId: 'sys-chan-1',
      kookClient: { sendChannelMessage },
      globalMetaStore: metaStore,
      logger,
      fetchImpl: fetchV103,
    });
    activeCheckers.push(thirdChecker);

    const third = await thirdChecker.checkOnce();
    expect(third.latestVersion).toBe('1.0.3');
    expect(third.notified).toBe(true);
    expect(sendChannelMessage).toHaveBeenCalledTimes(2);
    expect(metaStore.getLastNotifiedVersion()).toBe('1.0.3');
  });

  it('logs new version via logger.info without calling sendChannelMessage when systemNotifyChannelId is unset or blank', async () => {
    const { metaStore } = createMetaStore();
    const sendChannelMessage = vi.fn(async () => ({ msgId: 'should-not-send' }));
    const logger = createSilentLogger();

    const checker = new UpdateChecker({
      currentVersion: '1.0.1',
      repo: 'Lord2333/KookPUBGBot',
      branch: 'main',
      systemNotifyChannelId: '   ',
      kookClient: { sendChannelMessage },
      globalMetaStore: metaStore,
      logger,
      fetchImpl: vi.fn(async () => makeJsonResponse({ version: '1.2.0' })),
    });
    activeCheckers.push(checker);

    const res = await checker.checkOnce();
    expect(res).toEqual({
      checked: true,
      currentVersion: '1.0.1',
      latestVersion: '1.2.0',
      hasUpdate: true,
      notified: false,
      releaseUrl: buildReleasePageUrl('Lord2333/KookPUBGBot'),
    });
    expect(sendChannelMessage).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        currentVersion: '1.0.1',
        latestVersion: '1.2.0',
      }),
      expect.stringContaining('SYSTEM_NOTIFY_CHANNEL_ID'),
    );
    expect(metaStore.getLastNotifiedVersion()).toBeNull();
  });

  it('keeps deprecated kookChannelId and matchStore compatibility aliases working', async () => {
    const { db } = createMetaStore();
    const matchStore = new MatchStore(db, 'legacy-chan');
    const sendChannelMessage = vi.fn(async () => ({ msgId: 'msg-legacy' }));
    const logger = createSilentLogger();

    const checker = new UpdateChecker({
      currentVersion: '1.0.1',
      repo: 'Lord2333/KookPUBGBot',
      kookChannelId: 'legacy-chan',
      kookClient: { sendChannelMessage },
      matchStore,
      logger,
      fetchImpl: vi.fn(async () => makeJsonResponse({ version: '1.0.5' })),
    });
    activeCheckers.push(checker);

    const res = await checker.checkOnce();
    expect(res.notified).toBe(true);
    expect(sendChannelMessage).toHaveBeenCalledWith('legacy-chan', expect.stringContaining('v1.0.5'));
  });

  it('does not send notification when remote version is equal or older', async () => {
    const { metaStore } = createMetaStore();
    const sendChannelMessage = vi.fn(async () => ({ msgId: 'msg-none' }));
    const logger = createSilentLogger();

    const checker = new UpdateChecker({
      currentVersion: '1.0.1',
      repo: 'Lord2333/KookPUBGBot',
      branch: 'main',
      systemNotifyChannelId: 'sys-chan-1',
      kookClient: { sendChannelMessage },
      globalMetaStore: metaStore,
      logger,
      fetchImpl: vi.fn(async () => makeJsonResponse({ version: '1.0.1' })),
    });
    activeCheckers.push(checker);

    const res = await checker.checkOnce();
    expect(res.checked).toBe(true);
    expect(res.hasUpdate).toBe(false);
    expect(res.notified).toBe(false);
    expect(sendChannelMessage).not.toHaveBeenCalled();
  });

  it('falls back to GitHub Contents API when raw.githubusercontent.com fails and passes ProxyAgent when proxyUrl is configured', async () => {
    const { metaStore } = createMetaStore();
    const sendChannelMessage = vi.fn(async () => ({ msgId: 'msg-fallback' }));
    const logger = createSilentLogger();
    const seenCalls: Array<{ url: string; dispatcher: unknown; signal: unknown }> = [];

    const fetchImpl: UpdateCheckerFetch = vi.fn(async (url, init) => {
      seenCalls.push({
        url: String(url),
        dispatcher: init?.dispatcher,
        signal: init?.signal,
      });
      if (String(url).includes('raw.githubusercontent.com')) {
        throw new Error('raw connect failed');
      }
      return makeJsonResponse({ version: '1.1.0' });
    });

    const checker = new UpdateChecker({
      currentVersion: '1.0.1',
      repo: 'Lord2333/KookPUBGBot',
      branch: 'main',
      systemNotifyChannelId: 'sys-chan-1',
      kookClient: { sendChannelMessage },
      globalMetaStore: metaStore,
      logger,
      fetchImpl,
      proxyUrl: 'http://proxy.internal:7890',
    });
    activeCheckers.push(checker);

    const res = await checker.checkOnce();
    expect(res.checked).toBe(true);
    expect(res.notified).toBe(true);
    expect(seenCalls).toHaveLength(2);
    expect(seenCalls[0]?.url).toBe(
      'https://raw.githubusercontent.com/Lord2333/KookPUBGBot/main/package.json',
    );
    expect(seenCalls[1]?.url).toBe(
      'https://api.github.com/repos/Lord2333/KookPUBGBot/contents/package.json?ref=main',
    );
    expect(seenCalls[0]?.dispatcher).toBeInstanceOf(ProxyAgent);
    expect(seenCalls[1]?.dispatcher).toBeInstanceOf(ProxyAgent);
    expect(seenCalls[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  it('handles GitHub network failures gracefully without throwing and does not persist notified version when KOOK send fails', async () => {
    const { metaStore } = createMetaStore();
    const logger = createSilentLogger();

    const failingFetch: UpdateCheckerFetch = vi.fn(async () => {
      throw new Error('network unreachable');
    });
    const sendChannelMessage = vi.fn(async () => {
      throw new Error('KOOK 503');
    });

    const checker1 = new UpdateChecker({
      currentVersion: '1.0.1',
      repo: 'Lord2333/KookPUBGBot',
      branch: 'main',
      systemNotifyChannelId: 'sys-chan-1',
      kookClient: { sendChannelMessage },
      globalMetaStore: metaStore,
      logger,
      fetchImpl: failingFetch,
    });
    activeCheckers.push(checker1);

    const failRes = await checker1.checkOnce();
    expect(failRes.checked).toBe(false);
    expect(failRes.notified).toBe(false);
    expect(logger.warn).toHaveBeenCalled();

    // Now GitHub succeeds, but KOOK fails -> must NOT mark version notified
    const checker2 = new UpdateChecker({
      currentVersion: '1.0.1',
      repo: 'Lord2333/KookPUBGBot',
      branch: 'main',
      systemNotifyChannelId: 'sys-chan-1',
      kookClient: { sendChannelMessage },
      globalMetaStore: metaStore,
      logger,
      fetchImpl: vi.fn(async () => makeJsonResponse({ version: '1.2.0' })),
    });
    activeCheckers.push(checker2);

    const kookFailRes = await checker2.checkOnce();
    expect(kookFailRes.checked).toBe(true);
    expect(kookFailRes.hasUpdate).toBe(true);
    expect(kookFailRes.notified).toBe(false);
    expect(metaStore.getLastNotifiedVersion()).toBeNull();
  });

  it('runs periodic checks via start() and cleans up all timers on stop()', async () => {
    vi.useFakeTimers();
    const { metaStore } = createMetaStore();
    const sendChannelMessage = vi.fn(async () => ({ msgId: 'msg-sched' }));
    const logger = createSilentLogger();
    const fetchImpl: UpdateCheckerFetch = vi.fn(async () =>
      makeJsonResponse({ version: '1.0.1' }),
    );

    const checker = new UpdateChecker({
      currentVersion: '1.0.1',
      repo: 'Lord2333/KookPUBGBot',
      branch: 'main',
      systemNotifyChannelId: 'sys-chan-1',
      kookClient: { sendChannelMessage },
      globalMetaStore: metaStore,
      logger,
      fetchImpl,
      intervalMs: 60_000,
    });
    activeCheckers.push(checker);

    checker.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    await checker.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});
