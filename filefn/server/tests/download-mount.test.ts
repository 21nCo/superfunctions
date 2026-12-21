import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { createLocalStorageAdapter } from '@superfunctions/storage-local';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FileFnError,
  createDownloadMount,
  createFileFn,
  forbidden,
  notFound,
  type DownloadMountDescriptor,
  type DownloadMountDiagnostic,
  type DownloadMountFiles,
} from '../src/index.js';

type Ctx = { principalId: string; tenantId?: string; roles?: string[] };

// Inert fixtures: a PNG signature, and HTML and SVG that would run script if a
// browser rendered them on the app's origin.
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const HTML_BYTES = new TextEncoder().encode('<p>inert html fixture</p><script>window.fixtureRan = true</script>');
const SVG_BYTES = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>window.fixtureRan = true</script></svg>',
);

const FIXTURES: Record<string, { contentType: string; fileName: string; bytes: Uint8Array }> = {
  'file-png': { contentType: 'image/png', fileName: 'fixture.png', bytes: PNG_BYTES },
  'file-html': { contentType: 'text/html', fileName: 'fixture.html', bytes: HTML_BYTES },
  'file-svg': { contentType: 'image/svg+xml', fileName: 'fixture.svg', bytes: SVG_BYTES },
};

// Obviously fake credential values, so the redaction checks can look for them.
const FAKE_USER = 'test-storage-user';
const FAKE_PASS = 'test-storage-pass';
const FAKE_PATH_SECRET = 'test-secret-path-segment';
const FAKE_SIGNATURE = 'test-signature-value';
const SIGNED_URL = `https://storage.example.test/bucket/object?X-Amz-Signature=${FAKE_SIGNATURE}`;
const USERINFO_URL = `https://${FAKE_USER}:${FAKE_PASS}@storage.example.test/${FAKE_PATH_SECRET}/object?X-Amz-Signature=${FAKE_SIGNATURE}`;
const FAKE_BEARER = 'test-bearer-token';
const FAKE_QUERY_TOKEN = 'test-query-token';

const ALL_FAKE_SECRETS = [FAKE_USER, FAKE_PASS, FAKE_PATH_SECRET, FAKE_SIGNATURE, FAKE_BEARER, FAKE_QUERY_TOKEN];

const OWNER: Ctx = { principalId: 'owner', tenantId: 'tenant-1' };
const STRANGER: Ctx = { principalId: 'stranger', tenantId: 'tenant-2' };

function fakeFiles(
  sign: (fileId: string, options?: { disposition: 'inline' | 'attachment' }) => Promise<DownloadMountDescriptor> = async () => ({
    url: SIGNED_URL,
    source: 'signed',
  }),
  config: { missingVersions?: Set<string>; omitGetVersion?: boolean } = {},
) {
  const authorise = (fileId: string, ctx: Ctx) => {
    if (!FIXTURES[fileId]) throw forbidden();
    if (ctx.principalId !== OWNER.principalId) throw forbidden();
    return FIXTURES[fileId];
  };
  const checkVersion = (fileId: string, versionId: string) => {
    if (config.missingVersions?.has(`${fileId}:${versionId}`)) {
      throw notFound('Version');
    }
    return { fileId, versionId };
  };
  const getFile = vi.fn(async (fileId: string, ctx: Ctx, versionId?: string) => {
    const fixture = authorise(fileId, ctx);
    if (versionId) checkVersion(fileId, versionId);
    return { ...fixture, currentVersionId: 'ver-1' };
  });
  const getVersion = vi.fn(async (fileId: string, versionId: string, ctx: Ctx) => {
    authorise(fileId, ctx);
    return checkVersion(fileId, versionId);
  });
  const files = {
    getFile,
    ...(config.omitGetVersion ? {} : { getVersion }),
    getDownloadUrl: vi.fn(
      async (fileId: string, _versionId: string | undefined, ctx: Ctx, options?: { disposition: 'inline' | 'attachment' }) => {
        authorise(fileId, ctx);
        return sign(fileId, options);
      },
    ),
    getDownloadStream: vi.fn(async (fileId: string, _versionId: string | undefined, ctx: Ctx) => {
      const fixture = authorise(fileId, ctx);
      return {
        stream: new Blob([fixture.bytes as BlobPart]).stream(),
        contentType: fixture.contentType,
        size: fixture.bytes.byteLength,
        fileName: fixture.fileName,
      };
    }),
  } satisfies DownloadMountFiles<Ctx>;
  return files;
}

