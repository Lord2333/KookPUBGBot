import type { PubgPlatform } from '../config/env.js';

export type { PubgPlatform } from '../config/env.js';

export interface PubgPlayerSummary {
  accountId: string;
  name: string;
  platform: PubgPlatform;
  matchIds: string[];
}

export interface PubgParticipant {
  accountId: string;
  name: string;
  kills: number;
  assists: number;
  dbnos: number;
  damageDealt: number;
  revives: number;
  survivalTimeSec: number;
  headshotKills: number;
  longestKill: number;
  winPlace: number;
  heals?: number;
  boosts?: number;
  deathType?: string;
  weaponsAcquired?: number;
  walkDistance?: number;
  rideDistance?: number;
  swimDistance?: number;
  roadKills?: number;
  vehicleDestroys?: number;
}

export interface PubgRoster {
  rosterId: string;
  rank: number;
  teamId: number;
  won: boolean;
  participants: PubgParticipant[];
}

export interface PubgMatchDetail {
  matchId: string;
  platform: PubgPlatform;
  mapName: string;
  gameMode: string;
  matchType: string;
  isCustomMatch: boolean;
  createdAt: string;
  durationSec: number;
  telemetryUrl: string | null;
  rosters: PubgRoster[];
}

export type FunHighlightCategory =
  | 'throwable'
  | 'vehicle'
  | 'melee'
  | 'crossbow'
  | 'friendly_fire'
  | 'longest_kill'
  | 'unusual_death';

export interface FunHighlight {
  category: FunHighlightCategory;
  title: string;
  description: string;
  playerName: string;
  accountId?: string;
}

export interface NonGunNotableMoment {
  category: 'throwable' | 'melee' | 'vehicle';
  weaponLabel: string;
  kills: number;
  damage: number;
  distanceM?: number;
  isWinMatch?: boolean;
}

export interface NonGunMatchBreakdown {
  throwableKills?: Record<string, number>;
  meleeKills?: Record<string, number>;
  vehicleKills?: { impact?: number; explosion?: number };
  moments?: NonGunNotableMoment[];
}

export interface PlayerTelemetrySignals {
  accountId: string;
  throwableDamage: number;
  throwableKills: number;
  throwablePickups: number;
  throwablesUsed: number;
  healAmount: number;
  vehicleKills: number;
  meleeKills: number;
  meleeDamage?: number;
  crossbowKills: number;
  crossbowDamage?: number;
  vehicleImpactKills?: number;
  vehicleImpactDamage?: number;
  vehicleExplosionKills?: number;
  vehicleExplosionDamage?: number;
  medPickups?: number;
  boostPickups?: number;
  smokePickups?: number;
  lv3GearPickups?: number;
  nonGunBreakdown?: NonGunMatchBreakdown;
  friendlyFireDamageDealt: number;
  friendlyFireKnocks: number;
  friendlyFireKills: number;
  endgameThrowablesUsed: number;
  deathTimeSec: number | null;
  deathCauseCategory: string | null;
  selfKilled: boolean;
  nearestAliveTeammateAtDeathM: number | null;
  diedOutsideSafeZone: boolean;
}

export interface TelemetryExtractionResult {
  highlights: FunHighlight[];
  playerSignals: Record<string, PlayerTelemetrySignals>;
  totalEventsScanned: number;
}
