import type { AdviceMode } from '../config/env.js';
import type { FunHighlight, PlayerTelemetrySignals } from '../pubg/types.js';

export type { AdviceMode } from '../config/env.js';

export interface MatchOverview {
  matchId: string;
  mapZh: string;
  mapEn: string;
  modeLabel: string;
  rank: number;
  totalTeams: number;
  durationSec: number;
}

export interface SquadMemberMetrics {
  accountId: string;
  playerName: string;
  displayName?: string;
  isTracked: boolean;
  kills: number;
  assists: number;
  dbnos: number;
  damageDealt: number;
  revives: number;
  survivalTimeSec: number;
  headshotKills: number;
  longestKill: number;
}

export interface PlayerRuleFinding {
  accountId: string;
  signals?: PlayerTelemetrySignals;
}

/**
 * Sanitized, structured match review context shared by rule-based and future
 * LLM advice providers. Contains only objective combat/survival metrics and
 * highlights.
 */
export interface MatchAdviceContext {
  match: MatchOverview;
  squad: SquadMemberMetrics[];
  highlights: FunHighlight[];
  ruleFindings: PlayerRuleFinding[];
  telemetryDegraded: boolean;
}

export interface PlayerAdvice {
  accountId: string;
  playerName: string;
  tags: string[];
  summary: string;
}

export interface AdviceProvider {
  readonly name: string;
  generate(context: MatchAdviceContext): Promise<PlayerAdvice[]>;
}

export interface AdviceLogger {
  warn: (msg: string) => void;
}
