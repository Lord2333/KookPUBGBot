import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  clusterDailySquadGroups,
  CONSECUTIVE_PAIR_MAX_GAP_MS,
  SESSION_GAP_MS,
} from '../../src/pipeline/daily-squad-grouper.js';
import type { DailyMatchPlayerRecord } from '../../src/storage/daily-stats-store.js';

const BASE_MS = Date.parse('2026-12-15T12:00:00.000Z'); // 20:00 CST

function minOffset(minutes: number): number {
  return BASE_MS + minutes * 60_000;
}

function makeRecord(
  matchId: string,
  rosterId: string,
  accountId: string,
  finishedMin: number,
  overrides: Partial<DailyMatchPlayerRecord> = {},
): DailyMatchPlayerRecord {
  const finishedAtMs = minOffset(finishedMin);
  return {
    matchId,
    accountId,
    gamingDate: '2026-12-15',
    pubgName: accountId.replace(/^acc-/, '').toUpperCase(),
    displayName: null,
    rosterId,
    rank: 5,
    totalTeams: 26,
    won: false,
    mapZh: '艾伦格',
    modeLabel: '四排 TPP',
    startedAtMs: finishedAtMs - 20 * 60_000,
    finishedAtMs,
    durationSec: 1200,
    kills: 2,
    assists: 1,
    deaths: 1,
    dbnos: 1,
    damageDealt: 250,
    revives: 0,
    survivalTimeSec: 1100,
    headshotKills: 0,
    longestKill: 80,
    heals: 3,
    boosts: 3,
    healAmount: 100,
    throwablePickups: 2,
    throwablesUsed: 1,
    throwableDamage: 0,
    throwableKills: 0,
    friendlyFireDamage: 0,
    diedOutsideSafeZone: false,
    selfKilled: false,
    telemetryDegraded: false,
    ...overrides,
  };
}

function expectedGroupKey(coreIds: string[]): string {
  return createHash('sha256').update([...coreIds].sort().join(',')).digest('hex').slice(0, 12);
}

