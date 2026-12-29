import type { MultipartPartDescriptor, StorageObjectStat } from '@superfunctions/storage';
import { createMultipartInvalidError, createStorageError } from '@superfunctions/storage/internal/errors';
import { toHex } from './sigv4.js';

interface R2BindingObject {
  size: number;
  httpEtag: string;
  uploaded: Date;
  httpMetadata?: { contentType?: string };
  checksums?: { sha256?: ArrayBuffer };
}

interface R2WriteOptions {
  httpMetadata?: { contentType: string };
  customMetadata?: Record<string, string>;
}

type Part = Pick<MultipartPartDescriptor, 'partNumber' | 'etag'>;

interface R2BindingMultipartUpload {
  readonly uploadId?: string;
  uploadPart(partNumber: number, value: Uint8Array): Promise<Part>;
  complete(parts: Part[]): Promise<unknown>;
  abort(): Promise<void>;
}

// Workers and DOM stream declarations differ in the shape of a completed read.
interface R2BindingReadableStream {
  readonly locked: boolean;
  cancel(reason?: unknown): Promise<void>;
  getReader(): {
    read(): Promise<{ done: boolean; value?: unknown }>;
    releaseLock(): void;
  };
}

type StreamRead<T> = { done: false; value: T } | { done: true; value?: undefined };
type BindingReader<T> = Pick<ReadableStreamDefaultReader<T>, 'closed' | 'cancel' | 'releaseLock'>;

// Workers and DOM have different reader results and stream overloads.
interface BindingWriteStream<T> extends R2BindingReadableStream {
  getReader(): BindingReader<T> & { read(): Promise<StreamRead<T>> };
  getReader(options: { mode: 'byob' }): BindingReader<T> & {
    read<V extends ArrayBufferView>(view: V): Promise<StreamRead<V>>;
    readAtLeast<V extends ArrayBufferView>(min: number, view: V): Promise<StreamRead<V>>;
  };
  pipeThrough<U>(transform: { readable: { locked: boolean }; writable: { locked: boolean } }): BindingWriteStream<U>;
  pipeTo(destination: { locked: boolean }): Promise<void>;
  tee(): [BindingWriteStream<T>, BindingWriteStream<T>];
  values(options?: { preventCancel?: boolean }): AsyncIterableIterator<T>;
  [Symbol.asyncIterator](options?: { preventCancel?: boolean }): AsyncIterableIterator<T>;
}

interface BindingHeaders extends Pick<Headers, 'get' | 'set' | 'delete' | 'append' | 'has'> {
  getAll(name: string): string[];
  forEach<This>(callback: (this: This, value: string, key: string, parent: BindingHeaders) => void, thisArg?: This): void;
  entries(): IterableIterator<[string, string]>;
  keys(): IterableIterator<string>;
  values(): IterableIterator<string>;
  [Symbol.iterator](): IterableIterator<[string, string]>;
}

type WriteStream = BindingWriteStream<Uint8Array> & ReadableStream<Uint8Array>;

interface ResumableBindingUpload extends Omit<R2BindingMultipartUpload, 'uploadPart'> {
  uploadPart: (partNumber: number, value: Uint8Array | WriteStream) => Promise<Part>;
}

/** The subset of the Workers R2Bucket API used by the adapter. */
export interface R2BucketBinding {
  head(key: string): Promise<R2BindingObject | null>;
  /** The returned body is a native Workers readable stream. */
  get(key: string, options?: { range?: { offset: number; length: number } }): Promise<
    (Partial<R2BindingObject> & { body: R2BindingReadableStream }) | null
  >;
  delete(key: string): Promise<void>;
  put(key: string, value: Uint8Array, options?: R2WriteOptions): Promise<R2BindingObject | null>;
  createMultipartUpload(key: string, options?: R2WriteOptions): Promise<R2BindingMultipartUpload>;
  resumeMultipartUpload?(key: string, uploadId: string): ResumableBindingUpload;
  list?(options: { prefix?: string; cursor?: string; limit?: number }): Promise<
    { objects: { key: string }[] } & ({ truncated: true; cursor: string } | { truncated: false })
  >;
}

