import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

export const SECRET_CIPHERTEXT_PREFIX = 'enc:v1:';

const KEY_BYTE_LENGTH = 32;
const IV_BYTE_LENGTH = 12;
const AUTH_TAG_BYTE_LENGTH = 16;

const HEX_MASTER_KEY_RE = /^[0-9a-fA-F]{64}$/;
const BASE64_MASTER_KEY_RE = /^[A-Za-z0-9+/]{43}=$/;
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const BEARER_TOKEN_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi;
const JWT_TOKEN_RE = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
const SK_TOKEN_RE = /\bsk-[A-Za-z0-9_-]{12,}/g;

/**
 * Strictly parses CONFIG_MASTER_KEY into a 32-byte Buffer.
 * Validates exact format via regex BEFORE invoking Buffer.from to avoid
 * Node's silent stripping of invalid base64 characters.
 */
export function parseMasterKey(raw?: string): Buffer | null {
  if (raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }

  if (HEX_MASTER_KEY_RE.test(trimmed)) {
    const buf = Buffer.from(trimmed, 'hex');
    if (buf.length === KEY_BYTE_LENGTH) {
      return buf;
    }
  } else if (BASE64_MASTER_KEY_RE.test(trimmed)) {
    const buf = Buffer.from(trimmed, 'base64');
    // Verify canonical round-trip so unused trailing padding bits are rejected.
    if (buf.length === KEY_BYTE_LENGTH && buf.toString('base64') === trimmed) {
      return buf;
    }
  }

  throw new Error(
    'Invalid CONFIG_MASTER_KEY: expected 64-character hex or 44-character base64 encoding strictly 32 bytes',
  );
}

export function isEncryptedValue(value: string): boolean {
  return value.startsWith(SECRET_CIPHERTEXT_PREFIX);
}

export function buildSecretAad(channelId: string, fieldName: string): string {
  if (!channelId || channelId.trim().length === 0) {
    throw new Error('Secret AAD channelId must be a non-empty string');
  }
  if (!fieldName || fieldName.trim().length === 0) {
    throw new Error('Secret AAD fieldName must be a non-empty string');
  }
  return `${channelId}:${fieldName}`;
}

export class SecretBox {
  private readonly key: Buffer;

  constructor(masterKey: Buffer) {
    if (!Buffer.isBuffer(masterKey) || masterKey.length !== KEY_BYTE_LENGTH) {
      throw new Error(
        `Invalid SecretBox master key: expected a ${KEY_BYTE_LENGTH} bytes Buffer`,
      );
    }
    this.key = Buffer.from(masterKey);
  }

  encrypt(plaintext: string, aad: string): string {
    if (isEncryptedValue(plaintext)) {
      throw new Error(
        'Refusing to double-encrypt value: input already carries the enc:v1: prefix',
      );
    }
    if (!aad || aad.length === 0) {
      throw new Error('SecretBox.encrypt requires a non-empty AAD');
    }

    const iv = randomBytes(IV_BYTE_LENGTH);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv, {
      authTagLength: AUTH_TAG_BYTE_LENGTH,
    });
    cipher.setAAD(Buffer.from(aad, 'utf8'));
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();

    return `${SECRET_CIPHERTEXT_PREFIX}${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
  }

  decrypt(ciphertext: string, aad: string): string {
    if (!isEncryptedValue(ciphertext)) {
      throw new Error('Failed to decrypt secret value: missing enc:v1: prefix');
    }
    if (!aad || aad.length === 0) {
      throw new Error('SecretBox.decrypt requires a non-empty AAD');
    }

    const rest = ciphertext.slice(SECRET_CIPHERTEXT_PREFIX.length);
    const parts = rest.split(':');
    if (parts.length !== 3) {
      throw new Error('Failed to decrypt secret value: malformed ciphertext envelope');
    }

    const [ivB64, authTagB64, payloadB64] = parts as [string, string, string];
    if (
      ivB64.length === 0 ||
      authTagB64.length === 0 ||
      !STRICT_BASE64_RE.test(ivB64) ||
      !STRICT_BASE64_RE.test(authTagB64) ||
      !STRICT_BASE64_RE.test(payloadB64)
    ) {
      throw new Error('Failed to decrypt secret value: invalid base64 encoding');
    }

    const iv = Buffer.from(ivB64, 'base64');
    const authTag = Buffer.from(authTagB64, 'base64');
    const payload = Buffer.from(payloadB64, 'base64');

    if (
      iv.length !== IV_BYTE_LENGTH ||
      iv.toString('base64') !== ivB64 ||
      authTag.length !== AUTH_TAG_BYTE_LENGTH ||
      authTag.toString('base64') !== authTagB64 ||
      payload.toString('base64') !== payloadB64
    ) {
      throw new Error('Failed to decrypt secret value: invalid IV, authTag, or payload length');
    }

    try {
      const decipher = createDecipheriv('aes-256-gcm', this.key, iv, {
        authTagLength: AUTH_TAG_BYTE_LENGTH,
      });
      decipher.setAAD(Buffer.from(aad, 'utf8'));
      decipher.setAuthTag(authTag);
      const decrypted = Buffer.concat([decipher.update(payload), decipher.final()]);
      return decrypted.toString('utf8');
    } catch {
      throw new Error(
        'Failed to decrypt secret value: authentication failed (wrong master key, AAD mismatch, or tampered ciphertext)',
      );
    }
  }
}

export function fingerprintSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex').slice(0, 12);
}

export function maskSecret(secret: string): string {
  if (secret.length <= 8) {
    return '****';
  }
  return `****${secret.slice(-4)}`;
}

export function redactSecretTokens(text: string): string {
  return text
    .replace(BEARER_TOKEN_RE, '$1 [REDACTED]')
    .replace(JWT_TOKEN_RE, '[REDACTED]')
    .replace(SK_TOKEN_RE, '[REDACTED]');
}
