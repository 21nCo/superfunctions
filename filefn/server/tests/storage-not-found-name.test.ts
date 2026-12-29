import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRoutedStorageAdapter, runConformanceTests, type StorageAdapter } from '../../../packages/storage/src/index.js';
import { remapNotFoundKey } from '../../../packages/storage/src/internal/errors.js';
import { isMissingObjectResponse } from '../../../packages/storage/src/internal/s3-probe-body.js';
import { createAzureStorageAdapter } from '../../../packages/storage-azure/src/adapter.js';
import { createGCSStorageAdapter } from '../../../packages/storage-gcs/src/adapter.js';
import { createLocalStorageAdapter } from '../../../packages/storage-local/src/adapter.js';
import { createMinIOStorageAdapter } from '../../../packages/storage-minio/src/adapter.js';
import { createR2StorageAdapter, type R2Fetch, type R2StorageConfig } from '../../../packages/storage-r2/src/adapter.js';
import { createS3StorageAdapter } from '../../../packages/storage-s3/src/adapter.js';
import { isObjectAbsent } from '../src/storage-references.js';

const bucket = 'test-bucket';
const key = 'nested/test object.txt';
const credentials = { accessKeyId: 'test-access-key', secretAccessKey: 'test-secret-key' };
const r2Config = { ...credentials, bucket, accountId: 'test-account' } satisfies R2StorageConfig;
const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(cleanup.splice(0).map((close) => close()));
});

