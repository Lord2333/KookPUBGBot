import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadFileChannelsConfig } from '../config/channels-config.js';
import { loadConfig, trimToUndefined } from '../config/env.js';
import { buildSharedKeyAad } from '../pubg/shared-key-pool.js';
import { SecretBox, fingerprintSecret, parseMasterKey } from '../security/secret-box.js';
import { ChannelStore } from '../storage/channel-store.js';
import { openDatabase, withTransaction } from '../storage/db.js';
import { SharedKeyStore } from '../storage/shared-key-store.js';

export interface MigrateToPublicOptions {
  masterKey: string | Buffer;
  dbPath: string;
  channelsFilePath?: string;
  env?: NodeJS.ProcessEnv;
  envFilePath?: string;
  cwd?: string;
  importDefaultSharedKey?: boolean;
  defaultSharedKeyLabel?: string;
  defaultGuildId?: string;
  defaultOwnerKookId?: string;
  onConflict?: 'skip' | 'update';
  archiveChannelsFile?: boolean;
  nowIso?: () => string;
}

export interface MigrateToPublicResult {
  backupPath: string | null;
  migratedChannelIds: string[];
  skippedChannelIds: string[];
  importedSharedKeyId: string | null;
  skippedSharedKeyId: string | null;
  archivedChannelsFilePath: string | null;
  warnings: string[];
}

function escapeSqlStringLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

function formatMigrationTimestamp(iso: string): string {
  return new Date(iso).toISOString().slice(0, 19).replace(/[-:]/g, '');
}

function pickUniquePath(basePath: string): string {
  if (!existsSync(basePath)) {
    return basePath;
  }
  let suffix = 2;
  while (existsSync(`${basePath}-${suffix}`)) {
    suffix += 1;
  }
  return `${basePath}-${suffix}`;
}

function isFileBackedDbPath(dbPath: string): boolean {
  return dbPath !== ':memory:' && !dbPath.startsWith('file:');
}

function resolveSecretBox(masterKey: string | Buffer): SecretBox {
  if (Buffer.isBuffer(masterKey)) {
    return new SecretBox(masterKey);
  }
  const parsed = parseMasterKey(masterKey);
  if (parsed === null) {
    throw new Error(
      'CONFIG_MASTER_KEY is required for migration to public database mode (expected 64-char hex or 44-char base64)',
    );
  }
  return new SecretBox(parsed);
}

function unescapeDoubleQuotedValue(raw: string): string {
  return raw
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\');
}

function stripInlineComment(raw: string): string {
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === '#' && (i === 0 || /\s/.test(raw[i - 1]!))) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

function parseEnvValue(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) {
    return '';
  }

  const quote = trimmed[0];
  if (quote === '"' || quote === "'") {
    let endIdx = -1;
    for (let i = 1; i < trimmed.length; i += 1) {
      if (quote === '"' && trimmed[i] === '\\') {
        i += 1;
        continue;
      }
      if (trimmed[i] === quote) {
        endIdx = i;
        break;
      }
    }
    if (endIdx !== -1) {
      const inner = trimmed.slice(1, endIdx);
      return quote === '"' ? unescapeDoubleQuotedValue(inner) : inner;
    }
  }

  return stripInlineComment(trimmed);
}

export function parseEnvFileContent(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = content.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }
    const withoutExport = trimmed.startsWith('export ') ? trimmed.slice('export '.length).trim() : trimmed;
    const eqIndex = withoutExport.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const key = withoutExport.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      continue;
    }
    const rawValue = withoutExport.slice(eqIndex + 1);
    result[key] = parseEnvValue(rawValue);
  }
  return result;
}

function formatEnvValue(value: string): string {
  if (/[\s#"'\r\n]/.test(value)) {
    const escaped = value
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r');
    return `"${escaped}"`;
  }
  return value;
}

function writeFileAtomic0600(filePath: string, content: string): void {
  const resolved = resolve(filePath);
  const dir = dirname(resolved);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(
    dir,
    `.${basename(resolved)}.tmp.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}`,
  );
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, 'w', 0o600);
    writeSync(fd, content, undefined, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, resolved);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failure during rollback.
      }
    }
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup failure during rollback.
    }
    throw error;
  }
}

/**
 * Atomically updates or creates a `.env` file with mode `0600`, preserving
 * existing comments, blank lines, and unrelated entries.
 */
