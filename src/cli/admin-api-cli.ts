import {
  DEFAULT_ADMIN_API_CONFIG_PATH,
  DEFAULT_BOT_PID_FILE_PATH,
  trimToUndefined,
} from '../config/env.js';
import {
  generateAdminSecret,
  generateRandomPathPrefix,
  hashAdminSecret,
  loadAdminApiConfig,
  maskPathPrefix,
  normalizeAndValidateCorsOrigin,
  saveAdminApiConfigAtomic,
  signalRunningBotReload,
  type AdminApiFileConfig,
} from '../admin/admin-config.js';

export interface AdminApiCliOptions {
  configPath?: string;
  pidFilePath?: string;
  stdout?: (msg: string) => void;
  stderr?: (msg: string) => void;
  killFn?: (pid: number, signal: NodeJS.Signals) => boolean | void;
}

const USAGE = `Usage: admin-api <command> [options]

Commands:
  enable [--port 8787] [--host 127.0.0.1] [--cors <origins>] [--trust-proxy]
  disable
  rotate-prefix
  rotate-secret
  set-bind <host> [--port <port>]
  set-cors <origin1,origin2|*>
  status`;

function parsePort(raw: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`Invalid port "${raw}": must be an integer between 1 and 65535`);
  }
  const port = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port "${raw}": must be an integer between 1 and 65535`);
  }
  return port;
}

function validateBindHost(raw: string): string {
  const host = raw.trim();
  if (!host || /\s/.test(host) || host.includes('://') || /[/?#]/.test(host)) {
    throw new Error(`Invalid bind host "${raw}": expected a hostname or IP address`);
  }
  return host;
}

function parseCorsList(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.toLowerCase() === 'none' || trimmed.toLowerCase() === 'clear') {
    return [];
  }
  const parts = trimmed
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of parts) {
    const normalized = normalizeAndValidateCorsOrigin(part);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  if (result.includes('*') && result.length > 1) {
    throw new Error('Invalid CORS origins: "*" cannot be combined with explicit origins');
  }
  return result;
}

function formatEndpointUrl(host: string, port: number, pathPrefix: string): string {
  const displayHost =
    host === '0.0.0.0' || host === '::'
      ? '127.0.0.1'
      : host.includes(':') && !host.startsWith('[')
        ? `[${host}]`
        : host;
  return `http://${displayHost}:${port}/${pathPrefix}`;
}

function parseEnableFlags(args: string[]): {
  host?: string;
  port?: number;
  corsOrigins?: string[];
  trustProxy?: boolean;
} {
  let host: string | undefined;
  let port: number | undefined;
  let corsOrigins: string[] | undefined;
  let trustProxy: boolean | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--port') {
      const next = args[++i];
      if (next === undefined) {
        throw new Error('Missing value for --port');
      }
      port = parsePort(next);
    } else if (arg.startsWith('--port=')) {
      port = parsePort(arg.slice('--port='.length));
    } else if (arg === '--host') {
      const next = args[++i];
      if (next === undefined) {
        throw new Error('Missing value for --host');
      }
      host = validateBindHost(next);
    } else if (arg.startsWith('--host=')) {
      host = validateBindHost(arg.slice('--host='.length));
    } else if (arg === '--cors') {
      const next = args[++i];
      if (next === undefined) {
        throw new Error('Missing value for --cors');
      }
      corsOrigins = parseCorsList(next);
    } else if (arg.startsWith('--cors=')) {
      corsOrigins = parseCorsList(arg.slice('--cors='.length));
    } else if (arg === '--trust-proxy') {
      trustProxy = true;
    } else if (arg.startsWith('--trust-proxy=')) {
      const val = arg.slice('--trust-proxy='.length).toLowerCase();
      if (val === 'true' || val === '1') {
        trustProxy = true;
      } else if (val === 'false' || val === '0') {
        trustProxy = false;
      } else {
        throw new Error(`Invalid value for --trust-proxy: "${val}"`);
      }
    } else {
      throw new Error(`Unknown option for enable: "${arg}"`);
    }
  }

  return { host, port, corsOrigins, trustProxy };
}