async function serve(reply: (request: IncomingMessage, response: ServerResponse) => void): Promise<string> {
  const server = createServer(reply);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  cleanup.push(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
  return `http://127.0.0.1:${address.port}`;
}

async function expectMissing(result: Promise<unknown>, namedKey?: string): Promise<void> {
  await expect(result).rejects.toMatchObject({ code: 'STORAGE_NOT_FOUND', message: 'Object not found' });
  const answer = await result.catch((error: unknown) => error);
  if (namedKey !== undefined) {
    expect(answer).toHaveProperty('Key', namedKey);
    expect(isObjectAbsent(answer, namedKey)).toBe(true);
    expect(isObjectAbsent(answer, 'test-other-key')).toBe(false);
  } else {
    expect(answer).not.toHaveProperty('Key');
    expect(isObjectAbsent(answer, key)).toBe(true);
  }
}

const s3Adapters = [
  ['S3', (endpoint: string) => createS3StorageAdapter({ ...credentials, bucket, endpoint, region: 'us-east-1', forcePathStyle: true })],
  ['MinIO', (endpoint: string) => createMinIOStorageAdapter({ ...credentials, bucket, endpoint })],
  ['R2 S3', (endpoint: string) => createR2StorageAdapter({ ...r2Config, endpoint, retry: { baseDelayMs: 0 } })],
] as const;

function s3Error(code: string, reportedKey?: string): string {
  return `<Error><Code>${code}</Code>${reportedKey === undefined ? '' : `<Key>${reportedKey}</Key>`}</Error>`;
}

const s3Cases = [
  { label: 'the requested object is missing', status: 404, body: '<?xml version="1.0"?>\n' + s3Error('NoSuchKey', key), namedKey: key },
  { label: 'the object-specific response omits Key', status: 404, body: s3Error('NoSuchKey'), r2NamedKey: key },
  { label: 'the response names another object', status: 404, body: s3Error('NoSuchKey', 'test-other-key') },
  { label: 'the response names the same key in another bucket', status: 404, body: `<Error><Code>NoSuchKey</Code><Key>${key}</Key><BucketName>test-other-bucket</BucketName></Error>` },
  { label: 'the error envelope has a Code attribute', status: 404, body: `<Error Code="NoSuchKey"><Code>NoSuchKey</Code><Key>${key}</Key></Error>` },
  { label: 'the bucket is missing', status: 404, body: s3Error('NoSuchBucket') },
  { label: 'the error document contains conflicting codes', status: 404, body: `<Error><Code>NoSuchBucket</Code>${s3Error('NoSuchKey', key)}</Error>` },
  { label: 'a bucket miss includes an object miss in a comment', status: 404, body: '<Error><!--<Code>NoSuchKey</Code>--><Code>NoSuchBucket</Code></Error>' },
  { label: 'an object miss includes a different key in a comment', status: 404, body: `<Error><Code>NoSuchKey</Code><!--<Key>test-other-key</Key>--><Key>${key}</Key></Error>`, namedKey: key },
  { label: 'comments surround the envelope start and the fields', status: 404, body: `<!-- a --> <!-- b -->\n<Error><Code>NoSuchKey</Code> <!-- c --><!-- d --> <Key>${key}</Key><!-- e --> </Error>`, namedKey: key },
  { label: 'the only Code is inside a comment', status: 404, body: `<Error><!--<Code>NoSuchKey</Code>--><Key>${key}</Key></Error>` },
  { label: 'a comment before the envelope has no end', status: 404, body: `<!-- a ${s3Error('NoSuchKey', key)}` },
  { label: 'a comment after the fields has no end', status: 404, body: `<Error><Code>NoSuchKey</Code><Key>${key}</Key><!-- a </Error>` },
  { label: 'a code only appears in a nested element', status: 404, body: '<Error><Details><Code>NoSuchKey</Code></Details></Error>' },
  { label: 'the route is missing', status: 404, body: '' },
  { label: 'the error document exceeds the probe limit', status: 404, body: s3Error('NoSuchKey').padEnd(32 * 1024) },
  { label: 'the proxy returned an HTML page', status: 404, body: '<html><body><Code>NoSuchKey</Code></body></html>', type: 'text/html' },
  { label: 'the proxy returned XML outside an S3 error envelope', status: 404, body: '<Page><Code>NoSuchKey</Code></Page>' },
  { label: 'the proxy returned a success page', status: 200, body: '<html>wrong route</html>', type: 'text/html', headers: { etag: '"test-proxy-etag"' } },
  { label: 'the proxy returned the first byte of a page', status: 206, body: '<', type: 'text/html', headers: { etag: '"test-proxy-etag"', 'content-range': 'bytes 0-0/24' } },
  { label: 'the response length disagrees with the one-byte range', status: 206, body: 'xy', headers: { 'content-range': 'bytes 0-0/12', 'x-amz-request-id': 'test-request-id' } },
  { label: 'the read redirects', status: 302, body: '', headers: { location: '/fallback' } },
  { label: 'the range is unsatisfiable', status: 416, body: s3Error('InvalidRange') },
  { label: 'a proxy claims an empty representation', status: 416, body: '', headers: { 'content-range': 'bytes */0' } },
  { label: 'the read fails', status: 503, body: s3Error('SlowDown') },
];

describe.each(s3Adapters)('%s stat', (name, createAdapter) => {
  it.each(s3Cases)('interprets the second response when $label', async ({ status, body, type, namedKey, r2NamedKey, headers }) => {
    const requests: Array<[string | undefined, string | undefined]> = [];
    const endpoint = await serve((request, response) => {
      requests.push([request.method, request.headers.range]);
      if (request.method === 'HEAD') response.writeHead(404).end();
      else response.writeHead(status, {
        'content-type': type ?? 'application/xml',
        'content-length': Buffer.byteLength(body),
        ...headers,
      }).end(body);
    });

    await expectMissing(createAdapter(endpoint).statObject({ key }), namedKey ?? (name === 'R2 S3' ? r2NamedKey : undefined));
    const repeatsHead = status === 200 || status === 206 || status === 416;
    expect(requests).toEqual([
      ['HEAD', undefined], ['GET', 'bytes=0-0'], ...(repeatsHead ? [['HEAD', undefined]] : []),
    ]);
  });

  it('uses a repeated HEAD when a 416 probe contains no object metadata', async () => {
    const methods: Array<string | undefined> = [];
    const endpoint = await serve((request, response) => {
      methods.push(request.method);
      if (methods.length === 1) response.writeHead(404).end();
      else if (request.method === 'GET') response.writeHead(416).end();
      else response.writeHead(200, { 'content-length': '27', etag: '"test-head-etag"' }).end();
    });
    await expect(createAdapter(endpoint).statObject({ key })).resolves.toMatchObject({
      key, size: 27, etag: '"test-head-etag"',
    });
    expect(methods).toEqual(['HEAD', 'GET', 'HEAD']);
  });

  it('ends a ranged GET whose answer never starts', async () => {
    const limit = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal);
    const methods: Array<string | undefined> = [];
    const endpoint = await serve((request, response) => {
      methods.push(request.method);
      if (request.method === 'HEAD') response.writeHead(404).end();
      else limit.abort();
    });
    try {
      await expectMissing(createAdapter(endpoint).statObject({ key }));
      expect(timeout.mock.calls).toEqual([[5000]]);
      expect(methods).toEqual(['HEAD', 'GET']);
    } finally {
      timeout.mockRestore();
    }
  });

  it('keeps the original key when a caller reuses the input during HEAD', async () => {
    const input = { key };
    const paths: Array<string | undefined> = [];
    const endpoint = await serve((request, response) => {
      paths.push(request.url?.split('?')[0]);
      if (request.method === 'HEAD') {
        input.key = 'test-other-key';
        response.writeHead(404).end();
      } else {
        response.writeHead(404, { 'content-type': 'application/xml' }).end(s3Error('NoSuchKey'));
      }
    });
    await expectMissing(createAdapter(endpoint).statObject(input), name === 'R2 S3' ? key : undefined);
    const expectedPath = `/${bucket}/${encodeURI(key)}`;
    expect(paths).toEqual([expectedPath, expectedPath]);
  });

  it.each([
    { source: 'an unsatisfied range header', range: 'bytes */0', body: s3Error('InvalidRange') },
    { source: 'an S3 error document', body: '<Error><Code>InvalidRange</Code><ActualObjectSize>0</ActualObjectSize></Error>' },
  ])('takes the size from HEAD when $source claims zero', async ({ range, body }) => {
    const methods: Array<string | undefined> = [];
    const endpoint = await serve((request, response) => {
      methods.push(request.method);
      if (methods.length === 1) response.writeHead(404).end();
      else if (request.method === 'GET') response.writeHead(416, {
        ...(range && { 'content-range': range }),
        'content-type': 'application/xml',
        'x-amz-request-id': 'test-request-id',
      }).end(body);
      else response.writeHead(200, { 'content-length': '42' }).end();
    });
    await expect(createAdapter(endpoint).statObject({ key })).resolves.toMatchObject({ key, size: 42 });
    expect(methods).toEqual(['HEAD', 'GET', 'HEAD']);
  });

  it.skipIf(name === 'R2 S3')('keeps the miss unnamed when HEAD after an interrupted 416 body also returns 404', async () => {
    const methods: Array<string | undefined> = [];
    const endpoint = await serve((request, response) => {
      methods.push(request.method);
      if (request.method === 'HEAD') {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(416, {
        'content-range': 'bytes */0',
        'content-type': 'application/xml',
        'x-amz-request-id': 'test-request-id',
      }).write('<Error>', () => setTimeout(() => response.destroy(), 25));
    });
    await expectMissing(createAdapter(endpoint).statObject({ key }));
    expect(methods).toEqual(['HEAD', 'GET', 'HEAD']);
  });

  it.each(['HEAD', 'ranged GET', 'full S3 GET'])('returns full HEAD metadata after %s', async (result) => {
    const requests: Array<[string | undefined, string | undefined]> = [];
    const endpoint = await serve((request, response) => {
      requests.push([request.method, request.headers.range]);
      if (result !== 'HEAD' && requests.length === 1) {
        response.writeHead(404).end();
        return;
      }
      const ranged = request.method === 'GET' && result === 'ranged GET';
      if (request.method === 'GET') {
        response.writeHead(ranged ? 206 : 200, {
          'content-length': ranged ? '1' : '5',
          ...(ranged && { 'content-range': 'bytes 0-0/5' }),
          'content-type': 'application/octet-stream',
          etag: '"test-probe-etag"',
          'last-modified': 'Thu, 02 Jan 2025 00:00:00 GMT',
        }).end(ranged ? 'x' : 'probe');
        return;
      }
      response.writeHead(200, {
        'content-length': '12',
        'content-type': 'text/plain',
        etag: '"test-etag"',
        'last-modified': 'Wed, 01 Jan 2025 00:00:00 GMT',
      }).end();
    });

    await expect(createAdapter(endpoint).statObject({ key })).resolves.toEqual({
      key, size: 12, contentType: 'text/plain', etag: '"test-etag"', lastModifiedAt: '2025-01-01T00:00:00.000Z',
    });
    expect(requests).toEqual(result === 'HEAD' ? [['HEAD', undefined]] : [
      ['HEAD', undefined], ['GET', 'bytes=0-0'], ['HEAD', undefined],
    ]);
  });
});

it('reads an R2 miss with comments around the XML declaration and fields', async () => {
  const fetch: R2Fetch = async (_url, init) => init.method === 'HEAD'
    ? new Response(null, { status: 404 })
    : new Response('<?xml version="1.0"?><!-- provider --><!-- object lookup -->' +
        '<Error><!-- result --><Code>NoSuchKey</Code></Error>', { status: 404 });
  await expectMissing(createR2StorageAdapter({ ...r2Config, fetch }).statObject({ key }), key);
});

it('names an R2 S3 miss with the Workers fetch redirect modes', async () => {
  const fetch = vi.fn<R2Fetch>(async (_url, init) => {
    if (init.redirect === 'error') throw new TypeError('Unsupported redirect mode');
    if (init.method === 'HEAD') return new Response(null, { status: 404 });
    return new Response(s3Error('NoSuchKey'), { status: 404 });
  });
  await expectMissing(createR2StorageAdapter({ ...r2Config, fetch }).statObject({ key }), key);
  expect(fetch.mock.calls.map(([, init]) => [init.method, init.redirect])).toEqual([
    ['HEAD', undefined], ['GET', 'manual'],
  ]);
});

it.each([true, false])('uses the repeated R2 HEAD after a 206 without a request ID (same URL: %s)', async (sameUrl) => {
  const fetch = vi.fn<R2Fetch>(async (url, init) => {
    if (init.method === 'HEAD') {
      return fetch.mock.calls.length === 1
        ? new Response(null, { status: 404 })
        : new Response(null, { headers: { 'content-length': '34' } });
    }
    const response = new Response('x', { status: 206, headers: { 'content-range': 'bytes 0-0/12' } });
    vi.spyOn(response, 'url', 'get').mockReturnValue(sameUrl ? url : 'https://test-proxy.local/fallback');
    return response;
  });
  const stat = createR2StorageAdapter({ ...r2Config, fetch }).statObject({ key });
  await expect(stat).resolves.toMatchObject({ key, size: 34 });
  expect(fetch.mock.calls.map(([, init]) => [init.method, new Headers(init.headers).get('range')])).toEqual([
    ['HEAD', null], ['GET', 'bytes=0-0'], ['HEAD', null],
  ]);
});

it('keeps an R2 miss unnamed if the second request loses its connection', async () => {
  const methods: string[] = [];
  const fetch: R2Fetch = async (_url, init) => {
    methods.push(init.method!);
    if (init.method === 'HEAD') return new Response(null, { status: 404 });
    throw new TypeError('test connection failure');
  };
  await expectMissing(createR2StorageAdapter({ ...r2Config, fetch }).statObject({ key }));
  expect(methods).toEqual(['HEAD', 'GET']);
});

it('keeps an R2 404 with an uppercase XML entity in its key unnamed', async () => {
  const fetch: R2Fetch = async (_url, init) => init.method === 'HEAD'
    ? new Response(null, { status: 404 })
    : new Response(s3Error('NoSuchKey', 'daily&AMP;report'), { status: 404 });
  await expectMissing(createR2StorageAdapter({ ...r2Config, fetch }).statObject({ key: 'daily&report' }));
});

it.each(['web', 'Node'])('leaves a 404 probe unnamed when its %s body stalls', async (kind) => {
  const bytes = new TextEncoder().encode(s3Error('NoSuchKey', key));
  const cancel = vi.fn(() => new Promise<void>(() => {}));
  let webController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const body = kind === 'web' ? new ReadableStream<Uint8Array>({
    start(controller) {
      webController = controller;
      controller.enqueue(bytes);
    },
    cancel,
  }) : new PassThrough();
  if (body instanceof PassThrough) body.write(bytes);
  vi.useFakeTimers();
  const settled = vi.fn();
  const pending = isMissingObjectResponse(body, bucket, key).then(settled, settled);
  try {
    await vi.advanceTimersByTimeAsync(4999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith(false);
    if (body instanceof PassThrough) expect(body.destroyed).toBe(true);
    else expect(cancel).toHaveBeenCalledOnce();
  } finally {
    if (body instanceof PassThrough && !body.destroyed) body.end();
    if (!cancel.mock.calls.length) webController?.close();
    vi.useRealTimers();
    await pending;
  }
});

it('finishes an oversized R2 probe while a second branch of its body is unread', async () => {
  const [body, unread] = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(32 * 1024));
    },
  }).tee();
  const fetch: R2Fetch = async (_url, init) => init.method === 'HEAD'
    ? new Response(null, { status: 404 })
    : new Response(body, { status: 404 });
  const adapter = createR2StorageAdapter({ ...r2Config, fetch });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('The probe waited for the unread body branch')), 1000);
  });
  try {
    await expectMissing(Promise.race([adapter.statObject({ key }), deadline]));
  } finally {
    clearTimeout(timer);
    await unread.cancel();
  }
});

