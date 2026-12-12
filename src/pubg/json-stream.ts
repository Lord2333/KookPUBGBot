import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { createGunzip } from 'node:zlib';

export const TELEMETRY_MAX_BYTES = 80 * 1024 * 1024;

export type TelemetryByteStream =
  | ReadableStream<Uint8Array>
  | NodeReadableStream<Uint8Array>
  | AsyncIterable<Uint8Array>;

const GZIP_MAGIC_BYTE_0 = 0x1f;
const GZIP_MAGIC_BYTE_1 = 0x8b;
const MAX_GUNZIP_CHUNK_SIZE = 16 * 1024;
const MIN_GUNZIP_CHUNK_SIZE = 64;

const enum ParserState {
  BeforeArray = 0,
  ExpectValueOrEnd = 1,
  ExpectValue = 2,
  InObject = 3,
  ExpectCommaOrEnd = 4,
  AfterArray = 5,
}

interface ChunkSource {
  next(): Promise<Uint8Array | null>;
  close(): Promise<void>;
}

function isReadableStream(
  input: TelemetryByteStream,
): input is ReadableStream<Uint8Array> | NodeReadableStream<Uint8Array> {
  return (
    typeof input === 'object' &&
    input !== null &&
    'getReader' in input &&
    typeof input.getReader === 'function'
  );
}

function toUint8Array(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) {
    return chunk;
  }
  if (ArrayBuffer.isView(chunk)) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  if (chunk instanceof ArrayBuffer) {
    return new Uint8Array(chunk);
  }
  throw new TypeError('Expected Uint8Array chunk in telemetry byte stream');
}

function createChunkSource(input: TelemetryByteStream): ChunkSource {
  if (isReadableStream(input)) {
    const reader = input.getReader();
    let done = false;
    let closed = false;

    return {
      async next(): Promise<Uint8Array | null> {
        while (!done) {
          const result = await reader.read();
          if (result.done) {
            done = true;
            return null;
          }
          const bytes = toUint8Array(result.value);
          if (bytes.byteLength > 0) {
            return bytes;
          }
        }
        return null;
      },
      async close(): Promise<void> {
        if (closed) {
          return;
        }
        closed = true;
        try {
          if (!done) {
            await reader.cancel().catch(() => {});
          }
        } finally {
          try {
            reader.releaseLock();
          } catch {
            // Lock may already be released after stream cancellation/error
          }
        }
      },
    };
  }

  const iterator = input[Symbol.asyncIterator]();
  let done = false;
  let closed = false;

  return {
    async next(): Promise<Uint8Array | null> {
      while (!done) {
        const result = await iterator.next();
        if (result.done) {
          done = true;
          return null;
        }
        const bytes = toUint8Array(result.value);
        if (bytes.byteLength > 0) {
          return bytes;
        }
      }
      return null;
    },
    async close(): Promise<void> {
      if (closed) {
        return;
      }
      closed = true;
      if (!done && typeof iterator.return === 'function') {
        await iterator.return().catch(() => {});
      }
    },
  };
}

function isJsonWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

class JsonArrayStreamParser {
  private state: ParserState = ParserState.BeforeArray;
  private depth = 0;
  private inString = false;
  private escapeNext = false;
  private readonly objectParts: string[] = [];

