/**
 * In-memory proxy-mode StorageAdapter for the workerd smoke test. It has no
 * signed URLs, so FileFn proxies upload and download bytes through its own
 * routes, which exercises the basePath-relative URLs it hands to clients.
 */
import type { StorageAdapter } from '@superfunctions/storage';

interface StoredObject {
  bytes: Uint8Array;
  contentType?: string;
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function toBytes(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk;
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  if (typeof chunk === 'string') return new TextEncoder().encode(chunk);
  throw new TypeError('memory storage accepts byte chunks only');
}

/** Objects by key (the storage target is ignored), for a test to seed and inspect what FileFn stored. */
export interface MemoryObjects {
  get(key: string): Uint8Array | undefined;
  set(key: string, bytes: Uint8Array): void;
  has(key: string): boolean;
  delete(key: string): void;
  keys(): string[];
}

export function createMemoryStorage(): StorageAdapter {
  return build(false).storage;
}

export function createInspectableMemoryStorage(): { storage: StorageAdapter; objects: MemoryObjects } {
  return build(true);
}

function build(ignoreTarget: boolean): { storage: StorageAdapter; objects: MemoryObjects } {
  const objects = new Map<string, StoredObject>();
  const prefix = 'default:';
  // An inspected storage serves one bucket, so a test seeds and reads plain keys whatever the target.
  const keyOf = (input: { key: string; target?: string }) => (ignoreTarget ? prefix : `${input.target ?? 'default'}:`) + input.key;
  const inspect: MemoryObjects = {
    get: (key) => objects.get(`${prefix}${key}`)?.bytes,
    set: (key, bytes) => { objects.set(`${prefix}${key}`, { bytes }); },
    has: (key) => objects.has(`${prefix}${key}`),
    delete: (key) => { objects.delete(`${prefix}${key}`); },
    keys: () => [...objects.keys()].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length)),
  };

  const storage: StorageAdapter = {
    name: 'memory',
    capabilities: {
      signedUploadUrls: false,
      signedDownloadUrls: false,
      multipart: false,
      proxyStreamingUpload: true,
      proxyStreamingDownload: true,
    },
    async statObject(input) {
      const object = objects.get(keyOf(input));
      if (!object) throw new Error(`object not found: ${input.key}`);
      return { key: input.key, size: object.bytes.byteLength, contentType: object.contentType };
    },
    async deleteObject(input) {
      objects.delete(keyOf(input));
    },
    async openUploadStream(input) {
      const chunks: Uint8Array[] = [];
      return new WritableStream<unknown>({
        write(chunk) {
          chunks.push(toBytes(chunk));
        },
        close() {
          objects.set(keyOf(input), { bytes: concat(chunks), contentType: input.contentType });
        },
      });
    },
    async openDownloadStream(input) {
      const object = objects.get(keyOf(input));
      if (!object) throw new Error(`object not found: ${input.key}`);
      const bytes = input.range
        ? object.bytes.slice(input.range.start, input.range.endInclusive + 1)
        : object.bytes;
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      });
    },
  };
  return { storage, objects: inspect };
}
