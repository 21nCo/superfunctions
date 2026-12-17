import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHttpClient } from '../client.js';
import { createFileFnClient } from '../index.js';
import type { FileFnClientConfig } from '../types.js';

const BASE = 'https://files.example.com/api/files';
const PRESIGNED = 'https://bucket.r2.example.net/obj?X-Amz-Signature=abc';

interface RecordedCall {
  url: string;
  method: string;
  headers: Headers;
  credentials: RequestCredentials | undefined;
  redirect?: RequestRedirect;
}

function envelope(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ ok: true, data }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * A fake FileFn server behind an injectable fetch. `partUrl` decides where
 * signed part uploads go: a relative proxy path or a presigned storage URL.
 */
function createFakeServer(partUrl: (partNumber: number) => string) {
  const calls: RecordedCall[] = [];
  const fetchImpl = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? 'GET';
    calls.push({ url, method, headers: new Headers(init.headers), credentials: init.credentials, redirect: init.redirect });

    if (!url.startsWith(`${BASE}/`)) {
      return new Response(null, { status: 200, headers: { ETag: '"storage-etag"' } });
    }
    const path = url.slice(BASE.length);
    const part = /^\/upload\/sess_1\/parts\/(\d+)(\/sign|\/complete)?$/.exec(path);
    if (part && part[2] === '/sign') {
      return envelope({ url: partUrl(Number(part[1])), headers: { 'content-type': 'text/plain' }, expiresAt: 'x' });
    }
    if (part && part[2] === '/complete') return envelope({ recorded: true });
    if (part) return envelope({ etag: 'proxy-etag', recorded: true });

    switch (`${method} ${path.split('?')[0]}`) {
      case 'POST /upload/init':
        return envelope({ uploadSessionId: 'sess_1', uploadSessionToken: 'upls_1', uploadMode: 'proxy', chunkSizeBytes: 5, totalParts: 2 });
      case 'GET /upload/sess_1/status':
        return envelope({ status: 'in_progress', recordedParts: [1], totalParts: 2, chunkSizeBytes: 5, fileSize: 10 });
      case 'POST /upload/sess_1/complete':
        return envelope({ fileId: 'file_00000001', versionId: 'ver_1' });
      case 'GET /file_00000001':
        return envelope({ fileId: 'file_00000001' });
      case 'GET /file_00000001/artifacts':
        return envelope({ artifacts: [] });
      case 'GET /file_00000001/download':
      case 'GET /file_00000001/artifacts/art_1/download':
        return envelope({ url: 'https://cdn.example.net/signed' });
      case 'GET /file_00000001/render':
        return envelope({ fileId: 'file_00000001', state: 'ready' });
      case 'DELETE /file_00000001':
        return new Response(null, { status: 204 });
      default:
        return new Response('not found', { status: 404 });
    }
  };
  return { calls, fetch: vi.fn(fetchImpl) as unknown as typeof fetch };
}

const tenBytes = () => new Blob(['0123456789'], { type: 'text/plain' });

interface PartUploadCase {
  baseUrl: string;
  url: string;
  /** Whether the part PUT must carry FileFn auth headers and credentials. */
  toFileFn: boolean;
  /** Stubbed page location; when absent the test asserts there is none. */
  href?: string;
  /** Stubbed document base URL (as set by `<base href>`); requires `href`. */
  baseURI?: string;
  sessionToken?: string;
  /**
   * When set, the URL the injected fetch must receive, resolved against the
   * page base (document base URL, else location) when there is one.
   */
  expectedUrl?: string;
}

/**
 * Uploads one part through `uploadPartToSignedUrl` with credentials 'include'
 * and a Bearer auth header, then checks what reached the injected fetch:
 * FileFn-bound parts get the auth header and 'include'; any other URL gets
 * only its signed headers and 'omit'.
 */
