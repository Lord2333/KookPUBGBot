import type {
  DailyPlayerReview,
  DailyPlayerStats,
  DailySummaryMatchBrief,
} from '../advice/daily-summary-types.js';
import { escapeHtml } from './card-html.js';

export interface DailySummaryCardViewModel {
  gamingDate: string;
  sessionRangeText: string;
  timezone: string;
  totalMatches: number;
  totalWins: number;
  squadTotalKills: number;
  squadTotalDamage: number;
  players: DailyPlayerStats[];
  matches: DailySummaryMatchBrief[];
  overallHeadline: string | null;
  reviews: DailyPlayerReview[];
  anyTelemetryDegraded: boolean;
  groupLabel?: string;
}

const POSITIVE_DAILY_TAGS = new Set(['火力核心', '战地神医', '道具大师', '稳定发挥']);
const WARNING_DAILY_TAGS = new Set([
  '仓鼠屯雷',
  '重伤常客',
  '光速成盒',
  '毒圈常客',
  '友伤警戒',
]);

// Inline SVGs omit `xmlns` (valid HTML5) to keep zero http:// URLs offline.
const ICON_TROPHY = `<svg class="icon-title" viewBox="0 0 24 24" fill="none" aria-hidden="true">
  <path d="M7 4h10v5a5 5 0 0 1-10 0V4Z" fill="currentColor" fill-opacity="0.2" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>
  <path d="M7 6H4.5a2 2 0 0 0 0 4H7M17 6h2.5a2 2 0 0 1 0 4H17M12 14v4M8.5 20h7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

const ICON_CALENDAR = `<svg class="icon-meta" viewBox="0 0 20 20" fill="none" aria-hidden="true">
  <rect x="3" y="4.5" width="14" height="12.5" rx="2.2" stroke="currentColor" stroke-width="1.5"/>
  <path d="M6.5 2.8v3M13.5 2.8v3M3 8.2h14" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
</svg>`;

const ICON_CLOCK = `<svg class="icon-meta" viewBox="0 0 20 20" fill="none" aria-hidden="true">
  <circle cx="10" cy="10" r="7.2" stroke="currentColor" stroke-width="1.5"/>
  <path d="M10 6.2V10l2.6 1.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

const ICON_STAR = `<svg class="icon-star" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
  <path d="M10 1.8 12.5 6.9l5.6.8-4.05 3.95.96 5.58L10 14.6l-5.01 2.63.96-5.58L1.9 7.7l5.6-.8L10 1.8Z"/>
</svg>`;

const ICON_INFO = `<svg class="icon-meta" viewBox="0 0 20 20" fill="none" aria-hidden="true">
  <circle cx="10" cy="10" r="7.5" stroke="currentColor" stroke-width="1.5"/>
  <path d="M10 6.6v4.1M10 13.6h.01" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>
</svg>`;

function safeInt(value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.round(value);
}

function formatKda(kda: number): string {
  if (!Number.isFinite(kda) || kda < 0) {
    return '0.00';
  }
  return kda.toFixed(2);
}

function formatAvgRank(avgRank: number): string {
  if (!Number.isFinite(avgRank) || avgRank <= 0) {
    return '-';
  }
  return Number.isInteger(avgRank) ? String(avgRank) : avgRank.toFixed(1);
}

function getReviewTagClass(tag: string): string {
  if (POSITIVE_DAILY_TAGS.has(tag)) {
    return 'review-tag review-tag-positive';
  }
  if (WARNING_DAILY_TAGS.has(tag)) {
    return 'review-tag review-tag-warn';
  }
  return 'review-tag review-tag-neutral';
}

