import type { DatabaseSync } from 'node:sqlite';
import {
  CHANNEL_SIZE_TIERS,
  CHANNEL_TIERS,
  type ChannelSizeTier,
  type ChannelTier,
} from '../config/channels-config.js';
import type {
  AdviceMode,
  InteractionMode,
  LlmScope,
  LlmStyle,
  PollScheduleEntry,
  PubgPlatform,
} from '../config/env.js';
import { parsePollScheduleJson } from '../pipeline/poll-schedule.js';
import { buildSecretAad, type SecretBox } from '../security/secret-box.js';
import { withTransaction } from './db.js';

export { CHANNEL_SIZE_TIERS, CHANNEL_TIERS, type ChannelSizeTier, type ChannelTier };

export interface DynamicChannelRecord {
  channelId: string;
  guildId: string;
  channelName: string | null;
  source: 'dynamic';
  enabled: boolean;
  interactionMode: InteractionMode;
  pubgPlatform: PubgPlatform;
  useDefaultPubgKey: boolean;
  pubgApiKey: string | null;
  pubgRateLimitRpm: number;
  pubgHttpProxy: string | null;
  pollIntervalSec: number;
  pollSchedule: PollScheduleEntry[] | null;
  pollScheduleRawJson: string | null;
  pollActiveIdleMinutes: number;
  maxMatchAgeMinutes: number;
  includeIbr: boolean;
  includeArcade: boolean;
  includeCustom: boolean;
  dailySummaryEnabled: boolean;
  monthlySummaryEnabled: boolean;
  timezone: string;
  adviceMode: AdviceMode;
  useDefaultLlm: boolean;
  llmBaseUrl: string | null;
  llmApiKey: string | null;
  llmModel: string | null;
  llmScope: LlmScope;
  llmStyle: LlmStyle;
  llmExtraPrompt: string | null;
  llmTimeoutMs: number;
  llmMaxRetries: number;
  adminKookIds: string[];
  ownerKookId: string;
  inviteCodeUsed: string | null;
  tier: ChannelTier;
  sizeTier: ChannelSizeTier;
  maxAutoWatch: number;
  useSharedPubgPool: boolean;
  sharedPubgKeyId: string | null;
  allowPrivateLlmUrl: boolean;
  dailyMsgCap: number;
  hibernatedAt: string | null;
  lastMatchAt: string | null;
  lastCommandAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface InsertDynamicChannelInput {
  channelId: string;
  guildId: string;
  channelName?: string | null;
  enabled?: boolean;
  interactionMode?: InteractionMode;
  pubgPlatform?: PubgPlatform;
  useDefaultPubgKey?: boolean;
  pubgApiKey?: string | null;
  pubgRateLimitRpm?: number;
  pubgHttpProxy?: string | null;
  pollIntervalSec?: number;
  pollSchedule?: PollScheduleEntry[] | null;
  pollScheduleRawJson?: string | null;
  pollActiveIdleMinutes?: number;
  maxMatchAgeMinutes?: number;
  includeIbr?: boolean;
  includeArcade?: boolean;
  includeCustom?: boolean;
  dailySummaryEnabled?: boolean;
  monthlySummaryEnabled?: boolean;
  timezone?: string;
  adviceMode?: AdviceMode;
  useDefaultLlm?: boolean;
  llmBaseUrl?: string | null;
  llmApiKey?: string | null;
  llmModel?: string | null;
  llmScope?: LlmScope;
  llmStyle?: LlmStyle;
  llmExtraPrompt?: string | null;
  llmTimeoutMs?: number;
  llmMaxRetries?: number;
  adminKookIds?: readonly string[];
  ownerKookId: string;
  inviteCodeUsed?: string | null;
  tier?: ChannelTier;
  sizeTier?: ChannelSizeTier;
  maxAutoWatch?: number;
  useSharedPubgPool?: boolean;
  sharedPubgKeyId?: string | null;
  allowPrivateLlmUrl?: boolean;
  dailyMsgCap?: number;
  hibernatedAt?: string | null;
  lastMatchAt?: string | null;
  lastCommandAt?: string | null;
}

export interface UpdateDynamicChannelPatch {
  guildId?: string;
  channelName?: string | null;
  enabled?: boolean;
  interactionMode?: InteractionMode;
  pubgPlatform?: PubgPlatform;
  useDefaultPubgKey?: boolean;
  pubgApiKey?: string | null;
  pubgRateLimitRpm?: number;
  pubgHttpProxy?: string | null;
  pollIntervalSec?: number;
  pollSchedule?: PollScheduleEntry[] | null;
  pollScheduleRawJson?: string | null;
  pollActiveIdleMinutes?: number;
  maxMatchAgeMinutes?: number;
  includeIbr?: boolean;
  includeArcade?: boolean;
  includeCustom?: boolean;
  dailySummaryEnabled?: boolean;
  monthlySummaryEnabled?: boolean;
  timezone?: string;
  adviceMode?: AdviceMode;
  useDefaultLlm?: boolean;
  llmBaseUrl?: string | null;
  llmApiKey?: string | null;
  llmModel?: string | null;
  llmScope?: LlmScope;
  llmStyle?: LlmStyle;
  llmExtraPrompt?: string | null;
  llmTimeoutMs?: number;
  llmMaxRetries?: number;
  adminKookIds?: readonly string[];
  tier?: ChannelTier;
  sizeTier?: ChannelSizeTier;
  maxAutoWatch?: number;
  useSharedPubgPool?: boolean;
  sharedPubgKeyId?: string | null;
  allowPrivateLlmUrl?: boolean;
  dailyMsgCap?: number;
  hibernatedAt?: string | null;
  lastMatchAt?: string | null;
  lastCommandAt?: string | null;
}

export class ChannelAlreadyExistsError extends Error {
  readonly channelId: string;

