import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';
import { createDailySummaryReviewProvider } from '../src/advice/daily-summary-provider.js';
import type { DailySummaryReviewContext } from '../src/advice/daily-summary-types.js';
import { createAdviceProvider } from '../src/advice/factory.js';
import { OpenAiCompatLlmClient } from '../src/advice/llm-client.js';
import { createMonthlySummaryReviewProvider } from '../src/advice/monthly-summary-provider.js';
import type { MonthlyReportCardViewModel } from '../src/advice/monthly-summary-types.js';
import type { MatchAdviceContext } from '../src/advice/types.js';
import { LLM_SCOPES, LLM_STYLES, type LlmConfig } from '../src/config/env.js';
import type { MatchReportViewModel } from '../src/render/card-html.js';
import type { DailySummaryCardViewModel } from '../src/render/daily-card-html.js';
import { PlaywrightCardRenderer } from '../src/render/card-renderer.js';

const MOCK_CHICKEN_DINNER_MATCH: MatchReportViewModel = {
  matchId: 'a8f3d21c-9b4e-4c71-8f2a-60d92e54c7b1',
  rank: 1,
  totalTeams: 26,
  mapZh: '艾伦格',
  mapEn: 'Erangel',
  modeLabel: '四排 TPP',
  durationSec: 1742,
  finishedAtText: '2026-12-12 21:35',
  members: [
    {
      accountId: 'account.alpha',
      pubgName: 'Ares_Sniper98k',
      displayName: '阿强',
      isTracked: true,
      isMvp: true,
      kills: 7,
      assists: 2,
      dbnos: 6,
      damageDealt: 846.7,
      revives: 1,
      survivalTimeSec: 1742,
      headshotKills: 3,
      longestKill: 264.5,
    },
    {
      accountId: 'account.bravo',
      pubgName: 'LaoWang_Medic',
      displayName: '老王',
      isTracked: true,
      isMvp: false,
      kills: 3,
      assists: 4,
      dbnos: 3,
      damageDealt: 432.1,
      revives: 3,
      survivalTimeSec: 1742,
      headshotKills: 1,
      longestKill: 112.4,
    },
    {
      accountId: 'account.charlie',
      pubgName: 'XiaoChen_RushB',
      displayName: '小陈',
      isTracked: true,
      isMvp: false,
      kills: 2,
      assists: 3,
      dbnos: 2,
      damageDealt: 318.0,
      revives: 1,
      survivalTimeSec: 1518,
      headshotKills: 0,
      longestKill: 76.2,
    },
    {
      accountId: 'account.random',
      pubgName: 'PUBG_Guest_8848',
      isTracked: false,
      isMvp: false,
      kills: 1,
      assists: 1,
      dbnos: 1,
      damageDealt: 164.5,
      revives: 0,
      survivalTimeSec: 1185,
      headshotKills: 0,
      longestKill: 45.0,
    },
  ],
  highlights: [
    {
      category: 'longest_kill',
      title: '超远狙杀',
      description: 'Ares_Sniper98k 使用 Kar98k 在 265m 外完成超远淘汰',
      playerName: 'Ares_Sniper98k',
      accountId: 'account.alpha',
    },
    {
      category: 'throwable',
      title: '雷神降临',
      description: 'LaoWang_Medic 投掷/爆破物造成 215 伤害并拿下 2 淘汰（破片手榴弹、燃烧瓶）',
      playerName: 'LaoWang_Medic',
      accountId: 'account.bravo',
    },
    {
      category: 'melee',
      title: '平底锅战神',
      description: 'XiaoChen_RushB 使用平底锅完成 1 次近战淘汰',
      playerName: 'XiaoChen_RushB',
      accountId: 'account.charlie',
    },
    {
      category: 'friendly_fire',
      title: '友伤警告',
      description: 'XiaoChen_RushB 误伤队友 32 伤害（波及 LaoWang_Medic）',
      playerName: 'XiaoChen_RushB',
      accountId: 'account.charlie',
    },
  ],
  advices: [
    {
      accountId: 'account.alpha',
      playerName: 'Ares_Sniper98k',
      tags: ['输出核心'],
      summary: '全场打出 847 伤害并拿下 7 个淘汰，火力拉满，继续保持这份压制力。',
    },
    {
      accountId: 'account.bravo',
      playerName: 'LaoWang_Medic',
      tags: ['救人先锋', '决赛圈缺投掷'],
      summary:
        '本局完成 3 次救援，关键时刻稳住了小队续航，拉人前记得先封烟掩护。打进前五决赛圈但后期未投掷道具，多备烟雾弹与手雷能显著提升拉扯和清点容错率。',
    },
    {
      accountId: 'account.charlie',
      playerName: 'XiaoChen_RushB',
      tags: ['发挥稳定'],
      summary: '本局配合稳健成功吃鸡，输出与存活节奏均衡，继续保持这份团队默契。',
    },
  ],
  telemetryDegraded: false,
};