function renderPlayerRow(
  player: DailyPlayerStats,
  index: number,
  maxDamage: number,
): string {
  const isMvp = index === 0 && player.totalDamage > 0;
  const rowClasses = ['player-row', isMvp ? 'player-row-mvp' : ''].filter(Boolean).join(' ');

  const totalDamage = safeInt(player.totalDamage);
  const avgDamage = safeInt(player.avgDamage);
  const damagePct =
    maxDamage > 0 ? Math.min(100, Math.max(0, Math.round((totalDamage / maxDamage) * 1000) / 10)) : 0;

  const trimmedDisplay = player.displayName?.trim();
  const displayNameHtml = trimmedDisplay
    ? `<span class="badge-display-name">${escapeHtml(trimmedDisplay)}</span>`
    : '';
  const mvpHtml = isMvp ? `<span class="badge-mvp">MVP</span>` : '';

  const subMetaParts: string[] = [
    `<span class="micro-pill">${safeInt(player.matchesPlayed)} 局</span>`,
    `<span class="micro-pill">均第 ${escapeHtml(formatAvgRank(player.avgRank))}</span>`,
  ];
  if (player.wins > 0) {
    subMetaParts.push(`<span class="micro-pill micro-win">吃鸡 ${safeInt(player.wins)}</span>`);
  }

  const hasTelemetry = player.telemetryMatchesCount > 0;
  const totalHeals = safeInt(player.totalHeals);
  const totalBoosts = safeInt(player.totalBoosts);
  const totalRevives = safeInt(player.totalRevives);
  const totalHealHp = safeInt(player.totalHealAmount);

  const healMainHtml = hasTelemetry
    ? `<span class="cell-primary cell-heal">${totalHealHp}<span class="unit"> HP</span></span>`
    : `<span class="cell-primary cell-muted">${totalHeals}药/${totalBoosts}能</span>`;
  const healSubHtml = hasTelemetry
    ? `<span class="cell-sub">药${totalHeals} · 能${totalBoosts}${totalRevives > 0 ? ` · 救${totalRevives}` : ''}</span>`
    : `<span class="cell-sub">${totalRevives > 0 ? `救${totalRevives} · ` : ''}遥测缺省</span>`;

  const pickupsMainHtml = hasTelemetry
    ? `<span class="cell-primary">${safeInt(player.totalThrowablePickups)}<span class="unit"> 件</span></span>`
    : `<span class="cell-primary cell-muted">--</span>`;
  const pickupsSubHtml = hasTelemetry
    ? `<span class="cell-sub">使用 ${safeInt(player.totalThrowablesUsed)} 件</span>`
    : `<span class="cell-sub">遥测缺省</span>`;

  const throwDmg = safeInt(player.totalThrowableDamage);
  const throwKills = safeInt(player.totalThrowableKills);
  const ffDmg = safeInt(player.totalFriendlyFireDamage);
  const throwMainHtml = hasTelemetry
    ? `<span class="cell-primary ${throwDmg > 0 ? 'cell-throw' : ''}">${throwDmg}</span>`
    : `<span class="cell-primary cell-muted">--</span>`;

  let throwSubHtml = `<span class="cell-sub">遥测缺省</span>`;
  if (hasTelemetry) {
    if (throwKills > 0 && ffDmg > 0) {
      throwSubHtml = `<span class="cell-sub">淘汰 ${throwKills} · <span class="warn-text">友伤 ${ffDmg}</span></span>`;
    } else if (throwKills > 0) {
      throwSubHtml = `<span class="cell-sub">道具淘汰 ${throwKills}</span>`;
    } else if (ffDmg > 0) {
      throwSubHtml = `<span class="cell-sub warn-text">友伤 ${ffDmg}</span>`;
    } else {
      throwSubHtml = `<span class="cell-sub">道具淘汰 0</span>`;
    }
  }

  return `<div class="${rowClasses}">
    <div class="cell-player">
      <div class="player-main-line">
        <span class="tracked-star" aria-hidden="true">${ICON_STAR}</span>
        <span class="player-name">${escapeHtml(player.pubgName)}</span>
        ${displayNameHtml}
        ${mvpHtml}
      </div>
      <div class="player-sub-line">${subMetaParts.join('')}</div>
    </div>
    <div class="cell-stack cell-center">
      <span class="cell-primary cell-kda">${escapeHtml(formatKda(player.kda))}</span>
      <span class="cell-sub">${safeInt(player.totalKills)}/${safeInt(player.totalDeaths)}/${safeInt(player.totalAssists)}</span>
    </div>
    <div class="cell-damage">
      <div class="damage-top">
        <span class="cell-primary damage-val">${totalDamage}</span>
        <span class="cell-sub">均 ${avgDamage}</span>
      </div>
      <div class="damage-track">
        <div class="damage-fill" style="width: ${damagePct}%"></div>
      </div>
    </div>
    <div class="cell-stack cell-center">
      ${healMainHtml}
      ${healSubHtml}
    </div>
    <div class="cell-stack cell-center">
      ${pickupsMainHtml}
      ${pickupsSubHtml}
    </div>
    <div class="cell-stack cell-center">
      ${throwMainHtml}
      ${throwSubHtml}
    </div>
  </div>`;
}

