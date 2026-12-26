import { RuleBasedMonthlySummaryProvider } from '../advice/monthly-summary-provider.js';
import type {
  AdviceMode,
  MonthlyCalendarCell,
  MonthlyCalendarHeatLevel,
  MonthlyNonGunCategoryData,
  MonthlyNonGunChip,
  MonthlyNonGunSummary,
  MonthlyPlayerAggregate,
  MonthlyRadarCard,
  MonthlyReportCardViewModel,
  MonthlySummaryData,
  MonthlySummaryReviewProvider,
  MonthlySummaryReviewResult,
} from '../advice/monthly-summary-types.js';
import type { KookRestClient } from '../kook/rest-client.js';
import type { NonGunMatchBreakdown } from '../pubg/types.js';
import type { AssetUrlCache } from '../render/asset-url-cache.js';
import type { PlaywrightCardRenderer } from '../render/card-renderer.js';
import {
  getGamingDateKey,
  type DailyMatchPlayerRecord,
} from '../storage/daily-stats-store.js';
import type { PipelineLogger } from './match-processor.js';

export interface ActiveRosterEntry {
  pubgName?: string;
  displayName?: string | null;
}

export interface AggregateMonthlyOptions {
  yearMonth: string;
  timezone: string;
  channelName: string;
  activeRosterById?:
    | ReadonlyMap<string, ActiveRosterEntry>
    | Readonly<Record<string, ActiveRosterEntry>>;
  currentGamingDate?: string;
}

export interface MonthlySummaryDailyStatsStore {
  listByMonth(yearMonth: string): DailyMatchPlayerRecord[];
  getMonthlySummarySent(yearMonth: string): string | null;
  markMonthlySummarySent(yearMonth: string, value: string): void;
}

export interface MonthlySummaryMatchStore {
  isAutoPushPaused(): boolean;
}

export interface MonthlySummaryRosterStore {
  listActive(): ReadonlyArray<{
    accountId: string;
    pubgName: string;
    displayName: string | null;
  }>;
}

export interface MonthlySummaryServiceOptions {
  dailyStatsStore: MonthlySummaryDailyStatsStore;
  matchStore: MonthlySummaryMatchStore;
  rosterStore: MonthlySummaryRosterStore;
  cardRenderer: Pick<PlaywrightCardRenderer, 'renderMonthlySummary'>;
  kookClient: Pick<KookRestClient, 'uploadAsset' | 'sendChannelImage'>;
  reviewProvider: MonthlySummaryReviewProvider;
  assetUrlCache?: Pick<AssetUrlCache, 'get' | 'set' | 'getOrUpload'>;
  canAutoPush?: () => boolean;
  channelId: string;
  channelName: string;
  timezone: string;
  adviceMode: AdviceMode;
  monthlySummaryEnabled: boolean;
  monthlySummaryHour: number;
  onKookPushSuccess?: () => void;
  onKookError?: (err: unknown) => void;
  nowMs?: () => number;
  logger?: PipelineLogger;
}

export interface PushMonthlySummaryOptions {
  yearMonth?: string;
  force?: boolean;
  markAsSent?: boolean;
  priority?: 'high' | 'normal';
  replyMsgId?: string;
}

export interface PushMonthlySummaryResult {
  sent: boolean;
  yearMonth: string;
  matchCount: number;
  playerCount: number;
  isRealtime: boolean;
  skippedReason?:
    | 'disabled'
    | 'invalid_month'
    | 'future_month'
    | 'no_matches'
    | 'already_sent'
    | 'quota';
}

export interface MonthlyLastSentStatus {
  lastTargetMonth: string;
  sentValue: string | null;
}

const YEAR_MONTH_PATTERN = /^(\d{4})-(0[1-9]|1[0-2])$/;
const DATE_KEY_PATTERN = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const EARLY_DEATH_THRESHOLD_SEC = 300;
const MVP_MIN_PARTICIPATION_RATIO = 0.25;
const MAX_SCHEDULED_RETRIES_PER_MONTH = 3;

const NOOP_LOGGER: PipelineLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function formatMmDd(dateStr: string): string {
  const match = dateStr.match(/^\d{4}-(\d{2})-(\d{2})$/);
  return match ? `${match[1]}/${match[2]}` : dateStr;
}