function parseSetBindArgs(args: string[]): { host: string; port?: number } {
  let host: string | undefined;
  let port: number | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--port') {
      const next = args[++i];
      if (next === undefined) {
        throw new Error('Missing value for --port');
      }
      port = parsePort(next);
    } else if (arg.startsWith('--port=')) {
      port = parsePort(arg.slice('--port='.length));
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option for set-bind: "${arg}"`);
    } else if (host === undefined) {
      host = validateBindHost(arg);
    } else {
      throw new Error(`Unexpected extra argument for set-bind: "${arg}"`);
    }
  }

  if (host === undefined) {
    throw new Error('set-bind requires a <host> argument (e.g. 127.0.0.1 or 0.0.0.0)');
  }
  return { host, port };
}

function formatReloadNote(signaled: boolean): string {
  return signaled
    ? 'Reload signal (SIGHUP) sent to running bot.'
    : 'No running bot signaled; change will apply within ~2s or on next startup.';
}

export async function runAdminApiCli(
  args: string[],
  options: AdminApiCliOptions = {},
): Promise<number> {
  const configPath =
    options.configPath ??
    trimToUndefined(process.env.ADMIN_API_CONFIG_PATH) ??
    DEFAULT_ADMIN_API_CONFIG_PATH;
  const pidFilePath =
    options.pidFilePath ??
    trimToUndefined(process.env.BOT_PID_FILE_PATH) ??
    DEFAULT_BOT_PID_FILE_PATH;
  const stdout = options.stdout ?? ((msg: string) => process.stdout.write(`${msg}\n`));
  const stderr = options.stderr ?? ((msg: string) => process.stderr.write(`${msg}\n`));
  const signalReload = () => signalRunningBotReload(pidFilePath, { killFn: options.killFn });

  const [subcommand, ...rest] = args;
  if (!subcommand) {
    stderr(USAGE);
    return 1;
  }
  if (subcommand === '--help' || subcommand === '-h' || subcommand === 'help') {
    stdout(USAGE);
    return 0;
  }

  try {
    switch (subcommand) {
      case 'enable': {
        const flags = parseEnableFlags(rest);
        const existing = loadAdminApiConfig(configPath);
        const nowIso = new Date().toISOString();

        if (!existing) {
          const pathPrefix = generateRandomPathPrefix(20);
          const secret = generateAdminSecret(32);
          const { salt, hash } = hashAdminSecret(secret);
          const config: AdminApiFileConfig = {
            version: 1,
            enabled: true,
            host: flags.host ?? '127.0.0.1',
            port: flags.port ?? 8787,
            pathPrefix,
            secretSalt: salt,
            secretHash: hash,
            corsOrigins: flags.corsOrigins ?? [],
            trustProxy: flags.trustProxy ?? false,
            updatedAt: nowIso,
          };
          saveAdminApiConfigAtomic(configPath, config);
          const signaled = signalReload();
          stdout('Admin API enabled (initial credentials generated; shown once only):');
          stdout(`Endpoint: ${formatEndpointUrl(config.host, config.port, config.pathPrefix)}`);
          stdout(`Secret: ${secret}`);
          stdout(`Bind: ${config.host}:${config.port}`);
          stdout(
            `CORS origins: ${config.corsOrigins.length > 0 ? config.corsOrigins.join(', ') : '(none)'}`,
          );
          stdout(`Trust proxy: ${config.trustProxy}`);
          stdout('Save the Endpoint and Secret securely now; only a scrypt hash is stored on disk.');
          stdout(formatReloadNote(signaled));
          return 0;
        }

        const updated: AdminApiFileConfig = {
          ...existing,
          enabled: true,
          ...(flags.host !== undefined ? { host: flags.host } : {}),
          ...(flags.port !== undefined ? { port: flags.port } : {}),
          ...(flags.corsOrigins !== undefined ? { corsOrigins: flags.corsOrigins } : {}),
          ...(flags.trustProxy !== undefined ? { trustProxy: flags.trustProxy } : {}),
          updatedAt: nowIso,
        };
        saveAdminApiConfigAtomic(configPath, updated);
        const signaled = signalReload();
        stdout('Admin API enabled (existing prefix and secret preserved).');
        stdout(`Bind: ${updated.host}:${updated.port}`);
        stdout(`Prefix: ${maskPathPrefix(updated.pathPrefix)}`);
        stdout(
          `CORS origins: ${updated.corsOrigins.length > 0 ? updated.corsOrigins.join(', ') : '(none)'}`,
        );
        stdout(`Trust proxy: ${updated.trustProxy}`);
        stdout(formatReloadNote(signaled));
        return 0;
      }

      case 'disable': {
        if (rest.length > 0) {
          throw new Error(`Unexpected arguments for disable: ${rest.join(' ')}`);
        }
        const existing = loadAdminApiConfig(configPath);
        if (!existing) {
          stderr(`Admin API is not configured yet (${configPath}). Run "admin-api enable" first.`);
          return 1;
        }
        const updated: AdminApiFileConfig = {
          ...existing,
          enabled: false,
          updatedAt: new Date().toISOString(),
        };
        saveAdminApiConfigAtomic(configPath, updated);
        const signaled = signalReload();
        stdout('Admin API disabled.');
        stdout(formatReloadNote(signaled));
        return 0;
      }

      case 'rotate-prefix': {
        if (rest.length > 0) {
          throw new Error(`Unexpected arguments for rotate-prefix: ${rest.join(' ')}`);
        }
        const existing = loadAdminApiConfig(configPath);
        if (!existing) {
          stderr(`Admin API is not configured yet (${configPath}). Run "admin-api enable" first.`);
          return 1;
        }
        const pathPrefix = generateRandomPathPrefix(20);
        const updated: AdminApiFileConfig = {
          ...existing,
          pathPrefix,
          updatedAt: new Date().toISOString(),
        };
        saveAdminApiConfigAtomic(configPath, updated);
        const signaled = signalReload();
        stdout('Admin API path prefix rotated (old prefix now returns stealth 404):');
        stdout(`Endpoint: ${formatEndpointUrl(updated.host, updated.port, updated.pathPrefix)}`);
        stdout(formatReloadNote(signaled));
        return 0;
      }

      case 'rotate-secret': {
        if (rest.length > 0) {
          throw new Error(`Unexpected arguments for rotate-secret: ${rest.join(' ')}`);
        }
        const existing = loadAdminApiConfig(configPath);
        if (!existing) {
          stderr(`Admin API is not configured yet (${configPath}). Run "admin-api enable" first.`);
          return 1;
        }
        const secret = generateAdminSecret(32);
        const { salt, hash } = hashAdminSecret(secret);
        const updated: AdminApiFileConfig = {
          ...existing,
          secretSalt: salt,
          secretHash: hash,
          updatedAt: new Date().toISOString(),
        };
        saveAdminApiConfigAtomic(configPath, updated);
        const signaled = signalReload();
        stdout('Admin API secret rotated (old secret immediately returns 401; shown once only):');
        stdout(`Prefix: ${maskPathPrefix(updated.pathPrefix)}`);
        stdout(`Secret: ${secret}`);
        stdout(formatReloadNote(signaled));
        return 0;
      }

      case 'set-bind': {
        const { host, port } = parseSetBindArgs(rest);
        const existing = loadAdminApiConfig(configPath);
        if (!existing) {
          stderr(`Admin API is not configured yet (${configPath}). Run "admin-api enable" first.`);
          return 1;
        }
        const updated: AdminApiFileConfig = {
          ...existing,
          host,
          ...(port !== undefined ? { port } : {}),
          updatedAt: new Date().toISOString(),
        };
        saveAdminApiConfigAtomic(configPath, updated);
        const signaled = signalReload();
        stdout(`Admin API bind updated to ${updated.host}:${updated.port}.`);
        stdout(formatReloadNote(signaled));
        return 0;
      }

      case 'set-cors': {
        if (rest.length !== 1) {
          throw new Error('set-cors requires exactly one argument (<origin1,origin2|*> or "")');
        }
        const corsOrigins = parseCorsList(rest[0]!);
        const existing = loadAdminApiConfig(configPath);
        if (!existing) {
          stderr(`Admin API is not configured yet (${configPath}). Run "admin-api enable" first.`);
          return 1;
        }
        const updated: AdminApiFileConfig = {
          ...existing,
          corsOrigins,
          updatedAt: new Date().toISOString(),
        };
        saveAdminApiConfigAtomic(configPath, updated);
        const signaled = signalReload();
        stdout(
          `Admin API CORS origins updated: ${updated.corsOrigins.length > 0 ? updated.corsOrigins.join(', ') : '(none)'}`,
        );
        stdout(formatReloadNote(signaled));
        return 0;
      }

      case 'status': {
        if (rest.length > 0) {
          throw new Error(`Unexpected arguments for status: ${rest.join(' ')}`);
        }
        const existing = loadAdminApiConfig(configPath);
        if (!existing) {
          stdout('Admin API: not configured');
          stdout(`Config file: ${configPath}`);
          return 0;
        }
        stdout(`Admin API: ${existing.enabled ? 'enabled' : 'disabled'}`);
        stdout(`Bind: ${existing.host}:${existing.port}`);
        stdout(`Prefix: ${maskPathPrefix(existing.pathPrefix)}`);
        stdout(
          `CORS origins: ${existing.corsOrigins.length > 0 ? existing.corsOrigins.join(', ') : '(none)'}`,
        );
        stdout(`Trust proxy: ${existing.trustProxy}`);
        stdout(`Updated at: ${existing.updatedAt}`);
        stdout(`Config file: ${configPath}`);
        return 0;
      }

      default:
        stderr(`Unknown admin-api command: "${subcommand}"\n${USAGE}`);
        return 1;
    }
  } catch (err) {
    stderr(err instanceof Error ? err.message : String(err));
    return 1;
  }
}