export function upsertEnvFile(
  filePath: string,
  updates: Readonly<Record<string, string | undefined>>,
): void {
  const resolved = resolve(filePath);
  const existingContent = existsSync(resolved) ? readFileSync(resolved, 'utf8') : '';
  const pending = new Map<string, string>();
  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined) {
      continue;
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`Invalid environment variable name: "${key}"`);
    }
    pending.set(key, value);
  }

  const lines = existingContent.length > 0 ? existingContent.split(/\r?\n/) : [];
  // Drop a single trailing empty line so re-joining adds exactly one newline.
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  const seen = new Set<string>();
  const nextLines = lines.map((line) => {
    const match = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (!match) {
      return line;
    }
    const prefix = match[1]!;
    const key = match[2]!;
    if (!pending.has(key)) {
      return line;
    }
    seen.add(key);
    return `${prefix}${key}=${formatEnvValue(pending.get(key)!)}`;
  });

  for (const [key, value] of pending.entries()) {
    if (!seen.has(key)) {
      nextLines.push(`${key}=${formatEnvValue(value)}`);
    }
  }

  const finalContent = nextLines.length > 0 ? `${nextLines.join('\n')}\n` : '';
  writeFileAtomic0600(resolved, finalContent);
}

function readRawAllowPrivateMap(
  channelsPath: string,
  defaultAllowPrivate: boolean,
): Map<string, boolean> {
  const map = new Map<string, boolean>();
  if (!existsSync(channelsPath)) {
    return map;
  }
  const parsed = JSON.parse(readFileSync(channelsPath, 'utf8')) as {
    defaults?: { allowPrivateLlmUrl?: boolean; llm?: { allowPrivateLlmUrl?: boolean } };
    channels?: Array<{
      channelId?: string;
      allowPrivateLlmUrl?: boolean;
      llm?: { allowPrivateLlmUrl?: boolean };
    }>;
  };
  const fileDefault =
    parsed.defaults?.llm?.allowPrivateLlmUrl ??
    parsed.defaults?.allowPrivateLlmUrl ??
    defaultAllowPrivate;

  for (const entry of parsed.channels ?? []) {
    if (typeof entry.channelId === 'string' && entry.channelId.trim().length > 0) {
      const resolvedAllow =
        entry.llm?.allowPrivateLlmUrl ?? entry.allowPrivateLlmUrl ?? fileDefault;
      map.set(entry.channelId.trim(), Boolean(resolvedAllow));
    }
  }
  return map;
}

