import dns, { type LookupAddress, type LookupAllOptions, type LookupOptions } from 'node:dns';
import net, { type LookupFunction } from 'node:net';
import { Agent, type Dispatcher } from 'undici';

export type SafeDnsLookupFn = (
  hostname: string,
  options: LookupAllOptions,
  callback: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
) => void;

export interface AssertSafePublicLlmUrlOptions {
  allowPrivateUrl?: boolean;
  lookupImpl?: SafeDnsLookupFn;
  skipDnsLookup?: boolean;
}

export interface CreateSafePublicLlmDispatcherOptions {
  lookupImpl?: SafeDnsLookupFn;
}

export class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfBlockedError';
  }
}

interface Ipv4Cidr {
  network: number;
  mask: number;
}

function cidr(a: number, b: number, c: number, d: number, prefix: number): Ipv4Cidr {
  const network = (((a << 24) | (b << 16) | (c << 8) | d) >>> 0);
  const mask = prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0);
  return { network: (network & mask) >>> 0, mask };
}

const BLOCKED_IPV4_CIDRS: readonly Ipv4Cidr[] = [
  cidr(0, 0, 0, 0, 8), // Current network
  cidr(10, 0, 0, 0, 8), // RFC1918
  cidr(100, 64, 0, 0, 10), // CGNAT
  cidr(127, 0, 0, 0, 8), // Loopback
  cidr(169, 254, 0, 0, 16), // Link-local / Cloud metadata
  cidr(172, 16, 0, 0, 12), // RFC1918
  cidr(192, 0, 0, 0, 24), // IETF Protocol Assignments
  cidr(192, 0, 2, 0, 24), // TEST-NET-1
  cidr(192, 168, 0, 0, 16), // RFC1918
  cidr(198, 18, 0, 0, 15), // Benchmarking
  cidr(198, 51, 100, 0, 24), // TEST-NET-2
  cidr(203, 0, 113, 0, 24), // TEST-NET-3
  cidr(224, 0, 0, 0, 4), // Multicast
  cidr(240, 0, 0, 0, 4), // Reserved
  cidr(255, 255, 255, 255, 32), // Limited broadcast
];

function parseIpv4ToInt(ip: string): number | null {
  if (!net.isIPv4(ip)) {
    return null;
  }
  const parts = ip.split('.');
  if (parts.length !== 4) {
    return null;
  }
  let result = 0;
  for (const part of parts) {
    const octet = Number.parseInt(part, 10);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) {
      return null;
    }
    result = ((result << 8) | octet) >>> 0;
  }
  return result >>> 0;
}

function isBlockedIpv4Int(value: number): boolean {
  const unsigned = value >>> 0;
  for (const range of BLOCKED_IPV4_CIDRS) {
    if (((unsigned & range.mask) >>> 0) === range.network) {
      return true;
    }
  }
  return false;
}

function parseIpv6ToHextets(ip: string): number[] | null {
  if (!net.isIPv6(ip)) {
    return null;
  }

  let normalized = ip;
  const lastColon = normalized.lastIndexOf(':');
  // Handle embedded IPv4 tail (e.g. ::ffff:127.0.0.1, 64:ff9b::192.0.2.1)
  if (lastColon !== -1 && normalized.slice(lastColon + 1).includes('.')) {
    const v4Part = normalized.slice(lastColon + 1);
    const v4Int = parseIpv4ToInt(v4Part);
    if (v4Int === null) {
      return null;
    }
    const high = (v4Int >>> 16) & 0xffff;
    const low = v4Int & 0xffff;
    normalized = `${normalized.slice(0, lastColon + 1)}${high.toString(16)}:${low.toString(16)}`;
  }

  const doubleColonParts = normalized.split('::');
  if (doubleColonParts.length > 2) {
    return null;
  }

  const parseGroup = (segment: string): number[] | null => {
    if (segment.length === 0) {
      return [];
    }
    const tokens = segment.split(':');
    const out: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) {
        return null;
      }
      out.push(Number.parseInt(token, 16));
    }
    return out;
  };

  if (doubleColonParts.length === 2) {
    const left = parseGroup(doubleColonParts[0]!);
    const right = parseGroup(doubleColonParts[1]!);
    if (left === null || right === null) {
      return null;
    }
    const missing = 8 - (left.length + right.length);
    if (missing < 1) {
      return null;
    }
    return [...left, ...new Array<number>(missing).fill(0), ...right];
  }

  const all = parseGroup(doubleColonParts[0]!);
  if (all === null || all.length !== 8) {
    return null;
  }
  return all;
}

