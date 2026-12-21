import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { createLocalStorageAdapter } from '@superfunctions/storage-local';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDownloadMount,
  createFileFn,
  forbidden,
  type DownloadDescriptor,
  type DownloadMountDiagnostic,
  type DownloadMountFiles,
} from '../src/index.js';

type Ctx = { principalId: string };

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
const FAKE_SIGNATURE = 'test-signature-value';
const SIGNED_URL = `https://storage.example.test/bucket/object?X-Amz-Signature=${FAKE_SIGNATURE}`;
const FAKE_BEARER = 'test-bearer-token';

const OWNER: Ctx = { principalId: 'owner' };
const STRANGER: Ctx = { principalId: 'stranger' };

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

function mountWith(files: DownloadMountFiles<Ctx>, options: { signerGuaranteesSafeHeaders?: boolean } = {}) {
  const diagnostics: DownloadMountDiagnostic[] = [];
  const mount = createDownloadMount<Ctx>({
    files,
    proxyUrl: (fileId, versionId, disposition) =>
      `/app/files/${fileId}${versionId ? `/versions/${versionId}` : ''}/raw?disposition=${disposition}`,
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    ...options,
  });
  return { mount, diagnostics };
}

describe('download mount descriptors', () => {
  it('keeps the legacy descriptor envelope and marks a signed URL no-store', async () => {
    const { mount, diagnostics } = mountWith(fakeFiles());
    const response = await mount.describe({ fileId: 'file-png', ctx: OWNER, requestId: 'req-1' });

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({ ok: true, data: { url: SIGNED_URL }, requestId: 'req-1' });
    expect(diagnostics).toEqual([
      { operation: 'describe', outcome: 'signed', reason: undefined, fileId: 'file-png', versionId: undefined, requestId: 'req-1' },
    ]);
  });

  it('marks a descriptor carrying request headers no-store', async () => {
    const headers = { 'x-storage-auth': 'test-header-credential' };
    const { mount } = mountWith(fakeFiles(async () => ({ url: '/storage/object', headers })));
    const response = await mount.describe({ fileId: 'file-png', ctx: OWNER });

    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect((await response.json()).data).toEqual({ url: '/storage/object', headers });
  });

  it.each(['file-png', 'file-html', 'file-svg'])(
    'falls back to the proxy for inline %s when the signer cannot guarantee safe headers',
    async (fileId) => {
      const files = fakeFiles();
      const { mount, diagnostics } = mountWith(files);
      const response = await mount.describe({ fileId, ctx: OWNER, disposition: 'inline' });

      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('private, no-cache');
      expect(await response.json()).toEqual({
        ok: true,
        data: { url: `/app/files/${fileId}/raw?disposition=inline` },
      });
      expect(files.getDownloadUrl).not.toHaveBeenCalled();
      expect(files.getFile).toHaveBeenCalledWith(fileId, OWNER, undefined);
      expect(diagnostics[0]).toMatchObject({ outcome: 'proxy', reason: 'inline-needs-safe-signer' });
    },
  );

  it('signs inline descriptors only when the host vouches for the signer', async () => {
    const { mount } = mountWith(fakeFiles(), { signerGuaranteesSafeHeaders: true });
    const response = await mount.describe({ fileId: 'file-png', ctx: OWNER, disposition: 'inline' });

    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect((await response.json()).data).toEqual({ url: SIGNED_URL });
  });

  it("points FileFn's own proxy answer at the host's proxy route", async () => {
    const { mount } = mountWith(fakeFiles(async (fileId) => ({ url: `/proxy/files/${fileId}/versions/v2/download` })));
    const response = await mount.describe({ fileId: 'file-svg', versionId: 'v2', ctx: OWNER });

    expect(response.headers.get('Cache-Control')).toBe('private, no-cache');
    expect((await response.json()).data).toEqual({ url: '/app/files/file-svg/versions/v2/raw?disposition=attachment' });
  });

  it('authorises the inline fallback and keeps concurrent callers apart', async () => {
    const { mount } = mountWith(fakeFiles());
    const [allowed, denied] = await Promise.all([
      mount.describe({ fileId: 'file-png', ctx: OWNER, disposition: 'inline' }),
      mount.describe({ fileId: 'file-png', ctx: STRANGER, disposition: 'inline' }),
    ]);

    expect(allowed.status).toBe(200);
    expect(denied.status).toBe(403);
    const body = await denied.text();
    expect(body).not.toContain('/raw');
    expect(JSON.parse(body)).toMatchObject({ ok: false, error: { code: 'FILEFN_FORBIDDEN' } });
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
    new Error(`GET ${SIGNED_URL} failed: Authorization: Bearer ${FAKE_BEARER}; see /internal/object?token=test-query-token`);

  it.each([
    ['describe', (mount: ReturnType<typeof mountWith>['mount']) => mount.describe({ fileId: 'file-png', ctx: OWNER, requestId: 'req-9' })],
    ['proxy', (mount: ReturnType<typeof mountWith>['mount']) => mount.proxy({ fileId: 'file-png', ctx: OWNER, requestId: 'req-9' })],
  ])('answers a storage failure in %s with a generic error and a redacted diagnostic', async (operation, call) => {
    const files = fakeFiles(async () => {
      throw leakyError();
    });
    files.getDownloadStream.mockRejectedValueOnce(leakyError());
    const { mount, diagnostics } = mountWith(files);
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
    for (const secret of [FAKE_SIGNATURE, FAKE_BEARER, 'test-query-token']) {
      expect(body).not.toContain(secret);
      expect(reported).not.toContain(secret);
    }
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({ operation, outcome: 'error', status: 500, code: 'FILEFN_DOWNLOAD_UNAVAILABLE' });
    expect(diagnostics[0].message).toContain('https://storage.example.test/bucket/object?[REDACTED]');
  });

  it('keeps a FileFn error code and status, without credential details', async () => {
    const files = fakeFiles();
    files.getDownloadUrl.mockRejectedValueOnce(forbidden({ signedUrl: SIGNED_URL, reason: `denied for ${SIGNED_URL}` }));
    const { mount } = mountWith(files);
    const response = await mount.describe({ fileId: 'file-png', ctx: OWNER });
    const body = await response.text();

    expect(response.status).toBe(403);
    expect(JSON.parse(body).error).toMatchObject({
      code: 'FILEFN_FORBIDDEN',
      details: { signedUrl: '[REDACTED]', reason: 'denied for https://storage.example.test/bucket/object?[REDACTED]' },
    });
    expect(body).not.toContain(FAKE_SIGNATURE);
  });

  it('answers normally when the diagnostics sink throws', async () => {
    const mount = createDownloadMount<Ctx>({
      files: fakeFiles(),
      proxyUrl: (fileId) => `/raw/${fileId}`,
      onDiagnostic: () => {
        throw new Error('sink down');
      },
    });

    expect((await mount.describe({ fileId: 'file-png', ctx: OWNER })).status).toBe(200);
    expect((await mount.proxy({ fileId: 'file-html', ctx: OWNER })).status).toBe(200);
  });
});

describe('download mount over FileFn services', () => {
  let rootDir: string | undefined;

  afterEach(async () => {
    if (rootDir) await rm(rootDir, { recursive: true, force: true });
    rootDir = undefined;
  });

  it('proxies an uploaded HTML file from local storage as an attachment', async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'filefn-download-mount-'));
    const fileFn = createFileFn({
      database: memoryAdapter(),
      storage: createLocalStorageAdapter({ rootDir }),
      namespace: 'download_mount_test',
      policies: [{ name: 'any', visibility: 'private' }],
      auth: { resolveSession: async () => null },
    });
    const body = Buffer.from(HTML_BYTES);
    const session = await fileFn.createUploadSession(
      { policy: 'any', fileName: 'fixture.html', size: body.length, mimeType: 'text/html' },
      OWNER,
    );
    const part = await fileFn.services.uploads.uploadPartBytes(session.uploadSessionId, 1, body, body.length, OWNER);
    await fileFn.completeUploadPart({ uploadSessionId: session.uploadSessionId, partNumber: 1, etag: part.etag, size: part.size }, OWNER);
    const file = await fileFn.completeUploadSession({ uploadSessionId: session.uploadSessionId }, OWNER);

    const { mount } = mountWith(fileFn.services.files as DownloadMountFiles<Ctx>);
    const descriptor = await mount.describe({ fileId: file.fileId, ctx: OWNER, disposition: 'inline' });
    expect((await descriptor.json()).data).toEqual({ url: `/app/files/${file.fileId}/raw?disposition=inline` });

    const response = await mount.proxy({ fileId: file.fileId, ctx: OWNER, disposition: 'inline' });
    expect(response.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(response.headers.get('Content-Disposition')).toMatch(/^attachment;/);
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(HTML_BYTES);

    expect((await mount.proxy({ fileId: file.fileId, ctx: STRANGER })).status).toBe(403);
  });
});