/** A binding that honors R2's checksummed and conditional streaming writes. */
export interface R2CheckedWriteBinding extends R2BucketBinding {
  put: (
    key: string,
    value: Uint8Array | WriteStream,
    options?: R2WriteOptions & { sha256?: string; onlyIf?: BindingHeaders & Headers },
  ) => Promise<R2BindingObject | null>;
}

const PART_SIZE = 5 * 1024 * 1024;
const MAX_PARTS = 10_000;

export interface ProxyMultipart {
  begin(key: string, contentType?: string, metadata?: Record<string, string>): Promise<{ uploadId: string }>;
  putPart(key: string, uploadId: string, partNumber: number, body: ReadableStream<Uint8Array>, bytes: number):
    Promise<MultipartPartDescriptor>;
  complete(key: string, uploadId: string, parts: readonly Part[]): Promise<void>;
  abort(key: string, uploadId: string): Promise<void>;
}

export interface R2ObjectStat extends StorageObjectStat {
  /** Stored whole-object SHA-256 in lowercase hex, when present. */
  sha256?: string;
}

export interface R2PutObjectInput {
  key: string;
  body: ReadableStream<Uint8Array>;
  bytes: number;
  contentType?: string;
  /** Expected SHA-256 in hex. R2 checks this before committing the object. */
  sha256?: string;
  ifAbsent?: boolean;
}

export function bindingStat(key: string, object: Partial<R2BindingObject>): R2ObjectStat {
  if (object.size === undefined) {
    throw createStorageError('R2 binding returned no object metadata', 'STORAGE_CAPABILITY_UNSUPPORTED');
  }
  const sha256 = object.checksums?.sha256;
  return {
    key,
    size: object.size,
    contentType: object.httpMetadata?.contentType,
    etag: object.httpEtag,
    lastModifiedAt: object.uploaded?.toISOString(),
    ...(sha256 && { sha256: toHex(sha256) }),
  };
}

// Workers requires a length-bearing stream. Verify the byte count before R2
// can commit the last byte, without buffering a part in memory.
async function sendStream<T>(
  body: ReadableStream<Uint8Array>,
  bytes: number,
  send: (stream: ReadableStream<Uint8Array>) => Promise<T>
): Promise<T> {
  if (!Number.isSafeInteger(bytes) || bytes < 0 || body.locked) {
    throw createStorageError('Expected an unlocked stream and a non-negative byte length', 'STORAGE_UPLOAD_INVALID');
  }
  const Fixed = (globalThis as { FixedLengthStream?: new (length: number) => TransformStream<Uint8Array, Uint8Array> })
    .FixedLengthStream;
  let fallbackController: TransformStreamDefaultController<Uint8Array> | undefined;
  const stream = bytes === 0 ? undefined : Fixed ? new Fixed(bytes) : new TransformStream<Uint8Array, Uint8Array>({
    start(controller) { fallbackController = controller; },
  });
  const writer = stream?.writable.getWriter();
  const reader = body.getReader();
  let transferFailed = false;

  async function transfer(): Promise<void> {
    let remaining = bytes;
    let lastByte: number | undefined;
    try {
      for (;;) {
        const { done, value: chunk } = await reader.read();
        if (done) break;
        if (!(chunk instanceof Uint8Array) || chunk.byteLength > remaining) {
          throw createStorageError('Invalid upload chunk or length', 'STORAGE_UPLOAD_INVALID');
        }
        if (chunk.byteLength === 0) continue;
        remaining -= chunk.byteLength;
        if (remaining > 0) {
          await writer?.write(chunk);
        } else {
          const lastIndex = chunk.byteLength - 1;
          lastByte = chunk[lastIndex];
          if (lastIndex > 0) await writer?.write(chunk.subarray(0, lastIndex));
        }
      }
      if (remaining) throw createStorageError('Incomplete upload body', 'STORAGE_UPLOAD_INVALID');
      if (lastByte !== undefined) await writer?.write(Uint8Array.of(lastByte));
      await writer?.close();
    } catch (error) {
      transferFailed = true;
      throw error;
    }
  }

  try {
    if (!stream) {
      // A zero-byte R2 write can commit without reading the body at all.
      await transfer();
      return await send(new Response('').body!);
    }
    const [result] = await Promise.all([send(stream.readable), transfer()]);
    return result;
  } catch (error) {
    // Choose the caller's error before waking the other side of the transfer.
    void reader.cancel(error).catch(() => {});
    if (!transferFailed && stream && !stream.readable.locked) {
      void stream.readable.cancel(error).catch(() => {});
    } else if (!transferFailed && fallbackController) {
      // Abort waits for an in-flight write that a locked reader may never pull.
      fallbackController.error(error);
    } else {
      // A late reader must see a transfer error instead of a clean end of stream.
      void writer?.abort(error).catch(() => {});
    }
    throw error;
  } finally {
    reader.releaseLock();
    writer?.releaseLock();
  }
}

