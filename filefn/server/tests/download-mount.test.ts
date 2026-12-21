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
  type DownloadDescriptor,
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

function fakeFiles(sign: (fileId: string) => Promise<DownloadDescriptor> = async () => ({ url: SIGNED_URL })) {
  const authorise = (fileId: string, ctx: Ctx) => {
    if (!FIXTURES[fileId]) throw forbidden();
    if (ctx.principalId !== OWNER.principalId) throw forbidden();
    return FIXTURES[fileId];
  };
  const files = {
    getFile: vi.fn(async (fileId: string, ctx: Ctx) => authorise(fileId, ctx)),
    getDownloadUrl: vi.fn(async (fileId: string, _versionId: string | undefined, ctx: Ctx) => {
      authorise(fileId, ctx);
      return sign(fileId);
    }),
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
      expect(files.getFile).toHaveBeenCalledWith(fileId, OWNER, undefined);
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
    {
      label: 'absolute signed URL',
      descriptor: { url: SIGNED_URL },
      disposition: 'attachment' as const,
    },
    {
      label: 'inline signed URL when host vouches for signer',
      descriptor: { url: SIGNED_URL },
      disposition: 'inline' as const,
    },
    {
      label: 'descriptor carrying request headers',
      descriptor: { url: '/storage/object', headers: { 'x-storage-auth': 'test-header-credential' } },
      disposition: 'attachment' as const,
    },
    {
      label: 'root-relative signed URL without headers',
      descriptor: { url: `/signed/object?sig=${FAKE_SIGNATURE}` },
      disposition: 'attachment' as const,
    },
    {
      label: 'signer URL under /proxy/ with query signature',
      descriptor: { url: `/proxy/files/file-png/download?sig=${FAKE_SIGNATURE}` },
      disposition: 'attachment' as const,
    },
    {
      label: 'signer URL under /proxy/ with auth headers',
      descriptor: { url: '/proxy/files/file-png/download', headers: { 'x-storage-auth': 'test-header-credential' } },
      disposition: 'attachment' as const,
    },
  ])(
    'preserves $label and marks it no-store when signer safety is guaranteed',
    async ({ descriptor, disposition }) => {
      const { mount, diagnostics } = mountWith(
        fakeFiles(async () => descriptor),
        { signerGuaranteesSafeHeaders: true },
      );
      const response = await mount.describe({ fileId: 'file-png', ctx: OWNER, disposition, requestId: 'req-2' });

      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(await response.json()).toEqual({ ok: true, data: descriptor, requestId: 'req-2' });
      expect(diagnostics).toEqual([
        { operation: 'describe', outcome: 'signed', reason: undefined, fileId: 'file-png', versionId: undefined, requestId: 'req-2' },
      ]);
    },
  );

  it("points FileFn's unsigned proxy fallback at the host's proxy route", async () => {
    const { mount, diagnostics } = mountWith(
      fakeFiles(async (fileId) => ({ url: `/proxy/files/${fileId}/versions/v2/download` })),
      { signerGuaranteesSafeHeaders: true },
    );
    const response = await mount.describe({ fileId: 'file-svg', versionId: 'v2', ctx: OWNER });

    expect(response.headers.get('Cache-Control')).toBe('private, no-cache');
    expect((await response.json()).data).toEqual({ url: '/app/files/file-svg/versions/v2/raw?disposition=attachment' });
    expect(diagnostics[0]).toMatchObject({ outcome: 'proxy', reason: 'storage-cannot-sign' });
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
    const { mount, diagnostics } = mountWith(files, { signerGuaranteesSafeHeaders: true });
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
    const { mount, diagnostics } = mountWith(files, { signerGuaranteesSafeHeaders: true });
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

  it('proxies a tenant-shared HTML file from local storage as an attachment', async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'filefn-download-mount-'));
    const fileFn = createFileFn({
      database: memoryAdapter(),
      storage: createLocalStorageAdapter({ rootDir }),
      namespace: 'download_mount_test',
      policies: [{ name: 'shared', visibility: 'shared' }],
      auth: { resolveSession: async () => null },
    });
    const body = Buffer.from(HTML_BYTES);
    const session = await fileFn.createUploadSession(
      { policy: 'shared', fileName: 'fixture.html', size: body.length, mimeType: 'text/html' },
      OWNER,
    );
    const part = await fileFn.services.uploads.uploadPartBytes(session.uploadSessionId, 1, body, body.length, OWNER);
    await fileFn.completeUploadPart({ uploadSessionId: session.uploadSessionId, partNumber: 1, etag: part.etag, size: part.size }, OWNER);
    const file = await fileFn.completeUploadSession({ uploadSessionId: session.uploadSessionId }, OWNER);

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
});