function mountWith(
  files: DownloadMountFiles<Ctx>,
  options: {
    signerGuaranteesSafeHeaders?: boolean;
    signerEnforcesAttachment?: boolean;
    proxyUrl?: (fileId: string, versionId: string | undefined, disposition: 'inline' | 'attachment') => string;
  } = {},
) {
  const diagnostics: DownloadMountDiagnostic[] = [];
  const mount = createDownloadMount<Ctx>({
    files,
    proxyUrl:
      options.proxyUrl ??
      ((fileId, versionId, disposition) =>
        `/app/files/${fileId}${versionId ? `/versions/${versionId}` : ''}/raw?disposition=${disposition}`),
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    signerGuaranteesSafeHeaders: options.signerGuaranteesSafeHeaders,
    signerEnforcesAttachment: options.signerEnforcesAttachment,
  });
  return { mount, diagnostics };
}

function expectNoSecrets(text: string) {
  for (const secret of ALL_FAKE_SECRETS) {
    expect(text).not.toContain(secret);
  }
}

describe('download mount descriptors', () => {
  it.each([
    { fileId: 'file-png', disposition: undefined, expected: 'attachment' },
    { fileId: 'file-png', disposition: 'attachment' as const, expected: 'attachment' },
    { fileId: 'file-png', disposition: 'inline' as const, expected: 'inline' },
    { fileId: 'file-html', disposition: undefined, expected: 'attachment' },
    { fileId: 'file-html', disposition: 'inline' as const, expected: 'inline' },
    { fileId: 'file-svg', disposition: undefined, expected: 'attachment' },
    { fileId: 'file-svg', disposition: 'inline' as const, expected: 'inline' },
  ])(
    'falls back to the proxy for $fileId ($disposition) when signer safety is unverified',
    async ({ fileId, disposition, expected }) => {
      const files = fakeFiles();
      const { mount, diagnostics } = mountWith(files);
      const response = await mount.describe({ fileId, ctx: OWNER, disposition, requestId: 'req-1' });

      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('private, no-cache');
      expect(await response.json()).toEqual({
        ok: true,
        data: { url: `/app/files/${fileId}/raw?disposition=${expected}` },
        requestId: 'req-1',
      });
      expect(files.getDownloadUrl).not.toHaveBeenCalled();
      expect(files.getFile).toHaveBeenCalledWith(fileId, OWNER);
      expect(files.getVersion).toHaveBeenCalledWith(fileId, 'ver-1', OWNER);
      expect(diagnostics).toEqual([
        {
          operation: 'describe',
          outcome: 'proxy',
          reason: 'signer-headers-unverified',
          fileId,
          versionId: undefined,
          requestId: 'req-1',
        },
      ]);
    },
  );

  it.each([
    { fileId: 'file-png', disposition: undefined },
    { fileId: 'file-png', disposition: 'attachment' as const },
    { fileId: 'file-html', disposition: undefined },
    { fileId: 'file-svg', disposition: 'attachment' as const },
  ])(
    'routes $fileId ($disposition) to proxy when signerGuaranteesSafeHeaders is true but signerEnforcesAttachment is false',
    async ({ fileId, disposition }) => {
      const files = fakeFiles();
      const { mount, diagnostics } = mountWith(files, { signerGuaranteesSafeHeaders: true });
      const response = await mount.describe({ fileId, ctx: OWNER, disposition, requestId: 'req-att' });

      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('private, no-cache');
      expect(await response.json()).toEqual({
        ok: true,
        data: { url: `/app/files/${fileId}/raw?disposition=attachment` },
        requestId: 'req-att',
      });
      expect(files.getDownloadUrl).not.toHaveBeenCalled();
      expect(diagnostics[0]).toMatchObject({ outcome: 'proxy', reason: 'signer-attachment-unverified' });
    },
  );

  it('ignores signerEnforcesAttachment when signerGuaranteesSafeHeaders is false', async () => {
    const files = fakeFiles();
    const { mount, diagnostics } = mountWith(files, {
      signerGuaranteesSafeHeaders: false,
      signerEnforcesAttachment: true,
    });
    const response = await mount.describe({ fileId: 'file-png', ctx: OWNER, disposition: 'attachment' });

    expect(response.status).toBe(200);
    expect(files.getDownloadUrl).not.toHaveBeenCalled();
    expect(diagnostics[0]).toMatchObject({ outcome: 'proxy', reason: 'signer-headers-unverified' });
  });

  it.each([
    {
      label: 'inline signed URL when host vouches for safe headers only',
      descriptor: { url: SIGNED_URL } as DownloadMountDescriptor,
      expectedData: { url: SIGNED_URL },
      disposition: 'inline' as const,
      enforcesAttachment: false,
    },
    {
      label: 'absolute signed attachment URL when signer enforces attachment',
      descriptor: { url: SIGNED_URL } as DownloadMountDescriptor,
      expectedData: { url: SIGNED_URL },
      disposition: 'attachment' as const,
      enforcesAttachment: true,
    },
    {
      label: 'descriptor carrying request headers',
      descriptor: { url: '/storage/object', headers: { 'x-storage-auth': 'test-header-credential' } } as DownloadMountDescriptor,
      expectedData: { url: '/storage/object', headers: { 'x-storage-auth': 'test-header-credential' } },
      disposition: 'attachment' as const,
      enforcesAttachment: true,
    },
    {
      label: 'root-relative signed URL without headers',
      descriptor: { url: `/signed/object?sig=${FAKE_SIGNATURE}` } as DownloadMountDescriptor,
      expectedData: { url: `/signed/object?sig=${FAKE_SIGNATURE}` },
      disposition: 'inline' as const,
      enforcesAttachment: false,
    },
    {
      label: 'signer URL under /proxy/ with query signature',
      descriptor: { url: `/proxy/files/file-png/download?sig=${FAKE_SIGNATURE}` } as DownloadMountDescriptor,
      expectedData: { url: `/proxy/files/file-png/download?sig=${FAKE_SIGNATURE}` },
      disposition: 'inline' as const,
      enforcesAttachment: false,
    },
    {
      label: 'signer URL under /proxy/ with auth headers',
      descriptor: { url: '/proxy/files/file-png/download', headers: { 'x-storage-auth': 'test-header-credential' } } as DownloadMountDescriptor,
      expectedData: { url: '/proxy/files/file-png/download', headers: { 'x-storage-auth': 'test-header-credential' } },
      disposition: 'inline' as const,
      enforcesAttachment: false,
    },
    {
      label: 'custom signed URL matching built-in fallback path with explicit source',
      descriptor: { url: '/proxy/files/file-png/download', source: 'signed' } as DownloadMountDescriptor,
      expectedData: { url: '/proxy/files/file-png/download' },
      disposition: 'inline' as const,
      enforcesAttachment: false,
    },
    {
      label: 'FileService signed URL matching fallback path with own undefined headers key',
      descriptor: { url: '/proxy/files/file-png/download', headers: undefined } as DownloadMountDescriptor,
      expectedData: { url: '/proxy/files/file-png/download' },
      disposition: 'inline' as const,
      enforcesAttachment: false,
    },
  ])(
    'preserves $label and marks it no-store',
    async ({ descriptor, expectedData, disposition, enforcesAttachment }) => {
      const files = fakeFiles(async () => descriptor);
      const { mount, diagnostics } = mountWith(files, {
        signerGuaranteesSafeHeaders: true,
        signerEnforcesAttachment: enforcesAttachment,
      });
      const response = await mount.describe({ fileId: 'file-png', ctx: OWNER, disposition, requestId: 'req-2' });

      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(await response.json()).toEqual({ ok: true, data: expectedData, requestId: 'req-2' });
      expect(files.getDownloadUrl).toHaveBeenCalledWith('file-png', undefined, OWNER, { disposition });
      expect(diagnostics).toEqual([
        { operation: 'describe', outcome: 'signed', reason: undefined, fileId: 'file-png', versionId: undefined, requestId: 'req-2' },
      ]);
    },
  );

  it.each([
    {
      label: "FileFn's unsigned proxy fallback path",
      descriptor: { url: '/proxy/files/file-svg/versions/v2/download' } as DownloadMountDescriptor,
      versionId: 'v2' as string | undefined,
      expectedUrl: '/app/files/file-svg/versions/v2/raw?disposition=inline',
    },
    {
      label: 'explicit source: proxy descriptor regardless of URL shape',
      descriptor: { url: 'https://storage.example.test/unsigned', source: 'proxy' } as DownloadMountDescriptor,
      versionId: undefined,
      expectedUrl: '/app/files/file-svg/raw?disposition=inline',
    },
  ])("points $label at the host's proxy route", async ({ descriptor, versionId, expectedUrl }) => {
    const { mount, diagnostics } = mountWith(
      fakeFiles(async () => descriptor),
      { signerGuaranteesSafeHeaders: true },
    );
    const response = await mount.describe({ fileId: 'file-svg', versionId, ctx: OWNER, disposition: 'inline' });

    expect(response.headers.get('Cache-Control')).toBe('private, no-cache');
    expect((await response.json()).data).toEqual({ url: expectedUrl });
    expect(diagnostics[0]).toMatchObject({ outcome: 'proxy', reason: 'storage-cannot-sign' });
  });

  it.each([
    { label: 'missing current version via getVersion', omitGetVersion: false, versionId: undefined },
    { label: 'missing current version via getFile fallback', omitGetVersion: true, versionId: undefined },
    { label: 'missing explicit version', omitGetVersion: false, versionId: 'ver-missing' },
  ])('returns 404 in unsigned describe when $label is absent', async ({ omitGetVersion, versionId }) => {
    const files = fakeFiles(undefined, {
      missingVersions: new Set(['file-png:ver-1', 'file-png:ver-missing']),
      omitGetVersion,
    });
    const { mount } = mountWith(files);
    const response = await mount.describe({ fileId: 'file-png', versionId, ctx: OWNER });

    expect(response.status).toBe(404);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({
      ok: false,
      error: { code: 'FILEFN_NOT_FOUND', message: 'Resource not found' },
    });
    expect(files.getDownloadUrl).not.toHaveBeenCalled();
  });

  it('returns 404 in unsigned describe when getFile reports an empty currentVersionId', async () => {
    const files = fakeFiles();
    files.getFile.mockResolvedValueOnce({ ...FIXTURES['file-png'], currentVersionId: '' });
    const { mount } = mountWith(files);
    const response = await mount.describe({ fileId: 'file-png', ctx: OWNER });

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ ok: false, error: { code: 'FILEFN_NOT_FOUND' } });
    expect(files.getDownloadUrl).not.toHaveBeenCalled();
  });

  it('classifies an absolute host proxyUrl as proxy with private, no-cache', async () => {
    const { mount, diagnostics } = mountWith(fakeFiles(), {
      proxyUrl: (fileId, _versionId, disposition) => `https://app.example.test/files/${fileId}/raw?disposition=${disposition}`,
    });
    const response = await mount.describe({ fileId: 'file-png', ctx: OWNER, disposition: 'inline' });

    expect(response.headers.get('Cache-Control')).toBe('private, no-cache');
    expect((await response.json()).data).toEqual({ url: 'https://app.example.test/files/file-png/raw?disposition=inline' });
    expect(diagnostics[0]).toMatchObject({ outcome: 'proxy', reason: 'signer-headers-unverified' });
  });

  it('authorises the proxy fallback and keeps concurrent callers apart', async () => {
    const { mount } = mountWith(fakeFiles());
    const [allowed, denied] = await Promise.all([
      mount.describe({ fileId: 'file-png', ctx: OWNER, disposition: 'inline' }),
      mount.describe({ fileId: 'file-png', ctx: STRANGER, disposition: 'inline' }),
    ]);

    expect(allowed.status).toBe(200);
    expect(denied.status).toBe(403);
    const body = await denied.text();
    expect(body).not.toContain('/raw');
    expect(JSON.parse(body)).toMatchObject({ ok: false, error: { code: 'FILEFN_FORBIDDEN', message: 'Access denied' } });
  });
});

