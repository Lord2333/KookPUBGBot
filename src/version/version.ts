import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string | null;
}

const SEMVER_REGEX = /^[vV]?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function normalizeVersion(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.replace(/^[vV]/, '');
}

export function formatDisplayVersion(raw: string): string {
  const normalized = normalizeVersion(raw);
  return normalized.length > 0 ? `v${normalized}` : raw.trim();
}

export function parseSemver(raw: string): ParsedSemver | null {
  const trimmed = raw.trim();
  const match = SEMVER_REGEX.exec(trimmed);
  if (!match) {
    return null;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  return {
    major,
    minor,
    patch,
    prerelease: match[4] ?? null,
  };
}

function comparePrerelease(a: string | null, b: string | null): -1 | 0 | 1 {
  if (a === b) {
    return 0;
  }
  if (a === null) {
    return 1;
  }
  if (b === null) {
    return -1;
  }

  const aParts = a.split('.');
  const bParts = b.split('.');
  const maxLen = Math.max(aParts.length, bParts.length);

  for (let i = 0; i < maxLen; i += 1) {
    const aPart = aParts[i];
    const bPart = bParts[i];
    if (aPart === undefined) {
      return -1;
    }
    if (bPart === undefined) {
      return 1;
    }
    if (aPart === bPart) {
      continue;
    }
    const aIsNum = /^\d+$/.test(aPart);
    const bIsNum = /^\d+$/.test(bPart);
    if (aIsNum && bIsNum) {
      const aNum = Number(aPart);
      const bNum = Number(bPart);
      if (aNum !== bNum) {
        return aNum > bNum ? 1 : -1;
      }
      continue;
    }
    if (aIsNum !== bIsNum) {
      return aIsNum ? -1 : 1;
    }
    return aPart > bPart ? 1 : -1;
  }

  return 0;
}

export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const parsedA = parseSemver(a);
  const parsedB = parseSemver(b);
  if (!parsedA || !parsedB) {
    throw new Error(`Invalid semantic version comparison: "${a}" vs "${b}"`);
  }

  if (parsedA.major !== parsedB.major) {
    return parsedA.major > parsedB.major ? 1 : -1;
  }
  if (parsedA.minor !== parsedB.minor) {
    return parsedA.minor > parsedB.minor ? 1 : -1;
  }
  if (parsedA.patch !== parsedB.patch) {
    return parsedA.patch > parsedB.patch ? 1 : -1;
  }
  return comparePrerelease(parsedA.prerelease, parsedB.prerelease);
}

export function isNewerVersion(remote: string, current: string): boolean {
  const parsedRemote = parseSemver(remote);
  const parsedCurrent = parseSemver(current);
  if (!parsedRemote || !parsedCurrent) {
    return false;
  }
  return compareVersions(remote, current) > 0;
}

export function readLocalVersion(packageJsonPath?: string): string {
  const resolvedPath =
    packageJsonPath ??
    resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json');
  const content = readFileSync(resolvedPath, 'utf8');
  const parsed = JSON.parse(content) as { version?: unknown };
  if (typeof parsed.version !== 'string' || parsed.version.trim().length === 0) {
    throw new Error(`package.json at "${resolvedPath}" does not contain a valid version string`);
  }
  return normalizeVersion(parsed.version);
}
