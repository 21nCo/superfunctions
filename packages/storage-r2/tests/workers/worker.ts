/**
 * Fixture Worker for the storage-r2 workerd test. It is bundled the way
 * `wrangler deploy` bundles a Worker, without the nodejs_compat flag, so the
 * adapter has to run on plain Workers APIs (fetch, Web Crypto, streams).
 *
 * GET  /vector     signs the AWS S3 presigned-URL example inside workerd.
 * POST /roundtrip  drives the adapter against the S3-compatible server named by
 *                  the S3_* bindings and reports what it observed.
 * POST /binding    exercises the adapter through a native R2 binding.
 */
import { runConformanceTests } from '@superfunctions/storage';
import { createR2StorageAdapter, type R2CheckedWriteBinding } from '@superfunctions/storage-r2';
import { presignUrl, sha256Hex } from '../../src/sigv4.js';
import { checkBindingStreamFailures } from '../binding-stream-failures.js';

interface Env {
  BUCKET: R2CheckedWriteBinding;
  S3_ENDPOINT?: string;
  S3_BUCKET?: string;
  S3_ACCESS_KEY_ID?: string;
  S3_SECRET_ACCESS_KEY?: string;
}

async function bindingRoundtrip(binding: R2CheckedWriteBinding): Promise<Response> {
  const storage = createR2StorageAdapter({ binding, checkedWrites: true });
  const conformance = await runConformanceTests(storage);
  const key = 'binding/hello world + %.txt';
  const encoder = new TextEncoder();
  const write = async (key: string, chunks: Uint8Array[]) => {
    const writer = (await storage.openUploadStream!({ key, contentType: 'text/plain' })).getWriter();
    for (const chunk of chunks) await writer.write(chunk);
    await writer.close();
  };
  const read = async (key: string, range?: { start: number; endInclusive: number }) =>
    new Response(await storage.openDownloadStream!({ key, range })).text();
  const errorCode = (error: { code?: string }) => error.code;

  await write(key, [encoder.encode('hello '), encoder.encode('binding')]);
  const stat = await storage.statObject({ key });
  const full = await read(key);
  const range = await read(key, { start: 6, endInclusive: 7 });
  const firstBytes = await read(key, { start: 0, endInclusive: 1 });
  const suffix = await read(key, { start: 10, endInclusive: 12 });
  const outOfRange = await read(key, { start: 14, endInclusive: 15 }).then(() => false, () => true);

  const partSize = 5 * 1024 * 1024;
  const firstPart = new Uint8Array(partSize).fill(97);
  const lastPart = encoder.encode('xyz');
  const aborted = (await storage.openUploadStream!({ key })).getWriter();
  await aborted.write(firstPart);
  await aborted.write(lastPart);
  await aborted.abort('test upload cancelled');
  const afterAbort = await read(key);

  const largeKey = `${key}.large`;
  await write(largeKey, [firstPart.subarray(0, 100), firstPart.subarray(100), lastPart]);
  const large = await storage.statObject({ key: largeKey });
  const acrossParts = await read(largeKey, { start: partSize - 2, endInclusive: partSize + 1 });
  await storage.deleteObject({ key: largeKey });

  const proxy = storage.proxyMultipart!;
  const { uploadId } = await proxy.begin(largeKey);
  const last = await proxy.putPart(largeKey, uploadId, 2, new Response(lastPart).body!, lastPart.length);
  const first = await proxy.putPart(largeKey, uploadId, 1, new Response(firstPart).body!, partSize);
  await proxy.complete(largeKey, uploadId, [first, last]);
  const resumed = await read(largeKey, { start: partSize - 1, endInclusive: partSize + 2 });
  await storage.deleteObject({ key: largeKey });

  const checkedKey = 'checked/object';
  const sha256 = await sha256Hex('abc');
  const create = () => storage.putObject!({
    key: checkedKey, body: new Response('abc').body!, bytes: 3, sha256, ifAbsent: true,
  });
  await create();
  const conflict = await create().catch(errorCode);
  const checked = await storage.getObject!({ key: checkedKey });
  const checkedBody = await new Response(checked.body).text();
  const statDigest = (await storage.statObject({ key: checkedKey })).sha256;
  const listed = await storage.listObjects!({ prefix: 'checked/' });
  await storage.deleteObject({ key: checkedKey });

  const emptyKey = `${key}.empty`;
  await write(emptyKey, []);
  const empty = await read(emptyKey);
  const emptySize = (await storage.statObject({ key: emptyKey })).size;
  await storage.deleteObject({ key: emptyKey });

  await storage.deleteObject({ key });
  await storage.deleteObject({ key });
  const missingStat = await storage.statObject({ key }).catch(errorCode);
  const missingDownload = await read(key).catch(errorCode);

  return Response.json({
    conformance, stat, full, range, afterAbort, large, acrossParts, empty, emptySize, missingStat, missingDownload,
    firstBytes, suffix, outOfRange, resumed, conflict, checkedBody,
    storedDigest: checked.sha256 === sha256 && statDigest === sha256, listed,
  });
}

