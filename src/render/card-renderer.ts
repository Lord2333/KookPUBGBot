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
export const DEFAULT_RENDER_CONCURRENCY = 1;
export const MAX_RENDER_CONCURRENCY = 4;
export const DEFAULT_MAX_PER_CHANNEL_HIGH_QUEUE = 4;
export const DEFAULT_MAX_PER_CHANNEL_TOTAL_QUEUE = 8;
export const CARD_VIEWPORT_WIDTH = 960;
export const INITIAL_VIEWPORT_HEIGHT = 800;
export const CARD_DEVICE_SCALE_FACTOR = 2;

const DEFAULT_CHANNEL_ID = '__default__';
const MS_PER_24H = 86_400_000;
const RENDER_DURATION_SAMPLE_LIMIT = 100;
const CHROMIUM_LAUNCH_ARGS = ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'];
const SYSTEM_CHROMIUM_CANDIDATES = [
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
] as const;

const BROWSER_CRASH_OR_DISCONNECT_RE =
  /Target(?: page, context or browser has been)? closed|Browser has been closed|Target crashed|Target page crashed|Protocol error.*closed|Session closed|Connection closed|disconnected/i;

export type RenderPriority = 'high' | 'normal';

export interface RenderJobOptions {
  priority?: RenderPriority;
  channelId?: string;
}

