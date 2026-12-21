import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import {
  parsePollScheduleJson,
  type PollScheduleEntry,
} from '../pipeline/poll-schedule.js';

export type { PollScheduleEntry } from '../pipeline/poll-schedule.js';

export const PUBG_PLATFORMS = ['steam', 'kakao', 'xbox', 'psn'] as const;
export type PubgPlatform = (typeof PUBG_PLATFORMS)[number];

export const INTERACTION_MODES = ['push_only', 'interactive'] as const;
export type InteractionMode = (typeof INTERACTION_MODES)[number];

export const ADVICE_MODES = ['rules', 'off', 'llm'] as const;
export type AdviceMode = (typeof ADVICE_MODES)[number];

export const LLM_SCOPES = ['both', 'daily', 'match'] as const;
export type LlmScope = (typeof LLM_SCOPES)[number];

export const LLM_STYLES = ['balanced', 'tactical', 'roast'] as const;
export type LlmStyle = (typeof LLM_STYLES)[number];

export interface LlmConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  scope: LlmScope;
  style: LlmStyle;
  extraPrompt?: string;
  timeoutMs: number;
  maxRetries: number;
  httpProxy?: string;
}

export const LOG_LEVELS = [
  'fatal',
  'error',
  'warn',
  'info',
  'debug',
  'trace',
  'silent',
] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export interface SeedPlayerInput {
  pubgName: string;
  displayName?: string;
  platform?: PubgPlatform;
}

export interface AppConfig {
  kookBotToken: string;
  kookChannelId: string;
  pubgApiKey: string;
  pubgPlatform: PubgPlatform;
  interactionMode: InteractionMode;
  adviceMode: AdviceMode;
  llm?: LlmConfig;
  pollIntervalSec: number;
  pollSchedule: PollScheduleEntry[];
  pollScheduleFilePath: string;
  pollActiveIdleMinutes: number;
  maxMatchAgeMinutes: number;
  includeIbr: boolean;
  includeArcade: boolean;
  includeCustom: boolean;
  adminKookIds: string[];
  dbPath: string;
  playersFilePath: string;
  seedPlayers: SeedPlayerInput[];
  pubgHttpProxy?: string;
  browserIdleTimeoutSec: number;
  timezone: string;
  logLevel: LogLevel;
  startupNotifyEnabled: boolean;
  dailySummaryEnabled: boolean;
  updateCheckEnabled: boolean;
  updateCheckRepo: string;
  updateCheckBranch: string;
  updateCheckIntervalHours: number;
}

const pubgPlatformSchema = z.enum(PUBG_PLATFORMS);

const seedPlayerObjectSchema = z.object({
  pubgName: z.string().trim().min(1, 'pubgName must be a non-empty string'),
  displayName: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
  platform: pubgPlatformSchema.optional(),
});