it.each([206, 503])('finishes an R2 %s probe when body cancellation stays pending', async (status) => {
  const cancel = vi.fn(() => new Promise<void>(() => {}));
  const send = vi.fn<R2Fetch>().mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { status }))
    .mockResolvedValueOnce(new Response(null, { headers: { 'content-length': '17' } }));
  const adapter = createR2StorageAdapter({ ...r2Config, fetch: send });
  const stat = adapter.statObject({ key });
  if (status === 206) await expect(stat).resolves.toMatchObject({ key, size: 17 });
  else await expectMissing(stat);
  expect(cancel).toHaveBeenCalledOnce();
  expect(send.mock.calls.map(([, init]) => init.method)).toEqual(status === 206 ? ['HEAD', 'GET', 'HEAD'] : ['HEAD', 'GET']);
}, 1000);

it('names a missing R2 binding object and only calls head', async () => {
  const head = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({
    size: 12, httpEtag: '"test-etag"', uploaded: new Date('2025-01-01'),
  });
  const get = vi.fn();
  const adapter = createR2StorageAdapter({
    binding: { head, get, put: vi.fn(), delete: vi.fn(), createMultipartUpload: vi.fn() },
  });
  await expectMissing(adapter.statObject({ key }), key);
  await expect(adapter.statObject({ key })).resolves.toMatchObject({ key, size: 12 });
  expect(head.mock.calls).toEqual([[key], [key]]);
  expect(get).not.toHaveBeenCalled();
});