  *feed(text: string): Generator<Record<string, unknown>> {
    const len = text.length;
    if (len === 0) {
      return;
    }

    let captureStart = this.state === ParserState.InObject ? 0 : -1;

    for (let i = 0; i < len; i += 1) {
      const code = text.charCodeAt(i);

      if (this.state === ParserState.InObject) {
        if (this.inString) {
          if (this.escapeNext) {
            this.escapeNext = false;
          } else if (code === 0x5c) {
            // '\\'
            this.escapeNext = true;
          } else if (code === 0x22) {
            // '"'
            this.inString = false;
          }
        } else if (code === 0x22) {
          // '"'
          this.inString = true;
        } else if (code === 0x7b) {
          // '{'
          this.depth += 1;
        } else if (code === 0x7d) {
          // '}'
          this.depth -= 1;
          if (this.depth === 0) {
            const tail = text.slice(captureStart, i + 1);
            let rawJson: string;
            if (this.objectParts.length === 0) {
              rawJson = tail;
            } else {
              this.objectParts.push(tail);
              rawJson = this.objectParts.join('');
              this.objectParts.length = 0;
            }
            captureStart = -1;
            this.state = ParserState.ExpectCommaOrEnd;

            const parsed: unknown = JSON.parse(rawJson);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              throw new SyntaxError('Expected JSON object element inside telemetry array');
            }
            yield parsed as Record<string, unknown>;
          }
        }
        continue;
      }

      if (isJsonWhitespace(code)) {
        continue;
      }

      switch (this.state) {
        case ParserState.BeforeArray:
          if (code === 0x5b) {
            // '['
            this.state = ParserState.ExpectValueOrEnd;
          } else {
            throw new SyntaxError(
              `Expected '[' at start of telemetry JSON array, got '${text[i]}'`,
            );
          }
          break;

        case ParserState.ExpectValueOrEnd:
          if (code === 0x5d) {
            // ']'
            this.state = ParserState.AfterArray;
          } else if (code === 0x7b) {
            // '{'
            this.state = ParserState.InObject;
            this.depth = 1;
            this.inString = false;
            this.escapeNext = false;
            this.objectParts.length = 0;
            captureStart = i;
          } else {
            throw new SyntaxError(
              `Expected '{' or ']' in telemetry JSON array, got '${text[i]}'`,
            );
          }
          break;

        case ParserState.ExpectValue:
          if (code === 0x7b) {
            // '{'
            this.state = ParserState.InObject;
            this.depth = 1;
            this.inString = false;
            this.escapeNext = false;
            this.objectParts.length = 0;
            captureStart = i;
          } else {
            throw new SyntaxError(
              `Expected '{' after ',' in telemetry JSON array, got '${text[i]}'`,
            );
          }
          break;

        case ParserState.ExpectCommaOrEnd:
          if (code === 0x2c) {
            // ','
            this.state = ParserState.ExpectValue;
          } else if (code === 0x5d) {
            // ']'
            this.state = ParserState.AfterArray;
          } else {
            throw new SyntaxError(
              `Expected ',' or ']' in telemetry JSON array, got '${text[i]}'`,
            );
          }
          break;

        case ParserState.AfterArray:
          throw new SyntaxError(
            `Unexpected trailing token '${text[i]}' after telemetry JSON array`,
          );
      }
    }

    if (this.state === ParserState.InObject && captureStart >= 0 && captureStart < len) {
      this.objectParts.push(text.slice(captureStart));
    }
  }

  finish(): void {
    if (this.state !== ParserState.AfterArray) {
      throw new SyntaxError('Unexpected end of telemetry JSON stream');
    }
  }
}