async function checkedWriteLength(binding: R2CheckedWriteBinding): Promise<Response> {
  const storage = createR2StorageAdapter({ binding, checkedWrites: true });
  const encoder = new TextEncoder();
  const put = (key: string, bytes: number, chunks: string[], ifAbsent = false) => {
    let index = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (index === chunks.length) {
          controller.close();
          return;
        }
        // Let workerd process the declared bytes before the later chunk arrives.
        if (index > 0) await new Promise((resolve) => setTimeout(resolve, 50));
        controller.enqueue(encoder.encode(chunks[index++]));
      },
    });
    return storage.putObject!({ key, body, bytes, ifAbsent });
  };
  const existing = 'write-length/existing';
  const missing = 'write-length/missing';
  const errorCode = (error: { code?: string }) => error.code ?? 'unknown';
  await put(existing, 8, ['original']);
  const overlong = await put(existing, 5, ['abcde', 'fg']).catch(errorCode);
  const short = await put(existing, 5, ['abc']).catch(errorCode);
  const original = await new Response(await storage.openDownloadStream!({ key: existing })).text();
  const zeroOverlong = await put(missing, 0, ['extra'], true).catch(errorCode);
  const missingKey = await storage.statObject({ key: missing }).then(
    () => 'present', (error: { Key?: string }) => error.Key,
  );
  const empty = await put('write-length/empty', 0, ['', ''], true);
  return Response.json({ overlong, short, original, zeroOverlong, missingKey, emptySize: empty.size });
}

async function bindingStreamFailures(binding: R2CheckedWriteBinding): Promise<Response> {
  let unhandled = 0;
  const onUnhandled = () => { unhandled++; };
  addEventListener('unhandledrejection', onUnhandled);
  try {
    const result = await checkBindingStreamFailures(binding);
    return Response.json({ ...result, unhandled });
  } finally {
    removeEventListener('unhandledrejection', onUnhandled);
  }
}

async function vector(): Promise<Response> {
  const url = await presignUrl(
    { accessKeyId: 'AKIA' + 'IOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUt' + 'nFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' },
    { region: 'us-east-1', service: 's3' },
    { method: 'GET', url: 'https://examplebucket.s3.amazonaws.com/test.txt', expiresInSeconds: 86400 },
    new Date('2013-05-24T00:00:00Z')
  );
  return new Response(url);
}