export interface PlaywrightRendererMetrics {
  browserAlive: boolean;
  concurrency: number;
  activeRenders: number;
  highQueueDepth: number;
  normalQueueDepth: number;
  maxQueueSize: number;
  avgRenderMs: number | null;
  timeoutCount24h: number;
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
  concurrency?: number;
  maxPerChannelHighQueue?: number;
  maxPerChannelTotalQueue?: number;
  idleTimeoutMs?: number;
  renderTimeoutMs?: number;
  closeTimeoutMs?: number;
  maxQueueSize?: number;
  maxRendersBeforeRecycle?: number;
  executablePath?: string;
  launchBrowser?: () => Promise<BrowserLike>;
  nowMs?: () => number;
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

interface ChannelRoundRobinLane {
  queues: Map<string, RenderJob[]>;
  order: string[];
  size: number;
}

interface SharedLaunchState {
  promise: Promise<BrowserLike>;
  waiters: number;
  claimed: boolean;
  orphanHandled: boolean;
}

interface AttemptFailure {
  error: unknown;
  isBrowserDisconnect: boolean;
}

function createLane(): ChannelRoundRobinLane {
  return { queues: new Map(), order: [], size: 0 };
}

function enqueueToLane(lane: ChannelRoundRobinLane, channelId: string, job: RenderJob): void {
  let queue = lane.queues.get(channelId);
  if (!queue) {
    queue = [];
    lane.queues.set(channelId, queue);
    lane.order.push(channelId);
  }
  queue.push(job);
  lane.size += 1;
}

function dequeueFromLane(lane: ChannelRoundRobinLane): RenderJob | null {
  while (lane.order.length > 0) {
    const channelId = lane.order.shift()!;
    const queue = lane.queues.get(channelId);
    if (!queue || queue.length === 0) {
      lane.queues.delete(channelId);
      continue;
    }
    const job = queue.shift()!;
    lane.size -= 1;
    if (queue.length > 0) {
      lane.order.push(channelId);
    } else {
      lane.queues.delete(channelId);
    }
    return job;
  }
  return null;
}

function rejectLane(lane: ChannelRoundRobinLane, error: Error): void {
  while (lane.order.length > 0) {
    const channelId = lane.order.shift()!;
    const queue = lane.queues.get(channelId);
    if (!queue) {
      continue;
    }
    while (queue.length > 0) {
      queue.shift()!.reject(error);
    }
    lane.queues.delete(channelId);
  }
  lane.queues.clear();
  lane.size = 0;
}

function isBrowserCrashOrDisconnectError(err: unknown, browser: BrowserLike | null): boolean {
  if (err instanceof RenderTimeoutError || err instanceof RendererClosedError) {
    return false;
  }
  if (browser !== null && typeof browser.isConnected === 'function' && !browser.isConnected()) {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return BROWSER_CRASH_OR_DISCONNECT_RE.test(msg);
}

export class PlaywrightCardRenderer {
  private readonly concurrency: number;
  private readonly maxPerChannelHighQueue: number;
  private readonly maxPerChannelTotalQueue: number;
  private readonly idleTimeoutMs: number;
  private readonly renderTimeoutMs: number;
  private readonly closeTimeoutMs: number;
  private readonly maxQueueSize: number;
  private readonly maxRendersBeforeRecycle: number;
  private readonly launchBrowserFn: () => Promise<BrowserLike>;
  private readonly nowMs: () => number;

  private browser: BrowserLike | null = null;
  private activeLaunch: SharedLaunchState | null = null;
  private readonly registeredBrowsers = new WeakSet<BrowserLike>();
  private readonly activeRendersByBrowser = new WeakMap<BrowserLike, number>();
  private readonly renderCountsByBrowser = new WeakMap<BrowserLike, number>();
  private readonly recyclePending = new Set<BrowserLike>();
  private readonly browserClosePromises = new WeakMap<BrowserLike, Promise<void>>();

  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private idleClosePromise: Promise<void> | null = null;

  private readonly highLane = createLane();
  private readonly normalLane = createLane();
  private waitingCount = 0;
  private activeRenders = 0;
  private readonly activeWorkerPromises = new Set<Promise<void>>();

  private readonly renderDurationsMs: number[] = [];
  private readonly timeoutTimestamps: number[] = [];

  private closing = false;
  private closePromise: Promise<void> | null = null;

  constructor(options: PlaywrightCardRendererOptions = {}) {
    const concurrency = options.concurrency ?? DEFAULT_RENDER_CONCURRENCY;
    if (!Number.isFinite(concurrency) || concurrency < 1 || concurrency > MAX_RENDER_CONCURRENCY) {
      throw new RangeError(
        `PlaywrightCardRenderer concurrency must be in 1..${MAX_RENDER_CONCURRENCY}, got ${concurrency}`,
      );
    }
    const maxPerChannelHighQueue =
      options.maxPerChannelHighQueue ?? DEFAULT_MAX_PER_CHANNEL_HIGH_QUEUE;
    const maxPerChannelTotalQueue =
      options.maxPerChannelTotalQueue ?? DEFAULT_MAX_PER_CHANNEL_TOTAL_QUEUE;
    if (!Number.isFinite(maxPerChannelHighQueue) || maxPerChannelHighQueue < 0) {
      throw new RangeError(
        `maxPerChannelHighQueue must be >= 0, got ${maxPerChannelHighQueue}`,
      );
    }
    if (!Number.isFinite(maxPerChannelTotalQueue) || maxPerChannelTotalQueue < 0) {
      throw new RangeError(
        `maxPerChannelTotalQueue must be >= 0, got ${maxPerChannelTotalQueue}`,
      );
    }

    this.concurrency = Math.floor(concurrency);
    this.maxPerChannelHighQueue = Math.floor(maxPerChannelHighQueue);
    this.maxPerChannelTotalQueue = Math.floor(maxPerChannelTotalQueue);
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.renderTimeoutMs = options.renderTimeoutMs ?? DEFAULT_RENDER_TIMEOUT_MS;
    this.closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
    this.maxQueueSize = options.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE;
    this.maxRendersBeforeRecycle =
      options.maxRendersBeforeRecycle ?? DEFAULT_MAX_RENDERS_BEFORE_RECYCLE;
    this.nowMs = options.nowMs ?? (() => Date.now());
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

  getMetrics(): PlaywrightRendererMetrics {
    const now = this.nowMs();
    while (
      this.timeoutTimestamps.length > 0 &&
      now - this.timeoutTimestamps[0]! >= MS_PER_24H
    ) {
      this.timeoutTimestamps.shift();
    }

    const browserAlive =
      this.browser !== null &&
      (typeof this.browser.isConnected !== 'function' || this.browser.isConnected());
    const avgRenderMs =
      this.renderDurationsMs.length === 0
        ? null
        : Math.round(
            this.renderDurationsMs.reduce((sum, value) => sum + value, 0) /
              this.renderDurationsMs.length,
          );

    return {
      browserAlive,
      concurrency: this.concurrency,
      activeRenders: this.activeRenders,
      highQueueDepth: this.highLane.size,
      normalQueueDepth: this.normalLane.size,
      maxQueueSize: this.maxQueueSize,
      avgRenderMs,
      timeoutCount24h: this.timeoutTimestamps.length,
    };
  }

  private enqueueRender(buildHtml: () => string, options?: RenderJobOptions): Promise<Buffer> {
    if (this.closing) {
      return Promise.reject(new RendererClosedError());
    }

    const priority: RenderPriority = options?.priority === 'high' ? 'high' : 'normal';
    const channelId = options?.channelId?.trim() || DEFAULT_CHANNEL_ID;

    // Enforce global and per-channel flood caps only when all worker slots are occupied.
    if (this.activeWorkerPromises.size >= this.concurrency) {
      if (this.waitingCount >= this.maxQueueSize) {
        return Promise.reject(new RenderQueueFullError(this.maxQueueSize));
      }

      const channelHighQueued = this.highLane.queues.get(channelId)?.length ?? 0;
      const channelNormalQueued = this.normalLane.queues.get(channelId)?.length ?? 0;
      if (priority === 'high' && channelHighQueued >= this.maxPerChannelHighQueue) {
        return Promise.reject(
          new RenderQueueFullError(
            this.maxPerChannelHighQueue,
            `Render high queue is full for channel ${channelId} (max: ${this.maxPerChannelHighQueue})`,
          ),
        );
      }
      if (channelHighQueued + channelNormalQueued >= this.maxPerChannelTotalQueue) {
        return Promise.reject(
          new RenderQueueFullError(
            this.maxPerChannelTotalQueue,
            `Render total queue is full for channel ${channelId} (max: ${this.maxPerChannelTotalQueue})`,
          ),
        );
      }
    }

    this.clearIdleTimer();

    return new Promise<Buffer>((resolve, reject) => {
      const job: RenderJob = {
        priority,
        channelId,
        buildHtml,
        resolve,
        reject,
      };

      if (priority === 'high') {
        enqueueToLane(this.highLane, channelId, job);
      } else {
        enqueueToLane(this.normalLane, channelId, job);
      }
      this.waitingCount += 1;

      this.startWorkers();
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
      if (this.activeWorkerPromises.size > 0) {
        await Promise.allSettled([...this.activeWorkerPromises]);
      }
      if (this.idleClosePromise) {
        await this.idleClosePromise.catch(() => undefined);
      }

      const browsersToClose = new Set<BrowserLike>();
      if (this.browser !== null) {
        browsersToClose.add(this.browser);
      }
      for (const pending of this.recyclePending) {
        browsersToClose.add(pending);
      }
      this.recyclePending.clear();

      if (browsersToClose.size > 0) {
        await Promise.allSettled(
          [...browsersToClose].map((target) => this.closeSpecificBrowser(target)),
        );
      }
      this.clearIdleTimer();
    })();

    return this.closePromise;
  }

  private startWorkers(): void {
    while (
      !this.closing &&
      this.waitingCount > 0 &&
      this.activeWorkerPromises.size < this.concurrency
    ) {
      this.clearIdleTimer();
      let workerRef!: Promise<void>;
      workerRef = this.runWorkerLoop().finally(() => {
        this.activeWorkerPromises.delete(workerRef);
        if (this.closing) {
          return;
        }
        if (this.waitingCount > 0) {
          this.startWorkers();
        } else if (this.activeRenders === 0 && this.activeWorkerPromises.size === 0) {
          if (this.browser !== null && this.idleClosePromise === null) {
            this.scheduleIdleClose();
          }
        }
      });
      this.activeWorkerPromises.add(workerRef);
    }
  }

  private async runWorkerLoop(): Promise<void> {
    while (!this.closing) {
      const job = this.dequeueNextJob();
      if (!job) {
        break;
      }

      this.activeRenders += 1;
      try {
        const html = job.buildHtml();
        const buffer = await this.renderHtmlWithRetry(html);
        job.resolve(buffer);
      } catch (err) {
        job.reject(err);
      } finally {
        this.activeRenders = Math.max(0, this.activeRenders - 1);
      }
    }
  }

  private dequeueNextJob(): RenderJob | null {
    const highJob = dequeueFromLane(this.highLane);
    if (highJob) {
      this.waitingCount -= 1;
      return highJob;
    }

    const normalJob = dequeueFromLane(this.normalLane);
    if (normalJob) {
      this.waitingCount -= 1;
      return normalJob;
    }

    return null;
  }

  private rejectAllQueuedJobs(error: Error): void {
    rejectLane(this.highLane, error);
    rejectLane(this.normalLane, error);
    this.waitingCount = 0;
  }

  private recordTimeout(): void {
    const now = this.nowMs();
    while (
      this.timeoutTimestamps.length > 0 &&
      now - this.timeoutTimestamps[0]! >= MS_PER_24H
    ) {
      this.timeoutTimestamps.shift();
    }
    this.timeoutTimestamps.push(now);
  }

  private recordRenderDuration(durationMs: number): void {
    const normalized = Math.max(0, durationMs);
    this.renderDurationsMs.push(normalized);
    if (this.renderDurationsMs.length > RENDER_DURATION_SAMPLE_LIMIT) {
      this.renderDurationsMs.shift();
    }
  }

  private async renderHtmlWithRetry(html: string): Promise<Buffer> {
    const startedAtMs = this.nowMs();
    const hasTimeout = Number.isFinite(this.renderTimeoutMs) && this.renderTimeoutMs > 0;
    const deadlineMs = hasTimeout ? startedAtMs + this.renderTimeoutMs : Number.POSITIVE_INFINITY;

    let lastError: unknown;
    for (let attempt = 0; attempt <= 1; attempt += 1) {
      const remainingTimeoutMs = hasTimeout
        ? deadlineMs - this.nowMs()
        : this.renderTimeoutMs;

      if (attempt > 0 && remainingTimeoutMs <= 0) {
        throw lastError;
      }

      const outcome = await this.renderSingleAttempt(html, remainingTimeoutMs);
      if ('buffer' in outcome) {
        this.recordRenderDuration(this.nowMs() - startedAtMs);
        return outcome.buffer;
      }

      lastError = outcome.error;
      const canRetry =
        attempt === 0 &&
        this.concurrency > 1 &&
        !this.closing &&
        outcome.isBrowserDisconnect &&
        (!hasTimeout || deadlineMs - this.nowMs() > 0);
      if (!canRetry) {
        throw lastError;
      }
    }

    throw lastError;
  }

  private async renderSingleAttempt(
    html: string,
    timeoutMs: number,
  ): Promise<{ buffer: Buffer } | AttemptFailure> {
    let activeBrowser: BrowserLike | null = null;
    let activeContext: BrowserContextLike | null = null;
    let activePage: PageLike | null = null;
    let timedOut = false;
    let isBrowserDisconnect = false;
    let renderTimer: ReturnType<typeof setTimeout> | null = null;
    let cancelLaunchWait: (() => void) | null = null;

    const isTimedOut = (): boolean => timedOut;
    const assertNotTimedOut = (): void => {
      if (timedOut) {
        throw new RenderTimeoutError(this.renderTimeoutMs);
      }
    };

    const attemptPromise = (async (): Promise<Buffer> => {
      const browser = await this.ensureBrowser(isTimedOut, (cancelFn) => {
        cancelLaunchWait = cancelFn;
      });
      cancelLaunchWait = null;

      if (isTimedOut()) {
        throw new RenderTimeoutError(this.renderTimeoutMs);
      }
      activeBrowser = browser;
      this.acquireBrowserRef(browser);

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
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      const timeoutPromise = new Promise<never>((_, reject) => {
        renderTimer = setTimeout(() => {
          renderTimer = null;
          timedOut = true;
          this.recordTimeout();
          cancelLaunchWait?.();
          cancelLaunchWait = null;
          reject(new RenderTimeoutError(this.renderTimeoutMs));
        }, timeoutMs);
        renderTimer.unref?.();
      });
      racePromise = Promise.race([attemptPromise, timeoutPromise]);
    }

    let failure: AttemptFailure | null = null;
    try {
      const buffer = await racePromise;
      return { buffer };
    } catch (err) {
      if (err instanceof RenderTimeoutError && !timedOut) {
        timedOut = true;
        this.recordTimeout();
      }
      isBrowserDisconnect = isBrowserCrashOrDisconnectError(err, activeBrowser);
      failure = { error: err, isBrowserDisconnect };
      return failure;
    } finally {
      cancelLaunchWait = null;
      if (renderTimer !== null) {
        clearTimeout(renderTimer);
        renderTimer = null;
      }

      const currentBrowser = activeBrowser as BrowserLike | null;
      let escalateCloseBrowser = false;

      if (timedOut) {
        const [pageClosed, contextClosed] = await Promise.all([
          this.closeQuietlyWithTimeout(activePage),
          this.closeQuietlyWithTimeout(activeContext),
        ]);
        const browserDisconnected =
          currentBrowser !== null &&
          typeof currentBrowser.isConnected === 'function' &&
          !currentBrowser.isConnected();
        const closeHung = !pageClosed || !contextClosed;
        // Single-slot mode always resets the browser on timeout; multi-slot mode
        // escalates only when closing context/page hangs or the browser died/never yielded a context.
        if (
          currentBrowser !== null &&
          (this.concurrency === 1 ||
            closeHung ||
            browserDisconnected ||
            (!activeContext && !activePage))
        ) {
          escalateCloseBrowser = true;
        }
      } else {
        await this.closeQuietlyWithTimeout(activePage);
        await this.closeQuietlyWithTimeout(activeContext);

        if (failure) {
          // Non-crash single-page errors close only page/context and keep shared browser alive.
          if (activeBrowser !== null && isBrowserDisconnect) {
            escalateCloseBrowser = true;
          }
        } else if (activeBrowser !== null) {
          const nextCount = (this.renderCountsByBrowser.get(activeBrowser) ?? 0) + 1;
          this.renderCountsByBrowser.set(activeBrowser, nextCount);
          if (
            this.maxRendersBeforeRecycle > 0 &&
            nextCount >= this.maxRendersBeforeRecycle &&
            this.browser === activeBrowser
          ) {
            // Detach immediately so new jobs launch a fresh browser while existing slots drain.
            this.browser = null;
            this.clearIdleTimer();
            this.recyclePending.add(activeBrowser);
          }
        }
      }

      if (activeBrowser !== null) {
        const remainingRefs = this.releaseBrowserRef(activeBrowser);
        if (escalateCloseBrowser) {
          this.recyclePending.delete(activeBrowser);
          await this.closeSpecificBrowser(activeBrowser);
        } else if (remainingRefs === 0 && this.recyclePending.has(activeBrowser)) {
          this.recyclePending.delete(activeBrowser);
          await this.closeSpecificBrowser(activeBrowser);
        }
      }
    }
  }

  private acquireBrowserRef(browser: BrowserLike): void {
    this.activeRendersByBrowser.set(browser, (this.activeRendersByBrowser.get(browser) ?? 0) + 1);
  }

  private releaseBrowserRef(browser: BrowserLike): number {
    const next = Math.max(0, (this.activeRendersByBrowser.get(browser) ?? 0) - 1);
    this.activeRendersByBrowser.set(browser, next);
    return next;
  }

  private registerBrowserInstance(browser: BrowserLike): void {
    if (this.registeredBrowsers.has(browser)) {
      return;
    }
    this.registeredBrowsers.add(browser);
    browser.on?.('disconnected', () => {
      if (this.browser === browser) {
        this.browser = null;
        this.clearIdleTimer();
      }
      this.recyclePending.delete(browser);
    });
  }

  private async ensureBrowser(
    isTimedOut: () => boolean,
    registerCancel: (cancelFn: () => void) => void,
  ): Promise<BrowserLike> {
    if (this.idleClosePromise) {
      await this.idleClosePromise.catch(() => undefined);
      if (isTimedOut()) {
        throw new RenderTimeoutError(this.renderTimeoutMs);
      }
    }

    if (this.browser !== null) {
      if (typeof this.browser.isConnected === 'function' && !this.browser.isConnected()) {
        this.browser = null;
      } else {
        return this.browser;
      }
    }

    let launch = this.activeLaunch;
    if (!launch) {
      let launchPromise: Promise<BrowserLike>;
      try {
        launchPromise = Promise.resolve(this.launchBrowserFn());
      } catch (err) {
        launchPromise = Promise.reject(err);
      }

      const createdLaunch: SharedLaunchState = {
        promise: launchPromise,
        waiters: 0,
        claimed: false,
        orphanHandled: false,
      };
      this.activeLaunch = createdLaunch;
      launch = createdLaunch;

      launchPromise.then(
        (launched) => {
          if (this.activeLaunch === createdLaunch) {
            this.activeLaunch = null;
          }
          if (!createdLaunch.claimed && createdLaunch.waiters === 0) {
            if (!createdLaunch.orphanHandled) {
              createdLaunch.orphanHandled = true;
              void this.closeSpecificBrowser(launched);
            }
            return;
          }
          this.registerBrowserInstance(launched);
        },
        () => {
          if (this.activeLaunch === createdLaunch) {
            this.activeLaunch = null;
          }
        },
      );
    }

    const sharedLaunch = launch;
    sharedLaunch.waiters += 1;
    let waiterReleased = false;
    const releaseWaiter = (): void => {
      if (waiterReleased) {
        return;
      }
      waiterReleased = true;
      sharedLaunch.waiters = Math.max(0, sharedLaunch.waiters - 1);
      if (!sharedLaunch.claimed && sharedLaunch.waiters === 0 && this.activeLaunch === sharedLaunch) {
        this.activeLaunch = null;
      }
    };
    registerCancel(releaseWaiter);

    let browser: BrowserLike;
    try {
      browser = await sharedLaunch.promise;
    } catch (err) {
      releaseWaiter();
      throw err;
    }

    if (isTimedOut()) {
      releaseWaiter();
      if (!sharedLaunch.claimed && sharedLaunch.waiters === 0 && !sharedLaunch.orphanHandled) {
        sharedLaunch.orphanHandled = true;
        void this.closeSpecificBrowser(browser);
      }
      throw new RenderTimeoutError(this.renderTimeoutMs);
    }

    sharedLaunch.claimed = true;
    releaseWaiter();
    this.registerBrowserInstance(browser);

    const isDisconnected =
      typeof browser.isConnected === 'function' && !browser.isConnected();
    if (this.browser === null && !isDisconnected && !this.recyclePending.has(browser)) {
      this.browser = browser;
    }
    return browser;
  }

  private scheduleIdleClose(): void {
    this.clearIdleTimer();
    if (
      this.closing ||
      this.activeRenders > 0 ||
      this.activeWorkerPromises.size > 0 ||
      this.waitingCount > 0 ||
      this.idleClosePromise !== null ||
      this.browser === null ||
      !Number.isFinite(this.idleTimeoutMs) ||
      this.idleTimeoutMs <= 0
    ) {
      return;
    }

    const timer = setTimeout(() => {
      this.idleTimer = null;
      if (
        this.closing ||
        this.activeRenders > 0 ||
        this.activeWorkerPromises.size > 0 ||
        this.waitingCount > 0 ||
        this.idleClosePromise !== null ||
        this.browser === null
      ) {
        return;
      }

      const target = this.browser;
      this.browser = null;
      const closeTask = this.closeSpecificBrowser(target)
        .catch(() => undefined)
        .finally(() => {
          if (this.idleClosePromise === closeTask) {
            this.idleClosePromise = null;
          }
          if (this.closing) {
            return;
          }
          if (this.waitingCount > 0) {
            this.startWorkers();
          } else if (this.browser !== null && this.activeRenders === 0) {
            this.scheduleIdleClose();
          }
        });
      this.idleClosePromise = closeTask;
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
  ): Promise<boolean> {
    if (!resource) {
      return true;
    }

    let completed = false;
    const safeClose = Promise.resolve()
      .then(() => resource.close())
      .then(
        () => {
          completed = true;
        },
        () => {
          completed = true;
        },
      );

    if (!Number.isFinite(this.closeTimeoutMs) || this.closeTimeoutMs <= 0) {
      await safeClose;
      return true;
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
      return completed;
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
      this.clearIdleTimer();
    }
    this.recyclePending.delete(target);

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
