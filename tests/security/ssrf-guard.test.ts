import type { LookupAddress, LookupAllOptions } from 'node:dns';
import { describe, expect, it, vi } from 'vitest';
import { Agent } from 'undici';
import {
  SsrfBlockedError,
  assertSafePublicLlmUrl,
  createSafePublicLlmDispatcher,
  isBlockedIpAddress,
  type SafeDnsLookupFn,
} from '../../src/security/ssrf-guard.js';

function makeLookup(
  impl: (hostname: string) => LookupAddress[] | Error,
): SafeDnsLookupFn {
  return (
    hostname: string,
    _options: LookupAllOptions,
    callback: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
  ) => {
    const result = impl(hostname);
    if (result instanceof Error) {
      callback(result as NodeJS.ErrnoException, []);
      return;
    }
    callback(null, result);
  };
}

describe('isBlockedIpAddress', () => {
  it('blocks all non-public IPv4 ranges', () => {
    const blocked = [
      '0.0.0.0',
      '0.10.20.30',
      '10.0.0.1',
      '10.255.255.255',
      '100.64.0.1',
      '100.127.255.255',
      '127.0.0.1',
      '127.255.255.254',
      '169.254.169.254',
      '169.254.0.1',
      '172.16.0.1',
      '172.31.255.255',
      '192.0.0.1',
      '192.0.2.1',
      '192.168.0.1',
      '192.168.255.254',
      '198.18.0.1',
      '198.19.255.255',
      '198.51.100.10',
      '203.0.113.5',
      '224.0.0.1',
      '239.255.255.255',
      '240.0.0.1',
      '255.255.255.255',
    ];

    for (const ip of blocked) {
      expect(isBlockedIpAddress(ip), `expected ${ip} to be blocked`).toBe(true);
    }
  });

  it('allows public IPv4 addresses including boundaries adjacent to blocked ranges', () => {
    const allowed = [
      '1.1.1.1',
      '8.8.8.8',
      '93.184.216.34',
      '100.63.255.255',
      '100.128.0.0',
      '172.15.255.255',
      '172.32.0.0',
      '192.0.1.1',
      '192.0.3.1',
      '198.17.255.255',
      '198.20.0.0',
      '223.255.255.255',
    ];

    for (const ip of allowed) {
      expect(isBlockedIpAddress(ip), `expected ${ip} to be allowed`).toBe(false);
    }
  });

  it('blocks all non-public IPv6 ranges including brackets, zone IDs, and IPv4-mapped forms', () => {
    const blocked = [
      '::',
      '[::]',
      '::1',
      ' [::1] ',
      '0:0:0:0:0:0:0:1',
      '::127.0.0.1',
      '::0102:0304',
      '64:ff9b::192.0.2.1',
      '64:ff9b::0102:0304',
      '100::1',
      '2001::1',
      '2001:0000:4136:e378:8000:63bf:3fff:fdd2',
      '2002:7f00:0001::',
      'fc00::1',
      'fd12:3456:789a::1',
      'FDFF:FFFF::1',
      'fe80::1',
      'fe80::1%eth0',
      '[fe80::1%lo0]',
      'febf::1',
      'ff02::1',
      'FF00::1',
      '::ffff:127.0.0.1',
      '::FFFF:127.0.0.1',
      '[::ffff:169.254.169.254]',
      '::ffff:a9fe:a9fe',
      '::ffff:7f00:1',
      '::ffff:0a00:0001',
      '0:0:0:0:0:ffff:192.168.1.1',
      '::ffff:c0a8:0101',
      '::ffff:0:0',
    ];

    for (const ip of blocked) {
      expect(isBlockedIpAddress(ip), `expected ${ip} to be blocked`).toBe(true);
    }
  });

  it('allows public IPv6 addresses and public IPv4-mapped IPv6 addresses', () => {
    const allowed = [
      '2606:4700:4700::1111',
      '[2606:4700:4700::1111]',
      '2001:4860:4860::8888',
      '2400:3200::1',
      '::ffff:93.184.216.34',
      '::ffff:0101:0101',
    ];

    for (const ip of allowed) {
      expect(isBlockedIpAddress(ip), `expected ${ip} to be allowed`).toBe(false);
    }
  });

  it('fails closed for invalid or unparseable IP strings', () => {
    const invalid = [
      '',
      '   ',
      'not-an-ip',
      '999.999.999.999',
      '127.0.0.1.5',
      '127.1',
      '0177.0.0.1',
      '127.0.0.1%eth0',
      '[::1',
      '::1]',
      'fe80:::1',
      '1::2::3',
      'localhost',
    ];

    for (const bad of invalid) {
      expect(isBlockedIpAddress(bad), `expected invalid "${bad}" to fail closed`).toBe(true);
    }
  });
});

