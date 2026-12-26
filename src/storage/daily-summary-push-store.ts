import type { DatabaseSync } from 'node:sqlite';

export const DEFAULT_DAILY_SUMMARY_PUSH_PURGE_BATCH_SIZE = 1000;

export type DailySummaryPushScope = 'group' | 'all' | 'solo';
export type DailySummaryPushTriggerType = 'auto_idle' | 'manual_today' | 'recovery';

export interface DailySummaryPushRecord {
  id: number;
  channelId: string;
  gamingDate: string;
  scope: DailySummaryPushScope;
  groupKey: string;
  coveredMatchIds: string[];
  latestFinishedAtMs: number;
  uploadedAssetUrl: string | null;
  triggerType: DailySummaryPushTriggerType;
  pushedAt: string;
}

export interface RecordDailySummaryPushInput {
  channelId: string;
  gamingDate: string;
  scope: DailySummaryPushScope;
  groupKey: string;
  coveredMatchIds: readonly string[];
  latestFinishedAtMs: number;
  uploadedAssetUrl?: string | null;
  triggerType: DailySummaryPushTriggerType;
  pushedAt?: string;
}

interface RawPushRow {
  id: number;
  channel_id: string;
  gaming_date: string;
  scope: DailySummaryPushScope;
  group_key: string;
  covered_match_ids_json: string;
  latest_finished_at_ms: number;
  uploaded_asset_url: string | null;
  trigger_type: DailySummaryPushTriggerType;
  pushed_at: string;
}

function normalizeMatchIds(ids: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const id of ids) {
    if (typeof id === 'string' && id.length > 0) {
      unique.add(id);
    }
  }
  return Array.from(unique).sort();
}

function parseMatchIdsJson(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return normalizeMatchIds(parsed.filter((item): item is string => typeof item === 'string'));
  } catch {
    return [];
  }
}

function mapRow(row: RawPushRow): DailySummaryPushRecord {
  return {
    id: Number(row.id),
    channelId: row.channel_id,
    gamingDate: row.gaming_date,
    scope: row.scope,
    groupKey: row.group_key,
    coveredMatchIds: parseMatchIdsJson(row.covered_match_ids_json),
    latestFinishedAtMs: Number(row.latest_finished_at_ms),
    uploadedAssetUrl: row.uploaded_asset_url,
    triggerType: row.trigger_type,
    pushedAt: row.pushed_at,
  };
}

/**
 * Persists squad-group daily summary push watermarks and short-lived KOOK image URLs.
 */
