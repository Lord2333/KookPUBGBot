import {
  MONTHLY_ANALYSIS_MAX_PLAYERS,
  type MonthlyCalendarCell,
  type MonthlyNonGunCategory,
  type MonthlyNonGunCategoryData,
  type MonthlyPlayerAggregate,
  type MonthlyPlayerReview,
  type MonthlyRadarCard,
  type MonthlyReportCardViewModel,
} from '../advice/monthly-summary-types.js';
import { escapeHtml } from './card-html.js';

export type { MonthlyReportCardViewModel } from '../advice/monthly-summary-types.js';

const WEEKDAY_LABELS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'] as const;

// All inline SVGs omit the xmlns attribute (valid in HTML5) to maintain zero external URL strings.
const ICON_CROWN = `<svg class="a-crown-svg" viewBox="0 0 28 24" fill="none" aria-hidden="true">
  <path d="M3 18.5 5.2 6.8l5.6 5.1L14 4.2l3.2 7.7 5.6-5.1L25 18.5H3Z" fill="#F5B942" fill-opacity="0.22" stroke="#FFD97D" stroke-width="1.8" stroke-linejoin="round"/>
  <path d="M4.5 21.5h19" stroke="#FFD97D" stroke-width="1.8" stroke-linecap="round"/>
</svg>`;

const ICON_THROWABLE = `<svg class="a-fun-svg" viewBox="0 0 20 20" fill="none" aria-hidden="true">
  <circle cx="9.2" cy="12" r="5.5" stroke="currentColor" stroke-width="1.6" fill="currentColor" fill-opacity="0.16"/>
  <path d="M12.2 6.8 14.2 4.8M11.6 4.2c1.8-.8 3.6-.3 4.8 1.1M7 6.5h4.4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
</svg>`;

const ICON_MELEE = `<svg class="a-fun-svg" viewBox="0 0 20 20" fill="none" aria-hidden="true">
  <circle cx="8.2" cy="8.2" r="5" stroke="currentColor" stroke-width="1.6" fill="currentColor" fill-opacity="0.16"/>
  <circle cx="8.2" cy="8.2" r="2.7" stroke="currentColor" stroke-width="1.1" stroke-opacity="0.6"/>
  <path d="M11.9 11.9 17 17" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>
</svg>`;

const ICON_VEHICLE = `<svg class="a-fun-svg" viewBox="0 0 20 20" fill="none" aria-hidden="true">
  <path d="M3.2 12.2V9.8l1.6-3.6h10.4l1.6 3.6v2.4H3.2Z" stroke="currentColor" stroke-width="1.5" fill="currentColor" fill-opacity="0.16" stroke-linejoin="round"/>
  <path d="M5.4 9.8h9.2M3.2 12.2v2.4h2.2v-1.2h9.2v1.2h2.2v-2.4" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/>
  <circle cx="6.2" cy="11.2" r="0.8" fill="currentColor"/>
  <circle cx="13.8" cy="11.2" r="0.8" fill="currentColor"/>
</svg>`;

const ICON_INFO = `<svg class="a-footer-svg" viewBox="0 0 16 16" fill="none" aria-hidden="true">
  <circle cx="8" cy="8" r="6" stroke="currentColor" stroke-width="1.4"/>
  <path d="M8 5.2v3.3M8 10.9h.01" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
</svg>`;

function safeInt(value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.round(value);
}

function formatInt(value: number): string {
  return safeInt(value).toLocaleString('en-US');
}

function formatPercent(value: number): string {
  if (!Number.isFinite(value) || value < 0) {
    return '0.0%';
  }
  return `${value.toFixed(1)}%`;
}

function formatKda(value: number): string {
  if (!Number.isFinite(value) || value < 0) {
    return '0.00';
  }
  return value.toFixed(2);
}

function clampPct(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.min(100, Math.max(0, Math.round(value * 10) / 10));
}

function formatMmDd(dateStr: string): string {
  const match = dateStr.match(/^\d{4}-(\d{2})-(\d{2})$/);
  if (!match) {
    return dateStr;
  }
  return `${match[1]}/${match[2]}`;
}

function getFunCategoryMeta(category: MonthlyNonGunCategory): {
  className: string;
  icon: string;
} {
  switch (category) {
    case 'throwable':
      return { className: 'is-orange', icon: ICON_THROWABLE };
    case 'melee':
      return { className: 'is-purple', icon: ICON_MELEE };
    case 'vehicle':
      return { className: 'is-cyan', icon: ICON_VEHICLE };
  }
}

function renderCalendarCell(cell: MonthlyCalendarCell): string {
  const heatClass = `is-${cell.heatLevel}`;
  const isWin =
    cell.heatLevel === 'win1' || cell.heatLevel === 'win2' || cell.heatLevel === 'win3';
  const winDotHtml = isWin ? `<span class="a-win-dot" aria-hidden="true"></span>` : '';

  let bottomHtml = '';
  if (cell.heatLevel === 'rest') {
    bottomHtml = `<span class="a-day-rest">休战</span>`;
  } else if (
    cell.heatLevel === 'play' ||
    cell.heatLevel === 'win1' ||
    cell.heatLevel === 'win2' ||
    cell.heatLevel === 'win3'
  ) {
    bottomHtml = `<span class="a-day-stat">${safeInt(cell.wins)}/${safeInt(cell.matches)}</span>`;
  }

  return `<div class="a-day ${heatClass}" data-date="${escapeHtml(cell.date)}">
    <div class="a-day-top">
      <span class="a-day-num">${safeInt(cell.dayOfMonth)}</span>
      ${winDotHtml}
    </div>
    <div class="a-day-bottom">${bottomHtml}</div>
  </div>`;
}