function formatCompactPercent(pct: number): string {
  const rounded = round1(pct);
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`;
}

export function isValidYearMonth(value: string): boolean {
  return YEAR_MONTH_PATTERN.test(value);
}

function parseYearMonth(yearMonth: string): { year: number; month: number } {
  const match = yearMonth.match(YEAR_MONTH_PATTERN);
  if (!match) {
    throw new Error(`Invalid yearMonth format: "${yearMonth}" (expected YYYY-MM)`);
  }
  return {
    year: Number.parseInt(match[1]!, 10),
    month: Number.parseInt(match[2]!, 10),
  };
}

function shiftMonth(yearMonth: string, deltaMonths: number): string {
  const { year, month } = parseYearMonth(yearMonth);
  const total = year * 12 + (month - 1) + deltaMonths;
  const nextYear = Math.floor(total / 12);
  const nextMonth = ((total % 12) + 12) % 12 + 1;
  return `${nextYear}-${pad2(nextMonth)}`;
}

function getDaysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function parseNonGunBreakdown(raw: string | null | undefined): NonGunMatchBreakdown | null {
  if (!raw || typeof raw !== 'string') {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as NonGunMatchBreakdown;
  } catch {
    return null;
  }
}

function accumulateWeaponMap(
  target: Map<string, number>,
  source: Record<string, number> | undefined,
): void {
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return;
  }
  for (const [label, count] of Object.entries(source)) {
    const cleaned = label.trim();
    if (!cleaned || typeof count !== 'number' || !Number.isFinite(count) || count <= 0) {
      continue;
    }
    target.set(cleaned, (target.get(cleaned) ?? 0) + count);
  }
}

function hasEnhancedV3Stats(record: DailyMatchPlayerRecord): boolean {
  if (
    record.nearestTeammateAtDeathM !== null &&
    record.nearestTeammateAtDeathM !== undefined
  ) {
    return true;
  }
  if (record.nonGunBreakdownJson !== null && record.nonGunBreakdownJson !== undefined) {
    return true;
  }
  const numericFields = [
    record.weaponsAcquired,
    record.walkDistance,
    record.rideDistance,
    record.swimDistance,
    record.roadKills,
    record.vehicleDestroys,
    record.meleeKills,
    record.meleeDamage,
    record.crossbowKills,
    record.crossbowDamage,
    record.vehicleImpactKills,
    record.vehicleImpactDamage,
    record.vehicleExplosionKills,
    record.vehicleExplosionDamage,
    record.medPickups,
    record.boostPickups,
    record.smokePickups,
    record.lv3GearPickups,
    record.endgameThrowablesUsed,
  ];
  return numericFields.some((v) => typeof v === 'number' && Number.isFinite(v) && v > 0);
}

function getRosterEntry(
  roster: AggregateMonthlyOptions['activeRosterById'],
  accountId: string,
): ActiveRosterEntry | undefined {
  if (!roster) {
    return undefined;
  }
  if (roster instanceof Map) {
    return roster.get(accountId);
  }
  return (roster as Readonly<Record<string, ActiveRosterEntry>>)[accountId];
}

function buildTopChips(
  map: Map<string, number>,
  totalKills: number,
  totalDamage: number,
  emptyLabel = '本月暂无入账',
): MonthlyNonGunChip[] {
  if (totalKills === 0 && totalDamage === 0) {
    return [{ label: emptyLabel }];
  }
  const chips = Array.from(map.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 4)
    .map(([label, value]) => ({ label, value }));
  if (chips.length === 0) {
    return [{ label: '累计伤害', value: Math.round(totalDamage) }];
  }
  return chips;
}

function isNextCalendarDay(prevDate: string, currDate: string): boolean {
  const prevMs = Date.parse(`${prevDate}T12:00:00.000Z`);
  const currMs = Date.parse(`${currDate}T12:00:00.000Z`);
  return Math.round((currMs - prevMs) / 86_400_000) === 1;
}

function extractLocalClock(
  ms: number,
  timezone: string,
): { year: number; month: number; day: number; hour: number } {
  const safeMs = Number.isFinite(ms) ? ms : Date.now();
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(safeMs));

  const year = Number.parseInt(parts.find((p) => p.type === 'year')?.value ?? '1970', 10);
  const month = Number.parseInt(parts.find((p) => p.type === 'month')?.value ?? '1', 10);
  const day = Number.parseInt(parts.find((p) => p.type === 'day')?.value ?? '1', 10);
  const rawHour = Number.parseInt(parts.find((p) => p.type === 'hour')?.value ?? '0', 10);
  return {
    year,
    month,
    day,
    hour: rawHour === 24 ? 0 : rawHour,
  };
}

/**
 * Pure monthly aggregator turning raw `daily_match_stats` rows for a target
 * `YYYY-MM` gaming month into `MonthlySummaryData` ready for review providers
 * and the Style A Tactical HUD card template.
 */
export function aggregateMonthlyRecords(
  records: readonly DailyMatchPlayerRecord[],
  options: AggregateMonthlyOptions,
): MonthlySummaryData {
  const { year, month } = parseYearMonth(options.yearMonth);
  const dim = getDaysInMonth(year, month);
  const monthPrefix = `${options.yearMonth}-`;
  const isRealtime = Boolean(
    options.currentGamingDate &&
      DATE_KEY_PATTERN.test(options.currentGamingDate) &&
      options.currentGamingDate.startsWith(monthPrefix),
  );
  const asOfDate = isRealtime ? options.currentGamingDate! : undefined;
  const periodStartDate = `${options.yearMonth}-01`;
  const periodEndDate = asOfDate ?? `${options.yearMonth}-${pad2(dim)}`;

  // Filter strictly to target gaming month and sort oldest -> newest for deterministic latest-name resolution.
  const monthRecords = records
    .filter((r) => r.gamingDate.startsWith(monthPrefix))
    .slice()
    .sort(
      (a, b) =>
        a.finishedAtMs - b.finishedAtMs ||
        a.matchId.localeCompare(b.matchId) ||
        a.accountId.localeCompare(b.accountId),
    );

  interface MutableMatch {
    matchKey: string;
    gamingDate: string;
    won: boolean;
    rank: number;
    finishedAtMs: number;
  }

  interface MutableDay {
    date: string;
    matches: number;
    wins: number;
    kills: number;
    damage: number;
    rankSum: number;
    validRankCount: number;
  }

  interface MutablePlayer {
    accountId: string;
    pubgName: string;
    displayName: string | null;
    matchesPlayed: number;
    wins: number;
    totalKills: number;
    totalAssists: number;
    totalDeaths: number;
    totalDbnos: number;
    totalDamage: number;
    totalRevives: number;
    headshotKills: number;
    longestKill: number;
    earlyDeathCount: number;
    totalHeals: number;
    totalBoosts: number;
    totalHealAmount: number;
    totalThrowablePickups: number;
    totalThrowablesUsed: number;
    totalSmokePickups: number;
    totalEndgameThrowablesUsed: number;
    totalMedPickups: number;
    totalBoostPickups: number;
    totalWeaponsAcquired: number;
    lv3GearPickups: number;
    nearestTeammateDistSum: number;
    nearestTeammateDistCount: number;
    bluezoneDeathCount: number;
    selfKillCount: number;
    totalFriendlyFireDamage: number;
    totalWalkDistance: number;
    totalRideDistance: number;
    nonGunKills: number;
    nonGunDamage: number;
    telemetryMatchesCount: number;
    enhancedStatsMatches: number;
  }

  const matchesByKey = new Map<string, MutableMatch>();
  const dayStats = new Map<string, MutableDay>();
  const playersById = new Map<string, MutablePlayer>();

  let enhancedRecordsCount = 0;

  // Non-gun aggregates
  let throwableKillsTotal = 0;
  let throwableDamageTotal = 0;
  const throwableBreakdown = new Map<string, number>();

  let meleeKillsTotal = 0;
  let meleeDamageTotal = 0;
  const meleeBreakdown = new Map<string, number>();

  let vehicleImpactKillsTotal = 0;
  let vehicleExplosionKillsTotal = 0;
  let vehicleDamageTotal = 0;
  let vehicleDestroysTotal = 0;

  for (const r of monthRecords) {
    const isEnhanced = hasEnhancedV3Stats(r);
    if (isEnhanced) {
      enhancedRecordsCount += 1;
    }

    // Deduplicate squad match participation strictly by `${matchId}:${rosterId}`
    const matchKey = `${r.matchId}:${r.rosterId}`;
    const existingMatch = matchesByKey.get(matchKey);
    if (!existingMatch) {
      matchesByKey.set(matchKey, {
        matchKey,
        gamingDate: r.gamingDate,
        won: r.won,
        rank: r.rank,
        finishedAtMs: r.finishedAtMs,
      });
    } else {
      existingMatch.won = existingMatch.won || r.won;
      if (r.rank > 0 && (existingMatch.rank <= 0 || r.rank < existingMatch.rank)) {
        existingMatch.rank = r.rank;
      }
      if (r.finishedAtMs > existingMatch.finishedAtMs) {
        existingMatch.finishedAtMs = r.finishedAtMs;
      }
    }

    // Day-level raw kills/damage aggregation (matches/wins filled from deduplicated matchesByKey)
    let day = dayStats.get(r.gamingDate);
    if (!day) {
      day = {
        date: r.gamingDate,
        matches: 0,
        wins: 0,
        kills: 0,
        damage: 0,
        rankSum: 0,
        validRankCount: 0,
      };
      dayStats.set(r.gamingDate, day);
    }
    day.kills += r.kills;
    day.damage = round1(day.damage + r.damageDealt);

    // Non-gun aggregation (strictly per-match Math.max for vehicle impact kills)
    const matchImpactKills = r.telemetryDegraded
      ? (r.roadKills ?? 0)
      : Math.max(r.vehicleImpactKills ?? 0, r.roadKills ?? 0);
    const matchExplosionKills = r.telemetryDegraded ? 0 : (r.vehicleExplosionKills ?? 0);
    const matchVehicleDamage = r.telemetryDegraded
      ? 0
      : (r.vehicleImpactDamage ?? 0) + (r.vehicleExplosionDamage ?? 0);
    const matchMeleeKills = r.telemetryDegraded
      ? 0
      : (r.meleeKills ?? 0) + (r.crossbowKills ?? 0);
    const matchMeleeDamage = r.telemetryDegraded
      ? 0
      : (r.meleeDamage ?? 0) + (r.crossbowDamage ?? 0);
    const matchThrowableKills = r.telemetryDegraded ? 0 : r.throwableKills;
    const matchThrowableDamage = r.telemetryDegraded ? 0 : r.throwableDamage;

    vehicleImpactKillsTotal += matchImpactKills;
    vehicleExplosionKillsTotal += matchExplosionKills;
    vehicleDamageTotal = round1(vehicleDamageTotal + matchVehicleDamage);
    vehicleDestroysTotal += r.vehicleDestroys ?? 0;

    throwableKillsTotal += matchThrowableKills;
    throwableDamageTotal = round1(throwableDamageTotal + matchThrowableDamage);
    meleeKillsTotal += matchMeleeKills;
    meleeDamageTotal = round1(meleeDamageTotal + matchMeleeDamage);

    if (!r.telemetryDegraded && r.nonGunBreakdownJson) {
      const breakdown = parseNonGunBreakdown(r.nonGunBreakdownJson);
      if (breakdown) {
        accumulateWeaponMap(throwableBreakdown, breakdown.throwableKills);
        accumulateWeaponMap(meleeBreakdown, breakdown.meleeKills);
      }
    }

    // Player stats
    let player = playersById.get(r.accountId);
    if (!player) {
      player = {
        accountId: r.accountId,
        pubgName: r.pubgName,
        displayName: r.displayName,
        matchesPlayed: 0,
        wins: 0,
        totalKills: 0,
        totalAssists: 0,
        totalDeaths: 0,
        totalDbnos: 0,
        totalDamage: 0,
        totalRevives: 0,
        headshotKills: 0,
        longestKill: 0,
        earlyDeathCount: 0,
        totalHeals: 0,
        totalBoosts: 0,
        totalHealAmount: 0,
        totalThrowablePickups: 0,
        totalThrowablesUsed: 0,
        totalSmokePickups: 0,
        totalEndgameThrowablesUsed: 0,
        totalMedPickups: 0,
        totalBoostPickups: 0,
        totalWeaponsAcquired: 0,
        lv3GearPickups: 0,
        nearestTeammateDistSum: 0,
        nearestTeammateDistCount: 0,
        bluezoneDeathCount: 0,
        selfKillCount: 0,
        totalFriendlyFireDamage: 0,
        totalWalkDistance: 0,
        totalRideDistance: 0,
        nonGunKills: 0,
        nonGunDamage: 0,
        telemetryMatchesCount: 0,
        enhancedStatsMatches: 0,
      };
      playersById.set(r.accountId, player);
    } else {
      if (r.pubgName) {
        player.pubgName = r.pubgName;
      }
      if (r.displayName !== null) {
        player.displayName = r.displayName;
      }
    }

    player.matchesPlayed += 1;
    if (r.won) {
      player.wins += 1;
    }
    player.totalKills += r.kills;
    player.totalAssists += r.assists;
    player.totalDeaths += r.deaths;
    player.totalDbnos += r.dbnos;
    player.totalDamage = round1(player.totalDamage + r.damageDealt);
    player.totalRevives += r.revives;
    player.headshotKills += r.headshotKills;
    if (r.longestKill > player.longestKill) {
      player.longestKill = r.longestKill;
    }
    if (r.deaths > 0 && r.survivalTimeSec < EARLY_DEATH_THRESHOLD_SEC) {
      player.earlyDeathCount += 1;
    }
    player.totalHeals += r.heals;
    player.totalBoosts += r.boosts;
    player.totalWeaponsAcquired += r.weaponsAcquired ?? 0;
    player.totalWalkDistance += r.walkDistance ?? 0;
    player.totalRideDistance += r.rideDistance ?? 0;
    player.nonGunKills += matchThrowableKills + matchMeleeKills + matchImpactKills + matchExplosionKills;
    player.nonGunDamage = round1(
      player.nonGunDamage + matchThrowableDamage + matchMeleeDamage + matchVehicleDamage,
    );

    if (isEnhanced) {
      player.enhancedStatsMatches += 1;
    }

    if (!r.telemetryDegraded) {
      player.telemetryMatchesCount += 1;
      player.totalHealAmount = round1(player.totalHealAmount + r.healAmount);
      player.totalThrowablePickups += r.throwablePickups;
      player.totalThrowablesUsed += r.throwablesUsed;
      player.totalSmokePickups += r.smokePickups ?? 0;
      player.totalEndgameThrowablesUsed += r.endgameThrowablesUsed ?? 0;
      player.totalMedPickups += r.medPickups ?? 0;
      player.totalBoostPickups += r.boostPickups ?? 0;
      player.lv3GearPickups += r.lv3GearPickups ?? 0;
      player.totalFriendlyFireDamage = round1(
        player.totalFriendlyFireDamage + r.friendlyFireDamage,
      );
      if (r.diedOutsideSafeZone) {
        player.bluezoneDeathCount += 1;
      }
      if (r.selfKilled) {
        player.selfKillCount += 1;
      }
      if (
        typeof r.nearestTeammateAtDeathM === 'number' &&
        Number.isFinite(r.nearestTeammateAtDeathM)
      ) {
        player.nearestTeammateDistSum += r.nearestTeammateAtDeathM;
        player.nearestTeammateDistCount += 1;
      }
    }
  }

  // Apply active roster names (latest display_name/pubg_name wins for active members)
  for (const player of playersById.values()) {
    const active = getRosterEntry(options.activeRosterById, player.accountId);
    if (active) {
      if (active.pubgName?.trim()) {
        player.pubgName = active.pubgName.trim();
      }
      if (active.displayName !== undefined) {
        player.displayName = active.displayName;
      }
    }
  }

  // Populate deduplicated daily match/win/rank totals
  const dedupMatches = Array.from(matchesByKey.values()).sort(
    (a, b) => a.finishedAtMs - b.finishedAtMs || a.matchKey.localeCompare(b.matchKey),
  );
  for (const m of dedupMatches) {
    const day = dayStats.get(m.gamingDate);
    if (!day) {
      continue;
    }
    day.matches += 1;
    if (m.won) {
      day.wins += 1;
    }
    if (m.rank > 0) {
      day.rankSum += m.rank;
      day.validRankCount += 1;
    }
  }

  const totalMatches = dedupMatches.length;
  const totalWins = dedupMatches.reduce((sum, m) => sum + (m.won ? 1 : 0), 0);
  const winRate = totalMatches > 0 ? round1((totalWins / totalMatches) * 100) : 0;
  const totalKills = monthRecords.reduce((sum, r) => sum + r.kills, 0);
  const totalDamage = round1(monthRecords.reduce((sum, r) => sum + r.damageDealt, 0));
  const enhancedStatsCoverage =
    monthRecords.length > 0 ? round2(enhancedRecordsCount / monthRecords.length) : 0;

  // Dynamic 4 / 5 / 6 week (28 / 35 / 42 cell) Mon-Sun calendar
  const firstDowUtc = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const leadingCount = (firstDowUtc + 6) % 7;
  const totalCells = Math.ceil((leadingCount + dim) / 7) * 7;
  const trailingCount = totalCells - leadingCount - dim;
  const calendarWeeks = (totalCells / 7) as 4 | 5 | 6;

  const calendarCells: MonthlyCalendarCell[] = [];

  const prevMonthKey = shiftMonth(options.yearMonth, -1);
  const { year: prevY, month: prevM } = parseYearMonth(prevMonthKey);
  const prevDim = getDaysInMonth(prevY, prevM);
  for (let i = leadingCount - 1; i >= 0; i -= 1) {
    const d = prevDim - i;
    calendarCells.push({
      date: `${prevMonthKey}-${pad2(d)}`,
      dayOfMonth: d,
      inCurrentMonth: false,
      isFuture: false,
      matches: 0,
      wins: 0,
      kills: 0,
      damage: 0,
      heatLevel: 'out',
    });
  }

  let activeDays = 0;
  let restDays = 0;
  const activeDayList: Array<MutableDay & { avgRank: number }> = [];

  for (let d = 1; d <= dim; d += 1) {
    const dateKey = `${options.yearMonth}-${pad2(d)}`;
    const isFuture = asOfDate !== undefined && dateKey > asOfDate;
    const day = dayStats.get(dateKey);
    const matches = day?.matches ?? 0;
    const wins = day?.wins ?? 0;
    const kills = day?.kills ?? 0;
    const damage = day?.damage ?? 0;

    let heatLevel: MonthlyCalendarHeatLevel;
    if (isFuture) {
      heatLevel = 'future';
    } else if (matches === 0) {
      heatLevel = 'rest';
      restDays += 1;
    } else {
      activeDays += 1;
      activeDayList.push({
        date: dateKey,
        matches,
        wins,
        kills,
        damage,
        rankSum: day?.rankSum ?? 0,
        validRankCount: day?.validRankCount ?? 0,
        avgRank:
          day && day.validRankCount > 0 ? round1(day.rankSum / day.validRankCount) : 0,
      });
      if (wins >= 3) {
        heatLevel = 'win3';
      } else if (wins === 2) {
        heatLevel = 'win2';
      } else if (wins === 1) {
        heatLevel = 'win1';
      } else {
        heatLevel = 'play';
      }
    }

    calendarCells.push({
      date: dateKey,
      dayOfMonth: d,
      inCurrentMonth: true,
      isFuture,
      matches,
      wins,
      kills,
      damage,
      heatLevel,
    });
  }

  const nextMonthKey = shiftMonth(options.yearMonth, 1);
  for (let d = 1; d <= trailingCount; d += 1) {
    calendarCells.push({
      date: `${nextMonthKey}-${pad2(d)}`,
      dayOfMonth: d,
      inCurrentMonth: false,
      isFuture: false,
      matches: 0,
      wins: 0,
      kills: 0,
      damage: 0,
      heatLevel: 'out',
    });
  }

  // 3 Radar Cards (§4.3.B)
  const winningDays = activeDayList.filter((d) => d.wins > 0);
  let peakCard: MonthlyRadarCard;
  if (activeDayList.length === 0) {
    peakCard = {
      kind: 'peak',
      title: '本月巅峰之夜',
      headline: '本月暂无出战',
      subtitle: '下月集结再战',
      accent: 'gold',
    };
  } else if (winningDays.length > 0) {
    winningDays.sort(
      (a, b) =>
        b.wins - a.wins ||
        b.wins / b.matches - a.wins / a.matches ||
        b.kills - a.kills ||
        b.damage - a.damage ||
        a.date.localeCompare(b.date),
    );
    const best = winningDays[0]!;
    peakCard = {
      kind: 'peak',
      title: '本月巅峰之夜',
      headline: `${formatMmDd(best.date)} ${best.wins}鸡/${best.matches}局`,
      subtitle: `胜率 ${formatCompactPercent((best.wins / best.matches) * 100)} · 全队 ${best.kills} 杀`,
      accent: 'gold',
    };
  } else {
    const byFirepower = activeDayList
      .slice()
      .sort((a, b) => b.kills - a.kills || b.damage - a.damage || a.date.localeCompare(b.date));
    const best = byFirepower[0]!;
    peakCard = {
      kind: 'peak',
      title: '本月火力巅峰夜',
      headline: `${formatMmDd(best.date)} 0鸡/${best.matches}局`,
      subtitle: `全队 ${best.kills} 杀 · 伤害 ${Math.round(best.damage).toLocaleString('en-US')}`,
      accent: 'gold',
    };
  }

  // Win streak & active day streak
  let curStreak = 0;
  let curStart = '';
  let maxWinStreak = 0;
  let bestStart = '';
  let bestEnd = '';
  for (const m of dedupMatches) {
    if (m.won) {
      if (curStreak === 0) {
        curStart = m.gamingDate;
      }
      curStreak += 1;
      if (curStreak > maxWinStreak) {
        maxWinStreak = curStreak;
        bestStart = curStart;
        bestEnd = m.gamingDate;
      }
    } else {
      curStreak = 0;
      curStart = '';
    }
  }

  let maxActiveDayStreak = 0;
  let curDayStreak = 0;
  let prevActiveDate = '';
  for (const d of activeDayList) {
    if (prevActiveDate && isNextCalendarDay(prevActiveDate, d.date)) {
      curDayStreak += 1;
    } else {
      curDayStreak = 1;
    }
    prevActiveDate = d.date;
    if (curDayStreak > maxActiveDayStreak) {
      maxActiveDayStreak = curDayStreak;
    }
  }

  let streakCard: MonthlyRadarCard;
  if (maxWinStreak >= 2) {
    streakCard = {
      kind: 'streak',
      title: '最长连鸡节奏',
      headline: `${maxWinStreak} 连鸡`,
      subtitle:
        bestStart === bestEnd
          ? `${formatMmDd(bestStart)} 单夜连捷`
          : `${formatMmDd(bestStart)}–${formatMmDd(bestEnd)} 火力全开`,
      accent: 'cyan',
    };
  } else if (maxWinStreak === 1) {
    streakCard = {
      kind: 'streak',
      title: '最长连鸡节奏',
      headline: '单鸡收官',
      subtitle: `本月斩获 ${totalWins} 鸡，下月冲连鸡`,
      accent: 'cyan',
    };
  } else {
    streakCard = {
      kind: 'streak',
      title: '最长连鸡节奏',
      headline: `连战 ${maxActiveDayStreak} 天`,
      subtitle: totalMatches > 0 ? '本月暂未吃鸡，蓄力下月首鸡' : '本月暂无对局记录',
      accent: 'cyan',
    };
  }

  const zeroWinDays = activeDayList.filter((d) => d.wins === 0);
  let worstCard: MonthlyRadarCard;
  if (activeDayList.length === 0) {
    worstCard = {
      kind: 'worst',
      title: '最惨坐牢夜',
      headline: '暂无记录',
      subtitle: '本月尚未发车',
      accent: 'red',
    };
  } else if (zeroWinDays.length === 0) {
    worstCard = {
      kind: 'worst',
      title: '最惨坐牢夜',
      headline: '出战必吃鸡',
      subtitle: `本月 ${activeDays} 个出战日全部有鸡入账！`,
      accent: 'red',
    };
  } else {
    zeroWinDays.sort(
      (a, b) =>
        b.matches - a.matches ||
        b.avgRank - a.avgRank ||
        a.damage - b.damage ||
        a.date.localeCompare(b.date),
    );
    const worst = zeroWinDays[0]!;
    worstCard = {
      kind: 'worst',
      title: '最惨坐牢夜',
      headline: `${formatMmDd(worst.date)} 0鸡/${worst.matches}局`,
      subtitle: `均排 #${worst.avgRank} · 颗粒无收`,
      accent: 'red',
    };
  }

  const radarCards: MonthlyRadarCard[] = [peakCard, streakCard, worstCard];

  // Player leaderboard (§4.3.C)
  let maxPlayerDamage = 0;
  for (const p of playersById.values()) {
    if (p.totalDamage > maxPlayerDamage) {
      maxPlayerDamage = p.totalDamage;
    }
  }

  const players: MonthlyPlayerAggregate[] = Array.from(playersById.values())
    .map((p): MonthlyPlayerAggregate => {
      const mDenom = Math.max(1, p.matchesPlayed);
      const tDenom = p.telemetryMatchesCount;
      const kda = round2((p.totalKills + p.totalAssists) / Math.max(1, p.totalDeaths));
      const avgDamage = round1(p.totalDamage / mDenom);
      const playerWinRate = round1((p.wins / mDenom) * 100);
      const damageBarPct =
        maxPlayerDamage > 0
          ? Math.min(100, Math.max(4, Math.round((p.totalDamage / maxPlayerDamage) * 100)))
          : 0;
      const compositeScore = round2(
        kda * 25 + avgDamage * 0.12 + (p.wins / mDenom) * 40 + (p.totalRevives / mDenom) * 12,
      );
      const throwableUseRatio =
        p.totalThrowablePickups > 0
          ? round2(Math.min(1, p.totalThrowablesUsed / p.totalThrowablePickups))
          : 0;

      return {
        accountId: p.accountId,
        pubgName: p.pubgName,
        displayName: p.displayName,
        matchesPlayed: p.matchesPlayed,
        wins: p.wins,
        winRate: playerWinRate,
        totalKills: p.totalKills,
        totalAssists: p.totalAssists,
        totalDeaths: p.totalDeaths,
        kda,
        totalDamage: round1(p.totalDamage),
        avgDamage,
        damageBarPct,
        totalRevives: p.totalRevives,
        compositeScore,
        isMvp: false,
        avgThrowablePickups: tDenom > 0 ? round1(p.totalThrowablePickups / tDenom) : 0,
        avgThrowablesUsed: tDenom > 0 ? round1(p.totalThrowablesUsed / tDenom) : 0,
        throwableUseRatio,
        avgSmokePickups: tDenom > 0 ? round1(p.totalSmokePickups / tDenom) : 0,
        avgEndgameThrowablesUsed: tDenom > 0 ? round1(p.totalEndgameThrowablesUsed / tDenom) : 0,
        avgMedPickups: tDenom > 0 ? round1(p.totalMedPickups / tDenom) : 0,
        avgBoostPickups: tDenom > 0 ? round1(p.totalBoostPickups / tDenom) : 0,
        avgHeals: round1(p.totalHeals / mDenom),
        avgBoosts: round1(p.totalBoosts / mDenom),
        avgHealAmount: tDenom > 0 ? round1(p.totalHealAmount / tDenom) : 0,
        avgWeaponsAcquired: round1(p.totalWeaponsAcquired / mDenom),
        lv3GearPickups: p.lv3GearPickups,
        killToDbnoRatio: round2(p.totalKills / Math.max(1, p.totalDbnos)),
        headshotRate: p.totalKills > 0 ? round2(Math.min(1, p.headshotKills / p.totalKills)) : 0,
        longestKill: round1(p.longestKill),
        earlyDeathRate: round2(Math.min(1, p.earlyDeathCount / mDenom)),
        avgNearestTeammateAtDeathM:
          p.nearestTeammateDistCount > 0
            ? round1(p.nearestTeammateDistSum / p.nearestTeammateDistCount)
            : null,
        bluezoneDeathCount: p.bluezoneDeathCount,
        selfKillCount: p.selfKillCount,
        totalFriendlyFireDamage: round1(p.totalFriendlyFireDamage),
        avgWalkDistance: round1(p.totalWalkDistance / mDenom),
        avgRideDistance: round1(p.totalRideDistance / mDenom),
        nonGunKills: p.nonGunKills,
        nonGunDamage: round1(p.nonGunDamage),
        enhancedStatsMatches: p.enhancedStatsMatches,
      };
    })
    .sort(
      (a, b) =>
        b.compositeScore - a.compositeScore ||
        b.kda - a.kda ||
        b.totalDamage - a.totalDamage ||
        b.wins - a.wins ||
        b.matchesPlayed - a.matchesPlayed ||
        a.accountId.localeCompare(b.accountId),
    );

  if (players.length > 0) {
    const minMvpMatches = Math.max(1, Math.ceil(totalMatches * MVP_MIN_PARTICIPATION_RATIO));
    const mvpCandidate = players.find((p) => p.matchesPlayed >= minMvpMatches) ?? players[0]!;
    mvpCandidate.isMvp = true;
  }

  // Non-gun summary (§4.2.3)
  const throwableChips = buildTopChips(throwableBreakdown, throwableKillsTotal, throwableDamageTotal);
  const throwableData: MonthlyNonGunCategoryData = {
    category: 'throwable',
    title: '道具战果',
    badge:
      throwableKillsTotal >= 15
        ? '爆破狂魔'
        : throwableKillsTotal >= 5
          ? '雷神附体'
          : throwableKillsTotal > 0
            ? '战术投掷'
            : '烟雾掩护',
    kills: throwableKillsTotal,
    damage: round1(throwableDamageTotal),
    chips: throwableChips,
    defaultStory:
      throwableKillsTotal === 0 && throwableDamageTotal === 0
        ? '本月全员专注枪线对抗，暂无投掷物淘汰或伤害入账。'
        : `本月道具淘汰 ${throwableKillsTotal} 人，累计造成 ${Math.round(throwableDamageTotal)} 伤害${throwableChips[0]?.value ? `，主力为${throwableChips[0].label}` : ''}。`,
  };

  const meleeChips = buildTopChips(meleeBreakdown, meleeKillsTotal, meleeDamageTotal);
  const meleeData: MonthlyNonGunCategoryData = {
    category: 'melee',
    title: '冷兵器战果',
    badge: meleeKillsTotal >= 5 ? '冷锋战神' : meleeKillsTotal > 0 ? '整活大师' : '老实对枪',
    kills: meleeKillsTotal,
    damage: round1(meleeDamageTotal),
    chips: meleeChips,
    defaultStory:
      meleeKillsTotal === 0 && meleeDamageTotal === 0
        ? '本月全员老实对枪，未触发冷兵器与十字弩整活。'
        : `本月冷兵器与十字弩淘汰 ${meleeKillsTotal} 人，累计伤害 ${Math.round(meleeDamageTotal)}。`,
  };

  const vehicleKillsTotal = vehicleImpactKillsTotal + vehicleExplosionKillsTotal;
  let vehicleChips: MonthlyNonGunChip[];
  if (vehicleKillsTotal === 0 && vehicleDamageTotal === 0) {
    vehicleChips = [{ label: '本月暂无入账' }];
  } else {
    vehicleChips = [];
    if (vehicleImpactKillsTotal > 0) {
      vehicleChips.push({ label: '碾压撞杀', value: vehicleImpactKillsTotal });
    }
    if (vehicleExplosionKillsTotal > 0) {
      vehicleChips.push({ label: '扫爆载具', value: vehicleExplosionKillsTotal });
    }
    if (vehicleDestroysTotal > 0) {
      vehicleChips.push({ label: '炸毁载具', value: vehicleDestroysTotal });
    }
    if (vehicleChips.length === 0) {
      vehicleChips.push({ label: '载具伤敌', value: Math.round(vehicleDamageTotal) });
    }
  }

  const vehicleData: MonthlyNonGunCategoryData = {
    category: 'vehicle',
    title: '载具战果',
    badge: vehicleKillsTotal >= 5 ? '秋名山车神' : vehicleKillsTotal > 0 ? '公路战车' : '老司机稳驾',
    kills: vehicleKillsTotal,
    damage: round1(vehicleDamageTotal),
    chips: vehicleChips,
    defaultStory:
      vehicleKillsTotal === 0 && vehicleDamageTotal === 0
        ? '本月载具专心跑毒转移，未留下撞击或爆炸淘汰记录。'
        : `本月载具淘汰 ${vehicleKillsTotal} 人（撞杀 ${vehicleImpactKillsTotal} / 爆炸 ${vehicleExplosionKillsTotal}），累计伤害 ${Math.round(vehicleDamageTotal)}。`,
  };

  const nonGun: MonthlyNonGunSummary = {
    throwable: throwableData,
    melee: meleeData,
    vehicle: vehicleData,
  };

  return {
    yearMonth: options.yearMonth,
    year,
    month,
    periodStartDate,
    periodEndDate,
    isRealtime,
    ...(asOfDate ? { asOfDate } : {}),
    channelName: options.channelName,
    timezone: options.timezone,
    totalMatches,
    totalWins,
    winRate,
    totalKills,
    totalDamage,
    activeDays,
    restDays,
    activePlayerCount: players.length,
    enhancedStatsCoverage,
    calendarCells,
    calendarWeeks,
    radarCards,
    players,
    nonGun,
  };
}

