import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { buildMatchCardHtml, type MatchReportViewModel } from './card-html.js';
import {
  buildDailySummaryCardHtml,
  type DailySummaryCardViewModel,
} from './daily-card-html.js';
import {
  buildMonthlySummaryCardHtml,
  type MonthlyReportCardViewModel,
} from './monthly-card-html.js';

export const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
export const DEFAULT_RENDER_TIMEOUT_MS = 20_000;
export const DEFAULT_CLOSE_TIMEOUT_MS = 3_000;
export const DEFAULT_MAX_QUEUE_SIZE = 50;
export const DEFAULT_MAX_RENDERS_BEFORE_RECYCLE = 50;
export const CARD_VIEWPORT_WIDTH = 960;
export const INITIAL_VIEWPORT_HEIGHT = 800;
export const CARD_DEVICE_SCALE_FACTOR = 2;

const DEFAULT_CHANNEL_ID = '__default__';
const CHROMIUM_LAUNCH_ARGS = ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'];
const SYSTEM_CHROMIUM_CANDIDATES = [
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
] as const;

export type RenderPriority = 'high' | 'normal';

export interface RenderJobOptions {
  priority?: RenderPriority;
  channelId?: string;
}

export class RenderQueueFullError extends Error {
  readonly maxQueueSize: number;

  constructor(maxQueueSize: number, message?: string) {
    super(message ?? `Render queue is full (max waiting jobs: ${maxQueueSize})`);
    this.name = 'RenderQueueFullError';
    this.maxQueueSize = maxQueueSize;
  }
}

export class RendererClosedError extends Error {
  constructor(message = 'PlaywrightCardRenderer is closed') {
    super(message);
    this.name = 'RendererClosedError';
  }
}

export class RenderTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number, message?: string) {
    super(message ?? `Card render timed out after ${timeoutMs}ms`);
    this.name = 'RenderTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

export interface BoundingBoxLike {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ElementHandleLike {
  boundingBox(): Promise<BoundingBoxLike | null>;
  screenshot(options?: { type?: 'png' }): Promise<Buffer>;
}

export interface RouteLike {
  request(): { url(): string };
  abort(errorCode?: string): Promise<void>;
  continue(): Promise<void>;
}

export interface PageLike {
  setContent(
    html: string,
    options?: { waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit' },
  ): Promise<void>;
  setViewportSize?(viewportSize: { width: number; height: number }): Promise<void>;
  route?(
    url: string | RegExp,
    handler: (route: RouteLike) => Promise<void> | void,
  ): Promise<unknown>;
  $(selector: string): Promise<ElementHandleLike | null>;
  screenshot(options?: {
    type?: 'png';
    fullPage?: boolean;
    clip?: BoundingBoxLike;
  }): Promise<Buffer>;
  close(): Promise<void>;
}

export interface BrowserContextLike {
  newPage(): Promise<PageLike>;
  close(): Promise<void>;
}

export interface BrowserProcessLike {
  kill(signal?: NodeJS.Signals | number): unknown;
}

export interface BrowserLike {
  newContext?(options?: {
    viewport?: { width: number; height: number };
    deviceScaleFactor?: number;
  }): Promise<BrowserContextLike>;
  newPage?(options?: {
    viewport?: { width: number; height: number };
    deviceScaleFactor?: number;
  }): Promise<PageLike>;
  isConnected?(): boolean;
  on?(event: 'disconnected', listener: () => void): unknown;
  process?(): BrowserProcessLike | null;
  close(): Promise<void>;
}

export interface PlaywrightCardRendererOptions {
  idleTimeoutMs?: number;
  renderTimeoutMs?: number;
  closeTimeoutMs?: number;
  maxQueueSize?: number;
  maxRendersBeforeRecycle?: number;
  executablePath?: string;
  launchBrowser?: () => Promise<BrowserLike>;
}

/**
 * Resolves the executablePath option to pass to Playwright's `chromium.launch()`.
 * Returns `undefined` when Playwright's bundled Chromium exists on disk (so Playwright
 * uses its own default binary), or falls back to preinstalled system Chromium/Chrome.
 */
export function resolveChromiumExecutablePath(explicitPath?: string): string | undefined {
  const explicit = explicitPath?.trim();
  if (explicit) {
    return explicit;
  }

  const fromEnv = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim();
  if (fromEnv) {
    return fromEnv;
  }

  try {
    const bundledPath = chromium.executablePath();
    if (bundledPath && existsSync(bundledPath)) {
      return undefined;
    }
  } catch {
    // Fall through to system browser candidates
  }

  for (const candidate of SYSTEM_CHROMIUM_CANDIDATES) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  return undefined;
}

/**
 * Detects an existing Chromium/Chrome binary path on disk (bundled or system),
 * or returns `null` if none is currently installed.
 */
export function detectAvailableChromiumPath(explicitPath?: string): string | null {
  const explicit = explicitPath?.trim();
  if (explicit) {
    return existsSync(explicit) ? explicit : null;
  }

  const fromEnv = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH?.trim();
  if (fromEnv) {
    return existsSync(fromEnv) ? fromEnv : null;
  }

  try {
    const bundledPath = chromium.executablePath();
    if (bundledPath && existsSync(bundledPath)) {
      return bundledPath;
    }
  } catch {
    // Fall through to system browser candidates
  }

  for (const candidate of SYSTEM_CHROMIUM_CANDIDATES) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  return null;
}

interface RenderJob {
  priority: RenderPriority;
  channelId: string;
  buildHtml: () => string;
  resolve: (value: Buffer) => void;
  reject: (reason: unknown) => void;
}

export class PlaywrightCardRenderer {
  private readonly idleTimeoutMs: number;
  private readonly renderTimeoutMs: number;
  private readonly closeTimeoutMs: number;
  private readonly maxQueueSize: number;
  private readonly maxRendersBeforeRecycle: number;
  private readonly launchBrowserFn: () => Promise<BrowserLike>;
  private browser: BrowserLike | null = null;
  private rendersOnCurrentBrowser = 0;
  private readonly browserClosePromises = new WeakMap<BrowserLike, Promise<void>>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly highQueue: RenderJob[] = [];
  private readonly normalQueues = new Map<string, RenderJob[]>();
  private readonly normalChannelOrder: string[] = [];
  private waitingCount = 0;
  private isRunning = false;
  private workerPromise: Promise<void> | null = null;
  private closing = false;
  private closePromise: Promise<void> | null = null;

