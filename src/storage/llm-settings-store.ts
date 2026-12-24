import type { DatabaseSync } from 'node:sqlite';
import {
  LLM_SCOPES,
  LLM_STYLES,
  type LlmScope,
  type LlmStyle,
} from '../config/env.js';

export interface EffectiveLlmSettings {
  scope: LlmScope;
  style: LlmStyle;
  scopeSource: 'override' | 'env';
  styleSource: 'override' | 'env';
}

const LLM_SCOPE_OVERRIDE_KEY = 'llm_scope_override';
const LLM_STYLE_OVERRIDE_KEY = 'llm_style_override';

const VALID_SCOPES: ReadonlySet<string> = new Set<LlmScope>(LLM_SCOPES);
const VALID_STYLES: ReadonlySet<string> = new Set<LlmStyle>(LLM_STYLES);

function isLlmScope(value: string): value is LlmScope {
  return VALID_SCOPES.has(value);
}

function isLlmStyle(value: string): value is LlmStyle {
  return VALID_STYLES.has(value);
}

/**
 * Persists hot-switched LLM scope and review style overrides per channel in the
 * `channel_meta` table.
 */
export class LlmSettingsStore {
  readonly channelId: string;

  constructor(
    private readonly db: DatabaseSync,
    channelId: string,
  ) {
    const normalized = channelId.trim();
    if (!normalized) {
      throw new Error('LlmSettingsStore requires a non-empty channelId');
    }
    this.channelId = normalized;
  }

  getScopeOverride(): LlmScope | null {
    const raw = this.getMeta(LLM_SCOPE_OVERRIDE_KEY);
    if (raw === null || !isLlmScope(raw)) {
      return null;
    }
    return raw;
  }

  setScopeOverride(scope: LlmScope): void {
    if (!isLlmScope(scope)) {
      throw new Error(
        `Invalid LLM scope override "${String(scope)}"; expected one of: ${LLM_SCOPES.join(', ')}`,
      );
    }
    this.setMeta(LLM_SCOPE_OVERRIDE_KEY, scope);
  }

  getStyleOverride(): LlmStyle | null {
    const raw = this.getMeta(LLM_STYLE_OVERRIDE_KEY);
    if (raw === null || !isLlmStyle(raw)) {
      return null;
    }
    return raw;
  }

  setStyleOverride(style: LlmStyle): void {
    if (!isLlmStyle(style)) {
      throw new Error(
        `Invalid LLM style override "${String(style)}"; expected one of: ${LLM_STYLES.join(', ')}`,
      );
    }
    this.setMeta(LLM_STYLE_OVERRIDE_KEY, style);
  }

  clearOverrides(): void {
    this.db
      .prepare('DELETE FROM channel_meta WHERE channel_id = ? AND key IN (?, ?)')
      .run(this.channelId, LLM_SCOPE_OVERRIDE_KEY, LLM_STYLE_OVERRIDE_KEY);
  }

  getEffectiveSettings(defaults: { scope: LlmScope; style: LlmStyle }): EffectiveLlmSettings {
    const scopeOverride = this.getScopeOverride();
    const styleOverride = this.getStyleOverride();

    return {
      scope: scopeOverride ?? defaults.scope,
      style: styleOverride ?? defaults.style,
      scopeSource: scopeOverride !== null ? 'override' : 'env',
      styleSource: styleOverride !== null ? 'override' : 'env',
    };
  }

  private getMeta(key: string): string | null {
    const row = this.db
      .prepare('SELECT value FROM channel_meta WHERE channel_id = ? AND key = ?')
      .get(this.channelId, key) as { value: unknown } | undefined;
    if (!row || typeof row.value !== 'string') {
      return null;
    }
    return row.value;
  }

  private setMeta(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO channel_meta (channel_id, key, value)
         VALUES (?, ?, ?)
         ON CONFLICT(channel_id, key) DO UPDATE SET value = excluded.value`,
      )
      .run(this.channelId, key, value);
  }
}
