import { describe, expect, it } from 'vitest';
import {
  extractSingleMentionTokenId,
  extractTargetUserAndArgs,
  isExplicitKookUserId,
  MAX_DISPLAY_NAME_LENGTH,
  parseKookTargetUser,
  sanitizeDisplayName,
} from '../../src/kook/mention-parser.js';

describe('mention-parser', () => {
  describe('isExplicitKookUserId & extractSingleMentionTokenId', () => {
    it('recognizes only 6-12 digit pure numeric KOOK user IDs', () => {
      expect(isExplicitKookUserId('123456')).toBe(true);
      expect(isExplicitKookUserId('57655610')).toBe(true);
      expect(isExplicitKookUserId('123456789012')).toBe(true);
      expect(isExplicitKookUserId(' 57655610 ')).toBe(true);

      expect(isExplicitKookUserId('12345')).toBe(false);
      expect(isExplicitKookUserId('1234567890123')).toBe(false);
      expect(isExplicitKookUserId('12345a')).toBe(false);
      expect(isExplicitKookUserId('')).toBe(false);
      expect(isExplicitKookUserId('(met)123456(met)')).toBe(false);
    });

    it('extracts ID only from exact (met)<digits>(met) tokens', () => {
      expect(extractSingleMentionTokenId('(met)123456(met)')).toBe('123456');
      expect(extractSingleMentionTokenId(' (met)987654321(met) ')).toBe('987654321');
      expect(extractSingleMentionTokenId('(met)all(met)')).toBeNull();
      expect(extractSingleMentionTokenId('(met)here(met)')).toBeNull();
      expect(extractSingleMentionTokenId('prefix(met)123456(met)')).toBeNull();
      expect(extractSingleMentionTokenId('123456')).toBeNull();
    });
  });

  describe('parseKookTargetUser', () => {
    it('intersects (met)<id>(met) tokens in content with extra.mention and ignores spoofed hand-typed mentions', () => {
      const result = parseKookTargetUser(
        '!pubg last (met)123456(met) (met)999999(met)',
        ['123456', '777777'],
        '555555',
      );
      expect(result).toEqual({
        userIds: ['123456'],
        primaryUserId: '123456',
        ignoredSpoofedIds: ['999999'],
        ignoredBotMention: false,
      });
    });

    it('ignores all (met)<id>(met) tokens when mentionIds is omitted or empty', () => {
      expect(parseKookTargetUser('!pubg bind Shroud (met)123456(met)')).toEqual({
        userIds: [],
        primaryUserId: null,
        ignoredSpoofedIds: ['123456'],
        ignoredBotMention: false,
      });
      expect(parseKookTargetUser('!pubg last (met)123456(met)', [])).toEqual({
        userIds: [],
        primaryUserId: null,
        ignoredSpoofedIds: ['123456'],
        ignoredBotMention: false,
      });
    });

    it('filters out botUserId even when present in mentionIds and deduplicates repeated IDs', () => {
      const result = parseKookTargetUser(
        '(met)888888(met) !pubg bind Shroud (met)123456(met) (met)123456(met) (met)234567(met)',
        ['888888', '123456', '234567'],
        '888888',
      );
      expect(result).toEqual({
        userIds: ['123456', '234567'],
        primaryUserId: '123456',
        ignoredSpoofedIds: [],
        ignoredBotMention: true,
      });
    });

    it('ignores (met)all(met) and (met)here(met) tokens', () => {
      const result = parseKookTargetUser(
        '!pubg last (met)all(met) (met)here(met)',
        ['all', 'here'],
        '888888',
      );
      expect(result).toEqual({
        userIds: [],
        primaryUserId: null,
        ignoredSpoofedIds: [],
        ignoredBotMention: false,
      });
    });
  });

  describe('extractTargetUserAndArgs', () => {
    it('extracts leading verified mention or explicit KOOK user ID for unbind/last/today', () => {
      expect(extractTargetUserAndArgs('(met)123456(met)', ['123456'], '888888')).toEqual({
        targetUserId: '123456',
        source: 'mention',
        remainingArgs: '',
        remainingTokens: [],
        ignoredSpoofedIds: [],
        ignoredBotMention: false,
      });

      expect(extractTargetUserAndArgs('57655610 extra', [], '888888')).toEqual({
        targetUserId: '57655610',
        source: 'explicit_id',
        remainingArgs: 'extra',
        remainingTokens: ['extra'],
        ignoredSpoofedIds: [],
        ignoredBotMention: false,
      });

      expect(extractTargetUserAndArgs('Shroud', [], '888888')).toEqual({
        targetUserId: null,
        source: null,
        remainingArgs: 'Shroud',
        remainingTokens: ['Shroud'],
        ignoredSpoofedIds: [],
        ignoredBotMention: false,
      });
    });

    it('strips leading bot mention and spoofed mention tokens before matching the real target', () => {
      expect(
        extractTargetUserAndArgs(
          '(met)888888(met) (met)999999(met) (met)123456(met)',
          ['888888', '123456'],
          '888888',
        ),
      ).toEqual({
        targetUserId: '123456',
        source: 'mention',
        remainingArgs: '',
        remainingTokens: [],
        ignoredSpoofedIds: ['999999'],
        ignoredBotMention: true,
      });

      expect(
        extractTargetUserAndArgs('(met)999999(met)', [], '888888'),
      ).toEqual({
        targetUserId: null,
        source: null,
        remainingArgs: '',
        remainingTokens: [],
        ignoredSpoofedIds: ['999999'],
        ignoredBotMention: false,
      });
    });

    it('supports bind-style positional extraction with mode="any" and explicitIdStartIndex=1', () => {
      expect(
        extractTargetUserAndArgs(
          'Shroud (met)123456(met) 阿杰',
          ['123456'],
          '888888',
          { mode: 'any', explicitIdStartIndex: 1 },
        ),
      ).toEqual({
        targetUserId: '123456',
        source: 'mention',
        remainingArgs: 'Shroud 阿杰',
        remainingTokens: ['Shroud', '阿杰'],
        ignoredSpoofedIds: [],
        ignoredBotMention: false,
      });

      expect(
        extractTargetUserAndArgs(
          '12345678 57655610 备注名',
          [],
          '888888',
          { mode: 'any', explicitIdStartIndex: 1 },
        ),
      ).toEqual({
        targetUserId: '57655610',
        source: 'explicit_id',
        remainingArgs: '12345678 备注名',
        remainingTokens: ['12345678', '备注名'],
        ignoredSpoofedIds: [],
        ignoredBotMention: false,
      });

      // Spoofed mention in bind is stripped and reported without becoming displayName
      expect(
        extractTargetUserAndArgs(
          'Shroud (met)123456(met) 老K',
          [],
          '888888',
          { mode: 'any', explicitIdStartIndex: 1 },
        ),
      ).toEqual({
        targetUserId: null,
        source: null,
        remainingArgs: 'Shroud 老K',
        remainingTokens: ['Shroud', '老K'],
        ignoredSpoofedIds: ['123456'],
        ignoredBotMention: false,
      });
    });
  });

  describe('sanitizeDisplayName', () => {
    it('accepts clean names, trims whitespace, collapses internal spaces, and enforces 24-char limit', () => {
      expect(MAX_DISPLAY_NAME_LENGTH).toBe(24);
      expect(sanitizeDisplayName('  阿杰   狙击手  ')).toEqual({
        ok: true,
        value: '阿杰 狙击手',
      });
      expect(sanitizeDisplayName('a'.repeat(24))).toEqual({
        ok: true,
        value: 'a'.repeat(24),
      });
      expect(sanitizeDisplayName('a'.repeat(25)).ok).toBe(false);
    });

    it('rejects empty strings, URLs, markdown links, KOOK tags, newlines, and control characters by default', () => {
      expect(sanitizeDisplayName('   ').ok).toBe(false);
      expect(sanitizeDisplayName('https://evil.example/ad').ok).toBe(false);
      expect(sanitizeDisplayName('加群 http://spam.cn').ok).toBe(false);
      expect(sanitizeDisplayName('点这里[领福利](https://evil.test)').ok).toBe(false);
      expect(sanitizeDisplayName('(met)all(met) 兄弟').ok).toBe(false);
      expect(sanitizeDisplayName('(met)here(met)').ok).toBe(false);
      expect(sanitizeDisplayName('(chn)12345(chn)').ok).toBe(false);
      expect(sanitizeDisplayName('(rol)99(rol)').ok).toBe(false);
      expect(sanitizeDisplayName('阿杰\n换行').ok).toBe(false);
      expect(sanitizeDisplayName('阿杰\r\n回车').ok).toBe(false);
      expect(sanitizeDisplayName('阿杰\x00零字节').ok).toBe(false);
    });

    it('supports explicit strip mode for silent sanitization', () => {
      expect(
        sanitizeDisplayName('(met)all(met) 阿杰 https://spam.test [福利](http://x.y)\n老K', {
          mode: 'strip',
        }),
      ).toEqual({
        ok: true,
        value: '阿杰 老K',
      });

      expect(
        sanitizeDisplayName('(met)all(met) (chn)123(chn) (rol)456(rol)', {
          mode: 'strip',
        }).ok,
      ).toBe(false);

      expect(
        sanitizeDisplayName('测试'.repeat(20), { mode: 'strip' }),
      ).toEqual({
        ok: true,
        value: '测试'.repeat(12),
      });
    });
  });
});