const MOCK_RUNNER_UP_MATCH: MatchReportViewModel = {
  matchId: 'b7e4c19d-3a20-4f88-9c31-18b42a9d0e22',
  rank: 2,
  totalTeams: 27,
  mapZh: '泰戈',
  mapEn: 'Taego',
  modeLabel: '四排 TPP',
  durationSec: 1690,
  finishedAtText: '2026-12-12 22:30',
  members: [
    {
      accountId: 'account.alpha',
      pubgName: '91_MrDeng',
      displayName: '邓先森',
      isTracked: true,
      isMvp: true,
      kills: 4,
      assists: 1,
      dbnos: 5,
      damageDealt: 659,
      revives: 1,
      survivalTimeSec: 1685,
      headshotKills: 1,
      longestKill: 177,
    },
    {
      accountId: 'account.bravo',
      pubgName: 'LaoWang_Medic',
      displayName: '老王',
      isTracked: true,
      isMvp: false,
      kills: 2,
      assists: 2,
      dbnos: 2,
      damageDealt: 312,
      revives: 2,
      survivalTimeSec: 1620,
      headshotKills: 0,
      longestKill: 84,
    },
  ],
  highlights: [
    {
      category: 'longest_kill',
      title: '超远狙杀',
      description: '91_MrDeng 使用 Mk14 在 177m 外完成超远淘汰',
      playerName: '91_MrDeng',
      accountId: 'account.alpha',
    },
  ],
  advices: [
    {
      accountId: 'account.alpha',
      playerName: '91_MrDeng',
      tags: ['输出核心', '决赛圈缺投掷'],
      summary: '全场打出 659 伤害，距离吃鸡仅差一步，决赛圈多留两颗烟雷能进一步提高胜率。',
    },
  ],
  telemetryDegraded: false,
};

const MOCK_EARLY_DEATH_MATCH: MatchReportViewModel = {
  matchId: 'c9d2a011-7e55-4b10-a042-77c12f8e4a99',
  rank: 24,
  totalTeams: 27,
  mapZh: '萨诺',
  mapEn: 'Sanhok',
  modeLabel: '四排 FPP',
  durationSec: 1580,
  finishedAtText: '2026-12-12 23:05',
  members: [
    {
      accountId: 'account.alpha',
      pubgName: 'Ares_Sniper98k',
      displayName: '阿强',
      isTracked: true,
      isMvp: true,
      kills: 0,
      assists: 0,
      dbnos: 1,
      damageDealt: 86,
      revives: 0,
      survivalTimeSec: 164,
      headshotKills: 0,
      longestKill: 0,
    },
    {
      accountId: 'account.bravo',
      pubgName: 'XiaoChen_RushB',
      displayName: '小陈',
      isTracked: true,
      isMvp: false,
      kills: 0,
      assists: 0,
      dbnos: 0,
      damageDealt: 24,
      revives: 0,
      survivalTimeSec: 142,
      headshotKills: 0,
      longestKill: 0,
    },
  ],
  highlights: [],
  advices: [
    {
      accountId: 'account.alpha',
      playerName: 'Ares_Sniper98k',
      tags: ['前期出局'],
      summary: '落地 2 分钟内交火偏急，下把跳点可先拉开视野拿齐基础防具再接团。',
    },
  ],
  telemetryDegraded: false,
};

