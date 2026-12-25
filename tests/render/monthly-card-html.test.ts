import { describe, expect, it } from 'vitest';
import {
  MONTHLY_ANALYSIS_MAX_PLAYERS,
  type MonthlyCalendarCell,
  type MonthlyPlayerAggregate,
  type MonthlyPlayerReview,
  type MonthlyReportCardViewModel,
  type MonthlySummaryData,
} from '../../src/advice/monthly-summary-types.js';
import { buildMonthlySummaryCardHtml } from '../../src/render/monthly-card-html.js';

function makeCalendarCells(
  weeks: 4 | 5 | 6,
  overridesByIndex: Record<number, Partial<MonthlyCalendarCell>> = {},
): MonthlyCalendarCell[] {
  const total = weeks * 7;
  return Array.from({ length: total }, (_, idx) => {
    const day = (idx % 28) + 1;
    const base: MonthlyCalendarCell = {
      date: `2026-11-${String(day).padStart(2, '0')}`,
      dayOfMonth: day,
      inCurrentMonth: true,
      isFuture: false,
      matches: 0,
      wins: 0,
      kills: 0,
      damage: 0,
      heatLevel: 'rest',
    };
    return { ...base, ...overridesByIndex[idx] };
  });
}

function makePlayer(
  idx: number,
  overrides: Partial<MonthlyPlayerAggregate> = {},
): MonthlyPlayerAggregate {
  return {
    accountId: `acc-${idx}`,
    pubgName: `Player_${idx}`,
    displayName: `队员${idx}`,
    matchesPlayed: 80,
    wins: 16,
    winRate: 20.0,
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

function makeReview(
  idx: number,
  overrides: Partial<MonthlyPlayerReview> = {},
): MonthlyPlayerReview {
  return {
    accountId: `acc-${idx}`,
    roleTag: idx === 1 ? 'Carry位' : '指挥/突击',
    badge: idx === 1 ? '月度火力王' : '全勤指挥官',
    loot: `主武器成型极快，场均携带烟雾弹 2.${idx} 颗。`,
    fight: `中远距离拉枪稳定，补枪转化率达标。`,
    advice: `建议下月继续保持决赛圈封烟节奏。`,
    ...overrides,
  };
}

function makeMonthlySummary(overrides: Partial<MonthlySummaryData> = {}): MonthlySummaryData {
  const players = [makePlayer(1), makePlayer(2), makePlayer(3), makePlayer(4)];
  return {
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
    activePlayerCount: players.length,
    enhancedStatsCoverage: 1,
    calendarWeeks: 6,
    calendarCells: makeCalendarCells(6, {
      0: { date: '2026-10-26', dayOfMonth: 26, inCurrentMonth: false, heatLevel: 'out' },
      6: { date: '2026-11-01', dayOfMonth: 1, matches: 5, wins: 1, heatLevel: 'win1' },
      7: { date: '2026-11-02', dayOfMonth: 2, matches: 3, wins: 0, heatLevel: 'play' },
      8: { date: '2026-11-03', dayOfMonth: 3, matches: 0, wins: 0, heatLevel: 'rest' },
      12: { date: '2026-11-07', dayOfMonth: 7, matches: 6, wins: 2, heatLevel: 'win2' },
      19: { date: '2026-11-14', dayOfMonth: 14, matches: 7, wins: 3, heatLevel: 'win3' },
      36: { date: '2026-12-01', dayOfMonth: 1, inCurrentMonth: false, heatLevel: 'out' },
    }),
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
          { label: '铁拳', value: 3 },
        ],
        defaultStory: '默认道具统计故事：全月投掷物累计淘汰 23 人。',
      },
      melee: {
        category: 'melee',
        title: '冷兵器战果',
        badge: '中世纪战神',
        kills: 6,
        damage: 845,
        chips: [
          { label: '平底锅', value: 3 },
          { label: '十字弩', value: 2 },
          { label: '撬棍近战', value: 1 },
        ],
        defaultStory: '默认冷兵器统计故事：全月冷兵器累计淘汰 6 人。',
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
        defaultStory: '默认载具统计故事：全月载具累计淘汰 9 人。',
      },
    },
    ...overrides,
  };
}

