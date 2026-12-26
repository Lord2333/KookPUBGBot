import { existsSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildMatchCardHtml,
  resolveHeaderBannerMood,
  type CardMemberRow,
  type MatchReportViewModel,
} from '../../src/render/card-html.js';
import {
  buildDailySummaryCardHtml,
  type DailySummaryCardViewModel,
} from '../../src/render/daily-card-html.js';
import type {
  MonthlyCalendarCell,
  MonthlyPlayerAggregate,
  MonthlyReportCardViewModel,
} from '../../src/advice/monthly-summary-types.js';
import {
  detectAvailableChromiumPath,
  PlaywrightCardRenderer,
  RendererClosedError,
  RenderQueueFullError,
  RenderTimeoutError,
  type BrowserContextLike,
  type BrowserLike,
  type ElementHandleLike,
  type PageLike,
  type RouteLike,
} from '../../src/render/card-renderer.js';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function makeMember(overrides: Partial<CardMemberRow> = {}): CardMemberRow {
  return {
    accountId: 'account.alpha',
    pubgName: 'AlphaSniper',
    displayName: '阿强',
    isTracked: true,
    isMvp: true,
    kills: 6,
    assists: 2,
    dbnos: 5,
    damageDealt: 782.4,
    revives: 1,
    survivalTimeSec: 1715,
    headshotKills: 3,
    longestKill: 248.6,
    ...overrides,
  };
}