const MOCK_DAILY_SUMMARY: DailySummaryCardViewModel = {
  gamingDate: '2026-12-15',
  sessionRangeText: '19:42 ~ 23:18',
  timezone: 'Asia/Shanghai',
  totalMatches: 5,
  totalWins: 1,
  squadTotalKills: 34,
  squadTotalDamage: 5428,
  anyTelemetryDegraded: false,
  matches: [
    {
      matchId: 'm-1',
      mapZh: '艾伦格',
      modeLabel: '四排 TPP',
      rank: 4,
      totalTeams: 26,
      won: false,
      startedAtMs: Date.parse('2026-12-15T11:42:00.000Z'),
      finishedAtMs: Date.parse('2026-12-15T12:11:00.000Z'),
      durationSec: 1740,
      squadKills: 7,
      squadDamage: 1120,
      telemetryDegraded: false,
    },
    {
      matchId: 'm-2',
      mapZh: '泰戈',
      modeLabel: '四排 TPP',
      rank: 1,
      totalTeams: 27,
      won: true,
      startedAtMs: Date.parse('2026-12-15T12:18:00.000Z'),
      finishedAtMs: Date.parse('2026-12-15T12:47:00.000Z'),
      durationSec: 1740,
      squadKills: 13,
      squadDamage: 1842,
      telemetryDegraded: false,
    },
    {
      matchId: 'm-3',
      mapZh: '萨诺',
      modeLabel: '四排 TPP',
      rank: 21,
      totalTeams: 25,
      won: false,
      startedAtMs: Date.parse('2026-12-15T12:55:00.000Z'),
      finishedAtMs: Date.parse('2026-12-15T13:02:00.000Z'),
      durationSec: 420,
      squadKills: 1,
      squadDamage: 245,
      telemetryDegraded: false,
    },
    {
      matchId: 'm-4',
      mapZh: '米拉玛',
      modeLabel: '四排 TPP',
      rank: 2,
      totalTeams: 26,
      won: false,
      startedAtMs: Date.parse('2026-12-15T13:12:00.000Z'),
      finishedAtMs: Date.parse('2026-12-15T13:42:00.000Z'),
      durationSec: 1800,
      squadKills: 9,
      squadDamage: 1521,
      telemetryDegraded: false,
    },
    {
      matchId: 'm-5',
      mapZh: '荣都',
      modeLabel: '激战模式 · TPP',
      rank: 3,
      totalTeams: 5,
      won: false,
      startedAtMs: Date.parse('2026-12-15T15:08:00.000Z'),
      finishedAtMs: Date.parse('2026-12-15T15:18:00.000Z'),
      durationSec: 600,
      squadKills: 4,
      squadDamage: 700,
      telemetryDegraded: false,
    },
  ],
  players: [
    {
      accountId: 'account.alpha',
      pubgName: 'Ares_Sniper98k',
      displayName: '阿强',
      matchesPlayed: 5,
      wins: 1,
      top5Count: 4,
      avgRank: 6.2,
      bestRank: 1,
      totalKills: 16,
      totalAssists: 5,
      totalDeaths: 4,
      kda: 5.25,
      totalDbnos: 14,
      totalDamage: 2318,
      avgDamage: 463.6,
      totalRevives: 2,
      totalSurvivalTimeSec: 5980,
      avgSurvivalTimeSec: 1196,
      headshotKills: 6,
      longestKill: 264,
      totalHeals: 11,
      totalBoosts: 14,
      totalHealAmount: 412,
      totalThrowablePickups: 19,
      totalThrowablesUsed: 14,
      totalThrowableDamage: 286,
      totalThrowableKills: 2,
      totalFriendlyFireDamage: 0,
      earlyDeathCount: 1,
      bluezoneDeathCount: 0,
      selfKillCount: 0,
      telemetryMatchesCount: 5,
      telemetryDegradedMatchesCount: 0,
    },
    {
      accountId: 'account.bravo',
      pubgName: 'LaoWang_Medic',
      displayName: '老王',
      matchesPlayed: 5,
      wins: 1,
      top5Count: 4,
      avgRank: 6.2,
      bestRank: 1,
      totalKills: 9,
      totalAssists: 8,
      totalDeaths: 4,
      kda: 4.25,
      totalDbnos: 8,
      totalDamage: 1482,
      avgDamage: 296.4,
      totalRevives: 6,
      totalSurvivalTimeSec: 5890,
      avgSurvivalTimeSec: 1178,
      headshotKills: 2,
      longestKill: 142,
      totalHeals: 16,
      totalBoosts: 15,
      totalHealAmount: 635,
      totalThrowablePickups: 16,
      totalThrowablesUsed: 11,
      totalThrowableDamage: 118,
      totalThrowableKills: 1,
      totalFriendlyFireDamage: 0,
      earlyDeathCount: 1,
      bluezoneDeathCount: 0,
      selfKillCount: 0,
      telemetryMatchesCount: 5,
      telemetryDegradedMatchesCount: 0,
    },
    {
      accountId: 'account.charlie',
      pubgName: 'XiaoChen_RushB',
      displayName: '小陈',
      matchesPlayed: 5,
      wins: 1,
      top5Count: 4,
      avgRank: 6.2,
      bestRank: 1,
      totalKills: 6,
      totalAssists: 6,
      totalDeaths: 5,
      kda: 2.4,
      totalDbnos: 5,
      totalDamage: 1024,
      avgDamage: 204.8,
      totalRevives: 1,
      totalSurvivalTimeSec: 4920,
      avgSurvivalTimeSec: 984,
      headshotKills: 1,
      longestKill: 98,
      totalHeals: 9,
      totalBoosts: 10,
      totalHealAmount: 318,
      totalThrowablePickups: 14,
      totalThrowablesUsed: 3,
      totalThrowableDamage: 42,
      totalThrowableKills: 0,
      totalFriendlyFireDamage: 48,
      earlyDeathCount: 2,
      bluezoneDeathCount: 0,
      selfKillCount: 0,
      telemetryMatchesCount: 5,
      telemetryDegradedMatchesCount: 0,
    },
    {
      accountId: 'account.delta',
      pubgName: '91_MrDeng',
      displayName: '邓先森',
      matchesPlayed: 4,
      wins: 1,
      top5Count: 3,
      avgRank: 7.0,
      bestRank: 1,
      totalKills: 3,
      totalAssists: 4,
      totalDeaths: 3,
      kda: 2.33,
      totalDbnos: 3,
      totalDamage: 604,
      avgDamage: 151,
      totalRevives: 1,
      totalSurvivalTimeSec: 4180,
      avgSurvivalTimeSec: 1045,
      headshotKills: 1,
      longestKill: 110,
      totalHeals: 6,
      totalBoosts: 8,
      totalHealAmount: 244,
      totalThrowablePickups: 9,
      totalThrowablesUsed: 6,
      totalThrowableDamage: 65,
      totalThrowableKills: 0,
      totalFriendlyFireDamage: 0,
      earlyDeathCount: 0,
      bluezoneDeathCount: 0,
      selfKillCount: 0,
      telemetryMatchesCount: 4,
      telemetryDegradedMatchesCount: 0,
    },
  ],
  overallHeadline: '今日共战 5 局成功吃鸡 1 次，全队合力拿下 34 淘汰与 5428 总伤害。',
  reviews: [
    {
      accountId: 'account.alpha',
      playerName: '阿强',
      tags: ['火力核心', '道具大师'],
      comment:
        '今日合计打出 2318 伤害（KDA 5.25），稳居全队火力中坚。道具运用犀利，投掷物打出 286 伤害并拿下 2 个道具淘汰。',
    },
    {
      accountId: 'account.bravo',
      playerName: '老王',
      tags: ['战地神医', '重伤常客'],
      comment:
        '全天完成 6 次救援，关键时刻稳住小队续航。今日累计回血 635 HP（消耗 31 份药/能量），抗压承伤较多，对枪时可多借掩体拉扯。',
    },
    {
      accountId: 'account.charlie',
      playerName: '小陈',
      tags: ['仓鼠屯雷', '光速成盒', '友伤警戒'],
      comment:
        '捡了 14 件投掷物但只用了 3 件，接战与决赛圈不妨果断交道具。有 2 局落地 5 分钟内遗憾出局，前期跳点搜装节奏可以再稳一点。',
    },
    {
      accountId: 'account.delta',
      playerName: '邓先森',
      tags: ['稳定发挥'],
      comment: '今日出战 4 局收获 1 鸡，场均 151 伤害、KDA 2.33，攻防节奏稳健。',
    },
  ],
};

