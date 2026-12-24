import { ProxyAgent, fetch as undiciFetch, type Dispatcher } from 'undici';
import type { KookRestClient } from '../kook/rest-client.js';
import type { LoggerLike } from '../kook/ws-client.js';
import type { GlobalMetaStore } from '../storage/global-meta-store.js';
import { formatDisplayVersion, isNewerVersion, normalizeVersion, parseSemver } from './version.js';

export const DEFAULT_UPDATE_CHECK_REPO = 'Lord2333/KookPUBGBot';
export const DEFAULT_UPDATE_CHECK_BRANCH = 'main';
export const DEFAULT_UPDATE_CHECK_INTERVAL_HOURS = 6;
export const DEFAULT_UPDATE_CHECK_TIMEOUT_MS = 15_000;

export interface UpdateCheckerFetchInit {
  method?: string;
  headers?: Record<string, string>;
  dispatcher?: Dispatcher;
  signal?: AbortSignal;
}

export interface UpdateCheckerResponseLike {
  readonly ok: boolean;
  readonly status: number;
  readonly body?: { cancel?: () => Promise<unknown> } | null;
  json(): Promise<unknown>;
}

export type UpdateCheckerFetch = (
  input: string | URL,
  init?: UpdateCheckerFetchInit,
) => Promise<UpdateCheckerResponseLike>;

export interface UpdateCheckResult {
  checked: boolean;
  currentVersion: string;
  latestVersion: string | null;
  hasUpdate: boolean;
  notified: boolean;
  releaseUrl: string;
}

export type UpdateCheckerMetaStore = Pick<
  GlobalMetaStore,
  'getLastNotifiedVersion' | 'setLastNotifiedVersion'
>;

export interface UpdateCheckerOptions {
  currentVersion: string;
  repo: string;
  branch?: string;
  /** Target system notification channel ID; when undefined/blank, logs updates without sending KOOK messages. */
  systemNotifyChannelId?: string;
  /** @deprecated Use `systemNotifyChannelId` instead. */
  kookChannelId?: string;
  kookClient?: Pick<KookRestClient, 'sendChannelMessage'>;
  /** Preferred global metadata store (`bot_meta`). */
  globalMetaStore?: UpdateCheckerMetaStore;
  /** @deprecated Use `globalMetaStore` instead. */
  matchStore?: UpdateCheckerMetaStore;
  logger: LoggerLike;
  intervalMs?: number;
  timeoutMs?: number;
  proxyUrl?: string;
  fetchImpl?: UpdateCheckerFetch;
  runImmediatelyOnStart?: boolean;
}

export function buildReleasePageUrl(repo: string): string {
  const cleanRepo = repo.trim().replace(/^\/+|\/+$/g, '');
  return `https://github.com/${cleanRepo}/releases/latest`;
}

function buildRawPackageJsonUrl(repo: string, branch: string): string {
  const cleanRepo = repo.trim().replace(/^\/+|\/+$/g, '');
  const cleanBranch = encodeURIComponent(branch.trim());
  return `https://raw.githubusercontent.com/${cleanRepo}/${cleanBranch}/package.json`;
}

