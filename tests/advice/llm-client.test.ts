import http from 'node:http';
import type { AddressInfo } from 'node:net';
import pino from 'pino';
import { Agent, ProxyAgent } from 'undici';
import { describe, expect, it, vi } from 'vitest';
import type { AdviceLogger } from '../../src/advice/types.js';
import { SsrfBlockedError, type SafeDnsLookupFn } from '../../src/security/ssrf-guard.js';
import {
  LlmClientError,
  OpenAiCompatLlmClient,
  extractJsonFromLlmContent,
  normalizeChatCompletionsUrl,
  sanitizeEndpointForLog,
  type LlmClientLogger,
} from '../../src/advice/llm-client.js';

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      ...headers,
    },
  });
}

function chatCompletionResponse(
  content: unknown,
  options: { model?: string; status?: number } = {},
): Response {
  return jsonResponse(
    {
      id: 'chatcmpl-test',
      model: options.model ?? 'gpt-4o-mini',
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content,
          },
          finish_reason: 'stop',
        },
      ],
    },
    options.status ?? 200,
  );
}

describe('normalizeChatCompletionsUrl', () => {
  it('normalizes all standard OpenAI relay baseUrl forms', () => {
    expect(normalizeChatCompletionsUrl('https://relay.example.com/v1')).toBe(
      'https://relay.example.com/v1/chat/completions',
    );
    expect(normalizeChatCompletionsUrl('https://relay.example.com/v1/')).toBe(
      'https://relay.example.com/v1/chat/completions',
    );
    expect(normalizeChatCompletionsUrl('https://relay.example.com')).toBe(
      'https://relay.example.com/v1/chat/completions',
    );
    expect(normalizeChatCompletionsUrl('https://relay.example.com/v1/chat/completions')).toBe(
      'https://relay.example.com/v1/chat/completions',
    );
    expect(normalizeChatCompletionsUrl('https://relay.example.com/v1/chat/completions/')).toBe(
      'https://relay.example.com/v1/chat/completions',
    );
    expect(normalizeChatCompletionsUrl('https://relay.example.com/openai/v1')).toBe(
      'https://relay.example.com/openai/v1/chat/completions',
    );
    expect(normalizeChatCompletionsUrl('https://relay.example.com/openai/v1/')).toBe(
      'https://relay.example.com/openai/v1/chat/completions',
    );
    expect(normalizeChatCompletionsUrl('http://127.0.0.1:8080/openai')).toBe(
      'http://127.0.0.1:8080/openai/v1/chat/completions',
    );
  });

  it('rejects empty, malformed, or non-http(s) URLs', () => {
    expect(() => normalizeChatCompletionsUrl('')).toThrow(/http/i);
    expect(() => normalizeChatCompletionsUrl('not-a-url')).toThrow(/http/i);
    expect(() => normalizeChatCompletionsUrl('ftp://relay.example.com/v1')).toThrow(/protocol/i);
  });
});

describe('sanitizeEndpointForLog', () => {
  it('strips credentials, query params, and fragments', () => {
    expect(
      sanitizeEndpointForLog(
        'https://user:secret-pass@relay.example.com:8443/v1/chat/completions?api_key=sk-leak#top',
      ),
    ).toBe('https://relay.example.com:8443/v1/chat/completions');
  });

  it('returns placeholder for invalid or non-http(s) URLs', () => {
    expect(sanitizeEndpointForLog('not-a-url?token=sk-leak')).toBe('[invalid-endpoint]');
    expect(sanitizeEndpointForLog('file:///etc/passwd')).toBe('[invalid-endpoint]');
  });
});