function renderRadarCard(card: MonthlyRadarCard): string {
  const accentClass =
    card.accent === 'gold' ? 'is-gold' : card.accent === 'red' ? 'is-red' : 'is-cyan';
  return `<div class="a-radar-card ${accentClass}" data-radar-kind="${escapeHtml(card.kind)}">
    <div class="a-radar-title">${escapeHtml(card.title)}</div>
    <div class="a-radar-headline">${escapeHtml(card.headline)}</div>
    <div class="a-radar-sub">${escapeHtml(card.subtitle)}</div>
  </div>`;
}

function renderPlayerRow(
  player: MonthlyPlayerAggregate,
  index: number,
  review: MonthlyPlayerReview | undefined,
  showAdviceMeta: boolean,
): string {
  const rowClass = player.isMvp ? 'a-tr is-mvp' : 'a-tr';
  const trimmedDisplay = player.displayName?.trim();
  const primaryName = trimmedDisplay || player.pubgName;
  const roleTag = showAdviceMeta ? review?.roleTag.trim() : '';
  const badge = showAdviceMeta ? review?.badge.trim() : '';

  const roleTagHtml = roleTag ? `<span class="a-role-tag">${escapeHtml(roleTag)}</span>` : '';
  const mvpHtml = player.isMvp ? `<span class="a-mvp-tag">MVP</span>` : '';
  const badgeSubHtml = badge
    ? `<span class="a-id-sep">·</span><span class="a-badge-sub">${escapeHtml(badge)}</span>`
    : '';
  const ratioClass = player.wins > 0 ? 'a-wl-main is-win' : 'a-wl-main';
  const barPct = clampPct(player.damageBarPct);
  const barFillClass = player.isMvp ? 'a-dmg-fill is-mvp-bar' : 'a-dmg-fill';

  return `<div class="${rowClass}" data-account-id="${escapeHtml(player.accountId)}">
    <div class="a-col-rank">
      <span class="a-rank-num${player.isMvp ? ' is-mvp-rank' : ''}">#${index + 1}</span>
    </div>
    <div class="a-col-player">
      <div class="a-player-top">
        <span class="a-player-name">${escapeHtml(primaryName)}</span>
        ${roleTagHtml}
        ${mvpHtml}
      </div>
      <div class="a-player-sub">
        <span class="a-player-id">${escapeHtml(player.pubgName)}</span>
        ${badgeSubHtml}
      </div>
    </div>
    <div class="a-col-wl">
      <div class="${ratioClass}">${safeInt(player.wins)} / ${safeInt(player.matchesPlayed)}</div>
      <div class="a-cell-sub">胜率 ${escapeHtml(formatPercent(player.winRate))}</div>
    </div>
    <div class="a-col-kda">
      <div class="a-kda-main">${escapeHtml(formatKda(player.kda))}</div>
      <div class="a-cell-sub">${safeInt(player.totalKills)}杀 ${safeInt(player.totalAssists)}助</div>
    </div>
    <div class="a-col-dmg">
      <div class="a-dmg-top">
        <span class="a-dmg-main">${escapeHtml(formatInt(player.totalDamage))}</span>
        <span class="a-cell-sub">场均 ${escapeHtml(formatInt(player.avgDamage))}</span>
      </div>
      <div class="a-dmg-track">
        <div class="${barFillClass}" style="width: ${barPct}%"></div>
      </div>
    </div>
    <div class="a-col-revive">
      <div class="a-revive-main">${safeInt(player.totalRevives)}</div>
      <div class="a-cell-sub">救援次数</div>
    </div>
  </div>`;
}

function renderNonGunCard(
  data: MonthlyNonGunCategoryData,
  storyOverride: string | undefined,
): string {
  const { className, icon } = getFunCategoryMeta(data.category);
  const badgeText = data.badge.trim();
  const badgeHtml = badgeText
    ? `<span class="a-fun-badge">${escapeHtml(badgeText)}</span>`
    : '';

  const chipsHtml = data.chips
    .map((chip) => {
      const valHtml =
        chip.value !== undefined
          ? `<span class="a-chip-val">${safeInt(chip.value)}</span>`
          : '';
      return `<span class="a-fun-chip"><span class="a-chip-lbl">${escapeHtml(chip.label)}</span>${valHtml}</span>`;
    })
    .join('');

  const trimmedOverride = storyOverride?.trim();
  const story = trimmedOverride || data.defaultStory;

  return `<article class="a-fun-card ${className}" data-non-gun="${escapeHtml(data.category)}">
    <div class="a-fun-head">
      <div class="a-fun-title-wrap">
        <span class="a-fun-icon">${icon}</span>
        <h3 class="a-fun-title">${escapeHtml(data.title)}</h3>
      </div>
      ${badgeHtml}
    </div>
    <div class="a-fun-metrics">
      <div class="a-fun-metric">
        <span class="a-fun-val">${safeInt(data.kills)}</span>
        <span class="a-fun-lbl">非枪械淘汰</span>
      </div>
      <div class="a-fun-metric">
        <span class="a-fun-val">${escapeHtml(formatInt(data.damage))}</span>
        <span class="a-fun-lbl">累计伤害</span>
      </div>
    </div>
    <div class="a-fun-chips">${chipsHtml}</div>
    <p class="a-fun-story">${escapeHtml(story)}</p>
  </article>`;
}

