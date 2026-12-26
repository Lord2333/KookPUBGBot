import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AdminApiConfigWatcher,
  generateAdminSecret,
  generateRandomPathPrefix,
  hashAdminSecret,
  loadAdminApiConfig,
  maskPathPrefix,
  removeBotPidFile,
  saveAdminApiConfigAtomic,
  signalRunningBotReload,
  timingSafeEqualPrefix,
  verifyAdminSecret,
  writeBotPidFile,
  type AdminApiFileConfig,
} from '../../src/admin/admin-config.js';
import { runAdminApiCli } from '../../src/cli/admin-api-cli.js';

describe('admin-config crypto and persistence helpers', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'kook-admin-cfg-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
    vi.useRealTimers();
  });

  it('generates valid random path prefixes, high-entropy secrets, and masks prefixes safely', () => {
    const prefix = generateRandomPathPrefix();
    expect(prefix).toMatch(/^[a-z0-9]{20}$/);

    const p16 = generateRandomPathPrefix(16);
    const p24 = generateRandomPathPrefix(24);
    expect(p16).toMatch(/^[a-z0-9]{16}$/);
    expect(p24).toMatch(/^[a-z0-9]{24}$/);
    expect(() => generateRandomPathPrefix(15)).toThrow();
    expect(() => generateRandomPathPrefix(25)).toThrow();

    const secret = generateAdminSecret();
    expect(secret).toMatch(/^[A-Za-z0-9_-]{32}$/);
    const secret48 = generateAdminSecret(48);
    expect(secret48).toMatch(/^[A-Za-z0-9_-]{48}$/);
    expect(generateAdminSecret()).not.toBe(secret);

    expect(maskPathPrefix('k8m3p9x2v7q4n1r6abcd')).toBe('k8m3...abcd');
    expect(maskPathPrefix('short')).toBe('****');
  });

  it('hashes and verifies admin secrets with scrypt and timing-safe comparisons', () => {
    const secret = generateAdminSecret(32);
    const { salt, hash } = hashAdminSecret(secret);
    expect(salt).toMatch(/^[a-f0-9]{32}$/);
    expect(hash).toMatch(/^[a-f0-9]{128}$/);

    expect(verifyAdminSecret(secret, salt, hash)).toBe(true);
    expect(verifyAdminSecret(`${secret}x`, salt, hash)).toBe(false);
    expect(verifyAdminSecret(secret, '0'.repeat(32), hash)).toBe(false);
    expect(verifyAdminSecret(secret, salt, 'not-a-hex-hash')).toBe(false);

    // Separate salts produce different hashes for the same secret
    const second = hashAdminSecret(secret);
    expect(second.salt).not.toBe(salt);
    expect(second.hash).not.toBe(hash);

    expect(timingSafeEqualPrefix('k8m3p9x2v7q4n1r6', 'k8m3p9x2v7q4n1r6')).toBe(true);
    expect(timingSafeEqualPrefix('k8m3p9x2v7q4n1r6', 'k8m3p9x2v7q4n1r7')).toBe(false);
    expect(timingSafeEqualPrefix('short', 'k8m3p9x2v7q4n1r6')).toBe(false);
    expect(timingSafeEqualPrefix('', '')).toBe(false);
  });

  it('atomically saves admin-api.json with 0600 mode and no leftover temp files', () => {
    const dir = makeTempDir();
    const configPath = join(dir, 'nested', 'admin-api.json');
    const { salt, hash } = hashAdminSecret('super-secret-value');
    const cfg: AdminApiFileConfig = {
      version: 1,
      enabled: true,
      host: '127.0.0.1',
      port: 8787,
      pathPrefix: 'k8m3p9x2v7q4n1r6abcd',
      secretSalt: salt,
      secretHash: hash,
      corsOrigins: ['https://admin.example.com'],
      trustProxy: false,
      updatedAt: new Date().toISOString(),
    };

    expect(loadAdminApiConfig(configPath)).toBeNull();

    saveAdminApiConfigAtomic(configPath, cfg);
    expect(existsSync(configPath)).toBe(true);
    expect(statSync(configPath).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(dir, 'nested'))).toEqual(['admin-api.json']);
    expect(loadAdminApiConfig(configPath)).toEqual(cfg);

    // Overwrite atomically keeps 0600 even if existing file had looser perms
    chmodSync(configPath, 0o644);
    const updated = { ...cfg, enabled: false, updatedAt: new Date().toISOString() };
    saveAdminApiConfigAtomic(configPath, updated);
    expect(statSync(configPath).mode & 0o777).toBe(0o600);
    expect(loadAdminApiConfig(configPath)).toEqual(updated);
    expect(readdirSync(join(dir, 'nested'))).toEqual(['admin-api.json']);
  });

  it('rejects malformed admin-api.json without leaking sensitive fields', () => {
    const dir = makeTempDir();
    const configPath = join(dir, 'admin-api.json');
    const leakyPrefix = 'secretprefix12345678';
    writeFileSync(
      configPath,
      JSON.stringify({
        version: 1,
        enabled: true,
        host: '127.0.0.1',
        port: 99999,
        pathPrefix: leakyPrefix,
        secretSalt: '0'.repeat(32),
        secretHash: 'a'.repeat(128),
        corsOrigins: [],
        trustProxy: false,
        updatedAt: new Date().toISOString(),
      }),
    );

    let thrown: Error | undefined;
    try {
      loadAdminApiConfig(configPath);
    } catch (err) {
      thrown = err as Error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown?.message).toMatch(/schema|invalid/i);
    expect(thrown?.message).not.toContain(leakyPrefix);
    expect(thrown?.message).not.toContain('a'.repeat(128));
  });

  it('manages bot.pid lifecycle and sends SIGHUP safely', () => {
    const dir = makeTempDir();
    const pidPath = join(dir, 'data', 'bot.pid');

    expect(signalRunningBotReload(pidPath)).toBe(false);

    writeBotPidFile(pidPath, 424242);
    expect(readFileSync(pidPath, 'utf8').trim()).toBe('424242');
    expect(statSync(pidPath).mode & 0o777).toBe(0o600);

    const killSpy = vi.fn(() => true);
    expect(signalRunningBotReload(pidPath, { killFn: killSpy })).toBe(true);
    expect(killSpy).toHaveBeenCalledWith(424242, 'SIGHUP');

    const failingKill = vi.fn(() => {
      throw new Error('ESRCH');
    });
    expect(signalRunningBotReload(pidPath, { killFn: failingKill })).toBe(false);

    // Invalid pid content returns false silently
    writeFileSync(pidPath, 'not-a-pid');
    expect(signalRunningBotReload(pidPath, { killFn: killSpy })).toBe(false);

    removeBotPidFile(pidPath);
    expect(existsSync(pidPath)).toBe(false);
    // Removing missing file is a no-op
    expect(() => removeBotPidFile(pidPath)).not.toThrow();
  });

  it('detects atomic file creation, updates, deletion, and explicit triggerReload via stat polling (RF-8)', async () => {
    const dir = makeTempDir();
    const configPath = join(dir, 'admin-api.json');
    const events: Array<AdminApiFileConfig | null> = [];
    const errors: unknown[] = [];

    const watcher = new AdminApiConfigWatcher({
      configPath,
      pollIntervalMs: 30,
      onChange: (cfg) => {
        events.push(cfg);
      },
      onError: (err) => {
        errors.push(err);
      },
    });

    watcher.start();
    try {
      const waitFor = async (predicate: () => boolean, timeoutMs = 1000) => {
        const deadline = Date.now() + timeoutMs;
        while (!predicate()) {
          if (Date.now() > deadline) {
            throw new Error(`Timed out waiting for watcher condition (events=${events.length})`);
          }
          await new Promise((r) => setTimeout(r, 15));
        }
      };

      const { salt, hash } = hashAdminSecret('watch-secret-1');
      const cfg1: AdminApiFileConfig = {
        version: 1,
        enabled: true,
        host: '127.0.0.1',
        port: 8787,
        pathPrefix: 'abcdefghijklmnop1234',
        secretSalt: salt,
        secretHash: hash,
        corsOrigins: [],
        trustProxy: false,
        updatedAt: new Date().toISOString(),
      };
      saveAdminApiConfigAtomic(configPath, cfg1);
      await waitFor(() => events.length === 1);
      expect(events[0]).toEqual(cfg1);

      const cfg2: AdminApiFileConfig = {
        ...cfg1,
        pathPrefix: 'zyxwvutsrqponmlk9876',
        updatedAt: new Date(Date.now() + 1000).toISOString(),
      };
      saveAdminApiConfigAtomic(configPath, cfg2);
      await waitFor(() => events.length === 2);
      expect(events[1]?.pathPrefix).toBe('zyxwvutsrqponmlk9876');

      // Explicit triggerReload forces immediate callback
      await watcher.triggerReload();
      expect(events).toHaveLength(3);
      expect(events[2]?.pathPrefix).toBe('zyxwvutsrqponmlk9876');

      // Transient invalid JSON invokes onError without stopping watcher
      writeFileSync(configPath, '{corrupt');
      await waitFor(() => errors.length === 1);

      // Recovery on valid save
      const cfg3: AdminApiFileConfig = { ...cfg2, enabled: false };
      saveAdminApiConfigAtomic(configPath, cfg3);
      await waitFor(() => events.length === 4);
      expect(events[3]?.enabled).toBe(false);

      // Deletion emits null
      rmSync(configPath);
      await waitFor(() => events.length === 5);
      expect(events[4]).toBeNull();
    } finally {
      watcher.stop();
    }

    // No further events after stop
    const countAfterStop = events.length;
    saveAdminApiConfigAtomic(configPath, {
      version: 1,
      enabled: true,
      host: '127.0.0.1',
      port: 8787,
      pathPrefix: 'afterstop1234567890a',
      ...(() => {
        const pair = hashAdminSecret('x');
        return { secretSalt: pair.salt, secretHash: pair.hash };
      })(),
      corsOrigins: [],
      trustProxy: false,
      updatedAt: new Date().toISOString(),
    });
    await new Promise((r) => setTimeout(r, 80));
    expect(events.length).toBe(countAfterStop);
  });
});