const seedPlayerItemSchema = z.union([
  z
    .string()
    .trim()
    .min(1, 'player name must be a non-empty string')
    .transform((pubgName): SeedPlayerInput => ({ pubgName })),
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

const seedPlayersArraySchema = z.array(seedPlayerItemSchema);

function trimToUndefined(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function booleanEnvSchema(envName: string, defaultValue: boolean) {
  return z
    .string()
    .optional()
    .transform((raw, ctx) => {
      const normalized = trimToUndefined(raw);
      if (normalized === undefined) {
        return defaultValue;
      }
      const lower = normalized.toLowerCase();
      if (lower === 'true' || lower === '1' || lower === 'yes') {
        return true;
      }
      if (lower === 'false' || lower === '0' || lower === 'no') {
        return false;
      }
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${envName} must be a boolean ("true"/"false"/"1"/"0"), got "${raw}"`,
      });
      return z.NEVER;
    });
}

function positiveIntEnvSchema(envName: string, defaultValue: number) {
  return z
    .string()
    .optional()
    .transform((raw, ctx) => {
      const normalized = trimToUndefined(raw);
      if (normalized === undefined) {
        return defaultValue;
      }
      if (!/^\d+$/.test(normalized)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${envName} must be a positive integer, got "${raw}"`,
        });
        return z.NEVER;
      }
      const parsed = Number.parseInt(normalized, 10);
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${envName} must be >= 1, got "${raw}"`,
        });
        return z.NEVER;
      }
      return parsed;
    });
}

function intRangeEnvSchema(envName: string, defaultValue: number, min: number, max: number) {
  return z
    .string()
    .optional()
    .transform((raw, ctx) => {
      const normalized = trimToUndefined(raw);
      if (normalized === undefined) {
        return defaultValue;
      }
      if (!/^\d+$/.test(normalized)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${envName} must be an integer between ${min} and ${max}, got "${raw}"`,
        });
        return z.NEVER;
      }
      const parsed = Number.parseInt(normalized, 10);
      if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${envName} must be an integer between ${min} and ${max}, got "${raw}"`,
        });
        return z.NEVER;
      }
      return parsed;
    });
}

function optionalEnumEnvSchema<T extends readonly [string, ...string[]]>(
  values: T,
  defaultValue: T[number],
) {
  return z.preprocess(
    (val) => (typeof val === 'string' ? trimToUndefined(val) : val),
    z.enum(values).default(defaultValue),
  );
}

function validateTimezone(tz: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function validateProxyUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

function redactProxyUrl(url: string): string {
  return url.replace(/(^|:\/\/)[^/\s]+@/g, '$1***@');
}

function parseAdminIds(raw: string | undefined): string[] {
  const normalized = trimToUndefined(raw);
  if (!normalized) {
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of normalized.split(',')) {
    const id = part.trim();
    if (id.length > 0 && !seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }
  return result;
}

function parseSeedPlayersJson(rawJson: string, sourceLabel: string): SeedPlayerInput[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid configuration: ${sourceLabel} contains invalid JSON (${detail})`);
  }

  const validated = seedPlayersArraySchema.safeParse(parsed);
  if (!validated.success) {
    const issues = validated.error.issues
      .map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid configuration: ${sourceLabel} schema validation failed (${issues})`);
  }
  return validated.data;
}

function loadSeedPlayers(
  playersFilePath: string,
  seedPlayersEnv: string | undefined,
  cwd: string,
): SeedPlayerInput[] {
  const resolvedPath = resolve(cwd, playersFilePath);
  if (existsSync(resolvedPath)) {
    const content = readFileSync(resolvedPath, 'utf8');
    return parseSeedPlayersJson(content, `players file "${resolvedPath}"`);
  }

  const normalized = trimToUndefined(seedPlayersEnv);
  if (!normalized) {
    return [];
  }

  if (normalized.startsWith('[') || normalized.startsWith('{')) {
    return parseSeedPlayersJson(normalized, 'SEED_PLAYERS');
  }

  return normalized
    .split(',')
    .map((part) => part.trim())
    .filter((name) => name.length > 0)
    .map((pubgName): SeedPlayerInput => ({ pubgName }));
}

function stripWrappingQuotes(raw: string): string {
  if (
    raw.length >= 2 &&
    ((raw.startsWith("'") && raw.endsWith("'")) || (raw.startsWith('"') && raw.endsWith('"')))
  ) {
    return raw.slice(1, -1).trim();
  }
  return raw;
}

function loadPollSchedule(
  pollScheduleFilePath: string,
  pollScheduleEnv: string | undefined,
  cwd: string,
): PollScheduleEntry[] {
  const resolvedPath = resolve(cwd, pollScheduleFilePath);
  if (existsSync(resolvedPath)) {
    const content = readFileSync(resolvedPath, 'utf8');
    return parsePollScheduleJson(content, `poll schedule file "${resolvedPath}"`);
  }

  const normalized = trimToUndefined(pollScheduleEnv);
  if (!normalized) {
    return [];
  }

  const unwrapped = stripWrappingQuotes(normalized);
  if (!unwrapped) {
    return [];
  }

  return parsePollScheduleJson(unwrapped, 'POLL_SCHEDULE');
}

const rawEnvSchema = z.object({
  KOOK_BOT_TOKEN: z.preprocess(
    (v) => (typeof v === 'string' ? trimToUndefined(v) : v),
    z.string({ required_error: 'is required' }).min(1, 'is required'),
  ),
  KOOK_CHANNEL_ID: z.preprocess(
    (v) => (typeof v === 'string' ? trimToUndefined(v) : v),
    z.string({ required_error: 'is required' }).min(1, 'is required'),
  ),
  PUBG_API_KEY: z.preprocess(
    (v) => (typeof v === 'string' ? trimToUndefined(v) : v),
    z.string({ required_error: 'is required' }).min(1, 'is required'),
  ),
  PUBG_PLATFORM: optionalEnumEnvSchema(PUBG_PLATFORMS, 'steam'),
  INTERACTION_MODE: optionalEnumEnvSchema(INTERACTION_MODES, 'push_only'),
  ADVICE_MODE: optionalEnumEnvSchema(ADVICE_MODES, 'rules'),
  LLM_BASE_URL: z.string().optional(),
  LLM_API_KEY: z.string().optional(),
  LLM_MODEL: z.string().optional(),
  LLM_SCOPE: optionalEnumEnvSchema(LLM_SCOPES, 'both'),
  LLM_STYLE: optionalEnumEnvSchema(LLM_STYLES, 'balanced'),
  LLM_EXTRA_PROMPT: z.string().optional(),
  LLM_TIMEOUT_MS: intRangeEnvSchema('LLM_TIMEOUT_MS', 15000, 3000, 60000),
  LLM_MAX_RETRIES: intRangeEnvSchema('LLM_MAX_RETRIES', 1, 0, 2),
  LLM_HTTP_PROXY: z.string().optional(),
  POLL_INTERVAL_SEC: positiveIntEnvSchema('POLL_INTERVAL_SEC', 120),
  POLL_SCHEDULE: z.string().optional(),
  POLL_SCHEDULE_FILE_PATH: z.preprocess(
    (v) => (typeof v === 'string' ? trimToUndefined(v) : v),
    z.string().default('./data/poll-schedule.json'),
  ),
  POLL_ACTIVE_IDLE_MINUTES: positiveIntEnvSchema('POLL_ACTIVE_IDLE_MINUTES', 26),
  MAX_MATCH_AGE_MINUTES: positiveIntEnvSchema('MAX_MATCH_AGE_MINUTES', 60),
  INCLUDE_IBR: booleanEnvSchema('INCLUDE_IBR', true),
  INCLUDE_ARCADE: booleanEnvSchema('INCLUDE_ARCADE', false),
  INCLUDE_CUSTOM: booleanEnvSchema('INCLUDE_CUSTOM', false),
  ADMIN_KOOK_IDS: z.string().optional(),
  DB_PATH: z.preprocess(
    (v) => (typeof v === 'string' ? trimToUndefined(v) : v),
    z.string().default('./data/bot.sqlite'),
  ),
  PLAYERS_FILE_PATH: z.preprocess(
    (v) => (typeof v === 'string' ? trimToUndefined(v) : v),
    z.string().default('./data/players.json'),
  ),
  SEED_PLAYERS: z.string().optional(),
  PUBG_HTTP_PROXY: z.string().optional(),
  HTTPS_PROXY: z.string().optional(),
  https_proxy: z.string().optional(),
  BROWSER_IDLE_TIMEOUT_SEC: positiveIntEnvSchema('BROWSER_IDLE_TIMEOUT_SEC', 60),
  TIMEZONE: z.string().optional(),
  TZ: z.string().optional(),
  LOG_LEVEL: optionalEnumEnvSchema(LOG_LEVELS, 'info'),
  STARTUP_NOTIFY_ENABLED: booleanEnvSchema('STARTUP_NOTIFY_ENABLED', true),
  DAILY_SUMMARY_ENABLED: booleanEnvSchema('DAILY_SUMMARY_ENABLED', true),
  UPDATE_CHECK_ENABLED: booleanEnvSchema('UPDATE_CHECK_ENABLED', true),
  UPDATE_CHECK_REPO: z.preprocess(
    (v) => (typeof v === 'string' ? trimToUndefined(v) : v),
    z
      .string()
      .default('Lord2333/KookPUBGBot')
      .refine((value) => /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(value), {
        message: 'must be in "owner/repo" format (e.g. Lord2333/KookPUBGBot)',
      }),
  ),
  UPDATE_CHECK_BRANCH: z.preprocess(
    (v) => (typeof v === 'string' ? trimToUndefined(v) : v),
    z.string().min(1, 'must be non-empty').default('main'),
  ),
  UPDATE_CHECK_INTERVAL_HOURS: positiveIntEnvSchema('UPDATE_CHECK_INTERVAL_HOURS', 6),
});

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): AppConfig {
  const result = rawEnvSchema.safeParse(env);
  if (!result.success) {
    const formatted = result.error.issues
      .map((issue) => {
        const key = issue.path.join('.') || 'ENV';
        return `- ${key}: ${issue.message}`;
      })
      .join('\n');
    throw new Error(`Invalid configuration:\n${formatted}`);
  }

  const data = result.data;

  const timezone =
    trimToUndefined(data.TIMEZONE) ?? trimToUndefined(data.TZ) ?? 'Asia/Shanghai';
  if (!validateTimezone(timezone)) {
    throw new Error(`Invalid configuration:\n- TZ/TIMEZONE: invalid IANA timezone "${timezone}"`);
  }

  const pubgHttpProxy =
    trimToUndefined(data.PUBG_HTTP_PROXY) ??
    trimToUndefined(data.HTTPS_PROXY) ??
    trimToUndefined(data.https_proxy);
  if (pubgHttpProxy !== undefined && !validateProxyUrl(pubgHttpProxy)) {
    throw new Error(
      `Invalid configuration:\n- PUBG_HTTP_PROXY/HTTPS_PROXY: invalid proxy URL "${redactProxyUrl(pubgHttpProxy)}"`,
    );
  }

  const llmBaseUrl = trimToUndefined(data.LLM_BASE_URL);
  const llmApiKey = trimToUndefined(data.LLM_API_KEY);
  const llmModel = trimToUndefined(data.LLM_MODEL);
  const llmExtraPrompt = trimToUndefined(data.LLM_EXTRA_PROMPT);
  const llmHttpProxy = trimToUndefined(data.LLM_HTTP_PROXY);

  const llmErrors: string[] = [];
  if (data.ADVICE_MODE === 'llm') {
    if (!llmBaseUrl) {
      llmErrors.push('- LLM_BASE_URL: is required when ADVICE_MODE=llm');
    }
    if (!llmApiKey) {
      llmErrors.push('- LLM_API_KEY: is required when ADVICE_MODE=llm');
    }
    if (!llmModel) {
      llmErrors.push('- LLM_MODEL: is required when ADVICE_MODE=llm');
    }
  }
  if (llmBaseUrl !== undefined && !validateProxyUrl(llmBaseUrl)) {
    const safeUrl = redactProxyUrl(llmBaseUrl).split(/[?#]/)[0] ?? '';
    llmErrors.push(
      `- LLM_BASE_URL: invalid URL "${safeUrl}" (must be http:// or https:// with a non-empty hostname)`,
    );
  }
  if (llmExtraPrompt !== undefined && llmExtraPrompt.length > 300) {
    llmErrors.push(
      `- LLM_EXTRA_PROMPT: must be at most 300 characters (got ${llmExtraPrompt.length})`,
    );
  }
  if (llmHttpProxy !== undefined && !validateProxyUrl(llmHttpProxy)) {
    llmErrors.push(
      `- LLM_HTTP_PROXY: invalid proxy URL "${redactProxyUrl(llmHttpProxy)}"`,
    );
  }
  if (llmErrors.length > 0) {
    throw new Error(`Invalid configuration:\n${llmErrors.join('\n')}`);
  }

  let llm: LlmConfig | undefined;
  if (data.ADVICE_MODE === 'llm') {
    llm = {
      baseUrl: llmBaseUrl!,
      apiKey: llmApiKey!,
      model: llmModel!,
      scope: data.LLM_SCOPE,
      style: data.LLM_STYLE,
      timeoutMs: data.LLM_TIMEOUT_MS,
      maxRetries: data.LLM_MAX_RETRIES,
      ...(llmExtraPrompt !== undefined ? { extraPrompt: llmExtraPrompt } : {}),
      ...(llmHttpProxy !== undefined ? { httpProxy: llmHttpProxy } : {}),
    };
  }

  const seedPlayers = loadSeedPlayers(data.PLAYERS_FILE_PATH, data.SEED_PLAYERS, cwd);
  const pollSchedule = loadPollSchedule(data.POLL_SCHEDULE_FILE_PATH, data.POLL_SCHEDULE, cwd);

  return {
    kookBotToken: data.KOOK_BOT_TOKEN,
    kookChannelId: data.KOOK_CHANNEL_ID,
    pubgApiKey: data.PUBG_API_KEY,
    pubgPlatform: data.PUBG_PLATFORM,
    interactionMode: data.INTERACTION_MODE,
    adviceMode: data.ADVICE_MODE,
    ...(llm !== undefined ? { llm } : {}),
    pollIntervalSec: data.POLL_INTERVAL_SEC,
    pollSchedule,
    pollScheduleFilePath: data.POLL_SCHEDULE_FILE_PATH,
    pollActiveIdleMinutes: data.POLL_ACTIVE_IDLE_MINUTES,
    maxMatchAgeMinutes: data.MAX_MATCH_AGE_MINUTES,
    includeIbr: data.INCLUDE_IBR,
    includeArcade: data.INCLUDE_ARCADE,
    includeCustom: data.INCLUDE_CUSTOM,
    adminKookIds: parseAdminIds(data.ADMIN_KOOK_IDS),
    dbPath: data.DB_PATH,
    playersFilePath: data.PLAYERS_FILE_PATH,
    seedPlayers,
    pubgHttpProxy,
    browserIdleTimeoutSec: data.BROWSER_IDLE_TIMEOUT_SEC,
    timezone,
    logLevel: data.LOG_LEVEL,
    startupNotifyEnabled: data.STARTUP_NOTIFY_ENABLED,
    dailySummaryEnabled: data.DAILY_SUMMARY_ENABLED,
    updateCheckEnabled: data.UPDATE_CHECK_ENABLED,
    updateCheckRepo: data.UPDATE_CHECK_REPO,
    updateCheckBranch: data.UPDATE_CHECK_BRANCH,
    updateCheckIntervalHours: data.UPDATE_CHECK_INTERVAL_HOURS,
  };
}