export class MonthlySummaryService {
  private readonly dailyStatsStore: MonthlySummaryDailyStatsStore;
  private readonly matchStore: MonthlySummaryMatchStore;
  private readonly rosterStore: MonthlySummaryRosterStore;
  private readonly cardRenderer: MonthlySummaryServiceOptions['cardRenderer'];
  private readonly kookClient: MonthlySummaryServiceOptions['kookClient'];
  private readonly reviewProvider: MonthlySummaryReviewProvider;
  private readonly assetUrlCache?: MonthlySummaryServiceOptions['assetUrlCache'];
  private readonly canAutoPush?: () => boolean;
  private readonly channelId: string;
  private readonly channelName: string;
  private readonly timezone: string;
  private readonly adviceMode: AdviceMode;
  private readonly monthlySummaryEnabled: boolean;
  private readonly monthlySummaryHour: number;
  private readonly onKookPushSuccess?: () => void;
  private readonly onKookError?: (err: unknown) => void;
  private readonly nowMs: () => number;
  private readonly logger: PipelineLogger;

  private readonly retryCountsByMonth = new Map<string, number>();
  private readonly inFlightTasks = new Set<Promise<unknown>>();
  private inFlightScheduled: Promise<PushMonthlySummaryResult | null> | null = null;

  constructor(options: MonthlySummaryServiceOptions) {
    this.dailyStatsStore = options.dailyStatsStore;
    this.matchStore = options.matchStore;
    this.rosterStore = options.rosterStore;
    this.cardRenderer = options.cardRenderer;
    this.kookClient = options.kookClient;
    this.reviewProvider = options.reviewProvider;
    this.assetUrlCache = options.assetUrlCache;
    this.canAutoPush = options.canAutoPush;
    this.channelId = options.channelId;
    this.channelName = options.channelName;
    this.timezone = options.timezone;
    this.adviceMode = options.adviceMode;
    this.monthlySummaryEnabled = options.monthlySummaryEnabled;
    this.monthlySummaryHour = options.monthlySummaryHour;
    this.onKookPushSuccess = options.onKookPushSuccess;
    this.onKookError = options.onKookError;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.logger = options.logger ?? NOOP_LOGGER;
  }