async function renderVariant(
  renderer: PlaywrightCardRenderer,
  vm: MatchReportViewModel,
  outputPath: string,
): Promise<void> {
  const startedAt = Date.now();
  const pngBuffer = await renderer.render(vm);
  await writeFile(outputPath, pngBuffer);

  const width = pngBuffer.readUInt32BE(16);
  const height = pngBuffer.readUInt32BE(20);
  const elapsedMs = Date.now() - startedAt;
  const sizeKb = (pngBuffer.length / 1024).toFixed(1);

  console.log(
    `Generated preview card: ${outputPath} (${width}x${height}px, ${sizeKb} KB, ${elapsedMs}ms)`,
  );
}

const MONTHLY_DAY_SAMPLES: Record<
  number,
  { matches: number; wins: number; kills: number; damage: number }
> = {
  1: { matches: 3, wins: 0, kills: 11, damage: 1840 },
  2: { matches: 4, wins: 1, kills: 18, damage: 2920 },
  4: { matches: 5, wins: 2, kills: 26, damage: 4160 },
  5: { matches: 6, wins: 1, kills: 24, damage: 3890 },
  7: { matches: 3, wins: 0, kills: 9, damage: 1520 },
  9: { matches: 4, wins: 1, kills: 19, damage: 3110 },
  11: { matches: 5, wins: 0, kills: 16, damage: 2640 },
  12: { matches: 4, wins: 1, kills: 17, damage: 2850 },
  13: { matches: 6, wins: 3, kills: 34, damage: 5410 },
  15: { matches: 3, wins: 0, kills: 10, damage: 1690 },
  18: { matches: 4, wins: 1, kills: 20, damage: 3180 },
  19: { matches: 5, wins: 2, kills: 28, damage: 4520 },
  20: { matches: 3, wins: 1, kills: 14, damage: 2340 },
  22: { matches: 4, wins: 0, kills: 13, damage: 2110 },
  25: { matches: 5, wins: 2, kills: 25, damage: 4080 },
  26: { matches: 4, wins: 1, kills: 19, damage: 3040 },
  28: { matches: 3, wins: 0, kills: 8, damage: 1430 },
  30: { matches: 3, wins: 1, kills: 15, damage: 2480 },
};