describe('clusterDailySquadGroups (RF-2)', () => {
  it('exports the canonical session gap (60m) and consecutive pair max gap (120m) constants', () => {
    expect(SESSION_GAP_MS).toBe(3_600_000);
    expect(CONSECUTIVE_PAIR_MAX_GAP_MS).toBe(7_200_000);
  });

  it('returns empty buckets for empty input', () => {
    expect(clusterDailySquadGroups([])).toEqual({
      squadGroups: [],
      soloPlayers: [],
    });
  });

  it('merges {A,B,C} -> {A,B,D} into 1 squad group when consecutive units share >= 2 players', () => {
    const records: DailyMatchPlayerRecord[] = [
      // U1: {A,B,C} at +0m
      makeRecord('m1', 'r1', 'A', 0, { displayName: '阿杰' }),
      makeRecord('m1', 'r1', 'B', 0, { displayName: '老K' }),
      makeRecord('m1', 'r1', 'C', 0, { displayName: '小雨' }),
      // U2: {A,B,C} at +25m
      makeRecord('m2', 'r1', 'A', 25, { displayName: '阿杰' }),
      makeRecord('m2', 'r1', 'B', 25, { displayName: '老K' }),
      makeRecord('m2', 'r1', 'C', 25, { displayName: '小雨' }),
      // U3: C leaves, D joins -> {A,B,D} at +50m
      makeRecord('m3', 'r1', 'A', 50, { displayName: '阿杰' }),
      makeRecord('m3', 'r1', 'B', 50, { displayName: '老K' }),
      makeRecord('m3', 'r1', 'D', 50, { displayName: '阿豪' }),
      // U4: {A,B,D} at +75m
      makeRecord('m4', 'r1', 'A', 75, { displayName: '阿杰' }),
      makeRecord('m4', 'r1', 'B', 75, { displayName: '老K' }),
      makeRecord('m4', 'r1', 'D', 75, { displayName: '阿豪' }),
    ];

    const result = clusterDailySquadGroups(records);
    expect(result.soloPlayers).toEqual([]);
    expect(result.squadGroups).toHaveLength(1);

    const group = result.squadGroups[0]!;
    expect(group.coreAccountIds).toEqual(['A', 'B', 'C', 'D']);
    expect(group.allAccountIds).toEqual(['A', 'B', 'C', 'D']);
    expect(group.groupKey).toBe(expectedGroupKey(['A', 'B', 'C', 'D']));
    expect(group.matchIds).toEqual(['m1', 'm2', 'm3', 'm4']);
    expect(group.units).toHaveLength(4);
    expect(group.lastMatchFinishedAtMs).toBe(minOffset(75));
    expect(group.label).toContain('车队战况 · ');
    expect(group.label).toContain('等 4 人');
  });

  it('splits {A,B,C} and {A,D,E} in the same session into 2 distinct groups (single-player bridge does not merge)', () => {
    const records: DailyMatchPlayerRecord[] = [
      // Squad 1: {A,B,C} at +0m and +25m
      makeRecord('m1', 'r1', 'A', 0),
      makeRecord('m1', 'r1', 'B', 0),
      makeRecord('m1', 'r1', 'C', 0),
      makeRecord('m2', 'r1', 'A', 25),
      makeRecord('m2', 'r1', 'B', 25),
      makeRecord('m2', 'r1', 'C', 25),
      // 25 min later (same session <= 60m), A switches to {D,E}
      makeRecord('m3', 'r2', 'A', 50),
      makeRecord('m3', 'r2', 'D', 50),
      makeRecord('m3', 'r2', 'E', 50),
      makeRecord('m4', 'r2', 'A', 75),
      makeRecord('m4', 'r2', 'D', 75),
      makeRecord('m4', 'r2', 'E', 75),
    ];

    const result = clusterDailySquadGroups(records);
    expect(result.soloPlayers).toEqual([]);
    expect(result.squadGroups).toHaveLength(2);

    const g1 = result.squadGroups.find((g) => g.groupKey === expectedGroupKey(['A', 'B', 'C']));
    const g2 = result.squadGroups.find((g) => g.groupKey === expectedGroupKey(['A', 'D', 'E']));
    expect(g1).toBeDefined();
    expect(g2).toBeDefined();
    expect(g1!.matchIds).toEqual(['m1', 'm2']);
    expect(g2!.matchIds).toEqual(['m3', 'm4']);
    expect(g1!.lastMatchFinishedAtMs).toBe(minOffset(25));
    expect(g2!.lastMatchFinishedAtMs).toBe(minOffset(75));
  });

  it('includes a 1-match substitute E in the squad group stats without polluting coreAccountIds or groupKey', () => {
    const records: DailyMatchPlayerRecord[] = [
      makeRecord('m1', 'r1', 'A', 0),
      makeRecord('m1', 'r1', 'B', 0),
      makeRecord('m1', 'r1', 'C', 0),
      makeRecord('m2', 'r1', 'A', 25),
      makeRecord('m2', 'r1', 'B', 25),
      makeRecord('m2', 'r1', 'C', 25),
      // E subs in for just 1 match
      makeRecord('m3', 'r1', 'A', 50),
      makeRecord('m3', 'r1', 'B', 50),
      makeRecord('m3', 'r1', 'C', 50),
      makeRecord('m3', 'r1', 'E', 50),
    ];

    const result = clusterDailySquadGroups(records);
    expect(result.soloPlayers).toEqual([]);
    expect(result.squadGroups).toHaveLength(1);

    const group = result.squadGroups[0]!;
    expect(group.coreAccountIds).toEqual(['A', 'B', 'C']);
    expect(group.allAccountIds).toEqual(['A', 'B', 'C', 'E']);
    expect(group.groupKey).toBe(expectedGroupKey(['A', 'B', 'C']));
    expect(group.matchIds).toEqual(['m1', 'm2', 'm3']);
    expect(group.records).toHaveLength(10);
  });

  it('places solo players and single-match squad runs into soloPlayers instead of squadGroups', () => {
    const records: DailyMatchPlayerRecord[] = [
      // Solo player S1 plays 2 solo games (only 1 tracked member per unit)
      makeRecord('s1', 'rs1', 'S1', 0),
      makeRecord('s2', 'rs2', 'S1', 25),
      // 3-stack plays only 1 match (< 2 consecutive units)
      makeRecord('x1', 'rx1', 'X', 40),
      makeRecord('x1', 'rx1', 'Y', 40),
      makeRecord('x1', 'rx1', 'Z', 40),
    ];

    const result = clusterDailySquadGroups(records);
    expect(result.squadGroups).toEqual([]);
    expect(result.soloPlayers.map((p) => p.accountId)).toEqual(['S1', 'X', 'Y', 'Z']);
    expect(result.soloPlayers.find((p) => p.accountId === 'S1')?.matchIds).toEqual(['s1', 's2']);
    expect(result.soloPlayers.find((p) => p.accountId === 'X')?.matchIds).toEqual(['x1']);
  });

  it('isolates sessions separated by > 60 minutes even for identical squads', () => {
    const records: DailyMatchPlayerRecord[] = [
      // Afternoon session
      makeRecord('m1', 'r1', 'A', 0),
      makeRecord('m1', 'r1', 'B', 0),
      makeRecord('m2', 'r1', 'A', 25),
      makeRecord('m2', 'r1', 'B', 25),
      // 61-minute break -> new session
      makeRecord('m3', 'r1', 'A', 86),
      makeRecord('m3', 'r1', 'B', 86),
      makeRecord('m4', 'r1', 'A', 110),
      makeRecord('m4', 'r1', 'B', 110),
    ];

    const result = clusterDailySquadGroups(records);
    expect(result.soloPlayers).toEqual([]);
    expect(result.squadGroups).toHaveLength(2);
    expect(result.squadGroups[0]!.matchIds).toEqual(['m1', 'm2']);
    expect(result.squadGroups[1]!.matchIds).toEqual(['m3', 'm4']);
    expect(result.squadGroups[0]!.groupKey).toBe(expectedGroupKey(['A', 'B']));
    expect(result.squadGroups[1]!.groupKey).toBe(expectedGroupKey(['A', 'B']));
  });

  it('requires a shared pair (u, v) to both be consecutive in their session sequences and within 120m gap', () => {
    // Case 1: {A,B} play U1, then BOTH play separate solo matches U2 (A) and U3 (B), then {A,B} play U4.
    // Neither A nor B has U1 & U4 consecutive -> NOT linked.
    const interruptedRecords: DailyMatchPlayerRecord[] = [
      makeRecord('m1', 'r1', 'A', 0),
      makeRecord('m1', 'r1', 'B', 0),
      makeRecord('m2', 'r2', 'A', 20),
      makeRecord('m3', 'r3', 'B', 40),
      makeRecord('m4', 'r4', 'A', 60),
      makeRecord('m4', 'r4', 'B', 60),
    ];
    const interrupted = clusterDailySquadGroups(interruptedRecords);
    expect(interrupted.squadGroups).toEqual([]);
    expect(interrupted.soloPlayers.map((p) => p.accountId)).toEqual(['A', 'B']);

    // Case 2: {A,B,C} play U1, only A plays solo U2, then {A,B,C} play U3 (within 120m).
    // Pair (B, C) is consecutive in both B and C's sequences -> linked! Solo U2 stays in soloPlayers.
    const soloDetourRecords: DailyMatchPlayerRecord[] = [
      makeRecord('m1', 'r1', 'A', 0),
      makeRecord('m1', 'r1', 'B', 0),
      makeRecord('m1', 'r1', 'C', 0),
      makeRecord('m2', 'r2', 'A', 25),
      makeRecord('m3', 'r3', 'A', 55),
      makeRecord('m3', 'r3', 'B', 55),
      makeRecord('m3', 'r3', 'C', 55),
    ];
    const detour = clusterDailySquadGroups(soloDetourRecords);
    expect(detour.squadGroups).toHaveLength(1);
    expect(detour.squadGroups[0]!.matchIds).toEqual(['m1', 'm3']);
    expect(detour.soloPlayers).toHaveLength(1);
    expect(detour.soloPlayers[0]!.accountId).toBe('A');
    expect(detour.soloPlayers[0]!.matchIds).toEqual(['m2']);

    // Case 3: {A,B} play U1 at 0m, stranger plays solo U2 at 50m, stranger plays solo U3 at 100m,
    // {A,B} play U4 at 121m (consecutive for A and B, within 60m session step, BUT U4 - U1 = 121m > 120m).
    const overGapRecords: DailyMatchPlayerRecord[] = [
      makeRecord('m1', 'r1', 'A', 0),
      makeRecord('m1', 'r1', 'B', 0),
      makeRecord('m2', 'r2', 'Z', 50),
      makeRecord('m3', 'r3', 'Z', 100),
      makeRecord('m4', 'r4', 'A', 121),
      makeRecord('m4', 'r4', 'B', 121),
    ];
    const overGap = clusterDailySquadGroups(overGapRecords);
    expect(overGap.squadGroups).toEqual([]);
  });

  it('keeps two different tracked squads playing in the same match as separate units and groups', () => {
    const records: DailyMatchPlayerRecord[] = [
      makeRecord('m1', 'roster-a', 'A', 0),
      makeRecord('m1', 'roster-a', 'B', 0),
      makeRecord('m1', 'roster-b', 'C', 0),
      makeRecord('m1', 'roster-b', 'D', 0),
      makeRecord('m2', 'roster-a', 'A', 25),
      makeRecord('m2', 'roster-a', 'B', 25),
      makeRecord('m2', 'roster-b', 'C', 25),
      makeRecord('m2', 'roster-b', 'D', 25),
    ];

    const result = clusterDailySquadGroups(records);
    expect(result.squadGroups).toHaveLength(2);
    expect(
      result.squadGroups
        .map((g) => g.coreAccountIds)
        .sort((a, b) => a[0]!.localeCompare(b[0]!)),
    ).toEqual([
      ['A', 'B'],
      ['C', 'D'],
    ]);
  });
});