function renderMatchStrip(matches: readonly DailySummaryMatchBrief[]): string {
  if (matches.length === 0) {
    return '';
  }

  const MAX_VISIBLE = 8;
  const visible = matches.slice(0, MAX_VISIBLE);
  const remaining = matches.length - visible.length;

  const chipsHtml = visible
    .map((match, idx) => {
      const rankClass = match.won
        ? 'match-chip match-chip-win'
        : match.rank <= 5
          ? 'match-chip match-chip-top'
          : 'match-chip';
      const rankText = match.won ? '#1 吃鸡' : `#${safeInt(match.rank)}`;
      return `<span class="${rankClass}">
        <span class="chip-seq">G${idx + 1}</span>
        <span class="chip-map">${escapeHtml(match.mapZh)}</span>
        <span class="chip-rank">${rankText}</span>
      </span>`;
    })
    .join('');

  const overflowHtml =
    remaining > 0 ? `<span class="match-chip match-chip-more">+${remaining} 局</span>` : '';

  return `<section class="section matches-section" data-section="matches">
    <div class="section-head">
      <h2 class="section-title">今日战局轨迹</h2>
      <span class="section-tag">SESSION LOG</span>
    </div>
    <div class="match-strip">
      ${chipsHtml}${overflowHtml}
    </div>
  </section>`;
}

function renderReviewsSection(
  overallHeadline: string | null,
  reviews: readonly DailyPlayerReview[],
): string {
  const cleanHeadline = overallHeadline?.trim() ?? '';
  if (!cleanHeadline && reviews.length === 0) {
    return '';
  }

  const headlineHtml = cleanHeadline
    ? `<div class="headline-banner">${escapeHtml(cleanHeadline)}</div>`
    : '';

  const reviewCardsHtml = reviews
    .map((review) => {
      const tagsHtml =
        review.tags.length > 0
          ? `<div class="review-tags">${review.tags
              .map((tag) => `<span class="${getReviewTagClass(tag)}">${escapeHtml(tag)}</span>`)
              .join('')}</div>`
          : '';
      return `<article class="review-item">
        <div class="review-top">
          <span class="review-player">${escapeHtml(review.playerName)}</span>
          ${tagsHtml}
        </div>
        <p class="review-comment">${escapeHtml(review.comment)}</p>
      </article>`;
    })
    .join('\n');

  const listHtml =
    reviews.length > 0 ? `<div class="review-list">${reviewCardsHtml}</div>` : '';

  return `<section class="section reviews-section" data-section="reviews">
    <div class="section-head">
      <h2 class="section-title">今日表现简评</h2>
      <span class="section-tag">DAILY REVIEW</span>
    </div>
    ${headlineHtml}
    ${listHtml}
  </section>`;
}