  constructor(options: PlaywrightCardRendererOptions = {}) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.renderTimeoutMs = options.renderTimeoutMs ?? DEFAULT_RENDER_TIMEOUT_MS;
    this.closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
    this.maxQueueSize = options.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE;
    this.maxRendersBeforeRecycle =
      options.maxRendersBeforeRecycle ?? DEFAULT_MAX_RENDERS_BEFORE_RECYCLE;
    this.launchBrowserFn =
      options.launchBrowser ??
      (async (): Promise<BrowserLike> => {
        const executablePath = resolveChromiumExecutablePath(options.executablePath);
        return chromium.launch({
          args: CHROMIUM_LAUNCH_ARGS,
          ...(executablePath ? { executablePath } : {}),
        });
      });
  }

  async render(vm: MatchReportViewModel, options?: RenderJobOptions): Promise<Buffer> {
    return this.enqueueRender(() => buildMatchCardHtml(vm), options);
  }

  async renderDailySummary(
    vm: DailySummaryCardViewModel,
    options?: RenderJobOptions,
  ): Promise<Buffer> {
    return this.enqueueRender(() => buildDailySummaryCardHtml(vm), options);
  }

  async renderMonthlySummary(
    vm: MonthlyReportCardViewModel,
    options?: RenderJobOptions,
  ): Promise<Buffer> {
    return this.enqueueRender(() => buildMonthlySummaryCardHtml(vm), options);
  }

  private enqueueRender(buildHtml: () => string, options?: RenderJobOptions): Promise<Buffer> {
    if (this.closing) {
      return Promise.reject(new RendererClosedError());
    }

    // `maxQueueSize` caps queued waiting jobs (excluding the single active running job).
    if (this.isRunning && this.waitingCount >= this.maxQueueSize) {
      return Promise.reject(new RenderQueueFullError(this.maxQueueSize));
    }

    this.clearIdleTimer();

    const priority: RenderPriority = options?.priority === 'high' ? 'high' : 'normal';
    const channelId = options?.channelId?.trim() || DEFAULT_CHANNEL_ID;

    return new Promise<Buffer>((resolve, reject) => {
      const job: RenderJob = {
        priority,
        channelId,
        buildHtml,
        resolve,
        reject,
      };

      if (priority === 'high') {
        this.highQueue.push(job);
      } else {
        let queue = this.normalQueues.get(channelId);
        if (!queue) {
          queue = [];
          this.normalQueues.set(channelId, queue);
          this.normalChannelOrder.push(channelId);
        }
        queue.push(job);
      }
      this.waitingCount += 1;

      if (!this.isRunning) {
        this.startWorker();
      }
    });
  }

