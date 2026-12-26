#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runAdminApiCli } from './cli/admin-api-cli.js';
import { runInitWizard } from './cli/init-wizard.js';
import {
  migrateFileConfigToPublicDb,
  parseEnvFileContent,
} from './cli/migrate-to-public.js';
import { trimToUndefined } from './config/env.js';

export interface UnifiedCliOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  envFilePath?: string;
  stdout?: (msg: string) => void;
  stderr?: (msg: string) => void;
  ask?: (question: string) => Promise<string>;
  killFn?: (pid: number, signal: NodeJS.Signals) => boolean | void;
}

const CLI_USAGE = `KookPUBGBot CLI 用法：
  init                                                         启动交互式部署初始化向导
  admin-api <subcommand...>                                    管理 Admin API 配置（enable/disable/rotate-prefix/rotate-secret/set-bind/set-cors/status）
  migrate-to-public [--channels <path>] [--db <path>] [--no-shared-key] [--env-file <path>] [--conflict <skip|update>] [--no-archive]
                                                               将文件/旧 .env 频道配置一次性迁移至公开 SQLite 数据库`;

interface MigrateFlags {
  channelsFilePath?: string;
  dbPath?: string;
  envFilePath?: string;
  importDefaultSharedKey: boolean;
  onConflict: 'skip' | 'update';
  archiveChannelsFile: boolean;
  help: boolean;
}

function parseMigrateFlags(args: string[]): MigrateFlags {
  const flags: MigrateFlags = {
    importDefaultSharedKey: true,
    onConflict: 'skip',
    archiveChannelsFile: true,
    help: false,
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--help' || arg === '-h') {
      flags.help = true;
    } else if (arg === '--channels') {
      const next = args[++i];
      if (!next) {
        throw new Error('参数 --channels 缺少文件路径');
      }
      flags.channelsFilePath = next;
    } else if (arg.startsWith('--channels=')) {
      flags.channelsFilePath = arg.slice('--channels='.length);
    } else if (arg === '--db') {
      const next = args[++i];
      if (!next) {
        throw new Error('参数 --db 缺少数据库路径');
      }
      flags.dbPath = next;
    } else if (arg.startsWith('--db=')) {
      flags.dbPath = arg.slice('--db='.length);
    } else if (arg === '--env-file') {
      const next = args[++i];
      if (!next) {
        throw new Error('参数 --env-file 缺少文件路径');
      }
      flags.envFilePath = next;
    } else if (arg.startsWith('--env-file=')) {
      flags.envFilePath = arg.slice('--env-file='.length);
    } else if (arg === '--conflict') {
      const next = args[++i];
      if (next !== 'skip' && next !== 'update') {
        throw new Error(`参数 --conflict 无效："${next ?? ''}"（仅支持 skip 或 update）`);
      }
      flags.onConflict = next;
    } else if (arg.startsWith('--conflict=')) {
      const val = arg.slice('--conflict='.length);
      if (val !== 'skip' && val !== 'update') {
        throw new Error(`参数 --conflict 无效："${val}"（仅支持 skip 或 update）`);
      }
      flags.onConflict = val;
    } else if (arg === '--no-shared-key') {
      flags.importDefaultSharedKey = false;
    } else if (arg === '--no-archive') {
      flags.archiveChannelsFile = false;
    } else {
      throw new Error(`migrate-to-public 未知参数："${arg}"`);
    }
  }

  return flags;
}

export async function runCli(
  args: string[],
  options: UnifiedCliOptions = {},
): Promise<number> {
  const stdout = options.stdout ?? ((msg: string) => process.stdout.write(`${msg}\n`));
  const stderr = options.stderr ?? ((msg: string) => process.stderr.write(`${msg}\n`));
  const cwd = options.cwd ?? process.cwd();
  const baseEnv = options.env ?? process.env;

  const [command, ...rest] = args;
  if (!command) {
    stderr(`缺少命令。\n${CLI_USAGE}`);
    return 1;
  }
  if (command === '--help' || command === '-h' || command === 'help') {
    stdout(CLI_USAGE);
    return 0;
  }

  try {
    switch (command) {
      case 'init': {
        await runInitWizard({
          cwd,
          env: baseEnv,
          envFilePath: options.envFilePath,
          ask: options.ask,
          output: stdout,
          killFn: options.killFn,
        });
        return 0;
      }

      case 'admin-api': {
        return runAdminApiCli(rest, {
          configPath: trimToUndefined(baseEnv.ADMIN_API_CONFIG_PATH),
          pidFilePath: trimToUndefined(baseEnv.BOT_PID_FILE_PATH),
          stdout,
          stderr,
          killFn: options.killFn,
        });
      }

      case 'migrate-to-public': {
        const flags = parseMigrateFlags(rest);
        if (flags.help) {
          stdout(CLI_USAGE);
          return 0;
        }
        const envFilePath = flags.envFilePath ?? options.envFilePath ?? '.env';
        const resolvedEnvPath = resolve(cwd, envFilePath);
        const fileEnv = existsSync(resolvedEnvPath)
          ? parseEnvFileContent(readFileSync(resolvedEnvPath, 'utf8'))
          : {};
        const effectiveEnv: NodeJS.ProcessEnv = {
          ...fileEnv,
          ...baseEnv,
        };
        const masterKey = trimToUndefined(effectiveEnv.CONFIG_MASTER_KEY);
        if (!masterKey) {
          stderr('缺少 CONFIG_MASTER_KEY，请在 .env 或环境变量中配置 64 位 hex（或 44 位 base64）主密钥。');
          return 1;
        }
        const dbPath =
          flags.dbPath ?? trimToUndefined(effectiveEnv.DB_PATH) ?? './data/bot.sqlite';
        const channelsFilePath =
          flags.channelsFilePath ??
          trimToUndefined(effectiveEnv.CHANNELS_FILE_PATH) ??
          './data/channels.json';

        const report = migrateFileConfigToPublicDb({
          masterKey,
          dbPath,
          channelsFilePath,
          env: effectiveEnv,
          cwd,
          importDefaultSharedKey: flags.importDefaultSharedKey,
          onConflict: flags.onConflict,
          archiveChannelsFile: flags.archiveChannelsFile,
        });

        stdout('迁库完成：');
        stdout(
          `  已迁入频道 (${report.migratedChannelIds.length}): ${report.migratedChannelIds.length > 0 ? report.migratedChannelIds.join(', ') : '(无)'}`,
        );
        stdout(
          `  已跳过频道 (${report.skippedChannelIds.length}): ${report.skippedChannelIds.length > 0 ? report.skippedChannelIds.join(', ') : '(无)'}`,
        );
        stdout(`  冷备文件: ${report.backupPath ?? '(新建库，无需冷备)'}`);
        if (report.importedSharedKeyId) {
          stdout(`  导入共享 Key ID: ${report.importedSharedKeyId}`);
        } else if (report.skippedSharedKeyId) {
          stdout(`  共享 Key 去重跳过: ${report.skippedSharedKeyId}`);
        } else {
          stdout('  导入共享 Key: (未导入)');
        }
        stdout(`  归档配置文件: ${report.archivedChannelsFilePath ?? '(无)'}`);
        for (const warning of report.warnings) {
          stdout(`  警告: ${warning}`);
        }
        return 0;
      }

      default:
        stderr(`未知命令："${command}"\n${CLI_USAGE}`);
        return 1;
    }
  } catch (error) {
    stderr(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