describe('download mount proxy', () => {
  it.each([
    { fileId: 'file-png', disposition: 'inline' as const, type: 'image/png', served: 'inline' },
    { fileId: 'file-png', disposition: undefined, type: 'image/png', served: 'attachment' },
    { fileId: 'file-png', disposition: 'attachment' as const, type: 'image/png', served: 'attachment' },
    { fileId: 'file-html', disposition: 'inline' as const, type: 'application/octet-stream', served: 'attachment' },
    { fileId: 'file-html', disposition: undefined, type: 'application/octet-stream', served: 'attachment' },
    { fileId: 'file-svg', disposition: 'inline' as const, type: 'application/octet-stream', served: 'attachment' },
    { fileId: 'file-svg', disposition: undefined, type: 'application/octet-stream', served: 'attachment' },
  ])('serves $fileId asked as $disposition as $served $type', async ({ fileId, disposition, type, served }) => {
    const { mount } = mountWith(fakeFiles());
    const response = await mount.proxy({ fileId, ctx: OWNER, disposition });
    const fixture = FIXTURES[fileId];

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe(type);
    expect(response.headers.get('Content-Disposition')).toBe(`${served}; filename="${fixture.fileName}"; filename*=UTF-8''${fixture.fileName}`);
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(response.headers.get('Content-Security-Policy')).toMatch(/^sandbox; default-src 'none'/);
    expect(response.headers.get('Cache-Control')).toBe('private, no-cache');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(fixture.bytes);
  });
});