function renderAnalysisSection(vm: MonthlyReportCardViewModel): string {
  if (vm.adviceMode === 'off' || vm.review.playerReviews.length === 0) {
    return '';
  }

  const playersById = new Map(vm.summary.players.map((p) => [p.accountId, p]));
  const visibleReviews = vm.review.playerReviews.slice(0, MONTHLY_ANALYSIS_MAX_PLAYERS);
  const count = visibleReviews.length;
  const isSingle = count === 1;
  const isOddSpanLast = count > 1 && count % 2 === 1;

  const subtitle =
    vm.summary.players.length > MONTHLY_ANALYSIS_MAX_PLAYERS
      ? `仅展示主力前 ${MONTHLY_ANALYSIS_MAX_PLAYERS} 名深度复盘，全员数据见上方榜单`
      : `基于全月 ${safeInt(vm.summary.totalMatches)} 局遥测轨迹与对枪表现综合复盘`;

  const cardsHtml = visibleReviews
    .map((rev, idx) => {
      const player = playersById.get(rev.accountId);
      const displayName = player?.displayName?.trim() || player?.pubgName || rev.accountId;
      const wins = player ? safeInt(player.wins) : 0;
      const kda = player ? formatKda(player.kda) : '0.00';
      const roleTag = rev.roleTag.trim();
      const roleHtml = roleTag ? `<span class="a-ana-role">${escapeHtml(roleTag)}</span>` : '';
      const spanClass = isOddSpanLast && idx === count - 1 ? ' is-span-full' : '';

      return `<article class="a-ana-card${spanClass}" data-account-id="${escapeHtml(rev.accountId)}">
        <div class="a-ana-head">
          <div class="a-ana-player">
            <span class="a-ana-name">${escapeHtml(displayName)}</span>
            ${roleHtml}
          </div>
          <span class="a-ana-stat">${wins}鸡 / KDA ${escapeHtml(kda)}</span>
        </div>
        <div class="a-dim-list">
          <div class="a-dim-row">
            <span class="a-dim-label d-loot">物资收集</span>
            <p class="a-dim-text">${escapeHtml(rev.loot)}</p>
          </div>
          <div class="a-dim-row">
            <span class="a-dim-label d-fight">战斗思路</span>
            <p class="a-dim-text">${escapeHtml(rev.fight)}</p>
          </div>
          <div class="a-dim-row">
            <span class="a-dim-label d-tip">调整意见</span>
            <p class="a-dim-text">${escapeHtml(rev.advice)}</p>
          </div>
        </div>
      </article>`;
    })
    .join('\n');

  const gridClass = isSingle ? 'a-ana-grid is-single' : 'a-ana-grid';

  return `<section class="a-section" data-section="analysis">
    <div class="a-sec-hd">
      <h2 class="a-sec-title is-cyan-bar">玩家三维度深度分析</h2>
      <span class="a-sec-sub">${escapeHtml(subtitle)}</span>
    </div>
    <div class="${gridClass}">
      ${cardsHtml}
    </div>
  </section>`;
}

