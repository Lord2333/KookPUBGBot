import { createHash } from 'node:crypto';
import type { DailyMatchPlayerRecord } from '../storage/daily-stats-store.js';

/** Matches separated by strictly more than 60 minutes start a new session. */
export const SESSION_GAP_MS = 3_600_000;

/** Two consecutive units may only be linked if their finish times are within 120 minutes. */
export const CONSECUTIVE_PAIR_MAX_GAP_MS = 7_200_000;

export interface RosterMatchUnit {
  unitKey: string;
  matchId: string;
  rosterId: string;
  startedAtMs: number;
  finishedAtMs: number;
  accountIds: Set<string>;
  records: DailyMatchPlayerRecord[];
}

export interface DailySquadGroup {
  groupKey: string;
  coreAccountIds: string[];
  allAccountIds: string[];
  matchIds: string[];
  units: RosterMatchUnit[];
  records: DailyMatchPlayerRecord[];
  firstMatchStartedAtMs: number;
  lastMatchFinishedAtMs: number;
  label: string;
}

export interface DailySoloBucket {
  accountId: string;
  pubgName: string;
  displayName: string | null;
  matchIds: string[];
  records: DailyMatchPlayerRecord[];
  lastMatchFinishedAtMs: number;
}

export interface DailySquadGroupingOptions {
  sessionGapMs?: number;
  consecutivePairMaxGapMs?: number;
}

export interface DailySquadGroupingResult {
  squadGroups: DailySquadGroup[];
  soloPlayers: DailySoloBucket[];
}

class UnionFind {
  private readonly parent: number[];
  private readonly rank: number[];

  constructor(size: number) {
    this.parent = Array.from({ length: size }, (_, i) => i);
    this.rank = new Array<number>(size).fill(0);
  }

  find(x: number): number {
    let root = x;
    while (this.parent[root] !== root) {
      root = this.parent[root]!;
    }
    let cur = x;
    while (cur !== root) {
      const next = this.parent[cur]!;
      this.parent[cur] = root;
      cur = next;
    }
    return root;
  }

  union(a: number, b: number): void {
    const rootA = this.find(a);
    const rootB = this.find(b);
    if (rootA === rootB) {
      return;
    }
    const rankA = this.rank[rootA]!;
    const rankB = this.rank[rootB]!;
    if (rankA < rankB) {
      this.parent[rootA] = rootB;
    } else if (rankA > rankB) {
      this.parent[rootB] = rootA;
    } else {
      this.parent[rootB] = rootA;
      this.rank[rootA] = rankA + 1;
    }
  }
}

/**
 * Computes the stable 12-hex squad group key from core member account IDs.
 */
export function computeSquadGroupKey(coreAccountIds: readonly string[]): string {
  const canonical = Array.from(new Set(coreAccountIds)).sort().join(',');
  return createHash('sha256').update(canonical).digest('hex').slice(0, 12);
}

/**
 * Picks the display label for a player record (`displayName` -> `pubgName` -> `accountId`).
 */
export function formatPlayerShortName(
  record: Pick<DailyMatchPlayerRecord, 'displayName' | 'pubgName' | 'accountId'>,
): string {
  const display = record.displayName?.trim();
  if (display) {
    return display;
  }
  const pubgName = record.pubgName?.trim();
  if (pubgName) {
    return pubgName;
  }
  return record.accountId;
}

/**
 * Formats a concise header label such as `车队战况 · 阿杰 / 老K / 小雨 等 4 人`.
 */
export function buildGroupLabel(
  records: readonly DailyMatchPlayerRecord[],
  coreAccountIds: readonly string[],
): string {
  const coreSet = new Set(coreAccountIds);
  const statsByAccount = new Map<
    string,
    {
      accountId: string;
      pubgName: string;
      displayName: string | null;
      appearances: number;
      damage: number;
    }
  >();

  for (const r of records) {
    if (!coreSet.has(r.accountId)) {
      continue;
    }
    const existing = statsByAccount.get(r.accountId);
    if (!existing) {
      statsByAccount.set(r.accountId, {
        accountId: r.accountId,
        pubgName: r.pubgName,
        displayName: r.displayName,
        appearances: 1,
        damage: Number.isFinite(r.damageDealt) ? r.damageDealt : 0,
      });
    } else {
      existing.appearances += 1;
      existing.damage += Number.isFinite(r.damageDealt) ? r.damageDealt : 0;
      if (r.pubgName) {
        existing.pubgName = r.pubgName;
      }
      if (r.displayName !== null) {
        existing.displayName = r.displayName;
      }
    }
  }

  const ordered = Array.from(statsByAccount.values()).sort((a, b) => {
    if (b.appearances !== a.appearances) {
      return b.appearances - a.appearances;
    }
    if (b.damage !== a.damage) {
      return b.damage - a.damage;
    }
    return a.accountId.localeCompare(b.accountId);
  });

  const names = ordered.map((item) => formatPlayerShortName(item));
  if (names.length === 0) {
    return '车队战况';
  }
  if (names.length <= 3) {
    return `车队战况 · ${names.join(' / ')}`;
  }
  return `车队战况 · ${names.slice(0, 3).join(' / ')} 等 ${names.length} 人`;
}