function createPrePublicColdBackup(resolvedDbPath: string, timestamp: string): string | null {
  if (!isFileBackedDbPath(resolvedDbPath) || !existsSync(resolvedDbPath)) {
    return null;
  }
  if (statSync(resolvedDbPath).size === 0) {
    return null;
  }

  const backupPath = pickUniquePath(`${resolvedDbPath}.bak.pre-public.${timestamp}`);
  const tempDb = new DatabaseSync(resolvedDbPath);
  try {
    tempDb.exec('PRAGMA busy_timeout = 5000;');
    const pageCountRow = tempDb.prepare('PRAGMA page_count').get() as
      | { page_count?: number }
      | undefined;
    if (Number(pageCountRow?.page_count ?? 0) === 0) {
      return null;
    }
    tempDb.exec(`VACUUM INTO '${escapeSqlStringLiteral(backupPath)}'`);
    chmodSync(backupPath, 0o600);
    return backupPath;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Failed to create pre-public SQLite cold backup at "${backupPath}": ${detail}`,
    );
  } finally {
    try {
      tempDb.close();
    } catch {
      // Ignore close errors after backup/failure.
    }
  }
}

function generateSharedKeyId(sharedKeyStore: SharedKeyStore): string {
  for (let i = 0; i < 10; i += 1) {
    const candidate = `sk_${randomBytes(6).toString('hex')}`;
    if (!sharedKeyStore.getById(candidate)) {
      return candidate;
    }
  }
  return `sk_${randomBytes(12).toString('hex')}`;
}

function mergeAdminIdsPreservingOwner(
  ownerKookId: string,
  adminKookIds: readonly string[],
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const id of [ownerKookId, ...adminKookIds]) {
    const trimmed = id.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

/**
 * One-shot migration from file-based configuration (`channels.json` or legacy
 * single-channel `.env` variables) into the public-mode SQLite v4 database.
 *
 * Strictly preserves business tables (`channel_players`, `daily_match_stats`,
 * `processed_matches`), creates a `0600` `VACUUM INTO` cold backup before
 * mutating an existing database, encrypts secrets with `SecretBox`, optionally
 * imports the default `PUBG_API_KEY` into `shared_pubg_keys`, and archives
 * `channels.json` to `${channelsFilePath}.migrated.<ts>` after commit.
 */
export function migrateFileConfigToPublicDb(
  options: MigrateToPublicOptions,
): MigrateToPublicResult {
  const nowIso = options.nowIso ?? (() => new Date().toISOString());
  const timestamp = formatMigrationTimestamp(nowIso());
  const secretBox = resolveSecretBox(options.masterKey);

  const cwd = options.cwd ?? process.cwd();
  const fileEnv =
    options.envFilePath && existsSync(resolve(cwd, options.envFilePath))
      ? parseEnvFileContent(readFileSync(resolve(cwd, options.envFilePath), 'utf8'))
      : {};
  const effectiveEnv: NodeJS.ProcessEnv = {
    ...fileEnv,
    ...(options.env ?? process.env),
  };

  const channelsFilePath =
    options.channelsFilePath ??
    trimToUndefined(effectiveEnv.CHANNELS_FILE_PATH) ??
    './data/channels.json';
  const resolvedChannelsPath = resolve(cwd, channelsFilePath);
  const resolvedDbPath = isFileBackedDbPath(options.dbPath)
    ? resolve(cwd, options.dbPath)
    : options.dbPath;

  // Validate and parse source configuration BEFORE mutating SQLite or archiving files.
  const parseEnv: NodeJS.ProcessEnv = {
    ...effectiveEnv,
    DEPLOYMENT_PROFILE: 'private',
    CHANNELS_FILE_PATH: channelsFilePath,
    DB_PATH: options.dbPath,
    KOOK_BOT_TOKEN: trimToUndefined(effectiveEnv.KOOK_BOT_TOKEN) ?? 'migration-placeholder-token',
    SELF_SERVE_ONBOARDING_ENABLED: 'true',
  };
  const appConfig = loadConfig(parseEnv, cwd);
  const loaded = loadFileChannelsConfig(appConfig, effectiveEnv, cwd);
  const rawAllowPrivateByChannelId = loaded.fileExists
    ? readRawAllowPrivateMap(resolvedChannelsPath, loaded.defaults.allowPrivateLlmUrl)
    : new Map<string, boolean>();

  const backupPath = createPrePublicColdBackup(resolvedDbPath, timestamp);
  const legacyPrimaryChannelId = loaded.legacyPrimaryChannelId ?? loaded.channels[0]?.channelId;

  const onConflict = options.onConflict ?? 'skip';
  const importDefaultSharedKey = options.importDefaultSharedKey ?? true;
  const archiveChannelsFile = options.archiveChannelsFile ?? true;
  const defaultGuildId = trimToUndefined(options.defaultGuildId) ?? 'legacy';
  const defaultOwnerOverride = trimToUndefined(options.defaultOwnerKookId);

  const migratedChannelIds: string[] = [];
  const skippedChannelIds: string[] = [];
  let importedSharedKeyId: string | null = null;
  let skippedSharedKeyId: string | null = null;

  const db = openDatabase(resolvedDbPath, { legacyPrimaryChannelId, nowIso });
  try {
    const channelStore = new ChannelStore(db, secretBox, nowIso);
    const sharedKeyStore = new SharedKeyStore(db, nowIso);

    withTransaction(db, () => {
      for (const ch of loaded.channels) {
        const existingRow = db
          .prepare('SELECT owner_kook_id FROM channels WHERE channel_id = ? LIMIT 1')
          .get(ch.channelId) as { owner_kook_id: string } | undefined;

        if (existingRow && onConflict === 'skip') {
          skippedChannelIds.push(ch.channelId);
          continue;
        }

        const allowPrivateLlmUrl =
          ch.llm?.allowPrivateUrl ??
          rawAllowPrivateByChannelId.get(ch.channelId) ??
          loaded.defaults.allowPrivateLlmUrl;
        const guildId = trimToUndefined(ch.guildId) ?? defaultGuildId;
        const ownerKookId =
          defaultOwnerOverride ??
          ch.adminKookIds[0] ??
          appConfig.superAdminKookIds[0] ??
          'host-migrated';

        const pubgFields = ch.useSharedPubgPool
          ? {
              useDefaultPubgKey: false,
              useSharedPubgPool: true,
              pubgApiKey: null,
              sharedPubgKeyId: ch.sharedPubgKeyId ?? null,
            }
          : {
              useDefaultPubgKey: false,
              useSharedPubgPool: false,
              pubgApiKey: ch.pubgApiKey,
              sharedPubgKeyId: null,
            };

        const commonFields = {
          guildId,
          channelName: ch.name ?? null,
          enabled: ch.enabled,
          interactionMode: ch.interactionMode,
          pubgPlatform: ch.pubgPlatform,
          ...pubgFields,
          pubgRateLimitRpm: ch.pubgRateLimitRpm,
          pubgHttpProxy: ch.pubgHttpProxy ?? null,
          pollIntervalSec: ch.pollIntervalSec,
          pollSchedule: ch.pollSchedule,
          pollActiveIdleMinutes: ch.pollActiveIdleMinutes,
          maxMatchAgeMinutes: ch.maxMatchAgeMinutes,
          includeIbr: ch.includeIbr,
          includeArcade: ch.includeArcade,
          includeCustom: ch.includeCustom,
          dailySummaryEnabled: ch.dailySummaryEnabled,
          monthlySummaryEnabled: ch.monthlySummaryEnabled,
          timezone: ch.timezone,
          adviceMode: ch.adviceMode,
          useDefaultLlm: false,
          llmBaseUrl: ch.llm?.baseUrl ?? null,
          llmApiKey: ch.llm?.apiKey ?? null,
          llmModel: ch.llm?.model ?? null,
          llmScope: ch.llm?.scope ?? 'both',
          llmStyle: ch.llm?.style ?? 'balanced',
          llmExtraPrompt: ch.llm?.extraPrompt ?? null,
          llmTimeoutMs: ch.llm?.timeoutMs ?? 15000,
          llmMaxRetries: ch.llm?.maxRetries ?? 1,
          tier: ch.tier,
          sizeTier: ch.sizeTier,
          maxAutoWatch: ch.maxAutoWatch,
          allowPrivateLlmUrl,
          dailyMsgCap: ch.dailyMsgCap,
        };

        if (existingRow) {
          channelStore.updateChannel(ch.channelId, {
            ...commonFields,
            adminKookIds: mergeAdminIdsPreservingOwner(existingRow.owner_kook_id, ch.adminKookIds),
          });
          migratedChannelIds.push(ch.channelId);
        } else {
          channelStore.insertChannel({
            channelId: ch.channelId,
            ownerKookId,
            ...commonFields,
            adminKookIds: ch.adminKookIds,
          });
          migratedChannelIds.push(ch.channelId);
        }
      }

      const defaultPubgKey = trimToUndefined(effectiveEnv.PUBG_API_KEY);
      if (defaultPubgKey && importDefaultSharedKey) {
        const fingerprint = fingerprintSecret(defaultPubgKey);
        const existingKey = sharedKeyStore.getByFingerprint(fingerprint);
        if (existingKey) {
          skippedSharedKeyId = existingKey.id;
        } else {
          const id = generateSharedKeyId(sharedKeyStore);
          const apiKeyEnc = secretBox.encrypt(defaultPubgKey, buildSharedKeyAad(id));
          sharedKeyStore.create({
            id,
            label: options.defaultSharedKeyLabel ?? 'Migrated Default Key',
            apiKeyEnc,
            keyFingerprint: fingerprint,
            configuredRpm: 10,
            enabled: true,
            healthStatus: 'healthy',
          });
          importedSharedKeyId = id;
        }
      }
    });
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close error.
    }
  }

  let archivedChannelsFilePath: string | null = null;
  if (loaded.fileExists && archiveChannelsFile) {
    archivedChannelsFilePath = pickUniquePath(`${resolvedChannelsPath}.migrated.${timestamp}`);
    renameSync(resolvedChannelsPath, archivedChannelsFilePath);
  }

  return {
    backupPath,
    migratedChannelIds,
    skippedChannelIds,
    importedSharedKeyId,
    skippedSharedKeyId,
    archivedChannelsFilePath,
    warnings: loaded.warnings,
  };
}
