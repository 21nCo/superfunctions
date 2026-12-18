import { Writable } from "node:stream";

export class InvalidJsonStdinError extends Error {
  readonly code = "CLIFN_INVALID_STDIN_JSON";

  constructor(message: string) {
    super(message);
    this.name = "InvalidJsonStdinError";
  }
}

/** The default limit on the bytes `readJsonStdin` reads: 1 MiB. */
export const DEFAULT_MAX_STDIN_JSON_BYTES = 1024 * 1024;

export interface ReadJsonStdinOptions {
  /** Most bytes read before the input is rejected; a positive safe integer. Defaults to `DEFAULT_MAX_STDIN_JSON_BYTES`. */
  maxBytes?: number;
}

// Fixed messages: none repeats any of the input, so a secret piped in never reaches an error or its output.
const EMPTY_MESSAGE = "stdin is empty; expected one JSON document";
const INVALID_MESSAGE = "stdin does not contain one valid JSON document";

function tooLargeMessage(maxBytes: number): string {
  return `stdin is larger than the ${maxBytes}-byte limit for one JSON document`;
}

function resolveMaxBytes(options: ReadJsonStdinOptions | undefined): number {
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_STDIN_JSON_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new RangeError("maxBytes must be a positive safe integer");
  }
  return maxBytes;
}

interface HandleStream {
  readableEncoding?: BufferEncoding | null;
  ref?: () => void;
  unref?: () => void;
}

/** Streams whose handle this reader unreferenced on overflow; a later read references them again. */
const unreferenced = new WeakSet<NodeJS.ReadableStream>();

function ignoreError(): void {
  // An error already queued when the read was released belongs to no reader; it must not crash the process.
}

/** The chunk as UTF-8 bytes for parsing. */
function chunkBytes(chunk: unknown): Buffer {
  if (Buffer.isBuffer(chunk)) {
    return chunk;
  }
  return Buffer.from(String(chunk), "utf8");
}

/**
 * Bytes the stream read for a chunk. A stream with `setEncoding()` delivers decoded strings, so the chunk is counted
 * in that encoding, which gives the bytes it was decoded from.
 */
function rawLength(chunk: unknown, buffer: Buffer, encoding: BufferEncoding | null | undefined): number {
  if (Buffer.isBuffer(chunk) || typeof chunk !== "string" || !encoding) {
    return buffer.length;
  }
  return Buffer.byteLength(chunk, encoding);
}

/**
 * Reads the stream to its end, counting bytes as they arrive. Past `maxBytes` it stops at once: it drops what it
 * read, removes its listeners, pauses the stream and unreferences its handle (so an open pipe writer does not keep
 * the process alive), then rejects. It also removes its listeners when it settles.
 */
async function readBounded(stream: NodeJS.ReadableStream, maxBytes: number): Promise<string> {
  if ((stream as Partial<{ readableEnded: boolean }>).readableEnded === true) {
    // Already read to its end elsewhere: nothing is left, and no `end` would come.
    return "";
  }
  const handle = stream as HandleStream;
  if (unreferenced.has(stream)) {
    unreferenced.delete(stream);
    handle.ref?.();
  }
  return await new Promise((resolve, reject) => {
    let chunks: Buffer[] = [];
    let total = 0;
    const cleanup = () => {
      stream.removeListener("data", onData);
      stream.removeListener("error", onError);
      stream.removeListener("end", onEnd);
    };
    const onData = (chunk: unknown) => {
      const buffer = chunkBytes(chunk);
      total += rawLength(chunk, buffer, handle.readableEncoding);
      if (total > maxBytes) {
        chunks = [];
        cleanup();
        // A stream error already queued (destroy emits it on the next tick) is absorbed, then the guard goes.
        stream.once("error", ignoreError);
        setImmediate(() => stream.removeListener("error", ignoreError));
        stream.pause();
        if (typeof handle.unref === "function") {
          handle.unref();
          unreferenced.add(stream);
        }
        reject(new InvalidJsonStdinError(tooLargeMessage(maxBytes)));
        return;
      }
      chunks.push(buffer);
    };
    const onError = (error: unknown) => {
      cleanup();
      reject(error);
    };
    const onEnd = () => {
      cleanup();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    stream.on("data", onData);
    stream.on("error", onError);
    stream.on("end", onEnd);
  });
}

/**
 * Parses one JSON document from stdin (or `input`). Reads at most `maxBytes` bytes (1 MiB by default). Empty, invalid
 * and oversized input throw `InvalidJsonStdinError` (code `CLIFN_INVALID_STDIN_JSON`) with a fixed message that never
 * includes the input.
 */
export async function readJsonStdin<T>(
  input: NodeJS.ReadableStream = process.stdin,
  options?: ReadJsonStdinOptions
): Promise<T> {
  const maxBytes = resolveMaxBytes(options);
  const raw = (await readBounded(input, maxBytes)).trim();
  if (raw.length === 0) {
    throw new InvalidJsonStdinError(EMPTY_MESSAGE);
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new InvalidJsonStdinError(INVALID_MESSAGE);
  }
}

export function writeJsonStdout<T>(value: T, output: Writable = process.stdout): void {
  output.write(`${JSON.stringify(value)}\n`);
}
