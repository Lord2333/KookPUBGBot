import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import {
  DEFAULT_ADMIN_API_CONFIG_PATH,
  DEFAULT_BOT_PID_FILE_PATH,
  trimToUndefined,
  type DeploymentProfile,
} from '../config/env.js';
import { maskSecret, parseMasterKey } from '../security/secret-box.js';
import { runAdminApiCli } from './admin-api-cli.js';
import {
  migrateFileConfigToPublicDb,
  parseEnvFileContent,
  upsertEnvFile,
  type MigrateToPublicResult,
} from './migrate-to-public.js';

export interface InitWizardOptions {
  cwd?: string;
  envFilePath?: string;
  dbPath?: string;
  channelsFilePath?: string;
  adminApiConfigPath?: string;
  pidFilePath?: string;
  env?: NodeJS.ProcessEnv;
  ask?: (question: string) => Promise<string>;
  output?: (line: string) => void;
  killFn?: (pid: number, signal: NodeJS.Signals) => boolean | void;
  nowIso?: () => string;
}

export interface InitWizardResult {
  deploymentProfile: DeploymentProfile;
  envFilePath: string;
  generatedMasterKey: boolean;
  migrationResult: MigrateToPublicResult | null;
  adminApiEnabled: boolean;
  adminApiExitCode: number | null;
}

function parseYesNo(raw: string, defaultYes: boolean): boolean {
  const normalized = raw.trim().toLowerCase();
  if (normalized.length === 0) {
    return defaultYes;
  }
  if (normalized === 'y' || normalized === 'yes' || normalized === '1' || normalized === 'true') {
    return true;
  }
  if (normalized === 'n' || normalized === 'no' || normalized === '0' || normalized === 'false') {
    return false;
  }
  return defaultYes;
}

function parseProfileChoice(raw: string, fallback: DeploymentProfile): DeploymentProfile {
  const normalized = raw.trim().toLowerCase();
  if (normalized.length === 0) {
    return fallback;
  }
  if (normalized === '1' || normalized === 'private') {
    return 'private';
  }
  if (normalized === '2' || normalized === 'public') {
    return 'public';
  }
  throw new Error(`无效的部署模式选择 "${raw}"，请输入 1 (private) 或 2 (public)`);
}

function normalizeIdList(raw: string): string {
  const seen = new Set<string>();
  const items: string[] = [];
  for (const part of raw.split(',')) {
    const id = part.trim();
    if (id.length > 0 && !seen.has(id)) {
      seen.add(id);
      items.push(id);
    }
  }
  return items.join(',');
}

/**
 * Interactive 5-step deployment initialization wizard using native
 * `node:readline/promises` and `node:crypto` (zero extra dependencies).
 */