const MOCK_MONTHLY_SUMMARY: MonthlyReportCardViewModel = {
  adviceMode: 'rules',
  summary: {
    yearMonth: '2026-12',
    year: 2026,
    month: 12,
    periodStartDate: '2026-12-01',
    periodEndDate: '2026-12-31',
    isRealtime: false,
    channelName: '今晚吃鸡小分队',
    timezone: 'Asia/Shanghai',
    totalMatches: 74,
    totalWins: 17,
    winRate: 23.0,
    totalKills: 316,
    totalDamage: 51210,
    activeDays: 18,
    restDays: 13,
    activePlayerCount: 4,
    enhancedStatsCoverage: 1,
    calendarWeeks: 5,
    calendarCells: [
      {
        date: '2026-11-30',
        dayOfMonth: 30,
        inCurrentMonth: false,
        isFuture: false,
        matches: 0,
        wins: 0,
        kills: 0,
        damage: 0,
        heatLevel: 'out',
      },
      ...Array.from({ length: 31 }, (_, idx) => {
        const day = idx + 1;
        const sample = MONTHLY_DAY_SAMPLES[day];
        if (!sample) {
          return {
            date: `2026-12-${String(day).padStart(2, '0')}`,
            dayOfMonth: day,
            inCurrentMonth: true,
            isFuture: false,
            matches: 0,
            wins: 0,
            kills: 0,
            damage: 0,
            heatLevel: 'rest' as const,
          };
        }
        const heatLevel =
          sample.wins >= 3
            ? ('win3' as const)
            : sample.wins === 2
              ? ('win2' as const)
              : sample.wins === 1
                ? ('win1' as const)
                : ('play' as const);
        return {
          date: `2026-12-${String(day).padStart(2, '0')}`,
          dayOfMonth: day,
          inCurrentMonth: true,
          isFuture: false,
          matches: sample.matches,
          wins: sample.wins,
          kills: sample.kills,
          damage: sample.damage,
          heatLevel,
        };
      }),
      ...[1, 2, 3].map((day) => ({
        date: `2027-01-${String(day).padStart(2, '0')}`,
        dayOfMonth: day,
        inCurrentMonth: false,
        isFuture: false,
        matches: 0,
        wins: 0,
        kills: 0,
        damage: 0,
        heatLevel: 'out' as const,
      })),
    ],
    radarCards: [
      {
        kind: 'peak',
        title: '本月巅峰之夜',
        headline: '12/13 3鸡/6局',
        subtitle: '胜率 50% · 全队 34 杀',
        accent: 'gold',
      },
      {
        kind: 'streak',
        title: '最长连鸡节奏',
        headline: '4 连鸡',
        subtitle: '12/19–12/20 火力全开',
        accent: 'cyan',
      },
      {
        kind: 'worst',
        title: '最惨坐牢夜',
        headline: '12/11 0鸡/5局',
        subtitle: '均排 #13.6 · 颗粒无收',
        accent: 'red',
      },
    ],
    players: [
      {
        accountId: 'account.alpha',
        pubgName: 'Ares_Sniper98k',
        displayName: '阿强',
        matchesPlayed: 68,
        wins: 16,
        winRate: 23.5,
        totalKills: 132,
        totalAssists: 46,
        totalDeaths: 51,
        kda: 3.49,
        totalDamage: 21840,
        avgDamage: 321.2,
        damageBarPct: 100,
        totalRevives: 18,
        compositeScore: 138.3,
        isMvp: true,
        avgThrowablePickups: 5.4,
        avgThrowablesUsed: 3.8,
        throwableUseRatio: 0.7,
        avgSmokePickups: 2.3,
        avgEndgameThrowablesUsed: 1.4,
        avgMedPickups: 3.1,
        avgBoostPickups: 4.5,
        avgHeals: 2.8,
        avgBoosts: 4.1,
        avgHealAmount: 132,
        avgWeaponsAcquired: 4.2,
        lv3GearPickups: 24,
        killToDbnoRatio: 0.88,
        headshotRate: 0.34,
        longestKill: 318,
        earlyDeathRate: 0.1,
        avgNearestTeammateAtDeathM: 64,
        bluezoneDeathCount: 1,
        selfKillCount: 0,
        totalFriendlyFireDamage: 12,
        avgWalkDistance: 2180,
        avgRideDistance: 1760,
        nonGunKills: 12,
        nonGunDamage: 980,
        enhancedStatsMatches: 68,
      },
      {
        accountId: 'account.bravo',
        pubgName: 'LaoWang_Medic',
        displayName: '老王',
        matchesPlayed: 71,
        wins: 16,
        winRate: 22.5,
        totalKills: 76,
        totalAssists: 62,
        totalDeaths: 54,
        kda: 2.56,
        totalDamage: 12860,
        avgDamage: 181.1,
        damageBarPct: 59,
        totalRevives: 44,
        compositeScore: 102.2,
        isMvp: false,
        avgThrowablePickups: 4.9,
        avgThrowablesUsed: 3.4,
        throwableUseRatio: 0.69,
        avgSmokePickups: 3.2,
        avgEndgameThrowablesUsed: 1.6,
        avgMedPickups: 4.6,
        avgBoostPickups: 4.9,
        avgHeals: 4.2,
        avgBoosts: 4.4,
        avgHealAmount: 186,
        avgWeaponsAcquired: 3.6,
        lv3GearPickups: 19,
        killToDbnoRatio: 0.74,
        headshotRate: 0.21,
        longestKill: 196,
        earlyDeathRate: 0.08,
        avgNearestTeammateAtDeathM: 38,
        bluezoneDeathCount: 0,
        selfKillCount: 0,
        totalFriendlyFireDamage: 0,
        avgWalkDistance: 2040,
        avgRideDistance: 1980,
        nonGunKills: 8,
        nonGunDamage: 625,
        enhancedStatsMatches: 71,
      },
      {
        accountId: 'account.charlie',
        pubgName: 'XiaoChen_RushB',
        displayName: '小陈',
        matchesPlayed: 56,
        wins: 12,
        winRate: 21.4,
        totalKills: 68,
        totalAssists: 34,
        totalDeaths: 49,
        kda: 2.08,
        totalDamage: 10120,
        avgDamage: 180.7,
        damageBarPct: 46,
        totalRevives: 14,
        compositeScore: 85.2,
        isMvp: false,
        avgThrowablePickups: 5.1,
        avgThrowablesUsed: 1.4,
        throwableUseRatio: 0.27,
        avgSmokePickups: 1.1,
        avgEndgameThrowablesUsed: 0.4,
        avgMedPickups: 2.8,
        avgBoostPickups: 3.3,
        avgHeals: 2.4,
        avgBoosts: 3.0,
        avgHealAmount: 98,
        avgWeaponsAcquired: 4.5,
        lv3GearPickups: 14,
        killToDbnoRatio: 0.71,
        headshotRate: 0.24,
        longestKill: 164,
        earlyDeathRate: 0.29,
        avgNearestTeammateAtDeathM: 148,
        bluezoneDeathCount: 3,
        selfKillCount: 1,
        totalFriendlyFireDamage: 46,
        avgWalkDistance: 2490,
        avgRideDistance: 1210,
        nonGunKills: 6,
        nonGunDamage: 510,
        enhancedStatsMatches: 56,
      },
      {
        accountId: 'account.delta',
        pubgName: '91_MrDeng',
        displayName: '邓先森',
        matchesPlayed: 42,
        wins: 9,
        winRate: 21.4,
        totalKills: 40,
        totalAssists: 28,
        totalDeaths: 34,
        kda: 2.0,
        totalDamage: 6390,
        avgDamage: 152.1,
        damageBarPct: 29,
        totalRevives: 11,
        compositeScore: 79.9,
        isMvp: false,
        avgThrowablePickups: 3.8,
        avgThrowablesUsed: 2.5,
        throwableUseRatio: 0.66,
        avgSmokePickups: 1.9,
        avgEndgameThrowablesUsed: 1.0,
        avgMedPickups: 2.9,
        avgBoostPickups: 3.7,
        avgHeals: 2.7,
        avgBoosts: 3.5,
        avgHealAmount: 114,
        avgWeaponsAcquired: 3.7,
        lv3GearPickups: 11,
        killToDbnoRatio: 0.68,
        headshotRate: 0.18,
        longestKill: 214,
        earlyDeathRate: 0.12,
        avgNearestTeammateAtDeathM: 52,
        bluezoneDeathCount: 1,
        selfKillCount: 0,
        totalFriendlyFireDamage: 0,
        avgWalkDistance: 1880,
        avgRideDistance: 2340,
        nonGunKills: 4,
        nonGunDamage: 380,
        enhancedStatsMatches: 42,
      },
    ],
    nonGun: {
      throwable: {
        category: 'throwable',
        title: '道具战果',
        badge: '爆破狂魔',
        kills: 19,
        damage: 1642,
        chips: [
          { label: '破片手雷', value: 12 },
          { label: '燃烧瓶', value: 4 },
          { label: '铁拳', value: 2 },
          { label: 'C4 炸药', value: 1 },
        ],
        defaultStory: '全队本月投掷物淘汰 19 人，累计造成 1,642 伤害，主力为破片手雷。',
      },
      melee: {
        category: 'melee',
        title: '冷兵器战果',
        badge: '整活大师',
        kills: 4,
        damage: 418,
        chips: [
          { label: '平底锅', value: 2 },
          { label: '十字弩', value: 1 },
          { label: '撬棍', value: 1 },
        ],
        defaultStory: '本月冷兵器与十字弩淘汰 4 人，累计伤害 418，平底锅立下汗马功劳。',
      },
      vehicle: {
        category: 'vehicle',
        title: '载具战果',
        badge: '秋名山车神',
        kills: 7,
        damage: 685,
        chips: [
          { label: '碾压撞杀', value: 5 },
          { label: '扫爆载具', value: 2 },
          { label: '炸毁载具', value: 9 },
        ],
        defaultStory: '本月载具淘汰 7 人（撞杀 5 / 爆炸 2），累计伤害 685，炸毁载具 9 辆。',
      },
    },
  },
  review: {
    source: 'rules',
    playerReviews: [
      {
        accountId: 'account.alpha',
        roleTag: '火力核心',
        badge: '全队支柱',
        loot: '场均药/能量拾 3.1/4.5、烟雾 2.3 颗、拾取三级甲/头/包 24 次；投掷物拾 5.4 用 3.8（转化率 70%）。',
        fight: '出战 68 局赢 16 鸡，场均 321 伤、KDA 3.49（爆头 34%），早死率 10%、阵亡距队友均距 64m。',
        advice: '整体攻防节奏稳定，下月保持与队友的交叉架枪和道具沟通，冲击更高胜率。',
      },
      {
        accountId: 'account.bravo',
        roleTag: '战地神医',
        badge: '续航支柱',
        loot: '场均药/能量拾 4.6/4.9、烟雾 3.2 颗、拾取三级甲/头/包 19 次；投掷物拾 4.9 用 3.4（转化率 69%）。',
        fight: '出战 71 局赢 16 鸡，场均 181 伤、KDA 2.56（救援 44 次），早死率 8%、阵亡距队友均距 38m。',
        advice: '团队保障拉满，下月可在中距离交叉补枪上再果断一步，提升队伍终结效率。',
      },
      {
        accountId: 'account.charlie',
        roleTag: '突击先锋',
        badge: '仓鼠屯雷',
        loot: '场均药/能量拾 2.8/3.3、烟雾 1.1 颗、拾取三级甲/头/包 14 次；投掷物拾 5.1 用 1.4（转化率 27%）。',
        fight: '出战 56 局赢 12 鸡，场均 181 伤、KDA 2.08，早死率 29%、阵亡距队友均距 148m，毒圈倒地 3 次。',
        advice: '投掷物转化率仅 27%，接战与决赛圈主动封烟压雷；收紧与队友距离至 80m 内互架。',
      },
      {
        accountId: 'account.delta',
        roleTag: '稳健转移',
        badge: '公路管家',
        loot: '场均药/能量拾 2.9/3.7、烟雾 1.9 颗、拾取三级甲/头/包 11 次；投掷物拾 3.8 用 2.5（转化率 66%）。',
        fight: '出战 42 局赢 9 鸡，场均 152 伤、KDA 2.00（爆头 18%），转点均行 2.3km、阵亡距队友均距 52m。',
        advice: '转移节奏稳健，下月可多参与正面拉枪换血，配合主力扩大中期击倒优势。',
      },
    ],
    funStories: {
      throwable: '全队本月投掷物淘汰 19 人，累计造成 1,642 伤害，主力为破片手雷。',
      melee: '本月冷兵器与十字弩淘汰 4 人，累计伤害 418，平底锅立下汗马功劳。',
      vehicle: '本月载具淘汰 7 人（撞杀 5 / 爆炸 2），累计伤害 685，炸毁载具 9 辆。',
    },
  },
};

