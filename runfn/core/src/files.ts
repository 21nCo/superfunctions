import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { types } from "node:util";
import { RunFnError } from "./errors.js";
import { isOperationId } from "./input.js";
import { isPlainRecord, ownValue } from "./secrets.js";

export interface WorkspaceFile {
  path: string;
  bytes: Uint8Array;
  executable: boolean;
}

export interface WorkspaceApplyOptions {
  operationId: string;
  baseDigest: string;
  digest: string;
  updates: readonly WorkspaceFile[];
  deletes: readonly string[];
  signal?: AbortSignal;
}

export interface WorkspaceEntry {
  path: string;
  size: number;
  executable: boolean;
  digest: string;
}

export interface WorkspaceStatus {
  digest: string;
  pendingOperationId?: string;
  bootId: string;
}

const MAX_PATH_BYTES = 4095;
const MAX_SEGMENT_BYTES = 255;
const MAX_PATH_DEPTH = 64;
const MAX_APPLY_ENTRIES = 10_000;
const MAX_APPLY_BYTES = 64 * 1024 * 1024;

const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const byteLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteLength")!.get!;
const backingBuffer = Object.getOwnPropertyDescriptor(typedArrayPrototype, "buffer")!.get!;
const signalAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")!.get!;

export function validateWorkspacePath(path: unknown): string {
  if (typeof path !== "string" || path.length > MAX_PATH_BYTES ||
    /[\x00-\x1f<>:"\\|?*]/.test(path) || /[\uD800-\uDFFF]/u.test(path) ||
    path.normalize("NFC") !== path || Buffer.byteLength(path) > MAX_PATH_BYTES) {
    throw new RunFnError("PATH_OUTSIDE");
  }

  const segments = path.split("/");
  if (segments.length > MAX_PATH_DEPTH) throw new RunFnError("PATH_OUTSIDE");
  for (const segment of segments) {
    // Trailing dots and spaces, including dot segments, can name a different file on Windows.
    if (!segment || /[. ]$/.test(segment) || Buffer.byteLength(segment) > MAX_SEGMENT_BYTES ||
      /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?: *\.|$)/i.test(segment)) {
      throw new RunFnError("PATH_OUTSIDE");
    }
  }
  return path;
}

interface PathNode {
  name: string;
  children?: Map<string, PathNode>;
}

/** Each directory has one spelling and each file is a unique leaf. */
function addPath(paths: Map<string, PathNode>, path: string): void {
  const segments = path.split("/");
  for (const [index, name] of segments.entries()) {
    const alias = name.toLowerCase().toUpperCase().normalize("NFC");
    const isFile = index === segments.length - 1;
    const existing = paths.get(alias);
    if (existing && (existing.name !== name || isFile || !existing.children)) {
      throw new RunFnError("PATH_OUTSIDE");
    }
    const node = existing ?? { name, children: isFile ? undefined : new Map<string, PathNode>() };
    if (!existing) paths.set(alias, node);
    if (node.children) paths = node.children;
  }
}

function checkedDigest(digest: unknown): string {
  if (typeof digest !== "string" || digest.length !== 64 || !/^[0-9a-f]+$/.test(digest)) {
    throw new RunFnError("INVALID_INPUT");
  }
  return digest;
}

function readFile(input: unknown): { file: WorkspaceFile; size: number } {
  const path = validateWorkspacePath(ownValue(input, "path"));
  const bytes = ownValue(input, "bytes");
  const executable = ownValue(input, "executable");
  if (typeof executable !== "boolean" || !types.isUint8Array(bytes) ||
    types.isSharedArrayBuffer(backingBuffer.call(bytes))) {
    throw new RunFnError("INVALID_INPUT");
  }
  try {
    // The intrinsic rejects detached and out-of-bounds views without invoking user properties.
    Uint8Array.prototype.values.call(bytes);
  } catch {
    throw new RunFnError("INVALID_INPUT");
  }
  return { file: { path, bytes, executable }, size: byteLength.call(bytes) };
}

export function describeWorkspaceFile(input: WorkspaceFile): WorkspaceEntry {
  const { file, size } = readFile(input);
  return {
    path: file.path,
    size,
    executable: file.executable,
    digest: createHash("sha256").update(file.bytes).digest("hex"),
  };
}