export async function runInitWizard(options: InitWizardOptions = {}): Promise<InitWizardResult> {
  const cwd = options.cwd ?? process.cwd();
  const envFilePath = resolve(cwd, options.envFilePath ?? '.env');
  const fileEnv = existsSync(envFilePath)
    ? parseEnvFileContent(readFileSync(envFilePath, 'utf8'))
    : {};
  const injectedEnv = options.env ?? process.env;
  const combinedEnv: NodeJS.ProcessEnv = {
    ...fileEnv,
    ...injectedEnv,
  };

  const dbPath = options.dbPath ?? trimToUndefined(combinedEnv.DB_PATH) ?? './data/bot.sqlite';
  const channelsFilePath =
    options.channelsFilePath ??
    trimToUndefined(combinedEnv.CHANNELS_FILE_PATH) ??
    './data/channels.json';
  const resolvedChannelsPath = resolve(cwd, channelsFilePath);
  const adminApiConfigPath =
    options.adminApiConfigPath ??
    trimToUndefined(combinedEnv.ADMIN_API_CONFIG_PATH) ??
    DEFAULT_ADMIN_API_CONFIG_PATH;
  const pidFilePath =
    options.pidFilePath ??
    trimToUndefined(combinedEnv.BOT_PID_FILE_PATH) ??
    DEFAULT_BOT_PID_FILE_PATH;

  const output = options.output ?? ((line: string) => process.stdout.write(`${line}\n`));
  const rl = options.ask
    ? null
    : createInterface({ input: process.stdin, output: process.stdout });
  const ask =
    options.ask ??
    (async (question: string) => {
      return rl!.question(question);
    });

  try {
    output('=== KookPUBGBot 初始化向导 ===');

    // Step 1: Select deployment profile (private / public)
    const defaultProfile: DeploymentProfile =
      trimToUndefined(combinedEnv.DEPLOYMENT_PROFILE) === 'public' ? 'public' : 'private';
    output('[1/5] 选择部署模式：');
    output('  [1] private（自用文件模式，兼容 data/channels.json 与旧单频道 .env）');
    output('  [2] public（公开数据库模式，SQLite 为唯一真源）');
    const profileAnswer = await ask(`请选择 [1/2] (默认 ${defaultProfile === 'public' ? '2' : '1'}): `);
    const deploymentProfile = parseProfileChoice(profileAnswer, defaultProfile);

    // Step 2: Core credentials
    output('[2/5] 录入或确认基础凭据：');
    const existingBotToken = trimToUndefined(combinedEnv.KOOK_BOT_TOKEN);
    const botTokenPrompt = existingBotToken
      ? `KOOK_BOT_TOKEN (回车保留 ${maskSecret(existingBotToken)}): `
      : 'KOOK_BOT_TOKEN (必填): ';
    const botTokenInput = (await ask(botTokenPrompt)).trim();
    const kookBotToken = botTokenInput || existingBotToken;
    if (!kookBotToken) {
      throw new Error('KOOK_BOT_TOKEN 不能为空');
    }

    const existingAppId = trimToUndefined(combinedEnv.KOOK_APP_ID);
    const appIdPrompt = existingAppId
      ? `KOOK_APP_ID (可选，回车保留 ${existingAppId}): `
      : 'KOOK_APP_ID (可选，回车跳过): ';
    const appIdInput = (await ask(appIdPrompt)).trim();
    const kookAppId = appIdInput || existingAppId;

    const existingSuperAdmins = trimToUndefined(combinedEnv.SUPER_ADMIN_KOOK_IDS);
    const superAdminPrompt = existingSuperAdmins
      ? `SUPER_ADMIN_KOOK_IDS (逗号分隔，回车保留 ${existingSuperAdmins}): `
      : 'SUPER_ADMIN_KOOK_IDS (可选，逗号分隔，回车跳过): ';
    const superAdminInput = (await ask(superAdminPrompt)).trim();
    const superAdminKookIds = normalizeIdList(superAdminInput || existingSuperAdmins || '');

    // Step 3: Public-mode master key + optional one-shot migration
    let masterKeyHex: string | undefined;
    let generatedMasterKey = false;
    let migrationResult: MigrateToPublicResult | null = null;

    if (deploymentProfile === 'public') {
      output('[3/5] 公开模式密钥与数据迁库：');
      const existingMasterKeyRaw = trimToUndefined(combinedEnv.CONFIG_MASTER_KEY);
      if (!existingMasterKeyRaw) {
        masterKeyHex = randomBytes(32).toString('hex');
        generatedMasterKey = true;
        output('已自动生成新的 32 字节 CONFIG_MASTER_KEY（请立即离线妥善备份，丢失将无法解密数据库密钥！）：');
        output(`CONFIG_MASTER_KEY=${masterKeyHex}`);
      } else {
        // Validate strictly without printing existing secret value
        parseMasterKey(existingMasterKeyRaw);
        masterKeyHex = existingMasterKeyRaw;
        output('检测到现有有效的 CONFIG_MASTER_KEY（已保留）。');
      }

      const hasChannelsFile = existsSync(resolvedChannelsPath);
      const hasLegacyEnvChannel = Boolean(
        trimToUndefined(combinedEnv.KOOK_CHANNEL_ID) &&
          trimToUndefined(combinedEnv.PUBG_API_KEY),
      );
      if (hasChannelsFile || hasLegacyEnvChannel) {
        const sourceLabel = hasChannelsFile
          ? `频道配置文件 (${channelsFilePath})`
          : '旧单频道 .env 配置 (KOOK_CHANNEL_ID + PUBG_API_KEY)';
        const migrateAnswer = await ask(`检测到${sourceLabel}，是否立即迁移到公开 SQLite 数据库？ [Y/n]: `);
        if (parseYesNo(migrateAnswer, true)) {
          let importDefaultSharedKey = false;
          if (trimToUndefined(combinedEnv.PUBG_API_KEY)) {
            const shareAnswer = await ask(
              '是否同时将 .env 中的默认 PUBG_API_KEY 导入为共享 Key 池首把 Key？ [Y/n]: ',
            );
            importDefaultSharedKey = parseYesNo(shareAnswer, true);
          }

          migrationResult = migrateFileConfigToPublicDb({
            masterKey: masterKeyHex,
            dbPath,
            channelsFilePath,
            env: combinedEnv,
            cwd,
            importDefaultSharedKey,
            nowIso: options.nowIso,
          });
          output(
            `迁库完成：迁入 ${migrationResult.migratedChannelIds.length} 个频道，跳过 ${migrationResult.skippedChannelIds.length} 个频道。`,
          );
          if (migrationResult.backupPath) {
            output(`冷备文件（0600）：${migrationResult.backupPath}`);
          }
          if (migrationResult.importedSharedKeyId) {
            output(`已导入首把共享 Key ID：${migrationResult.importedSharedKeyId}`);
          } else if (migrationResult.skippedSharedKeyId) {
            output(`默认共享 Key 已存在（去重跳过）：${migrationResult.skippedSharedKeyId}`);
          }
          if (migrationResult.archivedChannelsFilePath) {
            output(`原配置文件已归档为：${migrationResult.archivedChannelsFilePath}`);
          }
        } else {
          output('已跳过自动迁库；后续可执行 `node dist/cli.js migrate-to-public` 完成迁移。');
        }
      } else {
        output('未检测到 data/channels.json 或旧单频道 .env，跳过迁库。');
      }
    } else {
      output('[3/5] private 模式无需执行公开库迁库，跳过。');
    }

    // Step 4: Optional Admin API enablement (default N)
    output('[4/5] 管理接口配置（Admin API）：');
    const enableAdminAnswer = await ask('是否开启 Admin API？ [y/N]: ');
    let adminApiEnabled = false;
    let adminApiExitCode: number | null = null;
    if (parseYesNo(enableAdminAnswer, false)) {
      const hostInput = (
        await ask('监听地址 (默认 127.0.0.1；Docker 容器内可用 0.0.0.0): ')
      ).trim();
      const portInput = (await ask('监听端口 (默认 8787): ')).trim();
      const corsInput = (
        await ask('CORS 允许来源 (可选，多个逗号分隔，留空仅本机): ')
      ).trim();

      const host = hostInput || '127.0.0.1';
      const port = portInput || '8787';
      const cliArgs = ['enable', '--host', host, '--port', port];
      if (corsInput.length > 0) {
        cliArgs.push('--cors', corsInput);
      }

      adminApiExitCode = await runAdminApiCli(cliArgs, {
        configPath: adminApiConfigPath,
        pidFilePath,
        stdout: output,
        stderr: output,
        killFn: options.killFn,
      });
      adminApiEnabled = adminApiExitCode === 0;
      if (adminApiEnabled) {
        output(
          `Docker 部署安全说明：docker-compose.yml 请锁定回环映射 "127.0.0.1:${port}:${port}"（容器内可监听 0.0.0.0），切勿直接暴露到公网 0.0.0.0:${port}:${port}。`,
        );
      }
    } else {
      output('保持 Admin API 关闭；后续可随时通过 `node dist/cli.js admin-api enable` 热开启。');
    }

    // Step 5: Write/update .env with 0600 mode (preserving unrelated keys)
    output('[5/5] 写入 .env 配置（权限 0600）...');
    const updates: Record<string, string | undefined> = {
      DEPLOYMENT_PROFILE: deploymentProfile,
      KOOK_BOT_TOKEN: kookBotToken,
      ...(kookAppId !== undefined ? { KOOK_APP_ID: kookAppId } : {}),
      ...(superAdminKookIds.length > 0 ? { SUPER_ADMIN_KOOK_IDS: superAdminKookIds } : {}),
      ...(deploymentProfile === 'public' && masterKeyHex !== undefined
        ? { CONFIG_MASTER_KEY: masterKeyHex }
        : {}),
    };
    upsertEnvFile(envFilePath, updates);

    output(`已写入 ${envFilePath}（0600，既有无关配置项已保留）。`);
    output('下一步启动指引：');
    output('  - 裸机部署：npm run build && npm start');
    output('  - Docker 部署：docker compose up -d --build');

    return {
      deploymentProfile,
      envFilePath,
      generatedMasterKey,
      migrationResult,
      adminApiEnabled,
      adminApiExitCode,
    };
  } finally {
    rl?.close();
  }
}