export class DailySummaryPushStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly nowMs: () => number = () => Date.now(),
  ) {}

  recordPush(input: RecordDailySummaryPushInput): DailySummaryPushRecord {
    const channelId = input.channelId.trim();
    const gamingDate = input.gamingDate.trim();
    const groupKey = input.groupKey.trim();
    if (!channelId) {
      throw new Error('channelId must be a non-empty string');
    }
    if (!gamingDate) {
      throw new Error('gamingDate must be a non-empty string');
    }
    if (!groupKey) {
      throw new Error('groupKey must be a non-empty string');
    }

    const coveredMatchIds = normalizeMatchIds(input.coveredMatchIds);
    const pushedAt =
      input.pushedAt !== undefined
        ? new Date(input.pushedAt).toISOString()
        : new Date(this.nowMs()).toISOString();
    const uploadedAssetUrl =
      input.uploadedAssetUrl && input.uploadedAssetUrl.length > 0 ? input.uploadedAssetUrl : null;

    const info = this.db
      .prepare(
        `INSERT INTO daily_summary_pushes (
           channel_id, gaming_date, scope, group_key, covered_match_ids_json,
           latest_finished_at_ms, uploaded_asset_url, trigger_type, pushed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        channelId,
        gamingDate,
        input.scope,
        groupKey,
        JSON.stringify(coveredMatchIds),
        input.latestFinishedAtMs,
        uploadedAssetUrl,
        input.triggerType,
        pushedAt,
      );

    return {
      id: Number(info.lastInsertRowid),
      channelId,
      gamingDate,
      scope: input.scope,
      groupKey,
      coveredMatchIds,
      latestFinishedAtMs: input.latestFinishedAtMs,
      uploadedAssetUrl,
      triggerType: input.triggerType,
      pushedAt,
    };
  }

  listByGamingDate(channelId: string, gamingDate: string): DailySummaryPushRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, channel_id, gaming_date, scope, group_key, covered_match_ids_json,
                latest_finished_at_ms, uploaded_asset_url, trigger_type, pushed_at
         FROM daily_summary_pushes
         WHERE channel_id = ? AND gaming_date = ?
         ORDER BY pushed_at DESC, id DESC`,
      )
      .all(channelId, gamingDate) as unknown as RawPushRow[];
    return rows.map(mapRow);
  }

  findRecentMatchingUrl(
    channelId: string,
    gamingDate: string,
    scope: DailySummaryPushScope,
    groupKey: string,
    matchIds: readonly string[],
    maxAgeMs: number,
    nowMs: number = this.nowMs(),
  ): string | null {
    const normalizedTarget = normalizeMatchIds(matchIds);
    const effectiveMaxAgeMs = Math.max(0, Number.isFinite(maxAgeMs) ? maxAgeMs : 0);
    const cutoffIso = new Date(nowMs - effectiveMaxAgeMs).toISOString();

    const rows = this.db
      .prepare(
        `SELECT covered_match_ids_json, uploaded_asset_url
         FROM daily_summary_pushes
         WHERE channel_id = ?
           AND gaming_date = ?
           AND scope = ?
           AND group_key = ?
           AND uploaded_asset_url IS NOT NULL
           AND uploaded_asset_url != ''
           AND pushed_at > ?
         ORDER BY pushed_at DESC, id DESC`,
      )
      .all(channelId, gamingDate, scope, groupKey, cutoffIso) as unknown as Array<{
      covered_match_ids_json: string;
      uploaded_asset_url: string;
    }>;

    for (const row of rows) {
      const covered = parseMatchIdsJson(row.covered_match_ids_json);
      if (covered.length !== normalizedTarget.length) {
        continue;
      }
      let exactMatch = true;
      for (let i = 0; i < covered.length; i += 1) {
        if (covered[i] !== normalizedTarget[i]) {
          exactMatch = false;
          break;
        }
      }
      if (exactMatch) {
        return row.uploaded_asset_url;
      }
    }

    return null;
  }

  deleteChannelMonthBatchGlobal(
    channelId: string,
    yearMonth: string,
    batchSize: number = DEFAULT_DAILY_SUMMARY_PUSH_PURGE_BATCH_SIZE,
  ): number {
    return DailySummaryPushStore.deleteChannelMonthBatchGlobal(
      this.db,
      channelId,
      yearMonth,
      batchSize,
    );
  }

  static listDistinctChannelMonthsGlobal(
    db: DatabaseSync,
  ): Array<{ channelId: string; yearMonth: string }> {
    const rows = db
      .prepare(
        `SELECT DISTINCT channel_id, substr(gaming_date, 1, 7) AS year_month
         FROM daily_summary_pushes
         ORDER BY channel_id ASC, year_month ASC`,
      )
      .all() as Array<{ channel_id: string; year_month: string }>;
    return rows.map((row) => ({ channelId: row.channel_id, yearMonth: row.year_month }));
  }

  static deleteChannelMonthBatchGlobal(
    db: DatabaseSync,
    channelId: string,
    yearMonth: string,
    batchSize: number = DEFAULT_DAILY_SUMMARY_PUSH_PURGE_BATCH_SIZE,
  ): number {
    const effectiveBatchSize = Math.max(1, Math.floor(batchSize));
    const result = db
      .prepare(
        `DELETE FROM daily_summary_pushes
         WHERE rowid IN (
           SELECT rowid FROM daily_summary_pushes
           WHERE channel_id = ? AND gaming_date >= ? AND gaming_date <= ?
           LIMIT ?
         )`,
      )
      .run(channelId, `${yearMonth}-01`, `${yearMonth}-31`, effectiveBatchSize);
    return Number(result.changes);
  }
}
