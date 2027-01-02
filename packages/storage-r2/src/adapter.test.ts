import { afterEach, describe, it, expect, vi } from 'vitest';
import { runConformanceTests, validateCapabilities } from '@superfunctions/storage';
import { createR2StorageAdapter, R2RequestError, type R2BucketBinding, type R2Fetch, type R2StorageConfig } from './index.js';

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

function recordingFetch(respond: (request: RecordedRequest) => Response = () => new Response(null, { status: 200 })) {
  const requests: RecordedRequest[] = [];
  const fetch: R2Fetch = async (url, init) => {
    const request: RecordedRequest = {
      url,
      method: init.method ?? 'GET',
      headers: { ...(init.headers as Record<string, string>) },
      body: init.body as string | undefined,
    };
    requests.push(request);
    return respond(request);
  };
  return { fetch, requests };
}

const BASE: R2StorageConfig = {
  accountId: 'test-account-id',
  bucket: 'test-bucket',
  accessKeyId: 'test-access-key',
  secretAccessKey: 'test-secret-key',
};

type R2BindingMultipartComplete = Awaited<ReturnType<R2BucketBinding['createMultipartUpload']>>['complete'];

function recordingBinding() {
  const uploaded = new Date('2025-01-01T12:00:00Z');
  const object = { size: 2, httpEtag: '"test-etag"', uploaded, httpMetadata: { contentType: 'text/plain' } };
  const multipart = {
    uploadPart: vi.fn(async (partNumber: number) => ({ partNumber, etag: 'test-part-etag' })),
    complete: vi.fn<R2BindingMultipartComplete>(async () => object),
    abort: vi.fn(async () => {}),
  };
  const binding = {
    head: vi.fn<R2BucketBinding['head']>(async () => object),
    get: vi.fn<R2BucketBinding['get']>(async () => ({ body: new Response('ok').body! })),
    put: vi.fn<R2BucketBinding['put']>(async () => object),
    delete: vi.fn<R2BucketBinding['delete']>(async () => {}),
    createMultipartUpload: vi.fn<R2BucketBinding['createMultipartUpload']>(async () => multipart),
  };
  return { binding, multipart };
}

