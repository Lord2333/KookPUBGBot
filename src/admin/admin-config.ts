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
import { promises as fsp } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

export interface AdminApiFileConfig {
  version: 1;
  enabled: boolean;
  host: string;
  port: number;
  pathPrefix: string;
  secretSalt: string;
  secretHash: string;
  corsOrigins: string[];
  trustProxy: boolean;
  updatedAt: string;
}

export const PATH_PREFIX_RE = /^[a-z0-9]{16,24}$/;
const PATH_PREFIX_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const ADMIN_SECRET_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const HEX_16B_RE = /^[a-f0-9]{32}$/;
const HEX_64B_RE = /^[a-f0-9]{128}$/;

export function normalizeAndValidateCorsOrigin(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '*') {
    return '*';
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid CORS origin "${trimmed}": must be "*" or an http(s) origin URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid CORS origin "${trimmed}": protocol must be http: or https:`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Invalid CORS origin "${trimmed}": credentials are not allowed`);
  }
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    throw new Error(
      `Invalid CORS origin "${trimmed}": must not include a path, query string, or fragment`,
    );
  }
  return parsed.origin;
}

export const adminApiFileConfigSchema: z.ZodType<AdminApiFileConfig> = z
  .object({
    version: z.literal(1),
    enabled: z.boolean(),
    host: z.string().trim().min(1),
    port: z.number().int().min(1).max(65535),
    pathPrefix: z.string().regex(PATH_PREFIX_RE, 'pathPrefix must match ^[a-z0-9]{16,24}$'),
    secretSalt: z.string().regex(HEX_16B_RE, 'secretSalt must be a 16-byte lowercase hex string'),
    secretHash: z.string().regex(HEX_64B_RE, 'secretHash must be a 64-byte lowercase hex string'),
    corsOrigins: z.array(
      z.string().transform((val, ctx) => {
        try {
          return normalizeAndValidateCorsOrigin(val);
        } catch (err) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: err instanceof Error ? err.message : 'invalid CORS origin',
          });
          return z.NEVER;
        }
      }),
    ),
    trustProxy: z.boolean(),
    updatedAt: z.string().datetime({ offset: true }),
  })
  .strict();

export function generateRandomPathPrefix(length = 20): string {
  if (!Number.isInteger(length) || length < 16 || length > 24) {
    throw new RangeError(`pathPrefix length must be an integer between 16 and 24, got ${length}`);
  }
  const alphabetSize = PATH_PREFIX_ALPHABET.length; // 36
  const maxUnbiased = 256 - (256 % alphabetSize); // 252
  let result = '';
  while (result.length < length) {
    const bytes = randomBytes(Math.max(length - result.length, 16));
    for (let i = 0; i < bytes.length && result.length < length; i += 1) {
      const byte = bytes[i]!;
      if (byte < maxUnbiased) {
        result += PATH_PREFIX_ALPHABET[byte % alphabetSize]!;
      }
    }
  }
  return result;
}

export function generateAdminSecret(length = 32): string {
  if (!Number.isInteger(length) || length < 16 || length > 128) {
    throw new RangeError(`admin secret length must be an integer between 16 and 128, got ${length}`);
  }
  // Alphabet length is 64 (divides 256 evenly), so byte & 63 is completely unbiased.
  const bytes = randomBytes(length);
  let result = '';
  for (let i = 0; i < length; i += 1) {
    result += ADMIN_SECRET_ALPHABET[bytes[i]! & 63]!;
  }
  return result;
}

export function hashAdminSecret(secret: string): { salt: string; hash: string } {
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new Error('admin secret must be a non-empty string');
  }
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(secret, salt, 64).toString('hex');
  return { salt, hash };
}

export function verifyAdminSecret(secret: string, salt: string, expectedHash: string): boolean {
  if (
    typeof secret !== 'string' ||
    secret.length === 0 ||
    typeof salt !== 'string' ||
    !HEX_16B_RE.test(salt) ||
    typeof expectedHash !== 'string' ||
    !HEX_64B_RE.test(expectedHash)
  ) {
    return false;
  }
  try {
    const derived = scryptSync(secret, salt, 64);
    const expected = Buffer.from(expectedHash, 'hex');
    if (derived.length !== expected.length) {
      return false;
    }
    return timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function timingSafeEqualPrefix(candidate: string, expected: string): boolean {
  if (typeof candidate !== 'string' || typeof expected !== 'string') {
    return false;
  }
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length === 0 || b.length === 0 || a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

export function maskPathPrefix(prefix: string): string {
  if (!prefix || prefix.length <= 8) {
    return '****';
  }
  return `${prefix.slice(0, 4)}...${prefix.slice(-4)}`;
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
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors during rollback.
      }
    }
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup errors during rollback.
    }
    throw err;
  }
}

