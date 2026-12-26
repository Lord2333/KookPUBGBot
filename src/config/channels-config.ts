import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import {
  parsePollScheduleJson,
  type PollScheduleEntry,
} from '../pipeline/poll-schedule.js';
import {
  ADVICE_MODES,
  DEFAULT_MONTHLY_SUMMARY_ENABLED,
  DEFAULT_RETENTION_CONFIG,
  INTERACTION_MODES,
  LLM_SCOPES,
  LLM_STYLES,
  PUBG_PLATFORMS,
  checkMaxMatchAgeAgainstRetention,
  redactProxyUrl,
  resolveLegacyPrimaryChannelId,
  trimToUndefined,
  validateProxyUrl,
  validateTimezone,
  type AdviceMode,
  type AppConfig,
  type InteractionMode,
  type LlmConfig,
  type LlmScope,
  type LlmStyle,
  type PubgPlatform,
  type SeedPlayerInput,
} from './env.js';

export const DEFAULT_SMART_POLL_SCHEDULE: readonly PollScheduleEntry[] = Object.freeze([
  Object.freeze({ cron: '0 1 * * *', intervalSec: 3600 }),
  Object.freeze({ cron: '0 8 * * *', intervalSec: 1800 }),
  Object.freeze({ cron: '30 13 * * 1-5', intervalSec: 1800 }),
  Object.freeze({ cron: '30 13 * * 0,6', intervalSec: 600 }),
  Object.freeze({ cron: '0 18 * * *', intervalSec: 300 }),
]);

export type ChannelSource = 'file' | 'legacy_env' | 'dynamic';

export const CHANNEL_TIERS = ['shared_trial', 'byok_standard', 'vip'] as const;
export type ChannelTier = (typeof CHANNEL_TIERS)[number];

export const CHANNEL_SIZE_TIERS = ['small', 'large'] as const;
export type ChannelSizeTier = (typeof CHANNEL_SIZE_TIERS)[number];

export const DEFAULT_CHANNEL_TIER: ChannelTier = 'byok_standard';
export const DEFAULT_CHANNEL_SIZE_TIER: ChannelSizeTier = 'small';
export const DEFAULT_DAILY_MSG_CAP = 400;

export function defaultMaxAutoWatchForTier(tier: ChannelTier): number {
  switch (tier) {
    case 'shared_trial':
      return 10;
    case 'vip':
      return 30;
    case 'byok_standard':
    default:
      return 20;
  }
}

export interface ChannelLlmConfig extends LlmConfig {
  allowPrivateUrl: boolean;
}

export interface ChannelConfig {
  channelId: string;
  guildId?: string;
  name?: string;
  source: ChannelSource;
  legacyPrimary?: boolean;
  enabled: boolean;
  interactionMode: InteractionMode;
  pubgPlatform: PubgPlatform;
  pubgApiKey: string;
  pubgRateLimitRpm: number;
  pubgHttpProxy?: string;
  adminKookIds: string[];
  pollIntervalSec: number;
  pollSchedule: PollScheduleEntry[];
  pollActiveIdleMinutes: number;
  maxMatchAgeMinutes: number;
  includeIbr: boolean;
  includeArcade: boolean;
  includeCustom: boolean;
  dailySummaryEnabled: boolean;
  // Optional on ChannelConfig for backwards compatibility with unmigrated callers; always populated by loadFileChannelsConfig.
  monthlySummaryEnabled?: boolean;
  tier?: ChannelTier;
  sizeTier?: ChannelSizeTier;
  maxAutoWatch?: number;
  useSharedPubgPool?: boolean;
  sharedPubgKeyId?: string | null;
  dailyMsgCap?: number;
  timezone: string;
  adviceMode: AdviceMode;
  llm?: ChannelLlmConfig;
  seedPlayers: SeedPlayerInput[];
}

export type LoadedChannelConfig = ChannelConfig & {
  monthlySummaryEnabled: boolean;
  tier: ChannelTier;
  sizeTier: ChannelSizeTier;
  maxAutoWatch: number;
  useSharedPubgPool: boolean;
  sharedPubgKeyId: string | null;
  dailyMsgCap: number;
};

export interface ChannelFileLlmInput {
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  scope?: LlmScope;
  style?: LlmStyle;
  extraPrompt?: string;
  timeoutMs?: number;
  maxRetries?: number;
  httpProxy?: string;
  allowPrivateLlmUrl?: boolean;
}