  private getCurrentGamingContext(): { currentGamingDate: string; currentGamingMonth: string } {
    const currentGamingDate = getGamingDateKey(this.nowMs(), this.timezone);
    return {
      currentGamingDate,
      currentGamingMonth: currentGamingDate.slice(0, 7),
    };
  }

  private trackInFlight<T>(promise: Promise<T>): Promise<T> {
    this.inFlightTasks.add(promise);
    const cleanup = () => {
      this.inFlightTasks.delete(promise);
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  async waitForInFlight(): Promise<void> {
    while (this.inFlightTasks.size > 0) {
      await Promise.allSettled(Array.from(this.inFlightTasks));
    }
  }

  getLastSentStatus(): MonthlyLastSentStatus {
    const { currentGamingMonth } = this.getCurrentGamingContext();
    const lastTargetMonth = shiftMonth(currentGamingMonth, -1);
    return {
      lastTargetMonth,
      sentValue: this.dailyStatsStore.getMonthlySummarySent(lastTargetMonth),
    };
  }

  async pushMonthlySummary(
    options?: PushMonthlySummaryOptions,
  ): Promise<PushMonthlySummaryResult> {
    const task = this.executePushMonthlySummary(options);
    return this.trackInFlight(task);
  }

  private async executePushMonthlySummary(
    options?: PushMonthlySummaryOptions,
  ): Promise<PushMonthlySummaryResult> {
    const { currentGamingDate, currentGamingMonth } = this.getCurrentGamingContext();
    const targetYearMonth = options?.yearMonth?.trim() || shiftMonth(currentGamingMonth, -1);
    const markAsSent = options?.markAsSent === true;
    const force = options?.force === true;
    const replyMsgId = options?.replyMsgId?.trim() || undefined;
    const priority = options?.priority ?? (markAsSent ? 'normal' : 'high');

    if (!isValidYearMonth(targetYearMonth)) {
      return {
        sent: false,
        yearMonth: targetYearMonth,
        matchCount: 0,
        playerCount: 0,
        isRealtime: false,
        skippedReason: 'invalid_month',
      };
    }

    if (targetYearMonth > currentGamingMonth) {
      return {
        sent: false,
        yearMonth: targetYearMonth,
        matchCount: 0,
        playerCount: 0,
        isRealtime: false,
        skippedReason: 'future_month',
      };
    }

    const isRealtime = targetYearMonth === currentGamingMonth;

    if (!force && this.canAutoPush && !this.canAutoPush()) {
      return {
        sent: false,
        yearMonth: targetYearMonth,
        matchCount: 0,
        playerCount: 0,
        isRealtime,
        skippedReason: 'quota',
      };
    }

    if (!force && markAsSent && this.dailyStatsStore.getMonthlySummarySent(targetYearMonth) !== null) {
      return {
        sent: false,
        yearMonth: targetYearMonth,
        matchCount: 0,
        playerCount: 0,
        isRealtime,
        skippedReason: 'already_sent',
      };
    }

    const records = this.dailyStatsStore.listByMonth(targetYearMonth);
    if (records.length === 0) {
      if (markAsSent) {
        this.dailyStatsStore.markMonthlySummarySent(targetYearMonth, 'skipped_empty');
      }
      return {
        sent: false,
        yearMonth: targetYearMonth,
        matchCount: 0,
        playerCount: 0,
        isRealtime,
        skippedReason: 'no_matches',
      };
    }

    let latestFinishedAtMs = 0;
    for (const record of records) {
      if (Number.isFinite(record.finishedAtMs) && record.finishedAtMs > latestFinishedAtMs) {
        latestFinishedAtMs = record.finishedAtMs;
      }
    }

    const activeRosterById = new Map<string, ActiveRosterEntry>();
    for (const member of this.rosterStore.listActive()) {
      activeRosterById.set(member.accountId, {
        pubgName: member.pubgName,
        displayName: member.displayName,
      });
    }

    const summary = aggregateMonthlyRecords(records, {
      yearMonth: targetYearMonth,
      timezone: this.timezone,
      channelName: this.channelName,
      activeRosterById,
      currentGamingDate,
    });

    const filename = `pubg-monthly-summary-${targetYearMonth}.png`;
    const assetCacheKey = `${this.channelId}:month:${targetYearMonth}:${latestFinishedAtMs}`;
    let reviewSource: MonthlySummaryReviewResult['source'] = this.adviceMode === 'off' ? 'off' : 'rules';

    const buildAndUpload = async (): Promise<string> => {
      let review: MonthlySummaryReviewResult;
      if (this.adviceMode === 'off') {
        review = { playerReviews: [], source: 'off' };
      } else {
        try {
          review = await this.reviewProvider.generate(summary);
        } catch (err) {
          this.logger.warn(
            {
              channelId: this.channelId,
              yearMonth: targetYearMonth,
              provider: this.reviewProvider.name,
              err: formatError(err),
            },
            'Monthly summary review provider failed; falling back to rule-based reviews',
          );
          review = await new RuleBasedMonthlySummaryProvider().generate(summary);
        }
      }
      reviewSource = review.source;

      const viewModel: MonthlyReportCardViewModel = {
        summary,
        review,
        adviceMode: this.adviceMode,
      };

      const png = await this.cardRenderer.renderMonthlySummary(viewModel, {
        priority,
        channelId: this.channelId,
      });

      try {
        return await this.kookClient.uploadAsset(png, filename);
      } catch (err) {
        this.onKookError?.(err);
        throw err;
      }
    };

    let reusedAssetUrl = false;
    let assetUrl: string;
    if (force && this.assetUrlCache) {
      reusedAssetUrl = this.assetUrlCache.get(assetCacheKey) !== null;
      assetUrl = await this.assetUrlCache.getOrUpload(assetCacheKey, buildAndUpload);
    } else {
      assetUrl = await buildAndUpload();
      this.assetUrlCache?.set(assetCacheKey, assetUrl);
    }

    try {
      await this.sendImage(assetUrl, replyMsgId);
      this.onKookPushSuccess?.();
    } catch (err) {
      this.onKookError?.(err);
      throw err;
    }

    if (markAsSent) {
      this.dailyStatsStore.markMonthlySummarySent(
        targetYearMonth,
        new Date(this.nowMs()).toISOString(),
      );
    }

    this.logger.info(
      {
        channelId: this.channelId,
        yearMonth: targetYearMonth,
        matchCount: summary.totalMatches,
        playerCount: summary.activePlayerCount,
        totalWins: summary.totalWins,
        reviewSource,
        reusedAssetUrl,
        isRealtime,
        markAsSent,
      },
      'Pushed monthly battle summary image to KOOK channel',
    );

    return {
      sent: true,
      yearMonth: targetYearMonth,
      matchCount: summary.totalMatches,
      playerCount: summary.activePlayerCount,
      isRealtime,
    };
  }

  private async sendImage(assetUrl: string, replyMsgId?: string): Promise<void> {
    if (replyMsgId) {
      await this.kookClient.sendChannelImage(this.channelId, assetUrl, { replyMsgId });
    } else {
      await this.kookClient.sendChannelImage(this.channelId, assetUrl);
    }
  }

  async checkAndTriggerScheduledPush(): Promise<PushMonthlySummaryResult | null> {
    if (!this.monthlySummaryEnabled || this.matchStore.isAutoPushPaused()) {
      return null;
    }
    if (this.canAutoPush && !this.canAutoPush()) {
      return null;
    }

    const clock = extractLocalClock(this.nowMs(), this.timezone);
    if (clock.day < 1 || clock.day > 3) {
      return null;
    }
    if (clock.day === 1 && clock.hour < this.monthlySummaryHour) {
      return null;
    }

    const targetYearMonth = shiftMonth(`${clock.year}-${pad2(clock.month)}`, -1);
    if (this.dailyStatsStore.getMonthlySummarySent(targetYearMonth) !== null) {
      return null;
    }

    const attempts = this.retryCountsByMonth.get(targetYearMonth) ?? 0;
    if (attempts >= MAX_SCHEDULED_RETRIES_PER_MONTH) {
      return null;
    }

    if (this.inFlightScheduled) {
      return this.inFlightScheduled;
    }

    const scheduledPromise = this.trackInFlight(
      (async (): Promise<PushMonthlySummaryResult | null> => {
        try {
          const result = await this.executePushMonthlySummary({
            yearMonth: targetYearMonth,
            markAsSent: true,
            priority: 'normal',
          });
          this.retryCountsByMonth.delete(targetYearMonth);
          return result;
        } catch (err) {
          const nextAttempts = (this.retryCountsByMonth.get(targetYearMonth) ?? 0) + 1;
          this.retryCountsByMonth.set(targetYearMonth, nextAttempts);
          this.logger.warn(
            {
              channelId: this.channelId,
              yearMonth: targetYearMonth,
              attempt: nextAttempts,
              maxRetries: MAX_SCHEDULED_RETRIES_PER_MONTH,
              err: formatError(err),
            },
            'Scheduled monthly summary push failed; will retry within window',
          );
          return null;
        } finally {
          this.inFlightScheduled = null;
        }
      })(),
    );

    this.inFlightScheduled = scheduledPromise;
    return scheduledPromise;
  }
}
