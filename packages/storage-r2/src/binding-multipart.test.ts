import type { R2UploadedPart } from '@cloudflare/workers-types';
import { runConformanceTests } from '@superfunctions/storage';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { checkBindingStreamFailures } from '../tests/binding-stream-failures.js';
import { createR2StorageAdapter, type R2BucketBinding } from './index.js';
import { sha256Hex, toHex } from './sigv4.js';

const key = 'test-object';
const partSize = 5 * 1024 * 1024;
const encode = (text: string) => new TextEncoder().encode(text);
const stream = (value: string | Uint8Array) => new Response(value).body!;
type Body = ReadableStream<Uint8Array> | Uint8Array;
type WriteOptions = { httpMetadata?: { contentType: string }; onlyIf?: Headers; sha256?: string };

async function read(body: Body) {
  return body instanceof Uint8Array ? body.slice() : new Uint8Array(await new Response(body).arrayBuffer());
}

function fakeBucket() {
  const objects = new Map<string, {
    data: Uint8Array; size: number; httpEtag: string; uploaded: Date;
    httpMetadata?: WriteOptions['httpMetadata']; checksums: { sha256?: ArrayBuffer };
  }>();
  const uploads = new Map<string, {
    key: string; options?: WriteOptions; parts: Map<number, { etag: string; data: Uint8Array }>;
  }>();
  let serial = 0;

  async function put(key: string, body: Body, options?: WriteOptions) {
    const data = await read(body);
    if (options?.onlyIf?.get('if-none-match') === '*' && objects.has(key)) return null;
    const sha256 = options?.sha256 ? await crypto.subtle.digest('SHA-256', data) : undefined;
    if (sha256 && toHex(sha256) !== options?.sha256?.toLowerCase()) throw new Error('BadDigest');
    const object = {
      data, size: data.length, httpEtag: '"test-etag"', uploaded: new Date(0),
      httpMetadata: options?.httpMetadata, checksums: { sha256 },
    };
    objects.set(key, object);
    return object;
  }

  function handle(key: string, uploadId: string) {
    function active() {
      const upload = uploads.get(uploadId);
      if (!upload || upload.key !== key) throw new Error('NoSuchUpload');
      return upload;
    }
    return {
      key, uploadId,
      async uploadPart(partNumber: number, body: Body) {
        const upload = active();
        const data = await read(body);
        const etag = `test-part-${++serial}`;
        upload.parts.set(partNumber, { data, etag });
        return { partNumber, etag };
      },
      async complete(parts: R2UploadedPart[]) {
        const upload = active();
        const chunks = parts.map(({ partNumber, etag }, index) => {
          const part = upload.parts.get(partNumber);
          if (!part || part.etag !== etag) throw new Error('InvalidPart');
          if (index < parts.length - 1 && (part.data.length < partSize || part.data.length !== upload.parts.get(1)?.data.length)) {
            throw new Error('InvalidPartSize');
          }
          return part.data;
        });
        const object = await put(key, new Blob(chunks).stream(), upload.options);
        uploads.delete(uploadId);
        return object;
      },
      async abort() {
        active();
        uploads.delete(uploadId);
      },
    };
  }

  return {
    put,
    async head(key) { return objects.get(key) ?? null; },
    async delete(key) { objects.delete(key); },
    async get(key, options) {
      const object = objects.get(key);
      if (!object) return null;
      const range = options?.range;
      if (range && range.offset >= object.size) throw new Error('InvalidRange');
      const data = range ? object.data.slice(range.offset, range.offset + range.length) : object.data;
      return { ...object, body: stream(data) };
    },
    async list({ prefix = '', limit = 1000, cursor }) {
      const keys = [...objects.keys()].filter((key) => key.startsWith(prefix)).sort();
      const start = cursor ? keys.indexOf(cursor) + 1 : 0;
      const page = keys.slice(start, start + limit);
      const entries = page.map((key) => ({ key }));
      return start + page.length < keys.length
        ? { objects: entries, truncated: true as const, cursor: page.at(-1)! }
        : { objects: entries, truncated: false as const };
    },
    async createMultipartUpload(key, options) {
      const uploadId = `test-upload-${++serial}`;
      uploads.set(uploadId, { key, options, parts: new Map() });
      return handle(key, uploadId);
    },
    resumeMultipartUpload: vi.fn(handle),
  } satisfies R2BucketBinding;
}

