export const MAX_DISPLAY_NAME_LENGTH = 24;

const KOOK_MENTION_TOKEN_GLOBAL_RE = /\(met\)(\d+)\(met\)/g;
const KOOK_MENTION_TOKEN_EXACT_RE = /^\(met\)(\d+)\(met\)$/;
const KOOK_EXPLICIT_USER_ID_RE = /^\d{6,12}$/;
const KOOK_NUMERIC_ID_RE = /^\d+$/;

const CONTROL_CHARS_RE = /[\r\n\x00-\x1F\x7F]/;
const CONTROL_CHARS_GLOBAL_RE = /[\r\n\x00-\x1F\x7F]+/g;
const URL_RE = /https?:\/\//i;
const URL_GLOBAL_RE = /https?:\/\/\S+/gi;
const MARKDOWN_LINK_RE = /\[[^\]]*\]\([^)]*\)/i;
const MARKDOWN_LINK_GLOBAL_RE = /\[[^\]]*\]\([^)]*\)/gi;
const KOOK_TAG_RE = /\(met\)|\(chn\)|\(rol\)/i;
const KOOK_TAG_GLOBAL_RE = /\(met\)[^(\s]*\(met\)|\(chn\)[^(\s]*\(chn\)|\(rol\)[^(\s]*\(rol\)|\(met\)|\(chn\)|\(rol\)/gi;

export interface ParsedKookTargetUser {
  /** Verified non-bot KOOK user IDs extracted from `(met)<id>(met) ∩ mentionIds`, deduplicated in appearance order. */
  userIds: string[];
  /** First verified non-bot KOOK user ID, or null if none. */
  primaryUserId: string | null;
  /** Numeric candidate IDs present in `(met)<id>(met)` tokens but absent from `mentionIds` (spoofed). */
  ignoredSpoofedIds: string[];
  /** True when the bot's own user ID appeared as a verified mention and was filtered out. */
  ignoredBotMention: boolean;
}

export interface ExtractTargetUserOptions {
  /** Allow falling back to a plain 6-12 digit KOOK user ID when no verified mention is present (default: true). */
  allowExplicitId?: boolean;
  /** Token index (after removing bot/spoofed mention tokens) to start matching explicit IDs (default: 0). */
  explicitIdStartIndex?: number;
  /** `'leading'` checks only the leading token; `'any'` scans all tokens (default: `'leading'`). */
  mode?: 'leading' | 'any';
}

export interface ExtractedTargetUserResult {
  targetUserId: string | null;
  source: 'mention' | 'explicit_id' | null;
  remainingArgs: string;
  remainingTokens: string[];
  ignoredSpoofedIds: string[];
  ignoredBotMention: boolean;
}

export interface SanitizeDisplayNameOptions {
  /** `'reject'` returns `{ ok: false }` on forbidden content or >maxLength; `'strip'` removes forbidden parts and truncates (default: `'reject'`). */
  mode?: 'reject' | 'strip';
  /** Maximum length in Unicode code points (default: `MAX_DISPLAY_NAME_LENGTH` = 24). */
  maxLength?: number;
}

export type SanitizeDisplayNameResult =
  | { ok: true; value: string }
  | { ok: false; reason: string };

function buildAllowedMentionSet(mentionIds?: readonly string[]): Set<string> {
  const allowed = new Set<string>();
  if (!mentionIds) {
    return allowed;
  }
  for (const rawId of mentionIds) {
    if (typeof rawId !== 'string') {
      continue;
    }
    const id = rawId.trim();
    if (KOOK_NUMERIC_ID_RE.test(id)) {
      allowed.add(id);
    }
  }
  return allowed;
}

function normalizeBotUserId(botUserId?: string | null): string | null {
  if (typeof botUserId !== 'string') {
    return null;
  }
  const trimmed = botUserId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function pushUnique(target: string[], value: string): void {
  if (!target.includes(value)) {
    target.push(value);
  }
}

export function isExplicitKookUserId(token: string): boolean {
  return KOOK_EXPLICIT_USER_ID_RE.test(token.trim());
}

export function extractSingleMentionTokenId(token: string): string | null {
  const match = KOOK_MENTION_TOKEN_EXACT_RE.exec(token.trim());
  return match ? match[1]! : null;
}

/**
 * Extracts verified KOOK user IDs by intersecting `(met)<id>(met)` tokens in `content`
 * with `event.extra?.mention` and filtering out `botUserId`.
 */
export function parseKookTargetUser(
  content: string,
  mentionIds?: readonly string[],
  botUserId?: string | null,
): ParsedKookTargetUser {
  const allowed = buildAllowedMentionSet(mentionIds);
  const botId = normalizeBotUserId(botUserId);
  const userIds: string[] = [];
  const ignoredSpoofedIds: string[] = [];
  let ignoredBotMention = false;

  for (const match of content.matchAll(KOOK_MENTION_TOKEN_GLOBAL_RE)) {
    const id = match[1]!;
    if (!allowed.has(id)) {
      pushUnique(ignoredSpoofedIds, id);
      continue;
    }
    if (botId !== null && id === botId) {
      ignoredBotMention = true;
      continue;
    }
    pushUnique(userIds, id);
  }

  return {
    userIds,
    primaryUserId: userIds[0] ?? null,
    ignoredSpoofedIds,
    ignoredBotMention,
  };
}

/**
 * Splits a target KOOK user (`@mention` verified against `mentionIds`, or explicit 6-12 digit ID)
 * out of command argument tokens while stripping bot and spoofed mention tokens.
 */
export function extractTargetUserAndArgs(
  argsRaw: string,
  mentionIds?: readonly string[],
  botUserId?: string | null,
  options?: ExtractTargetUserOptions,
): ExtractedTargetUserResult {
  const allowed = buildAllowedMentionSet(mentionIds);
  const botId = normalizeBotUserId(botUserId);
  const allowExplicitId = options?.allowExplicitId ?? true;
  const mode = options?.mode ?? 'leading';
  const explicitIdStartIndex = Math.max(0, options?.explicitIdStartIndex ?? 0);

  const trimmed = argsRaw.trim();
  const rawTokens = trimmed.length > 0 ? trimmed.split(/\s+/) : [];
  const ignoredSpoofedIds: string[] = [];
  let ignoredBotMention = false;

  const cleaned: Array<{ kind: 'mention'; id: string; token: string } | { kind: 'plain'; token: string }> = [];
  for (const token of rawTokens) {
    const mentionId = extractSingleMentionTokenId(token);
    if (mentionId !== null) {
      if (!allowed.has(mentionId)) {
        pushUnique(ignoredSpoofedIds, mentionId);
        continue;
      }
      if (botId !== null && mentionId === botId) {
        ignoredBotMention = true;
        continue;
      }
      cleaned.push({ kind: 'mention', id: mentionId, token });
      continue;
    }
    cleaned.push({ kind: 'plain', token });
  }

  let targetIndex = -1;
  let targetUserId: string | null = null;
  let source: 'mention' | 'explicit_id' | null = null;

  if (mode === 'leading') {
    const first = cleaned[0];
    if (first?.kind === 'mention') {
      targetIndex = 0;
      targetUserId = first.id;
      source = 'mention';
    } else if (allowExplicitId && first?.kind === 'plain' && isExplicitKookUserId(first.token)) {
      targetIndex = 0;
      targetUserId = first.token.trim();
      source = 'explicit_id';
    }
  } else {
    for (let i = 0; i < cleaned.length; i++) {
      const entry = cleaned[i]!;
      if (entry.kind === 'mention') {
        targetIndex = i;
        targetUserId = entry.id;
        source = 'mention';
        break;
      }
    }
    if (targetIndex === -1 && allowExplicitId) {
      for (let i = explicitIdStartIndex; i < cleaned.length; i++) {
        const entry = cleaned[i]!;
        if (entry.kind === 'plain' && isExplicitKookUserId(entry.token)) {
          targetIndex = i;
          targetUserId = entry.token.trim();
          source = 'explicit_id';
          break;
        }
      }
    }
  }

  const remainingTokens: string[] = [];
  for (let i = 0; i < cleaned.length; i++) {
    if (i === targetIndex) {
      continue;
    }
    remainingTokens.push(cleaned[i]!.token);
  }

  return {
    targetUserId,
    source,
    remainingArgs: remainingTokens.join(' '),
    remainingTokens,
    ignoredSpoofedIds,
    ignoredBotMention,
  };
}

/**
 * Validates or silently strips URLs, Markdown links, KOOK `(met)`/`(chn)`/`(rol)` tags,
 * newlines, ASCII control characters, and enforces the maximum display name length.
 */
export function sanitizeDisplayName(
  raw: string,
  options?: SanitizeDisplayNameOptions,
): SanitizeDisplayNameResult {
  const mode = options?.mode ?? 'reject';
  const maxLength = options?.maxLength ?? MAX_DISPLAY_NAME_LENGTH;

  if (mode === 'strip') {
    const stripped = raw
      .replace(MARKDOWN_LINK_GLOBAL_RE, ' ')
      .replace(URL_GLOBAL_RE, ' ')
      .replace(KOOK_TAG_GLOBAL_RE, ' ')
      .replace(CONTROL_CHARS_GLOBAL_RE, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    const truncated = [...stripped].slice(0, maxLength).join('').trim();
    if (truncated.length === 0) {
      return { ok: false, reason: '备注名清洗后为空' };
    }
    return { ok: true, value: truncated };
  }

  if (CONTROL_CHARS_RE.test(raw)) {
    return { ok: false, reason: '备注名不能包含换行或控制字符' };
  }
  if (URL_RE.test(raw)) {
    return { ok: false, reason: '备注名不能包含链接' };
  }
  if (MARKDOWN_LINK_RE.test(raw)) {
    return { ok: false, reason: '备注名不能包含 Markdown 链接' };
  }
  if (KOOK_TAG_RE.test(raw)) {
    return { ok: false, reason: '备注名不能包含 KOOK @/频道/角色标签' };
  }

  const normalized = raw.replace(/\s+/g, ' ').trim();
  if (normalized.length === 0) {
    return { ok: false, reason: '备注名不能为空' };
  }
  if ([...normalized].length > maxLength) {
    return { ok: false, reason: `备注名长度不能超过 ${maxLength} 个字符` };
  }

  return { ok: true, value: normalized };
}
