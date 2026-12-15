import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { buildMatchCardHtml, type MatchReportViewModel } from './card-html.js';
import {
  buildDailySummaryCardHtml,
  type DailySummaryCardViewModel,
} from './daily-card-html.js';

export const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
export const CARD_VIEWPORT_WIDTH = 960;
export const INITIAL_VIEWPORT_HEIGHT = 800;
export const CARD_DEVICE_SCALE_FACTOR = 2;

const CHROMIUM_LAUNCH_ARGS = ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'];
const SYSTEM_CHROMIUM_CANDIDATES = [
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
] as const;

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
  close(): Promise<void>;
}

export interface PlaywrightCardRendererOptions {
  idleTimeoutMs?: number;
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

export class PlaywrightCardRenderer {
  private readonly idleTimeoutMs: number;
  private readonly launchBrowserFn: () => Promise<BrowserLike>;
  private browser: BrowserLike | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private tail: Promise<void> = Promise.resolve();
  private pendingCount = 0;

  constructor(options: PlaywrightCardRendererOptions = {}) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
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

  async render(vm: MatchReportViewModel): Promise<Buffer> {
    return this.enqueueRender(() => buildMatchCardHtml(vm));
  }

  async renderDailySummary(vm: DailySummaryCardViewModel): Promise<Buffer> {
    return this.enqueueRender(() => buildDailySummaryCardHtml(vm));
  }

  private enqueueRender(buildHtml: () => string): Promise<Buffer> {
    this.pendingCount += 1;
    this.clearIdleTimer();

    const execute = async (): Promise<Buffer> => {
      try {
        return await this.renderHtmlInternal(buildHtml());
      } finally {
        this.pendingCount -= 1;
        if (this.pendingCount === 0 && this.browser !== null) {
          this.scheduleIdleClose();
        }
      }
    };

    const resultPromise = this.tail.then(execute, execute);
    this.tail = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    return resultPromise;
  }

  async close(): Promise<void> {
    this.clearIdleTimer();
    const closeTask = this.tail.then(
      () => this.closeBrowserInternal(),
      () => this.closeBrowserInternal(),
    );
    this.tail = closeTask.then(
      () => undefined,
      () => undefined,
    );
    await closeTask;
    this.clearIdleTimer();
  }

  private async renderHtmlInternal(html: string): Promise<Buffer> {
    const browser = await this.ensureBrowser();

    let context: BrowserContextLike | null = null;
    let page: PageLike | null = null;
    let renderFailed = false;

    try {
      if (typeof browser.newContext === 'function') {
        context = await browser.newContext({
          viewport: {
            width: CARD_VIEWPORT_WIDTH,
            height: INITIAL_VIEWPORT_HEIGHT,
          },
          deviceScaleFactor: CARD_DEVICE_SCALE_FACTOR,
        });
        page = await context.newPage();
      } else if (typeof browser.newPage === 'function') {
        page = await browser.newPage({
          viewport: {
            width: CARD_VIEWPORT_WIDTH,
            height: INITIAL_VIEWPORT_HEIGHT,
          },
          deviceScaleFactor: CARD_DEVICE_SCALE_FACTOR,
        });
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

      await page.setContent(html, { waitUntil: 'load' });

      const cardRoot = await page.$('#card-root');
      if (!cardRoot) {
        throw new Error('Rendered card HTML is missing #card-root element');
      }

      const box = await cardRoot.boundingBox();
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

      const rawBuffer = await cardRoot.screenshot({ type: 'png' });
      return Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer);
    } catch (err) {
      renderFailed = true;
      throw err;
    } finally {
      if (page) {
        await page.close().catch(() => undefined);
      }
      if (context) {
        await context.close().catch(() => undefined);
      }
      if (renderFailed) {
        // Clear/close broken browser reference so the next render relaunches cleanly
        await this.closeBrowserInternal();
      }
    }
  }

  private async ensureBrowser(): Promise<BrowserLike> {
    if (this.browser !== null) {
      if (typeof this.browser.isConnected === 'function' && !this.browser.isConnected()) {
        this.browser = null;
      } else {
        return this.browser;
      }
    }

    const browser = await this.launchBrowserFn();
    browser.on?.('disconnected', () => {
      if (this.browser === browser) {
        this.browser = null;
        this.clearIdleTimer();
      }
    });
    this.browser = browser;
    return browser;
  }

  private scheduleIdleClose(): void {
    this.clearIdleTimer();
    if (!Number.isFinite(this.idleTimeoutMs) || this.idleTimeoutMs <= 0) {
      return;
    }

    const timer = setTimeout(() => {
      this.idleTimer = null;
      if (this.pendingCount > 0 || this.browser === null) {
        return;
      }

      // Queue browser shutdown onto the serialization chain so it never races with a new render()
      this.tail = this.tail
        .then(async () => {
          if (this.pendingCount > 0 || this.browser === null) {
            return;
          }
          await this.closeBrowserInternal();
        })
        .catch(() => undefined);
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

  private async closeBrowserInternal(): Promise<void> {
    this.clearIdleTimer();
    const activeBrowser = this.browser;
    this.browser = null;
    if (activeBrowser) {
      await activeBrowser.close().catch(() => undefined);
    }
  }
}