  async close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }

    this.closing = true;
    this.clearIdleTimer();
    this.rejectAllQueuedJobs(new RendererClosedError());

    this.closePromise = (async (): Promise<void> => {
      if (this.workerPromise) {
        await this.workerPromise.catch(() => undefined);
      }
      if (this.browser !== null) {
        await this.closeSpecificBrowser(this.browser);
      }
      this.clearIdleTimer();
    })();

    return this.closePromise;
  }

  private startWorker(): void {
    if (this.isRunning || this.closing || this.waitingCount === 0) {
      return;
    }

    this.isRunning = true;
    this.clearIdleTimer();

    this.workerPromise = this.runWorkerLoop().finally(() => {
      this.isRunning = false;
      this.workerPromise = null;
      if (this.closing) {
        return;
      }
      if (this.waitingCount > 0) {
        this.startWorker();
      } else if (this.browser !== null) {
        this.scheduleIdleClose();
      }
    });
  }

  private async runWorkerLoop(): Promise<void> {
    while (!this.closing) {
      const job = this.dequeueNextJob();
      if (!job) {
        break;
      }

      try {
        const html = job.buildHtml();
        const buffer = await this.renderHtmlWithTimeout(html);
        job.resolve(buffer);
      } catch (err) {
        job.reject(err);
      }
    }
  }

  private dequeueNextJob(): RenderJob | null {
    if (this.highQueue.length > 0) {
      const job = this.highQueue.shift()!;
      this.waitingCount -= 1;
      return job;
    }

    while (this.normalChannelOrder.length > 0) {
      const channelId = this.normalChannelOrder.shift()!;
      const queue = this.normalQueues.get(channelId);
      if (!queue || queue.length === 0) {
        this.normalQueues.delete(channelId);
        continue;
      }

      const job = queue.shift()!;
      this.waitingCount -= 1;
      if (queue.length > 0) {
        this.normalChannelOrder.push(channelId);
      } else {
        this.normalQueues.delete(channelId);
      }
      return job;
    }

    return null;
  }

  private rejectAllQueuedJobs(error: Error): void {
    while (this.highQueue.length > 0) {
      this.highQueue.shift()!.reject(error);
    }

    while (this.normalChannelOrder.length > 0) {
      const channelId = this.normalChannelOrder.shift()!;
      const queue = this.normalQueues.get(channelId);
      if (!queue) {
        continue;
      }
      while (queue.length > 0) {
        queue.shift()!.reject(error);
      }
      this.normalQueues.delete(channelId);
    }

    this.normalQueues.clear();
    this.waitingCount = 0;
  }