export async function putBindingObject(
  binding: R2BucketBinding, input: R2PutObjectInput, checkedWrites: boolean,
): Promise<R2ObjectStat> {
  const { key, body, bytes, contentType, sha256, ifAbsent } = input;
  if (!checkedWrites) {
    let stored: unknown;
    let write: Promise<void> | undefined;
    const sink = createBindingUploadStream(binding, key, contentType, (object) => { stored = object; });
    try {
      await sendStream(body, bytes, (stream) => {
        write = stream.pipeTo(sink);
        return write;
      });
    } catch (error) {
      // A short or broken body may fail the length gate while a part is
      // still uploading. Let the sink finish aborting before we return.
      await write?.catch(() => {});
      throw error;
    }
    // Legacy multipart completion may succeed without an R2 object. The
    // stream has already verified the byte count and metadata is optional.
    const object = stored && typeof stored === 'object' ? stored as Partial<R2BindingObject> : undefined;
    const { size, httpEtag, uploaded, checksums, httpMetadata } = object ?? {};
    const storedSha256 = checksums?.sha256;
    const storedContentType = httpMetadata?.contentType;
    return {
      key,
      size: typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 ? size : bytes,
      contentType: typeof storedContentType === 'string' ? storedContentType : contentType,
      etag: typeof httpEtag === 'string' ? httpEtag : undefined,
      lastModifiedAt: uploaded instanceof Date && Number.isFinite(uploaded.getTime()) ? uploaded.toISOString() : undefined,
      ...(storedSha256 instanceof ArrayBuffer && storedSha256.byteLength === 32 && { sha256: toHex(storedSha256) }),
    };
  }
  if (sha256 !== undefined && (typeof sha256 !== 'string' || !/^[a-fA-F0-9]{64}$/.test(sha256))) {
    throw createStorageError('Expected a hex SHA-256 digest', 'STORAGE_CHECKSUM_INVALID');
  }
  const bucket = binding as R2CheckedWriteBinding;
  return sendStream(body, bytes, async (stream) => {
    const object = await bucket.put(key, stream as WriteStream, {
      ...(contentType !== undefined && { httpMetadata: { contentType } }),
      ...(sha256 !== undefined && { sha256 }),
      ...(ifAbsent && { onlyIf: new Headers({ 'If-None-Match': '*' }) as BindingHeaders & Headers }),
    });
    if (!object) {
      if (ifAbsent) throw createStorageError('Object already exists', 'STORAGE_PRECONDITION_FAILED');
      throw createStorageError('R2 binding did not store the object', 'STORAGE_UPLOAD_FAILED');
    }
    return bindingStat(key, object);
  });
}

