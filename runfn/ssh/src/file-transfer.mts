import { randomBytes } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { lstat, mkdir, open, rename, unlink, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { RunFnError, validateWorkspacePath, type CopyOptions } from "@runfn/core";
import { packFolder, unpackFolder } from "@runfn/core/archive";
import { linuxPathOnly } from "./directory.mts";

const maxFileBytes = 64 * 1024 * 1024;
const frameBytes = 64 * 1024;

export type FileOperation = "read" | "write" | "archiveUpload" | "archiveDownload";

export async function* fileChunks(source: ReadableStream<Uint8Array>, signal?: AbortSignal) {
  const reader = source.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  let complete = false;
  try {
    signal?.throwIfAborted();
    while (true) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      if (!(value instanceof Uint8Array)) throw new RunFnError("TRANSFER_FAILED");
      yield value;
    }
    complete = true;
  } finally {
    signal?.removeEventListener("abort", cancel);
    if (!complete && !signal?.aborted) cancel();
    reader.releaseLock();
  }
}

export async function* encodeFile(
  source: ReadableStream<Uint8Array>, signal: AbortSignal, onTerminator?: () => void, archive = false,
) {
  let total = 0;
  for await (const value of fileChunks(source, signal)) {
    if (!archive && (total += value.length) > maxFileBytes) throw new RunFnError("TRANSFER_FAILED");
    for (let offset = 0; offset < value.length; offset += frameBytes) {
      const frame = value.subarray(offset, offset + frameBytes);
      const size = Buffer.alloc(4);
      size.writeUInt32BE(frame.length);
      yield size;
      yield frame;
    }
  }
  onTerminator?.();
  yield Buffer.alloc(4);
}

async function* decodeFile(source: AsyncIterable<Buffer>, maxBytes = maxFileBytes) {
  const header = Buffer.alloc(4);
  let head = 0;
  let remaining = 0;
  let total = 0;
  let complete = false;
  for await (const chunk of source) {
    let offset = 0;
    while (offset < chunk.length) {
      if (complete) throw new RunFnError("TRANSFER_FAILED");
      if (remaining === 0) {
        const take = Math.min(4 - head, chunk.length - offset);
        chunk.copy(header, head, offset, offset + take);
        head += take;
        offset += take;
        if (head !== 4) continue;
        head = 0;
        remaining = header.readUInt32BE();
        if (remaining === 0) complete = true;
        if (remaining > frameBytes || total + remaining > maxBytes) throw new RunFnError("TRANSFER_FAILED");
      } else {
        const take = Math.min(remaining, chunk.length - offset);
        yield chunk.subarray(offset, offset + take);
        total += take;
        remaining -= take;
        offset += take;
      }
    }
  }
  if (!complete) throw new RunFnError("TRANSFER_FAILED");
}

export async function transferFile(root: string, verb: FileOperation, path: string, options: CopyOptions) {
  const parts = validateWorkspacePath(path).split("/");
  const leaf = parts.pop()!;
  let parent: FileHandle | undefined;
  let directory = root;
  try {
    for (const [index, part] of [root, ...parts].entries()) {
      const candidate = index === 0 ? root : join(directory, part);
      if (index > 0 && (verb === "write" || verb === "archiveUpload")) {
        await mkdir(candidate, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        });
      }
      const previous = parent;
      parent = await open(candidate, linuxPathOnly | constants.O_DIRECTORY | constants.O_NOFOLLOW)
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOTDIR" || error.code === "ELOOP") throw new RunFnError("PATH_OUTSIDE");
          throw error;
        });
      await previous?.close();
      if ((await parent.stat()).uid !== process.getuid?.()) throw new RunFnError("PATH_OUTSIDE");
      directory = `/proc/self/fd/${parent.fd}`;
    }
    await transferBelowParent(join(directory, leaf), verb, options);
  } finally {
    await parent?.close();
  }
}

async function transferBelowParent(destination: string, verb: FileOperation, options: CopyOptions) {
  if (verb === "archiveUpload") {
    // The archive reader enforces its own limits. The terminator distinguishes complete input from a dropped SSH stream.
    const archive = Readable.from(decodeFile(process.stdin, Infinity));
    await unpackFolder(Readable.toWeb(archive) as ReadableStream<Uint8Array>, destination, options);
    return;
  }
  if (verb === "archiveDownload") {
    const source = await packFolder(destination, options);
    await pipeline(Readable.from(fileChunks(source, options.signal)), process.stdout, { signal: options.signal });
    return;
  }
  if (verb === "read") {
    const source = await open(destination, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await source.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxFileBytes) throw new RunFnError("PATH_OUTSIDE");
      await pipeline(source.createReadStream(), async function* (input) {
        let remaining = maxFileBytes;
        for await (const chunk of input) {
          remaining -= chunk.length;
          if (remaining < 0) throw new RunFnError("TRANSFER_FAILED");
          yield chunk;
        }
      }, process.stdout, { signal: options.signal });
    } finally {
      await source.close();
    }
    return;
  }
  const temp = join(dirname(destination), `.runfn-write-${randomBytes(12).toString("hex")}`);
  try {
    const previous = await lstat(destination).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (previous && (!previous.isFile() || previous.nlink !== 1)) throw new RunFnError("PATH_OUTSIDE");
    await pipeline(process.stdin, input => decodeFile(input, maxFileBytes), createWriteStream(temp, { flags: "wx", mode: 0o600 }),
      { signal: options.signal });
    await rename(temp, destination);
  } finally {
    await unlink(temp).catch(() => {});
  }
}
