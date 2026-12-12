import type { PubgMatchDetail } from '../pubg/types.js';

export interface MatchFilterOptions {
  includeIbr?: boolean;
  includeArcade: boolean;
  includeCustom: boolean;
  maxMatchAgeMinutes: number;
  nowMs?: number;
}

export type MatchFilterResult =
  | { ok: true }
  | { ok: false; reason: 'skipped_old' | 'skipped_mode' };

const STANDARD_BR_GAME_MODES: ReadonlySet<string> = new Set([
  'solo',
  'solo-fpp',
  'duo',
  'duo-fpp',
  'squad',
  'squad-fpp',
]);

const STANDARD_BR_MATCH_TYPES: ReadonlySet<string> = new Set([
  '',
  'official',
  'competitive',
  'airoyale',
  'seasonal',
]);

const IBR_GAME_MODES: ReadonlySet<string> = new Set([
  'ibr',
  'ibr-fpp',
  'intense',
  'intense-fpp',
]);

export function getMatchFinishedAtMs(
  match: Pick<PubgMatchDetail, 'createdAt' | 'durationSec'>,
): number {
  const createdAtMs = Date.parse(match.createdAt);
  if (!Number.isFinite(createdAtMs)) {
    return Number.NaN;
  }
  const durationSec =
    Number.isFinite(match.durationSec) && match.durationSec > 0 ? match.durationSec : 0;
  return createdAtMs + durationSec * 1000;
}

export function shouldProcessMatch(
  match: PubgMatchDetail,
  options: MatchFilterOptions,
): MatchFilterResult {
  const nowMs = options.nowMs ?? Date.now();
  const finishedAtMs = getMatchFinishedAtMs(match);
  const maxAgeMs = Math.max(0, options.maxMatchAgeMinutes) * 60_000;

  if (Number.isFinite(finishedAtMs) && nowMs - finishedAtMs > maxAgeMs) {
    return { ok: false, reason: 'skipped_old' };
  }

  const gameMode = match.gameMode.trim().toLowerCase();
  const matchType = match.matchType.trim().toLowerCase();

  const isCustom =
    match.isCustomMatch ||
    matchType === 'custom' ||
    gameMode.startsWith('normal-') ||
    gameMode.startsWith('esports-');

  if (isCustom) {
    return options.includeCustom ? { ok: true } : { ok: false, reason: 'skipped_mode' };
  }

  const isIbr = IBR_GAME_MODES.has(gameMode);
  if (isIbr && (options.includeIbr || options.includeArcade)) {
    return { ok: true };
  }

  const isStandardBr =
    STANDARD_BR_GAME_MODES.has(gameMode) && STANDARD_BR_MATCH_TYPES.has(matchType);

  if (!isStandardBr && !options.includeArcade) {
    return { ok: false, reason: 'skipped_mode' };
  }

  return { ok: true };
}
