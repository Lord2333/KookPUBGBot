import type { AdviceLogger, AdviceMode } from './types.js';

export type { AdviceLogger, AdviceMode } from './types.js';

/**
 * Aggregated single-gaming-day statistics for one tracked player across all
 * matches completed during the day.
 */
export interface DailyPlayerStats {
  accountId: string;
  pubgName: string;
  displayName: string | null;
  matchesPlayed: number;
  wins: number;
  top5Count: number;
  avgRank: number;
  bestRank: number;
  totalKills: number;
  totalAssists: number;
  totalDeaths: number;
  /** Standard PUBG KDA: (totalKills + totalAssists) / Math.max(1, totalDeaths). */
  kda: number;
  totalDbnos: number;
  totalDamage: number;
  avgDamage: number;
  totalRevives: number;
  totalSurvivalTimeSec: number;
  avgSurvivalTimeSec: number;
  headshotKills: number;
  longestKill: number;
  /** Count of healing items consumed (from PUBG Match API stats.heals). */
  totalHeals: number;
  /** Count of boost items consumed (from PUBG Match API stats.boosts). */
  totalBoosts: number;
  /** Total HP recovered from LogHeal telemetry across non-degraded matches. */
  totalHealAmount: number;
  /** Total throwables picked up from LogItemPickup telemetry. */
  totalThrowablePickups: number;
  /** Total throwables used/thrown from telemetry. */
  totalThrowablesUsed: number;
  /** Total non-friendly damage dealt with throwables from telemetry. */
  totalThrowableDamage: number;
  /** Total kills scored with throwables from telemetry. */
  totalThrowableKills: number;
  /** Total damage dealt to teammates from telemetry. */
  totalFriendlyFireDamage: number;
  /** Matches where the player died within the first 5 minutes (< 300s). */
  earlyDeathCount: number;
  /** Matches where telemetry recorded death outside the safe zone. */
  bluezoneDeathCount: number;
  /** Matches where telemetry recorded self-elimination. */
  selfKillCount: number;
  /** Number of matches for this player with complete telemetry data. */
  telemetryMatchesCount: number;
  /** Number of matches for this player where telemetry was degraded/unavailable. */
  telemetryDegradedMatchesCount: number;
}

/**
 * Compact per-match digest included in the daily review context so rule-based
 * and future LLM providers can reason about session rhythm and progression.
 */
export interface DailySummaryMatchBrief {
  matchId: string;
  mapZh: string;
  modeLabel: string;
  rank: number;
  totalTeams: number;
  won: boolean;
  startedAtMs: number;
  finishedAtMs: number;
  durationSec: number;
  squadKills: number;
  squadDamage: number;
  telemetryDegraded: boolean;
}

/**
 * Sanitized, structured full-day review context shared by the built-in
 * rule-based reviewer and any future LLM reviewer implementation.
 * Contains strictly objective combat, utility, healing, and session metrics.
 */
export interface DailySummaryReviewContext {
  gamingDate: string;
  timezone: string;
  sessionStartMs: number;
  sessionEndMs: number;
  totalMatches: number;
  totalWins: number;
  squadTotalKills: number;
  squadTotalDamage: number;
  anyTelemetryDegraded: boolean;
  matches: DailySummaryMatchBrief[];
  players: DailyPlayerStats[];
}

export interface DailyPlayerReview {
  accountId: string;
  playerName: string;
  tags: string[];
  comment: string;
}

export interface DailySummaryReviewResult {
  provider: string;
  overallHeadline: string | null;
  playerReviews: DailyPlayerReview[];
}

/**
 * Extension point for generating daily session reviews.
 *
 * The default implementation (`RuleBasedDailySummaryProvider`) produces fast,
 * offline heuristic evaluations. To plug in a future LLM for richer tactical
 * analysis, implement this interface using `DailySummaryReviewContext` and wire
 * it through `createDailySummaryReviewProvider` or `AppOverrides`.
 */
export interface DailySummaryReviewProvider {
  readonly name: string;
  generate(context: DailySummaryReviewContext): Promise<DailySummaryReviewResult>;
}
