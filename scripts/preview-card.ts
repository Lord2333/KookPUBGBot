import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';
import { createDailySummaryReviewProvider } from '../src/advice/daily-summary-provider.js';
import type { DailySummaryReviewContext } from '../src/advice/daily-summary-types.js';
import { createAdviceProvider } from '../src/advice/factory.js';
import { OpenAiCompatLlmClient } from '../src/advice/llm-client.js';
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
  const isAll = args.includes('--all');
  const positionalArg = args.find((arg) => arg !== '--llm' && arg !== '--daily' && arg !== '--all');

  let llmClient: OpenAiCompatLlmClient | null = null;
  let adviceProvider: ReturnType<typeof createAdviceProvider> | null = null;
  let dailyProvider: ReturnType<typeof createDailySummaryReviewProvider> | null = null;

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

  try {
    if (isDaily) {
      const outputPath = resolve(process.cwd(), positionalArg ?? 'preview-daily-summary.png');
      const vm = await resolveDailyVm(MOCK_DAILY_SUMMARY);
      await renderDailyVariant(renderer, vm, outputPath);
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