/**
 * SHA-256 over a u32 entry count, then entries ordered by unsigned UTF-8 path bytes.
 * Each entry is u32 path length, path bytes, u64 file size, u8 executable (0 or 1),
 * and 32 raw SHA-256 bytes. Integers are big-endian.
 */
export function manifestDigest(entries: readonly WorkspaceEntry[]): string {
  if (types.isProxy(entries) || !Array.isArray(entries)) throw new RunFnError("INVALID_INPUT");
  const paths = new Map<string, PathNode>();
  const sorted: { path: Buffer; size: number; executable: boolean; digest: string }[] = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = ownValue(entries, index);
    const path = validateWorkspacePath(ownValue(entry, "path"));
    const size = ownValue(entry, "size");
    const executable = ownValue(entry, "executable");
    const digest = checkedDigest(ownValue(entry, "digest"));
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 ||
      typeof executable !== "boolean") {
      throw new RunFnError("INVALID_INPUT");
    }
    addPath(paths, path);
    sorted.push({ path: Buffer.from(path), size, executable, digest });
  }
  sorted.sort((left, right) => Buffer.compare(left.path, right.path));

  const hash = createHash("sha256");
  const length = Buffer.alloc(4);
  const metadata = Buffer.alloc(9);
  length.writeUInt32BE(sorted.length);
  hash.update(length);
  for (const entry of sorted) {
    length.writeUInt32BE(entry.path.length);
    metadata.writeBigUInt64BE(BigInt(entry.size));
    metadata[8] = Number(entry.executable);
    hash.update(length).update(entry.path).update(metadata).update(Buffer.from(entry.digest, "hex"));
  }
  return hash.digest("hex");
}

function readSignal(input: WorkspaceApplyOptions): AbortSignal | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(input, "signal");
  if (!descriptor) return undefined;
  if (!("value" in descriptor)) throw new RunFnError("INVALID_INPUT");
  const signal: unknown = descriptor.value;
  if (signal === undefined) return undefined;
  if (types.isProxy(signal) || !(signal instanceof AbortSignal)) throw new RunFnError("INVALID_INPUT");
  let aborted: boolean;
  try {
    aborted = signalAborted.call(signal);
  } catch {
    throw new RunFnError("INVALID_INPUT");
  }
  if (aborted) throw new RunFnError("ABORTED");
  return signal;
}

/** Check the entire delta before copying any payload bytes. */
export function prepareWorkspaceApply(input: WorkspaceApplyOptions): WorkspaceApplyOptions {
  if (!isPlainRecord(input)) throw new RunFnError("INVALID_INPUT");
  const operationId = ownValue(input, "operationId");
  const baseDigest = checkedDigest(ownValue(input, "baseDigest"));
  const digest = checkedDigest(ownValue(input, "digest"));
  const updates = ownValue(input, "updates");
  const deletes = ownValue(input, "deletes");
  if (!isOperationId(operationId) ||
    types.isProxy(updates) || !Array.isArray(updates) || types.isProxy(deletes) || !Array.isArray(deletes) ||
    updates.length + deletes.length > MAX_APPLY_ENTRIES) {
    throw new RunFnError("INVALID_INPUT");
  }
  const signal = readSignal(input);
  const paths = new Map<string, PathNode>();
  const files: WorkspaceFile[] = [];
  const removed: string[] = [];
  let totalBytes = 0;
  for (let index = 0; index < updates.length; index++) {
    const { file, size } = readFile(ownValue(updates, index));
    totalBytes += size;
    if (totalBytes > MAX_APPLY_BYTES) throw new RunFnError("INVALID_INPUT");
    addPath(paths, file.path);
    files.push(file);
  }
  for (let index = 0; index < deletes.length; index++) {
    const path = validateWorkspacePath(ownValue(deletes, index));
    addPath(paths, path);
    removed.push(path);
  }
  return {
    operationId,
    baseDigest,
    digest,
    updates: files.map((file) => ({ ...file, bytes: new Uint8Array(file.bytes) })),
    deletes: removed,
    ...(signal !== undefined && { signal }),
  };
}