function buildGitHubContentsPackageJsonUrl(repo: string, branch: string): string {
  const cleanRepo = repo.trim().replace(/^\/+|\/+$/g, '');
  const cleanBranch = encodeURIComponent(branch.trim());
  return `https://api.github.com/repos/${cleanRepo}/contents/package.json?ref=${cleanBranch}`;
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function formatUpdateNotificationMessage(
  currentVersion: string,
  latestVersion: string,
  releaseUrl: string,
): string {
  const currentDisplay = formatDisplayVersion(currentVersion);
  const latestDisplay = formatDisplayVersion(latestVersion);
  return [
    `**🔔 KookPUBGBot 发现新版本 ${latestDisplay}**`,
    `当前版本：\`${currentDisplay}\` → 最新版本：\`${latestDisplay}\``,
    `Release 页面：[点击查看最新版 Release](${releaseUrl})`,
    `更新方式：拉取最新代码后执行 \`docker compose up -d --build\` 即可完成升级。`,
  ].join('\n');
}

export class UpdateChecker {
  private readonly currentVersion: string;
  private readonly repo: string;
  private readonly branch: string;
  private readonly systemNotifyChannelId: string | undefined;
  private readonly kookClient: Pick<KookRestClient, 'sendChannelMessage'> | undefined;
  private readonly metaStore: UpdateCheckerMetaStore;
  private readonly logger: LoggerLike;
  private readonly intervalMs: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: UpdateCheckerFetch;
  private readonly proxyAgent: ProxyAgent | undefined;
  private readonly runImmediatelyOnStart: boolean;

  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlightCheck: Promise<UpdateCheckResult> | null = null;
  private stopRequested = false;

  constructor(options: UpdateCheckerOptions) {
    const metaStore = options.globalMetaStore ?? options.matchStore;
    if (!metaStore) {
      throw new Error('UpdateChecker requires globalMetaStore (or deprecated matchStore)');
    }

    const rawChannelId = options.systemNotifyChannelId ?? options.kookChannelId;
    const trimmedChannelId = rawChannelId?.trim();

    this.currentVersion = normalizeVersion(options.currentVersion);
    this.repo = options.repo.trim().replace(/^\/+|\/+$/g, '');
    this.branch = options.branch?.trim() || DEFAULT_UPDATE_CHECK_BRANCH;
    this.systemNotifyChannelId = trimmedChannelId ? trimmedChannelId : undefined;
    this.kookClient = options.kookClient;
    this.metaStore = metaStore;
    this.logger = options.logger;
    this.intervalMs =
      options.intervalMs ?? DEFAULT_UPDATE_CHECK_INTERVAL_HOURS * 60 * 60 * 1000;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_UPDATE_CHECK_TIMEOUT_MS;
    this.runImmediatelyOnStart = options.runImmediatelyOnStart ?? true;

    const trimmedProxy = options.proxyUrl?.trim();
    if (trimmedProxy) {
      this.proxyAgent = new ProxyAgent(trimmedProxy);
    }

    this.fetchImpl =
      options.fetchImpl ??
      ((input, init) =>
        undiciFetch(input, {
          method: init?.method,
          headers: init?.headers,
          dispatcher: init?.dispatcher,
          signal: init?.signal,
        }));
  }

  start(): void {
    if (this.timer !== null) {
      return;
    }
    this.stopRequested = false;

    const runScheduled = (): void => {
      void this.checkOnce().catch((err) => {
        this.logger.warn(
          { err: formatError(err), repo: this.repo },
          'Unexpected error during scheduled update check',
        );
      });
    };

    if (this.runImmediatelyOnStart) {
      runScheduled();
    }

    const timer = setInterval(runScheduled, this.intervalMs);
    timer.unref?.();
    this.timer = timer;
  }

  async stop(): Promise<void> {
    this.stopRequested = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.inFlightCheck !== null) {
      await this.inFlightCheck.catch(() => undefined);
    }
    if (this.proxyAgent !== undefined) {
      try {
        await this.proxyAgent.close();
      } catch {
        // Ignore close errors during shutdown
      }
    }
  }

  async checkOnce(): Promise<UpdateCheckResult> {
    if (this.inFlightCheck !== null) {
      return this.inFlightCheck;
    }

    const run = this.executeCheckOnce();
    this.inFlightCheck = run;
    try {
      return await run;
    } finally {
      if (this.inFlightCheck === run) {
        this.inFlightCheck = null;
      }
    }
  }

  private async executeCheckOnce(): Promise<UpdateCheckResult> {
    const releaseUrl = buildReleasePageUrl(this.repo);
    const remoteVersion = await this.fetchRemoteVersion();
    if (remoteVersion === null) {
      return {
        checked: false,
        currentVersion: this.currentVersion,
        latestVersion: null,
        hasUpdate: false,
        notified: false,
        releaseUrl,
      };
    }

    const hasUpdate = isNewerVersion(remoteVersion, this.currentVersion);
    if (!hasUpdate) {
      this.logger.debug(
        {
          repo: this.repo,
          currentVersion: this.currentVersion,
          latestVersion: remoteVersion,
        },
        'Bot is up to date',
      );
      return {
        checked: true,
        currentVersion: this.currentVersion,
        latestVersion: remoteVersion,
        hasUpdate: false,
        notified: false,
        releaseUrl,
      };
    }

    const lastNotified = this.metaStore.getLastNotifiedVersion();
    if (lastNotified !== null && normalizeVersion(lastNotified) === remoteVersion) {
      return {
        checked: true,
        currentVersion: this.currentVersion,
        latestVersion: remoteVersion,
        hasUpdate: true,
        notified: false,
        releaseUrl,
      };
    }

    if (this.stopRequested) {
      return {
        checked: true,
        currentVersion: this.currentVersion,
        latestVersion: remoteVersion,
        hasUpdate: true,
        notified: false,
        releaseUrl,
      };
    }

    if (!this.systemNotifyChannelId || !this.kookClient) {
      this.logger.info(
        {
          repo: this.repo,
          currentVersion: this.currentVersion,
          latestVersion: remoteVersion,
          releaseUrl,
        },
        'New version available; SYSTEM_NOTIFY_CHANNEL_ID is not configured, logging only',
      );
      return {
        checked: true,
        currentVersion: this.currentVersion,
        latestVersion: remoteVersion,
        hasUpdate: true,
        notified: false,
        releaseUrl,
      };
    }

    const message = formatUpdateNotificationMessage(
      this.currentVersion,
      remoteVersion,
      releaseUrl,
    );
    try {
      await this.kookClient.sendChannelMessage(this.systemNotifyChannelId, message);
      this.metaStore.setLastNotifiedVersion(remoteVersion);
      this.logger.info(
        {
          repo: this.repo,
          currentVersion: this.currentVersion,
          latestVersion: remoteVersion,
          releaseUrl,
          channelId: this.systemNotifyChannelId,
        },
        'Sent new version update notification to KOOK channel',
      );
      return {
        checked: true,
        currentVersion: this.currentVersion,
        latestVersion: remoteVersion,
        hasUpdate: true,
        notified: true,
        releaseUrl,
      };
    } catch (err) {
      this.logger.warn(
        {
          err: formatError(err),
          repo: this.repo,
          latestVersion: remoteVersion,
          channelId: this.systemNotifyChannelId,
        },
        'Failed to send update notification to KOOK channel; will retry next check',
      );
      return {
        checked: true,
        currentVersion: this.currentVersion,
        latestVersion: remoteVersion,
        hasUpdate: true,
        notified: false,
        releaseUrl,
      };
    }
  }

  private async fetchRemoteVersion(): Promise<string | null> {
    const candidates: Array<{ url: string; headers: Record<string, string> }> = [
      {
        url: buildRawPackageJsonUrl(this.repo, this.branch),
        headers: {
          Accept: 'application/json',
          'User-Agent': 'KookPUBGBot',
        },
      },
      {
        url: buildGitHubContentsPackageJsonUrl(this.repo, this.branch),
        headers: {
          Accept: 'application/vnd.github.raw+json',
          'User-Agent': 'KookPUBGBot',
        },
      },
    ];

    const errors: string[] = [];

    for (const candidate of candidates) {
      if (this.stopRequested) {
        return null;
      }
      try {
        const init: UpdateCheckerFetchInit = {
          method: 'GET',
          headers: candidate.headers,
          signal: AbortSignal.timeout(this.timeoutMs),
        };
        if (this.proxyAgent !== undefined) {
          init.dispatcher = this.proxyAgent;
        }
        const response = await this.fetchImpl(candidate.url, init);
        if (!response.ok) {
          await response.body?.cancel?.().catch(() => undefined);
          errors.push(`${candidate.url} -> HTTP ${response.status}`);
          continue;
        }
        const payload = (await response.json()) as { version?: unknown };
        if (typeof payload?.version !== 'string' || !parseSemver(payload.version)) {
          errors.push(`${candidate.url} -> invalid version field`);
          continue;
        }
        return normalizeVersion(payload.version);
      } catch (err) {
        errors.push(`${candidate.url} -> ${formatError(err)}`);
      }
    }

    this.logger.warn(
      { repo: this.repo, branch: this.branch, errors },
      'Failed to check remote GitHub package.json for updates',
    );
    return null;
  }
}