async function renderDailyVariant(
  renderer: PlaywrightCardRenderer,
  vm: DailySummaryCardViewModel,
  outputPath: string,
): Promise<void> {
  const startedAt = Date.now();
  const pngBuffer = await renderer.renderDailySummary(vm);
  await writeFile(outputPath, pngBuffer);

  const width = pngBuffer.readUInt32BE(16);
  const height = pngBuffer.readUInt32BE(20);
  const elapsedMs = Date.now() - startedAt;
  const sizeKb = (pngBuffer.length / 1024).toFixed(1);

  console.log(
    `Generated daily summary preview: ${outputPath} (${width}x${height}px, ${sizeKb} KB, ${elapsedMs}ms)`,
  );
}

async function renderMonthlyVariant(
  renderer: PlaywrightCardRenderer,
  vm: MonthlyReportCardViewModel,
  outputPath: string,
): Promise<void> {
  const startedAt = Date.now();
  const pngBuffer = await renderer.renderMonthlySummary(vm);
  await writeFile(outputPath, pngBuffer);

  const width = pngBuffer.readUInt32BE(16);
  const height = pngBuffer.readUInt32BE(20);
  const elapsedMs = Date.now() - startedAt;
  const sizeKb = (pngBuffer.length / 1024).toFixed(1);

  console.log(
    `Generated monthly summary preview: ${outputPath} (${width}x${height}px, ${sizeKb} KB, ${elapsedMs}ms)`,
  );
}