describe('extractJsonFromLlmContent', () => {
  it('parses a plain JSON string', () => {
    expect(extractJsonFromLlmContent('{"overallHeadline":"稳健","playerReviews":[]}')).toEqual({
      overallHeadline: '稳健',
      playerReviews: [],
    });
  });

  it('parses markdown fenced json with leading and trailing prose', () => {
    const content = [
      '以下是本局复盘结果：',
      '```json',
      '{"summary":"发挥稳定","tags":["输出核心"]}',
      '```',
      '希望对你有帮助！',
    ].join('\n');

    expect(extractJsonFromLlmContent(content)).toEqual({
      summary: '发挥稳定',
      tags: ['输出核心'],
    });
  });

  it('parses plain fenced blocks and skips non-json fences', () => {
    const content = [
      '```text',
      'not json',
      '```',
      '```',
      '{"ok":true,"count":2}',
      '```',
    ].join('\n');

    expect(extractJsonFromLlmContent(content)).toEqual({ ok: true, count: 2 });
  });

  it('extracts a balanced JSON object from surrounding prose and handles braces/quotes inside strings', () => {
    const content =
      '说明：{示例} 如下：{"note":"包含 } 括号与 \\"} 引号","nested":{"score":9}} 结束。';
    expect(extractJsonFromLlmContent(content)).toEqual({
      note: '包含 } 括号与 "} 引号',
      nested: { score: 9 },
    });
  });

  it('parses OpenAI content-blocks arrays while skipping non-text blocks', () => {
    const content = [
      { type: 'thinking', text: '草稿 {broken}' },
      { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
      { type: 'text', text: '```json\n{"overallHeadline":"吃鸡",' },
      { text: '"playerReviews":[]}\n```' },
    ];

    expect(extractJsonFromLlmContent(content)).toEqual({
      overallHeadline: '吃鸡',
      playerReviews: [],
    });
  });

  it('throws LlmClientError when content is empty or contains no valid JSON', () => {
    expect(() => extractJsonFromLlmContent('')).toThrow(LlmClientError);
    expect(() => extractJsonFromLlmContent('   ')).toThrow(LlmClientError);
    expect(() => extractJsonFromLlmContent(null)).toThrow(LlmClientError);
    expect(() => extractJsonFromLlmContent([{ type: 'image_url' }])).toThrow(LlmClientError);
    expect(() => extractJsonFromLlmContent('纯文本没有JSON')).toThrow(LlmClientError);
    expect(() => extractJsonFromLlmContent('{broken json')).toThrow(LlmClientError);
  });
});

describe('OpenAiCompatLlmClient', () => {
  const apiKey = 'sk-super-secret-relay-key-123456';

  it('validates constructor options without leaking apiKey', () => {
    expect(
      () =>
        new OpenAiCompatLlmClient({
          baseUrl: 'https://relay.example.com/v1',
          apiKey: '   ',
          model: 'gpt-4o-mini',
        }),
    ).toThrow(/apiKey/i);

    expect(
      () =>
        new OpenAiCompatLlmClient({
          baseUrl: 'https://relay.example.com/v1',
          apiKey,
          model: ' ',
        }),
    ).toThrow(/model/i);

    expect(
      () =>
        new OpenAiCompatLlmClient({
          baseUrl: 'https://relay.example.com/v1',
          apiKey,
          model: 'gpt-4o-mini',
          timeoutMs: 0,
        }),
    ).toThrow(RangeError);

    expect(
      () =>
        new OpenAiCompatLlmClient({
          baseUrl: 'https://relay.example.com/v1',
          apiKey,
          model: 'gpt-4o-mini',
          maxRetries: -1,
        }),
    ).toThrow(RangeError);
  });

  it('sends Authorization Bearer header and standard OpenAI JSON body format', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
      chatCompletionResponse('{"ok":true,"tags":["输出核心"]}', { model: 'deepseek-chat' }),
    );
    const debug = vi.fn();
    const client = new OpenAiCompatLlmClient({
      baseUrl: 'https://relay.example.com/openai/v1/',
      apiKey,
      model: 'gpt-4o-mini',
      fetchImpl,
      logger: { warn: vi.fn(), debug },
      retryBaseDelayMs: 0,
    });

    const result = await client.completeJson({
      messages: [
        { role: 'system', content: '你是复盘助手' },
        { role: 'user', content: '{"kills":5}' },
      ],
      temperature: 0.4,
      maxTokens: 600,
    });

    expect(client.endpoint).toBe('https://relay.example.com/openai/v1/chat/completions');
    expect(client.endpointForLog).toBe('https://relay.example.com/openai/v1/chat/completions');
    expect(result.data).toEqual({ ok: true, tags: ['输出核心'] });
    expect(result.model).toBe('deepseek-chat');
    expect(result.usedJsonMode).toBe(true);
    expect(result.elapsedMs).toBeGreaterThanOrEqual(0);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = fetchImpl.mock.calls[0]!;
    expect(calledUrl).toBe('https://relay.example.com/openai/v1/chat/completions');
    expect(init?.method).toBe('POST');
    expect(init?.headers).toEqual({
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    });
    expect(JSON.parse(String(init?.body))).toEqual({
      model: 'gpt-4o-mini',
      messages: [
        { role: 'system', content: '你是复盘助手' },
        { role: 'user', content: '{"kills":5}' },
      ],
      temperature: 0.4,
      max_tokens: 600,
      response_format: { type: 'json_object' },
    });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect((init as { dispatcher?: unknown })?.dispatcher).toBeUndefined();
    expect(debug).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(debug.mock.calls)).not.toContain(apiKey);
  });

  it('parses fenced prose and OpenAI content-blocks responses returned by completeJson', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        chatCompletionResponse('前导文字\n```json\n{"headline":"A"}\n```\n尾部文字'),
      )
      .mockResolvedValueOnce(
        chatCompletionResponse([
          { type: 'text', text: '{"headline":' },
          { type: 'text', text: '"B"}' },
        ]),
      );

    const client = new OpenAiCompatLlmClient({
      baseUrl: 'https://relay.example.com/v1',
      apiKey,
      model: 'gpt-4o-mini',
      fetchImpl,
    });

    const first = await client.completeJson({ messages: [{ role: 'user', content: '1' }] });
    const second = await client.completeJson({ messages: [{ role: 'user', content: '2' }] });
    expect(first.data).toEqual({ headline: 'A' });
    expect(second.data).toEqual({ headline: 'B' });
  });

  it('downgrades response_format once on HTTP 400 and 422 without consuming transient retry budget', async () => {
    for (const status of [400, 422]) {
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(jsonResponse({ error: { message: 'unsupported response_format' } }, status))
        .mockResolvedValueOnce(jsonResponse({ error: { message: 'rate limited' } }, 429))
        .mockResolvedValueOnce(chatCompletionResponse('{"recovered":true}'));
      const warnLogs: Array<{ obj: Record<string, unknown>; msg?: string }> = [];
      const logger: LlmClientLogger = {
        warn: (obj: Record<string, unknown>, msg?: string) => {
          warnLogs.push({ obj, msg });
        },
      };

      const client = new OpenAiCompatLlmClient({
        baseUrl: 'https://relay.example.com/v1',
        apiKey,
        model: 'custom-model',
        maxRetries: 1,
        retryBaseDelayMs: 0,
        fetchImpl,
        logger,
      });

      const result = await client.completeJson({
        messages: [{ role: 'user', content: 'hi' }],
      });

      expect(result.data).toEqual({ recovered: true });
      expect(result.usedJsonMode).toBe(false);
      expect(fetchImpl).toHaveBeenCalledTimes(3);

      const firstBody = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body));
      const secondBody = JSON.parse(String(fetchImpl.mock.calls[1]?.[1]?.body));
      const thirdBody = JSON.parse(String(fetchImpl.mock.calls[2]?.[1]?.body));
      expect(firstBody.response_format).toEqual({ type: 'json_object' });
      expect(secondBody).not.toHaveProperty('response_format');
      expect(thirdBody).not.toHaveProperty('response_format');
      expect(warnLogs.length).toBe(2);
      expect(warnLogs[0]?.obj.status).toBe(status);
      expect(warnLogs[1]?.obj.status).toBe(429);
    }
  });

  it('fails immediately on a second 400 after response_format has already been dropped', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: 'bad json mode' }, 400))
      .mockResolvedValueOnce(jsonResponse({ error: 'still bad' }, 400));

    const client = new OpenAiCompatLlmClient({
      baseUrl: 'https://relay.example.com/v1',
      apiKey,
      model: 'gpt-4o-mini',
      maxRetries: 2,
      retryBaseDelayMs: 0,
      fetchImpl,
    });

    await expect(
      client.completeJson({ messages: [{ role: 'user', content: 'hi' }] }),
    ).rejects.toMatchObject({
      name: 'LlmClientError',
      status: 400,
      retryable: false,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('retries 429 and 503 up to maxRetries with backoff and succeeds or exhausts cleanly', async () => {
    vi.useFakeTimers();
    try {
      const fetchSuccess = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(jsonResponse({ error: 'busy' }, 429))
        .mockResolvedValueOnce(jsonResponse({ error: 'unavailable' }, 503))
        .mockResolvedValueOnce(chatCompletionResponse('{"ok":true}'));

      const clientSuccess = new OpenAiCompatLlmClient({
        baseUrl: 'https://relay.example.com/v1',
        apiKey,
        model: 'gpt-4o-mini',
        maxRetries: 2,
        retryBaseDelayMs: 100,
        fetchImpl: fetchSuccess,
      });

      const pendingSuccess = clientSuccess.completeJson({
        messages: [{ role: 'user', content: 'hi' }],
      });
      await vi.advanceTimersByTimeAsync(100);
      await vi.advanceTimersByTimeAsync(200);
      const res = await pendingSuccess;
      expect(res.data).toEqual({ ok: true });
      expect(fetchSuccess).toHaveBeenCalledTimes(3);

      const fetchExhaust = vi
        .fn<typeof fetch>()
        .mockResolvedValue(jsonResponse({ error: 'down' }, 503));
      const clientExhaust = new OpenAiCompatLlmClient({
        baseUrl: 'https://relay.example.com/v1',
        apiKey,
        model: 'gpt-4o-mini',
        maxRetries: 1,
        retryBaseDelayMs: 50,
        fetchImpl: fetchExhaust,
      });

      const exhaustPromise = clientExhaust
        .completeJson({ messages: [{ role: 'user', content: 'hi' }] })
        .catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(50);
      const err = await exhaustPromise;
      expect(err).toBeInstanceOf(LlmClientError);
      expect(err).toMatchObject({
        status: 503,
        retryable: true,
        endpoint: 'https://relay.example.com/v1/chat/completions',
        model: 'gpt-4o-mini',
      });
      expect(fetchExhaust).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never retries HTTP 401, 403, or 404', async () => {
    for (const status of [401, 403, 404]) {
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(jsonResponse({ error: `nope ${apiKey}` }, status));

      const client = new OpenAiCompatLlmClient({
        baseUrl: 'https://relay.example.com/v1',
        apiKey,
        model: 'gpt-4o-mini',
        maxRetries: 2,
        retryBaseDelayMs: 0,
        fetchImpl,
      });

      await expect(
        client.completeJson({ messages: [{ role: 'user', content: 'hi' }] }),
      ).rejects.toMatchObject({
        name: 'LlmClientError',
        status,
        retryable: false,
      });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  });

  it('aborts cleanly on timeout and retries transient network errors', async () => {
    const timeoutFetch = vi.fn<typeof fetch>().mockImplementation((_input, init) => {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) {
          reject(new Error('missing AbortSignal'));
          return;
        }
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });

    const timeoutClient = new OpenAiCompatLlmClient({
      baseUrl: 'https://relay.example.com/v1',
      apiKey,
      model: 'gpt-4o-mini',
      timeoutMs: 25,
      maxRetries: 0,
      retryBaseDelayMs: 0,
      fetchImpl: timeoutFetch,
    });

    await expect(
      timeoutClient.completeJson({ messages: [{ role: 'user', content: 'slow' }] }),
    ).rejects.toMatchObject({
      name: 'LlmClientError',
      retryable: true,
      message: expect.stringMatching(/timed out/i),
    });
    expect(timeoutFetch).toHaveBeenCalledTimes(1);

    const networkFetch = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError(`fetch failed Authorization: Bearer ${apiKey}`))
      .mockResolvedValueOnce(chatCompletionResponse('{"ok":true}'));

    const networkClient = new OpenAiCompatLlmClient({
      baseUrl: 'https://relay.example.com/v1',
      apiKey,
      model: 'gpt-4o-mini',
      maxRetries: 1,
      retryBaseDelayMs: 0,
      fetchImpl: networkFetch,
    });

    const res = await networkClient.completeJson({ messages: [{ role: 'user', content: 'hi' }] });
    expect(res.data).toEqual({ ok: true });
    expect(networkFetch).toHaveBeenCalledTimes(2);
  });

  it('never leaks apiKey or query secrets in error messages, error objects, or logger calls', async () => {
    const warnings: string[] = [];
    const adviceLogger: AdviceLogger = {
      warn: (msg: string) => {
        warnings.push(msg);
      },
    };
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonResponse({ error: { message: `Invalid key provided: ${apiKey}` } }, 429),
      )
      .mockRejectedValueOnce(new Error(`upstream leak Bearer ${apiKey}`));

    const client = new OpenAiCompatLlmClient({
      baseUrl: `https://user:pass@relay.example.com/v1?api_key=${apiKey}`,
      apiKey,
      model: 'gpt-4o-mini',
      maxRetries: 1,
      retryBaseDelayMs: 0,
      fetchImpl,
      logger: adviceLogger,
    });

    let caught: unknown;
    try {
      await client.completeJson({ messages: [{ role: 'user', content: 'hi' }] });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(LlmClientError);
    const llmErr = caught as LlmClientError;
    expect(llmErr.message).not.toContain(apiKey);
    expect(llmErr.message).not.toContain('pass');
    expect(llmErr.message).not.toContain('Authorization');
    expect(llmErr.endpoint).toBe('https://relay.example.com/v1/chat/completions');
    expect(JSON.stringify(llmErr)).not.toContain(apiKey);
    expect(llmErr.cause).toBeUndefined();

    expect(warnings.length).toBe(1);
    expect(warnings[0]).not.toContain(apiKey);
    expect(warnings[0]).not.toContain('pass');
    expect(warnings[0]).toContain('https://relay.example.com/v1/chat/completions');
    expect(warnings[0]).toContain('429');
  });

  it('also fails safely without leaking upstream content when choices or JSON are invalid', async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ choices: [] }))
      .mockResolvedValueOnce(chatCompletionResponse(`bad response ${apiKey}`));

    const client = new OpenAiCompatLlmClient({
      baseUrl: 'https://relay.example.com/v1',
      apiKey,
      model: 'gpt-4o-mini',
      fetchImpl,
    });

    await expect(
      client.completeJson({ messages: [{ role: 'user', content: '1' }] }),
    ).rejects.toMatchObject({
      name: 'LlmClientError',
      status: 200,
      retryable: false,
    });

    let parseErr: unknown;
    try {
      await client.completeJson({ messages: [{ role: 'user', content: '2' }] });
    } catch (err) {
      parseErr = err;
    }
    expect(parseErr).toBeInstanceOf(LlmClientError);
    expect((parseErr as LlmClientError).message).not.toContain(apiKey);
    expect((parseErr as LlmClientError).status).toBe(200);
  });

  it('retries HTTP 500, 502, and 504 transient errors', async () => {
    for (const status of [500, 502, 504]) {
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(jsonResponse({ error: 'upstream error' }, status))
        .mockResolvedValueOnce(chatCompletionResponse('{"ok":true}'));

      const client = new OpenAiCompatLlmClient({
        baseUrl: 'https://relay.example.com/v1',
        apiKey,
        model: 'gpt-4o-mini',
        maxRetries: 1,
        retryBaseDelayMs: 0,
        fetchImpl,
      });

      const res = await client.completeJson({ messages: [{ role: 'user', content: 'hi' }] });
      expect(res.data).toEqual({ ok: true });
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    }
  });

  it('supports pino logger directly and attaches/closes ProxyAgent when httpProxy is configured', async () => {
    const closeSpy = vi.spyOn(ProxyAgent.prototype, 'close').mockResolvedValue(undefined);
    const lines: string[] = [];
    const pinoLogger = pino(
      { level: 'debug' },
      {
        write: (chunk: string) => {
          lines.push(chunk);
        },
      },
    );
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: `boom ${apiKey}` }, 429))
      .mockResolvedValueOnce(chatCompletionResponse('{"ok":true}'));

    const client = new OpenAiCompatLlmClient({
      baseUrl: 'https://relay.example.com/v1',
      apiKey,
      model: 'gpt-4o-mini',
      httpProxy: 'http://127.0.0.1:7890',
      retryBaseDelayMs: 0,
      logger: pinoLogger,
      fetchImpl,
    });

    try {
      const res = await client.completeJson({ messages: [{ role: 'user', content: 'ping' }] });
      expect(res.data).toEqual({ ok: true });
      const init = fetchImpl.mock.calls[0]?.[1] as { dispatcher?: unknown } | undefined;
      expect(init?.dispatcher).toBeInstanceOf(ProxyAgent);
    } finally {
      await client.close();
      await client.close();
    }

    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(lines.length).toBe(2);
    expect(lines.join('\n')).not.toContain(apiKey);
    expect(JSON.parse(lines[0]!).status).toBe(429);
    expect(JSON.parse(lines[1]!).status).toBe(200);
    closeSpy.mockRestore();
  });

  it('blocks http://, localhost, internal hosts, and private IPs by default without calling fetch or retrying', async () => {
    const blockedUrls = [
      'http://relay.example.com/v1',
      'https://localhost/v1',
      'https://host.docker.internal/v1',
      'https://127.0.0.1/v1',
      'https://169.254.169.254/v1',
      'https://10.0.0.1/v1',
    ];

    for (const baseUrl of blockedUrls) {
      const fetchImpl = vi.fn<typeof fetch>();
      const client = new OpenAiCompatLlmClient({
        baseUrl,
        apiKey,
        model: 'gpt-4o-mini',
        maxRetries: 3,
        retryBaseDelayMs: 0,
        fetchImpl,
      });

      await expect(
        client.completeJson({ messages: [{ role: 'user', content: 'ping' }] }),
      ).rejects.toMatchObject({
        name: 'LlmClientError',
        retryable: false,
      });
      expect(fetchImpl).not.toHaveBeenCalled();
      await client.close();
    }
  });

  it('blocks DNS resolving to private IPs via lookupImpl and attaches/closes safePublicDispatcher', async () => {
    const privateLookup: SafeDnsLookupFn = (_host, _opts, cb) => {
      cb(null, [{ address: '10.20.30.40', family: 4 }]);
    };
    const fetchImpl = vi.fn<typeof fetch>();
    const blockedClient = new OpenAiCompatLlmClient({
      baseUrl: 'https://rebind.example.com/v1',
      apiKey,
      model: 'gpt-4o-mini',
      maxRetries: 2,
      retryBaseDelayMs: 0,
      fetchImpl,
      lookupImpl: privateLookup,
    });

    await expect(
      blockedClient.completeJson({ messages: [{ role: 'user', content: 'ping' }] }),
    ).rejects.toMatchObject({
      name: 'LlmClientError',
      retryable: false,
      message: expect.stringMatching(/non-public IP/i),
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    await blockedClient.close();

    // Public DNS lookup passes pre-check, attaches safe Agent dispatcher, sets redirect:'error', and closes idempotently
    const closeSpy = vi.spyOn(Agent.prototype, 'close').mockResolvedValue(undefined);
    const publicLookup: SafeDnsLookupFn = (_host, _opts, cb) => {
      cb(null, [{ address: '93.184.216.34', family: 4 }]);
    };
    const okFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(chatCompletionResponse('{"ok":true}'));
    const safeClient = new OpenAiCompatLlmClient({
      baseUrl: 'https://public.example.com/v1',
      apiKey,
      model: 'gpt-4o-mini',
      fetchImpl: okFetch,
      lookupImpl: publicLookup,
    });

    try {
      const result = await safeClient.completeJson({ messages: [{ role: 'user', content: 'hi' }] });
      expect(result.data).toEqual({ ok: true });
      const init = okFetch.mock.calls[0]?.[1] as { dispatcher?: unknown; redirect?: string } | undefined;
      expect(init?.redirect).toBe('error');
      expect(init?.dispatcher).toBeInstanceOf(Agent);
    } finally {
      await safeClient.close();
      await safeClient.close();
    }
    expect(closeSpy).toHaveBeenCalledTimes(1);
    closeSpy.mockRestore();
  });

  it('never retries runtime DNS-rebinding SsrfBlockedError or redirect errors', async () => {
    const ssrfFetch = vi
      .fn<typeof fetch>()
      .mockRejectedValue(
        new TypeError('fetch failed', {
          cause: new SsrfBlockedError('SSRF guard blocked "evil.example": non-public IP'),
        }),
      );
    const ssrfClient = new OpenAiCompatLlmClient({
      baseUrl: 'https://evil.example/v1',
      apiKey,
      model: 'gpt-4o-mini',
      maxRetries: 2,
      retryBaseDelayMs: 0,
      fetchImpl: ssrfFetch,
    });
    await expect(
      ssrfClient.completeJson({ messages: [{ role: 'user', content: 'hi' }] }),
    ).rejects.toMatchObject({
      name: 'LlmClientError',
      retryable: false,
      message: expect.stringMatching(/SSRF guard blocked/i),
    });
    expect(ssrfFetch).toHaveBeenCalledTimes(1);

    const redirectRejectFetch = vi
      .fn<typeof fetch>()
      .mockRejectedValue(
        new TypeError('fetch failed', {
          cause: new Error('unexpected redirect'),
        }),
      );
    const redirectClient = new OpenAiCompatLlmClient({
      baseUrl: 'https://relay.example.com/v1',
      apiKey,
      model: 'gpt-4o-mini',
      maxRetries: 2,
      retryBaseDelayMs: 0,
      fetchImpl: redirectRejectFetch,
    });
    await expect(
      redirectClient.completeJson({ messages: [{ role: 'user', content: 'hi' }] }),
    ).rejects.toMatchObject({
      name: 'LlmClientError',
      retryable: false,
      message: expect.stringMatching(/redirect/i),
    });
    expect(redirectRejectFetch).toHaveBeenCalledTimes(1);
    expect(redirectRejectFetch.mock.calls[0]?.[1]?.redirect).toBe('error');

    const redirectStatusFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } }),
      );
    const redirectStatusClient = new OpenAiCompatLlmClient({
      baseUrl: 'https://relay.example.com/v1',
      apiKey,
      model: 'gpt-4o-mini',
      maxRetries: 2,
      retryBaseDelayMs: 0,
      fetchImpl: redirectStatusFetch,
    });
    await expect(
      redirectStatusClient.completeJson({ messages: [{ role: 'user', content: 'hi' }] }),
    ).rejects.toMatchObject({
      name: 'LlmClientError',
      status: 302,
      retryable: false,
    });
    expect(redirectStatusFetch).toHaveBeenCalledTimes(1);
  });

  it('allows local http:// endpoint when allowPrivateUrl is true', async () => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        const parsed = JSON.parse(body) as { max_tokens?: number; response_format?: unknown };
        if (parsed.max_tokens === 1 && parsed.response_format === undefined) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: 'probe', choices: [{ message: { content: 'ok' } }] }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chat-local',
            model: 'ollama-local',
            choices: [{ message: { content: '{"local":true}' } }],
          }),
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const client = new OpenAiCompatLlmClient({
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'local-key',
      model: 'ollama-local',
      allowPrivateUrl: true,
    });

    try {
      const probe = await client.probeConnection(5_000);
      expect(probe.ok).toBe(true);
      expect(probe.status).toBe(200);
      expect(probe.latencyMs).toBeGreaterThanOrEqual(0);

      const completion = await client.completeJson({
        messages: [{ role: 'user', content: 'hi' }],
      });
      expect(completion.data).toEqual({ local: true });
      expect(completion.model).toBe('ollama-local');
    } finally {
      await client.close();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  it('probeConnection sends minimal ping payload, enforces SSRF guard, and never leaks apiKey', async () => {
    const okFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(chatCompletionResponse('ok'));
    const okClient = new OpenAiCompatLlmClient({
      baseUrl: 'https://relay.example.com/v1',
      apiKey,
      model: 'deepseek-chat',
      maxRetries: 3,
      fetchImpl: okFetch,
    });
    const okRes = await okClient.probeConnection(5_000);
    expect(okRes.ok).toBe(true);
    expect(okRes.status).toBe(200);
    expect(okRes.latencyMs).toBeGreaterThanOrEqual(0);
    expect(okFetch).toHaveBeenCalledTimes(1);
    const okInit = okFetch.mock.calls[0]?.[1];
    expect(okInit?.redirect).toBe('error');
    const okBody = JSON.parse(String(okInit?.body));
    expect(okBody).toEqual({
      model: 'deepseek-chat',
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 1,
      temperature: 0,
    });
    expect(okBody).not.toHaveProperty('response_format');

    const authFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ error: `bad key ${apiKey}` }, 401));
    const authClient = new OpenAiCompatLlmClient({
      baseUrl: 'https://relay.example.com/v1',
      apiKey,
      model: 'deepseek-chat',
      maxRetries: 3,
      fetchImpl: authFetch,
    });
    const authRes = await authClient.probeConnection();
    expect(authRes.ok).toBe(false);
    expect(authRes.status).toBe(401);
    expect(authRes.error).toContain('401');
    expect(authRes.error).not.toContain(apiKey);
    expect(authFetch).toHaveBeenCalledTimes(1);

    const ssrfFetch = vi.fn<typeof fetch>();
    const ssrfClient = new OpenAiCompatLlmClient({
      baseUrl: 'http://127.0.0.1:8080/v1',
      apiKey,
      model: 'deepseek-chat',
      fetchImpl: ssrfFetch,
    });
    const ssrfRes = await ssrfClient.probeConnection();
    expect(ssrfRes.ok).toBe(false);
    expect(ssrfRes.error).toMatch(/https|SSRF/i);
    expect(ssrfRes.error).not.toContain(apiKey);
    expect(ssrfFetch).not.toHaveBeenCalled();

    const netFetch = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error(`leak Bearer ${apiKey}`));
    const netClient = new OpenAiCompatLlmClient({
      baseUrl: 'https://relay.example.com/v1',
      apiKey,
      model: 'deepseek-chat',
      maxRetries: 3,
      fetchImpl: netFetch,
    });
    const netRes = await netClient.probeConnection();
    expect(netRes.ok).toBe(false);
    expect(netRes.error).toMatch(/network error/i);
    expect(netRes.error).not.toContain(apiKey);
    expect(netFetch).toHaveBeenCalledTimes(1);

    const invalidTimeoutRes = await okClient.probeConnection(0);
    expect(invalidTimeoutRes.ok).toBe(false);
    expect(invalidTimeoutRes.latencyMs).toBe(0);
  });

  it('creates and idempotently closes safePublicDispatcher by default when no custom fetchImpl or proxy is passed', async () => {
    const closeSpy = vi.spyOn(Agent.prototype, 'close').mockResolvedValue(undefined);
    const defaultClient = new OpenAiCompatLlmClient({
      baseUrl: 'https://relay.example.com/v1',
      apiKey,
      model: 'gpt-4o-mini',
    });
    try {
      await defaultClient.close();
      await defaultClient.close();
      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      closeSpy.mockRestore();
    }
  });
});
