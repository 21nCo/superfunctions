import { createStorageError } from '@superfunctions/storage/internal/errors';

interface R2BindingObject {
  size: number;
  httpEtag: string;
  uploaded: Date;
  httpMetadata?: { contentType?: string };
}

interface R2WriteOptions {
  httpMetadata: { contentType: string };
}

interface R2UploadedPart {
  partNumber: number;
  etag: string;
}

interface R2BindingMultipartUpload {
  uploadPart(partNumber: number, value: Uint8Array): Promise<R2UploadedPart>;
  complete(parts: R2UploadedPart[]): Promise<unknown>;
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

/** The subset of the Workers R2Bucket API used by the adapter. */
export interface R2BucketBinding {
  head(key: string): Promise<R2BindingObject | null>;
  /** The returned body is a native Workers readable stream. */
  get(key: string, options?: { range?: { offset: number; length: number } }): Promise<{ body: R2BindingReadableStream } | null>;
  delete(key: string): Promise<void>;
  put(key: string, value: Uint8Array, options?: R2WriteOptions): Promise<R2BindingObject | null>;
  createMultipartUpload(key: string, options?: R2WriteOptions): Promise<R2BindingMultipartUpload>;
}

const PART_SIZE = 5 * 1024 * 1024;
const MAX_PARTS = 10_000;

export function createBindingUploadStream(binding: R2BucketBinding, key: string, contentType?: string): WritableStream {
  const options = contentType === undefined ? undefined : { httpMetadata: { contentType } };
  // R2 requires a known byte length. Keep one part in memory and send full
  // parts as more data arrives. A stream that fits in one part uses a single put.
  let buffer = new Uint8Array(0);
  let buffered = 0;
  let upload: R2BindingMultipartUpload | undefined;
  const parts: R2UploadedPart[] = [];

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
        return;
      }
      try {
        await uploadPart();
        await upload.complete(parts);
      } catch (error) {
        await abort().catch(() => {});
        throw error;
      }
    },
    abort,
  });
}