function isBlockedIpv6Hextets(h: readonly number[]): boolean {
  const h0 = h[0]!;
  const h1 = h[1]!;
  const h2 = h[2]!;
  const h3 = h[3]!;
  const h4 = h[4]!;
  const h5 = h[5]!;
  const h6 = h[6]!;
  const h7 = h[7]!;

  // ::/96 (covers ::/128, ::1/128, and IPv4-compatible IPv6 addresses)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return true;
  }

  // ::ffff:0:0/96 (IPv4-mapped IPv6): extract mapped IPv4 and check IPv4 rules
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
    const mappedIpv4 = (((h6 << 16) | h7) >>> 0);
    return isBlockedIpv4Int(mappedIpv4);
  }

  // 64:ff9b::/96 (NAT64 well-known prefix)
  if (h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return true;
  }

  // 100::/64 (Discard-Only)
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) {
    return true;
  }

  // 2001::/32 (Teredo)
  if (h0 === 0x2001 && h1 === 0x0000) {
    return true;
  }

  // 2002::/16 (6to4)
  if (h0 === 0x2002) {
    return true;
  }

  // fc00::/7 (Unique Local Address)
  if ((h0 & 0xfe00) === 0xfc00) {
    return true;
  }

  // fe80::/10 (Link-local)
  if ((h0 & 0xffc0) === 0xfe80) {
    return true;
  }

  // ff00::/8 (Multicast)
  if ((h0 & 0xff00) === 0xff00) {
    return true;
  }

  return false;
}

function normalizeIpCandidate(rawIp: string): string | null {
  if (typeof rawIp !== 'string') {
    return null;
  }
  let candidate = rawIp.trim();
  if (candidate.length === 0) {
    return null;
  }

  if (candidate.startsWith('[') && candidate.endsWith(']')) {
    candidate = candidate.slice(1, -1);
  } else if (candidate.includes('[') || candidate.includes(']')) {
    return null;
  }

  const zoneIdx = candidate.indexOf('%');
  if (zoneIdx !== -1) {
    const base = candidate.slice(0, zoneIdx);
    // Scope/zone identifiers are only valid on IPv6 literals.
    if (!base.includes(':')) {
      return null;
    }
    candidate = base;
  }

  return candidate.toLowerCase();
}

/**
 * Returns true if rawIp is non-public, reserved, loopback, link-local,
 * private, or invalid/unparseable (fail-closed).
 */
export function isBlockedIpAddress(rawIp: string): boolean {
  const normalized = normalizeIpCandidate(rawIp);
  if (normalized === null || normalized.length === 0) {
    return true;
  }

  const ipv4Int = parseIpv4ToInt(normalized);
  if (ipv4Int !== null) {
    return isBlockedIpv4Int(ipv4Int);
  }

  const ipv6Hextets = parseIpv6ToHextets(normalized);
  if (ipv6Hextets !== null) {
    return isBlockedIpv6Hextets(ipv6Hextets);
  }

  // Fail closed on any invalid/unparseable IP string
  return true;
}

function normalizeHostname(rawHostname: string): string {
  let host = rawHostname.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  return host.replace(/\.+$/, '');
}

function isBlockedHostname(normalizedHost: string): boolean {
  return (
    normalizedHost.length === 0 ||
    normalizedHost === 'localhost' ||
    normalizedHost.endsWith('.localhost') ||
    normalizedHost.endsWith('.local') ||
    normalizedHost.endsWith('.internal') ||
    normalizedHost === 'host.docker.internal'
  );
}