describe('assertSafePublicLlmUrl', () => {
  it('enforces https and blocks private/local hostnames and raw blocked IPs when allowPrivateUrl is false', async () => {
    const lookupImpl = makeLookup(() => [{ address: '93.184.216.34', family: 4 }]);

    await expect(
      assertSafePublicLlmUrl('http://relay.example.com/v1', { lookupImpl }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
    await expect(
      assertSafePublicLlmUrl('ftp://relay.example.com/v1', { lookupImpl }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
    await expect(
      assertSafePublicLlmUrl('https://localhost/v1', { lookupImpl }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
    await expect(
      assertSafePublicLlmUrl('https://LOCALHOST./v1', { lookupImpl }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
    await expect(
      assertSafePublicLlmUrl('https://sub.localhost/v1', { lookupImpl }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
    await expect(
      assertSafePublicLlmUrl('https://ollama.local/v1', { lookupImpl }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
    await expect(
      assertSafePublicLlmUrl('https://service.internal./v1', { lookupImpl }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
    await expect(
      assertSafePublicLlmUrl('https://host.docker.internal/v1', { lookupImpl }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
    await expect(
      assertSafePublicLlmUrl('https://127.0.0.1/v1', { lookupImpl }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
    await expect(
      assertSafePublicLlmUrl('https://169.254.169.254/latest/meta-data/', { lookupImpl }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
    await expect(
      assertSafePublicLlmUrl('https://[::1]/v1', { lookupImpl }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
    await expect(
      assertSafePublicLlmUrl('https://[::ffff:a9fe:a9fe]/v1', { lookupImpl }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
    await expect(
      assertSafePublicLlmUrl('https://2130706433/v1', { lookupImpl }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
  });

  it('validates DNS results and rejects empty, error, or mixed public+private answers', async () => {
    const publicOnly = makeLookup(() => [{ address: '93.184.216.34', family: 4 }]);
    const parsed = await assertSafePublicLlmUrl('https://relay.example.com/v1', {
      lookupImpl: publicOnly,
    });
    expect(parsed.hostname).toBe('relay.example.com');

    const mixed = makeLookup(() => [
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ]);
    await expect(
      assertSafePublicLlmUrl('https://rebind.example.com/v1', { lookupImpl: mixed }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);

    const empty = makeLookup(() => []);
    await expect(
      assertSafePublicLlmUrl('https://empty.example.com/v1', { lookupImpl: empty }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);

    const fail = makeLookup(() => new Error('ENOTFOUND'));
    await expect(
      assertSafePublicLlmUrl('https://missing.example.com/v1', { lookupImpl: fail }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
  });

  it('skips DNS lookup when skipDnsLookup is true or when hostname is already a public IP literal', async () => {
    const lookupSpy = vi.fn(makeLookup(() => [{ address: '127.0.0.1', family: 4 }]));

    const skipped = await assertSafePublicLlmUrl('https://relay.example.com/v1', {
      skipDnsLookup: true,
      lookupImpl: lookupSpy,
    });
    expect(skipped.hostname).toBe('relay.example.com');
    expect(lookupSpy).not.toHaveBeenCalled();

    const publicIp = await assertSafePublicLlmUrl('https://93.184.216.34/v1', {
      lookupImpl: lookupSpy,
    });
    expect(publicIp.hostname).toBe('93.184.216.34');
    expect(lookupSpy).not.toHaveBeenCalled();
  });

  it('allows http and private addresses when allowPrivateUrl is true, while rejecting non-http protocols', async () => {
    const url = await assertSafePublicLlmUrl('http://127.0.0.1:11434/v1', {
      allowPrivateUrl: true,
    });
    expect(url.protocol).toBe('http:');
    expect(url.hostname).toBe('127.0.0.1');

    await expect(
      assertSafePublicLlmUrl('file:///etc/passwd', { allowPrivateUrl: true }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
    await expect(
      assertSafePublicLlmUrl('http://', { allowPrivateUrl: true }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
  });

  it('never leaks URL credentials or query strings in thrown errors', async () => {
    let err: Error | undefined;
    try {
      await assertSafePublicLlmUrl('http://alice:super-secret@localhost/v1?api_key=leak-me');
    } catch (caught) {
      err = caught as Error;
    }
    expect(err).toBeInstanceOf(SsrfBlockedError);
    expect(err?.message).not.toContain('alice');
    expect(err?.message).not.toContain('super-secret');
    expect(err?.message).not.toContain('leak-me');
  });
});

describe('createSafePublicLlmDispatcher', () => {
  it('returns an undici Agent that validates and binds the resolved IP on connect (both single and all lookup modes)', async () => {
    const calls: string[] = [];
    let flipToPrivate = false;
    const lookupImpl: SafeDnsLookupFn = (hostname, _options, callback) => {
      calls.push(hostname);
      if (flipToPrivate) {
        callback(null, [{ address: '127.0.0.1', family: 4 }]);
        return;
      }
      callback(null, [
        { address: '93.184.216.34', family: 4 },
        { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
      ]);
    };

    const dispatcher = createSafePublicLlmDispatcher({ lookupImpl });
    expect(dispatcher).toBeInstanceOf(Agent);

    // Inspect the safeLookup indirectly by verifying createSafePublicLlmDispatcher produces a working Agent
    await dispatcher.close();
    expect(calls).toHaveLength(0);

    // Also verify runtime behavior through the exposed connect lookup helper if attached via factory test helper
    flipToPrivate = true;
    const { createSafeDnsLookup } = await import('../../src/security/ssrf-guard.js');
    const safeLookup = createSafeDnsLookup(lookupImpl);

    await new Promise<void>((resolve, reject) => {
      safeLookup('rebind.example.com', { all: true }, (err) => {
        if (err instanceof SsrfBlockedError) {
          resolve();
        } else {
          reject(new Error(`Expected SsrfBlockedError, got ${String(err)}`));
        }
      });
    });

    // Single-result callback mode on public IP
    flipToPrivate = false;
    const singleResult = await new Promise<{ address: string | LookupAddress[]; family?: number }>(
      (resolve, reject) => {
        safeLookup('relay.example.com', {}, (err, address, family) => {
          if (err) {
            reject(err);
            return;
          }
          resolve({ address, family });
        });
      },
    );
    expect(singleResult.address).toBe('93.184.216.34');
    expect(singleResult.family).toBe(4);

    // { all: true } callback mode on public IPs
    const allResult = await new Promise<string | LookupAddress[]>((resolve, reject) => {
      safeLookup('relay.example.com', { all: true }, (err, addresses) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(addresses);
      });
    });
    expect(allResult).toEqual([
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ]);

    // Blocked hostname rejected before DNS lookup
    const beforeCount = calls.length;
    await new Promise<void>((resolve, reject) => {
      safeLookup('host.docker.internal', {}, (err) => {
        if (err instanceof SsrfBlockedError) {
          resolve();
        } else {
          reject(new Error(`Expected SsrfBlockedError, got ${String(err)}`));
        }
      });
    });
    expect(calls.length).toBe(beforeCount);
  });

  it('rejects DNS rebinding when a later lookup returns a private IP alongside a public IP', async () => {
    const { createSafeDnsLookup } = await import('../../src/security/ssrf-guard.js');
    const lookupImpl = makeLookup(() => [
      { address: '93.184.216.34', family: 4 },
      { address: '169.254.169.254', family: 4 },
    ]);
    const safeLookup = createSafeDnsLookup(lookupImpl);

    await new Promise<void>((resolve, reject) => {
      safeLookup('mixed.example.com', { family: 4 }, (err) => {
        if (err instanceof SsrfBlockedError) {
          resolve();
        } else {
          reject(new Error(`Expected SsrfBlockedError, got ${String(err)}`));
        }
      });
    });
  });

  it('blocks dispatcher HTTP requests to DNS-rebound private IPs without ever connecting', async () => {
    const { fetch: undiciFetch } = await import('undici');
    const lookupImpl = makeLookup(() => [{ address: '127.0.0.1', family: 4 }]);
    const dispatcher = createSafePublicLlmDispatcher({ lookupImpl });

    try {
      await expect(
        undiciFetch('https://rebind-attack.example.com/v1/chat/completions', {
          dispatcher,
          redirect: 'error',
        }),
      ).rejects.toSatisfy((err: unknown) => {
        if (err instanceof SsrfBlockedError) {
          return true;
        }
        return (
          err instanceof Error &&
          err.cause instanceof SsrfBlockedError
        );
      });
    } finally {
      await dispatcher.close();
    }
  });
});