describe('download mount failures', () => {
  const leakyError = () =>
    new Error(`GET ${USERINFO_URL} failed: Authorization: Bearer ${FAKE_BEARER}; see /internal/object?token=${FAKE_QUERY_TOKEN}`);

  it.each([
    ['describe', (mount: ReturnType<typeof mountWith>['mount']) => mount.describe({ fileId: 'file-png', ctx: OWNER, requestId: 'req-9' })],
    ['proxy', (mount: ReturnType<typeof mountWith>['mount']) => mount.proxy({ fileId: 'file-png', ctx: OWNER, requestId: 'req-9' })],
  ])('answers a storage failure in %s with a generic error and controlled diagnostic', async (operation, call) => {
    const files = fakeFiles(async () => {
      throw leakyError();
    });
    files.getFile.mockRejectedValueOnce(leakyError());
    files.getDownloadStream.mockRejectedValueOnce(leakyError());
    const { mount, diagnostics } = mountWith(files, {
      signerGuaranteesSafeHeaders: true,
      signerEnforcesAttachment: true,
    });
    const response = await call(mount);
    const body = await response.text();

    expect(response.status).toBe(500);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(JSON.parse(body)).toEqual({
      ok: false,
      error: { code: 'FILEFN_DOWNLOAD_UNAVAILABLE', message: 'The download is unavailable' },
      requestId: 'req-9',
    });
    const reported = JSON.stringify(diagnostics);
    expectNoSecrets(body);
    expectNoSecrets(reported);
    expect(diagnostics).toEqual([
      {
        operation,
        outcome: 'error',
        fileId: 'file-png',
        versionId: undefined,
        requestId: 'req-9',
        status: 500,
        code: 'FILEFN_DOWNLOAD_UNAVAILABLE',
        message: 'The download is unavailable',
      },
    ]);
  });

  it('keeps a FileFn error code and status with controlled text and no credential details', async () => {
    const files = fakeFiles();
    files.getDownloadUrl.mockRejectedValueOnce(
      new FileFnError('FILEFN_FORBIDDEN', `denied for ${USERINFO_URL}`, 403, {
        signedUrl: USERINFO_URL,
        reason: `denied for ${USERINFO_URL} Bearer ${FAKE_BEARER}`,
      }),
    );
    const { mount, diagnostics } = mountWith(files, {
      signerGuaranteesSafeHeaders: true,
      signerEnforcesAttachment: true,
    });
    const response = await mount.describe({ fileId: 'file-png', ctx: OWNER });
    const body = await response.text();

    expect(response.status).toBe(403);
    expect(JSON.parse(body)).toEqual({
      ok: false,
      error: { code: 'FILEFN_FORBIDDEN', message: 'Access denied' },
    });
    expectNoSecrets(body);
    expectNoSecrets(JSON.stringify(diagnostics));
    expect(diagnostics[0]).toMatchObject({ status: 403, code: 'FILEFN_FORBIDDEN', message: 'Access denied' });
  });

  it('recognises a cross-bundle FileFnError shape with a known code', async () => {
    const files = fakeFiles();
    const foreignError = Object.assign(new Error(`missing ${USERINFO_URL}`), {
      name: 'FileFnError',
      code: 'FILEFN_NOT_FOUND',
      status: 404,
    });
    files.getFile.mockRejectedValueOnce(foreignError);
    const { mount, diagnostics } = mountWith(files);
    const response = await mount.describe({ fileId: 'file-png', ctx: OWNER });
    const body = await response.text();

    expect(response.status).toBe(404);
    expect(JSON.parse(body)).toEqual({ ok: false, error: { code: 'FILEFN_NOT_FOUND', message: 'Resource not found' } });
    expectNoSecrets(body);
    expectNoSecrets(JSON.stringify(diagnostics));
  });

  it('terminates a proxied stream cleanly on mid-stream storage error without leaking credentials', async () => {
    const files = fakeFiles();
    let reads = 0;
    files.getDownloadStream.mockResolvedValueOnce({
      stream: new ReadableStream({
        pull(controller) {
          reads += 1;
          if (reads === 1) {
            controller.enqueue(PNG_BYTES.slice(0, 4));
            return;
          }
          controller.error(leakyError());
        },
      }),
      contentType: 'image/png',
      size: PNG_BYTES.byteLength,
      fileName: 'fixture.png',
    });
    const { mount, diagnostics } = mountWith(files);
    const response = await mount.proxy({ fileId: 'file-png', ctx: OWNER, requestId: 'req-stream' });

    expect(response.status).toBe(200);
    let caught: unknown;
    try {
      await response.arrayBuffer();
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(FileFnError);
    expect((caught as FileFnError).code).toBe('FILEFN_DOWNLOAD_UNAVAILABLE');
    expect((caught as FileFnError).message).toBe('The download is unavailable');
    expectNoSecrets(String(caught));
    expectNoSecrets(JSON.stringify(diagnostics));
    expect(diagnostics).toEqual([
      { operation: 'proxy', outcome: 'proxy', fileId: 'file-png', versionId: undefined, requestId: 'req-stream' },
      {
        operation: 'proxy',
        outcome: 'error',
        reason: 'stream-error',
        fileId: 'file-png',
        versionId: undefined,
        requestId: 'req-stream',
        status: 500,
        code: 'FILEFN_DOWNLOAD_UNAVAILABLE',
        message: 'The download is unavailable',
      },
    ]);
  });

  it('forwards body cancellation to the upstream stream without emitting an error diagnostic', async () => {
    const files = fakeFiles();
    const onCancel = vi.fn();
    files.getDownloadStream.mockResolvedValueOnce({
      stream: new ReadableStream({
        pull(controller) {
          controller.enqueue(PNG_BYTES.slice(0, 4));
        },
        cancel: onCancel,
      }),
      contentType: 'image/png',
      size: PNG_BYTES.byteLength,
      fileName: 'fixture.png',
    });
    const { mount, diagnostics } = mountWith(files);
    const response = await mount.proxy({ fileId: 'file-png', ctx: OWNER });
    await response.body?.cancel('client-gone');

    expect(onCancel).toHaveBeenCalledWith('client-gone');
    expect(diagnostics).toEqual([
      { operation: 'proxy', outcome: 'proxy', fileId: 'file-png', versionId: undefined, requestId: undefined },
    ]);
  });

  it('cancels an opened storage stream if setup fails before returning a response', async () => {
    const files = fakeFiles();
    const cancel = vi.fn(async () => {});
    files.getDownloadStream.mockResolvedValueOnce({
      stream: {
        getReader() {
          throw leakyError();
        },
        cancel,
      } as unknown as ReadableStream,
      contentType: 'image/png',
      size: PNG_BYTES.byteLength,
      fileName: 'fixture.png',
    });
    const { mount, diagnostics } = mountWith(files);
    const response = await mount.proxy({ fileId: 'file-png', ctx: OWNER });
    const body = await response.text();

    expect(response.status).toBe(500);
    expect(cancel).toHaveBeenCalledTimes(1);
    expectNoSecrets(body);
    expectNoSecrets(JSON.stringify(diagnostics));
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({ operation: 'proxy', outcome: 'error', status: 500 });
  });

  it('isolates synchronous throws and async rejections from the diagnostics sink', async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', listener);
    try {
      const syncThrowMount = createDownloadMount<Ctx>({
        files: fakeFiles(),
        proxyUrl: (fileId) => `/raw/${fileId}`,
        onDiagnostic: () => {
          throw new Error('sink down');
        },
      });
      const asyncRejectMount = createDownloadMount<Ctx>({
        files: fakeFiles(),
        proxyUrl: (fileId) => `/raw/${fileId}`,
        onDiagnostic: async () => {
          throw new Error('async sink down');
        },
      });

      expect((await syncThrowMount.describe({ fileId: 'file-png', ctx: OWNER })).status).toBe(200);
      expect((await syncThrowMount.proxy({ fileId: 'file-html', ctx: OWNER })).status).toBe(200);
      expect((await asyncRejectMount.describe({ fileId: 'file-png', ctx: OWNER })).status).toBe(200);
      expect((await asyncRejectMount.proxy({ fileId: 'file-html', ctx: OWNER })).status).toBe(200);

      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', listener);
    }
  });
});