function makeMonthlyVm(
  overrides: Partial<MonthlyReportCardViewModel> = {},
): MonthlyReportCardViewModel {
  const summary = overrides.summary ?? makeMonthlySummary();
  const review = overrides.review ?? {
    playerReviews: summary.players.map((_, idx) => makeReview(idx + 1)),
    funStories: {
      throwable: 'LLM 润色道具故事：11/14 决赛圈一雷双响。',
    },
    source: 'rules',
  };
  return {
    summary,
    review,
    adviceMode: overrides.adviceMode ?? 'rules',
  };
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) {
      return count;
    }
    count += 1;
    pos = idx + needle.length;
  }
}

describe('buildMonthlySummaryCardHtml', () => {
  it('renders 100% offline Style A HTML with zero http(s) URLs and zero SVG xmlns attributes', () => {
    const html = buildMonthlySummaryCardHtml(makeMonthlyVm());

    expect(html).toContain('id="card-root"');
    expect(html).toContain('data-card-type="monthly-summary"');
    expect(html).toContain('width: 960px');
    expect(html).toContain('2026年11月 战术月报');
    expect(html).toContain('夜猫四排小队');
    expect(html).toContain('出战 22 天 / 休战 8 天');
    expect(html).toContain('grid-template-columns: 92px 86px 86px minmax(116px, auto)');
    expect(html).toContain('grid-template-columns: 36px minmax(0, 214px) 104px 104px 248px 1fr');
    expect(html).toContain('KOOK PUBG Bot 月度战报 · 风格 A 战术指挥室');
    expect(html).toContain('2026-11-01 至 2026-11-30');
    expect(html).not.toContain('增强遥测覆盖率');

    // Strict offline compliance
    expect(html).not.toMatch(/https?:\/\//i);
    expect(html).not.toMatch(/\bxmlns\s*=/i);
    expect(html).not.toMatch(/<link\b/i);
    expect(html).not.toMatch(/<img\b/i);
    expect(html).not.toMatch(/@import\b/i);
    expect(html).not.toMatch(/<script\b/i);

    // Must contain inline SVGs (crown + 3 non-gun icons) without xmlns
    expect(countOccurrences(html, '<svg')).toBeGreaterThanOrEqual(4);
  });

  it('escapes all dynamic text to prevent XSS injection', () => {
    const xss = '<script>alert("xss")</script>&\'<b>';
    const html = buildMonthlySummaryCardHtml(
      makeMonthlyVm({
        summary: makeMonthlySummary({
          channelName: xss,
          radarCards: [
            {
              kind: 'peak',
              title: `巅峰${xss}`,
              headline: `主值${xss}`,
              subtitle: `副文${xss}`,
              accent: 'gold',
            },
            {
              kind: 'streak',
              title: '连鸡',
              headline: '2 连鸡',
              subtitle: 'OK',
              accent: 'cyan',
            },
            {
              kind: 'worst',
              title: '坐牢',
              headline: '0鸡',
              subtitle: 'OK',
              accent: 'red',
            },
          ],
          players: [
            makePlayer(1, {
              pubgName: `ID_${xss}`,
              displayName: `名_${xss}`,
            }),
          ],
          nonGun: {
            throwable: {
              category: 'throwable',
              title: `道具${xss}`,
              badge: `徽_${xss}`,
              kills: 1,
              damage: 100,
              chips: [{ label: `片_${xss}`, value: 1 }],
              defaultStory: `故_${xss}`,
            },
            melee: {
              category: 'melee',
              title: '冷兵器战果',
              badge: '无',
              kills: 0,
              damage: 0,
              chips: [{ label: '本月暂无入账' }],
              defaultStory: '暂无',
            },
            vehicle: {
              category: 'vehicle',
              title: '载具战果',
              badge: '无',
              kills: 0,
              damage: 0,
              chips: [{ label: '本月暂无入账' }],
              defaultStory: '暂无',
            },
          },
        }),
        review: {
          playerReviews: [
            makeReview(1, {
              roleTag: `位_${xss}`,
              badge: `号_${xss}`,
              loot: `物_${xss}`,
              fight: `战_${xss}`,
              advice: `建_${xss}`,
            }),
          ],
          funStories: {
            melee: `冷_${xss}`,
          },
          source: 'llm',
        },
      }),
    );

    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('<b>');
    expect(html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;&amp;&#39;&lt;b&gt;');
  });

  it('hides the analysis section, role tags, and badge subtitles when adviceMode is off', () => {
    const html = buildMonthlySummaryCardHtml(
      makeMonthlyVm({
        adviceMode: 'off',
        review: {
          playerReviews: [makeReview(1, { roleTag: 'Carry位', badge: '月度火力王' })],
          funStories: { throwable: 'SHOULD_NOT_APPEAR_IN_OFF_MODE' },
          source: 'off',
        },
      }),
    );

    const body = html.slice(html.indexOf('</style>'));
    expect(body).not.toContain('data-section="analysis"');
    expect(body).not.toContain('a-role-tag');
    expect(body).not.toContain('Carry位');
    expect(body).not.toContain('月度火力王');
    expect(body).not.toContain('SHOULD_NOT_APPEAR_IN_OFF_MODE');
    expect(body).toContain('默认道具统计故事：全月投掷物累计淘汰 23 人。');
    // Objective data sections stay visible
    expect(body).toContain('data-section="calendar"');
    expect(body).toContain('data-section="players"');
    expect(body).toContain('data-section="non-gun"');
    expect(body).toContain('MVP');
  });

  it('hides the analysis section when playerReviews is empty even in rules mode', () => {
    const html = buildMonthlySummaryCardHtml(
      makeMonthlyVm({
        adviceMode: 'rules',
        review: {
          playerReviews: [],
          source: 'rules',
        },
      }),
    );

    expect(html).not.toContain('data-section="analysis"');
  });

  it('supports dynamic 4/5/6-week calendars and renders .is-future without rest label in realtime mode', () => {
    // 4 weeks (28 cells, e.g. 2027-02)
    const html4 = buildMonthlySummaryCardHtml(
      makeMonthlyVm({
        summary: makeMonthlySummary({
          yearMonth: '2027-02',
          year: 2027,
          month: 2,
          calendarWeeks: 4,
          calendarCells: makeCalendarCells(4),
        }),
      }),
    );
    expect(html4).toContain('data-calendar-weeks="4"');
    expect(countOccurrences(html4, 'class="a-day ')).toBe(28);

    // 5 weeks (35 cells) + realtime future dates
    const html5 = buildMonthlySummaryCardHtml(
      makeMonthlyVm({
        summary: makeMonthlySummary({
          yearMonth: '2026-12',
          year: 2026,
          month: 12,
          periodStartDate: '2026-12-01',
          periodEndDate: '2026-12-15',
          isRealtime: true,
          asOfDate: '2026-12-15',
          calendarWeeks: 5,
          calendarCells: makeCalendarCells(5, {
            14: { date: '2026-12-15', dayOfMonth: 15, matches: 2, wins: 1, heatLevel: 'win1' },
            15: {
              date: '2026-12-16',
              dayOfMonth: 16,
              inCurrentMonth: true,
              isFuture: true,
              heatLevel: 'future',
            },
          }),
        }),
      }),
    );
    expect(html5).toContain('data-calendar-weeks="5"');
    expect(countOccurrences(html5, 'class="a-day ')).toBe(35);
    expect(html5).toContain('截至 12/15 实时进度');
    expect(html5).toContain('2026-12-01 至 2026-12-15 (实时)');

    const futureIdx = html5.indexOf('class="a-day is-future" data-date="2026-12-16"');
    expect(futureIdx).toBeGreaterThan(-1);
    const futureBlock = html5.slice(futureIdx, html5.indexOf('class="a-day ', futureIdx + 20));
    expect(futureBlock).toContain('>16<');
    expect(futureBlock).not.toContain('休战');

    // 6 weeks (42 cells) + all heat levels
    const html6 = buildMonthlySummaryCardHtml(makeMonthlyVm());
    expect(html6).toContain('data-calendar-weeks="6"');
    expect(countOccurrences(html6, 'class="a-day ')).toBe(42);
    expect(html6).toContain('is-out');
    expect(html6).toContain('is-rest');
    expect(html6).toContain('is-play');
    expect(html6).toContain('is-win1');
    expect(html6).toContain('is-win2');
    expect(html6).toContain('is-win3');
    expect(html6).toContain('a-win-dot');
  });

  it('adapts analysis grid for 1, 3, 4, and 10 players (capped at 8 with notice)', () => {
    const bodyOf = (doc: string) => doc.slice(doc.indexOf('</style>'));

    // 1 player -> single column full width
    const p1 = [makePlayer(1)];
    const body1 = bodyOf(
      buildMonthlySummaryCardHtml(
        makeMonthlyVm({
          summary: makeMonthlySummary({ players: p1, activePlayerCount: 1 }),
          review: { playerReviews: [makeReview(1)], source: 'rules' },
        }),
      ),
    );
    expect(body1).toContain('a-ana-grid is-single');
    expect(countOccurrences(body1, 'class="a-ana-card')).toBe(1);

    // 3 players -> odd > 1, last card spans full width
    const p3 = [makePlayer(1), makePlayer(2), makePlayer(3)];
    const body3 = bodyOf(
      buildMonthlySummaryCardHtml(
        makeMonthlyVm({
          summary: makeMonthlySummary({ players: p3, activePlayerCount: 3 }),
          review: {
            playerReviews: p3.map((_, i) => makeReview(i + 1)),
            source: 'rules',
          },
        }),
      ),
    );
    expect(body3).not.toContain('a-ana-grid is-single');
    expect(countOccurrences(body3, 'class="a-ana-card')).toBe(3);
    expect(countOccurrences(body3, 'is-span-full')).toBe(1);

    // 4 players -> symmetric 2 columns, zero span-full
    const body4 = bodyOf(buildMonthlySummaryCardHtml(makeMonthlyVm()));
    expect(countOccurrences(body4, 'class="a-ana-card')).toBe(4);
    expect(body4).not.toContain('is-span-full');
    expect(body4).not.toContain('仅展示主力前 8 名深度复盘');

    // 10 players -> leaderboard shows all 10, analysis caps at 8 with subtitle notice
    const p10 = Array.from({ length: 10 }, (_, i) => makePlayer(i + 1));
    const body10 = bodyOf(
      buildMonthlySummaryCardHtml(
        makeMonthlyVm({
          summary: makeMonthlySummary({ players: p10, activePlayerCount: 10 }),
          review: {
            playerReviews: p10.map((_, i) => makeReview(i + 1)),
            source: 'llm',
          },
        }),
      ),
    );
    expect(countOccurrences(body10, 'class="a-tr')).toBe(10);
    expect(countOccurrences(body10, 'class="a-ana-card')).toBe(MONTHLY_ANALYSIS_MAX_PLAYERS);
    expect(body10).toContain('Player_10');
    expect(body10).not.toContain('is-span-full');
    expect(body10).toContain('仅展示主力前 8 名深度复盘，全员数据见上方榜单');
  });

  it('prefers review.funStories over defaultStory, handles 6-digit damage and 16-char ID ellipsis, and displays coverage footnote when < 1', () => {
    const html = buildMonthlySummaryCardHtml(
      makeMonthlyVm({
        summary: makeMonthlySummary({
          totalDamage: 128450,
          enhancedStatsCoverage: 0.62,
          players: [
            makePlayer(1, {
              pubgName: 'SuperLongId_1234',
              displayName: '超长队员备注测试昵称',
              totalDamage: 105670,
              avgDamage: 1321,
            }),
          ],
        }),
        review: {
          playerReviews: [makeReview(1)],
          funStories: {
            throwable: '自定义手雷故事句子。',
            melee: '   ',
          },
          source: 'llm',
        },
      }),
    );

    expect(html).toContain('128,450');
    expect(html).toContain('105,670');
    expect(html).toContain('SuperLongId_1234');
    expect(html).toContain('自定义手雷故事句子。');
    expect(html).toContain('默认冷兵器统计故事：全月冷兵器累计淘汰 6 人。');
    expect(html).toContain('默认载具统计故事：全月载具累计淘汰 9 人。');
    expect(html).toContain('增强遥测覆盖率 62%');
    expect(html).toContain('text-overflow: ellipsis');
    expect(html).toContain('min-width: 0');
    expect(html).toContain('white-space: nowrap');
  });
});
