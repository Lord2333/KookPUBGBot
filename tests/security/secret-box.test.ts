import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  SECRET_CIPHERTEXT_PREFIX,
  SecretBox,
  buildSecretAad,
  fingerprintSecret,
  isEncryptedValue,
  maskSecret,
  parseMasterKey,
  redactSecretTokens,
} from '../../src/security/secret-box.js';

describe('parseMasterKey', () => {
  it('returns null when undefined, empty, or whitespace-only', () => {
    expect(parseMasterKey(undefined)).toBeNull();
    expect(parseMasterKey('')).toBeNull();
    expect(parseMasterKey('   \t\n  ')).toBeNull();
  });

  it('parses a valid 64-char hex master key (lowercase and uppercase) into 32 bytes', () => {
    const raw = randomBytes(32);
    const lowerHex = raw.toString('hex');
    const upperHex = lowerHex.toUpperCase();

    expect(parseMasterKey(lowerHex)).toEqual(raw);
    expect(parseMasterKey(`  ${upperHex}  `)).toEqual(raw);
  });

  it('parses a valid 44-char canonical base64 master key into 32 bytes', () => {
    const raw = randomBytes(32);
    const b64 = raw.toString('base64');
    expect(b64).toHaveLength(44);
    expect(parseMasterKey(b64)).toEqual(raw);
    expect(parseMasterKey(` ${b64} `)).toEqual(raw);
  });

  it('rejects malformed keys via strict regex before Buffer.from without echoing raw value', () => {
    const validB64 = randomBytes(32).toString('base64');
    // Inject invalid base64 char that Buffer.from(..., 'base64') would silently ignore
    const noisyB64 = `${validB64.slice(0, 40)}!@#$`;
    const extraSuffixB64 = `${validB64}==`;
    const nonCanonicalPaddingB64 = (() => {
      const chars = validB64.split('');
      // Set unused low bits in char index 42 so Buffer.toString('base64') differs
      const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
      const idx = alphabet.indexOf(chars[42]!);
      chars[42] = alphabet[idx ^ 1]!;
      return chars.join('');
    })();

    const invalidCases = [
      'super-secret-short-key-do-not-leak',
      'a'.repeat(63),
      'a'.repeat(65),
      `${'g'.repeat(64)}`,
      noisyB64,
      extraSuffixB64,
      validB64.slice(0, 43), // missing '=' padding
      nonCanonicalPaddingB64,
      'not-hex-and-not-base64-secret-value-1234567890',
    ];

    for (const bad of invalidCases) {
      let err: Error | undefined;
      try {
        parseMasterKey(bad);
      } catch (caught) {
        err = caught as Error;
      }
      expect(err).toBeInstanceOf(Error);
      expect(err?.message).toMatch(/CONFIG_MASTER_KEY/);
      expect(err?.message).not.toContain(bad);
    }
  });
});