async function roundtrip(env: Env): Promise<Response> {
  if (!env.S3_ENDPOINT) {
    return new Response('S3_ENDPOINT binding is not set', { status: 400 });
  }
  const adapter = createR2StorageAdapter({
    accountId: 'unused-with-endpoint',
    endpoint: env.S3_ENDPOINT,
    bucket: env.S3_BUCKET ?? '',
    accessKeyId: env.S3_ACCESS_KEY_ID ?? '',
    secretAccessKey: env.S3_SECRET_ACCESS_KEY ?? '',
  });
  const key = `r2-workerd-${crypto.randomUUID()}/hello world.txt`;
  const body = 'hello from workerd';

  const conformance = await runConformanceTests(adapter);

  const upload = await adapter.signUploadUrl!({
    key,
    expiresInSeconds: 120,
    constraints: { contentType: 'text/plain', contentLength: body.length },
  });
  const put = await fetch(upload.url, { method: 'PUT', headers: upload.headers, body });
  const stat = await adapter.statObject({ key });
  const downloaded = await new Response(
    await adapter.openDownloadStream!({ key, range: { start: 6, endInclusive: 9 } })
  ).text();
  const signedGet = await fetch((await adapter.signDownloadUrl!({ key, expiresInSeconds: 120 })).url);
  const signedGetBody = await signedGet.text();

  // An object stored gzip-encoded must stream back as its stored bytes.
  const encodedKey = `${key}.gz`;
  const stored = new Uint8Array(
    await new Response(
      new Blob(['hello gzip '.repeat(1000)]).stream().pipeThrough(new CompressionStream('gzip'))
    ).arrayBuffer()
  );
  const encodedUpload = await adapter.signUploadUrl!({ key: encodedKey, expiresInSeconds: 120 });
  await (await fetch(encodedUpload.url, { method: 'PUT', headers: { 'Content-Encoding': 'gzip' }, body: stored })).arrayBuffer();
  const encodedStat = await adapter.statObject({ key: encodedKey });
  const encodedFull = new Uint8Array(await new Response(await adapter.openDownloadStream!({ key: encodedKey })).arrayBuffer());
  const encodedHead = new Uint8Array(
    await new Response(await adapter.openDownloadStream!({ key: encodedKey, range: { start: 0, endInclusive: 9 } })).arrayBuffer()
  );
  const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((value, i) => value === b[i]);
  await adapter.deleteObject({ key: encodedKey });

  const multipartKey = `${key}.multipart`;
  const { uploadId } = await adapter.createMultipartUpload!({ key: multipartKey, contentType: 'text/plain' });
  const part = await adapter.signMultipartUploadPartUrl!({ key: multipartKey, uploadId, partNumber: 1, expiresInSeconds: 120 });
  const partResponse = await fetch(part.url, { method: 'PUT', body });
  await partResponse.arrayBuffer();
  await adapter.completeMultipartUpload!({
    key: multipartKey,
    uploadId,
    parts: [{ partNumber: 1, etag: partResponse.headers.get('etag') ?? '' }],
  });
  const multipartStat = await adapter.statObject({ key: multipartKey });

  await adapter.deleteObject({ key });
  await adapter.deleteObject({ key: multipartKey });
  const afterDelete = await adapter.statObject({ key }).then(
    () => 'present',
    (error: { code?: string }) => error.code ?? 'unknown'
  );

  return Response.json({
    conformance: conformance.ok,
    putStatus: put.status,
    size: stat.size,
    contentType: stat.contentType,
    downloaded,
    signedGetStatus: signedGet.status,
    signedGetBody,
    multipartSize: multipartStat.size,
    encoded: {
      statMatchesStored: encodedStat.size === stored.length,
      fullMatchesStored: sameBytes(encodedFull, stored),
      rangeMatchesStored: sameBytes(encodedHead, stored.subarray(0, 10)),
    },
    afterDelete,
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    try {
      if (request.method === 'GET' && pathname === '/vector') return await vector();
      if (request.method === 'POST' && pathname === '/roundtrip') return await roundtrip(env);
      if (request.method === 'POST' && pathname === '/binding') return await bindingRoundtrip(env.BUCKET);
      if (request.method === 'POST' && pathname === '/checked-write-length') return await checkedWriteLength(env.BUCKET);
      if (request.method === 'POST' && pathname === '/binding-stream-failures') return await bindingStreamFailures(env.BUCKET);
      return new Response('not found', { status: 404 });
    } catch (error) {
      return new Response(error instanceof Error ? `${error.name}: ${error.message}` : String(error), { status: 500 });
    }
  },
};