function isIpLiteral(normalizedHost: string): boolean {
  const zoneIdx = normalizedHost.indexOf('%');
  const base = zoneIdx === -1 ? normalizedHost : normalizedHost.slice(0, zoneIdx);
  return net.isIP(base) !== 0 || normalizedHost.includes(':');
}

function formatSafeUrlOrigin(url: URL): string {
  return `${url.protocol}//${url.hostname}${url.port ? `:${url.port}` : ''}`;
}

function defaultLookupImpl(
  hostname: string,
  options: LookupAllOptions,
  callback: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
): void {
  dns.lookup(hostname, options, callback);
}

function resolveAllAddresses(
  hostname: string,
  lookupImpl: SafeDnsLookupFn,
  options?: Omit<LookupOptions, 'all'>,
): Promise<LookupAddress[]> {
  return new Promise((resolve, reject) => {
    const callOptions: LookupAllOptions = {
      ...(options ?? {}),
      all: true,
      verbatim: options?.verbatim ?? true,
    };

    try {
      lookupImpl(hostname, callOptions, (err, rawAddresses) => {
        if (err) {
          reject(err);
          return;
        }
        if (Array.isArray(rawAddresses)) {
          resolve(rawAddresses);
          return;
        }
        // Defensive fallback if a custom mock ignores { all: true }
        if (typeof rawAddresses === 'string') {
          const family = net.isIP(normalizeIpCandidate(rawAddresses) ?? '') || 4;
          resolve([{ address: rawAddresses, family }]);
          return;
        }
        resolve([]);
      });
    } catch (syncErr) {
      reject(syncErr);
    }
  });
}

function validateAndNormalizeAddresses(
  hostname: string,
  addresses: readonly LookupAddress[],
): LookupAddress[] {
  if (addresses.length === 0) {
    throw new SsrfBlockedError(`SSRF guard blocked "${hostname}": DNS returned no IP addresses`);
  }

  const validated: LookupAddress[] = [];
  for (const entry of addresses) {
    if (!entry || typeof entry.address !== 'string') {
      throw new SsrfBlockedError(`SSRF guard blocked "${hostname}": invalid DNS record`);
    }
    if (isBlockedIpAddress(entry.address)) {
      throw new SsrfBlockedError(
        `SSRF guard blocked "${hostname}": resolved to a non-public IP address`,
      );
    }
    const normalizedIp = normalizeIpCandidate(entry.address)!;
    const detectedFamily = net.isIP(normalizedIp);
    if (detectedFamily !== 4 && detectedFamily !== 6) {
      throw new SsrfBlockedError(
        `SSRF guard blocked "${hostname}": resolved to an unparseable IP address`,
      );
    }
    validated.push({ address: normalizedIp, family: detectedFamily });
  }

  return validated;
}

export async function assertSafePublicLlmUrl(
  rawUrl: string,
  options: AssertSafePublicLlmUrlOptions = {},
): Promise<URL> {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new SsrfBlockedError('Invalid LLM URL: must be a non-empty http(s) URL');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new SsrfBlockedError('Invalid LLM URL: failed to parse URL');
  }

  if (options.allowPrivateUrl === true) {
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.hostname.length === 0
    ) {
      throw new SsrfBlockedError(
        'Invalid LLM URL: must use http:// or https:// with a non-empty hostname',
      );
    }
    return parsed;
  }

  if (parsed.protocol !== 'https:') {
    throw new SsrfBlockedError(
      `SSRF guard blocked "${formatSafeUrlOrigin(parsed)}": only https:// is allowed for public LLM endpoints`,
    );
  }

  const host = normalizeHostname(parsed.hostname);
  if (isBlockedHostname(host)) {
    throw new SsrfBlockedError(
      `SSRF guard blocked "${host || formatSafeUrlOrigin(parsed)}": local or internal hostname is not allowed`,
    );
  }

  if (host.includes('%')) {
    throw new SsrfBlockedError(
      `SSRF guard blocked "${host}": scoped IP literals are not allowed`,
    );
  }

  if (isIpLiteral(host)) {
    if (isBlockedIpAddress(host)) {
      throw new SsrfBlockedError(
        `SSRF guard blocked "${host}": non-public IP address is not allowed`,
      );
    }
    return parsed;
  }

  if (options.skipDnsLookup === true) {
    return parsed;
  }

  const lookupImpl = options.lookupImpl ?? defaultLookupImpl;
  let addresses: LookupAddress[];
  try {
    addresses = await resolveAllAddresses(host, lookupImpl, { family: 0 });
  } catch (err) {
    if (err instanceof SsrfBlockedError) {
      throw err;
    }
    throw new SsrfBlockedError(`SSRF guard blocked "${host}": DNS resolution failed`);
  }

  validateAndNormalizeAddresses(host, addresses);
  return parsed;
}