export interface ChannelFileDefaultsInput {
  pubgPlatform?: PubgPlatform;
  interactionMode?: InteractionMode;
  pubgApiKey?: string;
  pubgRateLimitRpm?: number;
  pubgHttpProxy?: string;
  adminKookIds?: string[];
  pollIntervalSec?: number;
  pollSchedule?: Record<string, string | number>;
  pollActiveIdleMinutes?: number;
  maxMatchAgeMinutes?: number;
  includeIbr?: boolean;
  includeArcade?: boolean;
  includeCustom?: boolean;
  dailySummaryEnabled?: boolean;
  monthlySummaryEnabled?: boolean;
  tier?: ChannelTier;
  sizeTier?: ChannelSizeTier;
  maxAutoWatch?: number;
  useSharedPubgPool?: boolean;
  sharedPubgKeyId?: string | null;
  dailyMsgCap?: number;
  timezone?: string;
  adviceMode?: AdviceMode;
  llm?: ChannelFileLlmInput;
  allowPrivateLlmUrl?: boolean;
}

export interface ChannelFileEntryInput extends ChannelFileDefaultsInput {
  channelId: string;
  guildId?: string;
  name?: string;
  legacyPrimary?: boolean;
  enabled?: boolean;
  seedPlayers?: SeedPlayerInput[];
}

export interface ChannelsFileConfig {
  version: 1;
  defaults?: ChannelFileDefaultsInput;
  channels: ChannelFileEntryInput[];
}

export interface ChannelDefaultsConfig {
  pubgPlatform: PubgPlatform;
  interactionMode: InteractionMode;
  pubgApiKey?: string;
  pubgRateLimitRpm: number;
  pubgHttpProxy?: string;
  adminKookIds: string[];
  pollIntervalSec: number;
  pollSchedule: PollScheduleEntry[];
  pollActiveIdleMinutes: number;
  maxMatchAgeMinutes: number;
  includeIbr: boolean;
  includeArcade: boolean;
  includeCustom: boolean;
  dailySummaryEnabled: boolean;
  // Optional on ChannelDefaultsConfig for backwards compatibility; always populated by loadFileChannelsConfig.
  monthlySummaryEnabled?: boolean;
  tier?: ChannelTier;
  sizeTier?: ChannelSizeTier;
  maxAutoWatch?: number;
  useSharedPubgPool?: boolean;
  sharedPubgKeyId?: string | null;
  dailyMsgCap?: number;
  timezone: string;
  adviceMode: AdviceMode;
  llm?: Partial<ChannelLlmConfig>;
  allowPrivateLlmUrl: boolean;
}

export type LoadedChannelDefaultsConfig = ChannelDefaultsConfig & {
  monthlySummaryEnabled: boolean;
  tier: ChannelTier;
  sizeTier: ChannelSizeTier;
  maxAutoWatch: number;
  useSharedPubgPool: boolean;
  sharedPubgKeyId: string | null;
  dailyMsgCap: number;
};

export interface LoadedChannelsResult {
  channels: LoadedChannelConfig[];
  defaults: LoadedChannelDefaultsConfig;
  warnings: string[];
  fileExists: boolean;
  filePath: string;
  legacyPrimaryChannelId?: string;
}

const ENV_PLACEHOLDER_PREFIX = 'env:';
const ENV_PLACEHOLDER_RE = /^env:([A-Z_][A-Z0-9_]*)$/;

const nonEmptyTrimmedString = z.string().trim().min(1, 'must be a non-empty string');

const seedPlayerObjectSchema = z
  .object({
    pubgName: nonEmptyTrimmedString,
    displayName: z
      .string()
      .trim()
      .optional()
      .transform((v) => (v && v.length > 0 ? v : undefined)),
    platform: z.enum(PUBG_PLATFORMS).optional(),
  })
  .strict();

const seedPlayerItemSchema = z.union([
  nonEmptyTrimmedString.transform((pubgName): SeedPlayerInput => ({ pubgName })),
  seedPlayerObjectSchema.transform((obj): SeedPlayerInput => {
    const out: SeedPlayerInput = { pubgName: obj.pubgName };
    if (obj.displayName !== undefined) {
      out.displayName = obj.displayName;
    }
    if (obj.platform !== undefined) {
      out.platform = obj.platform;
    }
    return out;
  }),
]);

const pollScheduleObjectSchema = z.record(z.string(), z.union([z.string(), z.number()]));

const llmFileSchema = z
  .object({
    baseUrl: nonEmptyTrimmedString.optional(),
    apiKey: nonEmptyTrimmedString.optional(),
    model: nonEmptyTrimmedString.optional(),
    scope: z.enum(LLM_SCOPES).optional(),
    style: z.enum(LLM_STYLES).optional(),
    extraPrompt: z.string().optional(),
    timeoutMs: z.number().int().min(3000).max(60000).optional(),
    maxRetries: z.number().int().min(0).max(2).optional(),
    httpProxy: nonEmptyTrimmedString.optional(),
    allowPrivateLlmUrl: z.boolean().optional(),
  })
  .strict();

