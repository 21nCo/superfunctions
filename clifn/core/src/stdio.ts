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

/**
 * Bytes the stream read for a chunk, measured before anything is copied. A stream with `setEncoding()` delivers
 * decoded strings, so the chunk is counted in that encoding, which gives the bytes it was decoded from.
 */
function chunkLength(chunk: Buffer | string, encoding: BufferEncoding | null | undefined): number {
  return Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk, encoding || "utf8");
}

/** Readers active on each stream: only the last one to stop pauses and unreferences it. */
const activeReaders = new WeakMap<NodeJS.ReadableStream, number>();

function addReader(stream: NodeJS.ReadableStream, delta: number): number {
  const count = (activeReaders.get(stream) ?? 0) + delta;
  activeReaders.set(stream, count);
  return count;
}

/**
 * Reads the stream to its end, counting bytes as they arrive. Past `maxBytes` it stops at once: it drops what it
 * read and removes its listeners; when no other reader is active on the stream it also pauses the stream and
 * unreferences its handle (so an open pipe writer does not keep the process alive), then rejects. It removes its
 * listeners whenever it settles, and resumes a stream an earlier reader paused.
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
    addReader(stream, 1);
    const cleanup = () => {
      stream.removeListener("data", onData);
      stream.removeListener("error", onError);
      stream.removeListener("end", onEnd);
      return addReader(stream, -1);
    };
    const onData = (received: unknown) => {
      // Converted once, so the text measured is the text kept.
      const chunk = Buffer.isBuffer(received) ? received : String(received);
      total += chunkLength(chunk, handle.readableEncoding);
      if (total > maxBytes) {
        chunks = [];
        if (cleanup() === 0) {
          // An error already queued or still being destroyed is absorbed until the stream errors or closes.
          stream.once("error", ignoreError);
          stream.once("close", () => stream.removeListener("error", ignoreError));
          stream.pause();
          if (typeof handle.unref === "function") {
            handle.unref();
            unreferenced.add(stream);
          }
        }
        reject(new InvalidJsonStdinError(tooLargeMessage(maxBytes)));
        return;
      }
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8"));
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
    // A stream paused by an earlier overflow (or a prompt) does not resume just because a listener was added.
    stream.resume();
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