  private async renderHtmlWithTimeout(html: string): Promise<Buffer> {
    let activeBrowser: BrowserLike | null = null;
    let activeContext: BrowserContextLike | null = null;
    let activePage: PageLike | null = null;
    let timedOut = false;
    let renderFailed = false;
    let renderTimer: ReturnType<typeof setTimeout> | null = null;

    const isTimedOut = (): boolean => timedOut;
    const assertNotTimedOut = (): void => {
      if (timedOut) {
        throw new RenderTimeoutError(this.renderTimeoutMs);
      }
    };

    const attemptPromise = (async (): Promise<Buffer> => {
      const browser = await this.ensureBrowser(isTimedOut);
      if (isTimedOut()) {
        void this.closeSpecificBrowser(browser);
        throw new RenderTimeoutError(this.renderTimeoutMs);
      }
      activeBrowser = browser;

      let context: BrowserContextLike | null = null;
      let page: PageLike | null = null;

      if (typeof browser.newContext === 'function') {
        context = await browser.newContext({
          viewport: {
            width: CARD_VIEWPORT_WIDTH,
            height: INITIAL_VIEWPORT_HEIGHT,
          },
          deviceScaleFactor: CARD_DEVICE_SCALE_FACTOR,
        });
        if (isTimedOut()) {
          void this.closeQuietlyWithTimeout(context);
          throw new RenderTimeoutError(this.renderTimeoutMs);
        }
        activeContext = context;

        page = await context.newPage();
        if (isTimedOut()) {
          void this.closeQuietlyWithTimeout(page);
          throw new RenderTimeoutError(this.renderTimeoutMs);
        }
        activePage = page;
      } else if (typeof browser.newPage === 'function') {
        page = await browser.newPage({
          viewport: {
            width: CARD_VIEWPORT_WIDTH,
            height: INITIAL_VIEWPORT_HEIGHT,
          },
          deviceScaleFactor: CARD_DEVICE_SCALE_FACTOR,
        });
        if (isTimedOut()) {
          void this.closeQuietlyWithTimeout(page);
          throw new RenderTimeoutError(this.renderTimeoutMs);
        }
        activePage = page;
      } else {
        throw new Error('Browser instance provides neither newContext() nor newPage()');
      }

      if (typeof page.route === 'function') {
        await page.route('**/*', async (route) => {
          const url = route.request().url();
          if (/^(about:|data:)/i.test(url)) {
            await route.continue().catch(() => undefined);
            return;
          }
          await route.abort('blockedbyclient').catch(() => undefined);
        });
      }
      assertNotTimedOut();

      await page.setContent(html, { waitUntil: 'load' });
      assertNotTimedOut();

      const cardRoot = await page.$('#card-root');
      assertNotTimedOut();
      if (!cardRoot) {
        throw new Error('Rendered card HTML is missing #card-root element');
      }

      const box = await cardRoot.boundingBox();
      assertNotTimedOut();
      if (!box || box.width <= 0 || box.height <= 0) {
        throw new Error('Unable to measure #card-root bounding box');
      }

      const requiredHeight = Math.max(
        INITIAL_VIEWPORT_HEIGHT,
        Math.ceil(box.y + box.height),
      );
      if (requiredHeight > INITIAL_VIEWPORT_HEIGHT && typeof page.setViewportSize === 'function') {
        await page.setViewportSize({
          width: CARD_VIEWPORT_WIDTH,
          height: requiredHeight,
        });
      }
      assertNotTimedOut();

      const rawBuffer = await cardRoot.screenshot({ type: 'png' });
      assertNotTimedOut();
      return Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer);
    })();

    // Prevent unhandled rejections if the abandoned attempt rejects after timeout fired.
    attemptPromise.catch(() => undefined);

    let racePromise: Promise<Buffer> = attemptPromise;
    if (Number.isFinite(this.renderTimeoutMs) && this.renderTimeoutMs > 0) {
      const timeoutPromise = new Promise<never>((_, reject) => {
        renderTimer = setTimeout(() => {
          renderTimer = null;
          timedOut = true;
          reject(new RenderTimeoutError(this.renderTimeoutMs));
        }, this.renderTimeoutMs);
        renderTimer.unref?.();
      });
      racePromise = Promise.race([attemptPromise, timeoutPromise]);
    }