const previewLogger = {
  warn: (msg: string): void => {
    console.warn(`[preview-llm] ${msg}`);
  },
};

function trimToUndefined(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.hostname.trim().length > 0
    );
  } catch {
    return false;
  }
}

function redactUrlForError(value: string): string {
  try {
    const parsed = new URL(value);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '[invalid-url]';
  }
}

function parseIntInRange(
  name: string,
  raw: string | undefined,
  defaultValue: number,
  min: number,
  max: number,
): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = trimToUndefined(raw);
  if (trimmed === undefined) {
    return { ok: true, value: defaultValue };
  }
  if (!/^-?\d+$/.test(trimmed)) {
    return { ok: false, error: `- ${name}: expected integer in ${min}..${max}` };
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    return { ok: false, error: `- ${name}: must be an integer between ${min} and ${max}` };
  }
  return { ok: true, value: parsed };
}

function loadPreviewLlmConfig(env: NodeJS.ProcessEnv): LlmConfig {
  const errors: string[] = [];
  const baseUrl = trimToUndefined(env.LLM_BASE_URL);
  const apiKey = trimToUndefined(env.LLM_API_KEY);
  const model = trimToUndefined(env.LLM_MODEL);
  const extraPrompt = trimToUndefined(env.LLM_EXTRA_PROMPT);
  const httpProxy = trimToUndefined(env.LLM_HTTP_PROXY);

  if (!baseUrl) {
    errors.push('- LLM_BASE_URL: is required when --llm is specified');
  } else if (!isValidHttpUrl(baseUrl)) {
    errors.push(`- LLM_BASE_URL: invalid URL "${redactUrlForError(baseUrl)}"`);
  }
  if (!apiKey) {
    errors.push('- LLM_API_KEY: is required when --llm is specified');
  }
  if (!model) {
    errors.push('- LLM_MODEL: is required when --llm is specified');
  }
  if (extraPrompt !== undefined && extraPrompt.length > 300) {
    errors.push(`- LLM_EXTRA_PROMPT: must be at most 300 characters (got ${extraPrompt.length})`);
  }
  if (httpProxy !== undefined && !isValidHttpUrl(httpProxy)) {
    errors.push(`- LLM_HTTP_PROXY: invalid proxy URL "${redactUrlForError(httpProxy)}"`);
  }

  const scopeResult = z
    .enum(LLM_SCOPES)
    .default('both')
    .safeParse(trimToUndefined(env.LLM_SCOPE));
  if (!scopeResult.success) {
    errors.push(`- LLM_SCOPE: must be one of ${LLM_SCOPES.join(', ')}`);
  }

  const styleResult = z
    .enum(LLM_STYLES)
    .default('balanced')
    .safeParse(trimToUndefined(env.LLM_STYLE));
  if (!styleResult.success) {
    errors.push(`- LLM_STYLE: must be one of ${LLM_STYLES.join(', ')}`);
  }

  const timeoutResult = parseIntInRange('LLM_TIMEOUT_MS', env.LLM_TIMEOUT_MS, 15_000, 3_000, 60_000);
  if (!timeoutResult.ok) {
    errors.push(timeoutResult.error);
  }

  const retriesResult = parseIntInRange('LLM_MAX_RETRIES', env.LLM_MAX_RETRIES, 1, 0, 2);
  if (!retriesResult.ok) {
    errors.push(retriesResult.error);
  }

  if (errors.length > 0) {
    throw new Error(
      `Missing or invalid LLM environment variables for --llm preview:\n${errors.join('\n')}\nTip: run with \`node --env-file=.env --import tsx scripts/preview-card.ts --llm\` or export LLM_* vars first.`,
    );
  }

  return {
    baseUrl: baseUrl!,
    apiKey: apiKey!,
    model: model!,
    scope: scopeResult.data!,
    style: styleResult.data!,
    timeoutMs: timeoutResult.ok ? timeoutResult.value : 15_000,
    maxRetries: retriesResult.ok ? retriesResult.value : 1,
    ...(extraPrompt !== undefined ? { extraPrompt } : {}),
    ...(httpProxy !== undefined ? { httpProxy } : {}),
  };
}

function toMatchAdviceContext(vm: MatchReportViewModel): MatchAdviceContext {
  return {
    match: {
      matchId: vm.matchId,
      mapZh: vm.mapZh,
      mapEn: vm.mapEn,
      modeLabel: vm.modeLabel,
      rank: vm.rank,
      totalTeams: vm.totalTeams,
      durationSec: vm.durationSec,
    },
    squad: vm.members.map((member) => ({
      accountId: member.accountId,
      playerName: member.pubgName,
      ...(member.displayName !== undefined ? { displayName: member.displayName } : {}),
      isTracked: member.isTracked,
      kills: member.kills,
      assists: member.assists,
      dbnos: member.dbnos,
      damageDealt: member.damageDealt,
      revives: member.revives,
      survivalTimeSec: member.survivalTimeSec,
      headshotKills: member.headshotKills,
      longestKill: member.longestKill,
    })),
    highlights: vm.highlights,
    ruleFindings: [],
    telemetryDegraded: vm.telemetryDegraded,
  };
}