describe('SecretBox', () => {
  const keyA = randomBytes(32);
  const keyB = randomBytes(32);

  it('rejects invalid master key buffer lengths in constructor', () => {
    expect(() => new SecretBox(Buffer.alloc(16))).toThrow(/32 bytes/);
    expect(() => new SecretBox(Buffer.alloc(64))).toThrow(/32 bytes/);
  });

  it('round-trips plaintext with enc:v1 format and proper IV/authTag lengths', () => {
    const box = new SecretBox(keyA);
    const aad = buildSecretAad('11111111', 'pubg_api_key');
    const secret = 'eyJhbGciOiJIUzI1NiJ9.payload.sig';

    const ct1 = box.encrypt(secret, aad);
    const ct2 = box.encrypt(secret, aad);

    expect(isEncryptedValue(ct1)).toBe(true);
    expect(isEncryptedValue(secret)).toBe(false);
    expect(ct1.startsWith(SECRET_CIPHERTEXT_PREFIX)).toBe(true);
    expect(ct1).not.toBe(ct2); // random IV per encryption
    expect(ct1).not.toContain(secret);

    const parts = ct1.slice(SECRET_CIPHERTEXT_PREFIX.length).split(':');
    expect(parts).toHaveLength(3);
    expect(Buffer.from(parts[0]!, 'base64')).toHaveLength(12);
    expect(Buffer.from(parts[1]!, 'base64')).toHaveLength(16);

    expect(box.decrypt(ct1, aad)).toBe(secret);
    expect(box.decrypt(ct2, aad)).toBe(secret);
  });

  it('handles empty plaintext and unicode content', () => {
    const box = new SecretBox(keyA);
    const aad = buildSecretAad('ch-1', 'llm_api_key');

    const emptyCt = box.encrypt('', aad);
    expect(box.decrypt(emptyCt, aad)).toBe('');

    const unicodeSecret = 'sk-中文-🔑-test';
    const unicodeCt = box.encrypt(unicodeSecret, aad);
    expect(box.decrypt(unicodeCt, aad)).toBe(unicodeSecret);
  });

  it('guards against double encryption', () => {
    const box = new SecretBox(keyA);
    const aad = buildSecretAad('ch-1', 'pubg_api_key');
    const ct = box.encrypt('my-raw-api-key', aad);

    expect(() => box.encrypt(ct, aad)).toThrow(/double-encrypt/i);
    expect(() => box.encrypt('enc:v1:manual-prefix', aad)).toThrow(/double-encrypt/i);
  });

  it('fails closed on AAD mismatch, wrong key, tampered bytes, or malformed envelope', () => {
    const boxA = new SecretBox(keyA);
    const boxB = new SecretBox(keyB);
    const secret = 'sk-very-secret-token-value-1234';
    const aad = buildSecretAad('ch-1', 'llm_api_key');
    const ct = boxA.encrypt(secret, aad);

    // Cross-channel AAD swap
    expect(() => boxA.decrypt(ct, buildSecretAad('ch-2', 'llm_api_key'))).toThrow();
    // Cross-field AAD swap
    expect(() => boxA.decrypt(ct, buildSecretAad('ch-1', 'pubg_api_key'))).toThrow();
    // Wrong master key
    expect(() => boxB.decrypt(ct, aad)).toThrow();

    // Tampered ciphertext byte
    const parts = ct.slice(SECRET_CIPHERTEXT_PREFIX.length).split(':');
    const cipherBuf = Buffer.from(parts[2]!, 'base64');
    cipherBuf[0] = cipherBuf[0]! ^ 0xff;
    const tampered = `${SECRET_CIPHERTEXT_PREFIX}${parts[0]}:${parts[1]}:${cipherBuf.toString('base64')}`;
    expect(() => boxA.decrypt(tampered, aad)).toThrow();

    // Tampered authTag
    const tagBuf = Buffer.from(parts[1]!, 'base64');
    tagBuf[0] = tagBuf[0]! ^ 0x01;
    const badTag = `${SECRET_CIPHERTEXT_PREFIX}${parts[0]}:${tagBuf.toString('base64')}:${parts[2]}`;
    expect(() => boxA.decrypt(badTag, aad)).toThrow();

    // Invalid prefixes, wrong part count, wrong IV/tag length
    expect(() => boxA.decrypt('plain-secret', aad)).toThrow();
    expect(() => boxA.decrypt('enc:v2:a:b:c', aad)).toThrow();
    expect(() => boxA.decrypt('enc:v1:only:two', aad)).toThrow();
    expect(() => boxA.decrypt('enc:v1:a:b:c:d', aad)).toThrow();
    expect(() =>
      boxA.decrypt(
        `${SECRET_CIPHERTEXT_PREFIX}${Buffer.alloc(8).toString('base64')}:${parts[1]}:${parts[2]}`,
        aad,
      ),
    ).toThrow();
    expect(() =>
      boxA.decrypt(
        `${SECRET_CIPHERTEXT_PREFIX}${parts[0]}:${Buffer.alloc(12).toString('base64')}:${parts[2]}`,
        aad,
      ),
    ).toThrow();

    // Ensure raw plaintext is never leaked in decrypt errors
    let caughtErr: Error | undefined;
    try {
      boxB.decrypt(ct, aad);
    } catch (err) {
      caughtErr = err as Error;
    }
    expect(caughtErr?.message).not.toContain(secret);
    expect(caughtErr?.message).not.toContain(parts[2]!);
  });

  it('defensively copies the master key buffer', () => {
    const mutableKey = randomBytes(32);
    const box = new SecretBox(mutableKey);
    const aad = buildSecretAad('ch-1', 'pubg_api_key');
    const ct = box.encrypt('secret-val', aad);

    mutableKey.fill(0);
    expect(box.decrypt(ct, aad)).toBe('secret-val');
  });

  it('validates non-empty channelId and fieldName in buildSecretAad', () => {
    expect(buildSecretAad('12345', 'pubg_api_key')).toBe('12345:pubg_api_key');
    expect(() => buildSecretAad('', 'pubg_api_key')).toThrow();
    expect(() => buildSecretAad('12345', '')).toThrow();
  });
});

describe('secret helpers', () => {
  it('computes 12-char lowercase sha256 fingerprint', () => {
    const secret = 'my-pubg-api-key';
    const expected = createHash('sha256').update(secret).digest('hex').slice(0, 12);
    expect(fingerprintSecret(secret)).toBe(expected);
    expect(fingerprintSecret(secret)).toMatch(/^[0-9a-f]{12}$/);
  });

  it('masks secrets keeping last 4 chars only when length > 8', () => {
    expect(maskSecret('')).toBe('****');
    expect(maskSecret('1234')).toBe('****');
    expect(maskSecret('12345678')).toBe('****');
    expect(maskSecret('123456789')).toBe('****6789');
    expect(maskSecret('sk-abcdefgh8f2a')).toBe('****8f2a');
  });

  it('redacts Bearer tokens, sk- keys, and 3-part JWTs', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const skKey = 'sk-proj_1234567890abcdef';
    const input = `Authorization: Bearer my.secret-token_123; key=${skKey}; pubg=${jwt}; short=sk-12345; word=task-1234567890abcdef`;
    const redacted = redactSecretTokens(input);

    expect(redacted).not.toContain('my.secret-token_123');
    expect(redacted).not.toContain(skKey);
    expect(redacted).not.toContain(jwt);
    expect(redacted).toContain('Bearer [REDACTED]');
    expect(redacted).toContain('key=[REDACTED]');
    expect(redacted).toContain('pubg=[REDACTED]');
    expect(redacted).toContain('short=sk-12345');
    expect(redacted).toContain('word=task-1234567890abcdef');
  });
});
