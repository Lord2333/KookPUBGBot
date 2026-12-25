import {
  classifyDamageCauser,
  classifyVehicleDamageSubtype,
  getWeaponLabel,
  isBoostItemId,
  isLv3GearItemId,
  isMedItemId,
  isSmokeItemId,
} from './dictionaries.js';
import type {
  FunHighlight,
  NonGunMatchBreakdown,
  NonGunNotableMoment,
  PlayerTelemetrySignals,
  TelemetryExtractionResult,
} from './types.js';

const LONGEST_KILL_THRESHOLD_CM = 15_000; // 150 meters in cm
const ENDGAME_TIME_RATIO = 0.75; // final 25% of matchDurationSec
const ENDGAME_MIN_PHASE = 5;
const NON_GUN_BREAKDOWN_MAX_BYTES = 512;
const PICKUP_DEDUP_WINDOW_MS = 10_000;
const PICKUP_DEDUP_MAX_ENTRIES = 128;

const PICKUP_EVENT_TYPES = new Set([
  'LogItemPickup',
  'LogItemPickupFromCarepackage',
  'LogItemPickupFromLootBox',
  'LogItemPickupFromVehicleTrunk',
]);

const THROWABLE_ITEM_PATTERNS: ReadonlyArray<RegExp> = [
  /(^|_)grenade(_|$)/i,
  /projgrenade/i,
  /weapgrenade/i,
  /smoke(bomb)?/i,
  /m79/i,
  /flashbang/i,
  /stun_?grenade/i,
  /molotov/i,
  /(^|_|proj|weap)c4(_|$)/i,
  /stickygrenade/i,
  /stickybomb/i,
  /bluezonegrenade/i,
  /bz_?grenade/i,
  /decoygrenade/i,
];

interface Point2D {
  x: number;
  y: number;
}

interface SafeZoneState {
  x: number;
  y: number;
  radius: number;
}

interface ExtractedCharacter {
  accountId: string;
  name: string;
  location: Point2D | null;
  isInBlueZone: boolean;
  health: number | null;
}

interface DamageInfo {
  damageCauserName: string;
  damageTypeCategory: string;
  distance: number | null;
}

interface LongestKillCandidate {
  accountId: string;
  distanceCm: number;
  weaponLabel: string;
}