/**
 * Builds a Node dns.lookup-compatible function that validates ALL resolved A/AAAA
 * records before handing the already-validated IP directly to TCP connect,
 * eliminating DNS Rebinding TOCTOU while keeping TLS SNI and HTTP Host intact.
 */
export function createSafeDnsLookup(
  lookupImpl: SafeDnsLookupFn = defaultLookupImpl,
): LookupFunction {
  return (hostname, options, callback) => {
    const normalizedHost = normalizeHostname(hostname);
    const wantsAll = options?.all === true;
    const requestedFamily = options?.family;

    const fail = (err: NodeJS.ErrnoException) => {
      if (wantsAll) {
        callback(err, []);
      } else {
        callback(err, '', 0);
      }
    };

    if (isBlockedHostname(normalizedHost)) {
      fail(
        new SsrfBlockedError(
          `SSRF guard blocked "${normalizedHost || hostname}": local or internal hostname is not allowed`,
        ),
      );
      return;
    }

    if (normalizedHost.includes('%')) {
      fail(new SsrfBlockedError(`SSRF guard blocked "${normalizedHost}": scoped IP not allowed`));
      return;
    }

    if (isIpLiteral(normalizedHost)) {
      if (isBlockedIpAddress(normalizedHost)) {
        fail(
          new SsrfBlockedError(
            `SSRF guard blocked "${normalizedHost}": non-public IP address is not allowed`,
          ),
        );
        return;
      }
      const cleanIp = normalizeIpCandidate(normalizedHost)!;
      const family = net.isIP(cleanIp);
      if (wantsAll) {
        callback(null, [{ address: cleanIp, family }]);
      } else {
        callback(null, cleanIp, family);
      }
      return;
    }

    // Resolve all families (0) so a mixed public A + private AAAA answer is always rejected.
    resolveAllAddresses(normalizedHost, lookupImpl, {
      ...(options?.hints !== undefined ? { hints: options.hints } : {}),
      ...(options?.verbatim !== undefined ? { verbatim: options.verbatim } : {}),
      family: 0,
    }).then(
      (rawAddresses) => {
        let validated: LookupAddress[];
        try {
          validated = validateAndNormalizeAddresses(normalizedHost, rawAddresses);
        } catch (err) {
          fail(err as NodeJS.ErrnoException);
          return;
        }

        const filtered =
          requestedFamily === 4 || requestedFamily === 6
            ? validated.filter((entry) => entry.family === requestedFamily)
            : validated;

        if (filtered.length === 0) {
          fail(
            new SsrfBlockedError(
              `SSRF guard blocked "${normalizedHost}": no public IP matched requested family ${String(requestedFamily)}`,
            ),
          );
          return;
        }

        if (wantsAll) {
          callback(null, filtered);
        } else {
          const first = filtered[0]!;
          callback(null, first.address, first.family);
        }
      },
      (err) => {
        fail(
          err instanceof SsrfBlockedError
            ? err
            : new SsrfBlockedError(
                `SSRF guard blocked "${normalizedHost}": DNS resolution failed`,
              ),
        );
      },
    );
  };
}

export function createSafePublicLlmDispatcher(
  options: CreateSafePublicLlmDispatcherOptions = {},
): Dispatcher {
  const safeLookup = createSafeDnsLookup(options.lookupImpl);
  return new Agent({
    connect: {
      lookup: safeLookup,
    },
  });
}
