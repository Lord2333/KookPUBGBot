import type { DatabaseSync } from 'node:sqlite';
import type { ChannelTier } from './channel-store.js';

export type JoinPolicy = 'open' | 'token_only' | 'closed';
export type OnboardingInviteMode = 'auto_dm_code' | 'manual_group_guide' | 'silent';

export const SYSTEM_SETTING_KEYS = {
  maintenanceMode: 'maintenance_mode',
  maintenanceNotice: 'maintenance_notice',
  sharedPoolPaused: 'shared_pool_paused',
  joinPolicy: 'join_policy',
  onboardingInviteMode: 'onboarding_invite_mode',
  inviteCodeRequired: 'invite_code_required',
  autoDmInvite: 'auto_dm_invite',
  manualGuideTemplate: 'manual_guide_template',
  limits: 'limits',
} as const;

export interface AutoDmInviteSettings {
  defaultTier: ChannelTier;
  expireHours: number;
  maxPerOwner30d: number;
  dailyGlobalCap: number;
  bindToGuild: boolean;
}

export interface ManualGuideTemplateSettings {
  groupInviteUrl: string;
  messageTemplate: string;
}

export interface SystemLimitsSettings {
  maxActiveChannels: number;
  sharedChannelDailyMsgCap: number;
  byokChannelDailyMsgCap: number;
  zombieUnconfiguredGuildDays: number;
  idleHibernateDays: number;
}

export interface DynamicSystemSettings {
  maintenanceMode: boolean;
  maintenanceNotice: string;
  sharedPoolPaused: boolean;
  joinPolicy: JoinPolicy;
  onboardingInviteMode: OnboardingInviteMode;
  inviteCodeRequired: boolean;
  autoDmInvite: AutoDmInviteSettings;
  manualGuideTemplate: ManualGuideTemplateSettings;
  limits: SystemLimitsSettings;
}

export type DynamicSystemSettingsEnvDefaults = Partial<{
  maintenanceMode: boolean;
  maintenanceNotice: string;
  sharedPoolPaused: boolean;
  joinPolicy: JoinPolicy;
  onboardingInviteMode: OnboardingInviteMode;
  inviteCodeRequired: boolean;
  autoDmInvite: Partial<AutoDmInviteSettings>;
  manualGuideTemplate: Partial<ManualGuideTemplateSettings>;
  limits: Partial<SystemLimitsSettings>;
}>;

export const DEFAULT_DYNAMIC_SYSTEM_SETTINGS: Readonly<DynamicSystemSettings> = {
  maintenanceMode: false,
  maintenanceNotice: '',
  sharedPoolPaused: false,
  joinPolicy: 'open',
  onboardingInviteMode: 'auto_dm_code',
  inviteCodeRequired: true,
  autoDmInvite: {
    defaultTier: 'shared_trial',
    expireHours: 72,
    maxPerOwner30d: 1,
    dailyGlobalCap: 50,
    bindToGuild: true,
  },
  manualGuideTemplate: {
    groupInviteUrl: '',
    messageTemplate: '请加入交流群 {{groupInviteUrl}}，发送服务器 ID {{guildId}} 获取邀请码。',
  },
  limits: {
    maxActiveChannels: 150,
    sharedChannelDailyMsgCap: 150,
    byokChannelDailyMsgCap: 400,
    zombieUnconfiguredGuildDays: 7,
    idleHibernateDays: 30,
  },
};

const FORBIDDEN_HOST_ONLY_KEYS = new Set([
  'retentionPolicy',
  'retention_policy',
  'matchCacheRetentionDays',
  'match_cache_retention_days',
  'processedMatchRetentionDays',
  'processed_match_retention_days',
  'dailyStatsRetentionMonths',
  'daily_stats_retention_months',
  'dataCleanupHour',
  'data_cleanup_hour',
  'deploymentProfile',
  'deployment_profile',
  'kookBotToken',
  'kook_bot_token',
  'configMasterKey',
  'config_master_key',
  'adminApi',
  'admin_api',
]);

export class ForbiddenSystemSettingError extends Error {
  readonly key: string;

  constructor(key: string) {
    super(`Setting "${key}" is host-only (.env / CLI) and cannot be stored in system_settings`);
    this.name = 'ForbiddenSystemSettingError';
    this.key = key;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Dynamic runtime settings store (`system_settings`).
 * `.env` values act strictly as defaults until a key is written to DB;
 * host-only retention policy and credentials are rejected unconditionally.
 */
export class SystemSettingsStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly nowIso: () => string = () => new Date().toISOString(),
  ) {}