const MONTHLY_CARD_STYLES = `
  *, *::before, *::after {
    box-sizing: border-box;
  }

  html, body {
    margin: 0;
    padding: 0;
    width: 960px;
    background: #0B0F14;
    color: #E6ECF5;
    font-family: 'Noto Sans CJK SC', 'PingFang SC', 'Microsoft YaHei', sans-serif;
    font-variant-numeric: tabular-nums;
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
  }

  #card-root {
    width: 960px;
    padding: 20px;
    background:
      radial-gradient(ellipse 460px 260px at 14% 0%, rgba(245, 185, 66, 0.14), transparent 72%),
      radial-gradient(ellipse 440px 260px at 88% 0%, rgba(56, 189, 248, 0.10), transparent 70%),
      #0B0F14;
    position: relative;
    overflow: hidden;
  }

  #card-root::before {
    content: '';
    position: absolute;
    inset: 0;
    background-image:
      linear-gradient(rgba(148, 163, 184, 0.03) 1px, transparent 1px),
      linear-gradient(90deg, rgba(148, 163, 184, 0.03) 1px, transparent 1px);
    background-size: 32px 32px;
    pointer-events: none;
  }

  .a-mono {
    font-family: 'Noto Sans Mono CJK SC', 'Liberation Mono', monospace;
    font-variant-numeric: tabular-nums;
  }

  .a-shell {
    position: relative;
    z-index: 1;
    width: 100%;
    background: #10161F;
    border: 1px solid #222E3E;
    border-radius: 12px;
    overflow: hidden;
    box-shadow: 0 18px 42px rgba(0, 0, 0, 0.45);
  }

  .a-top-bar {
    height: 4px;
    width: 100%;
    background: linear-gradient(90deg, #F5B942 0%, #FFD97D 28%, #38BDF8 100%);
  }

  /* Header */
  .a-header {
    padding: 18px 24px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    background: linear-gradient(108deg, rgba(245, 185, 66, 0.10) 0%, rgba(16, 22, 31, 0) 42%, rgba(56, 189, 248, 0.04) 100%);
    border-bottom: 1px solid #1B2533;
  }

  .a-hd-left {
    display: flex;
    align-items: center;
    gap: 14px;
    min-width: 0;
    flex: 1;
  }

  .a-crown-box {
    width: 60px;
    height: 60px;
    border-radius: 12px;
    flex-shrink: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 2px;
    background: linear-gradient(160deg, rgba(245, 185, 66, 0.20) 0%, rgba(245, 185, 66, 0.05) 100%);
    border: 1.5px solid rgba(245, 185, 66, 0.56);
    box-shadow: inset 0 1px 0 rgba(255, 217, 125, 0.22);
  }

  .a-crown-svg {
    width: 26px;
    height: 22px;
    display: block;
  }

  .a-crown-count {
    font-family: 'Noto Sans Mono CJK SC', 'Liberation Mono', monospace;
    font-size: 12px;
    font-weight: 800;
    color: #FFD97D;
    line-height: 1;
    white-space: nowrap;
  }

  .a-hd-info {
    min-width: 0;
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .a-hd-title {
    margin: 0;
    font-size: 25px;
    font-weight: 900;
    line-height: 1.12;
    letter-spacing: 0.015em;
    color: #F8FAFC;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .a-hd-pills {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 7px;
    min-width: 0;
  }

  .a-pill-gold {
    display: inline-block;
    max-width: 180px;
    padding: 3px 10px;
    border-radius: 5px;
    background: rgba(245, 185, 66, 0.14);
    border: 1px solid rgba(245, 185, 66, 0.42);
    color: #FFD97D;
    font-size: 11.5px;
    font-weight: 700;
    line-height: 1.3;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .a-pill-cyan {
    display: inline-block;
    padding: 3px 10px;
    border-radius: 5px;
    background: rgba(56, 189, 248, 0.11);
    border: 1px solid rgba(56, 189, 248, 0.34);
    color: #7DD3FC;
    font-size: 11.5px;
    font-weight: 700;
    line-height: 1.3;
    white-space: nowrap;
    flex-shrink: 0;
  }

  .a-pill-realtime {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 9px;
    border-radius: 5px;
    background: rgba(56, 189, 248, 0.18);
    border: 1px solid rgba(125, 211, 252, 0.50);
    color: #BAE6FD;
    font-size: 11px;
    font-weight: 700;
    line-height: 1.3;
    white-space: nowrap;
    flex-shrink: 0;
  }

  .a-rt-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: #38BDF8;
    display: inline-block;
    flex-shrink: 0;
  }

  .a-kpi-bar {
    display: grid;
    grid-template-columns: 92px 86px 86px minmax(116px, auto);
    background: #0C121B;
    border: 1px solid #223044;
    border-radius: 9px;
    overflow: hidden;
    flex-shrink: 0;
  }

  .a-kpi-cell {
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    justify-content: center;
    gap: 3px;
    min-width: 0;
  }

  .a-kpi-cell + .a-kpi-cell {
    border-left: 1px solid #1C2736;
  }

  .a-kpi-label {
    font-size: 10.5px;
    font-weight: 600;
    color: #94A3B8;
    white-space: nowrap;
  }

  .a-kpi-value {
    font-family: 'Noto Sans Mono CJK SC', 'Liberation Mono', monospace;
    font-size: 20px;
    font-weight: 800;
    line-height: 1.1;
    color: #F8FAFC;
    white-space: nowrap;
  }

  .a-kpi-value.is-gold {
    color: #FFD97D;
  }

  /* Sections */
  .a-section {
    padding: 18px 24px;
    border-bottom: 1px solid #1B2533;
  }

  .a-sec-hd {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 12px;
    min-width: 0;
  }

  .a-sec-title {
    margin: 0;
    font-size: 14.5px;
    font-weight: 800;
    color: #F1F5F9;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    white-space: nowrap;
    flex-shrink: 0;
  }

  .a-sec-title::before {
    content: '';
    width: 3px;
    height: 14px;
    border-radius: 2px;
    background: #F5B942;
    display: inline-block;
  }

  .a-sec-title.is-cyan-bar::before {
    background: #38BDF8;
  }

  .a-sec-sub {
    font-size: 11px;
    color: #64748B;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* Section 1: Calendar + Radar */
  .a-cal-split {
    display: grid;
    grid-template-columns: 620px 1fr;
    gap: 14px;
    align-items: stretch;
  }

  .a-cal-box {
    background: #0C121B;
    border: 1px solid #1D2838;
    border-radius: 9px;
    padding: 10px 12px 12px;
    min-width: 0;
  }

  .a-cal-dow {
    display: grid;
    grid-template-columns: repeat(7, minmax(0, 1fr));
    gap: 6px;
    margin-bottom: 7px;
  }

  .a-cal-dow span {
    text-align: center;
    font-size: 11px;
    font-weight: 700;
    color: #94A3B8;
  }

  .a-cal-grid {
    display: grid;
    grid-template-columns: repeat(7, minmax(0, 1fr));
    gap: 6px;
  }

  .a-day {
    height: 50px;
    border-radius: 6px;
    padding: 5px 6px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    position: relative;
    min-width: 0;
    overflow: hidden;
  }

  .a-day-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    line-height: 1;
  }

  .a-day-num {
    font-family: 'Noto Sans Mono CJK SC', 'Liberation Mono', monospace;
    font-size: 11px;
    font-weight: 700;
    color: #94A3B8;
  }

  .a-win-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: #F5B942;
    box-shadow: 0 0 6px rgba(245, 185, 66, 0.85);
    flex-shrink: 0;
  }

  .a-day-bottom {
    display: flex;
    justify-content: flex-end;
    align-items: flex-end;
    line-height: 1;
  }

  .a-day-stat {
    font-family: 'Noto Sans Mono CJK SC', 'Liberation Mono', monospace;
    font-size: 11px;
    font-weight: 800;
    white-space: nowrap;
  }

  .a-day-rest {
    font-size: 10.5px;
    font-weight: 600;
    color: #475569;
    white-space: nowrap;
  }

  .a-day.is-out {
    background: rgba(15, 21, 31, 0.45);
    border: 1px solid rgba(30, 41, 59, 0.35);
  }
  .a-day.is-out .a-day-num {
    color: #334155;
    font-weight: 500;
  }

  .a-day.is-future {
    background: rgba(15, 21, 31, 0.65);
    border: 1px dashed #243244;
  }
  .a-day.is-future .a-day-num {
    color: #475569;
    font-weight: 600;
  }

  .a-day.is-rest {
    background: #121822;
    border: 1px solid #1C2635;
  }
  .a-day.is-rest .a-day-num {
    color: #64748B;
  }

  .a-day.is-play {
    background: #101E2E;
    border: 1px solid #223B58;
  }
  .a-day.is-play .a-day-num {
    color: #93C5FD;
  }
  .a-day.is-play .a-day-stat {
    color: #7DD3FC;
  }

  .a-day.is-win1 {
    background: #1E1A11;
    border: 1px solid #755823;
  }
  .a-day.is-win1 .a-day-num {
    color: #FDE68A;
  }
  .a-day.is-win1 .a-day-stat {
    color: #FFD97D;
  }

  .a-day.is-win2 {
    background: #2C2212;
    border: 1px solid #AF7F29;
    box-shadow: inset 0 0 12px rgba(245, 185, 66, 0.14);
  }
  .a-day.is-win2 .a-day-num {
    color: #FEF08A;
  }
  .a-day.is-win2 .a-day-stat {
    color: #FFD97D;
  }

  .a-day.is-win3 {
    background: #3B2B11;
    border: 1px solid #E5A935;
    box-shadow: inset 0 0 16px rgba(245, 185, 66, 0.24), 0 0 8px rgba(245, 185, 66, 0.14);
  }
  .a-day.is-win3 .a-day-num {
    color: #FEF3C7;
  }
  .a-day.is-win3 .a-day-stat {
    color: #FFE49E;
  }

  .a-cal-side {
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    gap: 10px;
    min-width: 0;
  }

  .a-radar-card {
    background: #0C121B;
    border: 1px solid #1E293B;
    border-left: 3px solid #38BDF8;
    border-radius: 7px;
    padding: 11px 12px;
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
    flex: 1;
    justify-content: center;
  }

  .a-radar-card.is-gold {
    border-left-color: #F5B942;
    background: linear-gradient(90deg, rgba(245, 185, 66, 0.08) 0%, #0C121B 68%);
  }

  .a-radar-card.is-cyan {
    border-left-color: #38BDF8;
    background: linear-gradient(90deg, rgba(56, 189, 248, 0.07) 0%, #0C121B 68%);
  }

  .a-radar-card.is-red {
    border-left-color: #F87171;
    background: linear-gradient(90deg, rgba(248, 113, 113, 0.08) 0%, #0C121B 68%);
  }

  .a-radar-title {
    font-size: 10.5px;
    font-weight: 700;
    color: #94A3B8;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .a-radar-headline {
    font-size: 14.5px;
    font-weight: 900;
    color: #F8FAFC;
    line-height: 1.25;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .a-radar-card.is-gold .a-radar-headline {
    color: #FFD97D;
  }

  .a-radar-sub {
    font-size: 11px;
    color: #94A3B8;
    line-height: 1.3;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .a-legend {
    background: #0C121B;
    border: 1px solid #1E293B;
    border-radius: 7px;
    padding: 9px 11px;
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 6px 10px;
  }

  .a-legend-item {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 10.5px;
    color: #94A3B8;
    white-space: nowrap;
    min-width: 0;
  }

  .a-swatch {
    width: 11px;
    height: 11px;
    border-radius: 3px;
    flex-shrink: 0;
    display: inline-block;
  }

  .a-swatch.is-win2 {
    background: #3B2B11;
    border: 1px solid #E5A935;
  }
  .a-swatch.is-win1 {
    background: #1E1A11;
    border: 1px solid #755823;
  }
  .a-swatch.is-play {
    background: #101E2E;
    border: 1px solid #223B58;
  }
  .a-swatch.is-rest {
    background: #121822;
    border: 1px solid #243244;
  }

  /* Section 2: Leaderboard */
  .a-tbl {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }

  .a-tbl-head,
  .a-tr {
    display: grid;
    grid-template-columns: 36px minmax(0, 214px) 104px 104px 248px 1fr;
    gap: 8px;
    align-items: center;
    padding: 0 12px;
  }

  .a-tbl-head {
    padding-bottom: 8px;
    margin-bottom: 2px;
    border-bottom: 1px solid #1C2636;
    font-size: 11px;
    font-weight: 700;
    color: #64748B;
  }

  .a-th-center { text-align: center; }
  .a-th-right { text-align: right; }

  .a-tr {
    padding: 10px 12px;
    border-radius: 7px;
    background: #0D131D;
    border: 1px solid #192332;
    border-left: 3px solid transparent;
    min-width: 0;
  }

  .a-tr.is-mvp {
    background: linear-gradient(90deg, rgba(245, 185, 66, 0.14) 0%, rgba(245, 185, 66, 0.04) 45%, #0D131D 100%);
    border-color: rgba(245, 185, 66, 0.28);
    border-left: 3px solid #F5B942;
  }

  .a-col-rank {
    text-align: center;
  }

  .a-rank-num {
    font-family: 'Noto Sans Mono CJK SC', 'Liberation Mono', monospace;
    font-size: 13px;
    font-weight: 800;
    color: #64748B;
  }

  .a-rank-num.is-mvp-rank {
    color: #FFD97D;
  }

  .a-col-player {
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
    overflow: hidden;
  }

  .a-player-top {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    overflow: hidden;
  }

  .a-player-name {
    font-size: 14.5px;
    font-weight: 800;
    color: #F8FAFC;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .a-role-tag {
    display: inline-block;
    max-width: 78px;
    padding: 1px 6px;
    border-radius: 4px;
    background: rgba(148, 163, 184, 0.12);
    border: 1px solid rgba(148, 163, 184, 0.24);
    color: #CBD5E1;
    font-size: 10px;
    font-weight: 700;
    line-height: 1.35;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex-shrink: 0;
  }

  .a-mvp-tag {
    display: inline-block;
    padding: 1px 6px;
    border-radius: 4px;
    background: linear-gradient(135deg, #FFD97D, #F5B942);
    color: #1A1204;
    font-size: 9.5px;
    font-weight: 900;
    line-height: 1.35;
    letter-spacing: 0.04em;
    flex-shrink: 0;
  }

  .a-player-sub {
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
    overflow: hidden;
  }

  .a-player-id {
    font-family: 'Noto Sans Mono CJK SC', 'Liberation Mono', monospace;
    font-size: 10.5px;
    color: #64748B;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex-shrink: 1;
  }

  .a-id-sep {
    font-size: 10.5px;
    color: #475569;
    flex-shrink: 0;
  }

  .a-badge-sub {
    font-size: 10.5px;
    color: #94A3B8;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex-shrink: 2;
  }

  .a-col-wl,
  .a-col-kda,
  .a-col-revive {
    text-align: right;
    min-width: 0;
  }

  .a-wl-main,
  .a-kda-main,
  .a-dmg-main,
  .a-revive-main {
    font-family: 'Noto Sans Mono CJK SC', 'Liberation Mono', monospace;
    font-size: 14.5px;
    font-weight: 800;
    line-height: 1.25;
    white-space: nowrap;
  }

  .a-wl-main { color: #E2E8F0; }
  .a-wl-main.is-win { color: #FFD97D; }
  .a-kda-main { color: #7DD3FC; }
  .a-dmg-main { color: #F8FAFC; }
  .a-revive-main { color: #34D399; }

  .a-cell-sub {
    font-size: 10px;
    color: #64748B;
    white-space: nowrap;
    line-height: 1.3;
  }

  .a-col-dmg {
    display: flex;
    flex-direction: column;
    gap: 5px;
    min-width: 0;
  }

  .a-dmg-top {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 6px;
  }

  .a-dmg-track {
    height: 6px;
    width: 100%;
    border-radius: 999px;
    background: #1B2636;
    overflow: hidden;
  }

  .a-dmg-fill {
    height: 100%;
    border-radius: 999px;
    background: linear-gradient(90deg, #0284C7 0%, #38BDF8 100%);
  }

  .a-dmg-fill.is-mvp-bar {
    background: linear-gradient(90deg, #F5B942 0%, #D99B2E 42%, #38BDF8 100%);
  }

  .a-empty-row {
    padding: 20px;
    text-align: center;
    font-size: 12.5px;
    color: #64748B;
    background: #0D131D;
    border: 1px dashed #1F2D40;
    border-radius: 7px;
  }

  /* Section 3: Non-gun fun cards */
  .a-fun-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 12px;
  }

  .a-fun-card {
    background: #0C121B;
    border: 1px solid #1E293B;
    border-top: 2px solid var(--fun-accent);
    border-radius: 9px;
    padding: 13px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
  }

  .a-fun-card.is-orange {
    --fun-accent: #FB923C;
    --fun-soft: rgba(251, 146, 60, 0.12);
    --fun-border: rgba(251, 146, 60, 0.36);
    --fun-badge: #FDBA74;
  }

  .a-fun-card.is-purple {
    --fun-accent: #A78BFA;
    --fun-soft: rgba(167, 139, 250, 0.12);
    --fun-border: rgba(167, 139, 250, 0.36);
    --fun-badge: #C4B5FD;
  }

  .a-fun-card.is-cyan {
    --fun-accent: #38BDF8;
    --fun-soft: rgba(56, 189, 248, 0.12);
    --fun-border: rgba(56, 189, 248, 0.36);
    --fun-badge: #7DD3FC;
  }

  .a-fun-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    min-width: 0;
  }

  .a-fun-title-wrap {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
  }

  .a-fun-icon {
    width: 26px;
    height: 26px;
    border-radius: 6px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: var(--fun-soft);
    border: 1px solid var(--fun-border);
    color: var(--fun-accent);
    flex-shrink: 0;
  }

  .a-fun-svg {
    width: 15px;
    height: 15px;
    display: block;
  }

  .a-fun-title {
    margin: 0;
    font-size: 13.5px;
    font-weight: 800;
    color: #F1F5F9;
    white-space: nowrap;
  }

  .a-fun-badge {
    display: inline-block;
    max-width: 112px;
    padding: 2px 7px;
    border-radius: 4px;
    background: var(--fun-soft);
    border: 1px solid var(--fun-border);
    color: var(--fun-badge);
    font-size: 10px;
    font-weight: 700;
    line-height: 1.3;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .a-fun-metrics {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
    background: #090E15;
    border: 1px solid #1B2535;
    border-radius: 7px;
    padding: 9px 11px;
  }

  .a-fun-metric {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }

  .a-fun-val {
    font-family: 'Noto Sans Mono CJK SC', 'Liberation Mono', monospace;
    font-size: 20px;
    font-weight: 800;
    line-height: 1.15;
    color: var(--fun-accent);
    white-space: nowrap;
  }

  .a-fun-lbl {
    font-size: 10px;
    color: #64748B;
    white-space: nowrap;
  }

  .a-fun-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
    min-height: 22px;
  }

  .a-fun-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 7px;
    border-radius: 4px;
    background: #121B28;
    border: 1px solid #223044;
    font-size: 10.5px;
    line-height: 1.35;
    max-width: 100%;
    min-width: 0;
  }

  .a-chip-lbl {
    color: #CBD5E1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .a-chip-val {
    font-family: 'Noto Sans Mono CJK SC', 'Liberation Mono', monospace;
    font-weight: 800;
    color: #F8FAFC;
    flex-shrink: 0;
  }

  .a-fun-story {
    margin: 0;
    font-size: 11.5px;
    line-height: 1.52;
    color: #94A3B8;
    word-break: break-word;
    overflow-wrap: anywhere;
  }

  /* Section 4: 3-Dimension Deep Analysis */
  .a-ana-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
  }

  .a-ana-grid.is-single {
    grid-template-columns: 1fr;
  }

  .a-ana-card {
    background: #0C121B;
    border: 1px solid #1E293B;
    border-radius: 9px;
    padding: 13px 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
  }

  .a-ana-card.is-span-full {
    grid-column: 1 / -1;
  }

  .a-ana-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding-bottom: 8px;
    border-bottom: 1px solid #182230;
    min-width: 0;
  }

  .a-ana-player {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
    overflow: hidden;
  }

  .a-ana-name {
    font-size: 14px;
    font-weight: 800;
    color: #F8FAFC;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .a-ana-role {
    display: inline-block;
    max-width: 90px;
    padding: 1px 6px;
    border-radius: 4px;
    background: rgba(56, 189, 248, 0.10);
    border: 1px solid rgba(56, 189, 248, 0.25);
    color: #93C5FD;
    font-size: 10px;
    font-weight: 700;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .a-ana-stat {
    font-family: 'Noto Sans Mono CJK SC', 'Liberation Mono', monospace;
    font-size: 11px;
    font-weight: 800;
    color: #FFD97D;
    white-space: nowrap;
    flex-shrink: 0;
  }

  .a-dim-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .a-dim-row {
    display: grid;
    grid-template-columns: 72px 1fr;
    gap: 9px;
    align-items: start;
  }

  .a-dim-label {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 22px;
    border-radius: 4px;
    font-size: 10.5px;
    font-weight: 700;
    white-space: nowrap;
  }

  .d-loot {
    color: #7DD3FC;
    background: rgba(56, 189, 248, 0.12);
    border: 1px solid rgba(56, 189, 248, 0.30);
  }

  .d-fight {
    color: #FCD34D;
    background: rgba(245, 185, 66, 0.12);
    border: 1px solid rgba(245, 185, 66, 0.32);
  }

  .d-tip {
    color: #6EE7B7;
    background: rgba(52, 211, 153, 0.12);
    border: 1px solid rgba(52, 211, 153, 0.30);
  }

  .a-dim-text {
    margin: 0;
    font-size: 11.5px;
    line-height: 1.54;
    color: #CBD5E1;
    word-break: break-word;
    overflow-wrap: anywhere;
  }

  /* Footer */
  .a-footer {
    background: #0B111A;
    padding: 11px 24px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
    font-size: 10.5px;
    color: #64748B;
  }

  .a-footer-left,
  .a-footer-right {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    white-space: nowrap;
  }

  .a-footer-svg {
    width: 13px;
    height: 13px;
    color: #FBBF24;
    flex-shrink: 0;
  }

  .a-footer-cov {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    color: #FBBF24;
    font-weight: 600;
  }
`;