it.each([
  { message: `No such object: ${bucket}/${key}`, namedKey: key },
  { message: `No such object: ${bucket}/${key}`, namedKey: key, configuredBucket: `gs://${bucket}/` },
  { message: `No such object: ${bucket}/test-other-key` },
  { message: 'The specified bucket does not exist.' },
  { message: undefined },
])('maps GCS 404 with message $message', async ({ message, namedKey, configuredBucket = bucket }) => {
  const input = { key };
  let requests = 0;
  const endpoint = await serve((_request, response) => {
    requests += 1;
    input.key = 'test-other-key';
    if (message === undefined) {
      response.writeHead(404, { 'content-type': 'text/html' }).end('<html>wrong route</html>');
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({
      error: { code: 404, message, errors: [{ domain: 'global', reason: 'notFound', message }] },
    }));
  });
  vi.stubEnv('STORAGE_EMULATOR_HOST', endpoint);
  await expectMissing(createGCSStorageAdapter({ bucket: configuredBucket }).statObject(input), namedKey);
  expect(requests).toBe(1);
});

it.each([
  { code: 'BlobNotFound', namedKey: key },
  { code: 'BlobNotFound', requestedKey: 'nested/./report.txt' },
  { code: 'BlobNotFound', requestedKey: 'nested/../report.txt' },
  { code: 'ContainerNotFound' },
  { code: undefined },
])('maps Azure HEAD 404 with service code $code and key $requestedKey', async ({ code, namedKey, requestedKey = key }) => {
  const input = { key: requestedKey };
  const methods: Array<string | undefined> = [];
  const endpoint = await serve((request, response) => {
    methods.push(request.method);
    input.key = 'test-other-key';
    response.writeHead(404, code ? { 'x-ms-error-code': code } : {}).end();
  });
  const adapter = createAzureStorageAdapter({ endpoint, accountName: 'test-account', sasToken: 'sig=test-signature', containerName: bucket });
  await expectMissing(adapter.statObject(input), namedKey);
  expect(methods).toEqual(['HEAD']);
});

