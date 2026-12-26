import type { DatabaseSync } from 'node:sqlite';

export type SharedKeyHealthStatus = 'healthy' | 'rate_limited' | 'auth_error' | 'disabled';

export interface SharedPubgKeyRecord {
  id: string;
  label: string;
  apiKeyEnc: string;
  keyFingerprint: string;
  configuredRpm: number;
  observedRpmLimit: number | null;
  enabled: boolean;
  healthStatus: SharedKeyHealthStatus;
  lastVerifiedAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateSharedKeyInput {
  id: string;
  label: string;
  apiKeyEnc: string;
  keyFingerprint: string;
  configuredRpm?: number;
  observedRpmLimit?: number | null;
  enabled?: boolean;
  healthStatus?: SharedKeyHealthStatus;
  lastVerifiedAt?: string | null;
  lastError?: string | null;
}

export interface UpdateSharedKeyPatch {
  label?: string;
  apiKeyEnc?: string;
  keyFingerprint?: string;
  configuredRpm?: number;
  observedRpmLimit?: number | null;
  enabled?: boolean;
  healthStatus?: SharedKeyHealthStatus;
  lastVerifiedAt?: string | null;
  lastError?: string | null;
}

export class SharedKeyDuplicateError extends Error {
  constructor(message = 'Shared PUBG API key already exists (duplicate id or fingerprint)') {
    super(message);
    this.name = 'SharedKeyDuplicateError';
  }
}

interface RawSharedKeyRow {
  id: string;
  label: string;
  api_key_enc: string;
  key_fingerprint: string;
  configured_rpm: number;
  observed_rpm_limit: number | null;
  enabled: number;
  health_status: SharedKeyHealthStatus;
  last_verified_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

const SELECT_COLUMNS = `
  id, label, api_key_enc, key_fingerprint, configured_rpm, observed_rpm_limit,
  enabled, health_status, last_verified_at, last_error, created_at, updated_at
`;

function isUniqueConstraintError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const errcode = (error as { errcode?: unknown }).errcode;
  if (errcode === 1555 || errcode === 2067) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed|PRIMARY KEY constraint failed/i.test(message);
}

function mapRow(row: RawSharedKeyRow): SharedPubgKeyRecord {
  return {
    id: row.id,
    label: row.label,
    apiKeyEnc: row.api_key_enc,
    keyFingerprint: row.key_fingerprint,
    configuredRpm: Number(row.configured_rpm),
    observedRpmLimit: row.observed_rpm_limit === null ? null : Number(row.observed_rpm_limit),
    enabled: row.enabled === 1,
    healthStatus: row.health_status,
    lastVerifiedAt: row.last_verified_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Storage layer for the shared PUBG API key pool (`shared_pubg_keys`).
 * Stores encrypted ciphertexts only (AAD: `shared_key:<id>:pubg_api_key`).
 */
export class SharedKeyStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly nowIso: () => string = () => new Date().toISOString(),
  ) {}

  create(input: CreateSharedKeyInput): SharedPubgKeyRecord {
    const id = input.id.trim();
    const label = input.label.trim();
    const apiKeyEnc = input.apiKeyEnc;
    const keyFingerprint = input.keyFingerprint.trim().toLowerCase();
    if (!id) {
      throw new Error('Shared key id must be a non-empty string');
    }
    if (!label) {
      throw new Error('Shared key label must be a non-empty string');
    }
    if (!apiKeyEnc) {
      throw new Error('Shared key apiKeyEnc must be a non-empty string');
    }
    if (!keyFingerprint) {
      throw new Error('Shared key keyFingerprint must be a non-empty string');
    }

    const configuredRpm = input.configuredRpm ?? 10;
    if (!Number.isInteger(configuredRpm) || configuredRpm < 1) {
      throw new Error(`configuredRpm must be an integer >= 1, got ${String(configuredRpm)}`);
    }

    const now = this.nowIso();
    try {
      this.db
        .prepare(
          `INSERT INTO shared_pubg_keys (
             id, label, api_key_enc, key_fingerprint, configured_rpm, observed_rpm_limit,
             enabled, health_status, last_verified_at, last_error, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          label,
          apiKeyEnc,
          keyFingerprint,
          configuredRpm,
          input.observedRpmLimit ?? null,
          (input.enabled ?? true) ? 1 : 0,
          input.healthStatus ?? 'healthy',
          input.lastVerifiedAt ?? null,
          input.lastError ?? null,
          now,
          now,
        );
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new SharedKeyDuplicateError(
          `Shared PUBG API key conflict for id="${id}" or fingerprint="${keyFingerprint}"`,
        );
      }
      throw error;
    }

    return this.getById(id)!;
  }

  listAll(): SharedPubgKeyRecord[] {
    const rows = this.db
      .prepare(`SELECT ${SELECT_COLUMNS} FROM shared_pubg_keys ORDER BY created_at ASC, id ASC`)
      .all() as unknown as RawSharedKeyRow[];
    return rows.map(mapRow);
  }

  listAssignable(): SharedPubgKeyRecord[] {
    const rows = this.db
      .prepare(
        `SELECT ${SELECT_COLUMNS}
         FROM shared_pubg_keys
         WHERE enabled = 1 AND health_status IN ('healthy', 'rate_limited')
         ORDER BY created_at ASC, id ASC`,
      )
      .all() as unknown as RawSharedKeyRow[];
    return rows.map(mapRow);
  }

  getById(id: string): SharedPubgKeyRecord | null {
    const row = this.db
      .prepare(`SELECT ${SELECT_COLUMNS} FROM shared_pubg_keys WHERE id = ?`)
      .get(id) as unknown as RawSharedKeyRow | undefined;
    return row ? mapRow(row) : null;
  }

  getByFingerprint(fingerprint: string): SharedPubgKeyRecord | null {
    const normalized = fingerprint.trim().toLowerCase();
    const row = this.db
      .prepare(`SELECT ${SELECT_COLUMNS} FROM shared_pubg_keys WHERE key_fingerprint = ?`)
      .get(normalized) as unknown as RawSharedKeyRow | undefined;
    return row ? mapRow(row) : null;
  }

  update(id: string, patch: UpdateSharedKeyPatch): SharedPubgKeyRecord | null {
    const existing = this.getById(id);
    if (!existing) {
      return null;
    }

    const nextLabel = patch.label !== undefined ? patch.label.trim() : existing.label;
    if (!nextLabel) {
      throw new Error('Shared key label must be a non-empty string');
    }
    const nextConfiguredRpm = patch.configuredRpm ?? existing.configuredRpm;
    if (!Number.isInteger(nextConfiguredRpm) || nextConfiguredRpm < 1) {
      throw new Error(`configuredRpm must be an integer >= 1, got ${String(nextConfiguredRpm)}`);
    }

    const now = this.nowIso();
    try {
      this.db
        .prepare(
          `UPDATE shared_pubg_keys
           SET label = ?,
               api_key_enc = ?,
               key_fingerprint = ?,
               configured_rpm = ?,
               observed_rpm_limit = ?,
               enabled = ?,
               health_status = ?,
               last_verified_at = ?,
               last_error = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextLabel,
          patch.apiKeyEnc ?? existing.apiKeyEnc,
          patch.keyFingerprint !== undefined
            ? patch.keyFingerprint.trim().toLowerCase()
            : existing.keyFingerprint,
          nextConfiguredRpm,
          patch.observedRpmLimit !== undefined ? patch.observedRpmLimit : existing.observedRpmLimit,
          patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled ? 1 : 0,
          patch.healthStatus ?? existing.healthStatus,
          patch.lastVerifiedAt !== undefined ? patch.lastVerifiedAt : existing.lastVerifiedAt,
          patch.lastError !== undefined ? patch.lastError : existing.lastError,
          now,
          id,
        );
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new SharedKeyDuplicateError(
          `Shared PUBG API key fingerprint already exists while updating id="${id}"`,
        );
      }
      throw error;
    }

    return this.getById(id);
  }

  deleteById(id: string): boolean {
    const result = this.db.prepare('DELETE FROM shared_pubg_keys WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }

  markHealth(
    id: string,
    healthStatus: SharedKeyHealthStatus,
    lastError: string | null,
    lastVerifiedAt?: string | null,
  ): boolean {
    const now = this.nowIso();
    if (lastVerifiedAt !== undefined) {
      const result = this.db
        .prepare(
          `UPDATE shared_pubg_keys
           SET health_status = ?, last_error = ?, last_verified_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(healthStatus, lastError, lastVerifiedAt, now, id);
      return Number(result.changes) > 0;
    }
    const result = this.db
      .prepare(
        `UPDATE shared_pubg_keys
         SET health_status = ?, last_error = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(healthStatus, lastError, now, id);
    return Number(result.changes) > 0;
  }

  updateObservedRpm(id: string, rpm: number | null): boolean {
    const normalized = rpm === null ? null : Math.max(0, Math.floor(rpm));
    const result = this.db
      .prepare(
        `UPDATE shared_pubg_keys
         SET observed_rpm_limit = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(normalized, this.nowIso(), id);
    return Number(result.changes) > 0;
  }
}