function makeViewModel(overrides: Partial<MatchReportViewModel> = {}): MatchReportViewModel {
  return {
    matchId: 'match-abc-123456',
    rank: 1,
    totalTeams: 26,
    mapZh: '艾伦格',
    mapEn: 'Erangel',
    modeLabel: '四排 TPP',
    durationSec: 1742,
    finishedAtText: '2026-12-12 21:35',
    members: [
      makeMember(),
      makeMember({
        accountId: 'account.bravo',
        pubgName: 'BravoMedic',
        displayName: '老王',
        isTracked: true,
        isMvp: false,
        kills: 2,
        assists: 4,
        dbnos: 3,
        damageDealt: 365.2,
        revives: 3,
        survivalTimeSec: 1715,
        headshotKills: 0,
        longestKill: 94,
      }),
      makeMember({
        accountId: 'account.random',
        pubgName: 'RandomTeammate99',
        displayName: undefined,
        isTracked: false,
        isMvp: false,
        kills: 1,
        assists: 1,
        dbnos: 1,
        damageDealt: 188,
        revives: 0,
        survivalTimeSec: 1120,
        headshotKills: 0,
        longestKill: 0,
      }),
    ],
    highlights: [
      {
        category: 'longest_kill',
        title: '超远狙杀',
        description: 'AlphaSniper 使用 Kar98k 在 249m 外完成超远淘汰',
        playerName: 'AlphaSniper',
        accountId: 'account.alpha',
      },
      {
        category: 'throwable',
        title: '爆破专家',
        description: 'BravoMedic 投掷/爆破物造成 185 伤害并拿下 1 淘汰（破片手榴弹）',
        playerName: 'BravoMedic',
        accountId: 'account.bravo',
      },
    ],
    advices: [
      {
        accountId: 'account.alpha',
        playerName: 'AlphaSniper',
        tags: ['输出核心'],
        summary: '全场打出 782 伤害并拿下 6 个淘汰，火力拉满，继续保持这份压制力。',
      },
      {
        accountId: 'account.bravo',
        playerName: 'BravoMedic',
        tags: ['救人先锋', '决赛圈缺投掷'],
        summary: '本局完成 3 次救援，关键时刻稳住了小队续航，拉人前记得先封烟掩护。',
      },
    ],
    telemetryDegraded: false,
    ...overrides,
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('buildMatchCardHtml', () => {
  it('applies rank-based theme classes: rank 1 (chicken), rank 4 (top10), rank 15 (default)', () => {
    const chickenHtml = buildMatchCardHtml(makeViewModel({ rank: 1 }));
    expect(chickenHtml).toContain('theme-chicken');
    expect(chickenHtml).toContain('吃鸡');
    expect(chickenHtml).toContain('#1');

    const top10Html = buildMatchCardHtml(makeViewModel({ rank: 4 }));
    expect(top10Html).toContain('theme-top10');
    expect(top10Html).not.toContain('theme-chicken');
    expect(top10Html).not.toContain('吃鸡');
    expect(top10Html).toContain('#4');

    const defaultHtml = buildMatchCardHtml(makeViewModel({ rank: 15 }));
    expect(defaultHtml).toContain('theme-default');
    expect(defaultHtml).not.toContain('theme-chicken');
    expect(defaultHtml).not.toContain('theme-top10');
    expect(defaultHtml).toContain('#15');
    expect(defaultHtml).not.toContain('data-banner-mood=');
  });

  it('activates Lv3-helmet chicken header banners & effects for rank 1 (chicken), rank 2 (runner_up), and <=5min early death', () => {
    // 1. Chicken dinner (rank 1)
    const chickenVm = makeViewModel({ rank: 1 });
    expect(resolveHeaderBannerMood(chickenVm)).toBe('chicken');
    const chickenHtml = buildMatchCardHtml(chickenVm);
    expect(chickenHtml).toContain('data-banner-mood="chicken"');
    expect(chickenHtml).toContain('banner-chicken');
    expect(chickenHtml).toContain('data:image/webp;base64,');
    expect(chickenHtml).toContain('header-banner-fx');

    // 2. Runner-up regret (rank 2)
    const runnerUpVm = makeViewModel({ rank: 2 });
    expect(resolveHeaderBannerMood(runnerUpVm)).toBe('runner_up');
    const runnerUpHtml = buildMatchCardHtml(runnerUpVm);
    expect(runnerUpHtml).toContain('theme-top10');
    expect(runnerUpHtml).toContain('data-banner-mood="runner_up"');
    expect(runnerUpHtml).toContain('banner-runner-up');
    expect(runnerUpHtml).toContain('惜败第二');
    expect(runnerUpHtml).toContain('data:image/webp;base64,');

    // 3. Early death (tracked friends all eliminated within 5 minutes / <= 300s)
    const earlyDeathVm = makeViewModel({
      rank: 23,
      durationSec: 1680,
      members: [
        makeMember({ survivalTimeSec: 185, kills: 0, damageDealt: 42 }),
        makeMember({
          accountId: 'account.bravo',
          pubgName: 'BravoMedic',
          isTracked: true,
          isMvp: false,
          survivalTimeSec: 295,
          kills: 0,
          damageDealt: 18,
        }),
        makeMember({
          accountId: 'account.random',
          pubgName: 'RandomBush',
          isTracked: false,
          isMvp: false,
          survivalTimeSec: 960,
        }),
      ],
    });
    expect(resolveHeaderBannerMood(earlyDeathVm)).toBe('early_death');
    const earlyDeathHtml = buildMatchCardHtml(earlyDeathVm);
    expect(earlyDeathHtml).toContain('data-banner-mood="early_death"');
    expect(earlyDeathHtml).toContain('banner-early-death');
    expect(earlyDeathHtml).toContain('落地成盒');
    expect(earlyDeathHtml).toContain('data:image/webp;base64,');

    // Boundary: 301s survival does NOT trigger early_death
    const survivedOver5MinVm = makeViewModel({
      rank: 18,
      members: [makeMember({ survivalTimeSec: 301 })],
    });
    expect(resolveHeaderBannerMood(survivedOver5MinVm)).toBeNull();
    expect(buildMatchCardHtml(survivedOver5MinVm)).not.toContain('data-banner-mood=');

    // Priority: rank 1 and rank 2 always take precedence over <= 300s survival
    expect(
      resolveHeaderBannerMood(
        makeViewModel({ rank: 1, members: [makeMember({ survivalTimeSec: 120 })] }),
      ),
    ).toBe('chicken');
    expect(
      resolveHeaderBannerMood(
        makeViewModel({ rank: 2, members: [makeMember({ survivalTimeSec: 120 })] }),
      ),
    ).toBe('runner_up');

    // 4. Small-lobby IBR (5 teams): never labels #3-#5 as "前十突围", uses 150s early-death threshold
    const ibrQuickDeathVm = makeViewModel({
      rank: 5,
      totalTeams: 5,
      durationSec: 494,
      modeLabel: '激战模式 · TPP',
      members: [makeMember({ survivalTimeSec: 97, kills: 0, damageDealt: 0 })],
    });
    expect(resolveHeaderBannerMood(ibrQuickDeathVm)).toBe('early_death');
    const ibrQuickDeathHtml = buildMatchCardHtml(ibrQuickDeathVm);
    expect(ibrQuickDeathHtml).toContain('data-banner-mood="early_death"');
    expect(ibrQuickDeathHtml).toContain('落地成盒');
    expect(ibrQuickDeathHtml).not.toContain('前十突围');

    const ibrNormalRank5Vm = makeViewModel({
      rank: 5,
      totalTeams: 5,
      durationSec: 494,
      modeLabel: '激战模式 · TPP',
      members: [makeMember({ survivalTimeSec: 210, kills: 1, damageDealt: 180 })],
    });
    expect(resolveHeaderBannerMood(ibrNormalRank5Vm)).toBeNull();
    const ibrNormalRank5Html = buildMatchCardHtml(ibrNormalRank5Vm);
    expect(ibrNormalRank5Html).toContain('theme-default');
    expect(ibrNormalRank5Html).toContain('战局复盘');
    expect(ibrNormalRank5Html).not.toContain('前十突围');
    expect(ibrNormalRank5Html).not.toContain('data-banner-mood=');

    const ibrRunnerUpVm = makeViewModel({
      rank: 2,
      totalTeams: 5,
      durationSec: 494,
      members: [makeMember({ survivalTimeSec: 420 })],
    });
    expect(resolveHeaderBannerMood(ibrRunnerUpVm)).toBe('runner_up');
    expect(buildMatchCardHtml(ibrRunnerUpVm)).toContain('惜败第二');
  });

  it('renders tracked friends with accent badge + displayName and randoms with 路人 muted badge', () => {
    const html = buildMatchCardHtml(makeViewModel());

    expect(html).toContain('member-tracked');
    expect(html).toContain('AlphaSniper');
    expect(html).toContain('阿强');
    expect(html).toContain('MVP');
    expect(html).toContain('BravoMedic');
    expect(html).toContain('老王');
    expect(html).toContain('RandomTeammate99');
    expect(html).toContain('路人');
    expect(html).toContain('爆头');
    expect(html).toContain('最远');
  });

  it('omits highlights container completely when highlights is empty and renders all categories when populated', () => {
    const emptyHighlightsHtml = buildMatchCardHtml(makeViewModel({ highlights: [] }));
    expect(emptyHighlightsHtml).not.toContain('data-section="highlights"');
    expect(emptyHighlightsHtml).not.toContain('highlights-section');

    const allCategoriesHtml = buildMatchCardHtml(
      makeViewModel({
        highlights: [
          {
            category: 'throwable',
            title: '雷神降临',
            description: '手雷双杀',
            playerName: 'P1',
          },
          {
            category: 'vehicle',
            title: '公路杀手',
            description: '吉普车撞倒淘汰',
            playerName: 'P2',
          },
          {
            category: 'melee',
            title: '平底锅战神',
            description: '平底锅近战淘汰',
            playerName: 'P3',
          },
          {
            category: 'crossbow',
            title: '冷兵器大师',
            description: '十字弩精准淘汰',
            playerName: 'P4',
          },
          {
            category: 'friendly_fire',
            title: '友伤警告',
            description: '误伤队友 45 伤害',
            playerName: 'P5',
          },
          {
            category: 'longest_kill',
            title: '超远狙杀',
            description: '260m 狙杀',
            playerName: 'P6',
          },
          {
            category: 'unusual_death',
            title: '毒圈吞噬',
            description: '倒在了蓝圈之中',
            playerName: 'P7',
          },
        ],
      }),
    );

    expect(allCategoriesHtml).toContain('data-section="highlights"');
    for (const text of [
      '雷神降临',
      '手雷双杀',
      '公路杀手',
      '平底锅战神',
      '冷兵器大师',
      '友伤警告',
      '超远狙杀',
      '毒圈吞噬',
    ]) {
      expect(allCategoriesHtml).toContain(text);
    }
  });

  it('omits advice container completely when advices is empty', () => {
    const html = buildMatchCardHtml(makeViewModel({ advices: [] }));
    expect(html).not.toContain('data-section="advices"');
    expect(html).not.toContain('advice-section');
  });

  it('renders subtle telemetry degraded notice when telemetryDegraded is true (even when highlights is empty)', () => {
    const degradedHtml = buildMatchCardHtml(
      makeViewModel({ highlights: [], telemetryDegraded: true }),
    );
    expect(degradedHtml).toContain('本局遥测暂不可用');
    expect(degradedHtml).not.toContain('data-section="highlights"');

    const normalHtml = buildMatchCardHtml(makeViewModel({ telemetryDegraded: false }));
    expect(normalHtml).not.toContain('本局遥测暂不可用');
  });

  it('is 100% offline with zero external http:// or https:// URLs', () => {
    const html = buildMatchCardHtml(makeViewModel());
    expect(html).not.toMatch(/https?:\/\//i);
    expect(html).not.toMatch(/<link\b/i);
    expect(html).not.toMatch(/<img\b/i);
    expect(html).not.toMatch(/@import\b/i);
    expect(html).toContain('Noto Sans CJK SC');
    expect(html).toContain('tabular-nums');
  });

  it('HTML-escapes malicious payloads in all dynamic text fields and enforces ellipsis layout rules', () => {
    const xssPayload = '<script>alert("x")</script>&"\'';
    const expectedEscaped = '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&quot;&#39;';

    const html = buildMatchCardHtml(
      makeViewModel({
        matchId: `id-${xssPayload}`,
        mapZh: `地图${xssPayload}`,
        mapEn: `Map${xssPayload}`,
        modeLabel: `模式${xssPayload}`,
        finishedAtText: `2026${xssPayload}`,
        members: [
          makeMember({
            pubgName: xssPayload,
            displayName: `昵称${xssPayload}`,
          }),
        ],
        highlights: [
          {
            category: 'throwable',
            title: `高光${xssPayload}`,
            description: `描述${xssPayload}`,
            playerName: xssPayload,
          },
        ],
        advices: [
          {
            accountId: 'account.xss',
            playerName: xssPayload,
            tags: [`标签${xssPayload}`],
            summary: `建议${xssPayload}`,
          },
        ],
      }),
    );

    expect(html).not.toContain('<script>');
    expect(html).not.toContain('alert("x")');
    expect(html).toContain(expectedEscaped);
    expect(html).toContain('text-overflow: ellipsis');
    expect(html).toContain('overflow: hidden');
    expect(html).toContain('white-space: nowrap');
  });
});

describe('PlaywrightCardRenderer (unit lifecycle & serialization)', () => {
  const renderersToClose: PlaywrightCardRenderer[] = [];

  afterEach(async () => {
    while (renderersToClose.length > 0) {
      const r = renderersToClose.pop();
      await r?.close();
    }
  });

  function createMockBrowserFactory(opts?: {
    renderDelayMs?: number;
    cardHeight?: number;
    failOnRenderCall?: number;
  }) {
    const renderDelayMs = opts?.renderDelayMs ?? 15;
    const cardHeight = opts?.cardHeight ?? 950;
    let launchCount = 0;
    let browserCloseCount = 0;
    let pageCloseCount = 0;
    let contextCloseCount = 0;
    let activeRenders = 0;
    let maxActiveRenders = 0;
    let renderAttempts = 0;
    const viewportResizes: Array<{ width: number; height: number }> = [];
    const routeHandlers: Array<(route: RouteLike) => Promise<void> | void> = [];
    const disconnectListeners: Array<() => void> = [];

    const launchBrowser = vi.fn(async (): Promise<BrowserLike> => {
      launchCount += 1;
      let connected = true;

      const makePage = (): PageLike => ({
        async route(_url, handler) {
          routeHandlers.push(handler);
        },
        async setContent(_html) {
          renderAttempts += 1;
          activeRenders += 1;
          maxActiveRenders = Math.max(maxActiveRenders, activeRenders);
          try {
            await delay(renderDelayMs);
            if (opts?.failOnRenderCall === renderAttempts) {
              connected = false;
              throw new Error('Target page crashed');
            }
          } finally {
            activeRenders -= 1;
          }
        },
        async setViewportSize(size) {
          viewportResizes.push(size);
        },
        async $(selector): Promise<ElementHandleLike | null> {
          if (selector !== '#card-root') {
            return null;
          }
          return {
            async boundingBox() {
              return { x: 0, y: 0, width: 960, height: cardHeight };
            },
            async screenshot() {
              return Buffer.concat([PNG_SIGNATURE, Buffer.from(`render-${renderAttempts}`)]);
            },
          };
        },
        async screenshot() {
          return PNG_SIGNATURE;
        },
        async close() {
          pageCloseCount += 1;
        },
      });

      return {
        async newContext(): Promise<BrowserContextLike> {
          return {
            async newPage() {
              return makePage();
            },
            async close() {
              contextCloseCount += 1;
            },
          };
        },
        isConnected() {
          return connected;
        },
        on(event, listener) {
          if (event === 'disconnected') {
            disconnectListeners.push(listener);
          }
        },
        async close() {
          connected = false;
          browserCloseCount += 1;
        },
      };
    });

    return {
      launchBrowser,
      getMetrics: () => ({
        launchCount,
        browserCloseCount,
        pageCloseCount,
        contextCloseCount,
        maxActiveRenders,
        viewportResizes,
        routeHandlers,
        triggerDisconnect: () => {
          for (const listener of disconnectListeners) {
            listener();
          }
        },
      }),
    };
  }

  it('serializes 3 concurrent render() calls (max active === 1) and launches browser only once', async () => {
    const mock = createMockBrowserFactory({ renderDelayMs: 25, cardHeight: 1120.4 });
    const renderer = new PlaywrightCardRenderer({
      idleTimeoutMs: 5_000,
      launchBrowser: mock.launchBrowser,
    });
    renderersToClose.push(renderer);

    const vm = makeViewModel();
    const results = await Promise.all([
      renderer.render(vm),
      renderer.render(vm),
      renderer.render(vm),
    ]);

    expect(results).toHaveLength(3);
    for (const buf of results) {
      expect(buf.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
    }

    const metrics = mock.getMetrics();
    expect(metrics.launchCount).toBe(1);
    expect(metrics.maxActiveRenders).toBe(1);
    expect(metrics.pageCloseCount).toBe(3);
    expect(metrics.contextCloseCount).toBe(3);
    expect(metrics.viewportResizes).toContainEqual({ width: 960, height: 1121 });

    // Verify offline route allowlist blocks non-about:/data: schemes and allows about:/data:
    expect(metrics.routeHandlers.length).toBeGreaterThan(0);
    const routeHandler = metrics.routeHandlers[0]!;
    const abortMock = vi.fn(async () => undefined);
    const continueMock = vi.fn(async () => undefined);

    for (const blockedUrl of [
      'https://cdn.example.com/font.woff2',
      'http://127.0.0.1:8080/internal',
      'file:///etc/passwd',
      'ws://evil.example/socket',
    ]) {
      await routeHandler({
        request: () => ({ url: () => blockedUrl }),
        abort: abortMock,
        continue: continueMock,
      });
    }
    expect(abortMock).toHaveBeenCalledTimes(4);
    expect(continueMock).not.toHaveBeenCalled();

    for (const allowedUrl of ['about:blank', 'data:text/plain;base64,SGVsbG8=']) {
      await routeHandler({
        request: () => ({ url: () => allowedUrl }),
        abort: abortMock,
        continue: continueMock,
      });
    }
    expect(continueMock).toHaveBeenCalledTimes(2);

    // Swallows abort rejections cleanly if the page closes mid-route
    const rejectingAbort = vi.fn(async () => {
      throw new Error('Target page closed');
    });
    await expect(
      routeHandler({
        request: () => ({ url: () => 'https://late.example.com/a.png' }),
        abort: rejectingAbort,
        continue: continueMock,
      }),
    ).resolves.toBeUndefined();
    expect(rejectingAbort).toHaveBeenCalledTimes(1);
  });

  it('auto-closes browser after idleTimeoutMs and transparently relaunches on subsequent render()', async () => {
    const mock = createMockBrowserFactory({ renderDelayMs: 5 });
    const renderer = new PlaywrightCardRenderer({
      idleTimeoutMs: 40,
      launchBrowser: mock.launchBrowser,
    });
    renderersToClose.push(renderer);

    await renderer.render(makeViewModel());
    expect(mock.getMetrics().launchCount).toBe(1);
    expect(mock.getMetrics().browserCloseCount).toBe(0);

    // Wait for idle timeout to trigger auto-close
    await delay(90);
    expect(mock.getMetrics().browserCloseCount).toBe(1);

    // Subsequent render transparently relaunches Chromium
    const secondBuf = await renderer.render(makeViewModel());
    expect(secondBuf.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
    expect(mock.getMetrics().launchCount).toBe(2);
  });

  it('recovers cleanly if cached browser disconnects or throws mid-render', async () => {
    const mock = createMockBrowserFactory({ renderDelayMs: 5, failOnRenderCall: 2 });
    const renderer = new PlaywrightCardRenderer({
      idleTimeoutMs: 5_000,
      launchBrowser: mock.launchBrowser,
    });
    renderersToClose.push(renderer);

    await renderer.render(makeViewModel());
    expect(mock.getMetrics().launchCount).toBe(1);

    // Second call crashes mid-render
    await expect(renderer.render(makeViewModel())).rejects.toThrow('Target page crashed');

    // Third call should relaunch a fresh browser and succeed
    const recoveredBuf = await renderer.render(makeViewModel());
    expect(recoveredBuf.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
    expect(mock.getMetrics().launchCount).toBe(2);

    // Simulate out-of-band disconnect event
    mock.getMetrics().triggerDisconnect();
    const afterDisconnectBuf = await renderer.render(makeViewModel());
    expect(afterDisconnectBuf.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
    expect(mock.getMetrics().launchCount).toBe(3);
  });

  it('waits for in-flight render before closing on explicit close()', async () => {
    const mock = createMockBrowserFactory({ renderDelayMs: 40 });
    const renderer = new PlaywrightCardRenderer({
      idleTimeoutMs: 5_000,
      launchBrowser: mock.launchBrowser,
    });
    renderersToClose.push(renderer);

    const renderPromise = renderer.render(makeViewModel());
    const closePromise = renderer.close();

    const buf = await renderPromise;
    await closePromise;

    expect(buf.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
    expect(mock.getMetrics().browserCloseCount).toBe(1);

    // Idempotent second close
    await renderer.close();
    expect(mock.getMetrics().browserCloseCount).toBe(1);
  });
});

describe('PlaywrightCardRenderer (Phase 5 multi-channel queue & hardening)', () => {
  const renderersToClose: PlaywrightCardRenderer[] = [];

  afterEach(async () => {
    while (renderersToClose.length > 0) {
      const r = renderersToClose.pop();
      await r?.close();
    }
  });

  function createDeferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function extractJobId(html: string): string {
    const match = html.match(/JOB_TAG:([A-Za-z0-9_-]+)/);
    return match?.[1] ?? 'unknown';
  }

  function makeTaggedVm(tag: string): MatchReportViewModel {
    return makeViewModel({ matchId: `JOB_TAG:${tag}` });
  }

  function makeTaggedDailyVm(tag: string): DailySummaryCardViewModel {
    return makeDailyViewModel({ overallHeadline: `JOB_TAG:${tag}` });
  }

  function createSimpleBrowser(opts?: {
    id?: string;
    onSetContent?: (html: string, jobId: string) => Promise<void> | void;
    onClose?: () => Promise<void>;
    onPageClose?: () => Promise<void>;
    onContextClose?: () => Promise<void>;
    killSpy?: ReturnType<typeof vi.fn>;
    processNull?: boolean;
  }) {
    const id = opts?.id ?? 'browser';
    let connected = true;
    const disconnectListeners: Array<() => void> = [];
    const closeSpy = vi.fn(async () => {
      connected = false;
      if (opts?.onClose) {
        await opts.onClose();
      }
    });
    const pageCloseSpy = vi.fn(async () => {
      if (opts?.onPageClose) {
        await opts.onPageClose();
      }
    });
    const contextCloseSpy = vi.fn(async () => {
      if (opts?.onContextClose) {
        await opts.onContextClose();
      }
    });
    const killSpy = opts?.killSpy ?? vi.fn();

    const browser: BrowserLike = {
      async newContext(): Promise<BrowserContextLike> {
        return {
          async newPage(): Promise<PageLike> {
            let lastJobId = 'unknown';
            return {
              async route() {
                return undefined;
              },
              async setContent(html) {
                lastJobId = extractJobId(html);
                if (opts?.onSetContent) {
                  await opts.onSetContent(html, lastJobId);
                }
              },
              async setViewportSize() {
                return undefined;
              },
              async $(selector): Promise<ElementHandleLike | null> {
                if (selector !== '#card-root') {
                  return null;
                }
                return {
                  async boundingBox() {
                    return { x: 0, y: 0, width: 960, height: 800 };
                  },
                  async screenshot() {
                    return Buffer.concat([PNG_SIGNATURE, Buffer.from(`${id}:${lastJobId}`)]);
                  },
                };
              },
              async screenshot() {
                return PNG_SIGNATURE;
              },
              close: pageCloseSpy,
            };
          },
          close: contextCloseSpy,
        };
      },
      isConnected: () => connected,
      on(event, listener) {
        if (event === 'disconnected') {
          disconnectListeners.push(listener);
        }
      },
      process: opts?.processNull
        ? () => null
        : () => ({
            kill: killSpy,
          }),
      close: closeSpy,
    };

    return {
      browser,
      closeSpy,
      pageCloseSpy,
      contextCloseSpy,
      killSpy,
      triggerDisconnect: () => {
        connected = false;
        for (const listener of disconnectListeners) {
          listener();
        }
      },
    };
  }

  it('preempts normal jobs with high-priority jobs (FIFO within high) and includes renderDailySummary', async () => {
    const executionOrder: string[] = [];
    const blocker = createDeferred<void>();

    const renderer = new PlaywrightCardRenderer({
      idleTimeoutMs: 5_000,
      launchBrowser: async () =>
        createSimpleBrowser({
          onSetContent: async (_html, jobId) => {
            executionOrder.push(jobId);
            if (jobId === 'BLOCKER') {
              await blocker.promise;
            }
          },
        }).browser,
    });
    renderersToClose.push(renderer);

    const pBlocker = renderer.render(makeTaggedVm('BLOCKER'), {
      priority: 'normal',
      channelId: 'ch1',
    });
    await delay(5);

    const pN1 = renderer.render(makeTaggedVm('N1'), { priority: 'normal', channelId: 'ch1' });
    const pN2 = renderer.render(makeTaggedVm('N2'), { priority: 'normal', channelId: 'ch2' });
    const pH1 = renderer.render(makeTaggedVm('H1'), { priority: 'high', channelId: 'ch3' });
    const pH2 = renderer.renderDailySummary(makeTaggedDailyVm('H2'), {
      priority: 'high',
      channelId: 'ch4',
    });

    blocker.resolve();
    await Promise.all([pBlocker, pN1, pN2, pH1, pH2]);

    expect(executionOrder).toEqual(['BLOCKER', 'H1', 'H2', 'N1', 'N2']);
  });

  it('schedules normal-priority jobs Round-Robin per channelId (chA×3 + chB×2 + chC×1 -> A, B, C, A, B, A)', async () => {
    const executionOrder: string[] = [];
    const blocker = createDeferred<void>();
    const midHighGate = createDeferred<void>();
    let highEnqueued = false;

    const renderer = new PlaywrightCardRenderer({
      idleTimeoutMs: 5_000,
      launchBrowser: async () =>
        createSimpleBrowser({
          onSetContent: async (_html, jobId) => {
            executionOrder.push(jobId);
            if (jobId === 'BLOCKER') {
              await blocker.promise;
            }
            if (jobId === 'A1' && !highEnqueued) {
              highEnqueued = true;
              await midHighGate.promise;
            }
          },
        }).browser,
    });
    renderersToClose.push(renderer);

    const pBlocker = renderer.render(makeTaggedVm('BLOCKER'), { channelId: 'init' });
    await delay(5);

    const queued = [
      renderer.render(makeTaggedVm('A1'), { channelId: 'chA' }),
      renderer.render(makeTaggedVm('A2'), { channelId: 'chA' }),
      renderer.render(makeTaggedVm('A3'), { channelId: 'chA' }),
      renderer.render(makeTaggedVm('B1'), { channelId: 'chB' }),
      renderer.render(makeTaggedVm('B2'), { channelId: 'chB' }),
      renderer.render(makeTaggedVm('C1'), { channelId: 'chC' }),
    ];

    blocker.resolve();
    await delay(5);

    // Enqueue a high-priority job while A1 is running; it should preempt B1 without breaking RR order
    const pHigh = renderer.render(makeTaggedVm('H1'), { priority: 'high', channelId: 'chZ' });
    midHighGate.resolve();

    await Promise.all([pBlocker, ...queued, pHigh]);

    expect(executionOrder).toEqual(['BLOCKER', 'A1', 'H1', 'B1', 'C1', 'A2', 'B2', 'A3']);
  });

  it('rejects immediately with RenderQueueFullError when waiting jobs reach maxQueueSize', async () => {
    const blocker = createDeferred<void>();
    const renderer = new PlaywrightCardRenderer({
      idleTimeoutMs: 5_000,
      maxQueueSize: 2,
      launchBrowser: async () =>
        createSimpleBrowser({
          onSetContent: async (_html, jobId) => {
            if (jobId === 'ACTIVE') {
              await blocker.promise;
            }
          },
        }).browser,
    });
    renderersToClose.push(renderer);

    const active = renderer.render(makeTaggedVm('ACTIVE'), { channelId: 'ch1' });
    await delay(5);

    const w1 = renderer.render(makeTaggedVm('W1'), { channelId: 'ch1' });
    const w2 = renderer.render(makeTaggedVm('W2'), { channelId: 'ch2' });

    await expect(
      renderer.render(makeTaggedVm('OVERFLOW'), { channelId: 'ch3' }),
    ).rejects.toThrow(RenderQueueFullError);

    blocker.resolve();
    await Promise.all([active, w1, w2]);

    // Queue accepts work again once slots drain
    const after = await renderer.render(makeTaggedVm('AFTER'), { channelId: 'ch1' });
    expect(after.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);

    // maxQueueSize: 0 permits 1 active job while rejecting any waiting job
    const zeroBlocker = createDeferred<void>();
    const zeroQueueRenderer = new PlaywrightCardRenderer({
      idleTimeoutMs: 5_000,
      maxQueueSize: 0,
      launchBrowser: async () =>
        createSimpleBrowser({
          onSetContent: async () => {
            await zeroBlocker.promise;
          },
        }).browser,
    });
    renderersToClose.push(zeroQueueRenderer);

    const zActive = zeroQueueRenderer.render(makeTaggedVm('Z1'));
    await expect(zeroQueueRenderer.render(makeTaggedVm('Z2'))).rejects.toBeInstanceOf(
      RenderQueueFullError,
    );
    zeroBlocker.resolve();
    await zActive;
  });

  it('closes only the timed-out browser before releasing the slot and prevents late cleanup from killing the next job browser', async () => {
    const timeline: string[] = [];
    const job1Hang = createDeferred<void>();
    const job2Gate = createDeferred<void>();
    let launchIdx = 0;
    const instances: ReturnType<typeof createSimpleBrowser>[] = [];

    const renderer = new PlaywrightCardRenderer({
      idleTimeoutMs: 5_000,
      renderTimeoutMs: 40,
      closeTimeoutMs: 200,
      launchBrowser: async () => {
        launchIdx += 1;
        const idx = launchIdx;
        timeline.push(`launch-${idx}`);
        const inst = createSimpleBrowser({
          id: `b${idx}`,
          onSetContent: async (_html, jobId) => {
            timeline.push(`start-${jobId}-b${idx}`);
            if (jobId === 'HANG1') {
              await job1Hang.promise;
            } else if (jobId === 'JOB2') {
              await job2Gate.promise;
            }
          },
          onClose: async () => {
            await delay(20);
            timeline.push(`closed-b${idx}`);
          },
        });
        instances.push(inst);
        return inst.browser;
      },
    });
    renderersToClose.push(renderer);

    const p1 = renderer.render(makeTaggedVm('HANG1'), { channelId: 'ch1' });
    const p2 = renderer.render(makeTaggedVm('JOB2'), { channelId: 'ch2' });

    await expect(p1).rejects.toBeInstanceOf(RenderTimeoutError);

    // Give Job 2 time to launch and enter setContent
    await delay(15);

    // Job 1's browser MUST have finished closing BEFORE Job 2 launched
    expect(timeline.indexOf('closed-b1')).toBeGreaterThan(-1);
    expect(timeline.indexOf('launch-2')).toBeGreaterThan(timeline.indexOf('closed-b1'));
    expect(instances[0]!.closeSpy).toHaveBeenCalledTimes(1);
    expect(instances[1]!.closeSpy).toHaveBeenCalledTimes(0);

    // Simulate Job 1's abandoned setContent failing late AND browser1 emitting late disconnect
    job1Hang.reject(new Error('Late target crashed after timeout'));
    instances[0]!.triggerDisconnect();
    await delay(15);

    // Job 2's browser MUST remain untouched
    expect(instances[1]!.closeSpy).toHaveBeenCalledTimes(0);

    job2Gate.resolve();
    const buf2 = await p2;
    expect(buf2.toString()).toContain('b2:JOB2');

    // Job 3 should reuse browser2 without relaunching
    const buf3 = await renderer.render(makeTaggedVm('JOB3'), { channelId: 'ch3' });
    expect(buf3.toString()).toContain('b2:JOB3');
    expect(launchIdx).toBe(2);
  });

  it('kills a late-resolving orphan browser when launchBrowser() times out', async () => {
    const orphanLaunch = createDeferred<BrowserLike>();
    const orphanInst = createSimpleBrowser({ id: 'orphan' });
    const healthyInst = createSimpleBrowser({ id: 'healthy' });
    let launchCount = 0;

    const renderer = new PlaywrightCardRenderer({
      idleTimeoutMs: 5_000,
      renderTimeoutMs: 40,
      closeTimeoutMs: 200,
      launchBrowser: () => {
        launchCount += 1;
        if (launchCount === 1) {
          return orphanLaunch.promise;
        }
        return Promise.resolve(healthyInst.browser);
      },
    });
    renderersToClose.push(renderer);

    const p1 = renderer.render(makeTaggedVm('SLOW_LAUNCH'));
    await expect(p1).rejects.toBeInstanceOf(RenderTimeoutError);

    // Second job launches a fresh healthy browser and succeeds
    const buf2 = await renderer.render(makeTaggedVm('OK2'));
    expect(buf2.toString()).toContain('healthy:OK2');
    expect(orphanInst.closeSpy).toHaveBeenCalledTimes(0);
    expect(healthyInst.closeSpy).toHaveBeenCalledTimes(0);

    // Orphan finally resolves after timeout while healthy browser is active
    orphanLaunch.resolve(orphanInst.browser);
    await delay(20);

    expect(orphanInst.closeSpy).toHaveBeenCalledTimes(1);
    expect(healthyInst.closeSpy).toHaveBeenCalledTimes(0);

    // Subsequent render still reuses healthy browser
    const buf3 = await renderer.render(makeTaggedVm('OK3'));
    expect(buf3.toString()).toContain('healthy:OK3');
    expect(launchCount).toBe(2);
  });

  it('does not trigger unhandled rejection if a timed-out launchBrowser() rejects late', async () => {
    const failingLaunch = createDeferred<BrowserLike>();
    const renderer = new PlaywrightCardRenderer({
      idleTimeoutMs: 5_000,
      renderTimeoutMs: 30,
      launchBrowser: () => failingLaunch.promise,
    });
    renderersToClose.push(renderer);

    await expect(renderer.render(makeTaggedVm('LATE_FAIL'))).rejects.toBeInstanceOf(
      RenderTimeoutError,
    );
    failingLaunch.reject(new Error('Chromium exited unexpectedly'));
    await delay(15);
  });

  it('degrades hung browser.close() (and hung page/context close) to process().kill("SIGKILL") after closeTimeoutMs', async () => {
    const killSpy = vi.fn(() => {
      throw new Error('ESRCH');
    });
    const hungClose = createDeferred<void>();
    const hungPageClose = createDeferred<void>();
    const hungContextClose = createDeferred<void>();
    const hungRender = createDeferred<void>();
    let launchCount = 0;

    const renderer = new PlaywrightCardRenderer({
      idleTimeoutMs: 5_000,
      renderTimeoutMs: 35,
      closeTimeoutMs: 40,
      launchBrowser: async () => {
        launchCount += 1;
        if (launchCount === 1) {
          return createSimpleBrowser({
            id: 'hung',
            killSpy,
            onSetContent: () => hungRender.promise,
            onClose: () => hungClose.promise,
            onPageClose: () => hungPageClose.promise,
            onContextClose: () => hungContextClose.promise,
          }).browser;
        }
        return createSimpleBrowser({ id: 'fresh', processNull: true }).browser;
      },
    });
    renderersToClose.push(renderer);

    const startedAt = Date.now();
    await expect(renderer.render(makeTaggedVm('STUCK'))).rejects.toBeInstanceOf(
      RenderTimeoutError,
    );
    const elapsedMs = Date.now() - startedAt;

    expect(killSpy).toHaveBeenCalledTimes(1);
    expect(killSpy).toHaveBeenCalledWith('SIGKILL');
    // Should finish quickly after renderTimeoutMs + closeTimeoutMs rather than hanging
    expect(elapsedMs).toBeLessThan(1_000);

    // Queue is completely unblocked and relaunches a fresh browser
    const recovered = await renderer.render(makeTaggedVm('RECOVERED'));
    expect(recovered.toString()).toContain('fresh:RECOVERED');
    expect(launchCount).toBe(2);

    // Resolve lingering deferreds so nothing leaks
    hungRender.resolve();
    hungClose.resolve();
    hungPageClose.resolve();
    hungContextClose.resolve();
  });

  it('recycles browser after maxRendersBeforeRecycle successful renders and supports 0 to disable', async () => {
    let launchCount = 0;
    const closedBrowsers: number[] = [];

    const renderer = new PlaywrightCardRenderer({
      idleTimeoutMs: 5_000,
      maxRendersBeforeRecycle: 3,
      launchBrowser: async () => {
        launchCount += 1;
        const id = launchCount;
        return createSimpleBrowser({
          id: `b${id}`,
          onClose: async () => {
            closedBrowsers.push(id);
          },
        }).browser;
      },
    });
    renderersToClose.push(renderer);

    await renderer.render(makeTaggedVm('R1'));
    await renderer.render(makeTaggedVm('R2'));
    expect(launchCount).toBe(1);
    expect(closedBrowsers).toEqual([]);

    // 3rd render triggers proactive recycle before releasing slot
    await renderer.render(makeTaggedVm('R3'));
    expect(launchCount).toBe(1);
    expect(closedBrowsers).toEqual([1]);

    // 4th render transparently launches browser #2
    const buf4 = await renderer.render(makeTaggedVm('R4'));
    expect(buf4.toString()).toContain('b2:R4');
    expect(launchCount).toBe(2);
    expect(closedBrowsers).toEqual([1]);

    // maxRendersBeforeRecycle: 0 disables recycling completely
    let noRecycleLaunches = 0;
    let noRecycleCloses = 0;
    const noRecycleRenderer = new PlaywrightCardRenderer({
      idleTimeoutMs: 5_000,
      maxRendersBeforeRecycle: 0,
      launchBrowser: async () => {
        noRecycleLaunches += 1;
        return createSimpleBrowser({
          onClose: async () => {
            noRecycleCloses += 1;
          },
        }).browser;
      },
    });
    renderersToClose.push(noRecycleRenderer);

    for (let i = 1; i <= 5; i += 1) {
      await noRecycleRenderer.render(makeTaggedVm(`NR${i}`));
    }
    expect(noRecycleLaunches).toBe(1);
    expect(noRecycleCloses).toBe(0);
  });

  it('rejects queued not-yet-started jobs with RendererClosedError on close(), waits for in-flight job, and rejects new calls', async () => {
    const inFlight = createDeferred<void>();
    let browserCloseCount = 0;

    const renderer = new PlaywrightCardRenderer({
      idleTimeoutMs: 5_000,
      launchBrowser: async () =>
        createSimpleBrowser({
          id: 'main',
          onSetContent: async (_html, jobId) => {
            if (jobId === 'INFLIGHT') {
              await inFlight.promise;
            }
          },
          onClose: async () => {
            browserCloseCount += 1;
          },
        }).browser,
    });

    const pInFlight = renderer.render(makeTaggedVm('INFLIGHT'), { channelId: 'ch1' });
    await delay(5);

    const pQueuedHigh = renderer.render(makeTaggedVm('QH'), { priority: 'high', channelId: 'ch2' });
    const pQueuedNormalA = renderer.render(makeTaggedVm('QNA'), { channelId: 'chA' });
    const pQueuedNormalB = renderer.renderDailySummary(makeTaggedDailyVm('QNB'), {
      channelId: 'chB',
    });

    const closePromise = renderer.close();

    // Queued jobs fail immediately while in-flight job is still blocked
    await expect(pQueuedHigh).rejects.toBeInstanceOf(RendererClosedError);
    await expect(pQueuedNormalA).rejects.toBeInstanceOf(RendererClosedError);
    await expect(pQueuedNormalB).rejects.toBeInstanceOf(RendererClosedError);

    // Subsequent calls after close() reject immediately
    await expect(renderer.render(makeTaggedVm('AFTER1'))).rejects.toBeInstanceOf(
      RendererClosedError,
    );
    await expect(
      renderer.renderDailySummary(makeTaggedDailyVm('AFTER2')),
    ).rejects.toBeInstanceOf(RendererClosedError);

    // Browser is NOT closed while the in-flight job is still running
    expect(browserCloseCount).toBe(0);

    inFlight.resolve();
    const buf = await pInFlight;
    await closePromise;
    await renderer.close(); // idempotent

    expect(buf.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
    expect(buf.toString()).toContain('main:INFLIGHT');
    expect(browserCloseCount).toBe(1);
  });

  it('serializes a new render() arriving while idle auto-close is still closing the previous browser', async () => {
    const idleCloseGate = createDeferred<void>();
    const timeline: string[] = [];
    let launchCount = 0;

    const renderer = new PlaywrightCardRenderer({
      idleTimeoutMs: 30,
      closeTimeoutMs: 500,
      launchBrowser: async () => {
        launchCount += 1;
        const idx = launchCount;
        timeline.push(`launch-${idx}`);
        return createSimpleBrowser({
          id: `b${idx}`,
          onClose: async () => {
            timeline.push(`closing-${idx}`);
            if (idx === 1) {
              await idleCloseGate.promise;
            }
            timeline.push(`closed-${idx}`);
          },
        }).browser;
      },
    });
    renderersToClose.push(renderer);

    await renderer.render(makeTaggedVm('FIRST'));
    await delay(50);

    expect(timeline).toEqual(['launch-1', 'closing-1']);

    const pSecond = renderer.render(makeTaggedVm('SECOND'));
    await delay(10);
    // Must not launch browser #2 while browser #1 is still closing
    expect(launchCount).toBe(1);

    idleCloseGate.resolve();
    const buf2 = await pSecond;
    expect(buf2.toString()).toContain('b2:SECOND');
    expect(timeline).toEqual(['launch-1', 'closing-1', 'closed-1', 'launch-2']);
  });
});

describe('PlaywrightCardRenderer (Phase 5 4C 8G concurrency & AssetUrlCache, RF-9)', () => {
  const renderersToClose: PlaywrightCardRenderer[] = [];

  afterEach(async () => {
    while (renderersToClose.length > 0) {
      await renderersToClose.pop()!.close();
    }
  });

  function createDeferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function extractJobId(html: string): string {
    const match = html.match(/JOB_TAG:([A-Za-z0-9_-]+)/);
    return match?.[1] ?? 'unknown';
  }

  function makeTaggedVm(tag: string): MatchReportViewModel {
    return makeViewModel({ matchId: `JOB_TAG:${tag}` });
  }

  function createConcurrentBrowser(opts?: {
    id?: string;
    onSetContent?: (html: string, jobId: string, browserId: string) => Promise<void> | void;
    onContextClose?: (jobId: string) => Promise<void> | void;
    onClose?: () => Promise<void>;
    killSpy?: ReturnType<typeof vi.fn>;
  }) {
    const id = opts?.id ?? 'b';
    let connected = true;
    const disconnectListeners: Array<() => void> = [];
    const closeSpy = vi.fn(async () => {
      connected = false;
      for (const listener of disconnectListeners) {
        listener();
      }
      await opts?.onClose?.();
    });
    const pageCloseSpy = vi.fn(async () => undefined);
    const contextCloseSpy = vi.fn(async () => undefined);
    const killSpy = opts?.killSpy ?? vi.fn();

    const browser: BrowserLike = {
      async newContext(): Promise<BrowserContextLike> {
        let lastJobId = 'unknown';
        return {
          async newPage(): Promise<PageLike> {
            return {
              async route() {
                return undefined;
              },
              async setContent(html) {
                lastJobId = extractJobId(html);
                await opts?.onSetContent?.(html, lastJobId, id);
              },
              async setViewportSize() {
                return undefined;
              },
              async $(selector): Promise<ElementHandleLike | null> {
                if (selector !== '#card-root') {
                  return null;
                }
                return {
                  async boundingBox() {
                    return { x: 0, y: 0, width: 960, height: 800 };
                  },
                  async screenshot() {
                    return Buffer.concat([PNG_SIGNATURE, Buffer.from(`${id}:${lastJobId}`)]);
                  },
                };
              },
              async screenshot() {
                return PNG_SIGNATURE;
              },
              close: pageCloseSpy,
            };
          },
          async close() {
            contextCloseSpy();
            await opts?.onContextClose?.(lastJobId);
          },
        };
      },
      isConnected: () => connected,
      on(event, listener) {
        if (event === 'disconnected') {
          disconnectListeners.push(listener);
        }
      },
      process: () => ({ kill: killSpy }),
      close: closeSpy,
    };

    return {
      browser,
      closeSpy,
      pageCloseSpy,
      contextCloseSpy,
      killSpy,
      triggerDisconnect: () => {
        connected = false;
        for (const listener of disconnectListeners) {
          listener();
        }
      },
    };
  }

  it('validates concurrency range (1..4)', () => {
    expect(() => new PlaywrightCardRenderer({ concurrency: 0 })).toThrow(RangeError);
    expect(() => new PlaywrightCardRenderer({ concurrency: 5 })).toThrow(RangeError);
  });

  it('shares a single cold-start browserLaunchPromise across 2 concurrent slots and does not kill it when slot 1 times out while slot 2 is still waiting', async () => {
    const launchGate = createDeferred<BrowserLike>();
    const inst = createConcurrentBrowser({ id: 'shared' });
    let launchCalls = 0;

    const renderer = new PlaywrightCardRenderer({
      concurrency: 2,
      idleTimeoutMs: 5_000,
      renderTimeoutMs: 45,
      launchBrowser: () => {
        launchCalls += 1;
        return launchGate.promise;
      },
    });
    renderersToClose.push(renderer);

    const p1 = renderer.render(makeTaggedVm('SLOW1'), { channelId: 'ch1' });
    await delay(20);
    // Slot 2 joins while slot 1 is still awaiting launchGate (and slot 2 has fresh 45ms timeout)
    const p2 = renderer.render(makeTaggedVm('OK2'), { channelId: 'ch2' });

    await expect(p1).rejects.toBeInstanceOf(RenderTimeoutError);
    // Resolve launch after slot 1 timed out but BEFORE slot 2 times out
    launchGate.resolve(inst.browser);

    const buf2 = await p2;
    expect(buf2.toString()).toContain('shared:OK2');
    expect(launchCalls).toBe(1);
    expect(inst.closeSpy).toHaveBeenCalledTimes(0);

    const metrics = renderer.getMetrics();
    expect(metrics.browserAlive).toBe(true);
    expect(metrics.concurrency).toBe(2);
    expect(metrics.timeoutCount24h).toBe(1);
  });

  it('closes late-resolving orphan when all concurrent cold-start waiters time out', async () => {
    const orphanLaunch = createDeferred<BrowserLike>();
    const orphanInst = createConcurrentBrowser({ id: 'orphan' });
    const healthyInst = createConcurrentBrowser({ id: 'healthy' });
    let launchCalls = 0;

    const renderer = new PlaywrightCardRenderer({
      concurrency: 2,
      idleTimeoutMs: 5_000,
      renderTimeoutMs: 35,
      launchBrowser: () => {
        launchCalls += 1;
        return launchCalls === 1 ? orphanLaunch.promise : Promise.resolve(healthyInst.browser);
      },
    });
    renderersToClose.push(renderer);

    const p1 = renderer.render(makeTaggedVm('T1'), { channelId: 'ch1' });
    const p2 = renderer.render(makeTaggedVm('T2'), { channelId: 'ch2' });

    await expect(p1).rejects.toBeInstanceOf(RenderTimeoutError);
    await expect(p2).rejects.toBeInstanceOf(RenderTimeoutError);

    // Next render launches healthy browser #2
    const buf = await renderer.render(makeTaggedVm('OK'), { channelId: 'ch3' });
    expect(buf.toString()).toContain('healthy:OK');

    // Late orphan resolves -> must be closed immediately without touching healthy browser
    orphanLaunch.resolve(orphanInst.browser);
    await delay(20);
    expect(orphanInst.closeSpy).toHaveBeenCalledTimes(1);
    expect(healthyInst.closeSpy).toHaveBeenCalledTimes(0);
  });

  it('drains activeRendersByBrowser before closing recycled browser so parallel slot is never cut off', async () => {
    let launchCount = 0;
    const closed: string[] = [];
    const slot2Gate = createDeferred<void>();
    const slot1Done = createDeferred<void>();
    let activeNow = 0;
    let maxActive = 0;

    const renderer = new PlaywrightCardRenderer({
      concurrency: 2,
      idleTimeoutMs: 5_000,
      maxRendersBeforeRecycle: 1,
      launchBrowser: async () => {
        launchCount += 1;
        const id = `b${launchCount}`;
        return createConcurrentBrowser({
          id,
          onSetContent: async (_html, jobId) => {
            activeNow += 1;
            maxActive = Math.max(maxActive, activeNow);
            try {
              if (jobId === 'J2') {
                await slot2Gate.promise;
              } else if (jobId === 'J3') {
                await slot1Done.promise;
              }
            } finally {
              activeNow -= 1;
            }
          },
          onClose: async () => {
            closed.push(id);
          },
        }).browser;
      },
    });
    renderersToClose.push(renderer);

    // Both J1 and J2 acquire b1 concurrently
    const p1 = renderer.render(makeTaggedVm('J1'), { channelId: 'ch1' });
    const p2 = renderer.render(makeTaggedVm('J2'), { channelId: 'ch2' });

    const buf1 = await p1;
    expect(buf1.toString()).toContain('b1:J1');
    // J1 reached maxRendersBeforeRecycle=1, detached b1, but MUST NOT close b1 while J2 is still running
    expect(closed).toEqual([]);

    // J3 arrives while J2 is still on b1 -> launches fresh b2 immediately
    const p3 = renderer.render(makeTaggedVm('J3'), { channelId: 'ch3' });
    await delay(15);
    expect(launchCount).toBe(2);
    expect(closed).toEqual([]);

    // Finish J2 -> b1 drains to 0 and closes cleanly!
    slot2Gate.resolve();
    const buf2 = await p2;
    expect(buf2.toString()).toContain('b1:J2');
    await delay(15);
    expect(closed).toEqual(['b1']);

    slot1Done.resolve();
    const buf3 = await p3;
    expect(buf3.toString()).toContain('b2:J3');
    expect(maxActive).toBe(2);
  });

  it('isolates non-crash single-page errors (closes only page/context, keeps browser alive, zero retry)', async () => {
    let launchCount = 0;
    let failAttempts = 0;
    const browserInst = createConcurrentBrowser({
      id: 'alive',
      onSetContent: async (_html, jobId) => {
        if (jobId === 'BAD_HTML') {
          failAttempts += 1;
          throw new Error('Rendered card HTML is missing #card-root element');
        }
        await delay(20);
      },
    });

    const renderer = new PlaywrightCardRenderer({
      concurrency: 2,
      idleTimeoutMs: 5_000,
      launchBrowser: async () => {
        launchCount += 1;
        return browserInst.browser;
      },
    });
    renderersToClose.push(renderer);

    const pBad = renderer.render(makeTaggedVm('BAD_HTML'), { channelId: 'ch1' });
    const pGood = renderer.render(makeTaggedVm('GOOD'), { channelId: 'ch2' });

    await expect(pBad).rejects.toThrow('missing #card-root');
    const goodBuf = await pGood;
    expect(goodBuf.toString()).toContain('alive:GOOD');
    expect(failAttempts).toBe(1);
    expect(launchCount).toBe(1);
    expect(browserInst.closeSpy).toHaveBeenCalledTimes(0);
    expect(browserInst.pageCloseSpy).toHaveBeenCalledTimes(2);
    expect(browserInst.contextCloseSpy).toHaveBeenCalledTimes(2);
  });

  it('isolates single-context timeout in dual-concurrency mode, escalates only when close hangs, and retries collateral victim once iff remaining budget > 0', async () => {
    // Subcase A: non-hung context close on timeout does NOT close shared browser
    const healthyGate = createDeferred<void>();
    const hangGate = createDeferred<void>();
    const sharedInst = createConcurrentBrowser({
      id: 'sharedA',
      onSetContent: async (_html, jobId) => {
        if (jobId === 'TIMEOUT_A') {
          await hangGate.promise;
        } else if (jobId === 'OK_B') {
          await healthyGate.promise;
        }
      },
    });
    const rA = new PlaywrightCardRenderer({
      concurrency: 2,
      idleTimeoutMs: 5_000,
      renderTimeoutMs: 40,
      closeTimeoutMs: 100,
      launchBrowser: async () => sharedInst.browser,
    });
    renderersToClose.push(rA);

    const pTimeoutA = rA.render(makeTaggedVm('TIMEOUT_A'), { channelId: 'ch1' });
    const pOkB = rA.render(makeTaggedVm('OK_B'), { channelId: 'ch2' });
    await expect(pTimeoutA).rejects.toBeInstanceOf(RenderTimeoutError);
    expect(sharedInst.closeSpy).toHaveBeenCalledTimes(0);
    healthyGate.resolve();
    expect((await pOkB).toString()).toContain('sharedA:OK_B');
    hangGate.resolve();

    // Subcase B: hung context close escalates to browser close; parallel victim retries ONCE and succeeds
    const victimEntered = createDeferred<void>();
    const hungCtxClose = createDeferred<void>();
    let launches = 0;
    let victimAttempts = 0;
    const victimFailOnce = createDeferred<void>();

    const rB = new PlaywrightCardRenderer({
      concurrency: 2,
      idleTimeoutMs: 5_000,
      renderTimeoutMs: 120,
      closeTimeoutMs: 30,
      launchBrowser: async () => {
        launches += 1;
        const id = `b${launches}`;
        return createConcurrentBrowser({
          id,
          onSetContent: async (_html, jobId) => {
            if (jobId === 'STUCK_A') {
              await createDeferred<void>().promise;
            }
            if (jobId === 'VICTIM_B') {
              victimAttempts += 1;
              if (victimAttempts === 1) {
                victimEntered.resolve();
                await victimFailOnce.promise;
                throw new Error('Target page, context or browser has been closed');
              }
            }
          },
          onContextClose: async (jobId) => {
            if (jobId === 'STUCK_A') {
              await hungCtxClose.promise;
            }
          },
          onClose: async () => {
            if (id === 'b1') {
              victimFailOnce.resolve();
            }
          },
        }).browser;
      },
    });
    renderersToClose.push(rB);

    const pStuck = rB.render(makeTaggedVm('STUCK_A'), { channelId: 'ch1' });
    await delay(80);
    // VICTIM_B starts with a fresh 120ms budget right before STUCK_A times out at 120ms
    const pVictim = rB.render(makeTaggedVm('VICTIM_B'), { channelId: 'ch2' });
    await victimEntered.promise;

    await expect(pStuck).rejects.toBeInstanceOf(RenderTimeoutError);
    const victimBuf = await pVictim;
    expect(victimBuf.toString()).toContain('b2:VICTIM_B');
    expect(victimAttempts).toBe(2);
    hungCtxClose.resolve();

    // Subcase C: collateral disconnect does NOT retry when remaining timeout budget <= 0
    let now = 10_000;
    let budgetAttempts = 0;
    const rC = new PlaywrightCardRenderer({
      concurrency: 2,
      idleTimeoutMs: 5_000,
      renderTimeoutMs: 50,
      nowMs: () => now,
      launchBrowser: async () =>
        createConcurrentBrowser({
          id: 'bc',
          onSetContent: async () => {
            budgetAttempts += 1;
            now += 60; // exhaust timeout budget
            throw new Error('Target page, context or browser has been closed');
          },
        }).browser,
    });
    renderersToClose.push(rC);

    await expect(rC.render(makeTaggedVm('EXHAUSTED'))).rejects.toThrow(/closed/i);
    expect(budgetAttempts).toBe(1);
  });

  it('schedules highQueue Round-Robin per channelId and enforces per-channel caps (4 high, 8 total)', async () => {
    const executionOrder: string[] = [];
    const blocker = createDeferred<void>();

    const renderer = new PlaywrightCardRenderer({
      concurrency: 1,
      idleTimeoutMs: 5_000,
      maxQueueSize: 50,
      maxPerChannelHighQueue: 4,
      maxPerChannelTotalQueue: 8,
      launchBrowser: async () =>
        createConcurrentBrowser({
          onSetContent: async (_html, jobId) => {
            executionOrder.push(jobId);
            if (jobId === 'BLOCKER') {
              await blocker.promise;
            }
          },
        }).browser,
    });
    renderersToClose.push(renderer);

    const pBlocker = renderer.render(makeTaggedVm('BLOCKER'), { channelId: 'init' });
    await delay(5);

    const jobs = [
      renderer.render(makeTaggedVm('AH1'), { priority: 'high', channelId: 'chA' }),
      renderer.render(makeTaggedVm('AH2'), { priority: 'high', channelId: 'chA' }),
      renderer.render(makeTaggedVm('AH3'), { priority: 'high', channelId: 'chA' }),
      renderer.render(makeTaggedVm('AH4'), { priority: 'high', channelId: 'chA' }),
    ];

    // 5th high job from chA rejected immediately (cap = 4)
    await expect(
      renderer.render(makeTaggedVm('AH5'), { priority: 'high', channelId: 'chA' }),
    ).rejects.toBeInstanceOf(RenderQueueFullError);

    // chA can still queue 4 normal jobs up to total cap = 8
    jobs.push(
      renderer.render(makeTaggedVm('AN1'), { priority: 'normal', channelId: 'chA' }),
      renderer.render(makeTaggedVm('AN2'), { priority: 'normal', channelId: 'chA' }),
      renderer.render(makeTaggedVm('AN3'), { priority: 'normal', channelId: 'chA' }),
      renderer.render(makeTaggedVm('AN4'), { priority: 'normal', channelId: 'chA' }),
    );

    // 9th total job from chA rejected immediately (cap = 8)
    await expect(
      renderer.render(makeTaggedVm('AN5'), { priority: 'normal', channelId: 'chA' }),
    ).rejects.toBeInstanceOf(RenderQueueFullError);

    // chB is unaffected by chA flood
    jobs.push(
      renderer.render(makeTaggedVm('BH1'), { priority: 'high', channelId: 'chB' }),
      renderer.render(makeTaggedVm('BH2'), { priority: 'high', channelId: 'chB' }),
    );

    expect(renderer.getMetrics().highQueueDepth).toBe(6);
    expect(renderer.getMetrics().normalQueueDepth).toBe(4);
    expect(renderer.getMetrics().activeRenders).toBe(1);

    blocker.resolve();
    await Promise.all([pBlocker, ...jobs]);

    // highQueue executes Round-Robin: chA, chB, chA, chB, chA, chA before normal jobs
    expect(executionOrder).toEqual([
      'BLOCKER',
      'AH1',
      'BH1',
      'AH2',
      'BH2',
      'AH3',
      'AH4',
      'AN1',
      'AN2',
      'AN3',
      'AN4',
    ]);

    const finalMetrics = renderer.getMetrics();
    expect(finalMetrics.activeRenders).toBe(0);
    expect(finalMetrics.highQueueDepth).toBe(0);
    expect(finalMetrics.normalQueueDepth).toBe(0);
    expect(finalMetrics.avgRenderMs).not.toBeNull();
  });

  it('waits for all concurrent activeWorkerPromises on close() and delays idle close until activeRenders === 0 && waitingCount === 0', async () => {
    const g1 = createDeferred<void>();
    const g2 = createDeferred<void>();
    let browserClosed = 0;

    const renderer = new PlaywrightCardRenderer({
      concurrency: 2,
      idleTimeoutMs: 30,
      launchBrowser: async () =>
        createConcurrentBrowser({
          onSetContent: async (_html, jobId) => {
            if (jobId === 'S1') {
              await g1.promise;
            } else if (jobId === 'S2') {
              await g2.promise;
            }
          },
          onClose: async () => {
            browserClosed += 1;
          },
        }).browser,
    });

    const p1 = renderer.render(makeTaggedVm('S1'), { channelId: 'ch1' });
    const p2 = renderer.render(makeTaggedVm('S2'), { channelId: 'ch2' });
    await delay(10);

    // Finish S1 only; S2 is still running -> idle timer must NOT close browser
    g1.resolve();
    await p1;
    await delay(60);
    expect(browserClosed).toBe(0);

    const closePromise = renderer.close();
    await delay(10);
    // Browser must stay open until S2 finishes too
    expect(browserClosed).toBe(0);

    g2.resolve();
    await p2;
    await closePromise;
    expect(browserClosed).toBe(1);
  });

  it('AssetUrlCache supports TTL expiry, LRU eviction, Single-Flight getOrUpload without caching errors, and clear/delete invalidation', async () => {
    const { AssetUrlCache } = await import('../../src/render/asset-url-cache.js');

    let now = 1_000;
    const cache = new AssetUrlCache({ ttlMs: 100, maxEntries: 2, nowMs: () => now });

    // Single-Flight dedupe
    const gate = createDeferred<string>();
    const loader = vi.fn(() => gate.promise);
    const [u1, u2] = await Promise.all([
      cache.getOrUpload('k1', loader),
      cache.getOrUpload('k1', loader),
    ].map((p) => {
      gate.resolve('https://img.kookapp.cn/assets/k1.png');
      return p;
    }));
    expect(u1).toBe('https://img.kookapp.cn/assets/k1.png');
    expect(u2).toBe('https://img.kookapp.cn/assets/k1.png');
    expect(loader).toHaveBeenCalledTimes(1);

    // Cached hit skips loader
    expect(await cache.getOrUpload('k1', vi.fn(async () => 'other'))).toBe(
      'https://img.kookapp.cn/assets/k1.png',
    );

    // Errors are NOT cached and next call retries
    const flakyLoader = vi
      .fn()
      .mockRejectedValueOnce(new Error('upload failed'))
      .mockResolvedValueOnce('https://img.kookapp.cn/assets/k2.png');
    await expect(cache.getOrUpload('k2', flakyLoader)).rejects.toThrow('upload failed');
    expect(cache.get('k2')).toBeNull();
    expect(await cache.getOrUpload('k2', flakyLoader)).toBe('https://img.kookapp.cn/assets/k2.png');

    // LRU eviction (touch k1 so k2 is oldest, inserting k3 evicts k2)
    expect(cache.get('k1')).toBe('https://img.kookapp.cn/assets/k1.png');
    cache.set('k3', 'https://img.kookapp.cn/assets/k3.png');
    expect(cache.size()).toBe(2);
    expect(cache.get('k2')).toBeNull();
    expect(cache.get('k1')).toBe('https://img.kookapp.cn/assets/k1.png');
    expect(cache.get('k3')).toBe('https://img.kookapp.cn/assets/k3.png');

    // TTL expiry
    now += 101;
    expect(cache.get('k1')).toBeNull();
    expect(cache.size()).toBe(0);

    // clear() prevents late in-flight loader from repopulating stale entry
    const lateGate = createDeferred<string>();
    const latePromise = cache.getOrUpload('k4', () => lateGate.promise);
    cache.clear();
    lateGate.resolve('https://img.kookapp.cn/assets/stale.png');
    await latePromise;
    expect(cache.get('k4')).toBeNull();

    // delete() removes entry and invalidates in-flight writeback
    const delGate = createDeferred<string>();
    const delPromise = cache.getOrUpload('k5', () => delGate.promise);
    cache.delete('k5');
    delGate.resolve('https://img.kookapp.cn/assets/deleted.png');
    await delPromise;
    expect(cache.get('k5')).toBeNull();
  });
});

const chromiumBinaryPath = detectAvailableChromiumPath();
const describeRealChromium =
  chromiumBinaryPath && existsSync(chromiumBinaryPath) ? describe : describe.skip;

describeRealChromium('PlaywrightCardRenderer (real Chromium PNG smoke test)', () => {
  it('renders valid 1920px-wide PNG with auto-sized height and handles super-long nicknames without breaking width', async () => {
    const renderer = new PlaywrightCardRenderer({ idleTimeoutMs: 10_000 });
    try {
      const vm = makeViewModel({
        members: [
          makeMember({
            pubgName: 'SuperUltraExtremelyLongPlayerNicknameThatMustTruncateGracefully_2026_PUBG',
            displayName: '这是一个非常非常长的自定义好友备注名称用来测试省略号截断',
          }),
          makeMember({
            accountId: 'account.bravo',
            pubgName: 'BravoMedic',
            displayName: '老王',
            isMvp: false,
            kills: 3,
            damageDealt: 412,
            revives: 2,
          }),
          makeMember({
            accountId: 'account.charlie',
            pubgName: 'CharlieScout',
            displayName: '小陈',
            isMvp: false,
            kills: 2,
            damageDealt: 295,
            revives: 1,
          }),
          makeMember({
            accountId: 'account.random',
            pubgName: 'RandomSquadMate_8848',
            displayName: undefined,
            isTracked: false,
            isMvp: false,
            kills: 1,
            damageDealt: 142,
            revives: 0,
            headshotKills: 0,
            longestKill: 0,
          }),
        ],
      });

      const pngBuffer = await renderer.render(vm);

      // Verify PNG magic signature (89 50 4E 47 0D 0A 1A 0A)
      expect(pngBuffer.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
      expect(pngBuffer.length).toBeGreaterThan(10_000);

      // Verify PNG IHDR physical dimensions (bytes 16..20 width, 20..24 height)
      const fullWidth = pngBuffer.readUInt32BE(16);
      const fullHeight = pngBuffer.readUInt32BE(20);
      expect(fullWidth).toBe(1920);
      expect(fullHeight).toBeGreaterThan(1600);

      // Render a compact card (no highlights, no advices, single member) reusing the same browser
      const compactBuffer = await renderer.render(
        makeViewModel({
          rank: 15,
          members: [makeMember({ headshotKills: 0, longestKill: 0 })],
          highlights: [],
          advices: [],
          telemetryDegraded: true,
        }),
      );
      expect(compactBuffer.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
      const compactWidth = compactBuffer.readUInt32BE(16);
      const compactHeight = compactBuffer.readUInt32BE(20);
      expect(compactWidth).toBe(1920);
      expect(compactHeight).toBeGreaterThan(300);
      expect(compactHeight).toBeLessThan(fullHeight);

      // Render a Daily Battle Summary ("今日战况") card reusing the same Chromium instance
      const dailyBuf = await renderer.renderDailySummary(makeDailyViewModel());
      expect(dailyBuf.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
      expect(dailyBuf.readUInt32BE(16)).toBe(1920);
      expect(dailyBuf.readUInt32BE(20)).toBeGreaterThan(800);
    } finally {
      await renderer.close();
    }
  }, 30_000);
});

function makeDailyViewModel(
  overrides: Partial<DailySummaryCardViewModel> = {},
): DailySummaryCardViewModel {
  return {
    gamingDate: '2026-12-15',
    sessionRangeText: '19:40 ~ 23:15',
    timezone: 'Asia/Shanghai',
    totalMatches: 3,
    totalWins: 1,
    squadTotalKills: 18,
    squadTotalDamage: 2950,
    anyTelemetryDegraded: false,
    matches: [
      {
        matchId: 'm-1',
        mapZh: '艾伦格',
        modeLabel: '四排 TPP',
        rank: 1,
        totalTeams: 26,
        won: true,
        startedAtMs: Date.parse('2026-12-15T11:40:00.000Z'),
        finishedAtMs: Date.parse('2026-12-15T12:08:00.000Z'),
        durationSec: 1680,
        squadKills: 11,
        squadDamage: 1650,
        telemetryDegraded: false,
      },
    ],
    players: [
      {
        accountId: 'acc-1',
        pubgName: 'AlphaSniper',
        displayName: '阿强',
        matchesPlayed: 3,
        wins: 1,
        top5Count: 2,
        avgRank: 4.3,
        bestRank: 1,
        totalKills: 11,
        totalAssists: 4,
        totalDeaths: 2,
        kda: 7.5,
        totalDbnos: 9,
        totalDamage: 1750,
        avgDamage: 583.3,
        totalRevives: 2,
        totalSurvivalTimeSec: 3600,
        avgSurvivalTimeSec: 1200,
        headshotKills: 4,
        longestKill: 245,
        totalHeals: 8,
        totalBoosts: 9,
        totalHealAmount: 320,
        totalThrowablePickups: 12,
        totalThrowablesUsed: 8,
        totalThrowableDamage: 190,
        totalThrowableKills: 1,
        totalFriendlyFireDamage: 0,
        earlyDeathCount: 0,
        bluezoneDeathCount: 0,
        selfKillCount: 0,
        telemetryMatchesCount: 3,
        telemetryDegradedMatchesCount: 0,
      },
    ],
    overallHeadline: '今日共战 3 局成功吃鸡 1 次，全队合力拿下 18 淘汰与 2950 总伤害。',
    reviews: [
      {
        accountId: 'acc-1',
        playerName: '阿强',
        tags: ['火力核心', '道具大师'],
        comment: '今日合计打出 1750 伤害（KDA 7.50），稳居全队火力中坚。',
      },
    ],
    ...overrides,
  };
}

describe('buildDailySummaryCardHtml', () => {
  it('renders offline 960px daily summary HTML with KDA, damage, healing, throwable pickups, throwable damage, and reviews', () => {
    const html = buildDailySummaryCardHtml(makeDailyViewModel());

    expect(html).toContain('data-card-type="daily-summary"');
    expect(html).toContain('theme-chicken');
    expect(html).toContain('今日战况');
    expect(html).toContain('2026-12-15');
    expect(html).toContain('19:40 ~ 23:15');
    expect(html).toContain('AlphaSniper');
    expect(html).toContain('7.50');
    expect(html).toContain('1750');
    expect(html).toContain('320<span class="unit"> HP</span>');
    expect(html).toContain('12<span class="unit"> 件</span>');
    expect(html).toContain('190');
    expect(html).toContain('火力核心');
    expect(html).toContain('道具大师');
    expect(html).not.toMatch(/https?:\/\//i);
    expect(html).not.toMatch(/<link\b/i);
    expect(html).not.toMatch(/<img\b/i);
    expect(html).not.toMatch(/@import\b/i);
  });

  it('handles zero-win theme, degraded telemetry fallback, omitted reviews, and HTML escaping', () => {
    const xss = '<script>alert("x")</script>';
    const html = buildDailySummaryCardHtml(
      makeDailyViewModel({
        totalWins: 0,
        anyTelemetryDegraded: true,
        overallHeadline: null,
        reviews: [],
        players: [
          {
            ...makeDailyViewModel().players[0],
            pubgName: xss,
            telemetryMatchesCount: 0,
            telemetryDegradedMatchesCount: 3,
          },
        ],
      }),
    );

    expect(html).toContain('theme-default');
    expect(html).toContain('遥测缺省');
    expect(html).toContain('部分对局遥测暂不可用');
    expect(html).not.toContain('data-section="reviews"');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
  });
});

function makeMonthlyPlayerForRenderer(
  idx: number,
  overrides: Partial<MonthlyPlayerAggregate> = {},
): MonthlyPlayerAggregate {
  return {
    accountId: `acc-${idx}`,
    pubgName: `Player_${idx}`,
    displayName: `队员${idx}`,
    matchesPlayed: 80,
    wins: 16,
    winRate: 20,
    totalKills: 180,
    totalAssists: 60,
    totalDeaths: 64,
    kda: 3.75,
    totalDamage: 24500 - idx * 1200,
    avgDamage: 306 - idx * 15,
    damageBarPct: Math.max(10, 100 - idx * 8),
    totalRevives: 18,
    compositeScore: 150 - idx * 5,
    isMvp: idx === 1,
    avgThrowablePickups: 5.2,
    avgThrowablesUsed: 3.1,
    throwableUseRatio: 0.6,
    avgSmokePickups: 2.1,
    avgEndgameThrowablesUsed: 1.4,
    avgMedPickups: 3.4,
    avgBoostPickups: 4.5,
    avgHeals: 3.0,
    avgBoosts: 4.1,
    avgHealAmount: 195,
    avgWeaponsAcquired: 4.2,
    lv3GearPickups: 22,
    killToDbnoRatio: 0.88,
    headshotRate: 0.24,
    longestKill: 268,
    earlyDeathRate: 0.08,
    avgNearestTeammateAtDeathM: 65,
    bluezoneDeathCount: 1,
    selfKillCount: 0,
    totalFriendlyFireDamage: 12,
    avgWalkDistance: 1450,
    avgRideDistance: 2800,
    nonGunKills: 8,
    nonGunDamage: 1420,
    enhancedStatsMatches: 80,
    ...overrides,
  };
}

function makeMonthlyCardViewModel(
  overrides: Partial<MonthlyReportCardViewModel> & { playerCount?: number } = {},
): MonthlyReportCardViewModel {
  const playerCount = overrides.playerCount ?? 4;
  const players = Array.from({ length: playerCount }, (_, idx) =>
    makeMonthlyPlayerForRenderer(idx + 1),
  );
  const calendarCells: MonthlyCalendarCell[] = Array.from({ length: 35 }, (_, idx) => {
    const day = (idx % 30) + 1;
    const inCurrentMonth = idx < 30;
    return {
      date: `2026-11-${String(day).padStart(2, '0')}`,
      dayOfMonth: day,
      inCurrentMonth,
      isFuture: false,
      matches: inCurrentMonth && idx % 2 === 0 ? 4 : 0,
      wins: inCurrentMonth && idx % 4 === 0 ? 1 : 0,
      kills: inCurrentMonth ? 20 : 0,
      damage: inCurrentMonth ? 3000 : 0,
      heatLevel: !inCurrentMonth ? 'out' : idx % 4 === 0 ? 'win1' : idx % 2 === 0 ? 'play' : 'rest',
    };
  });

  return {
    summary: {
      yearMonth: '2026-11',
      year: 2026,
      month: 11,
      periodStartDate: '2026-11-01',
      periodEndDate: '2026-11-30',
      isRealtime: false,
      channelName: '夜猫四排小队',
      timezone: 'Asia/Shanghai',
      totalMatches: 88,
      totalWins: 18,
      winRate: 20.5,
      totalKills: 589,
      totalDamage: 83150,
      activeDays: 22,
      restDays: 8,
      activePlayerCount: playerCount,
      enhancedStatsCoverage: 1,
      calendarCells,
      calendarWeeks: 5,
      radarCards: [
        {
          kind: 'peak',
          title: '本月巅峰之夜',
          headline: '11/14 3鸡/7局',
          subtitle: '胜率 42.9% · 全队 52 杀',
          accent: 'gold',
        },
        {
          kind: 'streak',
          title: '最长连鸡节奏',
          headline: '3 连鸡',
          subtitle: '11/06–11/08 火力全开',
          accent: 'cyan',
        },
        {
          kind: 'worst',
          title: '最惨坐牢夜',
          headline: '11/21 0鸡/5局',
          subtitle: '均排 #18 · 颗粒无收',
          accent: 'red',
        },
      ],
      players,
      nonGun: {
        throwable: {
          category: 'throwable',
          title: '道具战果',
          badge: '移动军火库',
          kills: 23,
          damage: 4280,
          chips: [
            { label: '破片手雷', value: 14 },
            { label: '燃烧瓶', value: 5 },
          ],
          defaultStory: '默认道具统计故事。',
        },
        melee: {
          category: 'melee',
          title: '冷兵器战果',
          badge: '中世纪战神',
          kills: 6,
          damage: 845,
          chips: [{ label: '平底锅', value: 3 }],
          defaultStory: '默认冷兵器统计故事。',
        },
        vehicle: {
          category: 'vehicle',
          title: '载具战果',
          badge: '艾伦格秋名山',
          kills: 9,
          damage: 1620,
          chips: [
            { label: '碾压撞杀', value: 6 },
            { label: '扫爆载具', value: 3 },
          ],
          defaultStory: '默认载具统计故事。',
        },
      },
      ...overrides.summary,
    },
    review: overrides.review ?? {
      playerReviews: players.map((p, idx) => ({
        accountId: p.accountId,
        roleTag: idx === 0 ? 'Carry位' : '突击',
        badge: idx === 0 ? '月度火力王' : '稳定先锋',
        loot: '主武器成型极快，烟雾弹储备充足。',
        fight: '中远距离拉枪稳定，补枪效率高。',
        advice: '继续保持决赛圈封烟节奏。',
      })),
      source: 'rules',
    },
    adviceMode: overrides.adviceMode ?? 'rules',
  };
}

describe('PlaywrightCardRenderer.renderMonthlySummary queue, timeout, and close', () => {
  const renderersToClose: PlaywrightCardRenderer[] = [];

  afterEach(async () => {
    while (renderersToClose.length > 0) {
      await renderersToClose.pop()!.close();
    }
  });

  function createDeferred<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function extractTag(html: string): string {
    const match = html.match(/JOB_TAG:([A-Za-z0-9_-]+)/);
    return match ? match[1]! : 'unknown';
  }

  function makeTaggedMonthlyVm(tag: string): MonthlyReportCardViewModel {
    return makeMonthlyCardViewModel({
      summary: {
        ...makeMonthlyCardViewModel().summary,
        channelName: `JOB_TAG:${tag}`,
      },
    });
  }

  function createMockBrowser(opts?: {
    id?: string;
    onSetContent?: (html: string, tag: string) => Promise<void> | void;
    onClose?: () => Promise<void>;
    killSpy?: ReturnType<typeof vi.fn>;
  }) {
    const id = opts?.id ?? 'mock';
    let connected = true;
    const closeSpy = vi.fn(async () => {
      connected = false;
      await opts?.onClose?.();
    });
    const killSpy = opts?.killSpy ?? vi.fn();
    const browser: BrowserLike = {
      async newContext(): Promise<BrowserContextLike> {
        return {
          async newPage(): Promise<PageLike> {
            let tag = 'unknown';
            return {
              async route() {
                return undefined;
              },
              async setContent(html) {
                tag = extractTag(html);
                await opts?.onSetContent?.(html, tag);
              },
              async setViewportSize() {
                return undefined;
              },
              async $(selector): Promise<ElementHandleLike | null> {
                if (selector !== '#card-root') {
                  return null;
                }
                return {
                  async boundingBox() {
                    return { x: 0, y: 0, width: 960, height: 1400 };
                  },
                  async screenshot() {
                    return Buffer.concat([PNG_SIGNATURE, Buffer.from(`${id}:${tag}`)]);
                  },
                };
              },
              async screenshot() {
                return PNG_SIGNATURE;
              },
              async close() {
                return undefined;
              },
            };
          },
          async close() {
            return undefined;
          },
        };
      },
      isConnected: () => connected,
      process: () => ({ kill: killSpy }),
      close: closeSpy,
    };
    return { browser, closeSpy, killSpy };
  }

  it('preempts normal jobs with high-priority renderMonthlySummary and rejects queued jobs on close()', async () => {
    const executionOrder: string[] = [];
    const blocker = createDeferred<void>();

    const renderer = new PlaywrightCardRenderer({
      idleTimeoutMs: 5_000,
      launchBrowser: async () =>
        createMockBrowser({
          onSetContent: async (_html, tag) => {
            executionOrder.push(tag);
            if (tag === 'BLOCKER') {
              await blocker.promise;
            }
          },
        }).browser,
    });
    renderersToClose.push(renderer);

    const pBlocker = renderer.renderMonthlySummary(makeTaggedMonthlyVm('BLOCKER'), {
      priority: 'normal',
      channelId: 'ch1',
    });
    await delay(5);

    const pN1 = renderer.renderMonthlySummary(makeTaggedMonthlyVm('MN1'), {
      priority: 'normal',
      channelId: 'ch1',
    });
    const pN2 = renderer.renderMonthlySummary(makeTaggedMonthlyVm('MN2'), {
      priority: 'normal',
      channelId: 'ch2',
    });
    const pH1 = renderer.renderMonthlySummary(makeTaggedMonthlyVm('MH1'), {
      priority: 'high',
      channelId: 'ch3',
    });

    blocker.resolve();
    await Promise.all([pBlocker, pN1, pN2, pH1]);
    expect(executionOrder).toEqual(['BLOCKER', 'MH1', 'MN1', 'MN2']);

    // Verify close() rejects queued monthly jobs and subsequent calls
    const closeGate = createDeferred<void>();
    const closingRenderer = new PlaywrightCardRenderer({
      idleTimeoutMs: 5_000,
      launchBrowser: async () =>
        createMockBrowser({
          onSetContent: async (_html, tag) => {
            if (tag === 'INFLIGHT') {
              await closeGate.promise;
            }
          },
        }).browser,
    });

    const pActive = closingRenderer.renderMonthlySummary(makeTaggedMonthlyVm('INFLIGHT'));
    await delay(5);
    const pQueued = closingRenderer.renderMonthlySummary(makeTaggedMonthlyVm('QUEUED'));
    const closePromise = closingRenderer.close();

    await expect(pQueued).rejects.toBeInstanceOf(RendererClosedError);
    await expect(
      closingRenderer.renderMonthlySummary(makeTaggedMonthlyVm('AFTER')),
    ).rejects.toBeInstanceOf(RendererClosedError);

    closeGate.resolve();
    await pActive;
    await closePromise;
  });

  it('times out hung renderMonthlySummary, kills only that browser, and recovers for next job', async () => {
    const hang = createDeferred<void>();
    const killSpy = vi.fn();
    let launches = 0;

    const renderer = new PlaywrightCardRenderer({
      idleTimeoutMs: 5_000,
      renderTimeoutMs: 40,
      closeTimeoutMs: 40,
      launchBrowser: async () => {
        launches += 1;
        if (launches === 1) {
          return createMockBrowser({
            id: 'hung',
            killSpy,
            onSetContent: () => hang.promise,
            onClose: () => createDeferred<void>().promise,
          }).browser;
        }
        return createMockBrowser({ id: 'fresh' }).browser;
      },
    });
    renderersToClose.push(renderer);

    await expect(
      renderer.renderMonthlySummary(makeTaggedMonthlyVm('HANG')),
    ).rejects.toBeInstanceOf(RenderTimeoutError);
    expect(killSpy).toHaveBeenCalledWith('SIGKILL');

    const recovered = await renderer.renderMonthlySummary(makeTaggedMonthlyVm('OK'));
    expect(recovered.toString()).toContain('fresh:OK');
    expect(launches).toBe(2);

    hang.resolve();
  });
});

describeRealChromium('PlaywrightCardRenderer.renderMonthlySummary (real Chromium PNG smoke test)', () => {
  it('renders valid 1920px-wide PNGs for 4-player, 10-player (8-card cap), and realtime 6-digit damage/16-char ID cards', async () => {
    const renderer = new PlaywrightCardRenderer({ idleTimeoutMs: 10_000 });
    try {
      const stdBuf = await renderer.renderMonthlySummary(makeMonthlyCardViewModel({ playerCount: 4 }));
      expect(stdBuf.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
      expect(stdBuf.readUInt32BE(16)).toBe(1920);
      const stdHeight = stdBuf.readUInt32BE(20);
      expect(stdHeight).toBeGreaterThan(2200);

      const bigBuf = await renderer.renderMonthlySummary(makeMonthlyCardViewModel({ playerCount: 10 }));
      expect(bigBuf.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
      expect(bigBuf.readUInt32BE(16)).toBe(1920);
      expect(bigBuf.readUInt32BE(20)).toBeGreaterThan(stdHeight);

      const base = makeMonthlyCardViewModel({ playerCount: 3 });
      const stressBuf = await renderer.renderMonthlySummary({
        ...base,
        summary: {
          ...base.summary,
          isRealtime: true,
          asOfDate: '2026-12-15',
          periodStartDate: '2026-12-01',
          periodEndDate: '2026-12-15',
          channelName: '超级无敌非常长的开黑频道名称溢出测试',
          totalDamage: 128450,
          enhancedStatsCoverage: 0.72,
          players: base.summary.players.map((p, idx) => ({
            ...p,
            pubgName: `SixteenCharID_${idx}X`,
            displayName: `超长中文备注测试_${idx}`,
            totalDamage: 104520 - idx * 12000,
          })),
        },
      });
      expect(stressBuf.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
      expect(stressBuf.readUInt32BE(16)).toBe(1920);
    } finally {
      await renderer.close();
    }
  }, 30_000);
});