async function makeLocalRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'file-231-storage-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  return root;
}

it('names a missing local file only inside an existing root', async () => {
  const root = await makeLocalRoot();
  const adapter = createLocalStorageAdapter({ rootDir: root });
  await writeFile(join(root, 'test-existing.txt'), 'ok');
  await expect(adapter.statObject({ key: 'test-existing.txt' })).resolves.toMatchObject({ size: 2 });
  await expectMissing(adapter.statObject({ key }), key);
  await expectMissing(createLocalStorageAdapter({ rootDir: join(root, 'missing-root') }).statObject({ key }));
  await expect(runConformanceTests(adapter, { missingObjectKey: key })).resolves.toMatchObject({
    ok: true, passed: expect.arrayContaining(['statObject-missing-key']),
  });
  await expect(runConformanceTests(adapter, { missingObjectKey: 'test-existing.txt' })).resolves.toMatchObject({
    ok: false, failed: ['statObject-missing-key'],
  });
});

it('uses the original key during local filesystem checks', async () => {
  const adapter = createLocalStorageAdapter({ rootDir: await makeLocalRoot() });
  const input = { key };
  const pending = adapter.statObject(input);
  input.key = 'test-other-key';
  await expectMissing(pending, key);
});

it('keeps the caller spelling through a router and a prefixing wrapper', async () => {
  const local = createLocalStorageAdapter({ rootDir: await makeLocalRoot() });
  const prefixed: StorageAdapter = {
    ...local,
    async statObject({ key }) {
      const delegatedKey = `private-prefix/${key}`;
      try {
        return await local.statObject({ key: delegatedKey });
      } catch (error) {
        throw remapNotFoundKey(error, delegatedKey, key);
      }
    },
  };
  const storage = createRoutedStorageAdapter({ adapters: { direct: local, prefixed } });
  await expectMissing(storage.statObject({ key }), key);
  await expectMissing(storage.statObject({ key, target: 'prefixed' }), key);
  await expect(storage.statObject({ key, target: 'wrong-route' })).rejects.toMatchObject({
    code: 'FILEFN_STORAGE_TARGET_NOT_CONFIGURED',
  });
  const wrongRoute = await storage.statObject({ key, target: 'wrong-route' }).catch((error: unknown) => error);
  expect(wrongRoute).not.toHaveProperty('Key');
});