interface UnusualDeathRecord {
  accountId: string;
  causeCategory: string;
  selfKilled: boolean;
  weaponLabel: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function extractPoint2D(value: unknown): Point2D | null {
  const rec = asRecord(value);
  if (!rec) {
    return null;
  }
  const x = asFiniteNumber(rec.x);
  const y = asFiniteNumber(rec.y);
  if (x === null || y === null) {
    return null;
  }
  return { x, y };
}

function extractCharacter(value: unknown): ExtractedCharacter | null {
  const rec = asRecord(value);
  if (!rec) {
    return null;
  }
  const accountId = asString(rec.accountId);
  if (!accountId) {
    return null;
  }
  return {
    accountId,
    name: asString(rec.name),
    location: extractPoint2D(rec.location),
    isInBlueZone: rec.isInBlueZone === true,
    health: asFiniteNumber(rec.health),
  };
}

function extractDamageInfo(value: unknown): DamageInfo | null {
  const rec = asRecord(value);
  if (!rec) {
    return null;
  }
  const damageCauserName = asString(rec.damageCauserName);
  const damageTypeCategory = asString(rec.damageTypeCategory);
  const distance = asFiniteNumber(rec.distance);
  return { damageCauserName, damageTypeCategory, distance };
}

function hasUsableDamageInfo(info: DamageInfo | null): info is DamageInfo {
  if (!info) {
    return false;
  }
  const causerLower = info.damageCauserName.toLowerCase();
  const typeLower = info.damageTypeCategory.toLowerCase();
  const hasCauser = causerLower.length > 0 && causerLower !== 'none';
  const hasType =
    typeLower.length > 0 && typeLower !== 'damage_invalid' && typeLower !== 'damage_none';
  return hasCauser || hasType;
}

function isThrowableItemId(itemId: string, subCategory: string): boolean {
  if (subCategory.toLowerCase() === 'throwable') {
    return true;
  }
  if (!itemId) {
    return false;
  }
  return THROWABLE_ITEM_PATTERNS.some((pattern) => pattern.test(itemId));
}

function roundTo2(value: number): number {
  return Math.round(value * 100) / 100;
}

function roundTo1(value: number): number {
  return Math.round(value * 10) / 10;
}

interface PickupDedupCounter {
  generic: number;
  specialized: number;
  eventMs: number | null;
}

interface MomentWeaponStats {
  kills: number;
  damage: number;
  maxDistanceM?: number;
}

type NonGunCategory = NonGunNotableMoment['category'];

function addToStringSetMap(map: Map<string, Set<string>>, key: string, value: string): void {
  if (!value) {
    return;
  }
  let set = map.get(key);
  if (!set) {
    set = new Set<string>();
    map.set(key, set);
  }
  set.add(value);
}

function incrementKillCount(
  byPlayer: Map<string, Map<string, number>>,
  accountId: string,
  weaponLabel: string,
): void {
  if (!weaponLabel || weaponLabel === '未知') {
    return;
  }
  let weaponMap = byPlayer.get(accountId);
  if (!weaponMap) {
    weaponMap = new Map<string, number>();
    byPlayer.set(accountId, weaponMap);
  }
  weaponMap.set(weaponLabel, (weaponMap.get(weaponLabel) ?? 0) + 1);
}

function mapToRecord(map: Map<string, number> | undefined): Record<string, number> | undefined {
  if (!map || map.size === 0) {
    return undefined;
  }
  const rec: Record<string, number> = {};
  for (const [label, count] of map) {
    if (count > 0) {
      rec[label] = count;
    }
  }
  return Object.keys(rec).length > 0 ? rec : undefined;
}

function pruneTopEntries(
  record: Record<string, number> | undefined,
  limit?: number,
): Record<string, number> | undefined {
  if (!record) {
    return undefined;
  }
  const entries = Object.entries(record).filter(
    ([label, count]) => label.length > 0 && Number.isFinite(count) && count > 0,
  );
  if (entries.length === 0) {
    return undefined;
  }
  if (limit !== undefined && entries.length > limit) {
    entries.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    entries.length = limit;
  }
  if (entries.length === 0) {
    return undefined;
  }
  return Object.fromEntries(entries);
}

function normalizeNonGunBreakdown(breakdown: NonGunMatchBreakdown): NonGunMatchBreakdown | null {
  const throwableKills = pruneTopEntries(breakdown.throwableKills);
  const meleeKills = pruneTopEntries(breakdown.meleeKills);
  const impact =
    breakdown.vehicleKills?.impact !== undefined &&
    Number.isFinite(breakdown.vehicleKills.impact) &&
    breakdown.vehicleKills.impact > 0
      ? breakdown.vehicleKills.impact
      : undefined;
  const explosion =
    breakdown.vehicleKills?.explosion !== undefined &&
    Number.isFinite(breakdown.vehicleKills.explosion) &&
    breakdown.vehicleKills.explosion > 0
      ? breakdown.vehicleKills.explosion
      : undefined;
  const vehicleKills =
    impact !== undefined || explosion !== undefined
      ? {
          ...(impact !== undefined ? { impact } : {}),
          ...(explosion !== undefined ? { explosion } : {}),
        }
      : undefined;
  const moments =
    Array.isArray(breakdown.moments) && breakdown.moments.length > 0 ? breakdown.moments : undefined;

  if (!throwableKills && !meleeKills && !vehicleKills && !moments) {
    return null;
  }

  return {
    ...(throwableKills ? { throwableKills } : {}),
    ...(meleeKills ? { meleeKills } : {}),
    ...(vehicleKills ? { vehicleKills } : {}),
    ...(moments ? { moments } : {}),
  };
}

/**
 * Serializes a player's non-gun breakdown into compact UTF-8 JSON guaranteed <= 512 bytes.
 * Returns null when the breakdown is absent or contains no entries.
 * On overflow, performs structured pruning without ever truncating raw JSON strings:
 *   1) drop `moments`
 *   2) keep top 4 entries (descending count) in `throwableKills` / `meleeKills`
 *   3) step down top-K limit (3 -> 2 -> 1 -> 0) until UTF-8 byte length fits <= 512
 */
export function serializeNonGunBreakdown(breakdown?: NonGunMatchBreakdown | null): string | null {
  if (!breakdown) {
    return null;
  }
  const normalized = normalizeNonGunBreakdown(breakdown);
  if (!normalized) {
    return null;
  }

  const fullJson = JSON.stringify(normalized);
  if (Buffer.byteLength(fullJson, 'utf8') <= NON_GUN_BREAKDOWN_MAX_BYTES) {
    return fullJson;
  }

  const withoutMoments: NonGunMatchBreakdown = {
    ...(normalized.throwableKills ? { throwableKills: normalized.throwableKills } : {}),
    ...(normalized.meleeKills ? { meleeKills: normalized.meleeKills } : {}),
    ...(normalized.vehicleKills ? { vehicleKills: normalized.vehicleKills } : {}),
  };
  const noMomentsJson = JSON.stringify(withoutMoments);
  if (Buffer.byteLength(noMomentsJson, 'utf8') <= NON_GUN_BREAKDOWN_MAX_BYTES) {
    return noMomentsJson;
  }

  for (const limit of [4, 3, 2, 1, 0]) {
    const throwableKills = pruneTopEntries(normalized.throwableKills, limit);
    const meleeKills = pruneTopEntries(normalized.meleeKills, limit);
    const candidate: NonGunMatchBreakdown = {
      ...(throwableKills ? { throwableKills } : {}),
      ...(meleeKills ? { meleeKills } : {}),
      ...(normalized.vehicleKills ? { vehicleKills: normalized.vehicleKills } : {}),
    };
    const json = JSON.stringify(candidate);
    if (Buffer.byteLength(json, 'utf8') <= NON_GUN_BREAKDOWN_MAX_BYTES) {
      return json;
    }
  }

  return '{}';
}

function createInitialSignals(accountId: string): PlayerTelemetrySignals {
  return {
    accountId,
    throwableDamage: 0,
    throwableKills: 0,
    throwablePickups: 0,
    throwablesUsed: 0,
    healAmount: 0,
    vehicleKills: 0,
    meleeKills: 0,
    meleeDamage: 0,
    crossbowKills: 0,
    crossbowDamage: 0,
    vehicleImpactKills: 0,
    vehicleImpactDamage: 0,
    vehicleExplosionKills: 0,
    vehicleExplosionDamage: 0,
    medPickups: 0,
    boostPickups: 0,
    smokePickups: 0,
    lv3GearPickups: 0,
    friendlyFireDamageDealt: 0,
    friendlyFireKnocks: 0,
    friendlyFireKills: 0,
    endgameThrowablesUsed: 0,
    deathTimeSec: null,
    deathCauseCategory: null,
    selfKilled: false,
    nearestAliveTeammateAtDeathM: null,
    diedOutsideSafeZone: false,
  };
}

export async function extractSquadTelemetry(
  events: AsyncIterable<Record<string, unknown>>,
  squadAccountIds: ReadonlySet<string>,
  matchDurationSec: number,
): Promise<TelemetryExtractionResult> {
  const playerSignals: Record<string, PlayerTelemetrySignals> = {};
  const aliveSquadIds = new Set<string>();

  for (const accountId of squadAccountIds) {
    playerSignals[accountId] = createInitialSignals(accountId);
    aliveSquadIds.add(accountId);
  }

  // O(squad size) working state
  const playerNames = new Map<string, string>();
  const latestPositions = new Map<string, Point2D>();
  const throwableWeaponsByPlayer = new Map<string, Set<string>>();
  const vehicleWeaponsByPlayer = new Map<string, Set<string>>();
  const meleeWeaponsByPlayer = new Map<string, Set<string>>();
  const throwableKillCountsByPlayer = new Map<string, Map<string, number>>();
  const meleeKillCountsByPlayer = new Map<string, Map<string, number>>();
  const momentStatsByPlayer = new Map<string, Map<NonGunCategory, Map<string, MomentWeaponStats>>>();
  const pickupDedup = new Map<string, PickupDedupCounter>();
  const ffVictimsByPlayer = new Map<string, Set<string>>();
  const unusualDeathByPlayer = new Map<string, UnusualDeathRecord>();

  const getMomentStats = (
    accountId: string,
    category: NonGunCategory,
    weaponLabel: string,
  ): MomentWeaponStats => {
    let byCategory = momentStatsByPlayer.get(accountId);
    if (!byCategory) {
      byCategory = new Map();
      momentStatsByPlayer.set(accountId, byCategory);
    }
    let byWeapon = byCategory.get(category);
    if (!byWeapon) {
      byWeapon = new Map();
      byCategory.set(category, byWeapon);
    }
    let stats = byWeapon.get(weaponLabel);
    if (!stats) {
      stats = { kills: 0, damage: 0 };
      byWeapon.set(weaponLabel, stats);
    }
    return stats;
  };

  const recordMomentDamage = (
    accountId: string,
    category: NonGunCategory,
    weaponLabel: string,
    damage: number,
  ): void => {
    if (!weaponLabel || weaponLabel === '未知' || damage <= 0) {
      return;
    }
    getMomentStats(accountId, category, weaponLabel).damage += damage;
  };

  const recordMomentKill = (
    accountId: string,
    category: NonGunCategory,
    weaponLabel: string,
    distanceCm: number | null,
  ): void => {
    if (!weaponLabel || weaponLabel === '未知') {
      return;
    }
    const stats = getMomentStats(accountId, category, weaponLabel);
    stats.kills += 1;
    if (distanceCm !== null && distanceCm > 0) {
      const distanceM = Math.round(distanceCm / 100);
      if (distanceM > 0 && (stats.maxDistanceM === undefined || distanceM > stats.maxDistanceM)) {
        stats.maxDistanceM = distanceM;
      }
    }
  };

  const shouldCountPickup = (
    eventType: string,
    tsKey: string,
    eventMs: number | null,
    accountId: string,
    itemId: string,
    qty: number,
  ): boolean => {
    if (!tsKey) {
      return true;
    }
    if (eventMs !== null && pickupDedup.size > 0) {
      for (const [k, entry] of pickupDedup) {
        if (entry.eventMs !== null && eventMs - entry.eventMs > PICKUP_DEDUP_WINDOW_MS) {
          pickupDedup.delete(k);
        }
      }
    }
    const key = `${tsKey}|${accountId}|${itemId}|${qty}`;
    let counter = pickupDedup.get(key);
    if (!counter) {
      if (pickupDedup.size >= PICKUP_DEDUP_MAX_ENTRIES) {
        const oldestKey = pickupDedup.keys().next().value;
        if (oldestKey !== undefined) {
          pickupDedup.delete(oldestKey);
        }
      }
      counter = { generic: 0, specialized: 0, eventMs };
      pickupDedup.set(key, counter);
    }
    const prevMax = Math.max(counter.generic, counter.specialized);
    if (eventType === 'LogItemPickup') {
      counter.generic += 1;
    } else {
      counter.specialized += 1;
    }
    return Math.max(counter.generic, counter.specialized) > prevMax;
  };

  let bestLongestKill: LongestKillCandidate | null = null;
  let matchStartMs: number | null = null;
  let firstEventMs: number | null = null;
  let latestElapsedTimeSec: number | null = null;
  let latestSafeZone: SafeZoneState | null = null;
  let latestPhase: number | null = null;
  let totalEventsScanned = 0;

  const rememberSquadMemberName = (char: ExtractedCharacter | null): void => {
    if (char && char.name && squadAccountIds.has(char.accountId)) {
      playerNames.set(char.accountId, char.name);
    }
  };

  const getDisplayName = (accountId: string): string => playerNames.get(accountId) ?? accountId;

  const resolveElapsedSec = (
    event: Record<string, unknown>,
    eventMs: number | null,
  ): number | null => {
    const refStartMs = matchStartMs ?? firstEventMs;
    if (eventMs !== null && refStartMs !== null) {
      return Math.max(0, (eventMs - refStartMs) / 1000);
    }
    const directElapsed = asFiniteNumber(event.elapsedTime);
    if (directElapsed !== null && directElapsed >= 0) {
      return directElapsed;
    }
    return latestElapsedTimeSec;
  };

  const isInEndgame = (event: Record<string, unknown>, eventMs: number | null): boolean => {
    if (latestPhase !== null && latestPhase >= ENDGAME_MIN_PHASE) {
      return true;
    }
    const elapsedSec = resolveElapsedSec(event, eventMs);
    if (
      elapsedSec !== null &&
      Number.isFinite(matchDurationSec) &&
      matchDurationSec > 0 &&
      elapsedSec >= matchDurationSec * ENDGAME_TIME_RATIO
    ) {
      return true;
    }
    return false;
  };

  for await (const event of events) {
    totalEventsScanned += 1;
    if (!event || typeof event !== 'object') {
      continue;
    }

    const eventType = asString(event._T);
    const eventMs = parseTimestampMs(event._D);
    if (firstEventMs === null && eventMs !== null) {
      firstEventMs = eventMs;
    }

    const common = asRecord(event.common);
    const commonIsGame = asFiniteNumber(common?.isGame);
    if (commonIsGame !== null && commonIsGame >= 1) {
      const phaseFromIsGame = Math.floor(commonIsGame);
      if (latestPhase === null || phaseFromIsGame > latestPhase) {
        latestPhase = phaseFromIsGame;
      }
    }

    if (eventType === 'LogMatchStart') {
      if (eventMs !== null) {
        matchStartMs = eventMs;
      }
      if (Array.isArray(event.characters)) {
        for (const entry of event.characters) {
          const rec = asRecord(entry);
          const char = extractCharacter(rec?.character ?? rec);
          rememberSquadMemberName(char);
        }
      }
      continue;
    }

    if (eventType === 'LogGameStatePeriodic') {
      const gameState = asRecord(event.gameState);
      if (gameState) {
        const gsElapsed = asFiniteNumber(gameState.elapsedTime);
        if (gsElapsed !== null && gsElapsed >= 0) {
          latestElapsedTimeSec = gsElapsed;
        }
        const gsPhase =
          asFiniteNumber(gameState.phase) ?? asFiniteNumber(gameState.poisonGasWarningPhase);
        if (gsPhase !== null) {
          latestPhase = gsPhase;
        }
        const szPos = extractPoint2D(gameState.safetyZonePosition);
        const szRadius = asFiniteNumber(gameState.safetyZoneRadius);
        if (szPos !== null && szRadius !== null && szRadius >= 0) {
          latestSafeZone = { x: szPos.x, y: szPos.y, radius: szRadius };
        }
      }
      continue;
    }

    if (eventType === 'LogPlayerPosition') {
      const char = extractCharacter(event.character);
      if (char && squadAccountIds.has(char.accountId)) {
        rememberSquadMemberName(char);
        // Players revived via Blue Chip Recall or Comeback BR resume LogPlayerPosition with health > 0
        if (!aliveSquadIds.has(char.accountId) && char.health !== null && char.health > 0) {
          aliveSquadIds.add(char.accountId);
        }
        if (char.location && aliveSquadIds.has(char.accountId)) {
          latestPositions.set(char.accountId, char.location);
        }
      }
      continue;
    }

    if (eventType === 'LogPlayerTakeDamage') {
      const attacker = extractCharacter(event.attacker);
      const victim = extractCharacter(event.victim);
      rememberSquadMemberName(attacker);
      rememberSquadMemberName(victim);

      if (!attacker || !squadAccountIds.has(attacker.accountId)) {
        continue;
      }

      const damage = asFiniteNumber(event.damage);
      if (damage === null || damage <= 0) {
        continue;
      }

      // Self-damage is excluded from both enemy throwable totals and friendly fire
      if (victim !== null && victim.accountId === attacker.accountId) {
        continue;
      }

      const attackerSignals = playerSignals[attacker.accountId]!;

      // Friendly fire between distinct squadmates: tracked as friendly fire, excluded from enemy throwable totals
      if (victim !== null && squadAccountIds.has(victim.accountId)) {
        attackerSignals.friendlyFireDamageDealt += damage;
        addToStringSetMap(ffVictimsByPlayer, attacker.accountId, victim.accountId);
        continue;
      }

      const causer = asString(event.damageCauserName);
      const dmgType = asString(event.damageTypeCategory);
      const category = classifyDamageCauser(causer, dmgType);

      if (category === 'throwable') {
        attackerSignals.throwableDamage += damage;
        const label = getWeaponLabel(causer || dmgType);
        if (label !== '未知') {
          addToStringSetMap(throwableWeaponsByPlayer, attacker.accountId, label);
        }
        recordMomentDamage(attacker.accountId, 'throwable', label, damage);
      } else if (category === 'melee') {
        attackerSignals.meleeDamage = (attackerSignals.meleeDamage ?? 0) + damage;
        const label = getWeaponLabel(causer || dmgType);
        recordMomentDamage(attacker.accountId, 'melee', label, damage);
      } else if (category === 'crossbow') {
        attackerSignals.crossbowDamage = (attackerSignals.crossbowDamage ?? 0) + damage;
        const label = getWeaponLabel(causer || dmgType);
        recordMomentDamage(attacker.accountId, 'melee', label, damage);
      } else if (category === 'vehicle') {
        const subtype = classifyVehicleDamageSubtype(causer, dmgType);
        if (subtype === 'explosion') {
          attackerSignals.vehicleExplosionDamage =
            (attackerSignals.vehicleExplosionDamage ?? 0) + damage;
        } else {
          attackerSignals.vehicleImpactDamage =
            (attackerSignals.vehicleImpactDamage ?? 0) + damage;
        }
        recordMomentDamage(
          attacker.accountId,
          'vehicle',
          subtype === 'explosion' ? '载具爆炸' : '载具撞击',
          damage,
        );
      }
      continue;
    }

    if (eventType === 'LogPlayerMakeGroggy') {
      const attacker = extractCharacter(event.attacker);
      const victim = extractCharacter(event.victim);
      rememberSquadMemberName(attacker);
      rememberSquadMemberName(victim);

      if (
        attacker &&
        victim &&
        attacker.accountId !== victim.accountId &&
        squadAccountIds.has(attacker.accountId) &&
        squadAccountIds.has(victim.accountId)
      ) {
        playerSignals[attacker.accountId]!.friendlyFireKnocks += 1;
        addToStringSetMap(ffVictimsByPlayer, attacker.accountId, victim.accountId);
      }
      continue;
    }

    if (eventType === 'LogHeal') {
      const char = extractCharacter(event.character);
      if (!char || !squadAccountIds.has(char.accountId)) {
        continue;
      }
      rememberSquadMemberName(char);
      const amount = asFiniteNumber(event.healAmount ?? event.healamount);
      if (amount !== null && amount > 0) {
        playerSignals[char.accountId]!.healAmount += amount;
      }
      continue;
    }

    if (PICKUP_EVENT_TYPES.has(eventType)) {
      const char = extractCharacter(event.character);
      if (!char || !squadAccountIds.has(char.accountId)) {
        continue;
      }
      rememberSquadMemberName(char);
      const item = asRecord(event.item);
      const itemId = asString(item?.itemId);
      const subCategory = asString(item?.subCategory);
      const stack = asFiniteNumber(item?.stackCount);
      const qty = stack !== null && stack >= 1 ? Math.round(stack) : 1;

      const isThrowable = isThrowableItemId(itemId, subCategory);
      const isMed = isMedItemId(itemId, subCategory);
      const isBoost = isBoostItemId(itemId, subCategory);
      const isLv3Gear = isLv3GearItemId(itemId);
      if (!isThrowable && !isMed && !isBoost && !isLv3Gear) {
        continue;
      }

      const rawTs = asString(event._D);
      const tsKey = eventMs !== null ? String(eventMs) : rawTs;
      if (!shouldCountPickup(eventType, tsKey, eventMs, char.accountId, itemId, qty)) {
        continue;
      }

      const signals = playerSignals[char.accountId]!;
      if (isThrowable) {
        signals.throwablePickups += qty;
        if (isSmokeItemId(itemId, subCategory)) {
          signals.smokePickups = (signals.smokePickups ?? 0) + qty;
        }
      }
      if (isMed) {
        signals.medPickups = (signals.medPickups ?? 0) + qty;
      }
      if (isBoost) {
        signals.boostPickups = (signals.boostPickups ?? 0) + qty;
      }
      if (isLv3Gear) {
        signals.lv3GearPickups = (signals.lv3GearPickups ?? 0) + qty;
      }
      continue;
    }

    if (eventType === 'LogItemUse') {
      const char = extractCharacter(event.character);
      if (!char || !squadAccountIds.has(char.accountId)) {
        continue;
      }
      rememberSquadMemberName(char);

      const item = asRecord(event.item);
      const itemId = asString(item?.itemId);
      const subCategory = asString(item?.subCategory);
      if (isThrowableItemId(itemId, subCategory)) {
        playerSignals[char.accountId]!.throwablesUsed += 1;
        if (isInEndgame(event, eventMs)) {
          playerSignals[char.accountId]!.endgameThrowablesUsed += 1;
        }
      }
      continue;
    }

    if (eventType === 'LogPlayerAttack') {
      const attacker = extractCharacter(event.attacker);
      if (!attacker || !squadAccountIds.has(attacker.accountId)) {
        continue;
      }
      rememberSquadMemberName(attacker);

      const weapon = asRecord(event.weapon);
      const itemId = asString(weapon?.itemId);
      const subCategory = asString(weapon?.subCategory);
      if (isThrowableItemId(itemId, subCategory)) {
        playerSignals[attacker.accountId]!.throwablesUsed += 1;
        if (isInEndgame(event, eventMs)) {
          playerSignals[attacker.accountId]!.endgameThrowablesUsed += 1;
        }
      }
      continue;
    }

    if (eventType === 'LogPlayerKillV2' || eventType === 'LogPlayerKill') {
      const victim = extractCharacter(event.victim);
      const killerRaw = extractCharacter(event.killer);
      const finisherRaw = extractCharacter(event.finisher);
      const dbnoMakerRaw = extractCharacter(event.dBNOMaker ?? event.dbnoMaker);
      const killer = killerRaw ?? finisherRaw ?? dbnoMakerRaw;

      rememberSquadMemberName(victim);
      rememberSquadMemberName(killerRaw);
      rememberSquadMemberName(finisherRaw);
      rememberSquadMemberName(dbnoMakerRaw);

      const killerDamageInfo = extractDamageInfo(event.killerDamageInfo);
      const finishDamageInfo = extractDamageInfo(event.finishDamageInfo);
      const dbnoDamageInfo = extractDamageInfo(event.dBNODamageInfo ?? event.dbnoDamageInfo);
      const topLevelDamageInfo: DamageInfo = {
        damageCauserName: asString(event.damageCauserName),
        damageTypeCategory: asString(event.damageTypeCategory),
        distance: asFiniteNumber(event.distance),
      };

      const effectiveDamageInfo: DamageInfo = hasUsableDamageInfo(killerDamageInfo)
        ? killerDamageInfo
        : hasUsableDamageInfo(finishDamageInfo)
          ? finishDamageInfo
          : hasUsableDamageInfo(dbnoDamageInfo)
            ? dbnoDamageInfo
            : topLevelDamageInfo;

      const causer = effectiveDamageInfo.damageCauserName;
      const dmgType = effectiveDamageInfo.damageTypeCategory;
      const distanceCm = effectiveDamageInfo.distance ?? topLevelDamageInfo.distance;
      const causeCategory = classifyDamageCauser(causer, dmgType);
      const weaponLabel = getWeaponLabel(causer || dmgType);

      const victimInSquad = victim !== null && squadAccountIds.has(victim.accountId);
      const killerInSquad = killer !== null && squadAccountIds.has(killer.accountId);
      const isSelfKill =
        victim !== null &&
        ((killer !== null && killer.accountId === victim.accountId) || event.isSuicide === true);

      if (victimInSquad && victim) {
        const victimSignals = playerSignals[victim.accountId]!;
        const elapsedSec = resolveElapsedSec(event, eventMs);
        victimSignals.deathTimeSec = elapsedSec !== null ? roundTo1(elapsedSec) : null;
        victimSignals.deathCauseCategory = causeCategory;
        victimSignals.selfKilled = isSelfKill;

        const victimPos = victim.location ?? latestPositions.get(victim.accountId) ?? null;
        aliveSquadIds.delete(victim.accountId);

        if (victimPos !== null) {
          let minDistCm = Number.POSITIVE_INFINITY;
          for (const otherId of aliveSquadIds) {
            const otherPos = latestPositions.get(otherId);
            if (!otherPos) {
              continue;
            }
            const distCm = Math.hypot(victimPos.x - otherPos.x, victimPos.y - otherPos.y);
            if (distCm < minDistCm) {
              minDistCm = distCm;
            }
          }
          victimSignals.nearestAliveTeammateAtDeathM = Number.isFinite(minDistCm)
            ? Math.round(minDistCm) / 100
            : null;
        } else {
          victimSignals.nearestAliveTeammateAtDeathM = null;
        }

        if (latestSafeZone !== null && latestSafeZone.radius > 0 && victimPos !== null) {
          const distToCenterCm = Math.hypot(
            victimPos.x - latestSafeZone.x,
            victimPos.y - latestSafeZone.y,
          );
          victimSignals.diedOutsideSafeZone = distToCenterCm > latestSafeZone.radius;
        } else {
          victimSignals.diedOutsideSafeZone = victim.isInBlueZone;
        }

        if (
          causeCategory === 'bluezone' ||
          causeCategory === 'fall' ||
          causeCategory === 'redzone' ||
          isSelfKill
        ) {
          unusualDeathByPlayer.set(victim.accountId, {
            accountId: victim.accountId,
            causeCategory,
            selfKilled: isSelfKill,
            weaponLabel,
          });
        }
      }

      if (killerInSquad && killer && victimInSquad && victim && killer.accountId !== victim.accountId) {
        playerSignals[killer.accountId]!.friendlyFireKills += 1;
        addToStringSetMap(ffVictimsByPlayer, killer.accountId, victim.accountId);
      } else if (killerInSquad && killer && !victimInSquad && !isSelfKill) {
        const killerSignals = playerSignals[killer.accountId]!;
        if (causeCategory === 'throwable') {
          killerSignals.throwableKills += 1;
          if (weaponLabel !== '未知') {
            addToStringSetMap(throwableWeaponsByPlayer, killer.accountId, weaponLabel);
            incrementKillCount(throwableKillCountsByPlayer, killer.accountId, weaponLabel);
            recordMomentKill(killer.accountId, 'throwable', weaponLabel, distanceCm);
          }
        } else if (causeCategory === 'vehicle') {
          const subtype = classifyVehicleDamageSubtype(causer, dmgType);
          if (subtype === 'explosion') {
            killerSignals.vehicleExplosionKills = (killerSignals.vehicleExplosionKills ?? 0) + 1;
          } else {
            killerSignals.vehicleImpactKills = (killerSignals.vehicleImpactKills ?? 0) + 1;
          }
          killerSignals.vehicleKills += 1;
          if (weaponLabel !== '未知') {
            addToStringSetMap(vehicleWeaponsByPlayer, killer.accountId, weaponLabel);
          }
          recordMomentKill(
            killer.accountId,
            'vehicle',
            subtype === 'explosion' ? '载具爆炸' : '载具撞击',
            distanceCm,
          );
        } else if (causeCategory === 'melee') {
          killerSignals.meleeKills += 1;
          if (weaponLabel !== '未知') {
            addToStringSetMap(meleeWeaponsByPlayer, killer.accountId, weaponLabel);
            incrementKillCount(meleeKillCountsByPlayer, killer.accountId, weaponLabel);
            recordMomentKill(killer.accountId, 'melee', weaponLabel, distanceCm);
          }
        } else if (causeCategory === 'crossbow') {
          killerSignals.crossbowKills += 1;
          if (weaponLabel !== '未知') {
            incrementKillCount(meleeKillCountsByPlayer, killer.accountId, weaponLabel);
            recordMomentKill(killer.accountId, 'melee', weaponLabel, distanceCm);
          }
        }

        if (distanceCm !== null && distanceCm >= LONGEST_KILL_THRESHOLD_CM) {
          if (bestLongestKill === null || distanceCm > bestLongestKill.distanceCm) {
            bestLongestKill = {
              accountId: killer.accountId,
              distanceCm,
              weaponLabel,
            };
          }
        }
      }
    }
  }

  // Normalize floating-point accumulated damage/healing fields and build nonGunBreakdown
  const momentCategoryOrder: ReadonlyArray<NonGunCategory> = ['throwable', 'melee', 'vehicle'];
  for (const signals of Object.values(playerSignals)) {
    signals.throwableDamage = roundTo2(signals.throwableDamage);
    signals.meleeDamage = roundTo2(signals.meleeDamage ?? 0);
    signals.crossbowDamage = roundTo2(signals.crossbowDamage ?? 0);
    signals.vehicleImpactDamage = roundTo2(signals.vehicleImpactDamage ?? 0);
    signals.vehicleExplosionDamage = roundTo2(signals.vehicleExplosionDamage ?? 0);
    signals.friendlyFireDamageDealt = roundTo2(signals.friendlyFireDamageDealt);
    signals.healAmount = roundTo1(signals.healAmount);

    const hasNonGunActivity =
      signals.throwableKills > 0 ||
      signals.throwableDamage > 0 ||
      signals.meleeKills > 0 ||
      signals.meleeDamage > 0 ||
      signals.crossbowKills > 0 ||
      signals.crossbowDamage > 0 ||
      signals.vehicleKills > 0 ||
      signals.vehicleImpactDamage > 0 ||
      signals.vehicleExplosionDamage > 0;

    if (hasNonGunActivity) {
      const throwableKills = mapToRecord(throwableKillCountsByPlayer.get(signals.accountId));
      const meleeKills = mapToRecord(meleeKillCountsByPlayer.get(signals.accountId));
      const impact = signals.vehicleImpactKills ?? 0;
      const explosion = signals.vehicleExplosionKills ?? 0;
      const vehicleKills =
        impact > 0 || explosion > 0
          ? {
              ...(impact > 0 ? { impact } : {}),
              ...(explosion > 0 ? { explosion } : {}),
            }
          : undefined;

      const moments: NonGunNotableMoment[] = [];
      const byCategory = momentStatsByPlayer.get(signals.accountId);
      if (byCategory) {
        for (const cat of momentCategoryOrder) {
          const byWeapon = byCategory.get(cat);
          if (!byWeapon || byWeapon.size === 0) {
            continue;
          }
          let bestLabel = '';
          let bestStats: MomentWeaponStats | null = null;
          for (const [label, stats] of byWeapon) {
            if (stats.kills <= 0 && stats.damage <= 0) {
              continue;
            }
            if (
              bestStats === null ||
              stats.kills > bestStats.kills ||
              (stats.kills === bestStats.kills && stats.damage > bestStats.damage) ||
              (stats.kills === bestStats.kills &&
                stats.damage === bestStats.damage &&
                (stats.maxDistanceM ?? 0) > (bestStats.maxDistanceM ?? 0)) ||
              (stats.kills === bestStats.kills &&
                stats.damage === bestStats.damage &&
                (stats.maxDistanceM ?? 0) === (bestStats.maxDistanceM ?? 0) &&
                label.localeCompare(bestLabel) < 0)
            ) {
              bestLabel = label;
              bestStats = stats;
            }
          }
          if (bestStats !== null) {
            moments.push({
              category: cat,
              weaponLabel: bestLabel,
              kills: bestStats.kills,
              damage: roundTo2(bestStats.damage),
              ...(bestStats.maxDistanceM !== undefined && bestStats.maxDistanceM > 0
                ? { distanceM: bestStats.maxDistanceM }
                : {}),
            });
          }
        }
      }

      signals.nonGunBreakdown = {
        ...(throwableKills ? { throwableKills } : {}),
        ...(meleeKills ? { meleeKills } : {}),
        ...(vehicleKills ? { vehicleKills } : {}),
        ...(moments.length > 0 ? { moments } : {}),
      };
    }
  }

  const highlights: FunHighlight[] = [];

  // 1. Longest kill (>= 150m)
  if (bestLongestKill !== null) {
    const playerName = getDisplayName(bestLongestKill.accountId);
    const distanceM = Math.round(bestLongestKill.distanceCm / 100);
    highlights.push({
      category: 'longest_kill',
      title: '超远狙杀',
      description: `${playerName} 使用 ${bestLongestKill.weaponLabel} 在 ${distanceM}m 外完成超远淘汰`,
      playerName,
      accountId: bestLongestKill.accountId,
    });
  }

  // 2. Throwables & explosives (per player, sorted by kills desc then damage desc)
  const throwablePlayers = Object.values(playerSignals)
    .filter((s) => s.throwableKills > 0 || s.throwableDamage > 0)
    .sort((a, b) => b.throwableKills - a.throwableKills || b.throwableDamage - a.throwableDamage);

  for (const s of throwablePlayers) {
    const playerName = getDisplayName(s.accountId);
    const weapons = [...(throwableWeaponsByPlayer.get(s.accountId) ?? [])];
    const weaponSuffix = weapons.length > 0 ? `（${weapons.join('、')}）` : '';
    const roundedDamage = Math.max(1, Math.round(s.throwableDamage));

    let title: string;
    let description: string;
    if (s.throwableKills > 0 && s.throwableDamage > 0) {
      title = s.throwableKills >= 2 ? '雷神降临' : '爆破专家';
      description = `${playerName} 投掷/爆破物造成 ${roundedDamage} 伤害并拿下 ${s.throwableKills} 淘汰${weaponSuffix}`;
    } else if (s.throwableKills > 0) {
      title = s.throwableKills >= 2 ? '雷神降临' : '爆破专家';
      description = `${playerName} 使用投掷/爆破物拿下 ${s.throwableKills} 淘汰${weaponSuffix}`;
    } else {
      title = '投掷压制';
      description = `${playerName} 投掷/爆破物造成 ${roundedDamage} 伤害${weaponSuffix}`;
    }

    highlights.push({
      category: 'throwable',
      title,
      description,
      playerName,
      accountId: s.accountId,
    });
  }

  // 3. Vehicle kills
  for (const s of Object.values(playerSignals)) {
    if (s.vehicleKills > 0) {
      const playerName = getDisplayName(s.accountId);
      const vehicles = [...(vehicleWeaponsByPlayer.get(s.accountId) ?? [])];
      const vehicleSuffix = vehicles.length > 0 ? `（${vehicles.join('、')}）` : '';
      highlights.push({
        category: 'vehicle',
        title: '公路杀手',
        description: `${playerName} 载具拿下 ${s.vehicleKills} 次淘汰${vehicleSuffix}`,
        playerName,
        accountId: s.accountId,
      });
    }
  }

  // 4. Melee kills
  for (const s of Object.values(playerSignals)) {
    if (s.meleeKills > 0) {
      const playerName = getDisplayName(s.accountId);
      const meleeWeapons = [...(meleeWeaponsByPlayer.get(s.accountId) ?? [])];
      const hasPan = meleeWeapons.includes('平底锅');
      const weaponText = meleeWeapons.length > 0 ? meleeWeapons.join('、') : '近战武器';
      highlights.push({
        category: 'melee',
        title: hasPan ? '平底锅战神' : '近战大师',
        description: `${playerName} 使用${weaponText}完成 ${s.meleeKills} 次近战淘汰`,
        playerName,
        accountId: s.accountId,
      });
    }
  }

  // 5. Crossbow kills
  for (const s of Object.values(playerSignals)) {
    if (s.crossbowKills > 0) {
      const playerName = getDisplayName(s.accountId);
      highlights.push({
        category: 'crossbow',
        title: '冷兵器大师',
        description: `${playerName} 使用十字弩完成 ${s.crossbowKills} 次精准淘汰`,
        playerName,
        accountId: s.accountId,
      });
    }
  }

  // 6. Friendly fire
  for (const s of Object.values(playerSignals)) {
    if (
      s.friendlyFireKills > 0 ||
      s.friendlyFireKnocks > 0 ||
      s.friendlyFireDamageDealt > 0
    ) {
      const playerName = getDisplayName(s.accountId);
      const parts: string[] = [];
      if (s.friendlyFireDamageDealt > 0) {
        parts.push(`误伤队友 ${Math.max(1, Math.round(s.friendlyFireDamageDealt))} 伤害`);
      }
      if (s.friendlyFireKnocks > 0) {
        parts.push(`误击倒 ${s.friendlyFireKnocks} 次`);
      }
      if (s.friendlyFireKills > 0) {
        parts.push(`误杀 ${s.friendlyFireKills} 次`);
      }
      const victims = [...(ffVictimsByPlayer.get(s.accountId) ?? [])].map((id) =>
        getDisplayName(id),
      );
      const victimSuffix = victims.length > 0 ? `（波及 ${victims.join('、')}）` : '';

      highlights.push({
        category: 'friendly_fire',
        title: '友伤警告',
        description: `${playerName} ${parts.join('，')}${victimSuffix}`,
        playerName,
        accountId: s.accountId,
      });
    }
  }

  // 7. Unusual deaths
  for (const record of unusualDeathByPlayer.values()) {
    const playerName = getDisplayName(record.accountId);
    let title: string;
    let description: string;

    if (record.selfKilled && record.causeCategory === 'throwable') {
      title = '自雷名场面';
      description = `${playerName} 不慎被自己的${record.weaponLabel}淘汰`;
    } else if (record.causeCategory === 'bluezone') {
      title = '毒圈吞噬';
      description = `${playerName} 倒在了蓝圈之中`;
    } else if (record.causeCategory === 'fall') {
      title = '自由落体';
      description = `${playerName} 不慎摔落淘汰`;
    } else if (record.causeCategory === 'redzone') {
      title = '天降正义';
      const zoneLabel = record.weaponLabel !== '未知' ? record.weaponLabel : '轰炸区';
      description = `${playerName} 被${zoneLabel}直接带走`;
    } else {
      title = '离奇阵亡';
      const causeText = record.weaponLabel !== '未知' ? `（${record.weaponLabel}）` : '';
      description = `${playerName} 意外自我淘汰${causeText}`;
    }

    highlights.push({
      category: 'unusual_death',
      title,
      description,
      playerName,
      accountId: record.accountId,
    });
  }

  return {
    highlights,
    playerSignals,
    totalEventsScanned,
  };
}