describe('runAdminApiCli', () => {
  const tempDirs: string[] = [];

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'kook-admin-cli-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function createRunner(dir: string, killSpy = vi.fn(() => true)) {
    const configPath = join(dir, 'admin-api.json');
    const pidFilePath = join(dir, 'bot.pid');
    mkdirSync(dir, { recursive: true });
    writeBotPidFile(pidFilePath, 31337);

    const run = async (args: string[]) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runAdminApiCli(args, {
        configPath,
        pidFilePath,
        stdout: (m) => out.push(m),
        stderr: (m) => err.push(m),
        killFn: killSpy,
      });
      return { code, stdout: out.join('\n'), stderr: err.join('\n') };
    };

    return { configPath, pidFilePath, killSpy, run };
  }

  it('handles all 7 subcommands, atomic 0600 writes, SIGHUP notifications, and zero plaintext leak in status (RF-8)', async () => {
    const dir = makeTempDir();
    const { configPath, killSpy, run } = createRunner(dir);

    // status before enable
    const initialStatus = await run(['status']);
    expect(initialStatus.code).toBe(0);
    expect(initialStatus.stdout).toMatch(/not configured/i);

    // enable (first time generates prefix + secret and prints once)
    const enabled = await run([
      'enable',
      '--port',
      '9876',
      '--host',
      '127.0.0.1',
      '--cors',
      'https://panel.pages.dev/,http://localhost:5173',
      '--trust-proxy',
    ]);
    expect(enabled.code).toBe(0);
    expect(statSync(configPath).mode & 0o777).toBe(0o600);
    expect(killSpy).toHaveBeenCalledTimes(1);
    expect(killSpy).toHaveBeenLastCalledWith(31337, 'SIGHUP');

    const cfg1 = loadAdminApiConfig(configPath)!;
    expect(cfg1.enabled).toBe(true);
    expect(cfg1.host).toBe('127.0.0.1');
    expect(cfg1.port).toBe(9876);
    expect(cfg1.pathPrefix).toMatch(/^[a-z0-9]{20}$/);
    expect(cfg1.corsOrigins).toEqual(['https://panel.pages.dev', 'http://localhost:5173']);
    expect(cfg1.trustProxy).toBe(true);

    // Extract printed secret from enable output and confirm hash matches
    const secretMatch = /Secret:\s*([A-Za-z0-9_-]{32})/.exec(enabled.stdout);
    expect(secretMatch).not.toBeNull();
    const initialSecret = secretMatch![1]!;
    expect(enabled.stdout).toContain(`http://127.0.0.1:9876/${cfg1.pathPrefix}`);
    expect(verifyAdminSecret(initialSecret, cfg1.secretSalt, cfg1.secretHash)).toBe(true);

    // status MUST NOT leak full prefix, secret, salt, or hash
    const statusRes = await run(['status']);
    expect(statusRes.code).toBe(0);
    expect(statusRes.stdout).toContain('enabled');
    expect(statusRes.stdout).toContain('127.0.0.1:9876');
    expect(statusRes.stdout).toContain(maskPathPrefix(cfg1.pathPrefix));
    expect(statusRes.stdout).toContain('https://panel.pages.dev');
    expect(statusRes.stdout).not.toContain(cfg1.pathPrefix);
    expect(statusRes.stdout).not.toContain(initialSecret);
    expect(statusRes.stdout).not.toContain(cfg1.secretSalt);
    expect(statusRes.stdout).not.toContain(cfg1.secretHash);

    // disable
    const disabled = await run(['disable']);
    expect(disabled.code).toBe(0);
    expect(loadAdminApiConfig(configPath)?.enabled).toBe(false);
    expect(killSpy).toHaveBeenCalledTimes(2);

    // re-enable keeps existing prefix & secret hash, does not reprint secret
    const reenabled = await run(['enable']);
    expect(reenabled.code).toBe(0);
    const cfgRe = loadAdminApiConfig(configPath)!;
    expect(cfgRe.enabled).toBe(true);
    expect(cfgRe.pathPrefix).toBe(cfg1.pathPrefix);
    expect(cfgRe.secretHash).toBe(cfg1.secretHash);
    expect(reenabled.stdout).not.toContain(cfg1.pathPrefix);
    expect(reenabled.stdout).not.toContain(initialSecret);

    // rotate-prefix
    const rotPrefix = await run(['rotate-prefix']);
    expect(rotPrefix.code).toBe(0);
    const cfg2 = loadAdminApiConfig(configPath)!;
    expect(cfg2.pathPrefix).not.toBe(cfg1.pathPrefix);
    expect(cfg2.pathPrefix).toMatch(/^[a-z0-9]{20}$/);
    expect(rotPrefix.stdout).toContain(cfg2.pathPrefix);
    expect(rotPrefix.stdout).not.toContain(initialSecret);
    expect(cfg2.secretHash).toBe(cfg1.secretHash);

    // rotate-secret
    const rotSecret = await run(['rotate-secret']);
    expect(rotSecret.code).toBe(0);
    const cfg3 = loadAdminApiConfig(configPath)!;
    const newSecretMatch = /Secret:\s*([A-Za-z0-9_-]{32})/.exec(rotSecret.stdout);
    expect(newSecretMatch).not.toBeNull();
    const newSecret = newSecretMatch![1]!;
    expect(newSecret).not.toBe(initialSecret);
    expect(verifyAdminSecret(newSecret, cfg3.secretSalt, cfg3.secretHash)).toBe(true);
    expect(verifyAdminSecret(initialSecret, cfg3.secretSalt, cfg3.secretHash)).toBe(false);
    expect(rotSecret.stdout).not.toContain(cfg2.pathPrefix);
    expect(rotSecret.stdout).toContain(maskPathPrefix(cfg2.pathPrefix));

    // set-bind
    const bound = await run(['set-bind', '0.0.0.0', '--port', '8899']);
    expect(bound.code).toBe(0);
    const cfg4 = loadAdminApiConfig(configPath)!;
    expect(cfg4.host).toBe('0.0.0.0');
    expect(cfg4.port).toBe(8899);

    // set-cors with wildcard
    const corsWild = await run(['set-cors', '*']);
    expect(corsWild.code).toBe(0);
    expect(loadAdminApiConfig(configPath)?.corsOrigins).toEqual(['*']);

    // set-cors with clear / empty
    const corsClear = await run(['set-cors', '']);
    expect(corsClear.code).toBe(0);
    expect(loadAdminApiConfig(configPath)?.corsOrigins).toEqual([]);

    // Final status reflects latest masked state
    const finalStatus = await run(['status']);
    expect(finalStatus.code).toBe(0);
    expect(finalStatus.stdout).toContain('0.0.0.0:8899');
    expect(finalStatus.stdout).toContain(maskPathPrefix(cfg2.pathPrefix));
    expect(finalStatus.stdout).not.toContain(cfg2.pathPrefix);
    expect(finalStatus.stdout).not.toContain(newSecret);
  });

  it('rejects invalid flags, missing config on mutating commands, and invalid CORS origins', async () => {
    const dir = makeTempDir();
    const { run } = createRunner(dir);

    expect((await run([])).code).toBe(1);
    expect((await run(['unknown'])).code).toBe(1);
    expect((await run(['disable'])).code).toBe(1);
    expect((await run(['rotate-prefix'])).code).toBe(1);
    expect((await run(['rotate-secret'])).code).toBe(1);
    expect((await run(['set-bind', '127.0.0.1'])).code).toBe(1);
    expect((await run(['set-cors', '*'])).code).toBe(1);

    expect((await run(['enable', '--port', '70000'])).code).toBe(1);
    expect((await run(['enable', '--cors', 'ftp://bad.example.com'])).code).toBe(1);
    expect((await run(['enable', '--bogus'])).code).toBe(1);

    expect((await run(['enable', '--host', '0.0.0.0'])).code).toBe(0);
    expect((await run(['set-bind', 'http://127.0.0.1'])).code).toBe(1);
    expect((await run(['set-bind', '127.0.0.1', '--port', '0'])).code).toBe(1);
    expect((await run(['set-cors', 'https://a.com/path'])).code).toBe(1);
    expect((await run(['set-cors', '*,https://a.com'])).code).toBe(1);
  });
});