describe('Workers R2 bucket', () => {
  let binding: ReturnType<typeof fakeBucket>;
  const request = (checkedWrites = true) => checkedWrites
    ? createR2StorageAdapter({ binding, checkedWrites: true })
    : createR2StorageAdapter({ binding });
  function mixedRequest(fetch = vi.fn(), checkedWrites = true) {
    const options = {
      binding, fetch, accountId: 'test-account', bucket: 'test-bucket',
      accessKeyId: 'test-access-key', secretAccessKey: 'test-secret-key',
    };
    return checkedWrites
      ? createR2StorageAdapter({ ...options, checkedWrites: true })
      : createR2StorageAdapter(options);
  }
  const multipart = () => request().proxyMultipart!;
  const put = (key: string, text: string, options?: { sha256?: string; ifAbsent?: boolean }) =>
    request().putObject!({ key, body: stream(text), bytes: encode(text).length, ...options });
  const download = async (range?: { start: number; endInclusive: number }) =>
    new Response(await request().openDownloadStream!({ key, range })).text();

  beforeEach(() => { binding = fakeBucket(); });

  it('passes conformance and exposes proxy multipart without signing', async () => {
    const storage = request();
    expect((await runConformanceTests(storage)).ok).toBe(true);
    expect(storage.capabilities).toMatchObject({
      multipart: false, proxyMultipart: true, signedUploadUrls: false,
      storedChecksums: true, conditionalWrites: true, listObjects: true,
    });
    const upload = { key, uploadId: 'test-upload' };
    await Promise.all([
      storage.createMultipartUpload!({ key }),
      storage.signMultipartUploadPartUrl!({ ...upload, partNumber: 1, expiresInSeconds: 60 }),
      storage.completeMultipartUpload!({ ...upload, parts: [] }),
      storage.abortMultipartUpload!(upload),
    ].map(result => expect(result).rejects.toMatchObject({ code: 'STORAGE_CAPABILITY_UNSUPPORTED' })));
  });

  it('resumes out of order across requests, replaces a retried part and requires its latest ETag', async () => {
    const { uploadId } = await multipart().begin(key, 'text/plain');
    const old = await multipart().putPart(key, uploadId, 2, stream('old'), 3);
    const first = await multipart().putPart(key, uploadId, 1, stream(new Uint8Array(partSize).fill(97)), partSize);
    const last = await multipart().putPart(key, uploadId, 2, stream('new!'), 4);
    expect(first).toEqual({ partNumber: 1, etag: expect.any(String), size: partSize });
    expect(last).toEqual({ partNumber: 2, etag: expect.any(String), size: 4 });
    expect(last.etag).not.toBe(old.etag);
    await expect(multipart().complete(key, uploadId, [first, old])).rejects.toThrow('InvalidPart');
    await multipart().complete(key, uploadId, [first, last]);
    expect(binding.resumeMultipartUpload).toHaveBeenCalledTimes(5);
    expect(binding.resumeMultipartUpload).toHaveBeenLastCalledWith(key, uploadId);
    const stat = await request().statObject({ key });
    expect(stat).toMatchObject({ size: partSize + 4, contentType: 'text/plain' });
    expect(stat.sha256).toBeUndefined();
    expect(await download({ start: partSize - 1, endInclusive: partSize + 3 })).toBe('anew!');
    await expect(multipart().abort(key, uploadId)).rejects.toThrow('NoSuchUpload');
  });

  it('checks the completion ledger before resuming, and R2 checks part existence and size', async () => {
    const { uploadId } = await multipart().begin(key);
    const first = await multipart().putPart(key, uploadId, 1, stream('a'), 1);
    const second = await multipart().putPart(key, uploadId, 2, stream('b'), 1);
    binding.resumeMultipartUpload.mockClear();
    for (const parts of [[], [first, first], [second], [second, first], [first, { ...second, partNumber: 3 }]]) {
      await expect(multipart().complete(key, uploadId, parts)).rejects.toMatchObject({ code: 'STORAGE_MULTIPART_INVALID' });
    }
    expect(binding.resumeMultipartUpload).not.toHaveBeenCalled();
    await expect(multipart().complete(key, uploadId, [first, second])).rejects.toThrow('InvalidPartSize');
    await expect(multipart().complete(key, uploadId, [{ ...first, etag: 'test-missing' }])).rejects.toThrow('InvalidPart');
    await multipart().complete(key, uploadId, [first]);
    expect(await download()).toBe('a');
  });

  it('refuses completion naming a part that was never uploaded', async () => {
    const { uploadId } = await multipart().begin(key);
    await expect(multipart().complete(key, uploadId, [{ partNumber: 1, etag: 'test-missing' }]))
      .rejects.toThrow('InvalidPart');
    await expect(request().statObject({ key })).rejects.toMatchObject({ code: 'STORAGE_NOT_FOUND' });
  });

  it('binds the ID to its key and removes the upload on abort', async () => {
    const { uploadId } = await multipart().begin(key);
    const part = await multipart().putPart(key, uploadId, 1, stream('a'), 1);
    await expect(multipart().abort('other', uploadId)).rejects.toThrow('NoSuchUpload');
    await multipart().abort(key, uploadId);
    await expect(multipart().complete(key, uploadId, [part])).rejects.toThrow('NoSuchUpload');
    await expect(download()).rejects.toMatchObject({ code: 'STORAGE_NOT_FOUND' });
  });

  it('cancels the source when R2 rejects an upload before reading it', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    await expect(multipart().putPart(key, 'test-unknown', 1, body, 1)).rejects.toThrow('NoSuchUpload');
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  });

  it('cancels a pending write and preserves the first stream failure', async () => {
    expect(await checkBindingStreamFailures()).toEqual({
      earlyOriginal: true, sourceCancelled: true, sourceOriginal: true, downstreamRejected: true,
    });
  });

  it('ends a pending write when a binding rejects while holding an unread body lock', async () => {
    const sendError = new Error('test binding rejected before reading');
    let closed: Promise<unknown> | undefined;
    let release: (() => Promise<void>) | undefined;
    const storage = createR2StorageAdapter({
      checkedWrites: true,
      binding: {
        ...binding,
        async put(_key, body) {
          if (body instanceof Uint8Array) throw new Error('expected streaming write');
          const reader = body.getReader();
          closed = reader.closed.catch((error: unknown) => error);
          release = async () => {
            await reader.cancel().catch(() => {});
            reader.releaseLock();
          };
          // Let the transfer reach a backpressured write before the binding rejects.
          await new Promise<void>((resolve) => setImmediate(resolve));
          throw sendError;
        },
      },
    });
    try {
      await expect(storage.putObject!({ key, body: stream('hello'), bytes: 5 })).rejects.toBe(sendError);
      expect(await Promise.race([closed, new Promise<void>((resolve) => setImmediate(resolve))])).toBe(sendError);
    } finally {
      await release?.();
    }
  });

  it('errors the upload body when the binding starts reading after the source fails', async () => {
    const sourceError = new Error('test source failed before the binding read');
    let beginReading!: () => void;
    const ready = new Promise<void>((resolve) => { beginReading = resolve; });
    let reading: Promise<unknown> | undefined;
    const storage = createR2StorageAdapter({
      checkedWrites: true,
      binding: {
        ...binding,
        put(_key, body) {
          reading = ready.then(async () => {
            if (body instanceof Uint8Array) throw new Error('expected streaming write');
            const reader = body.getReader();
            try {
              return await reader.read();
            } finally {
              reader.releaseLock();
            }
          });
          return reading.then(() => null);
        },
      },
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.error(sourceError); },
    });
    await expect(storage.putObject!({ key, body, bytes: 5 })).rejects.toBe(sourceError);
    const downstream = expect(reading).rejects.toBe(sourceError);
    beginReading();
    await downstream;
  });

  it.each([0, 1.5, 10_001])('refuses part number %s', async (number) => {
    await expect(multipart().putPart(key, 'test-upload', number, stream('a'), 1))
      .rejects.toMatchObject({ code: 'STORAGE_MULTIPART_INVALID' });
    expect(binding.resumeMultipartUpload).not.toHaveBeenCalled();
  });

  it.each([-1, 1.5, 2, 4])('does not record a 3-byte part declared as %s bytes', async (bytes) => {
    const { uploadId } = await multipart().begin(key);
    await expect(multipart().putPart(key, uploadId, 1, stream('abc'), bytes))
      .rejects.toMatchObject({ code: 'STORAGE_UPLOAD_INVALID' });
    await multipart().abort(key, uploadId);
  });

  it('keeps signed multipart available alongside the binding', async () => {
    const fetch = vi.fn();
    const storage = mixedRequest(fetch);
    expect(storage.capabilities).toMatchObject({ multipart: true, proxyMultipart: true });
    const proxy = storage.proxyMultipart!;
    const { uploadId } = await proxy.begin(key);
    await proxy.abort(key, uploadId);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('requests R2 digest validation and returns the whole-object digest even on a range read', async () => {
    const sha256 = await sha256Hex('hello');
    expect(await put(key, 'hello', { sha256 })).toMatchObject({ size: 5, sha256 });
    await expect(put(key, 'world', { sha256 })).rejects.toThrow('BadDigest');
    await expect(put(key, 'world', { sha256: 'invalid' })).rejects.toMatchObject({ code: 'STORAGE_CHECKSUM_INVALID' });
    expect(await request().statObject({ key })).toMatchObject({ sha256 });
    const result = await request().getObject!({ key, range: { start: 1, endInclusive: 2 } });
    expect(result.sha256).toBe(sha256);
    expect(await new Response(result.body).text()).toBe('el');
  });

  it('uses an atomic create condition and leaves the existing bytes intact', async () => {
    await put(key, 'original', { ifAbsent: true });
    await expect(put(key, 'replacement', { ifAbsent: true })).rejects.toMatchObject({ code: 'STORAGE_PRECONDITION_FAILED' });
    expect(await download()).toBe('original');
  });

  it('reads checksums and enforces create-only writes through the binding in mixed mode', async () => {
    const fetch = vi.fn();
    const storage = mixedRequest(fetch);
    const sha256 = await sha256Hex('hello');
    await storage.putObject!({ key, body: stream('hello'), bytes: 5, sha256, ifAbsent: true });
    await expect(storage.putObject!({ key, body: stream('world'), bytes: 5, ifAbsent: true }))
      .rejects.toMatchObject({ code: 'STORAGE_PRECONDITION_FAILED' });
    await expect(storage.statObject({ key })).resolves.toMatchObject({ sha256 });
    await expect(new Response((await storage.getObject!({ key })).body).text()).resolves.toBe('hello');
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['binding', 'mixed'])('refuses checked writes before I/O unless %s mode enables them', async (mode) => {
    const putSpy = vi.spyOn(binding, 'put');
    const storage = mode === 'mixed' ? mixedRequest(vi.fn(), false) : request(false);
    await put(key, 'original');
    putSpy.mockClear();
    expect(storage.capabilities).toMatchObject({ storedChecksums: false, conditionalWrites: false });
    const sha256 = await sha256Hex('replacement');
    for (const options of [{ sha256 }, { ifAbsent: true }]) {
      await expect(storage.putObject!({ key, body: stream('replacement'), bytes: 11, ...options }))
        .rejects.toMatchObject({ code: 'STORAGE_CAPABILITY_UNSUPPORTED' });
    }
    expect(putSpy).not.toHaveBeenCalled();
    expect(await download()).toBe('original');
  });

  it('writes an ordinary object through a binding that accepts only bytes', async () => {
    const byteOnly: R2BucketBinding = {
      ...binding,
      put(key, body, options) {
        expect(body).toBeInstanceOf(Uint8Array);
        return binding.put(key, body, options);
      },
    };
    const storage = createR2StorageAdapter({ binding: byteOnly });
    const input = { key, body: stream('hello'), bytes: 5, contentType: 'text/plain' };
    await expect(storage.putObject!(input)).resolves.toMatchObject({ key, size: 5, contentType: 'text/plain' });
    expect(await download()).toBe('hello');
  });

  it('continues a prefix listing with the returned cursor until the final page', async () => {
    for (const name of ['a/1', 'a/3', 'b/1', 'a/2']) await put(name, '');
    const input = { prefix: 'a/', limit: 2 };
    const first = await request().listObjects!(input);
    expect(first).toEqual({ keys: ['a/1', 'a/2'], cursor: expect.any(String) });
    expect(await request().listObjects!({ ...input, cursor: first.cursor })).toEqual({ keys: ['a/3'] });
  });

  it.each([
    [0, 1, '01'], [3, 5, '345'], [7, 9, '789'], [8, 20, '89'],
  ] as const)('reads inclusive bytes %i through %i', async (start, endInclusive, expected) => {
    await put(key, '0123456789');
    expect(await download({ start, endInclusive })).toBe(expected);
  });

  it('propagates an unsatisfiable binding range', async () => {
    await put(key, '0123456789');
    await expect(download({ start: 11, endInclusive: 12 })).rejects.toThrow('InvalidRange');
  });
});