async function expectPartUploadTransport({ baseUrl, url, toFileFn, href, baseURI, sessionToken, expectedUrl }: PartUploadCase) {
  if (href) vi.stubGlobal('location', { href });
  else expect(globalThis.location).toBeUndefined();
  if (baseURI) vi.stubGlobal('document', { baseURI });
  else expect((globalThis as { document?: unknown }).document).toBeUndefined();
  const pageBase = baseURI ?? href;
  // FileFn's verified part route answers with its JSON body (as @filefn/server does); storage with an ETag only.
  const fetchImpl = vi.fn(async (_input: string, _init: RequestInit) =>
    toFileFn
      ? new Response(JSON.stringify({ ok: true, data: { etag: '"e"', recorded: true } }), { status: 200, headers: { 'content-type': 'application/json' } })
      : new Response(null, { status: 200, headers: { ETag: '"e"' } }),
  );
  const http = createHttpClient({
    baseUrl,
    fetch: fetchImpl as unknown as typeof fetch,
    credentials: 'include',
    getAuthHeaders: () => ({ Authorization: 'Bearer secret' }),
  });

  await http.uploadPartToSignedUrl(url, { 'content-type': 'text/plain' }, tenBytes(), sessionToken);

  expect(fetchImpl).toHaveBeenCalledTimes(1);
  const [dispatched, init] = fetchImpl.mock.calls[0];
  if (expectedUrl !== undefined) {
    expect(dispatched).toBe(pageBase ? new URL(expectedUrl, pageBase).href : expectedUrl);
  }
  const headers = new Headers(init.headers);
  expect(headers.get('authorization')).toBe(toFileFn ? 'Bearer secret' : null);
  expect(headers.get('content-type')).toBe('text/plain');
  expect(init.credentials).toBe(toFileFn ? 'include' : 'omit');
}