export function loadAdminApiConfig(filePath: string): AdminApiFileConfig | null {
  const resolved = resolve(filePath);
  if (!existsSync(resolved)) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(resolved, 'utf8'));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid admin API config "${resolved}": invalid JSON (${detail})`);
  }

  const validated = adminApiFileConfigSchema.safeParse(parsed);
  if (!validated.success) {
    // Report only field paths and issue codes/messages (never include raw config values).
    const fields = validated.error.issues
      .map((issue) => `${issue.path.join('.') || 'root'}: ${issue.code}`)
      .join('; ');
    throw new Error(
      `Invalid admin API config "${resolved}": schema validation failed (${fields})`,
    );
  }
  return validated.data;
}

export function saveAdminApiConfigAtomic(filePath: string, config: AdminApiFileConfig): void {
  const validated = adminApiFileConfigSchema.safeParse(config);
  if (!validated.success) {
    const fields = validated.error.issues
      .map((issue) => `${issue.path.join('.') || 'root'}: ${issue.code}`)
      .join('; ');
    throw new Error(`Invalid admin API config: schema validation failed (${fields})`);
  }
  writeFileAtomic0600(filePath, `${JSON.stringify(validated.data, null, 2)}\n`);
}

export function writeBotPidFile(pidPath: string, pid: number = process.pid): void {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    throw new RangeError(`pid must be a positive integer, got ${pid}`);
  }
  writeFileAtomic0600(pidPath, `${pid}\n`);
}

export function removeBotPidFile(pidPath: string): void {
  try {
    rmSync(resolve(pidPath), { force: true });
  } catch {
    // Best-effort cleanup on shutdown.
  }
}

export interface SignalReloadOptions {
  killFn?: (pid: number, signal: NodeJS.Signals) => boolean | void;
}

export function signalRunningBotReload(
  pidPath: string,
  options: SignalReloadOptions = {},
): boolean {
  try {
    const resolved = resolve(pidPath);
    if (!existsSync(resolved)) {
      return false;
    }
    const raw = readFileSync(resolved, 'utf8').trim();
    if (!/^\d+$/.test(raw)) {
      return false;
    }
    const pid = Number.parseInt(raw, 10);
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      return false;
    }
    const killFn = options.killFn ?? process.kill;
    killFn(pid, 'SIGHUP');
    return true;
  } catch {
    return false;
  }
}

interface FileSignature {
  exists: boolean;
  mtimeMs: number;
  size: number;
  ino: number;
}

function sameSignature(a: FileSignature, b: FileSignature): boolean {
  return (
    a.exists === b.exists &&
    a.mtimeMs === b.mtimeMs &&
    a.size === b.size &&
    a.ino === b.ino
  );
}

function readSignatureSync(filePath: string): FileSignature {
  try {
    const st = statSync(filePath);
    return { exists: true, mtimeMs: st.mtimeMs, size: st.size, ino: st.ino };
  } catch {
    return { exists: false, mtimeMs: 0, size: 0, ino: 0 };
  }
}

async function readSignatureAsync(filePath: string): Promise<FileSignature> {
  try {
    const st = await fsp.stat(filePath);
    return { exists: true, mtimeMs: st.mtimeMs, size: st.size, ino: st.ino };
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { exists: false, mtimeMs: 0, size: 0, ino: 0 };
    }
    throw err;
  }
}

export interface AdminApiConfigWatcherOptions {
  configPath: string;
  onChange: (nextConfig: AdminApiFileConfig | null) => void | Promise<void>;
  onError?: (err: unknown) => void;
  pollIntervalMs?: number;
}

/**
 * Polls `./data/admin-api.json` with `fs.stat` (mtimeMs, size, ino) so atomic
 * temp-file + rename updates always reload cleanly even under Docker `init: true`
 * where `fs.watch` breaks on inode replacement.
 */
export class AdminApiConfigWatcher {
  private readonly configPath: string;
  private readonly onChange: (nextConfig: AdminApiFileConfig | null) => void | Promise<void>;
  private readonly onError?: (err: unknown) => void;
  private readonly pollIntervalMs: number;
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private lastSignature: FileSignature = { exists: false, mtimeMs: 0, size: 0, ino: 0 };
  private inFlight: Promise<void> | undefined;
  private pendingForce = false;
  private pendingCheck = false;

  constructor(options: AdminApiConfigWatcherOptions) {
    this.configPath = resolve(options.configPath);
    this.onChange = options.onChange;
    this.onError = options.onError;
    this.pollIntervalMs = options.pollIntervalMs ?? 2000;
  }

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.lastSignature = readSignatureSync(this.configPath);
    this.timer = setInterval(() => {
      void this.scheduleCheck(false);
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.running = false;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async triggerReload(): Promise<void> {
    await this.scheduleCheck(true);
  }

  private async scheduleCheck(force: boolean): Promise<void> {
    if (this.inFlight) {
      if (force) {
        this.pendingForce = true;
      } else {
        this.pendingCheck = true;
      }
      await this.inFlight;
      return;
    }

    const run = (async () => {
      let currentForce = force;
      do {
        this.pendingForce = false;
        this.pendingCheck = false;
        await this.performCheck(currentForce);
        currentForce = this.pendingForce;
      } while (this.running && (this.pendingForce || this.pendingCheck));
    })();

    this.inFlight = run;
    try {
      await run;
    } finally {
      this.inFlight = undefined;
    }
  }

  private async performCheck(force: boolean): Promise<void> {
    if (!force && !this.running) {
      return;
    }
    let nextSig: FileSignature;
    try {
      nextSig = await readSignatureAsync(this.configPath);
    } catch (err) {
      this.onError?.(err);
      return;
    }

    if (!force && sameSignature(nextSig, this.lastSignature)) {
      return;
    }
    this.lastSignature = nextSig;

    let nextConfig: AdminApiFileConfig | null;
    try {
      nextConfig = nextSig.exists ? loadAdminApiConfig(this.configPath) : null;
    } catch (err) {
      this.onError?.(err);
      return;
    }

    if (!force && !this.running) {
      return;
    }
    try {
      await this.onChange(nextConfig);
    } catch (err) {
      this.onError?.(err);
    }
  }
}