  constructor(channelId: string) {
    super(`Dynamic channel already exists: ${channelId}`);
    this.name = 'ChannelAlreadyExistsError';
    this.channelId = channelId;
  }
}

interface RawChannelRow {
  channel_id: string;
  guild_id: string;
  channel_name: string | null;
  source: string;
  enabled: number;
  interaction_mode: InteractionMode;
  pubg_platform: PubgPlatform;
  use_default_pubg_key: number;
  pubg_api_key_enc: string | null;
  pubg_rate_limit_rpm: number;
  pubg_http_proxy: string | null;
  poll_interval_sec: number;
  poll_schedule_json: string | null;
  poll_active_idle_minutes: number;
  max_match_age_minutes: number;
  include_ibr: number;
  include_arcade: number;
  include_custom: number;
  daily_summary_enabled: number;
  monthly_summary_enabled: number;
  timezone: string;
  advice_mode: AdviceMode;
  use_default_llm: number;
  llm_base_url: string | null;
  llm_api_key_enc: string | null;
  llm_model: string | null;
  llm_scope: LlmScope;
  llm_style: LlmStyle;
  llm_extra_prompt: string | null;
  llm_timeout_ms: number;
  llm_max_retries: number;
  admin_kook_ids_json: string;
  owner_kook_id: string;
  invite_code_used: string | null;
  tier: ChannelTier;
  size_tier: ChannelSizeTier;
  max_auto_watch: number;
  use_shared_pubg_pool: number;
  shared_pubg_key_id: string | null;
  allow_private_llm_url: number;
  daily_msg_cap: number;
  hibernated_at: string | null;
  last_match_at: string | null;
  last_command_at: string | null;
  created_at: string;
  updated_at: string;
}

const SELECT_CHANNEL_COLUMNS = `
  channel_id, guild_id, channel_name, source, enabled, interaction_mode,
  pubg_platform, use_default_pubg_key, pubg_api_key_enc, pubg_rate_limit_rpm, pubg_http_proxy,
  poll_interval_sec, poll_schedule_json, poll_active_idle_minutes, max_match_age_minutes,
  include_ibr, include_arcade, include_custom, daily_summary_enabled, monthly_summary_enabled, timezone,
  advice_mode, use_default_llm, llm_base_url, llm_api_key_enc, llm_model,
  llm_scope, llm_style, llm_extra_prompt, llm_timeout_ms, llm_max_retries,
  admin_kook_ids_json, owner_kook_id, invite_code_used,
  tier, size_tier, max_auto_watch, use_shared_pubg_pool, shared_pubg_key_id,
  allow_private_llm_url, daily_msg_cap, hibernated_at, last_match_at, last_command_at,
  created_at, updated_at
`;

const PUBG_API_KEY_FIELD = 'pubg_api_key';
const LLM_API_KEY_FIELD = 'llm_api_key';
const CHANNEL_DELETE_BATCH_SIZE = 1000;
const CHANNEL_BUSINESS_TABLES = [
  'channel_players',
  'processed_matches',
  'daily_match_stats',
  'match_report_cache',
  'daily_summary_pushes',
  'channel_meta',
] as const;

function isPrimaryKeyConflict(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const errcode = (error as { errcode?: unknown }).errcode;
  if (errcode === 1555 || errcode === 2067) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed|PRIMARY KEY constraint failed/i.test(message);
}

function normalizeAdminIds(adminIds: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of adminIds) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function parseAdminIdsJson(rawJson: string, channelId: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid admin_kook_ids_json for channel "${channelId}" (${detail})`);
  }
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {
    throw new Error(`Invalid admin_kook_ids_json for channel "${channelId}": expected string[]`);
  }
  return normalizeAdminIds(parsed);
}

function serializePollSchedule(entries: readonly PollScheduleEntry[]): string {
  if (entries.length === 0) {
    return '{}';
  }
  const map: Record<string, string> = {};
  for (const entry of entries) {
    const cron = entry.cron.trim();
    if (!Number.isFinite(entry.intervalSec) || entry.intervalSec < 1) {
      throw new RangeError(
        `Invalid pollSchedule intervalSec for "${cron}": expected >= 1, got ${entry.intervalSec}`,
      );
    }
    const rounded = Math.round(entry.intervalSec);
    map[cron] = rounded % 60 === 0 ? String(rounded / 60) : `${rounded}s`;
  }
  const json = JSON.stringify(map);
  // Validate via the shared parser so malformed cron expressions fail immediately on write.
  parsePollScheduleJson(json, 'channels.poll_schedule_json');
  return json;
}

function resolvePollScheduleJsonForWrite(
  channelId: string,
  pollSchedule: PollScheduleEntry[] | null | undefined,
  pollScheduleRawJson: string | null | undefined,
): string | null | undefined {
  if (pollScheduleRawJson !== undefined) {
    if (pollScheduleRawJson === null) {
      return null;
    }
    parsePollScheduleJson(pollScheduleRawJson, `channels[${channelId}].poll_schedule_json`);
    return pollScheduleRawJson;
  }
  if (pollSchedule !== undefined) {
    return pollSchedule === null ? null : serializePollSchedule(pollSchedule);
  }
  return undefined;
}

export class ChannelStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly secretBox: SecretBox | null = null,
    private readonly nowIso: () => string = () => new Date().toISOString(),
  ) {}

  listAll(): DynamicChannelRecord[] {
    const rows = this.db
      .prepare(
        `SELECT ${SELECT_CHANNEL_COLUMNS}
         FROM channels
         ORDER BY created_at ASC, channel_id ASC`,
      )
      .all() as unknown as RawChannelRow[];
    return rows.map((row) => this.mapRow(row));
  }

  listEnabled(): DynamicChannelRecord[] {
    const rows = this.db
      .prepare(
        `SELECT ${SELECT_CHANNEL_COLUMNS}
         FROM channels
         WHERE enabled = 1
         ORDER BY created_at ASC, channel_id ASC`,
      )
      .all() as unknown as RawChannelRow[];
    return rows.map((row) => this.mapRow(row));
  }

  findByChannelId(channelId: string): DynamicChannelRecord | null {
    const row = this.getRawRow(channelId);
    return row ? this.mapRow(row) : null;
  }

  countEnabledDynamic(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM channels WHERE enabled = 1 AND source = 'dynamic'")
      .get() as { cnt: number };
    return Number(row.cnt);
  }

  hasEncryptedRecords(): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM channels
         WHERE substr(COALESCE(pubg_api_key_enc, ''), 1, 7) = 'enc:v1:'
            OR substr(COALESCE(llm_api_key_enc, ''), 1, 7) = 'enc:v1:'
         LIMIT 1`,
      )
      .get();
    return row !== undefined;
  }

  insertChannel(input: InsertDynamicChannelInput): DynamicChannelRecord {
    const channelId = input.channelId.trim();
    const guildId = input.guildId.trim();
    const ownerKookId = input.ownerKookId.trim();

    if (!channelId) {
      throw new Error('channelId must be a non-empty string');
    }
    if (!guildId) {
      throw new Error('guildId must be a non-empty string');
    }
    if (!ownerKookId) {
      throw new Error('ownerKookId must be a non-empty string');
    }

    const useDefaultPubgKey = input.useDefaultPubgKey ?? false;
    const useSharedPubgPool = input.useSharedPubgPool ?? false;
    const useDefaultLlm = input.useDefaultLlm ?? false;

    if (useSharedPubgPool && input.pubgApiKey !== undefined && input.pubgApiKey !== null) {
      throw new Error('Cannot specify pubgApiKey when useSharedPubgPool is true');
    }

    const pubgApiKeyEnc = this.encryptSecretForWrite(
      channelId,
      PUBG_API_KEY_FIELD,
      input.pubgApiKey,
      useDefaultPubgKey,
      'pubgApiKey',
      'useDefaultPubgKey',
    );
    const llmApiKeyEnc = this.encryptSecretForWrite(
      channelId,
      LLM_API_KEY_FIELD,
      input.llmApiKey,
      useDefaultLlm,
      'llmApiKey',
      'useDefaultLlm',
    );

    const pollScheduleJson =
      resolvePollScheduleJsonForWrite(channelId, input.pollSchedule, input.pollScheduleRawJson) ??
      null;

    const normalizedAdmins = normalizeAdminIds(input.adminKookIds ?? []);
    if (!normalizedAdmins.includes(ownerKookId)) {
      normalizedAdmins.unshift(ownerKookId);
    }

    const normalizedInviteCode = input.inviteCodeUsed?.trim().toUpperCase() || null;
    const now = this.nowIso();

    try {
      this.db
        .prepare(
          `INSERT INTO channels (
             channel_id, guild_id, channel_name, source, enabled, interaction_mode,
             pubg_platform, use_default_pubg_key, pubg_api_key_enc, pubg_rate_limit_rpm, pubg_http_proxy,
             poll_interval_sec, poll_schedule_json, poll_active_idle_minutes, max_match_age_minutes,
             include_ibr, include_arcade, include_custom, daily_summary_enabled, monthly_summary_enabled, timezone,
             advice_mode, use_default_llm, llm_base_url, llm_api_key_enc, llm_model,
             llm_scope, llm_style, llm_extra_prompt, llm_timeout_ms, llm_max_retries,
             admin_kook_ids_json, owner_kook_id, invite_code_used,
             tier, size_tier, max_auto_watch, use_shared_pubg_pool, shared_pubg_key_id,
             allow_private_llm_url, daily_msg_cap, hibernated_at, last_match_at, last_command_at,
             created_at, updated_at
           ) VALUES (
             ?, ?, ?, 'dynamic', ?, ?,
             ?, ?, ?, ?, ?,
             ?, ?, ?, ?,
             ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?,
             ?, ?, ?,
             ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?,
             ?, ?
           )`,
        )
        .run(
          channelId,
          guildId,
          input.channelName ?? null,
          (input.enabled ?? true) ? 1 : 0,
          input.interactionMode ?? 'interactive',
          input.pubgPlatform ?? 'steam',
          useDefaultPubgKey ? 1 : 0,
          pubgApiKeyEnc,
          input.pubgRateLimitRpm ?? 10,
          input.pubgHttpProxy ?? null,
          input.pollIntervalSec ?? 120,
          pollScheduleJson,
          input.pollActiveIdleMinutes ?? 26,
          input.maxMatchAgeMinutes ?? 60,
          (input.includeIbr ?? true) ? 1 : 0,
          (input.includeArcade ?? false) ? 1 : 0,
          (input.includeCustom ?? false) ? 1 : 0,
          (input.dailySummaryEnabled ?? true) ? 1 : 0,
          (input.monthlySummaryEnabled ?? true) ? 1 : 0,
          input.timezone ?? 'Asia/Shanghai',
          input.adviceMode ?? 'rules',
          useDefaultLlm ? 1 : 0,
          input.llmBaseUrl ?? null,
          llmApiKeyEnc,
          input.llmModel ?? null,
          input.llmScope ?? 'both',
          input.llmStyle ?? 'balanced',
          input.llmExtraPrompt ?? null,
          input.llmTimeoutMs ?? 15000,
          input.llmMaxRetries ?? 1,
          JSON.stringify(normalizedAdmins),
          ownerKookId,
          normalizedInviteCode,
          input.tier ?? 'byok_standard',
          input.sizeTier ?? 'small',
          input.maxAutoWatch ?? 10,
          useSharedPubgPool ? 1 : 0,
          input.sharedPubgKeyId ?? null,
          (input.allowPrivateLlmUrl ?? false) ? 1 : 0,
          input.dailyMsgCap ?? 400,
          input.hibernatedAt ?? null,
          input.lastMatchAt ?? null,
          input.lastCommandAt ?? null,
          now,
          now,
        );
    } catch (error) {
      if (isPrimaryKeyConflict(error)) {
        throw new ChannelAlreadyExistsError(channelId);
      }
      throw error;
    }

    return this.findByChannelId(channelId)!;
  }

  updateChannel(channelId: string, patch: UpdateDynamicChannelPatch): DynamicChannelRecord {
    return withTransaction(this.db, () => {
      const existing = this.getRawRow(channelId);
      if (!existing) {
        throw new Error(`Dynamic channel not found: ${channelId}`);
      }

      const nextUseDefaultPubgKey =
        patch.useDefaultPubgKey ?? (existing.use_default_pubg_key === 1);
      const nextUseSharedPubgPool =
        patch.useSharedPubgPool ?? (existing.use_shared_pubg_pool === 1);

      if (nextUseSharedPubgPool && patch.pubgApiKey !== undefined && patch.pubgApiKey !== null) {
        throw new Error('Cannot specify pubgApiKey when useSharedPubgPool is true');
      }

      let nextPubgApiKeyEnc = this.resolveUpdatedSecret(
        channelId,
        PUBG_API_KEY_FIELD,
        existing.pubg_api_key_enc,
        patch.pubgApiKey,
        patch.useDefaultPubgKey,
        nextUseDefaultPubgKey,
        'pubgApiKey',
        'useDefaultPubgKey',
      );
      if (patch.useSharedPubgPool === true && patch.pubgApiKey === undefined) {
        nextPubgApiKeyEnc = null;
      }

      const nextSharedPubgKeyId =
        patch.sharedPubgKeyId !== undefined
          ? patch.sharedPubgKeyId
          : patch.useSharedPubgPool === false
            ? null
            : existing.shared_pubg_key_id;

      const nextUseDefaultLlm = patch.useDefaultLlm ?? (existing.use_default_llm === 1);
      const nextLlmApiKeyEnc = this.resolveUpdatedSecret(
        channelId,
        LLM_API_KEY_FIELD,
        existing.llm_api_key_enc,
        patch.llmApiKey,
        patch.useDefaultLlm,
        nextUseDefaultLlm,
        'llmApiKey',
        'useDefaultLlm',
      );

      let nextAdminIdsJson = existing.admin_kook_ids_json;
      if (patch.adminKookIds !== undefined) {
        const validated = this.validateAdminListForOwner(
          channelId,
          existing.owner_kook_id,
          patch.adminKookIds,
        );
        nextAdminIdsJson = JSON.stringify(validated);
      }

      const resolvedPollSchedule = resolvePollScheduleJsonForWrite(
        channelId,
        patch.pollSchedule,
        patch.pollScheduleRawJson,
      );
      const nextPollScheduleJson =
        resolvedPollSchedule !== undefined ? resolvedPollSchedule : existing.poll_schedule_json;

      const now = this.nowIso();

      this.db
        .prepare(
          `UPDATE channels
           SET guild_id = ?,
               channel_name = ?,
               enabled = ?,
               interaction_mode = ?,
               pubg_platform = ?,
               use_default_pubg_key = ?,
               pubg_api_key_enc = ?,
               pubg_rate_limit_rpm = ?,
               pubg_http_proxy = ?,
               poll_interval_sec = ?,
               poll_schedule_json = ?,
               poll_active_idle_minutes = ?,
               max_match_age_minutes = ?,
               include_ibr = ?,
               include_arcade = ?,
               include_custom = ?,
               daily_summary_enabled = ?,
               monthly_summary_enabled = ?,
               timezone = ?,
               advice_mode = ?,
               use_default_llm = ?,
               llm_base_url = ?,
               llm_api_key_enc = ?,
               llm_model = ?,
               llm_scope = ?,
               llm_style = ?,
               llm_extra_prompt = ?,
               llm_timeout_ms = ?,
               llm_max_retries = ?,
               admin_kook_ids_json = ?,
               tier = ?,
               size_tier = ?,
               max_auto_watch = ?,
               use_shared_pubg_pool = ?,
               shared_pubg_key_id = ?,
               allow_private_llm_url = ?,
               daily_msg_cap = ?,
               hibernated_at = ?,
               last_match_at = ?,
               last_command_at = ?,
               updated_at = ?
           WHERE channel_id = ?`,
        )
        .run(
          patch.guildId !== undefined ? patch.guildId.trim() : existing.guild_id,
          patch.channelName !== undefined ? patch.channelName : existing.channel_name,
          patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled,
          patch.interactionMode ?? existing.interaction_mode,
          patch.pubgPlatform ?? existing.pubg_platform,
          nextUseDefaultPubgKey ? 1 : 0,
          nextPubgApiKeyEnc,
          patch.pubgRateLimitRpm ?? existing.pubg_rate_limit_rpm,
          patch.pubgHttpProxy !== undefined ? patch.pubgHttpProxy : existing.pubg_http_proxy,
          patch.pollIntervalSec ?? existing.poll_interval_sec,
          nextPollScheduleJson,
          patch.pollActiveIdleMinutes ?? existing.poll_active_idle_minutes,
          patch.maxMatchAgeMinutes ?? existing.max_match_age_minutes,
          patch.includeIbr !== undefined ? (patch.includeIbr ? 1 : 0) : existing.include_ibr,
          patch.includeArcade !== undefined
            ? patch.includeArcade
              ? 1
              : 0
            : existing.include_arcade,
          patch.includeCustom !== undefined
            ? patch.includeCustom
              ? 1
              : 0
            : existing.include_custom,
          patch.dailySummaryEnabled !== undefined
            ? patch.dailySummaryEnabled
              ? 1
              : 0
            : existing.daily_summary_enabled,
          patch.monthlySummaryEnabled !== undefined
            ? patch.monthlySummaryEnabled
              ? 1
              : 0
            : existing.monthly_summary_enabled,
          patch.timezone ?? existing.timezone,
          patch.adviceMode ?? existing.advice_mode,
          nextUseDefaultLlm ? 1 : 0,
          patch.llmBaseUrl !== undefined ? patch.llmBaseUrl : existing.llm_base_url,
          nextLlmApiKeyEnc,
          patch.llmModel !== undefined ? patch.llmModel : existing.llm_model,
          patch.llmScope ?? existing.llm_scope,
          patch.llmStyle ?? existing.llm_style,
          patch.llmExtraPrompt !== undefined ? patch.llmExtraPrompt : existing.llm_extra_prompt,
          patch.llmTimeoutMs ?? existing.llm_timeout_ms,
          patch.llmMaxRetries ?? existing.llm_max_retries,
          nextAdminIdsJson,
          patch.tier ?? existing.tier,
          patch.sizeTier ?? existing.size_tier,
          patch.maxAutoWatch ?? existing.max_auto_watch,
          nextUseSharedPubgPool ? 1 : 0,
          nextSharedPubgKeyId,
          patch.allowPrivateLlmUrl !== undefined
            ? patch.allowPrivateLlmUrl
              ? 1
              : 0
            : existing.allow_private_llm_url,
          patch.dailyMsgCap ?? existing.daily_msg_cap,
          patch.hibernatedAt !== undefined ? patch.hibernatedAt : existing.hibernated_at,
          patch.lastMatchAt !== undefined ? patch.lastMatchAt : existing.last_match_at,
          patch.lastCommandAt !== undefined ? patch.lastCommandAt : existing.last_command_at,
          now,
          channelId,
        );

      return this.findByChannelId(channelId)!;
    });
  }

  updateAdmins(channelId: string, adminIds: readonly string[]): DynamicChannelRecord {
    return withTransaction(this.db, () => {
      const existing = this.getRawRow(channelId);
      if (!existing) {
        throw new Error(`Dynamic channel not found: ${channelId}`);
      }
      const validated = this.validateAdminListForOwner(
        channelId,
        existing.owner_kook_id,
        adminIds,
      );
      this.db
        .prepare('UPDATE channels SET admin_kook_ids_json = ?, updated_at = ? WHERE channel_id = ?')
        .run(JSON.stringify(validated), this.nowIso(), channelId);

      return this.findByChannelId(channelId)!;
    });
  }

  setEnabled(channelId: string, enabled: boolean): boolean {
    const result = this.db
      .prepare('UPDATE channels SET enabled = ?, updated_at = ? WHERE channel_id = ?')
      .run(enabled ? 1 : 0, this.nowIso(), channelId);
    return Number(result.changes) > 0;
  }

  updateActivityTimestamps(
    channelId: string,
    timestamps: { lastMatchAt?: string | null; lastCommandAt?: string | null },
  ): boolean {
    const sets: string[] = [];
    const params: Array<string | null> = [];
    if (timestamps.lastMatchAt !== undefined) {
      sets.push('last_match_at = ?');
      params.push(timestamps.lastMatchAt);
    }
    if (timestamps.lastCommandAt !== undefined) {
      sets.push('last_command_at = ?');
      params.push(timestamps.lastCommandAt);
    }
    if (sets.length === 0) {
      return false;
    }
    sets.push('updated_at = ?');
    params.push(this.nowIso(), channelId);
    const result = this.db
      .prepare(`UPDATE channels SET ${sets.join(', ')} WHERE channel_id = ?`)
      .run(...params);
    return Number(result.changes) > 0;
  }

  setHibernated(channelId: string, hibernatedAt: string | null): boolean {
    const result = this.db
      .prepare('UPDATE channels SET hibernated_at = ?, updated_at = ? WHERE channel_id = ?')
      .run(hibernatedAt, this.nowIso(), channelId);
    return Number(result.changes) > 0;
  }

  listByGuildId(guildId: string): DynamicChannelRecord[] {
    const rows = this.db
      .prepare(
        `SELECT ${SELECT_CHANNEL_COLUMNS}
         FROM channels
         WHERE guild_id = ?
         ORDER BY created_at ASC, channel_id ASC`,
      )
      .all(guildId) as unknown as RawChannelRow[];
    return rows.map((row) => this.mapRow(row));
  }

  listUsingSharedKey(sharedKeyId: string): DynamicChannelRecord[] {
    const rows = this.db
      .prepare(
        `SELECT ${SELECT_CHANNEL_COLUMNS}
         FROM channels
         WHERE use_shared_pubg_pool = 1 AND shared_pubg_key_id = ?
         ORDER BY created_at ASC, channel_id ASC`,
      )
      .all(sharedKeyId) as unknown as RawChannelRow[];
    return rows.map((row) => this.mapRow(row));
  }

  reassignSharedKey(fromKeyId: string, toKeyId: string | null): number {
    const result = this.db
      .prepare(
        `UPDATE channels
         SET shared_pubg_key_id = ?, updated_at = ?
         WHERE use_shared_pubg_pool = 1 AND shared_pubg_key_id = ?`,
      )
      .run(toKeyId, this.nowIso(), fromKeyId);
    return Number(result.changes);
  }

  listByInviteCode(code: string): DynamicChannelRecord[] {
    const normalized = code.trim().toUpperCase();
    if (!normalized) {
      return [];
    }
    const rows = this.db
      .prepare(
        `SELECT ${SELECT_CHANNEL_COLUMNS}
         FROM channels
         WHERE UPPER(invite_code_used) = ?
         ORDER BY created_at ASC, channel_id ASC`,
      )
      .all(normalized) as unknown as RawChannelRow[];
    return rows.map((row) => this.mapRow(row));
  }

  deleteChannel(channelId: string, options?: { purgeData?: boolean }): boolean {
    const purgeData = options?.purgeData ?? true;
    return withTransaction(this.db, () => {
      // Always overwrite encrypted secrets to NULL before deleting the row, regardless of purgeData.
      this.db
        .prepare(
          'UPDATE channels SET pubg_api_key_enc = NULL, llm_api_key_enc = NULL WHERE channel_id = ?',
        )
        .run(channelId);
      const result = this.db.prepare('DELETE FROM channels WHERE channel_id = ?').run(channelId);
      if (purgeData) {
        for (const table of CHANNEL_BUSINESS_TABLES) {
          this.deleteChannelRowsBatched(table, channelId);
        }
      }
      return Number(result.changes) > 0;
    });
  }

  private deleteChannelRowsBatched(
    table: (typeof CHANNEL_BUSINESS_TABLES)[number],
    channelId: string,
  ): void {
    const stmt = this.db.prepare(
      `DELETE FROM ${table}
       WHERE rowid IN (
         SELECT rowid FROM ${table} WHERE channel_id = ? LIMIT ?
       )`,
    );
    while (true) {
      const res = stmt.run(channelId, CHANNEL_DELETE_BATCH_SIZE);
      if (Number(res.changes) < CHANNEL_DELETE_BATCH_SIZE) {
        break;
      }
    }
  }

  private getRawRow(channelId: string): RawChannelRow | undefined {
    return this.db
      .prepare(`SELECT ${SELECT_CHANNEL_COLUMNS} FROM channels WHERE channel_id = ?`)
      .get(channelId) as unknown as RawChannelRow | undefined;
  }

  private validateAdminListForOwner(
    channelId: string,
    ownerKookId: string,
    adminIds: readonly string[],
  ): string[] {
    const normalized = normalizeAdminIds(adminIds);
    if (normalized.length === 0) {
      throw new Error(`adminKookIds for channel "${channelId}" must not be empty`);
    }
    if (!normalized.includes(ownerKookId)) {
      throw new Error(
        `Cannot remove ownerKookId "${ownerKookId}" from adminKookIds for channel "${channelId}"`,
      );
    }
    return normalized;
  }

  private encryptSecretForWrite(
    channelId: string,
    fieldName: string,
    plaintext: string | null | undefined,
    useDefault: boolean,
    secretLabel: string,
    defaultFlagLabel: string,
  ): string | null {
    if (plaintext === undefined || plaintext === null) {
      return null;
    }
    if (useDefault) {
      throw new Error(`Cannot specify ${secretLabel} when ${defaultFlagLabel} is true`);
    }
    if (plaintext.length === 0) {
      throw new Error(`${secretLabel} must be a non-empty string or null`);
    }
    if (!this.secretBox) {
      throw new Error(
        `CONFIG_MASTER_KEY is required to encrypt ${secretLabel} for dynamic channel "${channelId}"`,
      );
    }
    return this.secretBox.encrypt(plaintext, buildSecretAad(channelId, fieldName));
  }

  private resolveUpdatedSecret(
    channelId: string,
    fieldName: string,
    existingEnc: string | null,
    patchPlaintext: string | null | undefined,
    patchUseDefault: boolean | undefined,
    nextUseDefault: boolean,
    secretLabel: string,
    defaultFlagLabel: string,
  ): string | null {
    if (patchPlaintext !== undefined) {
      return this.encryptSecretForWrite(
        channelId,
        fieldName,
        patchPlaintext,
        nextUseDefault,
        secretLabel,
        defaultFlagLabel,
      );
    }
    if (patchUseDefault === true) {
      return null;
    }
    return existingEnc;
  }

  private decryptSecret(channelId: string, fieldName: string, ciphertext: string | null): string | null {
    if (ciphertext === null) {
      return null;
    }
    if (!this.secretBox) {
      throw new Error(
        `CONFIG_MASTER_KEY is required to decrypt ${fieldName} for dynamic channel "${channelId}"`,
      );
    }
    return this.secretBox.decrypt(ciphertext, buildSecretAad(channelId, fieldName));
  }

  private mapRow(row: RawChannelRow): DynamicChannelRecord {
    const pubgApiKey = this.decryptSecret(
      row.channel_id,
      PUBG_API_KEY_FIELD,
      row.pubg_api_key_enc,
    );
    const llmApiKey = this.decryptSecret(row.channel_id, LLM_API_KEY_FIELD, row.llm_api_key_enc);
    const pollSchedule =
      row.poll_schedule_json === null
        ? null
        : parsePollScheduleJson(
            row.poll_schedule_json,
            `channels[${row.channel_id}].poll_schedule_json`,
          );

    return {
      channelId: row.channel_id,
      guildId: row.guild_id,
      channelName: row.channel_name,
      source: 'dynamic',
      enabled: row.enabled === 1,
      interactionMode: row.interaction_mode,
      pubgPlatform: row.pubg_platform,
      useDefaultPubgKey: row.use_default_pubg_key === 1,
      pubgApiKey,
      pubgRateLimitRpm: row.pubg_rate_limit_rpm,
      pubgHttpProxy: row.pubg_http_proxy,
      pollIntervalSec: row.poll_interval_sec,
      pollSchedule,
      pollScheduleRawJson: row.poll_schedule_json,
      pollActiveIdleMinutes: row.poll_active_idle_minutes,
      maxMatchAgeMinutes: row.max_match_age_minutes,
      includeIbr: row.include_ibr === 1,
      includeArcade: row.include_arcade === 1,
      includeCustom: row.include_custom === 1,
      dailySummaryEnabled: row.daily_summary_enabled === 1,
      monthlySummaryEnabled: row.monthly_summary_enabled === 1,
      timezone: row.timezone,
      adviceMode: row.advice_mode,
      useDefaultLlm: row.use_default_llm === 1,
      llmBaseUrl: row.llm_base_url,
      llmApiKey,
      llmModel: row.llm_model,
      llmScope: row.llm_scope,
      llmStyle: row.llm_style,
      llmExtraPrompt: row.llm_extra_prompt,
      llmTimeoutMs: row.llm_timeout_ms,
      llmMaxRetries: row.llm_max_retries,
      adminKookIds: parseAdminIdsJson(row.admin_kook_ids_json, row.channel_id),
      ownerKookId: row.owner_kook_id,
      inviteCodeUsed: row.invite_code_used,
      tier: row.tier,
      sizeTier: row.size_tier,
      maxAutoWatch: Number(row.max_auto_watch),
      useSharedPubgPool: row.use_shared_pubg_pool === 1,
      sharedPubgKeyId: row.shared_pubg_key_id,
      allowPrivateLlmUrl: row.allow_private_llm_url === 1,
      dailyMsgCap: Number(row.daily_msg_cap),
      hibernatedAt: row.hibernated_at,
      lastMatchAt: row.last_match_at,
      lastCommandAt: row.last_command_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