describe('client transport options', () => {
  const globalFetch = vi.fn(async () => {
    throw new Error('global fetch must not be used when a fetch is injected');
  });

  beforeEach(() => {
    vi.stubGlobal('fetch', globalFetch);
    globalFetch.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends every FileFn request through the injected fetch with merged headers and the chosen credentials', async () => {
    const server = createFakeServer((n) => `/upload/sess_1/parts/${n}`);
    let csrf = 0;
    const client = createFileFnClient({
      baseUrl: BASE,
      fetch: server.fetch,
      credentials: 'include',
      getAuthHeaders: () => ({ 'x-csrf-token': `csrf-${++csrf}` }),
    });

    await expect(
      client.uploadFile({ policy: 'p', file: tenBytes(), fileName: 'a.txt', fileId: 'file_00000001' }).done(),
    ).resolves.toEqual({ fileId: 'file_00000001', versionId: 'ver_1' });
    await client.resumeUpload('sess_1', tenBytes(), { uploadSessionToken: 'upls_1', fileId: 'file_00000001' }).done();
    await client.getFile('file_00000001');
    await client.listArtifacts('file_00000001');
    await client.downloadUrl('file_00000001');
    await client.downloadArtifact('file_00000001', 'art_1');
    await client.resolveRenderable({ fileId: 'file_00000001', intent: 'preview' });
    await client.deleteFile('file_00000001');

    expect(globalFetch).not.toHaveBeenCalled();
    const seen = new Set(server.calls.map((c) => `${c.method} ${c.url.slice(BASE.length).split('?')[0]}`));
    expect([...seen].sort()).toEqual([
      'DELETE /file_00000001',
      'GET /file_00000001',
      'GET /file_00000001/artifacts',
      'GET /file_00000001/artifacts/art_1/download',
      'GET /file_00000001/download',
      'GET /file_00000001/render',
      'GET /upload/sess_1/status',
      'POST /upload/init',
      'POST /upload/sess_1/complete',
      'POST /upload/sess_1/parts/1/sign',
      'POST /upload/sess_1/parts/2/sign',
      'PUT /upload/sess_1/parts/1',
      'PUT /upload/sess_1/parts/2',
    ]);

    const csrfTokens = new Set<string | null>();
    for (const call of server.calls) {
      expect(call.credentials, `${call.method} ${call.url}`).toBe('include');
      expect(call.headers.get('x-csrf-token'), `${call.method} ${call.url}`).toMatch(/^csrf-\d+$/);
      csrfTokens.add(call.headers.get('x-csrf-token'));
      if (call.url.includes('/upload/sess_1/')) {
        expect(call.headers.get('x-upload-session-token'), `${call.method} ${call.url}`).toBe('upls_1');
      }
    }
    // getAuthHeaders is consulted per request, not cached once per client.
    expect(csrfTokens.size).toBe(server.calls.length);

    const proxyPut = server.calls.find((c) => c.method === 'PUT')!;
    expect(proxyPut.headers.get('content-type')).toBe('text/plain');
  });

  it('uploads presigned parts through the injected fetch without FileFn headers or credentials', async () => {
    const server = createFakeServer(() => PRESIGNED);
    const client = createFileFnClient({
      baseUrl: BASE,
      fetch: server.fetch,
      credentials: 'include',
      getAuthHeaders: () => ({ Authorization: 'Bearer secret' }),
    });

    await client.uploadFile({ policy: 'p', file: tenBytes(), fileName: 'a.txt', fileId: 'file_00000001' }).done();

    expect(globalFetch).not.toHaveBeenCalled();
    const storagePuts = server.calls.filter((c) => c.url === PRESIGNED);
    expect(storagePuts).toHaveLength(2);
    for (const put of storagePuts) {
      expect(put.method).toBe('PUT');
      expect(put.headers.get('authorization')).toBeNull();
      expect(put.headers.get('content-type')).toBe('text/plain');
      expect(put.credentials).toBe('omit');
    }
    const partCompletes = server.calls.filter((c) => /\/parts\/\d+\/complete$/.test(c.url));
    expect(partCompletes).toHaveLength(2);
    for (const call of server.calls.filter((c) => c.url !== PRESIGNED)) {
      expect(call.headers.get('authorization')).toBe('Bearer secret');
      expect(call.credentials).toBe('include');
    }
  });

  it.each([
    [`${BASE}/upload/sess_1/parts/1`, true],
    ['https://files.example.com/api/files', true],
    ['https://files.example.com/other/upload', false],
    ['https://files.example.com/api/filesystem/upload', false],
    ['https://files.example.com.evil.test/api/files/upload', false],
    ['http://files.example.com/api/files/upload', false],
  ])('only sends FileFn headers and credentials to signed URL %s when it is under baseUrl (%s)', (url, toFileFn) =>
    expectPartUploadTransport({ baseUrl: `${BASE}/`, url, toFileFn, expectedUrl: url }));

  it('sends the upload session token to FileFn part URLs only, never to a presigned storage URL (FILE-30 F-19)', async () => {
    const server = createFakeServer(() => PRESIGNED);
    const http = createHttpClient({ baseUrl: BASE, fetch: server.fetch });
    await http.uploadPartToSignedUrl(PRESIGNED, {}, new Blob(['abc']), 'upls_1');
    await http.uploadPartToSignedUrl('/upload/sess_1/parts/1', {}, new Blob(['abc']), 'upls_1');
    const storagePut = server.calls.find((c) => c.url === PRESIGNED)!;
    const proxyPut = server.calls.find((c) => c.url === `${BASE}/upload/sess_1/parts/1`)!;
    expect(storagePut.headers.get('x-upload-session-token')).toBeNull();
    expect(proxyPut.headers.get('x-upload-session-token')).toBe('upls_1');
    // A token-bearing PUT follows no redirect.
    expect(proxyPut.redirect).toBe('error');
  });

  it('drops a session token the auth headers carry unless the request is the FileFn part endpoint', async () => {
    const server = createFakeServer(() => `${BASE}/bucket/object`);
    const http = createHttpClient({ baseUrl: BASE, fetch: server.fetch, getAuthHeaders: () => ({ 'X-Upload-Session-Token': 'upls_auth' }) });
    await http.uploadPartToSignedUrl(`${BASE}/bucket/object`, {}, new Blob(['abc']), 'upls_1').catch(() => undefined);
    await http.uploadPartToSignedUrl('/upload/sess_1/parts/1', {}, new Blob(['abc']), 'upls_1');
    expect(server.calls[0]!.headers.get('x-upload-session-token')).toBeNull();
    expect(server.calls[1]!.headers.get('x-upload-session-token')).toBe('upls_1');
  });

  it('uses a session token from the auth headers for a part request when none is passed (resumed upload)', async () => {
    const server = createFakeServer((n) => `/upload/sess_1/parts/${n}`);
    const http = createHttpClient({ baseUrl: BASE, fetch: server.fetch, getAuthHeaders: () => ({ 'X-Upload-Session-Token': 'upls_auth' }) });
    await http.uploadPartToSignedUrl('/upload/sess_1/parts/1', {}, new Blob(['abc']), undefined, undefined, { uploadSessionId: 'sess_1', partNumber: 1 });
    expect(server.calls[0]!.headers.get('x-upload-session-token')).toBe('upls_auth');
    expect(server.calls[0]!.redirect).toBe('error');
  });

  it('sends the token only to the exact part endpoint the upload names', async () => {
    const server = createFakeServer((n) => `/upload/sess_1/parts/${n}`);
    const http = createHttpClient({ baseUrl: BASE, fetch: server.fetch });
    await http.uploadPartToSignedUrl('/upload/sess_1/parts/1', {}, new Blob(['abc']), 'upls_1', undefined, { uploadSessionId: 'sess_1', partNumber: 1 });
    await http
      .uploadPartToSignedUrl('/upload/sess_1/parts/2', {}, new Blob(['abc']), 'upls_1', undefined, { uploadSessionId: 'sess_1', partNumber: 1 })
      .catch(() => undefined);
    expect(server.calls[0]!.headers.get('x-upload-session-token')).toBe('upls_1');
    expect(server.calls[1]!.headers.get('x-upload-session-token')).toBeNull();
  });

  it('keeps the session token off a presigned URL served under the FileFn origin and prefix', async () => {
    const server = createFakeServer(() => `${BASE}/bucket/object?X-Amz-Signature=test-signature`);
    const http = createHttpClient({ baseUrl: BASE, fetch: server.fetch });
    await http.uploadPartToSignedUrl(`${BASE}/bucket/object?X-Amz-Signature=test-signature`, {}, new Blob(['abc']), 'upls_1').catch(() => undefined);
    await http.uploadPartToSignedUrl(`${BASE}/upload/sess_1/parts/1?X-Amz-Signature=test-signature`, {}, new Blob(['abc']), 'upls_1').catch(() => undefined);
    // An absolute, queryless URL on a FileFn-shaped path (storage signing through headers).
    await http.uploadPartToSignedUrl(`${BASE}/upload/sess_1/parts/1`, { authorization: 'test-storage-signature' }, new Blob(['abc']), 'upls_1').catch(() => undefined);
    expect(server.calls).toHaveLength(3);
    for (const call of server.calls) {
      expect(call.headers.get('x-upload-session-token')).toBeNull();
    }
  });

  it('lets request headers replace auth headers of any case on API requests', async () => {
    const server = createFakeServer((n) => `/upload/sess_1/parts/${n}`);
    const http = createHttpClient({
      baseUrl: BASE,
      fetch: server.fetch,
      getAuthHeaders: () => ({
        'CONTENT-TYPE': 'text/x-auth',
        'X-Upload-Session-Token': 'stale',
        'x-csrf-token': 'csrf-1',
      }),
    });

    await http.signPart('sess_1', 1, 5, 'upls_1');

    const init = vi.mocked(server.fetch).mock.calls[0][1]!;
    expect(init.headers).toEqual({
      'x-csrf-token': 'csrf-1',
      'Content-Type': 'application/json',
      'x-upload-session-token': 'upls_1',
    });
  });

  it('lets signed part headers and the session token replace auth headers of any case on proxy uploads', async () => {
    const server = createFakeServer((n) => `/upload/sess_1/parts/${n}`);
    const http = createHttpClient({
      baseUrl: BASE,
      fetch: server.fetch,
      getAuthHeaders: () => ({
        'Content-Type': 'application/json',
        'X-UPLOAD-SESSION-TOKEN': 'stale',
        'x-csrf-token': 'csrf-1',
      }),
    });

    await http.uploadPartToSignedUrl(
      '/upload/sess_1/parts/1',
      { 'content-type': 'text/plain' },
      tenBytes(),
      'upls_1',
    );

    const init = vi.mocked(server.fetch).mock.calls[0][1]!;
    expect(init.headers).toEqual({
      'x-csrf-token': 'csrf-1',
      'content-type': 'text/plain',
      'x-upload-session-token': 'upls_1',
    });
  });

  it('aborts an upload through the injected fetch with auth headers and credentials', async () => {
    const fetchImpl = vi.fn(async () => envelope({ status: 'aborted' }));
    const http = createHttpClient({
      baseUrl: BASE,
      fetch: fetchImpl as unknown as typeof fetch,
      credentials: 'include',
      getAuthHeaders: () => ({ 'x-csrf-token': 'csrf-1' }),
    });

    await http.abortUpload('sess_1', 'upls_1');

    expect(globalFetch).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledWith(`${BASE}/upload/sess_1/abort`, expect.objectContaining({
      method: 'POST',
      credentials: 'include',
      headers: { 'x-csrf-token': 'csrf-1', 'x-upload-session-token': 'upls_1' },
    }));
  });

  it.each([
    ['/upload/sess_1/parts/1', true],
    ['/api/files/upload/sess_1/parts/1', true],
    [PRESIGNED, false],
  ])('matches part URL %s against a relative baseUrl without a page location (%s)', (url, toFileFn) =>
    expectPartUploadTransport({ baseUrl: '/api/files', url, toFileFn }));

  it.each([
    ['/', '/upload/sess_1/parts/1', true],
    ['', '/upload/sess_1/parts/1', true],
    ['/', 'https://app.example/upload/sess_1/parts/1', true],
    ['/', '//other.example/upload/sess_1/parts/1', false],
    ['', '//other.example/upload/sess_1/parts/1', false],
    ['', '/\\other.example/upload/sess_1/parts/1', false],
    ['/', 'https://other.example/upload/sess_1/parts/1', false],
  ])('treats a root baseUrl %j as the page origin for part URL %s on a non-root page (%s)', (baseUrl, url, toFileFn) =>
    expectPartUploadTransport({ baseUrl, url, toFileFn, href: 'https://app.example/dashboard', sessionToken: 'upls_1' }));

  it.each([
    ['', '/upload/sess_1/parts/1', true],
    ['', '//other.example/upload/sess_1/parts/1', false],
    ['', '/\\other.example/upload/sess_1/parts/1', false],
  ])('never treats a protocol-relative URL as FileFn without a page location (baseUrl %j, %s, %s)', (baseUrl, url, toFileFn) =>
    expectPartUploadTransport({ baseUrl, url, toFileFn }));

  it.each([
    [undefined, '/../storage/part', false],
    [undefined, '/%2e%2e/storage/part', false],
    [undefined, '/.%2E/storage/part', false],
    [undefined, '/upload/../../storage/part', false],
    [undefined, '/upload/sess_1/../sess_1/parts/1', true],
    ['https://app.example/dashboard', '/../storage/part', false],
    ['https://app.example/dashboard', '/%2e%2e/storage/part', false],
    ['https://app.example/dashboard', '/upload/sess_1/parts/1', true],
  ])('normalizes dot segments before matching a part URL under baseUrl /api/files (location %s, %s, %s)', (href, url, toFileFn) =>
    expectPartUploadTransport({ baseUrl: '/api/files', url, toFileFn, href }));

  it.each([
    [BASE, undefined, '//bucket.example/obj'],
    [BASE, 'https://app.example/dashboard', '//bucket.example/obj'],
    [BASE, undefined, '/\\bucket.example/obj'],
    ['/api/files', undefined, '//bucket.example/obj'],
    ['/api/files', 'https://app.example/dashboard', '//bucket.example/obj'],
    ['/api/files', 'https://app.example/dashboard', '/\\bucket.example/obj'],
  ])('sends a protocol-relative part URL to its own host under baseUrl %s (location %s, %s)', (baseUrl, href, url) =>
    expectPartUploadTransport({ baseUrl, url, toFileFn: false, href, expectedUrl: url }));

  it.each([
    ['/upload/sess_1/parts/1', true, 'https://api.example/api/files/upload/sess_1/parts/1'],
    ['https://api.example/api/files/upload/sess_1/parts/1', true, 'https://api.example/api/files/upload/sess_1/parts/1'],
    ['https://app.example/api/files/upload/sess_1/parts/1', false, 'https://app.example/api/files/upload/sess_1/parts/1'],
    ['/../storage/part', false, 'https://api.example/api/storage/part'],
    ['//bucket.example/obj', false, 'https://bucket.example/obj'],
    [PRESIGNED, false, PRESIGNED],
  ])('classifies and dispatches part URL %s against the document base URL, not the location (%s)', (url, toFileFn, expectedUrl) =>
    expectPartUploadTransport({
      baseUrl: '/api/files',
      url,
      toFileFn,
      href: 'https://app.example/dashboard',
      baseURI: 'https://api.example/elsewhere/',
      expectedUrl,
    }));

  it('defaults to the global fetch, resolved per request, and same-origin credentials', async () => {
    const client = createFileFnClient({ baseUrl: BASE });
    const lateFetch = vi.fn(async () => envelope({ fileId: 'file_00000001' }));
    vi.stubGlobal('fetch', lateFetch);

    await client.getFile('file_00000001');

    expect(lateFetch).toHaveBeenCalledTimes(1);
    expect(lateFetch.mock.calls[0]).toEqual([
      `${BASE}/file_00000001`,
      expect.objectContaining({ method: 'GET', credentials: 'same-origin' }),
    ]);
  });

  it('re-reads auth headers on each retry attempt', async () => {
    const tokens: string[] = [];
    let attempt = 0;
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      tokens.push(new Headers(init?.headers).get('x-csrf-token')!);
      return ++attempt === 1 ? new Response('busy', { status: 503 }) : envelope({ fileId: 'file_00000001' });
    });
    let csrf = 0;
    const client = createFileFnClient({
      baseUrl: BASE,
      fetch: fetchImpl as unknown as typeof fetch,
      getAuthHeaders: async () => ({ 'x-csrf-token': `csrf-${++csrf}` }),
      retryOptions: { maxRetries: 1, baseDelayMs: 1, maxDelayMs: 1 },
    });

    await expect(client.getFile('file_00000001')).resolves.toEqual({ fileId: 'file_00000001' });
    expect(tokens).toEqual(['csrf-1', 'csrf-2']);
  });

  it('calls the injected fetch without binding it to the config object', async () => {
    const receivers: unknown[] = [];
    const config: FileFnClientConfig = {
      baseUrl: BASE,
      fetch: function (this: unknown) {
        receivers.push(this);
        return Promise.resolve(envelope({ fileId: 'file_00000001' }));
      } as typeof fetch,
    };

    await createFileFnClient(config).getFile('file_00000001');

    expect(receivers).toEqual([undefined]);
  });

  it('rejects a fetch that is not a function and an unknown credentials mode', () => {
    expect(() =>
      createFileFnClient({ baseUrl: BASE, fetch: 'nope' as unknown as typeof fetch }),
    ).toThrow(TypeError);
    expect(() =>
      createFileFnClient({ baseUrl: BASE, credentials: 'cookies' as RequestCredentials }),
    ).toThrow(TypeError);
  });
});