function xmlError(code: string, message: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${message}</Message></Error>`;
}

type Reply = Response | Error;

/** A fetch that answers with `replies` in order (a thrown Error models a network failure). */
function scriptedFetch(...replies: Array<() => Reply>) {
  const { fetch: record, requests } = recordingFetch();
  let index = 0;
  const fetch: R2Fetch = async (url, init) => {
    await record(url, init);
    const reply = replies[Math.min(index, replies.length - 1)]();
    index += 1;
    if (reply instanceof Error) throw reply;
    return reply;
  };
  return { fetch, requests };
}

/** A response whose body stream fails partway, as when the connection drops mid-body. */
function brokenBody(status: number, error: Error = new TypeError('terminated')): Response {
  const encoder = new TextEncoder();
  let sent = false;
  return new Response(
    new ReadableStream({
      pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(encoder.encode('<?xml version="1.0" encoding="UTF-8"?>\n   '));
        } else {
          controller.error(error);
        }
      },
    }),
    { status }
  );
}

const NO_DELAY = { retry: { baseDelayMs: 0 } };
const COMPLETE_RESULT =
  '<?xml version="1.0" encoding="UTF-8"?>\n<CompleteMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><ETag>"x-2"</ETag></CompleteMultipartUploadResult>';
const PARTS = [{ partNumber: 1, etag: '"a"' }];

describe('@superfunctions/storage-r2', () => {
  const adapter = createR2StorageAdapter(BASE);

  describe('contract', () => {
    it('declares the R2 capabilities and passes the conformance suite', async () => {
      expect(adapter.name).toBe('r2');
      expect(adapter.capabilities).toEqual({
        signedUploadUrls: true,
        signedDownloadUrls: true,
        multipart: true,
        proxyMultipart: false,
        storedChecksums: false,
        conditionalWrites: false,
        listObjects: false,
        proxyStreamingUpload: false,
        proxyStreamingDownload: true,
      });
      expect(adapter.openUploadStream).toBeUndefined();
      expect(validateCapabilities(adapter.capabilities).ok).toBe(true);
      expect(await runConformanceTests(adapter)).toMatchObject({ ok: true, failed: [] });
    });

    it('rejects incomplete configuration', () => {
      expect(() => createR2StorageAdapter({ ...BASE, secretAccessKey: '' })).toThrow(
        expect.objectContaining({ code: 'STORAGE_CONFIG_INVALID' })
      );
      expect(() => createR2StorageAdapter({ ...BASE, accountId: 'evil.example/x' })).toThrow(
        expect.objectContaining({ code: 'STORAGE_CONFIG_INVALID' })
      );
      expect(() => createR2StorageAdapter({ ...BASE, endpoint: 'ftp://localhost' })).toThrow(
        expect.objectContaining({ code: 'STORAGE_CONFIG_INVALID' })
      );
    });
  });

  describe('Workers binding', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('rejects missing, partial, and malformed configurations', () => {
      const { binding } = recordingBinding();
      const invalid = [
        {},
        { accessKeyId: BASE.accessKeyId },
        { binding, accountId: BASE.accountId },
        { ...BASE, binding, accessKeyId: undefined },
        { ...BASE, binding, accountId: undefined, endpoint: 'https://s3.example.test' },
        { ...BASE, binding, secretAccessKey: '' },
        { binding, bucket: BASE.bucket },
        { ...BASE, binding: null },
        { binding: { head: binding.head } },
      ];
      for (const config of invalid) {
        expect(() => createR2StorageAdapter(config as R2StorageConfig)).toThrow(
          expect.objectContaining({ code: 'STORAGE_CONFIG_INVALID' })
        );
      }
    });

    it('advertises streaming and rejects all signing and signed multipart calls without I/O', async () => {
      const { binding } = recordingBinding();
      const fetch = vi.fn<R2Fetch>();
      const storage = createR2StorageAdapter({ binding, fetch });
      expect(storage.capabilities).toEqual({
        signedUploadUrls: false,
        signedDownloadUrls: false,
        multipart: false,
        proxyMultipart: false,
        storedChecksums: false,
        conditionalWrites: false,
        listObjects: false,
        proxyStreamingUpload: true,
        proxyStreamingDownload: true,
      });
      const object = { key: 'test-object' };
      const signed = { ...object, expiresInSeconds: 120 };
      const multipart = { ...object, uploadId: 'test-upload' };
      await Promise.all([
        storage.signUploadUrl!(signed),
        storage.signDownloadUrl!(signed),
        storage.createMultipartUpload!(object),
        storage.signMultipartUploadPartUrl!({ ...signed, ...multipart, partNumber: 1 }),
        storage.completeMultipartUpload!({ ...multipart, parts: PARTS }),
        storage.abortMultipartUpload!(multipart),
      ].map((result) => expect(result).rejects.toMatchObject({ code: 'STORAGE_CAPABILITY_UNSUPPORTED' })));
      expect(fetch).not.toHaveBeenCalled();
      for (const method of Object.values(binding)) expect(method).not.toHaveBeenCalled();
    });

    it('routes object operations to the binding and preserves SigV4 when both are configured', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const { binding } = recordingBinding();
      const { fetch, requests } = recordingFetch(({ method, url }) => {
        if (method === 'DELETE') return new Response(null, { status: 204 });
        return new Response(url.endsWith('?uploads') ? '<UploadId>test-upload</UploadId>' : COMPLETE_RESULT);
      });
      const mixed = createR2StorageAdapter({ ...BASE, binding, fetch });
      expect(mixed.capabilities).toEqual({ ...adapter.capabilities, proxyStreamingUpload: true });
      const key = 'path/with space+%/ü';
      const object = { key, contentType: 'text/plain' };
      await expect(mixed.statObject({ key })).resolves.toEqual({
        ...object, size: 2, etag: '"test-etag"', lastModifiedAt: '2025-01-01T12:00:00.000Z',
      });
      expect(binding.head).toHaveBeenCalledWith(key);
      const body = new Uint8Array([1, 2]);
      const writer = (await mixed.openUploadStream!(object)).getWriter();
      await writer.write(body);
      expect(binding.put).not.toHaveBeenCalled();
      await writer.close();
      expect(binding.put).toHaveBeenCalledWith(key, body, { httpMetadata: { contentType: 'text/plain' } });
      const stream = await mixed.openDownloadStream!({ key, range: { start: 1, endInclusive: 2 } });
      expect(await new Response(stream).text()).toBe('ok');
      expect(binding.get).toHaveBeenCalledWith(key, { range: { offset: 1, length: 2 } });
      await mixed.deleteObject({ key });
      expect(binding.delete).toHaveBeenCalledWith(key);

      const signed = { key, expiresInSeconds: 120, constraints: { contentType: 'text/plain', contentLength: 2 } };
      const part = { ...signed, uploadId: 'test-upload', partNumber: 2 };
      expect(await mixed.signUploadUrl!(signed)).toEqual(await adapter.signUploadUrl!(signed));
      expect(await mixed.signDownloadUrl!(signed)).toEqual(await adapter.signDownloadUrl!(signed));
      expect(await mixed.signMultipartUploadPartUrl!(part)).toEqual(await adapter.signMultipartUploadPartUrl!(part));
      expect(requests).toHaveLength(0);

      await expect(mixed.createMultipartUpload!(object)).resolves.toEqual({ uploadId: 'test-upload' });
      await mixed.completeMultipartUpload!({ ...part, parts: PARTS });
      await mixed.abortMultipartUpload!(part);
      expect(requests).toMatchObject([
        { method: 'POST', url: expect.stringMatching(/\?uploads$/) },
        { method: 'POST', url: expect.stringMatching(/\?uploadId=test-upload$/) },
        { method: 'DELETE', url: expect.stringMatching(/\?uploadId=test-upload$/) },
      ]);
      for (const { headers } of requests) expect(headers.authorization).toMatch(/^AWS4-HMAC-SHA256 /);
      expect(binding.createMultipartUpload).not.toHaveBeenCalled();
    });

    it.each([
      ['plain object', Object.prototype],
      ['prototype lookalike', ReadableStream.prototype],
    ])('rejects a reader-shaped download body backed by a %s', async (_description, prototype) => {
      const { binding } = recordingBinding();
      const body = {
        locked: false,
        cancel: async () => {},
        getReader: () => ({
          read: async () => ({ done: true }),
          releaseLock: () => {},
        }),
      };
      Object.setPrototypeOf(body, prototype);
      binding.get.mockResolvedValueOnce({ body });

      const storage = createR2StorageAdapter({ binding });
      await expect(storage.openDownloadStream!({ key: 'k' })).rejects.toThrow(TypeError);
    });

    it('rejects invalid keys before invoking the binding', async () => {
      const { binding } = recordingBinding();
      const storage = createR2StorageAdapter({ binding });
      const input = { key: 'path/../other-object' };
      await Promise.all([
        storage.statObject(input), storage.deleteObject(input),
        storage.openDownloadStream!(input), storage.openUploadStream!(input),
      ].map((result) => expect(result).rejects.toMatchObject({ code: 'STORAGE_KEY_INVALID' })));
      for (const method of Object.values(binding)) expect(method).not.toHaveBeenCalled();
    });

    it.each(['uploadPart', 'complete'] as const)('aborts after %s fails and propagates the original error', async (operation) => {
      const { binding, multipart } = recordingBinding();
      const error = new Error('upload failed');
      multipart[operation].mockRejectedValueOnce(error);
      multipart.abort.mockRejectedValueOnce(new Error('abort failed'));
      const storage = createR2StorageAdapter({ binding });
      const writer = (await storage.openUploadStream!({ key: 'test-object' })).getWriter();
      const writing = writer.write(new Uint8Array(5 * 1024 * 1024 + 1));
      await expect(operation === 'uploadPart' ? writing : writing.then(() => writer.close())).rejects.toBe(error);
      expect(multipart.abort).toHaveBeenCalledTimes(1);
      expect(binding.put).not.toHaveBeenCalled();
      expect(binding.delete).not.toHaveBeenCalled();
    });

    it.each([
      ['no object', undefined, {}],
      ['undefined size', { size: undefined }, {}],
      ['unusable metadata', { size: NaN, httpEtag: 5, uploaded: new Date(NaN), checksums: { sha256: 'invalid' } }, {}],
      ['other valid metadata', {
        httpEtag: '"test-etag"',
        uploaded: new Date('2025-01-01T12:00:00Z'),
        checksums: { sha256: new ArrayBuffer(32) },
      }, { etag: '"test-etag"', lastModifiedAt: '2025-01-01T12:00:00.000Z', sha256: '00'.repeat(32) }],
    ])('returns verified upload details from a legacy multipart completion with %s', async (_label, completion, metadata) => {
      const { binding, multipart } = recordingBinding();
      multipart.complete.mockResolvedValueOnce(completion);
      const storage = createR2StorageAdapter({ binding });
      const bytes = 5 * 1024 * 1024 + 1;
      const body = new Response(new Uint8Array(bytes)).body!;

      await expect(storage.putObject!({ key: 'test-object', body, bytes, contentType: 'text/plain' }))
        .resolves.toEqual({ key: 'test-object', size: bytes, contentType: 'text/plain', ...metadata });
      expect(multipart.complete).toHaveBeenCalledOnce();
      expect(binding.head).not.toHaveBeenCalled();
    });

    it('reports the verified bytes when the input changes during multipart completion', async () => {
      const { binding, multipart } = recordingBinding();
      const storage = createR2StorageAdapter({ binding });
      const bytes = 5 * 1024 * 1024 + 1;
      const input = { key: 'test-object', body: new Response(new Uint8Array(bytes)).body!, bytes };
      let finish!: (result: unknown) => void;
      const completion = new Promise<unknown>((resolve) => { finish = resolve; });
      const started = new Promise<void>((resolve) => {
        multipart.complete.mockImplementationOnce(() => {
          resolve();
          return completion;
        });
      });

      const result = storage.putObject!(input);
      await started;
      input.bytes = 0;
      finish({ size: undefined });
      await expect(result).resolves.toMatchObject({ size: bytes });
    });

    it('waits for multipart abort when the source fails during a part upload', async () => {
      const { binding, multipart } = recordingBinding();
      const storage = createR2StorageAdapter({ binding });
      const bytes = 10 * 1024 * 1024 + 1;
      const error = new Error('source failed');
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(bytes));
          multipart.uploadPart.mockImplementationOnce(async (partNumber) => {
            controller.error(error);
            return { partNumber, etag: 'test-part-etag' };
          });
        },
      });
      let aborted = false;
      multipart.abort.mockImplementationOnce(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        aborted = true;
      });

      await expect(storage.putObject!({ key: 'test-object', body, bytes })).rejects.toBe(error);
      expect(aborted).toBe(true);
      expect(multipart.complete).not.toHaveBeenCalled();
    });
  });

  describe('addressing and signing', () => {
    it('signs path-style requests to the account endpoint with the auto region', async () => {
      const { fetch, requests } = recordingFetch(
        () => new Response(null, { status: 200, headers: { 'content-length': '12', etag: '"abc"' } })
      );
      await createR2StorageAdapter({ ...BASE, fetch }).statObject({ key: 'a b/c.txt' });
      expect(requests).toHaveLength(1);
      expect(requests[0].method).toBe('HEAD');
      expect(requests[0].url).toBe('https://test-account-id.r2.cloudflarestorage.com/test-bucket/a%20b/c.txt');
      expect(requests[0].headers.authorization).toMatch(
        /^AWS4-HMAC-SHA256 Credential=test-access-key\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/
      );
    });

    it('uses the jurisdiction host or an explicit endpoint', async () => {
      const eu = recordingFetch();
      await createR2StorageAdapter({ ...BASE, jurisdiction: 'eu', fetch: eu.fetch }).deleteObject({ key: 'k' });
      expect(eu.requests[0].url).toBe('https://test-account-id.eu.r2.cloudflarestorage.com/test-bucket/k');

      const local = recordingFetch();
      await createR2StorageAdapter({ ...BASE, endpoint: 'http://127.0.0.1:9000/', fetch: local.fetch }).deleteObject({
        key: 'k',
      });
      expect(local.requests[0].url).toBe('http://127.0.0.1:9000/test-bucket/k');
    });

    it('presigns uploads with the constraint headers signed and no SDK checksum parameters', async () => {
      const signed = await adapter.signUploadUrl!({
        key: 'uploads/photo.png',
        expiresInSeconds: 900,
        constraints: { contentType: 'image/png', contentLength: 2048 },
      });
      const url = new URL(signed.url);
      expect(`${url.origin}${url.pathname}`).toBe(
        'https://test-account-id.r2.cloudflarestorage.com/test-bucket/uploads/photo.png'
      );
      expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('content-length;content-type;host');
      expect(url.searchParams.get('X-Amz-Expires')).toBe('900');
      expect(url.searchParams.get('X-Amz-Credential')).toMatch(/^test-access-key\/\d{8}\/auto\/s3\/aws4_request$/);
      expect([...url.searchParams.keys()].filter((name) => /checksum|x-id/i.test(name))).toEqual([]);
      expect(signed.headers).toEqual({ 'Content-Type': 'image/png' });
    });

    it('presigns downloads and multipart parts with their query parameters', async () => {
      const download = new URL(
        (await adapter.signDownloadUrl!({
          key: 'k',
          expiresInSeconds: 60,
          constraints: { responseContentType: 'text/plain; charset=utf-8' },
        })).url
      );
      expect(download.searchParams.get('response-content-type')).toBe('text/plain; charset=utf-8');
      expect(download.searchParams.get('X-Amz-SignedHeaders')).toBe('host');

      const part = new URL(
        (await adapter.signMultipartUploadPartUrl!({
          key: 'k',
          uploadId: 'up/load+id',
          partNumber: 3,
          expiresInSeconds: 60,
          constraints: { contentLength: 10 },
        })).url
      );
      expect(part.searchParams.get('partNumber')).toBe('3');
      expect(part.searchParams.get('uploadId')).toBe('up/load+id');
      expect(part.searchParams.get('X-Amz-SignedHeaders')).toBe('content-length;host');
    });

    it('rejects invalid expiries and keys before signing or sending', async () => {
      const { fetch, requests } = recordingFetch();
      const guarded = createR2StorageAdapter({ ...BASE, fetch });
      for (const expiresInSeconds of [0, -1, 1.5, 7 * 24 * 3600 + 1]) {
        await expect(guarded.signDownloadUrl!({ key: 'k', expiresInSeconds })).rejects.toMatchObject({
          code: 'STORAGE_SIGNED_URL_EXPIRY_INVALID',
        });
      }
      for (const key of ['', 'a/../b', './a', 'a/.', '\ud800']) {
        await expect(guarded.statObject({ key })).rejects.toMatchObject({ code: 'STORAGE_KEY_INVALID' });
      }
      expect(requests).toEqual([]);
    });
  });

  describe('responses', () => {
    it('maps a missing object to STORAGE_NOT_FOUND and other failures to R2RequestError', async () => {
      const missing = createR2StorageAdapter({
        ...BASE,
        fetch: recordingFetch(() => new Response(xmlError('NoSuchKey', 'gone'), { status: 404 })).fetch,
      });
      await expect(missing.statObject({ key: 'k' })).rejects.toMatchObject({ code: 'STORAGE_NOT_FOUND' });
      await expect(missing.openDownloadStream!({ key: 'k' })).rejects.toMatchObject({ code: 'STORAGE_NOT_FOUND' });

      const denied = createR2StorageAdapter({
        ...BASE,
        fetch: recordingFetch(
          () => new Response(xmlError('AccessDenied', 'Access &amp; denied'), {
            status: 403,
            headers: { 'x-amz-request-id': 'req-1' },
          })
        ).fetch,
      });
      const error = await denied.openDownloadStream!({ key: 'k' }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(R2RequestError);
      expect(error).toMatchObject({
        name: 'AccessDenied',
        statusCode: 403,
        $metadata: { httpStatusCode: 403, requestId: 'req-1' },
        message: 'R2 GetObject failed with HTTP 403 AccessDenied: Access & denied',
      });
      await expect(denied.deleteObject({ key: 'k' })).rejects.toMatchObject({ name: 'AccessDenied' });
    });

    it('reads object metadata from HEAD headers', async () => {
      const stat = await createR2StorageAdapter({
        ...BASE,
        fetch: recordingFetch(
          () =>
            new Response(null, {
              status: 200,
              headers: {
                'content-length': '42',
                'content-type': 'text/plain',
                etag: '"etag"',
                'last-modified': 'Wed, 12 Nov 2025 10:00:00 GMT',
              },
            })
        ).fetch,
      }).statObject({ key: 'k' });
      expect(stat).toEqual({
        key: 'k',
        size: 42,
        contentType: 'text/plain',
        etag: '"etag"',
        lastModifiedAt: '2025-11-12T10:00:00.000Z',
      });
    });

    it('creates multipart uploads with content type and metadata headers', async () => {
      const { fetch, requests } = recordingFetch(
        () =>
          new Response(
            '<InitiateMultipartUploadResult><Bucket>b</Bucket><Key>k</Key><UploadId>id&amp;1</UploadId></InitiateMultipartUploadResult>'
          )
      );
      const result = await createR2StorageAdapter({ ...BASE, fetch }).createMultipartUpload!({
        key: 'k',
        contentType: 'video/mp4',
        metadata: { Owner: 'u1' },
      });
      expect(result).toEqual({ uploadId: 'id&1' });
      expect(requests[0]).toMatchObject({
        method: 'POST',
        url: 'https://test-account-id.r2.cloudflarestorage.com/test-bucket/k?uploads',
      });
      expect(requests[0].headers).toMatchObject({ 'content-type': 'video/mp4', 'x-amz-meta-owner': 'u1' });
      expect(requests[0].headers.authorization).toContain(
        'SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-meta-owner'
      );
    });

    it('completes multipart uploads with sorted, escaped parts and a signed payload', async () => {
      const { fetch, requests } = recordingFetch(() => new Response('<CompleteMultipartUploadResult/>'));
      await createR2StorageAdapter({ ...BASE, fetch }).completeMultipartUpload!({
        key: 'k',
        uploadId: 'u',
        parts: [
          { partNumber: 2, etag: '"b"' },
          { partNumber: 1, etag: '"a"' },
        ],
      });
      expect(requests[0].url).toBe('https://test-account-id.r2.cloudflarestorage.com/test-bucket/k?uploadId=u');
      expect(requests[0].body).toBe(
        '<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
          '<Part><PartNumber>1</PartNumber><ETag>&quot;a&quot;</ETag></Part>' +
          '<Part><PartNumber>2</PartNumber><ETag>&quot;b&quot;</ETag></Part>' +
          '</CompleteMultipartUpload>'
      );
      expect(requests[0].headers['x-amz-content-sha256']).toMatch(/^[0-9a-f]{64}$/);
      expect(requests[0].headers['x-amz-content-sha256']).not.toBe(
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
      );
    });

    it('treats an error document in a 200 completion response as a failure, whatever its namespace', async () => {
      const ns = 'xmlns="http://s3.amazonaws.com/doc/2006-03-01/"';
      for (const document of [
        xmlError('InvalidPart', 'missing part'),
        `<Error ${ns}><Code>InvalidPart</Code><Message>missing part</Message></Error>`,
        `<?xml version="1.0"?>\n  <s3:Error xmlns:s3="http://s3.amazonaws.com/doc/2006-03-01/"><s3:Code>InvalidPart</s3:Code><s3:Message>missing part</s3:Message></s3:Error>`,
      ]) {
        const { fetch, requests } = recordingFetch(() => new Response(document, { status: 200 }));
        await expect(
          createR2StorageAdapter({ ...BASE, ...NO_DELAY, fetch }).completeMultipartUpload!({
            key: 'k',
            uploadId: 'u',
            parts: PARTS,
          })
        ).rejects.toMatchObject({ name: 'InvalidPart', statusCode: 200, message: expect.stringContaining('missing part') });
        expect(requests).toHaveLength(1);
      }
    });

    it('accepts only a CompleteMultipartUploadResult document as a successful completion', async () => {
      for (const document of [
        COMPLETE_RESULT,
        '<?xml version="1.0"?>\n\n      <s3:CompleteMultipartUploadResult xmlns:s3="http://s3.amazonaws.com/doc/2006-03-01/"><s3:ETag>"x"</s3:ETag></s3:CompleteMultipartUploadResult>',
      ]) {
        const { fetch } = recordingFetch(() => new Response(document));
        await expect(
          createR2StorageAdapter({ ...BASE, fetch }).completeMultipartUpload!({ key: 'k', uploadId: 'u', parts: PARTS })
        ).resolves.toBeUndefined();
      }
      for (const document of ['', '<Unexpected/>', 'not xml']) {
        const { fetch } = recordingFetch(() => new Response(document));
        await expect(
          createR2StorageAdapter({ ...BASE, fetch }).completeMultipartUpload!({ key: 'k', uploadId: 'u', parts: PARTS })
        ).rejects.toMatchObject({
          name: 'R2RequestError',
          message: expect.stringContaining('not a CompleteMultipartUploadResult'),
        });
      }
    });

    it('reads the UploadId from plain, namespaced and prefixed results, and rejects an embedded error', async () => {
      for (const document of [
        '<InitiateMultipartUploadResult><UploadId>id-1</UploadId></InitiateMultipartUploadResult>',
        '<InitiateMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Bucket>b</Bucket><UploadId>id-1</UploadId></InitiateMultipartUploadResult>',
        '<s3:InitiateMultipartUploadResult xmlns:s3="http://s3.amazonaws.com/doc/2006-03-01/"><s3:UploadIdMarker>no</s3:UploadIdMarker><s3:UploadId>id-1</s3:UploadId></s3:InitiateMultipartUploadResult>',
      ]) {
        const { fetch } = recordingFetch(() => new Response(document));
        await expect(createR2StorageAdapter({ ...BASE, fetch }).createMultipartUpload!({ key: 'k' })).resolves.toEqual({
          uploadId: 'id-1',
        });
      }
      const { fetch } = recordingFetch(
        () => new Response('<Error xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Code>AccessDenied</Code></Error>')
      );
      await expect(createR2StorageAdapter({ ...BASE, fetch }).createMultipartUpload!({ key: 'k' })).rejects.toMatchObject({
        name: 'AccessDenied',
      });
      const missing = recordingFetch(
        () => new Response('<InitiateMultipartUploadResult/>', { headers: { 'x-amz-request-id': 'req-1' } })
      );
      const error = await createR2StorageAdapter({ ...BASE, fetch: missing.fetch })
        .createMultipartUpload!({ key: 'k' })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(R2RequestError);
      expect(error).toMatchObject({ statusCode: 200, message: expect.stringContaining('no UploadId'), $metadata: { requestId: 'req-1' } });
    });

    it('parses namespaced error documents on failed responses', async () => {
      const { fetch } = recordingFetch(
        () =>
          new Response(
            '<s3:Error xmlns:s3="http://s3.amazonaws.com/doc/2006-03-01/"><s3:Code>AccessDenied</s3:Code><s3:RequestId>r-9</s3:RequestId></s3:Error>',
            { status: 403 }
          )
      );
      await expect(createR2StorageAdapter({ ...BASE, fetch }).deleteObject({ key: 'k' })).rejects.toMatchObject({
        name: 'AccessDenied',
        $metadata: { httpStatusCode: 403, requestId: 'r-9' },
      });
    });

    it('rejects an empty part list without sending a request', async () => {
      const { fetch, requests } = recordingFetch();
      await expect(
        createR2StorageAdapter({ ...BASE, fetch }).completeMultipartUpload!({ key: 'k', uploadId: 'u', parts: [] })
      ).rejects.toMatchObject({ code: 'STORAGE_MULTIPART_INVALID' });
      expect(requests).toEqual([]);
    });

    it('streams ranged downloads', async () => {
      const { fetch, requests } = recordingFetch(() => new Response('ello', { status: 206 }));
      const stream = await createR2StorageAdapter({ ...BASE, fetch }).openDownloadStream!({
        key: 'k',
        range: { start: 1, endInclusive: 4 },
      });
      expect(await new Response(stream).text()).toBe('ello');
      expect(requests[0].headers.range).toBe('bytes=1-4');
      expect(requests[0].headers.authorization).toContain('SignedHeaders=host;range;');
    });

    it('asks for stored bytes so fetch does not decode a Content-Encoding', async () => {
      const { fetch, requests } = recordingFetch(() => new Response('raw'));
      await createR2StorageAdapter({ ...BASE, fetch }).openDownloadStream!({ key: 'a b' });
      expect(requests[0].url).toBe(
        'https://test-account-id.r2.cloudflarestorage.com/test-bucket/a%20b?response-content-encoding=identity'
      );
    });
  });

  describe('retries', () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    const transient: Array<[string, () => Reply]> = [
      ['a network error', () => new TypeError('fetch failed')],
      ['HTTP 500', () => new Response(xmlError('InternalError', 'oops'), { status: 500 })],
      ['HTTP 503 SlowDown', () => new Response(xmlError('SlowDown', 'slow'), { status: 503 })],
      ['HTTP 429', () => new Response(null, { status: 429 })],
      ['HTTP 400 RequestTimeout', () => new Response(xmlError('RequestTimeout', 'idle'), { status: 400 })],
      ['an error body that fails mid-read', () => brokenBody(400)],
    ];

    const operations: Array<[string, () => Response, (adapter: ReturnType<typeof createR2StorageAdapter>) => Promise<unknown>]> = [
      ['statObject', () => new Response(null, { headers: { 'content-length': '3' } }), (a) => a.statObject({ key: 'k' })],
      [
        'createMultipartUpload',
        () => new Response('<InitiateMultipartUploadResult><UploadId>u</UploadId></InitiateMultipartUploadResult>'),
        (a) => a.createMultipartUpload!({ key: 'k' }),
      ],
      [
        'completeMultipartUpload',
        () => new Response(COMPLETE_RESULT),
        (a) => a.completeMultipartUpload!({ key: 'k', uploadId: 'u', parts: PARTS }),
      ],
      ['abortMultipartUpload', () => new Response(null, { status: 204 }), (a) => a.abortMultipartUpload!({ key: 'k', uploadId: 'u' })],
      [
        'openDownloadStream',
        () => new Response('abc'),
        async (a) => new Response(await a.openDownloadStream!({ key: 'k' })).text(),
      ],
    ];

    for (const [operation, success, run] of operations) {
      it(`${operation} succeeds after one transient failure of each kind`, async () => {
        for (const [, failure] of transient) {
          const { fetch, requests } = scriptedFetch(failure, success);
          await expect(run(createR2StorageAdapter({ ...BASE, ...NO_DELAY, fetch }))).resolves.not.toThrow();
          expect(requests).toHaveLength(2);
          expect(requests[1]).toMatchObject({ method: requests[0].method, url: requests[0].url, body: requests[0].body });
        }
      });
    }

    it('re-signs every attempt', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const { fetch, requests } = scriptedFetch(
        () => {
          vi.setSystemTime(new Date('2026-01-01T01:00:00Z'));
          return new Response(null, { status: 503 });
        },
        () => new Response(COMPLETE_RESULT)
      );
      await createR2StorageAdapter({ ...BASE, ...NO_DELAY, fetch }).completeMultipartUpload!({
        key: 'k',
        uploadId: 'u',
        parts: PARTS,
      });
      expect(requests.map((request) => request.headers['x-amz-date'])).toEqual(['20260101T000000Z', '20260101T010000Z']);
      expect(requests[0].headers.authorization).not.toBe(requests[1].headers.authorization);
    });

    const bodyReaders: Array<[string, () => Response, (adapter: ReturnType<typeof createR2StorageAdapter>) => Promise<unknown>]> = [
      [
        'createMultipartUpload',
        () => new Response('<InitiateMultipartUploadResult><UploadId>u</UploadId></InitiateMultipartUploadResult>'),
        (a) => a.createMultipartUpload!({ key: 'k' }),
      ],
      [
        'completeMultipartUpload',
        () => new Response(COMPLETE_RESULT),
        (a) => a.completeMultipartUpload!({ key: 'k', uploadId: 'u', parts: PARTS }),
      ],
    ];

    for (const [operation, success, run] of bodyReaders) {
      it(`${operation} retries, re-signed, when its 200 body fails mid-read`, async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
        const { fetch, requests } = scriptedFetch(() => {
          vi.setSystemTime(new Date('2026-01-01T00:05:00Z'));
          return brokenBody(200);
        }, success);
        await expect(run(createR2StorageAdapter({ ...BASE, ...NO_DELAY, fetch }))).resolves.toEqual(
          operation === 'createMultipartUpload' ? { uploadId: 'u' } : undefined
        );
        expect(requests).toHaveLength(2);
        expect(requests.map((request) => request.headers['x-amz-date'])).toEqual(['20260101T000000Z', '20260101T000500Z']);
        expect(requests[1].body).toBe(requests[0].body);
      });

      it(`${operation} surfaces the read failure once every attempt's body fails`, async () => {
        const { fetch, requests } = scriptedFetch(() => brokenBody(200));
        await expect(run(createR2StorageAdapter({ ...BASE, ...NO_DELAY, fetch }))).rejects.toThrow('terminated');
        expect(requests).toHaveLength(3);
      });

      it(`${operation} does not retry an abort while reading its body`, async () => {
        const { fetch, requests } = scriptedFetch(() => brokenBody(200, new DOMException('aborted', 'AbortError')), success);
        await expect(run(createR2StorageAdapter({ ...BASE, ...NO_DELAY, fetch }))).rejects.toMatchObject({
          name: 'AbortError',
        });
        expect(requests).toHaveLength(1);
      });
    }

    it('retries a completion whose 200 response carries a retryable error code', async () => {
      const { fetch, requests } = scriptedFetch(
        () => new Response(`<Error xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Code>InternalError</Code></Error>`),
        () => new Response(COMPLETE_RESULT)
      );
      await createR2StorageAdapter({ ...BASE, ...NO_DELAY, fetch }).completeMultipartUpload!({
        key: 'k',
        uploadId: 'u',
        parts: PARTS,
      });
      expect(requests).toHaveLength(2);
    });

    it('does not retry client errors, missing objects or aborts', async () => {
      const cases: Array<[() => Reply, (a: ReturnType<typeof createR2StorageAdapter>) => Promise<unknown>]> = [
        [() => new Response(xmlError('AccessDenied', 'no'), { status: 403 }), (a) => a.deleteObject({ key: 'k' })],
        [() => new Response(xmlError('InvalidPart', 'no'), { status: 400 }), (a) => a.completeMultipartUpload!({ key: 'k', uploadId: 'u', parts: PARTS })],
        [() => new Response(xmlError('NoSuchUpload', 'no'), { status: 404 }), (a) => a.abortMultipartUpload!({ key: 'k', uploadId: 'u' })],
        [() => new Response(null, { status: 412 }), (a) => a.openDownloadStream!({ key: 'k' })],
        [() => new DOMException('aborted', 'AbortError'), (a) => a.statObject({ key: 'k' })],
      ];
      for (const [reply, run] of cases) {
        const { fetch, requests } = scriptedFetch(reply, () => new Response(null, { status: 200 }));
        await expect(run(createR2StorageAdapter({ ...BASE, ...NO_DELAY, fetch }))).rejects.toBeDefined();
        expect(requests).toHaveLength(1);
      }
    });

    it('probes a missing object once without retrying HEAD or GET', async () => {
      const { fetch, requests } = scriptedFetch(
        () => new Response(null, { status: 404 }),
        () => new Response(xmlError('NoSuchKey', 'gone'), { status: 404 }),
        () => new Response(null, { status: 200 }),
      );
      const adapter = createR2StorageAdapter({ ...BASE, ...NO_DELAY, fetch });
      await expect(adapter.statObject({ key: 'k' })).rejects.toMatchObject({ code: 'STORAGE_NOT_FOUND', Key: 'k' });
      expect(requests.map(({ method, headers }) => [method, headers.range])).toEqual([
        ['HEAD', undefined], ['GET', 'bytes=0-0'],
      ]);
    });

    it('gives up after maxAttempts and surfaces the last failure', async () => {
      const { fetch, requests } = scriptedFetch(() => new Response(xmlError('SlowDown', 'slow'), { status: 503 }));
      await expect(createR2StorageAdapter({ ...BASE, ...NO_DELAY, fetch }).deleteObject({ key: 'k' })).rejects.toMatchObject({
        name: 'SlowDown',
        statusCode: 503,
      });
      expect(requests).toHaveLength(3);

      const network = scriptedFetch(() => new TypeError('fetch failed'));
      await expect(
        createR2StorageAdapter({ ...BASE, retry: { maxAttempts: 2, baseDelayMs: 0 }, fetch: network.fetch }).statObject({ key: 'k' })
      ).rejects.toThrow('fetch failed');
      expect(network.requests).toHaveLength(2);

      const single = scriptedFetch(() => new Response(null, { status: 500 }));
      await expect(
        createR2StorageAdapter({ ...BASE, retry: { maxAttempts: 1 }, fetch: single.fetch }).statObject({ key: 'k' })
      ).rejects.toMatchObject({ statusCode: 500 });
      expect(single.requests).toHaveLength(1);
    });

    it('waits with bounded, jittered backoff between attempts', async () => {
      const delays: number[] = [];
      vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, delay?: number) => {
        delays.push(delay ?? 0);
        callback();
        return 0;
      }) as typeof setTimeout);
      const random = vi.spyOn(Math, 'random').mockReturnValue(1);
      const run = async (status: number, retry: R2StorageConfig['retry']) => {
        delays.length = 0;
        const { fetch } = scriptedFetch(() => new Response(null, { status }));
        await createR2StorageAdapter({ ...BASE, retry, fetch }).statObject({ key: 'k' }).catch(() => undefined);
        return [...delays];
      };
      expect(await run(500, undefined)).toEqual([100, 200]);
      expect(await run(503, undefined)).toEqual([500, 1000]);
      expect(await run(500, { maxAttempts: 5, baseDelayMs: 100, maxDelayMs: 300 })).toEqual([100, 200, 300, 300]);
      random.mockReturnValue(0.25);
      expect(await run(500, undefined)).toEqual([25, 50]);
      vi.restoreAllMocks();
    });

    it('applies the default for each retry field left undefined', async () => {
      const delays: number[] = [];
      vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, delay?: number) => {
        delays.push(delay ?? 0);
        callback();
        return 0;
      }) as typeof setTimeout);
      vi.spyOn(Math, 'random').mockReturnValue(1);
      const { fetch, requests } = scriptedFetch(() => new Response(null, { status: 500 }));
      const retry = { maxAttempts: undefined, baseDelayMs: undefined, maxDelayMs: undefined };
      await expect(createR2StorageAdapter({ ...BASE, retry, fetch }).statObject({ key: 'k' })).rejects.toMatchObject({
        statusCode: 500,
      });
      expect(requests).toHaveLength(3);
      expect(delays).toEqual([100, 200]);

      delays.length = 0;
      const capped = scriptedFetch(() => new Response(null, { status: 500 }));
      await createR2StorageAdapter({ ...BASE, retry: { maxAttempts: 4, baseDelayMs: 20_000, maxDelayMs: undefined }, fetch: capped.fetch })
        .statObject({ key: 'k' })
        .catch(() => undefined);
      expect(delays).toEqual([20_000, 20_000, 20_000]);
    });

    it('rejects an invalid retry policy', () => {
      for (const retry of [{ maxAttempts: 0 }, { maxAttempts: 1.5 }, { baseDelayMs: -1 }, { maxDelayMs: Number.NaN }]) {
        expect(() => createR2StorageAdapter({ ...BASE, retry })).toThrow(
          expect.objectContaining({ code: 'STORAGE_CONFIG_INVALID' })
        );
      }
    });
  });

  describe('deletes whose result is unknown', () => {
    const deleted = () => new Response(null, { status: 204 });
    const failed = (status: number, code?: string) => () =>
      new Response(code ? xmlError(code, 'test message') : null, { status });
    /** Deletes `k` against `replies`. `error` is what the call rejected with, if it did. */
    async function runDelete(replies: Array<() => Reply>, retry: R2StorageConfig['retry'] = { baseDelayMs: 0 }) {
      const { fetch, requests } = scriptedFetch(...replies);
      const error: unknown = await createR2StorageAdapter({ ...BASE, retry, fetch })
        .deleteObject({ key: 'k' })
        .then(() => undefined, (reason: unknown) => reason);
      return { error, requests: requests.length };
    }

    it.each<[string, () => Reply, object]>([
      ['a network error', () => new TypeError('fetch failed'), { name: 'TypeError', message: 'fetch failed' }],
      ['a timeout', () => new DOMException('timed out', 'TimeoutError'), { name: 'TimeoutError', message: 'timed out' }],
      ['an abort', () => new DOMException('aborted', 'AbortError'), { name: 'AbortError', message: 'aborted' }],
      ['an error body that fails mid-read', () => brokenBody(503), { name: 'TypeError', message: 'terminated' }],
      ['HTTP 500', failed(500), { statusCode: 500 }],
      ['HTTP 500 InternalError', failed(500, 'InternalError'), { statusCode: 500, name: 'InternalError' }],
      ['HTTP 502', failed(502), { statusCode: 502 }],
      ['HTTP 503 without a code', failed(503), { statusCode: 503 }],
      ['HTTP 503 ServiceUnavailable', failed(503, 'ServiceUnavailable'), { statusCode: 503, name: 'ServiceUnavailable' }],
      ['HTTP 504', failed(504), { statusCode: 504 }],
      ['HTTP 408', failed(408), { statusCode: 408 }],
      ['HTTP 408 SlowDown', failed(408, 'SlowDown'), { statusCode: 408 }],
      ['HTTP 400 RequestTimeout', failed(400, 'RequestTimeout'), { statusCode: 400, name: 'RequestTimeout' }],
      ['HTTP 404 RequestTimeout', failed(404, 'RequestTimeout'), { statusCode: 404, name: 'RequestTimeout' }],
      ['a response without a status', () => Response.error(), { statusCode: 0 }],
      [
        'HTTP 503 with contradictory codes',
        () => new Response('<Error><Code>SlowDown</Code><Code>InternalError</Code></Error>', { status: 503 }),
        { statusCode: 503 },
      ],
    ])('sends one delete after %s and reports the unknown result', async (_name, failure, expected) => {
      const { error, requests } = await runDelete([failure, deleted]);
      expect(requests).toBe(1);
      expect(error).toMatchObject({ ...expected, resultUnknown: true });
    });

    it.each<[string, () => Reply]>([
      ['HTTP 429', failed(429)],
      ['HTTP 429 TooManyRequests', failed(429, 'TooManyRequests')],
      ['HTTP 503 SlowDown', failed(503, 'SlowDown')],
      ['HTTP 400 ThrottlingException', failed(400, 'ThrottlingException')],
      ['HTTP 404 SlowDown', failed(404, 'SlowDown')],
    ])('repeats a delete refused with %s', async (_name, refusal) => {
      expect(await runDelete([refusal, deleted])).toEqual({ error: undefined, requests: 2 });
      const refused = await runDelete([refusal]);
      expect(refused.requests).toBe(3);
      expect(refused.error).toMatchObject({ resultUnknown: false });
      expect(await runDelete([refusal], { maxAttempts: 1 })).toMatchObject({ error: { resultUnknown: false }, requests: 1 });
    });

    it.each<[string, () => Reply, boolean]>([
      ['a network error', () => new TypeError('fetch failed'), true],
      ['an abort', () => new DOMException('aborted', 'AbortError'), true],
      ['HTTP 500', failed(500), true],
      ['HTTP 403 AccessDenied', failed(403, 'AccessDenied'), false],
    ])('stops when a throttled delete then meets %s', async (_name, failure, resultUnknown) => {
      const { error, requests } = await runDelete([failed(429), failure, deleted]);
      expect(requests).toBe(2);
      expect(error).toMatchObject({ resultUnknown });
    });

    it('rethrows the error that fetch raised, even one that takes no field', async () => {
      const raised = new TypeError('fetch failed');
      expect((await runDelete([() => raised])).error).toBe(raised);
      const frozen = Object.freeze(new TypeError('fetch failed'));
      expect(await runDelete([() => frozen])).toEqual({ error: frozen, requests: 1 });
    });

    it('leaves the field out of the errors of other operations', async () => {
      for (const failure of [failed(500), () => new TypeError('fetch failed')]) {
        const { fetch, requests } = scriptedFetch(failure);
        const error: unknown = await createR2StorageAdapter({ ...BASE, ...NO_DELAY, fetch })
          .abortMultipartUpload!({ key: 'k', uploadId: 'u' })
          .catch((reason: unknown) => reason);
        expect(requests).toHaveLength(3);
        expect(error).not.toHaveProperty('resultUnknown');
      }
    });
  });
});