const defaultsFileFieldsShape = {
  pubgPlatform: z.enum(PUBG_PLATFORMS).optional(),
  interactionMode: z.enum(INTERACTION_MODES).optional(),
  pubgApiKey: nonEmptyTrimmedString.optional(),
  pubgRateLimitRpm: z.number().int().min(1).max(1000).optional(),
  pubgHttpProxy: nonEmptyTrimmedString.optional(),
  adminKookIds: z.array(nonEmptyTrimmedString).optional(),
  pollIntervalSec: z.number().int().min(1).optional(),
  pollSchedule: pollScheduleObjectSchema.optional(),
  pollActiveIdleMinutes: z.number().int().min(1).optional(),
  maxMatchAgeMinutes: z.number().int().min(1).optional(),
  includeIbr: z.boolean().optional(),
  includeArcade: z.boolean().optional(),
  includeCustom: z.boolean().optional(),
  dailySummaryEnabled: z.boolean().optional(),
  monthlySummaryEnabled: z.boolean().optional(),
  tier: z.enum(CHANNEL_TIERS).optional(),
  sizeTier: z.enum(CHANNEL_SIZE_TIERS).optional(),
  maxAutoWatch: z.number().int().min(1).max(100).optional(),
  useSharedPubgPool: z.boolean().optional(),
  sharedPubgKeyId: nonEmptyTrimmedString.nullable().optional(),
  dailyMsgCap: z.number().int().min(10).max(5000).optional(),
  timezone: nonEmptyTrimmedString.optional(),
  adviceMode: z.enum(ADVICE_MODES).optional(),
  llm: llmFileSchema.optional(),
  allowPrivateLlmUrl: z.boolean().optional(),
};

const defaultsFileSchema = z.object(defaultsFileFieldsShape).strict();

const channelEntryFileSchema = z
  .object({
    ...defaultsFileFieldsShape,
    channelId: nonEmptyTrimmedString,
    guildId: nonEmptyTrimmedString.optional(),
    name: nonEmptyTrimmedString.optional(),
    legacyPrimary: z.boolean().optional(),
    enabled: z.boolean().optional(),
    seedPlayers: z.array(seedPlayerItemSchema).optional(),
  })
  .strict();

const channelsFileSchema = z
  .object({
    version: z.literal(1),
    defaults: defaultsFileSchema.optional(),
    channels: z.array(channelEntryFileSchema),
  })
  .strict();

function isEnvPlaceholder(value: string): boolean {
  return value.trim().startsWith(ENV_PLACEHOLDER_PREFIX);
}

/**
 * Resolves `env:VAR_NAME` placeholders against the provided env map without
 * echoing unrelated environment variables or secret values.
 */
export function resolveEnvPlaceholder(
  value: string,
  env: NodeJS.ProcessEnv = process.env,
  fieldLabel = 'value',
): string {
  const trimmed = value.trim();
  if (!trimmed.startsWith(ENV_PLACEHOLDER_PREFIX)) {
    return trimmed;
  }

  const match = ENV_PLACEHOLDER_RE.exec(trimmed);
  if (!match) {
    throw new Error(
      `Invalid configuration: ${fieldLabel} has invalid env placeholder syntax (expected "env:VAR_NAME")`,
    );
  }

  const varName = match[1]!;
  const resolved = trimToUndefined(env[varName]);
  if (resolved === undefined) {
    throw new Error(
      `Invalid configuration: ${fieldLabel} references environment variable "${varName}", which is missing or empty`,
    );
  }
  return resolved;
}

function dedupeIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const id = raw.trim();
    if (id.length > 0 && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function clonePollSchedule(entries: readonly PollScheduleEntry[]): PollScheduleEntry[] {
  return entries.map((entry) => ({ cron: entry.cron, intervalSec: entry.intervalSec }));
}

function parsePollScheduleObject(
  obj: Record<string, string | number>,
  sourceLabel: string,
): PollScheduleEntry[] {
  return parsePollScheduleJson(JSON.stringify(obj), sourceLabel);
}

function resolveOptionalSecretField(
  raw: string | undefined,
  env: NodeJS.ProcessEnv,
  fieldLabel: string,
): { value?: string; isPlaintext: boolean } {
  if (raw === undefined) {
    return { isPlaintext: false };
  }
  const isPlaintext = !isEnvPlaceholder(raw);
  return {
    value: resolveEnvPlaceholder(raw, env, fieldLabel),
    isPlaintext,
  };
}

function validateAndFormatProxy(proxyUrl: string | undefined, fieldLabel: string): string | undefined {
  if (proxyUrl === undefined) {
    return undefined;
  }
  if (!validateProxyUrl(proxyUrl)) {
    throw new Error(
      `Invalid configuration: ${fieldLabel} is an invalid proxy URL "${redactProxyUrl(proxyUrl)}"`,
    );
  }
  return proxyUrl;
}

function buildDefaultsFromEnv(
  config: AppConfig,
  allowPrivateLlmUrl: boolean,
): LoadedChannelDefaultsConfig {
  const llmDefaults: Partial<ChannelLlmConfig> | undefined = config.llm
    ? {
        ...config.llm,
        allowPrivateUrl: allowPrivateLlmUrl,
      }
    : undefined;

  return {
    pubgPlatform: config.pubgPlatform,
    interactionMode: config.interactionMode,
    ...(config.pubgApiKey !== undefined ? { pubgApiKey: config.pubgApiKey } : {}),
    pubgRateLimitRpm: 10,
    ...(config.pubgHttpProxy !== undefined ? { pubgHttpProxy: config.pubgHttpProxy } : {}),
    adminKookIds: [...config.adminKookIds],
    pollIntervalSec: config.pollIntervalSec,
    pollSchedule: clonePollSchedule(config.pollSchedule),
    pollActiveIdleMinutes: config.pollActiveIdleMinutes,
    maxMatchAgeMinutes: config.maxMatchAgeMinutes,
    includeIbr: config.includeIbr,
    includeArcade: config.includeArcade,
    includeCustom: config.includeCustom,
    dailySummaryEnabled: config.dailySummaryEnabled,
    monthlySummaryEnabled: config.monthlySummaryEnabled ?? DEFAULT_MONTHLY_SUMMARY_ENABLED,
    tier: DEFAULT_CHANNEL_TIER,
    sizeTier: DEFAULT_CHANNEL_SIZE_TIER,
    maxAutoWatch: defaultMaxAutoWatchForTier(DEFAULT_CHANNEL_TIER),
    useSharedPubgPool: false,
    sharedPubgKeyId: null,
    dailyMsgCap: DEFAULT_DAILY_MSG_CAP,
    timezone: config.timezone,
    adviceMode: config.adviceMode,
    ...(llmDefaults !== undefined ? { llm: llmDefaults } : {}),
    allowPrivateLlmUrl,
  };
}

function resolveChannelLlmConfig(
  entry: ChannelFileEntryInput,
  defaultsLlm: Partial<ChannelLlmConfig> | undefined,
  allowPrivateUrl: boolean,
  env: NodeJS.ProcessEnv,
  channelLabel: string,
): { llm: ChannelLlmConfig; hasPlaintextKey: boolean } {
  let hasPlaintextKey = false;
  const entryLlm = entry.llm;

  const baseUrl = entryLlm?.baseUrl ?? defaultsLlm?.baseUrl;
  const model = entryLlm?.model ?? defaultsLlm?.model;
  let apiKey: string | undefined;
  if (entryLlm?.apiKey !== undefined) {
    const resolved = resolveOptionalSecretField(entryLlm.apiKey, env, `${channelLabel}.llm.apiKey`);
    apiKey = resolved.value;
    hasPlaintextKey = resolved.isPlaintext;
  } else {
    apiKey = defaultsLlm?.apiKey;
  }

  let httpProxy: string | undefined;
  if (entryLlm?.httpProxy !== undefined) {
    const resolved = resolveOptionalSecretField(
      entryLlm.httpProxy,
      env,
      `${channelLabel}.llm.httpProxy`,
    );
    httpProxy = validateAndFormatProxy(resolved.value, `${channelLabel}.llm.httpProxy`);
  } else {
    httpProxy = defaultsLlm?.httpProxy;
  }

  const missing: string[] = [];
  if (!baseUrl) {
    missing.push('baseUrl');
  }
  if (!apiKey) {
    missing.push('apiKey');
  }
  if (!model) {
    missing.push('model');
  }
  if (missing.length > 0) {
    throw new Error(
      `Invalid configuration: ${channelLabel}.llm is missing required field(s) when adviceMode="llm": ${missing.join(', ')}`,
    );
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(baseUrl!);
  } catch {
    const safeUrl = redactProxyUrl(baseUrl!).split(/[?#]/)[0] ?? '';
    throw new Error(
      `Invalid configuration: ${channelLabel}.llm.baseUrl is invalid ("${safeUrl}")`,
    );
  }

  if (allowPrivateUrl) {
    if (
      (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') ||
      parsedUrl.hostname.length === 0
    ) {
      throw new Error(
        `Invalid configuration: ${channelLabel}.llm.baseUrl must use http:// or https:// with a non-empty hostname`,
      );
    }
  } else if (parsedUrl.protocol !== 'https:' || parsedUrl.hostname.length === 0) {
    throw new Error(
      `Invalid configuration: ${channelLabel}.llm.baseUrl must use https:// when allowPrivateLlmUrl is false`,
    );
  }

  const extraPromptRaw = entryLlm?.extraPrompt ?? defaultsLlm?.extraPrompt;
  const extraPrompt = trimToUndefined(extraPromptRaw);
  if (extraPrompt !== undefined && extraPrompt.length > 300) {
    throw new Error(
      `Invalid configuration: ${channelLabel}.llm.extraPrompt must be at most 300 characters (got ${extraPrompt.length})`,
    );
  }

  return {
    llm: {
      baseUrl: baseUrl!,
      apiKey: apiKey!,
      model: model!,
      scope: entryLlm?.scope ?? defaultsLlm?.scope ?? 'both',
      style: entryLlm?.style ?? defaultsLlm?.style ?? 'balanced',
      timeoutMs: entryLlm?.timeoutMs ?? defaultsLlm?.timeoutMs ?? 15000,
      maxRetries: entryLlm?.maxRetries ?? defaultsLlm?.maxRetries ?? 1,
      allowPrivateUrl,
      ...(extraPrompt !== undefined ? { extraPrompt } : {}),
      ...(httpProxy !== undefined ? { httpProxy } : {}),
    },
    hasPlaintextKey,
  };
}

export function loadFileChannelsConfig(
  config: AppConfig,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): LoadedChannelsResult {
  const resolvedPath = resolve(cwd, config.channelsFilePath);
  const warnings: string[] = [];

  if (!existsSync(resolvedPath)) {
    const legacyAllowPrivate = config.llmAllowPrivateUrl ?? true;
    const defaults = buildDefaultsFromEnv(config, legacyAllowPrivate);
    const channels: LoadedChannelConfig[] = [];
    const processedMatchDays =
      config.retention?.processedMatchDays ?? DEFAULT_RETENTION_CONFIG.processedMatchDays;

    if (config.kookChannelId !== undefined && config.pubgApiKey !== undefined) {
      const legacyLlm: ChannelLlmConfig | undefined = config.llm
        ? {
            ...config.llm,
            allowPrivateUrl: legacyAllowPrivate,
          }
        : undefined;

      channels.push({
        channelId: config.kookChannelId,
        source: 'legacy_env',
        legacyPrimary: true,
        enabled: true,
        interactionMode: config.interactionMode,
        pubgPlatform: config.pubgPlatform,
        pubgApiKey: config.pubgApiKey,
        pubgRateLimitRpm: 10,
        ...(config.pubgHttpProxy !== undefined ? { pubgHttpProxy: config.pubgHttpProxy } : {}),
        adminKookIds: [...config.adminKookIds],
        pollIntervalSec: config.pollIntervalSec,
        pollSchedule: clonePollSchedule(config.pollSchedule),
        pollActiveIdleMinutes: config.pollActiveIdleMinutes,
        maxMatchAgeMinutes: config.maxMatchAgeMinutes,
        includeIbr: config.includeIbr,
        includeArcade: config.includeArcade,
        includeCustom: config.includeCustom,
        dailySummaryEnabled: config.dailySummaryEnabled,
        monthlySummaryEnabled: defaults.monthlySummaryEnabled,
        tier: defaults.tier,
        sizeTier: defaults.sizeTier,
        maxAutoWatch: defaults.maxAutoWatch,
        useSharedPubgPool: defaults.useSharedPubgPool,
        sharedPubgKeyId: defaults.sharedPubgKeyId,
        dailyMsgCap: defaults.dailyMsgCap,
        timezone: config.timezone,
        adviceMode: config.adviceMode,
        ...(legacyLlm !== undefined ? { llm: legacyLlm } : {}),
        seedPlayers: config.seedPlayers.map((p) => ({ ...p })),
      });

      const retentionWarning = checkMaxMatchAgeAgainstRetention(
        config.maxMatchAgeMinutes,
        processedMatchDays,
        config.kookChannelId,
      );
      if (retentionWarning !== null) {
        warnings.push(retentionWarning);
      }
    }

    return {
      channels,
      defaults,
      warnings,
      fileExists: false,
      filePath: resolvedPath,
      legacyPrimaryChannelId: resolveLegacyPrimaryChannelId(config, channels),
    };
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(readFileSync(resolvedPath, 'utf8'));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Invalid configuration: channels file "${resolvedPath}" contains invalid JSON (${detail})`,
    );
  }

  const validated = channelsFileSchema.safeParse(parsedRaw);
  if (!validated.success) {
    const issues = validated.error.issues
      .map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`)
      .join('; ');
    throw new Error(
      `Invalid configuration: channels file "${resolvedPath}" schema validation failed (${issues})`,
    );
  }

  const fileData: ChannelsFileConfig = validated.data;
  const fileDefaults = fileData.defaults;
  let hasPlaintextSecret = false;

  const defaultAllowPrivateLlmUrl =
    fileDefaults?.llm?.allowPrivateLlmUrl ??
    fileDefaults?.allowPrivateLlmUrl ??
    config.llmAllowPrivateUrl ??
    false;

  const defaults = buildDefaultsFromEnv(config, defaultAllowPrivateLlmUrl);

  if (fileDefaults) {
    if (fileDefaults.pubgPlatform !== undefined) {
      defaults.pubgPlatform = fileDefaults.pubgPlatform;
    }
    if (fileDefaults.interactionMode !== undefined) {
      defaults.interactionMode = fileDefaults.interactionMode;
    }
    if (fileDefaults.pubgApiKey !== undefined) {
      const resolved = resolveOptionalSecretField(
        fileDefaults.pubgApiKey,
        env,
        'channels.defaults.pubgApiKey',
      );
      defaults.pubgApiKey = resolved.value;
      if (resolved.isPlaintext) {
        hasPlaintextSecret = true;
      }
    }
    if (fileDefaults.pubgRateLimitRpm !== undefined) {
      defaults.pubgRateLimitRpm = fileDefaults.pubgRateLimitRpm;
    }
    if (fileDefaults.pubgHttpProxy !== undefined) {
      const resolved = resolveOptionalSecretField(
        fileDefaults.pubgHttpProxy,
        env,
        'channels.defaults.pubgHttpProxy',
      );
      defaults.pubgHttpProxy = validateAndFormatProxy(
        resolved.value,
        'channels.defaults.pubgHttpProxy',
      );
    }
    if (fileDefaults.adminKookIds !== undefined) {
      defaults.adminKookIds = dedupeIds(fileDefaults.adminKookIds);
    }
    if (fileDefaults.pollIntervalSec !== undefined) {
      defaults.pollIntervalSec = fileDefaults.pollIntervalSec;
    }
    if (fileDefaults.pollSchedule !== undefined) {
      defaults.pollSchedule = parsePollScheduleObject(
        fileDefaults.pollSchedule,
        'channels.defaults.pollSchedule',
      );
    }
    if (fileDefaults.pollActiveIdleMinutes !== undefined) {
      defaults.pollActiveIdleMinutes = fileDefaults.pollActiveIdleMinutes;
    }
    if (fileDefaults.maxMatchAgeMinutes !== undefined) {
      defaults.maxMatchAgeMinutes = fileDefaults.maxMatchAgeMinutes;
    }
    if (fileDefaults.includeIbr !== undefined) {
      defaults.includeIbr = fileDefaults.includeIbr;
    }
    if (fileDefaults.includeArcade !== undefined) {
      defaults.includeArcade = fileDefaults.includeArcade;
    }
    if (fileDefaults.includeCustom !== undefined) {
      defaults.includeCustom = fileDefaults.includeCustom;
    }
    if (fileDefaults.dailySummaryEnabled !== undefined) {
      defaults.dailySummaryEnabled = fileDefaults.dailySummaryEnabled;
    }
    if (fileDefaults.monthlySummaryEnabled !== undefined) {
      defaults.monthlySummaryEnabled = fileDefaults.monthlySummaryEnabled;
    }
    if (fileDefaults.tier !== undefined) {
      defaults.tier = fileDefaults.tier;
      if (fileDefaults.maxAutoWatch === undefined) {
        defaults.maxAutoWatch = defaultMaxAutoWatchForTier(fileDefaults.tier);
      }
    }
    if (fileDefaults.sizeTier !== undefined) {
      defaults.sizeTier = fileDefaults.sizeTier;
    }
    if (fileDefaults.maxAutoWatch !== undefined) {
      defaults.maxAutoWatch = fileDefaults.maxAutoWatch;
    }
    if (fileDefaults.useSharedPubgPool !== undefined) {
      defaults.useSharedPubgPool = fileDefaults.useSharedPubgPool;
    }
    if (fileDefaults.sharedPubgKeyId !== undefined) {
      defaults.sharedPubgKeyId = fileDefaults.sharedPubgKeyId;
    }
    if (fileDefaults.dailyMsgCap !== undefined) {
      defaults.dailyMsgCap = fileDefaults.dailyMsgCap;
    }
    if (fileDefaults.timezone !== undefined) {
      if (!validateTimezone(fileDefaults.timezone)) {
        throw new Error(
          `Invalid configuration: channels.defaults.timezone is invalid ("${fileDefaults.timezone}")`,
        );
      }
      defaults.timezone = fileDefaults.timezone;
    }
    if (fileDefaults.adviceMode !== undefined) {
      defaults.adviceMode = fileDefaults.adviceMode;
    }
    if (fileDefaults.llm !== undefined) {
      const mergedLlm: Partial<ChannelLlmConfig> = {
        ...(defaults.llm ?? {}),
        allowPrivateUrl: defaultAllowPrivateLlmUrl,
      };
      if (fileDefaults.llm.baseUrl !== undefined) {
        mergedLlm.baseUrl = fileDefaults.llm.baseUrl;
      }
      if (fileDefaults.llm.apiKey !== undefined) {
        const resolved = resolveOptionalSecretField(
          fileDefaults.llm.apiKey,
          env,
          'channels.defaults.llm.apiKey',
        );
        mergedLlm.apiKey = resolved.value;
        if (resolved.isPlaintext) {
          hasPlaintextSecret = true;
        }
      }
      if (fileDefaults.llm.model !== undefined) {
        mergedLlm.model = fileDefaults.llm.model;
      }
      if (fileDefaults.llm.scope !== undefined) {
        mergedLlm.scope = fileDefaults.llm.scope;
      }
      if (fileDefaults.llm.style !== undefined) {
        mergedLlm.style = fileDefaults.llm.style;
      }
      if (fileDefaults.llm.extraPrompt !== undefined) {
        const extraPrompt = trimToUndefined(fileDefaults.llm.extraPrompt);
        if (extraPrompt !== undefined && extraPrompt.length > 300) {
          throw new Error(
            `Invalid configuration: channels.defaults.llm.extraPrompt must be at most 300 characters (got ${extraPrompt.length})`,
          );
        }
        if (extraPrompt !== undefined) {
          mergedLlm.extraPrompt = extraPrompt;
        }
      }
      if (fileDefaults.llm.timeoutMs !== undefined) {
        mergedLlm.timeoutMs = fileDefaults.llm.timeoutMs;
      }
      if (fileDefaults.llm.maxRetries !== undefined) {
        mergedLlm.maxRetries = fileDefaults.llm.maxRetries;
      }
      if (fileDefaults.llm.httpProxy !== undefined) {
        const resolved = resolveOptionalSecretField(
          fileDefaults.llm.httpProxy,
          env,
          'channels.defaults.llm.httpProxy',
        );
        mergedLlm.httpProxy = validateAndFormatProxy(
          resolved.value,
          'channels.defaults.llm.httpProxy',
        );
      }
      defaults.llm = mergedLlm;
    }
  }

  const seenChannelIds = new Set<string>();
  let legacyPrimaryCount = 0;
  const channels: LoadedChannelConfig[] = [];
  const processedMatchDays =
    config.retention?.processedMatchDays ?? DEFAULT_RETENTION_CONFIG.processedMatchDays;

  for (let i = 0; i < fileData.channels.length; i += 1) {
    const entry = fileData.channels[i]!;
    const label = `channels[${i}] (${entry.channelId})`;

    if (seenChannelIds.has(entry.channelId)) {
      throw new Error(
        `Invalid configuration: duplicate channelId "${entry.channelId}" in channels file "${resolvedPath}"`,
      );
    }
    seenChannelIds.add(entry.channelId);

    if (entry.legacyPrimary === true) {
      legacyPrimaryCount += 1;
      if (legacyPrimaryCount > 1) {
        throw new Error(
          `Invalid configuration: multiple channels marked legacyPrimary=true in "${resolvedPath}"`,
        );
      }
    }

    let pubgApiKey: string | undefined;
    if (entry.pubgApiKey !== undefined) {
      const resolved = resolveOptionalSecretField(entry.pubgApiKey, env, `${label}.pubgApiKey`);
      pubgApiKey = resolved.value;
      if (resolved.isPlaintext) {
        hasPlaintextSecret = true;
      }
    } else {
      pubgApiKey = defaults.pubgApiKey;
    }
    if (!pubgApiKey) {
      throw new Error(
        `Invalid configuration: ${label}.pubgApiKey is required (set on channel, defaults, or PUBG_API_KEY)`,
      );
    }

    let pubgHttpProxy: string | undefined;
    if (entry.pubgHttpProxy !== undefined) {
      const resolved = resolveOptionalSecretField(
        entry.pubgHttpProxy,
        env,
        `${label}.pubgHttpProxy`,
      );
      pubgHttpProxy = validateAndFormatProxy(resolved.value, `${label}.pubgHttpProxy`);
    } else {
      pubgHttpProxy = defaults.pubgHttpProxy;
    }

    const timezone = entry.timezone ?? defaults.timezone;
    if (!validateTimezone(timezone)) {
      throw new Error(`Invalid configuration: ${label}.timezone is invalid ("${timezone}")`);
    }

    const pollSchedule =
      entry.pollSchedule !== undefined
        ? parsePollScheduleObject(entry.pollSchedule, `${label}.pollSchedule`)
        : clonePollSchedule(defaults.pollSchedule);

    const adviceMode = entry.adviceMode ?? defaults.adviceMode;
    const allowPrivateLlmUrl =
      entry.llm?.allowPrivateLlmUrl ??
      entry.allowPrivateLlmUrl ??
      defaults.allowPrivateLlmUrl;

    if (entry.llm?.apiKey !== undefined && !isEnvPlaceholder(entry.llm.apiKey)) {
      hasPlaintextSecret = true;
    }

    let llm: ChannelLlmConfig | undefined;
    if (adviceMode === 'llm') {
      const resolvedLlm = resolveChannelLlmConfig(
        entry,
        defaults.llm,
        allowPrivateLlmUrl,
        env,
        label,
      );
      llm = resolvedLlm.llm;
      if (resolvedLlm.hasPlaintextKey) {
        hasPlaintextSecret = true;
      }
    }

    const maxMatchAgeMinutes = entry.maxMatchAgeMinutes ?? defaults.maxMatchAgeMinutes;
    const retentionWarning = checkMaxMatchAgeAgainstRetention(
      maxMatchAgeMinutes,
      processedMatchDays,
      entry.channelId,
    );
    if (retentionWarning !== null) {
      warnings.push(retentionWarning);
    }

    const tier = entry.tier ?? defaults.tier;
    const sizeTier = entry.sizeTier ?? defaults.sizeTier;
    const maxAutoWatch =
      entry.maxAutoWatch ??
      fileDefaults?.maxAutoWatch ??
      defaultMaxAutoWatchForTier(tier);
    const useSharedPubgPool = entry.useSharedPubgPool ?? defaults.useSharedPubgPool;
    const sharedPubgKeyId =
      entry.sharedPubgKeyId !== undefined ? entry.sharedPubgKeyId : defaults.sharedPubgKeyId;
    const dailyMsgCap = entry.dailyMsgCap ?? defaults.dailyMsgCap;

    channels.push({
      channelId: entry.channelId,
      ...(entry.guildId !== undefined ? { guildId: entry.guildId } : {}),
      ...(entry.name !== undefined ? { name: entry.name } : {}),
      source: 'file',
      ...(entry.legacyPrimary !== undefined ? { legacyPrimary: entry.legacyPrimary } : {}),
      enabled: entry.enabled ?? true,
      interactionMode: entry.interactionMode ?? defaults.interactionMode,
      pubgPlatform: entry.pubgPlatform ?? defaults.pubgPlatform,
      pubgApiKey,
      pubgRateLimitRpm: entry.pubgRateLimitRpm ?? defaults.pubgRateLimitRpm,
      ...(pubgHttpProxy !== undefined ? { pubgHttpProxy } : {}),
      adminKookIds:
        entry.adminKookIds !== undefined
          ? dedupeIds(entry.adminKookIds)
          : [...defaults.adminKookIds],
      pollIntervalSec: entry.pollIntervalSec ?? defaults.pollIntervalSec,
      pollSchedule,
      pollActiveIdleMinutes: entry.pollActiveIdleMinutes ?? defaults.pollActiveIdleMinutes,
      maxMatchAgeMinutes,
      includeIbr: entry.includeIbr ?? defaults.includeIbr,
      includeArcade: entry.includeArcade ?? defaults.includeArcade,
      includeCustom: entry.includeCustom ?? defaults.includeCustom,
      dailySummaryEnabled: entry.dailySummaryEnabled ?? defaults.dailySummaryEnabled,
      monthlySummaryEnabled: entry.monthlySummaryEnabled ?? defaults.monthlySummaryEnabled,
      tier,
      sizeTier,
      maxAutoWatch,
      useSharedPubgPool,
      sharedPubgKeyId,
      dailyMsgCap,
      timezone,
      adviceMode,
      ...(llm !== undefined ? { llm } : {}),
      seedPlayers: entry.seedPlayers ? entry.seedPlayers.map((p) => ({ ...p })) : [],
    });
  }

  if (hasPlaintextSecret) {
    const mode = statSync(resolvedPath).mode;
    if ((mode & 0o077) !== 0) {
      warnings.push(
        `Security warning: "${resolvedPath}" contains plaintext API keys and is readable by group/others (mode ${(mode & 0o777).toString(8)}). Run "chmod 600 ${resolvedPath}" or use "env:VAR_NAME" placeholders.`,
      );
    }
  }

  return {
    channels,
    defaults,
    warnings,
    fileExists: true,
    filePath: resolvedPath,
    legacyPrimaryChannelId: resolveLegacyPrimaryChannelId(config, channels),
  };
}