export function createProxyMultipart(binding: R2BucketBinding, validateKey: (key: string) => void): ProxyMultipart {
  function resume(key: string, uploadId: string) {
    validateKey(key);
    if (typeof uploadId !== 'string' || !uploadId) throw createMultipartInvalidError('Missing upload ID');
    return binding.resumeMultipartUpload!(key, uploadId);
  }
  return {
    async begin(key, contentType, metadata) {
      validateKey(key);
      const { uploadId } = await binding.createMultipartUpload(key, {
        ...(contentType !== undefined && { httpMetadata: { contentType } }),
        ...(metadata && { customMetadata: metadata }),
      });
      if (!uploadId) throw createMultipartInvalidError('R2 returned no upload ID');
      return { uploadId };
    },
    async putPart(key, uploadId, partNumber, body, bytes) {
      if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > MAX_PARTS) {
        throw createMultipartInvalidError('Expected a part number from 1 to 10,000');
      }
      const upload = resume(key, uploadId);
      const { etag } = await sendStream(body, bytes, (stream) =>
        upload.uploadPart(partNumber, stream as WriteStream));
      return { partNumber, etag, size: bytes };
    },
    async complete(key, uploadId, parts) {
      if (!parts.length || parts.length > MAX_PARTS) throw createMultipartInvalidError('Expected 1 to 10,000 parts');
      const ordered: Part[] = [];
      for (const part of parts) {
        if (part?.partNumber !== ordered.length + 1 || typeof part.etag !== 'string' || !part.etag.trim()) {
          throw createMultipartInvalidError('Expected consecutive parts starting at 1 with their ETags');
        }
        ordered.push({ partNumber: part.partNumber, etag: part.etag });
      }
      await resume(key, uploadId).complete(ordered);
    },
    async abort(key, uploadId) {
      await resume(key, uploadId).abort();
    },
  };
}

export function createBindingUploadStream(
  binding: R2BucketBinding, key: string, contentType?: string, onStored?: (object: unknown) => void,
): WritableStream {
  const options = contentType === undefined ? undefined : { httpMetadata: { contentType } };
  // R2 requires a known byte length. Keep one part in memory and send full
  // parts as more data arrives. A stream that fits in one part uses a single put.
  let buffer = new Uint8Array(0);
  let buffered = 0;
  let upload: R2BindingMultipartUpload | undefined;
  const parts: Part[] = [];

  async function uploadPart(): Promise<void> {
    upload ??= await binding.createMultipartUpload(key, options);
    parts.push(await upload.uploadPart(parts.length + 1, buffer.subarray(0, buffered)));
    buffered = 0;
  }

  async function abort(): Promise<void> {
    const pending = upload;
    upload = undefined;
    await pending?.abort();
  }

  return new WritableStream<Uint8Array>({
    async write(chunk) {
      try {
        if (!(chunk instanceof Uint8Array)) {
          throw new TypeError('R2 upload stream expects Uint8Array chunks');
        }
        for (let offset = 0; offset < chunk.byteLength;) {
          if (buffered === PART_SIZE) {
            if (parts.length === MAX_PARTS - 1) {
              throw createStorageError('R2 binding upload exceeds 10,000 parts', 'STORAGE_UPLOAD_TOO_LARGE');
            }
            await uploadPart();
          }
          const count = Math.min(PART_SIZE - buffered, chunk.byteLength - offset);
          if (buffered + count > buffer.byteLength) {
            const next = new Uint8Array(Math.min(PART_SIZE, Math.max(buffered + count, buffer.byteLength * 2)));
            next.set(buffer.subarray(0, buffered));
            buffer = next;
          }
          buffer.set(chunk.subarray(offset, offset + count), buffered);
          buffered += count;
          offset += count;
        }
      } catch (error) {
        await abort().catch(() => {});
        throw error;
      }
    },
    async close() {
      if (!upload) {
        const object = await binding.put(key, buffer.subarray(0, buffered), options);
        if (!object) throw createStorageError('R2 binding did not store the object', 'STORAGE_UPLOAD_FAILED');
        onStored?.(object);
        return;
      }
      try {
        await uploadPart();
        const object = await upload.complete(parts);
        onStored?.(object);
      } catch (error) {
        await abort().catch(() => {});
        throw error;
      }
    },
    abort,
  });
}