const DAILY_CARD_STYLES = `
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
    padding: 28px;
    background:
      radial-gradient(circle at 86% 0%, var(--accent-soft), transparent 44%),
      linear-gradient(180deg, #0f131b 0%, #0c0f14 100%);
    position: relative;
    overflow: hidden;
  }

  #card-root::before {
    content: '';
    position: absolute;
    inset: 0;
    background-image:
      linear-gradient(rgba(148, 163, 184, 0.035) 1px, transparent 1px),
      linear-gradient(90deg, rgba(148, 163, 184, 0.035) 1px, transparent 1px);
    background-size: 32px 32px;
    pointer-events: none;
  }

  .card-inner {
    position: relative;
    z-index: 1;
    display: flex;
    flex-direction: column;
    gap: 18px;
  }

  /* Header */
  .hero-header {
    border-radius: 16px;
    padding: 22px 24px;
    background: var(--header-glow), #141923;
    border: 1px solid var(--accent-border);
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.34);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 20px;
  }

  .hero-left {
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
  }

  .hero-eyebrow {
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.16em;
    color: var(--accent-bright);
    text-transform: uppercase;
  }

  .hero-title-row {
    display: flex;
    align-items: center;
    gap: 12px;
  }

  .title-badge {
    width: 42px;
    height: 42px;
    border-radius: 12px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: var(--accent-soft);
    border: 1px solid var(--accent-border);
    color: var(--accent-bright);
    flex-shrink: 0;
  }

  .icon-title {
    width: 24px;
    height: 24px;
  }

  .hero-title {
    margin: 0;
    font-size: 34px;
    font-weight: 900;
    line-height: 1.1;
    letter-spacing: 0.02em;
    color: var(--headline-color);
  }

  .hero-meta-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 10px;
  }

  .meta-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border-radius: 999px;
    background: rgba(15, 23, 42, 0.72);
    border: 1px solid rgba(148, 163, 184, 0.22);
    font-size: 12.5px;
    font-weight: 600;
    color: #cbd5e1;
  }

  .meta-pill-group {
    display: block;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--accent-bright);
    background: var(--accent-soft);
    border-color: var(--accent-border);
  }

  .icon-meta {
    width: 14px;
    height: 14px;
    color: var(--accent-bright);
    flex-shrink: 0;
  }

  .hero-kpis {
    display: grid;
    grid-template-columns: repeat(4, 112px);
    gap: 10px;
    flex-shrink: 0;
  }

  .kpi-box {
    border-radius: 12px;
    padding: 11px 12px;
    background: rgba(12, 16, 24, 0.72);
    border: 1px solid rgba(148, 163, 184, 0.16);
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 4px;
  }

  .kpi-box-win {
    background: rgba(245, 185, 66, 0.12);
    border-color: rgba(245, 185, 66, 0.42);
  }

  .kpi-label {
    font-size: 11px;
    font-weight: 600;
    color: #94a3b8;
    letter-spacing: 0.04em;
  }

  .kpi-value {
    font-size: 24px;
    font-weight: 800;
    line-height: 1.1;
    color: #f8fafc;
  }

  .kpi-box-win .kpi-value {
    color: #ffd97d;
  }

  /* Section chrome */
  .section {
    border-radius: 14px;
    background: #141923;
    border: 1px solid rgba(148, 163, 184, 0.14);
    padding: 16px 18px 18px;
  }

  .section-head {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    margin-bottom: 12px;
  }

  .section-title {
    margin: 0;
    font-size: 15px;
    font-weight: 800;
    color: #f1f5f9;
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }

  .section-title::before {
    content: '';
    width: 4px;
    height: 14px;
    border-radius: 2px;
    background: var(--accent);
    display: inline-block;
  }

  .section-tag {
    font-size: 10.5px;
    font-weight: 700;
    letter-spacing: 0.14em;
    color: #64748b;
  }

  /* Table */
  .table-header,
  .player-row {
    display: grid;
    grid-template-columns: minmax(248px, 1fr) 88px 136px 120px 92px 104px;
    gap: 10px;
    align-items: center;
    padding: 0 12px;
  }

  .table-header {
    padding-bottom: 10px;
    margin-bottom: 6px;
    border-bottom: 1px solid rgba(148, 163, 184, 0.14);
    font-size: 11.5px;
    font-weight: 700;
    color: #94a3b8;
    letter-spacing: 0.04em;
  }

  .th-center {
    text-align: center;
  }

  .table-body {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .player-row {
    padding: 11px 12px;
    border-radius: 10px;
    background: rgba(15, 20, 29, 0.85);
    border: 1px solid rgba(148, 163, 184, 0.11);
  }

  .player-row-mvp {
    background:
      linear-gradient(90deg, rgba(245, 185, 66, 0.12) 0%, rgba(20, 25, 35, 0.9) 55%);
    border-color: rgba(245, 185, 66, 0.36);
  }

  .cell-player {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 5px;
  }

  .player-main-line {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }

  .tracked-star {
    color: var(--accent-bright);
    display: inline-flex;
    align-items: center;
    flex-shrink: 0;
  }

  .icon-star {
    width: 14px;
    height: 14px;
  }

  .player-name {
    font-size: 15px;
    font-weight: 800;
    color: #f8fafc;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }

  .badge-display-name {
    font-size: 11px;
    font-weight: 700;
    color: #cbd5e1;
    background: rgba(148, 163, 184, 0.15);
    border: 1px solid rgba(148, 163, 184, 0.22);
    border-radius: 5px;
    padding: 1px 6px;
    max-width: 84px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex-shrink: 0;
  }

  .badge-mvp {
    font-size: 10px;
    font-weight: 800;
    color: #1e1605;
    background: linear-gradient(135deg, #ffd97d, #f5b942);
    border-radius: 5px;
    padding: 1px 6px;
    letter-spacing: 0.03em;
    flex-shrink: 0;
  }

  .player-sub-line {
    display: flex;
    align-items: center;
    gap: 5px;
    padding-left: 20px;
    flex-wrap: wrap;
  }

  .micro-pill {
    font-size: 10.5px;
    font-weight: 600;
    color: #94a3b8;
    background: rgba(30, 41, 59, 0.72);
    border-radius: 4px;
    padding: 1px 6px;
  }

  .micro-win {
    color: #fde68a;
    background: rgba(245, 185, 66, 0.16);
  }

  .cell-stack {
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
  }

  .cell-center {
    align-items: center;
    text-align: center;
  }

  .cell-primary {
    font-size: 16px;
    font-weight: 800;
    color: #f8fafc;
    line-height: 1.2;
    white-space: nowrap;
  }

  .cell-primary .unit {
    font-size: 11px;
    font-weight: 600;
    color: #94a3b8;
  }

  .cell-kda {
    color: #7dd3fc;
  }

  .cell-heal {
    color: #6ee7b7;
  }

  .cell-throw {
    color: #fbbf24;
  }

  .cell-muted {
    color: #94a3b8;
    font-size: 13.5px;
  }

  .cell-sub {
    font-size: 11px;
    font-weight: 500;
    color: #94a3b8;
    white-space: nowrap;
  }

  .warn-text {
    color: #fca5a5;
  }

  .cell-damage {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .damage-top {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 6px;
  }

  .damage-val {
    color: #f8fafc;
  }

  .damage-track {
    height: 6px;
    width: 100%;
    border-radius: 999px;
    background: rgba(148, 163, 184, 0.14);
    overflow: hidden;
  }

  .damage-fill {
    height: 100%;
    border-radius: 999px;
    background: linear-gradient(90deg, var(--accent), var(--accent-bright));
  }

  /* Match strip */
  .match-strip {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }

  .match-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 5px 10px;
    border-radius: 8px;
    background: rgba(15, 20, 29, 0.9);
    border: 1px solid rgba(148, 163, 184, 0.16);
    font-size: 12px;
  }

  .match-chip-win {
    background: rgba(245, 185, 66, 0.14);
    border-color: rgba(245, 185, 66, 0.42);
  }

  .match-chip-top {
    border-color: rgba(56, 189, 248, 0.34);
  }

  .match-chip-more {
    color: #94a3b8;
    font-weight: 700;
  }

  .chip-seq {
    font-size: 10.5px;
    font-weight: 800;
    color: #64748b;
  }

  .chip-map {
    font-weight: 700;
    color: #e2e8f0;
  }

  .chip-rank {
    font-weight: 800;
    color: #94a3b8;
  }

  .match-chip-win .chip-rank {
    color: #ffd97d;
  }

  .match-chip-top .chip-rank {
    color: #7dd3fc;
  }

  /* Reviews */
  .headline-banner {
    padding: 11px 14px;
    border-radius: 10px;
    background: var(--accent-soft);
    border: 1px solid var(--accent-border);
    color: #f8fafc;
    font-size: 13.5px;
    font-weight: 700;
    line-height: 1.5;
    margin-bottom: 12px;
  }

  .review-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .review-item {
    padding: 12px 14px;
    border-radius: 10px;
    background: rgba(15, 20, 29, 0.85);
    border: 1px solid rgba(148, 163, 184, 0.12);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .review-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
  }

  .review-player {
    font-size: 14px;
    font-weight: 800;
    color: #f1f5f9;
  }

  .review-tags {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }

  .review-tag {
    font-size: 11px;
    font-weight: 700;
    border-radius: 999px;
    padding: 2px 9px;
    border: 1px solid transparent;
  }

  .review-tag-positive {
    color: #6ee7b7;
    background: rgba(16, 185, 129, 0.14);
    border-color: rgba(16, 185, 129, 0.34);
  }

  .review-tag-warn {
    color: #fdba74;
    background: rgba(249, 115, 22, 0.14);
    border-color: rgba(249, 115, 22, 0.34);
  }

  .review-tag-neutral {
    color: #93c5fd;
    background: rgba(59, 130, 246, 0.14);
    border-color: rgba(59, 130, 246, 0.32);
  }

  .review-comment {
    margin: 0;
    font-size: 13px;
    line-height: 1.55;
    color: #cbd5e1;
  }

  /* Footer */
  .card-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 2px 4px 0;
    font-size: 11.5px;
    color: #64748b;
  }

  .footer-degraded {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: #fbbf24;
    font-weight: 600;
  }

  /* Themes */
  .theme-chicken {
    --accent: #f5b942;
    --accent-bright: #ffd97d;
    --accent-soft: rgba(245, 185, 66, 0.16);
    --accent-border: rgba(245, 185, 66, 0.45);
    --header-glow: linear-gradient(116deg, rgba(245, 185, 66, 0.2) 0%, rgba(245, 185, 66, 0.05) 45%, rgba(20, 25, 35, 0) 78%);
    --headline-color: #ffd97d;
  }

  .theme-default {
    --accent: #38bdf8;
    --accent-bright: #7dd3fc;
    --accent-soft: rgba(56, 189, 248, 0.14);
    --accent-border: rgba(56, 189, 248, 0.36);
    --header-glow: linear-gradient(116deg, rgba(56, 189, 248, 0.18) 0%, rgba(56, 189, 248, 0.04) 45%, rgba(20, 25, 35, 0) 78%);
    --headline-color: #f8fafc;
  }
`;