    try {
      return await racePromise;
    } catch (err) {
      renderFailed = true;
      throw err;
    } finally {
      if (renderTimer !== null) {
        clearTimeout(renderTimer);
        renderTimer = null;
      }

      // All cleanup runs BEFORE returning so the serial queue slot is never released early,
      // and only targets resources owned by this specific render attempt.
      if (timedOut) {
        await Promise.allSettled([
          this.closeQuietlyWithTimeout(activePage),
          this.closeQuietlyWithTimeout(activeContext),
          activeBrowser ? this.closeSpecificBrowser(activeBrowser) : Promise.resolve(),
        ]);
      } else {
        await this.closeQuietlyWithTimeout(activePage);
        await this.closeQuietlyWithTimeout(activeContext);

        if (renderFailed) {
          if (activeBrowser) {
            await this.closeSpecificBrowser(activeBrowser);
          }
        } else if (activeBrowser && this.browser === activeBrowser) {
          this.rendersOnCurrentBrowser += 1;
          if (
            this.maxRendersBeforeRecycle > 0 &&
            this.rendersOnCurrentBrowser >= this.maxRendersBeforeRecycle
          ) {
            await this.closeSpecificBrowser(activeBrowser);
          }
        }
      }
    }
  }

  private async ensureBrowser(isTimedOut: () => boolean): Promise<BrowserLike> {
    if (this.browser !== null) {
      if (typeof this.browser.isConnected === 'function' && !this.browser.isConnected()) {
        this.browser = null;
        this.rendersOnCurrentBrowser = 0;
      } else {
        return this.browser;
      }
    }

    const launchPromise = Promise.resolve(this.launchBrowserFn());
    let orphanHandled = false;
    const handleIfOrphan = (launched: BrowserLike): void => {
      if (!orphanHandled && isTimedOut()) {
        orphanHandled = true;
        void this.closeSpecificBrowser(launched);
      }
    };
    launchPromise.then(handleIfOrphan, () => undefined);

    const browser = await launchPromise;
    if (isTimedOut()) {
      handleIfOrphan(browser);
      throw new RenderTimeoutError(this.renderTimeoutMs);
    }

    browser.on?.('disconnected', () => {
      if (this.browser === browser) {
        this.browser = null;
        this.rendersOnCurrentBrowser = 0;
        this.clearIdleTimer();
      }
    });
    this.browser = browser;
    this.rendersOnCurrentBrowser = 0;
    return browser;
  }

  private scheduleIdleClose(): void {
    this.clearIdleTimer();
    if (
      this.closing ||
      this.isRunning ||
      this.waitingCount > 0 ||
      this.browser === null ||
      !Number.isFinite(this.idleTimeoutMs) ||
      this.idleTimeoutMs <= 0
    ) {
      return;
    }

    const timer = setTimeout(() => {
      this.idleTimer = null;
      if (this.closing || this.isRunning || this.waitingCount > 0 || this.browser === null) {
        return;
      }

      const target = this.browser;
      this.isRunning = true;
      this.workerPromise = this.closeSpecificBrowser(target)
        .catch(() => undefined)
        .finally(() => {
          this.isRunning = false;
          this.workerPromise = null;
          if (this.closing) {
            return;
          }
          if (this.waitingCount > 0) {
            this.startWorker();
          } else if (this.browser !== null) {
            this.scheduleIdleClose();
          }
        });
    }, this.idleTimeoutMs);

    timer.unref?.();
    this.idleTimer = timer;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private async closeQuietlyWithTimeout(
    resource: { close(): Promise<void> } | null,
  ): Promise<void> {
    if (!resource) {
      return;
    }

    const safeClose = Promise.resolve()
      .then(() => resource.close())
      .catch(() => undefined);

    if (!Number.isFinite(this.closeTimeoutMs) || this.closeTimeoutMs <= 0) {
      await safeClose;
      return;
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timer = null;
        resolve();
      }, this.closeTimeoutMs);
      timer.unref?.();
    });

    try {
      await Promise.race([safeClose, timeoutPromise]);
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    }
  }

  private async closeSpecificBrowser(target: BrowserLike): Promise<void> {
    if (this.browser === target) {
      this.browser = null;
      this.rendersOnCurrentBrowser = 0;
      this.clearIdleTimer();
    }

    const existing = this.browserClosePromises.get(target);
    if (existing) {
      return existing;
    }

    const closePromise = (async (): Promise<void> => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      let closeCompleted = false;

      const safeClose = Promise.resolve()
        .then(() => target.close())
        .then(
          () => {
            closeCompleted = true;
          },
          () => {
            closeCompleted = true;
          },
        );

      const timeoutPromise = new Promise<void>((resolve) => {
        if (!Number.isFinite(this.closeTimeoutMs) || this.closeTimeoutMs <= 0) {
          return;
        }
        timer = setTimeout(() => {
          timer = null;
          if (!closeCompleted) {
            this.forceKillBrowserProcess(target);
          }
          resolve();
        }, this.closeTimeoutMs);
        timer.unref?.();
      });

      try {
        await Promise.race([safeClose, timeoutPromise]);
      } finally {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
      }
    })();

    this.browserClosePromises.set(target, closePromise);
    return closePromise;
  }

  private forceKillBrowserProcess(target: BrowserLike): void {
    try {
      target.process?.()?.kill('SIGKILL');
    } catch {
      // Process may have already exited or lack permissions; ignore safely.
    }
  }
}