  get<T>(key: string): T | null {
    const row = this.db
      .prepare('SELECT value_json FROM system_settings WHERE key = ?')
      .get(key) as { value_json: string } | undefined;
    if (!row) {
      return null;
    }
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return null;
    }
  }

  set(key: string, value: unknown, updatedBy: string): void {
    const normalizedKey = key.trim();
    if (!normalizedKey) {
      throw new Error('system_settings key must be a non-empty string');
    }
    if (FORBIDDEN_HOST_ONLY_KEYS.has(normalizedKey)) {
      throw new ForbiddenSystemSettingError(normalizedKey);
    }
    const actor = updatedBy.trim();
    if (!actor) {
      throw new Error('updatedBy must be a non-empty string');
    }
    const valueJson = JSON.stringify(value);
    if (valueJson === undefined) {
      throw new Error(`Value for system_settings key "${normalizedKey}" is not JSON-serializable`);
    }

    this.db
      .prepare(
        `INSERT INTO system_settings (key, value_json, updated_at, updated_by)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`,
      )
      .run(normalizedKey, valueJson, this.nowIso(), actor);
  }

  getAll(): Record<string, unknown> {
    const rows = this.db
      .prepare('SELECT key, value_json FROM system_settings ORDER BY key ASC')
      .all() as Array<{ key: string; value_json: string }>;
    const result: Record<string, unknown> = {};
    for (const row of rows) {
      if (FORBIDDEN_HOST_ONLY_KEYS.has(row.key)) {
        continue;
      }
      try {
        result[row.key] = JSON.parse(row.value_json);
      } catch {
        // Ignore corrupted JSON row
      }
    }
    return result;
  }

  getMergedSettings(envDefaults: DynamicSystemSettingsEnvDefaults = {}): DynamicSystemSettings {
    const dbValues = this.getAll();

    const pickScalar = <T>(
      key: string,
      envVal: T | undefined,
      fallback: T,
    ): T => {
      if (Object.prototype.hasOwnProperty.call(dbValues, key) && dbValues[key] !== undefined) {
        return dbValues[key] as T;
      }
      if (envVal !== undefined) {
        return envVal;
      }
      return fallback;
    };

    const mergeObject = <T extends object>(
      key: string,
      envVal: Partial<T> | undefined,
      fallback: T,
    ): T => {
      const dbObj = dbValues[key];
      const base: T = { ...fallback, ...(envVal ?? {}) };
      if (isPlainObject(dbObj)) {
        return { ...base, ...(dbObj as Partial<T>) };
      }
      return base;
    };

    return {
      maintenanceMode: pickScalar(
        SYSTEM_SETTING_KEYS.maintenanceMode,
        envDefaults.maintenanceMode,
        DEFAULT_DYNAMIC_SYSTEM_SETTINGS.maintenanceMode,
      ),
      maintenanceNotice: pickScalar(
        SYSTEM_SETTING_KEYS.maintenanceNotice,
        envDefaults.maintenanceNotice,
        DEFAULT_DYNAMIC_SYSTEM_SETTINGS.maintenanceNotice,
      ),
      sharedPoolPaused: pickScalar(
        SYSTEM_SETTING_KEYS.sharedPoolPaused,
        envDefaults.sharedPoolPaused,
        DEFAULT_DYNAMIC_SYSTEM_SETTINGS.sharedPoolPaused,
      ),
      joinPolicy: pickScalar(
        SYSTEM_SETTING_KEYS.joinPolicy,
        envDefaults.joinPolicy,
        DEFAULT_DYNAMIC_SYSTEM_SETTINGS.joinPolicy,
      ),
      onboardingInviteMode: pickScalar(
        SYSTEM_SETTING_KEYS.onboardingInviteMode,
        envDefaults.onboardingInviteMode,
        DEFAULT_DYNAMIC_SYSTEM_SETTINGS.onboardingInviteMode,
      ),
      inviteCodeRequired: pickScalar(
        SYSTEM_SETTING_KEYS.inviteCodeRequired,
        envDefaults.inviteCodeRequired,
        DEFAULT_DYNAMIC_SYSTEM_SETTINGS.inviteCodeRequired,
      ),
      autoDmInvite: mergeObject(
        SYSTEM_SETTING_KEYS.autoDmInvite,
        envDefaults.autoDmInvite,
        DEFAULT_DYNAMIC_SYSTEM_SETTINGS.autoDmInvite,
      ),
      manualGuideTemplate: mergeObject(
        SYSTEM_SETTING_KEYS.manualGuideTemplate,
        envDefaults.manualGuideTemplate,
        DEFAULT_DYNAMIC_SYSTEM_SETTINGS.manualGuideTemplate,
      ),
      limits: mergeObject(
        SYSTEM_SETTING_KEYS.limits,
        envDefaults.limits,
        DEFAULT_DYNAMIC_SYSTEM_SETTINGS.limits,
      ),
    };
  }
}