function toDailySummaryReviewContext(vm: DailySummaryCardViewModel): DailySummaryReviewContext {
  const firstMatch = vm.matches[0];
  const lastMatch = vm.matches[vm.matches.length - 1];
  return {
    gamingDate: vm.gamingDate,
    timezone: vm.timezone,
    sessionStartMs: firstMatch?.startedAtMs ?? 0,
    sessionEndMs: lastMatch?.finishedAtMs ?? 0,
    totalMatches: vm.totalMatches,
    totalWins: vm.totalWins,
    squadTotalKills: vm.squadTotalKills,
    squadTotalDamage: vm.squadTotalDamage,
    anyTelemetryDegraded: vm.anyTelemetryDegraded,
    matches: vm.matches,
    players: vm.players,
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const useLlm = args.includes('--llm');
  const isDaily = args.includes('--daily');
  const isMonthly = args.includes('--monthly');
  const isAll = args.includes('--all');
  const positionalArg = args.find(
    (arg) => arg !== '--llm' && arg !== '--daily' && arg !== '--monthly' && arg !== '--all',
  );

  let llmClient: OpenAiCompatLlmClient | null = null;
  let adviceProvider: ReturnType<typeof createAdviceProvider> | null = null;
  let dailyProvider: ReturnType<typeof createDailySummaryReviewProvider> | null = null;
  let monthlyProvider: ReturnType<typeof createMonthlySummaryReviewProvider> | null = null;

  if (useLlm) {
    const llmConfig = loadPreviewLlmConfig(process.env);
    const previewLlmConfig: LlmConfig = { ...llmConfig, scope: 'both' };
    llmClient = new OpenAiCompatLlmClient({
      baseUrl: previewLlmConfig.baseUrl,
      apiKey: previewLlmConfig.apiKey,
      model: previewLlmConfig.model,
      timeoutMs: previewLlmConfig.timeoutMs,
      maxRetries: previewLlmConfig.maxRetries,
      ...(previewLlmConfig.httpProxy ? { httpProxy: previewLlmConfig.httpProxy } : {}),
      logger: previewLogger,
    });
    adviceProvider = createAdviceProvider('llm', previewLogger, previewLlmConfig, { llmClient });
    dailyProvider = createDailySummaryReviewProvider('llm', previewLogger, previewLlmConfig, {
      llmClient,
    });
    monthlyProvider = createMonthlySummaryReviewProvider('llm', previewLogger, previewLlmConfig, {
      llmClient,
    });
    console.log(
      `Generating live LLM preview reviews (model=${previewLlmConfig.model}, style=${previewLlmConfig.style}, endpoint=${llmClient.endpointForLog})...`,
    );
  }

  const renderer = new PlaywrightCardRenderer({ idleTimeoutMs: 5_000 });

  const resolveMatchVm = async (vm: MatchReportViewModel): Promise<MatchReportViewModel> => {
    if (!adviceProvider) {
      return vm;
    }
    const advices = await adviceProvider.generate(toMatchAdviceContext(vm));
    return { ...vm, advices };
  };

  const resolveDailyVm = async (
    vm: DailySummaryCardViewModel,
  ): Promise<DailySummaryCardViewModel> => {
    if (!dailyProvider) {
      return vm;
    }
    const review = await dailyProvider.generate(toDailySummaryReviewContext(vm));
    return {
      ...vm,
      overallHeadline: review.overallHeadline ?? vm.overallHeadline,
      reviews: review.playerReviews.map((item) => ({
        accountId: item.accountId,
        playerName: item.playerName,
        tags: item.tags,
        comment: item.comment,
      })),
    };
  };

  const resolveMonthlyVm = async (
    vm: MonthlyReportCardViewModel,
  ): Promise<MonthlyReportCardViewModel> => {
    if (!monthlyProvider) {
      return vm;
    }
    const review = await monthlyProvider.generate(vm.summary);
    return {
      ...vm,
      review,
    };
  };

  try {
    if (isDaily) {
      const outputPath = resolve(process.cwd(), positionalArg ?? 'preview-daily-summary.png');
      const vm = await resolveDailyVm(MOCK_DAILY_SUMMARY);
      await renderDailyVariant(renderer, vm, outputPath);
      return;
    }

    if (isMonthly) {
      const outputPath = resolve(process.cwd(), positionalArg ?? 'preview-monthly-summary.png');
      const vm = await resolveMonthlyVm(MOCK_MONTHLY_SUMMARY);
      await renderMonthlyVariant(renderer, vm, outputPath);
      return;
    }

    if (isAll) {
      await renderVariant(
        renderer,
        await resolveMatchVm(MOCK_CHICKEN_DINNER_MATCH),
        resolve(process.cwd(), 'preview-card.png'),
      );
      await renderVariant(
        renderer,
        await resolveMatchVm(MOCK_RUNNER_UP_MATCH),
        resolve(process.cwd(), 'preview-card-runner-up.png'),
      );
      await renderVariant(
        renderer,
        await resolveMatchVm(MOCK_EARLY_DEATH_MATCH),
        resolve(process.cwd(), 'preview-card-early-death.png'),
      );
      await renderDailyVariant(
        renderer,
        await resolveDailyVm(MOCK_DAILY_SUMMARY),
        resolve(process.cwd(), 'preview-daily-summary.png'),
      );
      await renderMonthlyVariant(
        renderer,
        await resolveMonthlyVm(MOCK_MONTHLY_SUMMARY),
        resolve(process.cwd(), 'preview-monthly-summary.png'),
      );
      return;
    }

    const outputPath = resolve(process.cwd(), positionalArg ?? 'preview-card.png');
    const vm = await resolveMatchVm(MOCK_CHICKEN_DINNER_MATCH);
    await renderVariant(renderer, vm, outputPath);
  } finally {
    await renderer.close();
    if (llmClient) {
      await llmClient.close();
    }
  }
}

main().catch((err: unknown) => {
  console.error('Failed to render preview card:', err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
