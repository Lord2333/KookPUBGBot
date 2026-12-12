import type { PlayerAdvice } from '../advice/types.js';
import type { FunHighlight, FunHighlightCategory } from '../pubg/types.js';
import { HEADER_BANNER_DATA_URIS, type HeaderBannerMood } from './banner-assets.js';

export type { HeaderBannerMood } from './banner-assets.js';

export const EARLY_DEATH_MAX_SURVIVAL_SEC = 300;
export const EARLY_DEATH_SMALL_LOBBY_MAX_SURVIVAL_SEC = 150;

export interface CardMemberRow {
  accountId: string;
  pubgName: string;
  displayName?: string;
  isTracked: boolean;
  isMvp: boolean;
  kills: number;
  assists: number;
  dbnos: number;
  damageDealt: number;
  revives: number;
  survivalTimeSec: number;
  headshotKills: number;
  longestKill: number;
}

export interface MatchReportViewModel {
  matchId: string;
  rank: number;
  totalTeams: number;
  mapZh: string;
  mapEn: string;
  modeLabel: string;
  durationSec: number;
  finishedAtText: string;
  members: CardMemberRow[];
  highlights: FunHighlight[];
  advices: PlayerAdvice[];
  telemetryDegraded: boolean;
}

interface RankThemeMeta {
  className: 'theme-chicken' | 'theme-top10' | 'theme-default';
  badgeText: string;
  subText: string;
  accent: string;
  accentBright: string;
  accentSoft: string;
  accentBorder: string;
  headerGlow: string;
  headlineColor: string;
}

interface HighlightVisualMeta {
  className: string;
  svg: string;
}

const POSITIVE_ADVICE_TAGS = new Set(['输出核心', '救人先锋', '发挥稳定']);
const WARNING_ADVICE_TAGS = new Set([
  '前期出局',
  '脱离队伍',
  '收边偏晚',
  '决赛圈缺投掷',
  '输出偏低',
]);

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function safeNonNegativeInt(value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.round(value);
}

