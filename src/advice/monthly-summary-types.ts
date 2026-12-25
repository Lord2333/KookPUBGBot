import type { AdviceMode, LlmStyle } from '../config/env.js';

export type { AdviceMode, LlmStyle } from '../config/env.js';

/** Hard cap on player cards rendered in the 3-dimension deep analysis section. */
export const MONTHLY_ANALYSIS_MAX_PLAYERS = 8;

export type MonthlyCalendarHeatLevel =
  | 'out'
  | 'future'
  | 'rest'
  | 'play'
  | 'win1'
  | 'win2'
  | 'win3';

export interface MonthlyCalendarCell {
  /** Gaming date key (`YYYY-MM-DD`). */
  date: string;
  dayOfMonth: number;
  inCurrentMonth: boolean;
  /** True only for realtime current-month queries on dates strictly after `asOfDate`. */
  isFuture: boolean;
  matches: number;
  wins: number;
  kills: number;
  damage: number;
  heatLevel: MonthlyCalendarHeatLevel;
}

export type MonthlyRadarCardKind = 'peak' | 'streak' | 'worst';
export type MonthlyRadarAccent = 'gold' | 'cyan' | 'red';

export interface MonthlyRadarCard {
  kind: MonthlyRadarCardKind;
  title: string;
  headline: string;
  subtitle: string;
  accent: MonthlyRadarAccent;
}

export interface MonthlyPlayerAggregate {
  accountId: string;
  pubgName: string;
  displayName: string | null;
  matchesPlayed: number;
  wins: number;
  /** Win rate percentage in range `0..100` (e.g. `20.5` for `20.5%`). */
  winRate: number;
  totalKills: number;
  totalAssists: number;
  totalDeaths: number;
  /** Standard PUBG KDA: `round2((totalKills + totalAssists) / Math.max(1, totalDeaths))`. */
  kda: number;
  totalDamage: number;
  avgDamage: number;
  /** Bar fill percentage in range `0..100` relative to squad highest `totalDamage`. */
  damageBarPct: number;
  totalRevives: number;
  compositeScore: number;
  isMvp: boolean;
  // Loot collection & utility metrics (for 3-dimension analysis)
  avgThrowablePickups: number;
  avgThrowablesUsed: number;
  /** Ratio of throwables used to picked up (`0..1+`). */
  throwableUseRatio: number;
  avgSmokePickups: number;
  avgEndgameThrowablesUsed: number;
  avgMedPickups: number;
  avgBoostPickups: number;
  avgHeals: number;
  avgBoosts: number;
  avgHealAmount: number;
  avgWeaponsAcquired: number;
  lv3GearPickups: number;
  // Combat & positioning metrics (for 3-dimension analysis)
  /** Kills divided by `Math.max(1, dbnos)`. */
  killToDbnoRatio: number;
  /** Ratio of headshot kills to total kills (`0..1`). */
  headshotRate: number;
  longestKill: number;
  /** Ratio of matches where the player died within `< 300s` (`0..1`). */
  earlyDeathRate: number;
  /** Average distance (meters) to nearest alive teammate on death; `null` when unavailable. */
  avgNearestTeammateAtDeathM: number | null;
  bluezoneDeathCount: number;
  selfKillCount: number;
  totalFriendlyFireDamage: number;
  avgWalkDistance: number;
  avgRideDistance: number;
  nonGunKills: number;
  nonGunDamage: number;
  /** Number of matches for this player carrying v3 enhanced stats/telemetry. */
  enhancedStatsMatches: number;
}

export type MonthlyNonGunCategory = 'throwable' | 'melee' | 'vehicle';

export interface MonthlyNonGunChip {
  label: string;
  value?: number;
}

export interface MonthlyNonGunCategoryData {
  category: MonthlyNonGunCategory;
  title: string;
  badge: string;
  kills: number;
  damage: number;
  chips: MonthlyNonGunChip[];
  defaultStory: string;
}

export interface MonthlyNonGunSummary {
  throwable: MonthlyNonGunCategoryData;
  melee: MonthlyNonGunCategoryData;
  vehicle: MonthlyNonGunCategoryData;
}

export interface MonthlySummaryData {
  /** Target month key (`YYYY-MM`). */
  yearMonth: string;
  year: number;
  month: number;
  /** Inclusive start date (`YYYY-MM-DD`). */
  periodStartDate: string;
  /** Inclusive end date (`YYYY-MM-DD`). */
  periodEndDate: string;
  isRealtime: boolean;
  /** Current gaming date (`YYYY-MM-DD`) when `isRealtime` is true. */
  asOfDate?: string;
  channelName: string;
  timezone: string;
  totalMatches: number;
  totalWins: number;
  /** Squad win rate percentage in range `0..100`. */
  winRate: number;
  totalKills: number;
  totalDamage: number;
  activeDays: number;
  restDays: number;
  activePlayerCount: number;
  /** Fraction of records with enhanced v3 metrics (`0..1`). */
  enhancedStatsCoverage: number;
  calendarCells: MonthlyCalendarCell[];
  calendarWeeks: 4 | 5 | 6;
  radarCards: MonthlyRadarCard[];
  players: MonthlyPlayerAggregate[];
  nonGun: MonthlyNonGunSummary;
}

export interface MonthlyPlayerReview {
  accountId: string;
  roleTag: string;
  badge: string;
  loot: string;
  fight: string;
  advice: string;
}

export interface MonthlyFunStories {
  throwable?: string;
  melee?: string;
  vehicle?: string;
}

export type MonthlyReviewSource = 'off' | 'rules' | 'llm';

export interface MonthlySummaryReviewResult {
  playerReviews: MonthlyPlayerReview[];
  funStories?: MonthlyFunStories;
  source: MonthlyReviewSource;
  llmStyle?: LlmStyle;
}

export interface MonthlySummaryReviewProvider {
  readonly name?: string;
  generate(data: MonthlySummaryData): Promise<MonthlySummaryReviewResult>;
}

export interface MonthlyReportCardViewModel {
  summary: MonthlySummaryData;
  review: MonthlySummaryReviewResult;
  adviceMode: AdviceMode;
}
