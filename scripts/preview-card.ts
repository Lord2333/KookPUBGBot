import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { MatchReportViewModel } from '../src/render/card-html.js';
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

async function main(): Promise<void> {
  const outputPath = resolve(process.cwd(), process.argv[2] ?? 'preview-card.png');
  const renderer = new PlaywrightCardRenderer({ idleTimeoutMs: 5_000 });
  const startedAt = Date.now();

  try {
    const pngBuffer = await renderer.render(MOCK_CHICKEN_DINNER_MATCH);
    await writeFile(outputPath, pngBuffer);

    const width = pngBuffer.readUInt32BE(16);
    const height = pngBuffer.readUInt32BE(20);
    const elapsedMs = Date.now() - startedAt;
    const sizeKb = (pngBuffer.length / 1024).toFixed(1);

    console.log(
      `Generated preview card: ${outputPath} (${width}x${height}px, ${sizeKb} KB, ${elapsedMs}ms)`,
    );
  } finally {
    await renderer.close();
  }
}

main().catch((err: unknown) => {
  console.error('Failed to render preview card:', err);
  process.exitCode = 1;
});