export function buildDailySummaryCardHtml(vm: DailySummaryCardViewModel): string {
  const themeClass = vm.totalWins > 0 ? 'theme-chicken' : 'theme-default';
  const maxDamage = vm.players.reduce((max, p) => Math.max(max, safeInt(p.totalDamage)), 0);

  const playerRowsHtml = vm.players
    .map((player, index) => renderPlayerRow(player, index, maxDamage))
    .join('\n');

  const matchStripHtml = renderMatchStrip(vm.matches);
  const reviewsHtml = renderReviewsSection(vm.overallHeadline, vm.reviews);

  const degradedFooterHtml = vm.anyTelemetryDegraded
    ? `<span class="footer-degraded">${ICON_INFO}部分对局遥测暂不可用，治疗量与道具统计仅含完整遥测局</span>`
    : `<span>数据统计口径：${escapeHtml(vm.timezone)} · 完整遥测</span>`;

  const cleanGroupLabel = vm.groupLabel?.trim();
  const groupLabelHtml = cleanGroupLabel
    ? `<span class="meta-pill meta-pill-group" data-group-label>${escapeHtml(cleanGroupLabel)}</span>`
    : '';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>今日战况 · ${escapeHtml(vm.gamingDate)}</title>
  <style>${DAILY_CARD_STYLES}</style>
</head>
<body>
  <div id="card-root" class="${themeClass}" data-card-type="daily-summary">
    <div class="card-inner">
      <header class="hero-header">
        <div class="hero-left">
          <div class="hero-eyebrow">DAILY BATTLE REPORT · 每日复盘</div>
          <div class="hero-title-row">
            <span class="title-badge">${ICON_TROPHY}</span>
            <h1 class="hero-title">今日战况</h1>
          </div>
          <div class="hero-meta-row">
            ${groupLabelHtml}
            <span class="meta-pill">${ICON_CALENDAR}${escapeHtml(vm.gamingDate)}</span>
            <span class="meta-pill">${ICON_CLOCK}${escapeHtml(vm.sessionRangeText)}</span>
          </div>
        </div>
        <div class="hero-kpis">
          <div class="kpi-box">
            <span class="kpi-label">总场次</span>
            <span class="kpi-value">${safeInt(vm.totalMatches)}</span>
          </div>
          <div class="kpi-box ${vm.totalWins > 0 ? 'kpi-box-win' : ''}">
            <span class="kpi-label">吃鸡数</span>
            <span class="kpi-value">${safeInt(vm.totalWins)}</span>
          </div>
          <div class="kpi-box">
            <span class="kpi-label">小队淘汰</span>
            <span class="kpi-value">${safeInt(vm.squadTotalKills)}</span>
          </div>
          <div class="kpi-box">
            <span class="kpi-label">小队伤害</span>
            <span class="kpi-value">${safeInt(vm.squadTotalDamage)}</span>
          </div>
        </div>
      </header>

      <section class="section stats-section" data-section="players">
        <div class="section-head">
          <h2 class="section-title">队员数据总览</h2>
          <span class="section-tag">SQUAD DAILY STATS</span>
        </div>
        <div class="table-header">
          <div>玩家</div>
          <div class="th-center">KDA</div>
          <div>总伤害</div>
          <div class="th-center">总治疗</div>
          <div class="th-center">道具拾取</div>
          <div class="th-center">道具伤害</div>
        </div>
        <div class="table-body">
          ${playerRowsHtml}
        </div>
      </section>

      ${matchStripHtml}
      ${reviewsHtml}

      <footer class="card-footer">
        <span>KookPUBGBot · 今日战况</span>
        ${degradedFooterHtml}
      </footer>
    </div>
  </div>
</body>
</html>`;
}