function compareRecordsChronologically(a: DailyMatchPlayerRecord, b: DailyMatchPlayerRecord): number {
  return (
    a.finishedAtMs - b.finishedAtMs ||
    a.matchId.localeCompare(b.matchId) ||
    a.accountId.localeCompare(b.accountId)
  );
}

/**
 * Pure clustering engine that partitions one channel's single-gaming-day match records into
 * consecutive-play squad groups using RosterMatchUnit-node Union-Find within isolated sessions.
 *
 * Linking two units U1, U2 in the same session requires:
 * 1) |U1.accountIds ∩ U2.accountIds| >= 2
 * 2) U2.finishedAtMs - U1.finishedAtMs <= consecutivePairMaxGapMs (default 120m)
 * 3) At least two shared tracked players (u, v) both played U1 and U2 consecutively
 *    in their own session timelines (no intervening match).
 *
 * Note that condition (3) directly implies (1), and guarantees a single bridging player
 * can never merge two distinct squads.
 */
export function clusterDailySquadGroups(
  records: readonly DailyMatchPlayerRecord[],
  options?: DailySquadGroupingOptions,
): DailySquadGroupingResult {
  if (records.length === 0) {
    return { squadGroups: [], soloPlayers: [] };
  }

  const sessionGapMs =
    options?.sessionGapMs !== undefined && Number.isFinite(options.sessionGapMs) && options.sessionGapMs >= 0
      ? options.sessionGapMs
      : SESSION_GAP_MS;
  const consecutivePairMaxGapMs =
    options?.consecutivePairMaxGapMs !== undefined &&
    Number.isFinite(options.consecutivePairMaxGapMs) &&
    options.consecutivePairMaxGapMs >= 0
      ? options.consecutivePairMaxGapMs
      : CONSECUTIVE_PAIR_MAX_GAP_MS;

  // Step 1: Aggregate into RosterMatchUnit keyed by `${matchId}:${rosterId}`
  const unitMap = new Map<string, RosterMatchUnit>();
  for (const r of records) {
    const unitKey = `${r.matchId}:${r.rosterId}`;
    const startedCandidate =
      Number.isFinite(r.startedAtMs) && r.startedAtMs > 0 ? r.startedAtMs : r.finishedAtMs;
    const existing = unitMap.get(unitKey);
    if (!existing) {
      unitMap.set(unitKey, {
        unitKey,
        matchId: r.matchId,
        rosterId: r.rosterId,
        startedAtMs: startedCandidate,
        finishedAtMs: r.finishedAtMs,
        accountIds: new Set([r.accountId]),
        records: [r],
      });
    } else {
      existing.startedAtMs = Math.min(existing.startedAtMs, startedCandidate);
      existing.finishedAtMs = Math.max(existing.finishedAtMs, r.finishedAtMs);
      existing.accountIds.add(r.accountId);
      existing.records.push(r);
    }
  }

  const sortedUnits = Array.from(unitMap.values()).sort(
    (a, b) =>
      a.finishedAtMs - b.finishedAtMs ||
      a.matchId.localeCompare(b.matchId) ||
      a.rosterId.localeCompare(b.rosterId),
  );

  // Step 2: Split into isolated sessions when consecutive finish gap > sessionGapMs (60m)
  const sessions: RosterMatchUnit[][] = [];
  for (const unit of sortedUnits) {
    const current = sessions[sessions.length - 1];
    if (!current || unit.finishedAtMs - current[current.length - 1]!.finishedAtMs > sessionGapMs) {
      sessions.push([unit]);
    } else {
      current.push(unit);
    }
  }

  const squadGroups: DailySquadGroup[] = [];
  const soloRecords: DailyMatchPlayerRecord[] = [];

  // Step 3 & 4: Union-Find over RosterMatchUnit nodes within each session
  for (const sessionUnits of sessions) {
    const n = sessionUnits.length;
    const uf = new UnionFind(n);

    // Map each accountId to the ordered list of unit indices it played in this session
    const seqByAccount = new Map<string, number[]>();
    for (let idx = 0; idx < n; idx += 1) {
      for (const accountId of sessionUnits[idx]!.accountIds) {
        const list = seqByAccount.get(accountId);
        if (list) {
          list.push(idx);
        } else {
          seqByAccount.set(accountId, [idx]);
        }
      }
    }

    // Count how many shared accounts played unit `i` and unit `j` consecutively
    const consecutiveSharedCounts = new Map<string, number>();
    for (const seq of seqByAccount.values()) {
      for (let k = 0; k < seq.length - 1; k += 1) {
        const i = seq[k]!;
        const j = seq[k + 1]!;
        const edgeKey = `${i}:${j}`;
        consecutiveSharedCounts.set(edgeKey, (consecutiveSharedCounts.get(edgeKey) ?? 0) + 1);
      }
    }

    for (const [edgeKey, sharedCount] of consecutiveSharedCounts) {
      if (sharedCount < 2) {
        continue;
      }
      const sep = edgeKey.indexOf(':');
      const i = Number.parseInt(edgeKey.slice(0, sep), 10);
      const j = Number.parseInt(edgeKey.slice(sep + 1), 10);
      const u1 = sessionUnits[i]!;
      const u2 = sessionUnits[j]!;
      if (u2.finishedAtMs - u1.finishedAtMs <= consecutivePairMaxGapMs) {
        uf.union(i, j);
      }
    }

    const components = new Map<number, RosterMatchUnit[]>();
    for (let idx = 0; idx < n; idx += 1) {
      const root = uf.find(idx);
      const list = components.get(root);
      if (list) {
        list.push(sessionUnits[idx]!);
      } else {
        components.set(root, [sessionUnits[idx]!]);
      }
    }

    for (const componentUnits of components.values()) {
      if (componentUnits.length < 2) {
        for (const unit of componentUnits) {
          soloRecords.push(...unit.records);
        }
        continue;
      }

      componentUnits.sort(
        (a, b) =>
          a.finishedAtMs - b.finishedAtMs ||
          a.matchId.localeCompare(b.matchId) ||
          a.rosterId.localeCompare(b.rosterId),
      );

      const appearancesByAccount = new Map<string, number>();
      const matchIdSet = new Set<string>();
      const groupRecords: DailyMatchPlayerRecord[] = [];
      let firstMatchStartedAtMs = Number.POSITIVE_INFINITY;
      let lastMatchFinishedAtMs = 0;

      for (const unit of componentUnits) {
        matchIdSet.add(unit.matchId);
        firstMatchStartedAtMs = Math.min(firstMatchStartedAtMs, unit.startedAtMs);
        lastMatchFinishedAtMs = Math.max(lastMatchFinishedAtMs, unit.finishedAtMs);
        for (const accountId of unit.accountIds) {
          appearancesByAccount.set(accountId, (appearancesByAccount.get(accountId) ?? 0) + 1);
        }
        groupRecords.push(...unit.records);
      }

      groupRecords.sort(compareRecordsChronologically);

      const allAccountIds = Array.from(appearancesByAccount.keys()).sort();
      const coreAccountIds = allAccountIds.filter(
        (accountId) => (appearancesByAccount.get(accountId) ?? 0) >= 2,
      );
      const groupKey = computeSquadGroupKey(coreAccountIds);
      const matchIds = Array.from(matchIdSet).sort();

      squadGroups.push({
        groupKey,
        coreAccountIds,
        allAccountIds,
        matchIds,
        units: componentUnits,
        records: groupRecords,
        firstMatchStartedAtMs: Number.isFinite(firstMatchStartedAtMs)
          ? firstMatchStartedAtMs
          : lastMatchFinishedAtMs,
        lastMatchFinishedAtMs,
        label: buildGroupLabel(groupRecords, coreAccountIds),
      });
    }
  }

  squadGroups.sort(
    (a, b) =>
      a.lastMatchFinishedAtMs - b.lastMatchFinishedAtMs || a.groupKey.localeCompare(b.groupKey),
  );

  // Step 5: Aggregate remaining records into soloPlayers by accountId
  const soloMap = new Map<string, DailyMatchPlayerRecord[]>();
  for (const r of soloRecords) {
    const list = soloMap.get(r.accountId);
    if (list) {
      list.push(r);
    } else {
      soloMap.set(r.accountId, [r]);
    }
  }

  const soloPlayers: DailySoloBucket[] = Array.from(soloMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([accountId, recs]) => {
      recs.sort(compareRecordsChronologically);
      let pubgName = accountId;
      let displayName: string | null = null;
      let lastMatchFinishedAtMs = 0;
      const matchIdSet = new Set<string>();
      for (const r of recs) {
        if (r.pubgName) {
          pubgName = r.pubgName;
        }
        if (r.displayName !== null) {
          displayName = r.displayName;
        }
        if (r.finishedAtMs > lastMatchFinishedAtMs) {
          lastMatchFinishedAtMs = r.finishedAtMs;
        }
        matchIdSet.add(r.matchId);
      }
      return {
        accountId,
        pubgName,
        displayName,
        matchIds: Array.from(matchIdSet).sort(),
        records: recs,
        lastMatchFinishedAtMs,
      };
    });

  return { squadGroups, soloPlayers };
}