function formatDurationChinese(seconds: number): string {
  const total = safeNonNegativeInt(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}分${String(secs).padStart(2, '0')}秒`;
}

function formatSurvivalTime(seconds: number): string {
  const total = safeNonNegativeInt(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function resolveHeaderBannerMood(
  vm: Pick<MatchReportViewModel, 'rank' | 'members'> & { totalTeams?: number },
): HeaderBannerMood | null {
  const safeRank = Number.isFinite(vm.rank) && vm.rank > 0 ? Math.round(vm.rank) : 0;
  if (safeRank === 1) {
    return 'chicken';
  }
  if (safeRank === 2) {
    return 'runner_up';
  }

  const trackedMembers = vm.members.filter((m) => m.isTracked);
  const relevantMembers = trackedMembers.length > 0 ? trackedMembers : vm.members;
  if (relevantMembers.length === 0) {
    return null;
  }

  let maxSurvivalSec = 0;
  for (const member of relevantMembers) {
    const survival = safeNonNegativeInt(member.survivalTimeSec);
    if (survival > maxSurvivalSec) {
      maxSurvivalSec = survival;
    }
  }

  const safeTeams =
    vm.totalTeams !== undefined && Number.isFinite(vm.totalTeams) && vm.totalTeams > 0
      ? Math.round(vm.totalTeams)
      : 0;
  const earlyDeathThresholdSec =
    safeTeams > 0 && safeTeams <= 10
      ? EARLY_DEATH_SMALL_LOBBY_MAX_SURVIVAL_SEC
      : EARLY_DEATH_MAX_SURVIVAL_SEC;

  if (maxSurvivalSec <= earlyDeathThresholdSec) {
    return 'early_death';
  }

  return null;
}

function resolveRankTheme(
  rank: number,
  totalTeams: number,
  bannerMood: HeaderBannerMood | null,
): RankThemeMeta {
  const safeRank = Number.isFinite(rank) && rank > 0 ? Math.round(rank) : 0;
  const safeTeams = Number.isFinite(totalTeams) && totalTeams > 0 ? Math.round(totalTeams) : 0;
  const isSmallLobby = safeTeams > 0 && safeTeams <= 10;
  const teamFraction = safeTeams > 0 ? `第 ${safeRank || '-'} / ${safeTeams} 队` : `第 ${safeRank || '-'} 名`;

  if (safeRank === 1) {
    return {
      className: 'theme-chicken',
      badgeText: '大吉大利 · 吃鸡',
      subText: teamFraction,
      accent: '#f5b942',
      accentBright: '#ffd97d',
      accentSoft: 'rgba(245, 185, 66, 0.16)',
      accentBorder: 'rgba(245, 185, 66, 0.5)',
      headerGlow:
        'linear-gradient(112deg, rgba(245, 185, 66, 0.24) 0%, rgba(245, 185, 66, 0.08) 38%, rgba(20, 25, 35, 0.02) 64%, rgba(245, 185, 66, 0.1) 100%)',
      headlineColor: '#ffd97d',
    };
  }
  if (bannerMood === 'runner_up') {
    return {
      className: 'theme-top10',
      badgeText: '一步之遥 · 惜败第二',
      subText: teamFraction,
      accent: '#cbd5e1',
      accentBright: '#f1f5f9',
      accentSoft: 'rgba(148, 163, 184, 0.16)',
      accentBorder: 'rgba(203, 213, 225, 0.42)',
      headerGlow:
        'linear-gradient(116deg, rgba(148, 163, 184, 0.2) 0%, rgba(100, 116, 139, 0.08) 44%, rgba(20, 25, 35, 0.02) 76%)',
      headlineColor: '#e2e8f0',
    };
  }
  if (bannerMood === 'early_death') {
    const className: RankThemeMeta['className'] =
      !isSmallLobby && safeRank >= 2 && safeRank <= 10 ? 'theme-top10' : 'theme-default';
    return {
      className,
      badgeText: '落地成盒 · 光速出局',
      subText: teamFraction,
      accent: '#60a5fa',
      accentBright: '#93c5fd',
      accentSoft: 'rgba(96, 165, 250, 0.15)',
      accentBorder: 'rgba(96, 165, 250, 0.4)',
      headerGlow:
        'linear-gradient(116deg, rgba(59, 130, 246, 0.2) 0%, rgba(30, 58, 138, 0.12) 46%, rgba(20, 25, 35, 0.02) 78%)',
      headlineColor: '#bfdbfe',
    };
  }
  if (!isSmallLobby && safeRank >= 2 && safeRank <= 10) {
    return {
      className: 'theme-top10',
      badgeText: '前十突围',
      subText: teamFraction,
      accent: '#f59e0b',
      accentBright: '#fbbf24',
      accentSoft: 'rgba(245, 158, 11, 0.14)',
      accentBorder: 'rgba(245, 158, 11, 0.36)',
      headerGlow:
        'linear-gradient(118deg, rgba(245, 158, 11, 0.19) 0%, rgba(245, 158, 11, 0.05) 42%, rgba(20, 25, 35, 0) 76%)',
      headlineColor: '#f8fafc',
    };
  }
  return {
    className: 'theme-default',
    badgeText: '战局复盘',
    subText: teamFraction,
    accent: '#38bdf8',
    accentBright: '#7dd3fc',
    accentSoft: 'rgba(56, 189, 248, 0.12)',
    accentBorder: 'rgba(56, 189, 248, 0.32)',
    headerGlow:
      'linear-gradient(118deg, rgba(56, 189, 248, 0.15) 0%, rgba(56, 189, 248, 0.04) 42%, rgba(20, 25, 35, 0) 76%)',
    headlineColor: '#f8fafc',
  };
}

// Inline SVGs intentionally omit `xmlns` (valid in HTML5) to keep zero http:// strings offline.
const ICON_CROWN = `<svg class="icon-crown" viewBox="0 0 24 24" fill="none" aria-hidden="true">
  <path d="M3 18h18l-1.5-10-4.5 4-3-6-3 6-4.5-4L3 18Z" fill="currentColor" fill-opacity="0.22" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>
  <path d="M4 20.5h16" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>
</svg>`;

const ICON_SHIELD = `<svg class="icon-shield" viewBox="0 0 24 24" fill="none" aria-hidden="true">
  <path d="M12 3 4.5 6.2v5.4c0 4.6 3.1 8.5 7.5 9.9 4.4-1.4 7.5-5.3 7.5-9.9V6.2L12 3Z" fill="currentColor" fill-opacity="0.18" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>
  <path d="m9 12 2 2 4-4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

const ICON_STAR = `<svg class="icon-star" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
  <path d="M10 1.8 12.5 6.9l5.6.8-4.05 3.95.96 5.58L10 14.6l-5.01 2.63.96-5.58L1.9 7.7l5.6-.8L10 1.8Z"/>
</svg>`;

const ICON_MAP = `<svg class="icon-meta" viewBox="0 0 20 20" fill="none" aria-hidden="true">
  <path d="M10 17.5s5.5-4.7 5.5-9.2a5.5 5.5 0 1 0-11 0c0 4.5 5.5 9.2 5.5 9.2Z" stroke="currentColor" stroke-width="1.6"/>
  <circle cx="10" cy="8.3" r="2" fill="currentColor"/>
</svg>`;

const ICON_CLOCK = `<svg class="icon-meta" viewBox="0 0 20 20" fill="none" aria-hidden="true">
  <circle cx="10" cy="10" r="7.2" stroke="currentColor" stroke-width="1.6"/>
  <path d="M10 6.2V10l2.6 1.6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

const ICON_INFO = `<svg class="icon-meta" viewBox="0 0 20 20" fill="none" aria-hidden="true">
  <circle cx="10" cy="10" r="7.5" stroke="currentColor" stroke-width="1.6"/>
  <path d="M10 6.6v4.1M10 13.6h.01" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>
</svg>`;

const HIGHLIGHT_VISUALS: Record<FunHighlightCategory, HighlightVisualMeta> = {
  throwable: {
    className: 'hl-throwable',
    // Grenade icon
    svg: `<svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="7" y="8.5" width="10" height="12" rx="4.5" fill="currentColor" fill-opacity="0.18" stroke="currentColor" stroke-width="1.8"/>
      <path d="M9.5 8.5V6h5v2.5M14.5 6h2.8l1.2 2.2M7.3 13.5h9.4M7.3 16.5h9.4M12 8.5v12" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>`,
  },
  vehicle: {
    className: 'hl-vehicle',
    // Tactical off-road vehicle icon
    svg: `<svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M4 14.5v-2.2l2.1-4.8c.3-.6.9-1 1.6-1h8.6c.7 0 1.3.4 1.6 1l2.1 4.8v2.2c0 .8-.7 1.5-1.5 1.5h-13c-.8 0-1.5-.7-1.5-1.5Z" fill="currentColor" fill-opacity="0.18" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>
      <circle cx="7.5" cy="17.5" r="2" stroke="currentColor" stroke-width="1.8"/>
      <circle cx="16.5" cy="17.5" r="2" stroke="currentColor" stroke-width="1.8"/>
      <path d="M6.5 11.5h11" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
    </svg>`,
  },
  melee: {
    className: 'hl-melee',
    // Frying pan icon
    svg: `<svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="9.8" cy="10.2" r="5.8" fill="currentColor" fill-opacity="0.2" stroke="currentColor" stroke-width="1.8"/>
      <circle cx="9.8" cy="10.2" r="2.8" stroke="currentColor" stroke-width="1.3" stroke-opacity="0.7"/>
      <path d="m14.2 14.5 5.6 5.6" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/>
    </svg>`,
  },
  crossbow: {
    className: 'hl-crossbow',
    // Crossbow icon
    svg: `<svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M5 12c3.5-5 10.5-5 14 0" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>
      <path d="M5 12 12 15.5 19 12" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>
      <path d="M12 4.5v15M9.8 6.8 12 4.5l2.2 2.3" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>`,
  },
  friendly_fire: {
    className: 'hl-friendly-fire',
    // Warning triangle icon
    svg: `<svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M10.7 4.4 2.9 18a1.5 1.5 0 0 0 1.3 2.2h15.6a1.5 1.5 0 0 0 1.3-2.2L13.3 4.4a1.5 1.5 0 0 0-2.6 0Z" fill="currentColor" fill-opacity="0.18" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>
      <path d="M12 9.2v4.8M12 16.9h.01" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
    </svg>`,
  },
  longest_kill: {
    className: 'hl-longest-kill',
    // Sniper scope / crosshair icon
    svg: `<svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="7.2" fill="currentColor" fill-opacity="0.14" stroke="currentColor" stroke-width="1.8"/>
      <circle cx="12" cy="12" r="2.2" fill="currentColor"/>
      <path d="M12 2.5v4.2M12 17.3v4.2M2.5 12h4.2M17.3 12h4.2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>
    </svg>`,
  },
  unusual_death: {
    className: 'hl-unusual-death',
    // Skull icon
    svg: `<svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M12 3.8c-4.4 0-7.6 3-7.6 7 0 2.4 1.1 4.4 2.8 5.6v2.6c0 .7.5 1.2 1.2 1.2h7.2c.7 0 1.2-.5 1.2-1.2v-2.6c1.7-1.2 2.8-3.2 2.8-5.6 0-4-3.2-7-7.6-7Z" fill="currentColor" fill-opacity="0.18" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>
      <circle cx="9.2" cy="11.2" r="1.4" fill="currentColor"/>
      <circle cx="14.8" cy="11.2" r="1.4" fill="currentColor"/>
      <path d="M10.2 20.2v-2.2M13.8 20.2v-2.2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
    </svg>`,
  },
};

function renderMemberRow(member: CardMemberRow, maxSquadDamage: number): string {
  const rowClasses = [
    'member-row',
    member.isTracked ? 'member-tracked' : 'member-random',
    member.isMvp ? 'member-mvp' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const safeDamage = safeNonNegativeInt(member.damageDealt);
  const damagePct =
    maxSquadDamage > 0
      ? Math.min(100, Math.max(0, Math.round((safeDamage / maxSquadDamage) * 1000) / 10))
      : 0;
  const safeKills = safeNonNegativeInt(member.kills);
  const safeAssists = safeNonNegativeInt(member.assists);
  const safeDbnos = safeNonNegativeInt(member.dbnos);
  const safeRevives = safeNonNegativeInt(member.revives);
  const safeHeadshots = safeNonNegativeInt(member.headshotKills);
  const safeLongestKill = safeNonNegativeInt(member.longestKill);

  const escapedPubgName = escapeHtml(member.pubgName);
  const trimmedDisplayName = member.displayName?.trim();
  const displayNameHtml =
    member.isTracked && trimmedDisplayName
      ? `<span class="badge-display-name">${escapeHtml(trimmedDisplayName)}</span>`
      : '';
  const roleBadgeHtml = member.isTracked
    ? `<span class="tracked-star" title="好友">${ICON_STAR}</span>`
    : `<span class="badge-random">路人</span>`;
  const mvpBadgeHtml = member.isMvp ? `<span class="badge-mvp">MVP</span>` : '';

  const subBadges: string[] = [];
  if (safeHeadshots > 0) {
    subBadges.push(`<span class="micro-badge micro-hs">爆头 ${safeHeadshots}</span>`);
  }
  if (safeLongestKill > 0) {
    subBadges.push(`<span class="micro-badge micro-dist">最远 ${safeLongestKill}m</span>`);
  }
  const subRowHtml =
    subBadges.length > 0 ? `<div class="player-sub-badges">${subBadges.join('')}</div>` : '';

  return `<div class="${rowClasses}">
    <div class="cell-player">
      <div class="player-main-line">
        ${roleBadgeHtml}
        <span class="player-name">${escapedPubgName}</span>
        ${displayNameHtml}
        ${mvpBadgeHtml}
      </div>
      ${subRowHtml}
    </div>
    <div class="cell-num cell-ka">
      <span class="ka-kills">${safeKills}</span><span class="ka-sep">/</span><span class="ka-assists">${safeAssists}</span>
    </div>
    <div class="cell-num">${safeDbnos}</div>
    <div class="cell-damage">
      <div class="damage-top">
        <span class="damage-value">${safeDamage}</span>
      </div>
      <div class="damage-track">
        <div class="damage-fill" style="width: ${damagePct}%"></div>
      </div>
    </div>
    <div class="cell-num">${safeRevives}</div>
    <div class="cell-num cell-survival">${formatSurvivalTime(member.survivalTimeSec)}</div>
  </div>`;
}

function renderHighlightsSection(highlights: readonly FunHighlight[]): string {
  if (highlights.length === 0) {
    return '';
  }

  const gridClass = highlights.length === 1 ? 'highlights-grid single-col' : 'highlights-grid';
  const cardsHtml = highlights
    .map((item) => {
      const visual = HIGHLIGHT_VISUALS[item.category] ?? HIGHLIGHT_VISUALS.throwable;
      return `<article class="highlight-card ${visual.className}">
        <div class="highlight-icon">${visual.svg}</div>
        <div class="highlight-body">
          <div class="highlight-header">
            <span class="highlight-pill">${escapeHtml(item.title)}</span>
            <span class="highlight-player">${escapeHtml(item.playerName)}</span>
          </div>
          <p class="highlight-desc">${escapeHtml(item.description)}</p>
        </div>
      </article>`;
    })
    .join('\n');

  return `<section class="section highlights-section" data-section="highlights">
    <div class="section-head">
      <h2 class="section-title">高光名场面</h2>
      <span class="section-tag">MATCH HIGHLIGHTS</span>
    </div>
    <div class="${gridClass}">
      ${cardsHtml}
    </div>
  </section>`;
}

function getAdviceTagClass(tag: string): string {
  if (POSITIVE_ADVICE_TAGS.has(tag)) {
    return 'advice-tag advice-tag-positive';
  }
  if (WARNING_ADVICE_TAGS.has(tag)) {
    return 'advice-tag advice-tag-warn';
  }
  return 'advice-tag advice-tag-neutral';
}

function renderAdviceSection(advices: readonly PlayerAdvice[]): string {
  if (advices.length === 0) {
    return '';
  }

  const rowsHtml = advices
    .map((advice) => {
      const tagsHtml =
        advice.tags.length > 0
          ? `<div class="advice-tags">${advice.tags
              .map((tag) => `<span class="${getAdviceTagClass(tag)}">${escapeHtml(tag)}</span>`)
              .join('')}</div>`
          : '';
      return `<article class="advice-item">
        <div class="advice-top">
          <span class="advice-player">${escapeHtml(advice.playerName)}</span>
          ${tagsHtml}
        </div>
        <p class="advice-summary">${escapeHtml(advice.summary)}</p>
      </article>`;
    })
    .join('\n');

  return `<section class="section advice-section" data-section="advices">
    <div class="section-head">
      <h2 class="section-title">赛后复盘建议</h2>
      <span class="section-tag">TACTICAL REVIEW</span>
    </div>
    <div class="advice-list">
      ${rowsHtml}
    </div>
  </section>`;
}

const CARD_STYLES = `
  *, *::before, *::after {
    box-sizing: border-box;
  }

  html, body {
    margin: 0;
    padding: 0;
    width: 960px;
    background: #0c0f14;
    color: #e6ecf5;
    font-family: 'Noto Sans CJK SC', 'Noto Sans SC', 'Noto Serif CJK SC', 'PingFang SC', 'Microsoft YaHei', sans-serif;
    font-variant-numeric: tabular-nums;
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
  }

  #card-root {
    width: 960px;
    max-width: 960px;
    padding: 20px;
    background: #0c0f14;
    overflow: hidden;
  }

  .hud-shell {
    background: #141923;
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 14px;
    overflow: hidden;
    box-shadow: 0 18px 40px rgba(0, 0, 0, 0.45);
  }

  .top-accent-bar {
    height: 4px;
    width: 100%;
    background: linear-gradient(90deg, var(--accent) 0%, var(--accent-bright) 48%, rgba(255, 255, 255, 0.08) 100%);
  }

  .top-accent-bar.accent-chicken {
    height: 5px;
    background: linear-gradient(90deg, #d97706 0%, #f5b942 28%, #fff0b8 56%, #f5b942 78%, rgba(245, 185, 66, 0.25) 100%);
    box-shadow: 0 2px 16px rgba(245, 185, 66, 0.45);
  }

  .card-header {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 20px;
    padding: 22px 24px 20px;
    background-image: var(--header-glow);
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    overflow: hidden;
  }

  .card-header.has-banner {
    min-height: 164px;
    padding: 24px 24px 22px;
  }

  .header-banner-layer {
    position: absolute;
    inset: 0;
    pointer-events: none;
    overflow: hidden;
    z-index: 0;
  }

  .header-banner-art {
    position: absolute;
    top: -4px;
    bottom: -4px;
    left: 56%;
    transform: translateX(-50%);
    width: 340px;
    background-size: contain;
    background-position: center bottom;
    background-repeat: no-repeat;
    opacity: 0.94;
    -webkit-mask-image: linear-gradient(90deg, transparent 0%, rgba(0, 0, 0, 0.8) 16%, #000 30%, #000 72%, rgba(0, 0, 0, 0.8) 86%, transparent 100%);
    mask-image: linear-gradient(90deg, transparent 0%, rgba(0, 0, 0, 0.8) 16%, #000 30%, #000 72%, rgba(0, 0, 0, 0.8) 86%, transparent 100%);
  }

  .card-header.banner-chicken .header-banner-art {
    top: -6px;
    bottom: -6px;
    width: 360px;
    filter: drop-shadow(0 0 22px rgba(245, 185, 66, 0.22));
  }

  .card-header.banner-runner-up .header-banner-art {
    opacity: 0.88;
    filter: saturate(0.95) drop-shadow(0 0 18px rgba(148, 163, 184, 0.16));
  }

  .card-header.banner-early-death .header-banner-art {
    opacity: 0.9;
    filter: drop-shadow(0 0 18px rgba(59, 130, 246, 0.2));
  }

  .header-banner-fx {
    position: absolute;
    inset: 0;
    z-index: 1;
  }

  .header-banner-fx svg {
    width: 100%;
    height: 100%;
    display: block;
  }

  .card-header.banner-chicken .header-banner-fx {
    background:
      radial-gradient(ellipse 300px 150px at 56% 52%, rgba(255, 217, 125, 0.15) 0%, rgba(245, 185, 66, 0.04) 55%, transparent 80%),
      radial-gradient(ellipse 220px 140px at 8% 50%, rgba(245, 185, 66, 0.14) 0%, transparent 72%);
  }

  .card-header.banner-runner-up .header-banner-fx {
    background:
      radial-gradient(ellipse 320px 150px at 56% 40%, rgba(148, 163, 184, 0.14) 0%, rgba(100, 116, 139, 0.04) 58%, transparent 80%),
      linear-gradient(180deg, rgba(15, 23, 42, 0.18) 0%, rgba(15, 23, 42, 0.35) 100%);
  }

  .card-header.banner-early-death .header-banner-fx {
    background:
      radial-gradient(ellipse 290px 150px at 56% 36%, rgba(59, 130, 246, 0.18) 0%, rgba(30, 58, 138, 0.06) 56%, transparent 82%),
      linear-gradient(180deg, rgba(10, 15, 28, 0.12) 0%, rgba(10, 15, 28, 0.34) 100%);
  }

  .header-left {
    position: relative;
    z-index: 2;
    display: flex;
    align-items: center;
    gap: 18px;
    min-width: 0;
    flex: 1;
  }

  .rank-emblem {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    min-width: 96px;
    padding: 10px 14px;
    border-radius: 12px;
    background: var(--accent-soft);
    border: 1px solid var(--accent-border);
    color: var(--accent);
    flex-shrink: 0;
    backdrop-filter: blur(4px);
  }

  .card-header.banner-chicken .rank-emblem {
    box-shadow: 0 0 24px rgba(245, 185, 66, 0.24), inset 0 1px 0 rgba(255, 240, 184, 0.3);
  }

  .rank-emblem .icon-crown,
  .rank-emblem .icon-shield {
    width: 24px;
    height: 24px;
    margin-bottom: 2px;
  }

  .rank-number {
    font-size: 34px;
    line-height: 1.05;
    font-weight: 800;
    letter-spacing: -0.02em;
    color: var(--accent-bright);
  }

  .header-info {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
  }

  .headline-row {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    min-width: 0;
  }

  .rank-headline {
    font-size: 22px;
    font-weight: 800;
    letter-spacing: 0.02em;
    color: var(--headline-color, #f8fafc);
    text-shadow: 0 2px 10px rgba(12, 15, 20, 0.85);
  }

  .card-header.banner-chicken .rank-headline {
    text-shadow: 0 0 18px rgba(245, 185, 66, 0.38), 0 2px 10px rgba(12, 15, 20, 0.85);
  }

  .rank-fraction-pill {
    display: inline-flex;
    align-items: center;
    padding: 3px 10px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 700;
    background: var(--accent-soft);
    border: 1px solid var(--accent-border);
    color: var(--accent-bright);
    backdrop-filter: blur(4px);
  }

  .map-mode-row {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
    flex-wrap: wrap;
  }

  .map-group {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    max-width: 280px;
    text-shadow: 0 1px 8px rgba(12, 15, 20, 0.9);
  }

  .icon-meta {
    width: 15px;
    height: 15px;
    color: #94a3b8;
    flex-shrink: 0;
  }

  .map-zh {
    font-size: 15px;
    font-weight: 700;
    color: #e2e8f0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .map-en {
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: #7c8ba1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .mode-pill {
    display: inline-flex;
    align-items: center;
    padding: 2px 9px;
    border-radius: 6px;
    font-size: 12px;
    font-weight: 600;
    color: #cbd5e1;
    background: rgba(12, 15, 20, 0.58);
    border: 1px solid rgba(255, 255, 255, 0.11);
    max-width: 180px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    backdrop-filter: blur(4px);
  }

  .header-right {
    position: relative;
    z-index: 2;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 10px;
    flex-shrink: 0;
  }

  .squad-kpi-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .kpi-chip {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    min-width: 72px;
    padding: 6px 10px;
    border-radius: 8px;
    background: rgba(12, 15, 20, 0.72);
    border: 1px solid rgba(255, 255, 255, 0.09);
    backdrop-filter: blur(4px);
  }

  .kpi-label {
    font-size: 11px;
    color: #7c8ba1;
    line-height: 1.2;
  }

  .kpi-val {
    font-size: 17px;
    font-weight: 800;
    color: #f1f5f9;
    line-height: 1.25;
  }

  .time-meta-row {
    display: flex;
    align-items: center;
    gap: 12px;
    font-size: 12px;
    color: #94a3b8;
  }

  .meta-item {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    max-width: 220px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .section {
    padding: 18px 24px 20px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.07);
  }

  .section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 12px;
  }

  .section-title {
    margin: 0;
    font-size: 14px;
    font-weight: 700;
    letter-spacing: 0.04em;
    color: #e2e8f0;
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }

  .section-title::before {
    content: '';
    display: inline-block;
    width: 3px;
    height: 14px;
    border-radius: 2px;
    background: var(--accent);
  }

  .section-tag {
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.1em;
    color: #64748b;
  }

  .squad-table {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .squad-table-header,
  .member-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 74px 62px 190px 62px 76px;
    align-items: center;
    column-gap: 10px;
  }

  .squad-table-header {
    padding: 4px 14px 6px;
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.05em;
    color: #6f7f96;
    text-transform: uppercase;
  }

  .col-right {
    text-align: right;
  }

  .member-row {
    padding: 11px 14px 11px 12px;
    border-radius: 9px;
    border: 1px solid rgba(255, 255, 255, 0.06);
    background: rgba(255, 255, 255, 0.02);
  }

  .member-row.member-tracked {
    border-left: 3px solid #f5b942;
    background: linear-gradient(90deg, rgba(245, 185, 66, 0.09) 0%, rgba(245, 185, 66, 0.025) 45%, rgba(255, 255, 255, 0.015) 100%);
    border-top-color: rgba(245, 185, 66, 0.14);
    border-right-color: rgba(255, 255, 255, 0.06);
    border-bottom-color: rgba(255, 255, 255, 0.06);
  }

  .member-row.member-mvp {
    background: linear-gradient(90deg, rgba(245, 185, 66, 0.14) 0%, rgba(245, 185, 66, 0.04) 55%, rgba(255, 255, 255, 0.02) 100%);
  }

  .member-row.member-random {
    border-left: 3px solid rgba(148, 163, 184, 0.28);
    background: rgba(15, 20, 29, 0.55);
  }

  .cell-player {
    display: flex;
    flex-direction: column;
    gap: 5px;
    min-width: 0;
    overflow: hidden;
  }

  .player-main-line {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
    overflow: hidden;
  }

  .tracked-star {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: #f5b942;
    flex-shrink: 0;
  }

  .icon-star {
    width: 15px;
    height: 15px;
  }

  .player-name {
    font-size: 15px;
    font-weight: 700;
    color: #f8fafc;
    min-width: 0;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .member-random .player-name {
    color: #94a3b8;
    font-weight: 600;
  }

  .badge-display-name {
    display: inline-block;
    padding: 1px 7px;
    border-radius: 5px;
    font-size: 11px;
    font-weight: 600;
    color: #fcd34d;
    background: rgba(245, 185, 66, 0.14);
    border: 1px solid rgba(245, 185, 66, 0.28);
    max-width: 112px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex-shrink: 0;
  }

  .badge-mvp {
    display: inline-flex;
    align-items: center;
    padding: 1px 7px;
    border-radius: 5px;
    font-size: 11px;
    font-weight: 800;
    letter-spacing: 0.04em;
    color: #11151d;
    background: linear-gradient(135deg, #ffd97d 0%, #f5b942 100%);
    flex-shrink: 0;
  }

  .badge-random {
    display: inline-flex;
    align-items: center;
    padding: 1px 6px;
    border-radius: 5px;
    font-size: 11px;
    font-weight: 600;
    color: #8b9bb4;
    background: rgba(148, 163, 184, 0.12);
    border: 1px solid rgba(148, 163, 184, 0.22);
    flex-shrink: 0;
  }

  .player-sub-badges {
    display: flex;
    align-items: center;
    gap: 6px;
    padding-left: 22px;
    flex-wrap: wrap;
  }

  .member-random .player-sub-badges {
    padding-left: 0;
  }

  .micro-badge {
    display: inline-flex;
    align-items: center;
    padding: 1px 6px;
    border-radius: 4px;
    font-size: 11px;
    font-weight: 600;
    line-height: 1.35;
  }

  .micro-hs {
    color: #fca5a5;
    background: rgba(248, 113, 113, 0.12);
    border: 1px solid rgba(248, 113, 113, 0.22);
  }

  .micro-dist {
    color: #7dd3fc;
    background: rgba(56, 189, 248, 0.11);
    border: 1px solid rgba(56, 189, 248, 0.2);
  }

  .cell-num {
    text-align: right;
    font-size: 15px;
    font-weight: 700;
    color: #e2e8f0;
  }

  .member-random .cell-num {
    color: #94a3b8;
  }

  .cell-ka {
    white-space: nowrap;
  }

  .ka-kills {
    color: #f8fafc;
    font-weight: 800;
  }

  .member-random .ka-kills {
    color: #cbd5e1;
  }

  .ka-sep {
    margin: 0 2px;
    color: #475569;
    font-weight: 500;
  }

  .ka-assists {
    font-size: 13px;
    color: #94a3b8;
    font-weight: 600;
  }

  .cell-damage {
    display: flex;
    flex-direction: column;
    gap: 5px;
    min-width: 0;
  }

  .damage-top {
    display: flex;
    justify-content: flex-end;
    align-items: baseline;
  }

  .damage-value {
    font-size: 15px;
    font-weight: 800;
    color: #f8fafc;
  }

  .member-random .damage-value {
    color: #94a3b8;
    font-weight: 700;
  }

  .damage-track {
    width: 100%;
    height: 6px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.08);
    overflow: hidden;
  }

  .damage-fill {
    height: 100%;
    border-radius: 999px;
    background: linear-gradient(90deg, #ea8c1b 0%, #f5b942 100%);
  }

  .member-random .damage-fill {
    background: linear-gradient(90deg, #475569 0%, #64748b 100%);
  }

  .cell-survival {
    font-size: 13px;
    color: #cbd5e1;
    font-weight: 600;
  }

  .highlights-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
  }

  .highlights-grid.single-col {
    grid-template-columns: minmax(0, 1fr);
  }

  .highlight-card {
    --hl-color: #f5b942;
    --hl-bg: rgba(245, 185, 66, 0.12);
    --hl-border: rgba(245, 185, 66, 0.28);
    display: flex;
    align-items: flex-start;
    gap: 12px;
    padding: 12px 14px;
    border-radius: 10px;
    background: rgba(12, 15, 20, 0.56);
    border: 1px solid rgba(255, 255, 255, 0.07);
    border-left: 3px solid var(--hl-color);
    min-width: 0;
  }

  .hl-throwable {
    --hl-color: #fb923c;
    --hl-bg: rgba(251, 146, 60, 0.14);
    --hl-border: rgba(251, 146, 60, 0.34);
  }

  .hl-vehicle {
    --hl-color: #38bdf8;
    --hl-bg: rgba(56, 189, 248, 0.14);
    --hl-border: rgba(56, 189, 248, 0.34);
  }

  .hl-melee {
    --hl-color: #a78bfa;
    --hl-bg: rgba(167, 139, 250, 0.14);
    --hl-border: rgba(167, 139, 250, 0.34);
  }

  .hl-crossbow {
    --hl-color: #34d399;
    --hl-bg: rgba(52, 211, 153, 0.14);
    --hl-border: rgba(52, 211, 153, 0.34);
  }

  .hl-friendly-fire {
    --hl-color: #f87171;
    --hl-bg: rgba(248, 113, 113, 0.14);
    --hl-border: rgba(248, 113, 113, 0.36);
  }

  .hl-longest-kill {
    --hl-color: #f5b942;
    --hl-bg: rgba(245, 185, 66, 0.14);
    --hl-border: rgba(245, 185, 66, 0.36);
  }

  .hl-unusual-death {
    --hl-color: #f472b6;
    --hl-bg: rgba(244, 114, 182, 0.14);
    --hl-border: rgba(244, 114, 182, 0.34);
  }

  .highlight-icon {
    width: 34px;
    height: 34px;
    border-radius: 8px;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--hl-color);
    background: var(--hl-bg);
    border: 1px solid var(--hl-border);
    flex-shrink: 0;
  }

  .highlight-icon svg {
    width: 20px;
    height: 20px;
  }

  .highlight-body {
    display: flex;
    flex-direction: column;
    gap: 5px;
    min-width: 0;
    flex: 1;
  }

  .highlight-header {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }

  .highlight-pill {
    display: inline-flex;
    align-items: center;
    padding: 1px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 700;
    color: var(--hl-color);
    background: var(--hl-bg);
    border: 1px solid var(--hl-border);
    flex-shrink: 0;
    max-width: 140px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .highlight-player {
    font-size: 12px;
    font-weight: 700;
    color: #e2e8f0;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .highlight-desc {
    margin: 0;
    font-size: 12.5px;
    line-height: 1.48;
    color: #cbd5e1;
    overflow-wrap: anywhere;
    word-break: break-word;
  }

  .advice-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .advice-item {
    padding: 11px 14px;
    border-radius: 9px;
    background: rgba(12, 15, 20, 0.52);
    border: 1px solid rgba(255, 255, 255, 0.06);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .advice-top {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    flex-wrap: wrap;
  }

  .advice-player {
    font-size: 13.5px;
    font-weight: 700;
    color: #f1f5f9;
    max-width: 240px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .advice-tags {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }

  .advice-tag {
    display: inline-flex;
    align-items: center;
    padding: 1px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 700;
    max-width: 180px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .advice-tag-positive {
    color: #6ee7b7;
    background: rgba(16, 185, 129, 0.14);
    border: 1px solid rgba(16, 185, 129, 0.32);
  }

  .advice-tag-warn {
    color: #fdba74;
    background: rgba(249, 115, 22, 0.14);
    border: 1px solid rgba(249, 115, 22, 0.32);
  }

  .advice-tag-neutral {
    color: #93c5fd;
    background: rgba(59, 130, 246, 0.14);
    border: 1px solid rgba(59, 130, 246, 0.3);
  }

  .advice-summary {
    margin: 0;
    font-size: 12.5px;
    line-height: 1.5;
    color: #b8c4d6;
    overflow-wrap: anywhere;
    word-break: break-word;
  }

  .card-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    padding: 12px 24px;
    background: rgba(10, 13, 19, 0.65);
    font-size: 11.5px;
    color: #6f7f96;
  }

  .footer-left {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
  }

  .brand-dot {
    width: 7px;
    height: 7px;
    border-radius: 999px;
    background: var(--accent);
    flex-shrink: 0;
  }

  .brand-label {
    font-weight: 700;
    letter-spacing: 0.08em;
    color: #94a3b8;
    flex-shrink: 0;
  }

  .match-id {
    color: #5b6a80;
    max-width: 340px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .telemetry-notice {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 9px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    color: #fbbf24;
    background: rgba(245, 158, 11, 0.1);
    border: 1px solid rgba(245, 158, 11, 0.25);
    flex-shrink: 0;
  }

  .telemetry-notice .icon-meta {
    width: 13px;
    height: 13px;
    color: #fbbf24;
  }

  .footer-tag {
    letter-spacing: 0.08em;
    color: #5b6a80;
    font-weight: 600;
    flex-shrink: 0;
  }
`;

function renderHeaderBannerFxSvg(mood: HeaderBannerMood): string {
  if (mood === 'chicken') {
    return `<svg viewBox="0 0 920 170" preserveAspectRatio="none" aria-hidden="true">
      <g fill="#ffd97d" opacity="0.72">
        <path d="M358 24l2.5 6.5L367 33l-6.5 2.5L358 42l-2.5-6.5L349 33l6.5-2.5Z"/>
        <path d="M640 20l2 5.2 5.2 2-5.2 2-2 5.2-2-5.2-5.2-2 5.2-2Z"/>
        <path d="M396 130l1.8 4.4 4.4 1.8-4.4 1.8-1.8 4.4-1.8-4.4-4.4-1.8 4.4-1.8Z" opacity="0.65"/>
        <path d="M618 118l2.2 5.5 5.5 2.2-5.5 2.2-2.2 5.5-2.2-5.5-5.5-2.2 5.5-2.2Z" opacity="0.65"/>
      </g>
      <g fill="#f5b942" opacity="0.52">
        <rect x="330" y="54" width="9" height="4" rx="1.5" transform="rotate(-24 330 54)"/>
        <rect x="415" y="18" width="10" height="4" rx="1.5" transform="rotate(28 415 18)"/>
        <rect x="598" y="34" width="10" height="4" rx="1.5" transform="rotate(-32 598 34)"/>
        <rect x="664" y="64" width="8" height="4" rx="1.5" transform="rotate(22 664 64)"/>
        <circle cx="378" cy="96" r="2.2"/>
        <circle cx="634" cy="88" r="2.4"/>
        <circle cx="442" cy="146" r="2"/>
        <circle cx="585" cy="144" r="2"/>
      </g>
    </svg>`;
  }
  if (mood === 'runner_up') {
    return `<svg viewBox="0 0 920 170" preserveAspectRatio="none" aria-hidden="true">
      <g stroke="#94a3b8" stroke-linecap="round" stroke-width="1.2" opacity="0.28">
        <line x1="364" y1="8" x2="352" y2="42"/>
        <line x1="418" y1="16" x2="404" y2="54"/>
        <line x1="472" y1="6" x2="460" y2="38"/>
        <line x1="564" y1="10" x2="552" y2="46"/>
        <line x1="612" y1="22" x2="598" y2="62"/>
        <line x1="654" y1="12" x2="642" y2="48"/>
        <line x1="388" y1="86" x2="376" y2="124"/>
        <line x1="628" y1="92" x2="616" y2="130"/>
      </g>
    </svg>`;
  }
  return `<svg viewBox="0 0 920 170" preserveAspectRatio="none" aria-hidden="true">
    <g stroke="#60a5fa" stroke-linecap="round" stroke-width="1.3" opacity="0.32">
      <line x1="356" y1="10" x2="346" y2="48"/>
      <line x1="406" y1="20" x2="394" y2="64"/>
      <line x1="454" y1="8" x2="444" y2="44"/>
      <line x1="576" y1="12" x2="566" y2="52"/>
      <line x1="624" y1="26" x2="612" y2="68"/>
      <line x1="668" y1="14" x2="656" y2="54"/>
      <line x1="380" y1="96" x2="368" y2="136"/>
      <line x1="642" y1="94" x2="630" y2="134"/>
    </g>
  </svg>`;
}

function renderHeaderBannerLayer(mood: HeaderBannerMood | null): string {
  if (mood === null) {
    return '';
  }
  const dataUri = HEADER_BANNER_DATA_URIS[mood];
  const fxSvg = renderHeaderBannerFxSvg(mood);
  return `        <div class="header-banner-layer" aria-hidden="true">
          <div class="header-banner-art" style="background-image: url('${dataUri}');"></div>
          <div class="header-banner-fx">${fxSvg}</div>
        </div>`;
}

export function buildMatchCardHtml(vm: MatchReportViewModel): string {
  const bannerMood = resolveHeaderBannerMood(vm);
  const theme = resolveRankTheme(vm.rank, vm.totalTeams, bannerMood);
  const safeRankDisplay = Number.isFinite(vm.rank) && vm.rank > 0 ? `#${Math.round(vm.rank)}` : '#-';
  const rankIcon = theme.className === 'theme-chicken' ? ICON_CROWN : ICON_SHIELD;

  let maxSquadDamage = 0;
  let totalKills = 0;
  let totalDamage = 0;
  let totalRevives = 0;

  for (const member of vm.members) {
    const dmg = safeNonNegativeInt(member.damageDealt);
    if (dmg > maxSquadDamage) {
      maxSquadDamage = dmg;
    }
    totalKills += safeNonNegativeInt(member.kills);
    totalDamage += dmg;
    totalRevives += safeNonNegativeInt(member.revives);
  }

  const memberRowsHtml = vm.members
    .map((member) => renderMemberRow(member, maxSquadDamage))
    .join('\n');

  const highlightsHtml = renderHighlightsSection(vm.highlights);
  const adviceHtml = renderAdviceSection(vm.advices);

  const mapEnHtml =
    vm.mapEn.trim().length > 0 ? `<span class="map-en">${escapeHtml(vm.mapEn)}</span>` : '';

  const footerRightHtml = vm.telemetryDegraded
    ? `<span class="telemetry-notice" data-notice="telemetry-degraded">${ICON_INFO}本局遥测暂不可用</span>`
    : `<span class="footer-tag">OFFLINE TACTICAL CARD</span>`;

  const bannerClassSuffix =
    bannerMood === 'chicken'
      ? ' has-banner banner-chicken'
      : bannerMood === 'runner_up'
        ? ' has-banner banner-runner-up'
        : bannerMood === 'early_death'
          ? ' has-banner banner-early-death'
          : '';
  const bannerAttr = bannerMood !== null ? ` data-banner-mood="${bannerMood}"` : '';
  const accentBarClass = bannerMood === 'chicken' ? 'top-accent-bar accent-chicken' : 'top-accent-bar';
  const bannerLayerHtml = renderHeaderBannerLayer(bannerMood);

  const activeThemeStyles = `
  #card-root.${theme.className} {
    --accent: ${theme.accent};
    --accent-bright: ${theme.accentBright};
    --accent-soft: ${theme.accentSoft};
    --accent-border: ${theme.accentBorder};
    --header-glow: ${theme.headerGlow};
    --headline-color: ${theme.headlineColor};
  }`;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=960, initial-scale=1">
  <title>PUBG Match Card</title>
  <style>${CARD_STYLES}${activeThemeStyles}</style>
</head>
<body>
  <div id="card-root" class="${theme.className}">
    <div class="hud-shell">
      <div class="${accentBarClass}"></div>
      <header class="card-header${bannerClassSuffix}"${bannerAttr}>
${bannerLayerHtml}
        <div class="header-left">
          <div class="rank-emblem">
            ${rankIcon}
            <span class="rank-number">${safeRankDisplay}</span>
          </div>
          <div class="header-info">
            <div class="headline-row">
              <span class="rank-headline">${theme.badgeText}</span>
              <span class="rank-fraction-pill">${theme.subText}</span>
            </div>
            <div class="map-mode-row">
              <span class="map-group">
                ${ICON_MAP}
                <span class="map-zh">${escapeHtml(vm.mapZh)}</span>
                ${mapEnHtml}
              </span>
              <span class="mode-pill">${escapeHtml(vm.modeLabel)}</span>
            </div>
          </div>
        </div>
        <div class="header-right">
          <div class="squad-kpi-row">
            <div class="kpi-chip">
              <span class="kpi-label">小队淘汰</span>
              <span class="kpi-val">${totalKills}</span>
            </div>
            <div class="kpi-chip">
              <span class="kpi-label">小队伤害</span>
              <span class="kpi-val">${totalDamage}</span>
            </div>
            <div class="kpi-chip">
              <span class="kpi-label">小队救援</span>
              <span class="kpi-val">${totalRevives}</span>
            </div>
          </div>
          <div class="time-meta-row">
            <span class="meta-item">${ICON_CLOCK}${formatDurationChinese(vm.durationSec)}</span>
            <span class="meta-item">${escapeHtml(vm.finishedAtText)}</span>
          </div>
        </div>
      </header>

      <section class="section squad-section" data-section="squad">
        <div class="section-head">
          <h2 class="section-title">小队贡献</h2>
          <span class="section-tag">SQUAD CONTRIBUTION</span>
        </div>
        <div class="squad-table">
          <div class="squad-table-header">
            <div>玩家</div>
            <div class="col-right">K / A</div>
            <div class="col-right">击倒</div>
            <div class="col-right">伤害</div>
            <div class="col-right">救援</div>
            <div class="col-right">存活</div>
          </div>
          ${memberRowsHtml}
        </div>
      </section>

      ${highlightsHtml}
      ${adviceHtml}

      <footer class="card-footer">
        <div class="footer-left">
          <span class="brand-dot"></span>
          <span class="brand-label">PUBG SQUAD REPORT</span>
          <span class="match-id">ID: ${escapeHtml(vm.matchId)}</span>
        </div>
        ${footerRightHtml}
      </footer>
    </div>
  </div>
</body>
</html>`;
}