export function buildMonthlySummaryCardHtml(vm: MonthlyReportCardViewModel): string {
  const { summary, review, adviceMode } = vm;
  const showAdviceMeta = adviceMode !== 'off';
  const reviewsByAccountId = new Map(review.playerReviews.map((r) => [r.accountId, r]));

  const titleText = `${safeInt(summary.year)}年${safeInt(summary.month)}月 战术月报`;
  const realtimeDate = summary.asOfDate ?? summary.periodEndDate;
  const realtimeBadgeHtml = summary.isRealtime
    ? `<span class="a-pill-realtime"><span class="a-rt-dot" aria-hidden="true"></span>截至 ${escapeHtml(formatMmDd(realtimeDate))} 实时进度</span>`
    : '';

  const dowHtml = WEEKDAY_LABELS.map((label) => `<span>${label}</span>`).join('');
  const calendarCellsHtml = summary.calendarCells.map((cell) => renderCalendarCell(cell)).join('\n');
  const radarCardsHtml = summary.radarCards.map((card) => renderRadarCard(card)).join('\n');

  const playerRowsHtml =
    summary.players.length > 0
      ? summary.players
          .map((player, index) =>
            renderPlayerRow(
              player,
              index,
              reviewsByAccountId.get(player.accountId),
              showAdviceMeta,
            ),
          )
          .join('\n')
      : `<div class="a-empty-row">本月暂无出战记录</div>`;

  const funStories = showAdviceMeta ? review.funStories : undefined;
  const nonGunHtml = [
    renderNonGunCard(summary.nonGun.throwable, funStories?.throwable),
    renderNonGunCard(summary.nonGun.melee, funStories?.melee),
    renderNonGunCard(summary.nonGun.vehicle, funStories?.vehicle),
  ].join('\n');

  const analysisSectionHtml = renderAnalysisSection(vm);

  const realtimeSuffix = summary.isRealtime ? ' (实时)' : '';
  const hasPartialCoverage =
    Number.isFinite(summary.enhancedStatsCoverage) && summary.enhancedStatsCoverage < 1;
  const coveragePct = Math.max(
    0,
    Math.min(100, Math.round((summary.enhancedStatsCoverage || 0) * 100)),
  );
  const coverageHtml = hasPartialCoverage
    ? ` · <span class="a-footer-cov">${ICON_INFO}增强遥测覆盖率 ${coveragePct}%</span>`
    : '';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>${escapeHtml(titleText)} · ${escapeHtml(summary.channelName)}</title>
  <style>${MONTHLY_CARD_STYLES}</style>
</head>
<body>
  <div id="card-root" data-card-type="monthly-summary">
    <div class="a-shell">
      <div class="a-top-bar"></div>
      <header class="a-header">
        <div class="a-hd-left">
          <div class="a-crown-box">
            ${ICON_CROWN}
            <span class="a-crown-count">${safeInt(summary.totalWins)}鸡</span>
          </div>
          <div class="a-hd-info">
            <h1 class="a-hd-title">${escapeHtml(titleText)}</h1>
            <div class="a-hd-pills">
              <span class="a-pill-gold">${escapeHtml(summary.channelName)}</span>
              <span class="a-pill-cyan">出战 ${safeInt(summary.activeDays)} 天 / 休战 ${safeInt(summary.restDays)} 天</span>
              ${realtimeBadgeHtml}
            </div>
          </div>
        </div>
        <div class="a-kpi-bar">
          <div class="a-kpi-cell">
            <span class="a-kpi-label">月吃鸡率</span>
            <span class="a-kpi-value is-gold">${escapeHtml(formatPercent(summary.winRate))}</span>
          </div>
          <div class="a-kpi-cell">
            <span class="a-kpi-label">总对局</span>
            <span class="a-kpi-value">${safeInt(summary.totalMatches)}</span>
          </div>
          <div class="a-kpi-cell">
            <span class="a-kpi-label">全队淘汰</span>
            <span class="a-kpi-value">${escapeHtml(formatInt(summary.totalKills))}</span>
          </div>
          <div class="a-kpi-cell">
            <span class="a-kpi-label">总伤害</span>
            <span class="a-kpi-value">${escapeHtml(formatInt(summary.totalDamage))}</span>
          </div>
        </div>
      </header>

      <section class="a-section" data-section="calendar">
        <div class="a-sec-hd">
          <h2 class="a-sec-title">月度战绩日历</h2>
          <span class="a-sec-sub">格内数字为「吃鸡数/对局数」，周一至周日自然月排布</span>
        </div>
        <div class="a-cal-split">
          <div class="a-cal-box" data-calendar-weeks="${summary.calendarWeeks}">
            <div class="a-cal-dow">${dowHtml}</div>
            <div class="a-cal-grid">
              ${calendarCellsHtml}
            </div>
          </div>
          <aside class="a-cal-side">
            ${radarCardsHtml}
            <div class="a-legend">
              <span class="a-legend-item"><span class="a-swatch is-win2"></span>2+ 鸡大杀四方</span>
              <span class="a-legend-item"><span class="a-swatch is-win1"></span>1 鸡进账</span>
              <span class="a-legend-item"><span class="a-swatch is-play"></span>出战未吃鸡</span>
              <span class="a-legend-item"><span class="a-swatch is-rest"></span>休战日</span>
            </div>
          </aside>
        </div>
      </section>

      <section class="a-section" data-section="players">
        <div class="a-sec-hd">
          <h2 class="a-sec-title">玩家月度榜单</h2>
          <span class="a-sec-sub">按月度 KDA 与综合表现排序</span>
        </div>
        <div class="a-tbl">
          <div class="a-tbl-head">
            <div class="a-th-center">排名</div>
            <div>队员 / 定位</div>
            <div class="a-th-right">吃鸡 / 对局</div>
            <div class="a-th-right">KDA</div>
            <div>总伤害量</div>
            <div class="a-th-right">救援数</div>
          </div>
          ${playerRowsHtml}
        </div>
      </section>

      <section class="a-section" data-section="non-gun">
        <div class="a-sec-hd">
          <h2 class="a-sec-title">非枪械趣味数据</h2>
          <span class="a-sec-sub">道具爆破、冷兵器整活与载具碾压统计</span>
        </div>
        <div class="a-fun-grid">
          ${nonGunHtml}
        </div>
      </section>

      ${analysisSectionHtml}

      <footer class="a-footer">
        <span class="a-footer-left">KOOK PUBG Bot 月度战报 · 风格 A 战术指挥室</span>
        <span class="a-footer-right">统计周期 ${escapeHtml(summary.periodStartDate)} 至 ${escapeHtml(summary.periodEndDate)}${realtimeSuffix} · 活跃成员 ${safeInt(summary.activePlayerCount)} 人${coverageHtml}</span>
      </footer>
    </div>
  </div>
</body>
</html>`;
}