describe('download mount over FileFn services', () => {
  let rootDir: string | undefined;

  afterEach(async () => {
    if (rootDir) await rm(rootDir, { recursive: true, force: true });
    rootDir = undefined;
  });

  async function uploadFixtureToLocalFileFn(fixture: { fileName: string; contentType: string; bytes: Uint8Array }) {
    rootDir = await mkdtemp(join(tmpdir(), 'filefn-download-mount-'));
    const database = memoryAdapter();
    const fileFn = createFileFn({
      database,
      storage: createLocalStorageAdapter({ rootDir }),
      namespace: 'download_mount_test',
      policies: [{ name: 'shared', visibility: 'shared' }],
      auth: { resolveSession: async () => null },
    });
    const body = Buffer.from(fixture.bytes);
    const session = await fileFn.createUploadSession(
      { policy: 'shared', fileName: fixture.fileName, size: body.length, mimeType: fixture.contentType },
      OWNER,
    );
    const part = await fileFn.services.uploads.uploadPartBytes(session.uploadSessionId, 1, body, body.length, OWNER);
    await fileFn.completeUploadPart({ uploadSessionId: session.uploadSessionId, partNumber: 1, etag: part.etag, size: part.size }, OWNER);
    const file = await fileFn.completeUploadSession({ uploadSessionId: session.uploadSessionId }, OWNER);
    return { database, fileFn, file };
  }

  it('proxies a tenant-shared HTML file from local storage as an attachment', async () => {
    const { fileFn, file } = await uploadFixtureToLocalFileFn(FIXTURES['file-html']);

    const sameTenantPeer: Ctx = { principalId: 'peer', tenantId: 'tenant-1' };
    const { mount, diagnostics } = mountWith(fileFn.services.files, { signerGuaranteesSafeHeaders: true });

    // Local storage cannot sign, so FileFn's unsigned fallback points at the host's proxy.
    const descriptor = await mount.describe({ fileId: file.fileId, ctx: sameTenantPeer, disposition: 'inline' });
    expect(descriptor.status).toBe(200);
    expect(descriptor.headers.get('Cache-Control')).toBe('private, no-cache');
    expect((await descriptor.json()).data).toEqual({ url: `/app/files/${file.fileId}/raw?disposition=inline` });
    expect(diagnostics[0]).toMatchObject({ outcome: 'proxy', reason: 'storage-cannot-sign' });

    const response = await mount.proxy({ fileId: file.fileId, ctx: sameTenantPeer, disposition: 'inline' });
    expect(response.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(response.headers.get('Content-Disposition')).toMatch(/^attachment;/);
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(HTML_BYTES);

    // Caller in another tenant is denied.
    expect((await mount.proxy({ fileId: file.fileId, ctx: STRANGER })).status).toBe(403);
  });

  it('returns 404 in unsigned describe when FileFn version rows are already removed (partial delete)', async () => {
    const { database, fileFn, file } = await uploadFixtureToLocalFileFn(FIXTURES['file-png']);

    // Simulate the mid-delete window where fileVersions are deleted before the files row.
    await database.deleteMany({
      model: 'fileVersions',
      where: [{ field: 'fileId', operator: 'eq', value: file.fileId }],
      namespace: 'download_mount_test',
    });

    const unverifiedMount = mountWith(fileFn.services.files).mount;
    const attachmentFallbackMount = mountWith(fileFn.services.files, { signerGuaranteesSafeHeaders: true }).mount;

    expect((await unverifiedMount.describe({ fileId: file.fileId, ctx: OWNER })).status).toBe(404);
    expect((await attachmentFallbackMount.describe({ fileId: file.fileId, ctx: OWNER })).status).toBe(404);
    expect((await unverifiedMount.proxy({ fileId: file.fileId, ctx: OWNER })).status).toBe(404);
  });
});