async function* iterUncompressedChunks(
  source: ChunkSource,
  initialChunks: Uint8Array[],
  isGzip: boolean,
  maxBytes: number,
): AsyncGenerator<Uint8Array> {
  let uncompressedBytes = 0;

  const checkSizeLimit = (chunk: Uint8Array): void => {
    uncompressedBytes += chunk.byteLength;
    if (uncompressedBytes > maxBytes) {
      throw new Error(`Telemetry exceeds size limit (${maxBytes} bytes)`);
    }
  };

  if (!isGzip) {
    for (const chunk of initialChunks) {
      checkSizeLimit(chunk);
      yield chunk;
    }
    while (true) {
      const next = await source.next();
      if (next === null) {
        break;
      }
      checkSizeLimit(next);
      yield next;
    }
    return;
  }

  const gunzipChunkSize = Math.min(
    MAX_GUNZIP_CHUNK_SIZE,
    Math.max(MIN_GUNZIP_CHUNK_SIZE, maxBytes),
  );
  const gunzip = createGunzip({
    chunkSize: gunzipChunkSize,
  });

  const queue: Uint8Array[] = [];
  let ended = false;
  let fatalError: Error | null = null;
  let notify: (() => void) | null = null;
  let woken = false;
  let initialIndex = 0;
  let inputEof = false;
  let chunkInFlight = false;

  const wake = (): void => {
    woken = true;
    if (notify) {
      const fn = notify;
      notify = null;
      fn();
    }
  };

  gunzip.on('data', (rawChunk: unknown) => {
    const chunk = toUint8Array(rawChunk);
    if (chunk.byteLength === 0) {
      return;
    }
    uncompressedBytes += chunk.byteLength;
    if (uncompressedBytes > maxBytes) {
      fatalError = new Error(`Telemetry exceeds size limit (${maxBytes} bytes)`);
      if (!gunzip.destroyed) {
        gunzip.destroy();
      }
      wake();
      return;
    }
    queue.push(chunk);
    gunzip.pause();
    wake();
  });

  gunzip.on('error', (err: Error) => {
    if (!fatalError) {
      fatalError = err;
    }
    wake();
  });

  gunzip.on('end', () => {
    ended = true;
    wake();
  });

  gunzip.on('close', () => {
    ended = true;
    wake();
  });

  const feedNextCompressedChunk = async (): Promise<void> => {
    if (chunkInFlight || inputEof || fatalError || ended || gunzip.destroyed) {
      return;
    }
    chunkInFlight = true;
    try {
      let nextChunk: Uint8Array | null;
      if (initialIndex < initialChunks.length) {
        nextChunk = initialChunks[initialIndex]!;
        initialIndex += 1;
      } else {
        nextChunk = await source.next();
      }

      if (fatalError || ended || gunzip.destroyed) {
        chunkInFlight = false;
        wake();
        return;
      }

      if (nextChunk === null) {
        inputEof = true;
        chunkInFlight = false;
        gunzip.end();
        return;
      }

      gunzip.write(nextChunk, (err) => {
        chunkInFlight = false;
        if (err && !fatalError) {
          fatalError = err;
        }
        wake();
      });
    } catch (err) {
      chunkInFlight = false;
      if (!fatalError) {
        fatalError = err instanceof Error ? err : new Error(String(err));
      }
      if (!gunzip.destroyed) {
        gunzip.destroy();
      }
      wake();
    }
  };

  try {
    while (true) {
      if (fatalError) {
        throw fatalError;
      }
      if (queue.length > 0) {
        yield queue.shift()!;
        continue;
      }
      if (ended) {
        break;
      }

      woken = false;
      if (gunzip.isPaused()) {
        gunzip.resume();
      }
      if (!chunkInFlight && !inputEof && queue.length === 0 && !fatalError && !ended) {
        void feedNextCompressedChunk();
      }
      if (!woken && queue.length === 0 && !fatalError && !ended) {
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
      }
    }
  } finally {
    gunzip.removeAllListeners();
    gunzip.on('error', () => {});
    if (!gunzip.destroyed) {
      gunzip.destroy();
    }
  }
}

export async function* readTelemetryArrayFromStream(
  input: TelemetryByteStream,
  maxBytes: number = TELEMETRY_MAX_BYTES,
): AsyncGenerator<Record<string, unknown>> {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new RangeError(`maxBytes must be a positive finite number, got ${maxBytes}`);
  }

  const source = createChunkSource(input);

  try {
    const firstChunk = await source.next();
    if (firstChunk === null) {
      throw new SyntaxError('Unexpected end of telemetry JSON stream (empty stream)');
    }

    const initialChunks: Uint8Array[] = [firstChunk];
    let isGzip = false;

    if (firstChunk[0] === GZIP_MAGIC_BYTE_0) {
      if (firstChunk.byteLength >= 2) {
        isGzip = firstChunk[1] === GZIP_MAGIC_BYTE_1;
      } else {
        const secondChunk = await source.next();
        if (secondChunk !== null) {
          initialChunks.push(secondChunk);
          isGzip = secondChunk[0] === GZIP_MAGIC_BYTE_1;
        }
      }
    }

    const decoder = new TextDecoder('utf-8');
    const parser = new JsonArrayStreamParser();

    for await (const chunk of iterUncompressedChunks(source, initialChunks, isGzip, maxBytes)) {
      const text = decoder.decode(chunk, { stream: true });
      if (text.length > 0) {
        yield* parser.feed(text);
      }
    }

    const trailingText = decoder.decode();
    if (trailingText.length > 0) {
      yield* parser.feed(trailingText);
    }

    parser.finish();
  } finally {
    await source.close();
  }
}
