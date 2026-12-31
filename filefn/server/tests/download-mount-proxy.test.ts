import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { FileFnError, createDownloadMount, type DownloadMountDiagnostic, type DownloadMountFiles } from '../src/index.js';
import { makeLocalFileFn, uploadText } from './local-storage-harness.js';

const OWNER = { principalId: 'owner', tenantId: 'tenant-1' };
const FILE_ID = 'file-fixture';
const VERSION_ID = 'ver-current';
const RASTER_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const encoder = new TextEncoder();

type Context = typeof OWNER;
type StreamResult = Awaited<ReturnType<DownloadMountFiles<Context>['getDownloadStream']>>;

function mountFor(files: DownloadMountFiles<Context>) {
  const diagnostics: DownloadMountDiagnostic[] = [];
  const mount = createDownloadMount({
    files,
    proxyUrl: (fileId, _versionId, disposition) => `/files/${fileId}/raw?disposition=${disposition}`,
    onDiagnostic: (entry) => diagnostics.push(entry),
  });
  return { mount, diagnostics };
}

function mountWithStream(stream: ReadableStream, result: Partial<StreamResult> = {}) {
  const getDownloadStream = vi.fn<DownloadMountFiles<Context>['getDownloadStream']>(
    async () => ({
      stream,
      fileId: FILE_ID,
      versionId: VERSION_ID,
      contentType: 'image/png',
      size: RASTER_BYTES.byteLength,
      ...result,
    }),
  );
  const getVersion = vi.fn<DownloadMountFiles<Context>['getVersion']>(
    async (fileId, versionId) => ({ fileId, versionId: versionId ?? VERSION_ID, canStream: true }),
  );
  return {
    ...mountFor({
      getFile: async () => ({ currentVersionId: VERSION_ID }),
      getVersion,
      getDownloadUrl: async () => ({ source: 'proxy' }),
      getDownloadStream,
    }),
    getDownloadStream,
    getVersion,
  };
}

describe('download mount proxy', () => {
  it.each([
    ['PNG preview', 'fixture.png', 'image/png', RASTER_BYTES, 'inline', 'inline', 'image/png'],
    ['default PNG download', 'fixture.png', 'image/png', RASTER_BYTES, undefined, 'attachment', 'image/png'],
    ['HTML', 'fixture.html', 'text/html', encoder.encode('<p>Inert HTML fixture</p>'), 'inline', 'attachment', 'application/octet-stream'],
    ['SVG', 'fixture.svg', 'image/svg+xml', encoder.encode('<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>'), 'inline', 'attachment', 'application/octet-stream'],
  ] as const)('serves %s with hardened headers', async (_label, fileName, contentType, bytes, disposition, served, type) => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
    const { mount } = mountWithStream(stream, { fileName, contentType, size: bytes.byteLength });
    const response = await mount.proxy({ fileId: FILE_ID, ctx: OWNER, disposition });

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe(type);
    expect(response.headers.get('Content-Disposition')).toBe(`${served}; filename="${fileName}"; filename*=UTF-8''${fileName}`);
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(response.headers.get('Content-Security-Policy')).toMatch(/^sandbox; default-src 'none'/);
    expect(response.headers.get('Cache-Control')).toBe('private, no-cache');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  });

  it.each([
    ['another file', { fileId: 'file-other' }],
    ['another version', { versionId: 'ver-other' }],
    ['no file', { fileId: undefined }],
    ['no version', { versionId: undefined }],
    ['neither ID', { fileId: undefined, versionId: undefined }],
  ] as const)('refuses a stream that reports %s before reading bytes', async (_label, ids) => {
    const pull = vi.fn((controller: ReadableStreamDefaultController) => controller.enqueue(RASTER_BYTES));
    const cancel = vi.fn();
    const stream = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
    const { mount, diagnostics, getDownloadStream, getVersion } = mountWithStream(stream, {
      fileId: FILE_ID,
      versionId: 'ver-requested',
      ...ids,
    });
    const response = await mount.proxy({ fileId: FILE_ID, versionId: 'ver-requested', ctx: OWNER, requestId: 'request-1' });

    expect(getVersion).toHaveBeenCalledExactlyOnceWith(FILE_ID, 'ver-requested', OWNER);
    expect(getDownloadStream).toHaveBeenCalledExactlyOnceWith(FILE_ID, 'ver-requested', OWNER);
    expect(pull).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(500);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({
      ok: false,
      error: { code: 'FILEFN_DOWNLOAD_UNAVAILABLE', message: 'The download is unavailable' },
      requestId: 'request-1',
    });
    expect(diagnostics).toMatchObject([{
      operation: 'proxy', outcome: 'error', reason: 'stream-target-mismatch', fileId: FILE_ID, versionId: 'ver-requested',
    }]);
  });

  it('pins an omitted request to the authorized current version', async () => {
    const cancel = vi.fn();
    const { mount, getDownloadStream } = mountWithStream(new ReadableStream({ cancel }), { versionId: 'ver-next' });

    const response = await mount.proxy({ fileId: FILE_ID, ctx: OWNER });

    expect(getDownloadStream).toHaveBeenCalledExactlyOnceWith(FILE_ID, VERSION_ID, OWNER);
    expect(response.status).toBe(500);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('rejects an explicitly empty version without opening a stream', async () => {
    const { mount, getDownloadStream, getVersion } = mountWithStream(new ReadableStream());

    const response = await mount.proxy({ fileId: FILE_ID, versionId: '', ctx: OWNER });

    expect(response.status).toBe(404);
    expect(getVersion).not.toHaveBeenCalled();
    expect(getDownloadStream).not.toHaveBeenCalled();
  });

  it('cancels the stream if response setup fails', async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream({ cancel });
    const { mount } = mountWithStream(stream, { size: undefined });

    const response = await mount.proxy({ fileId: FILE_ID, ctx: OWNER });

    expect(response.status).toBe(500);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it.each(['ordinary error', 'unreadable error metadata'] as const)('sanitizes a storage failure with %s after the first chunk', async (kind) => {
    const fakeCredential = 'test-storage-credential';
    const storageError = new Error(`Storage request failed with ${fakeCredential}`);
    if (kind === 'unreadable error metadata') {
      Object.defineProperty(storageError, 'name', {
        get() {
          throw new Error('Storage error metadata is unavailable');
        },
      });
    }
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(upstream) {
        controller = upstream;
        upstream.enqueue(RASTER_BYTES);
      },
    });
    const { mount, diagnostics } = mountWithStream(stream);
    const response = await mount.proxy({ fileId: FILE_ID, ctx: OWNER });
    const reader = response.body!.getReader();

    expect(response.status).toBe(200);
    expect(await reader.read()).toEqual({ done: false, value: RASTER_BYTES });
    controller.error(storageError);
    await expect(reader.read()).rejects.toBeInstanceOf(FileFnError);
    await expect(reader.read()).rejects.toMatchObject({
      code: 'FILEFN_DOWNLOAD_UNAVAILABLE',
      message: 'The download is unavailable',
    });
    expect(JSON.stringify(diagnostics)).not.toContain(fakeCredential);
    expect(diagnostics).toMatchObject([
      { operation: 'proxy', outcome: 'proxy' },
      { operation: 'proxy', outcome: 'error', reason: 'stream-error', code: 'FILEFN_DOWNLOAD_UNAVAILABLE' },
    ]);
    expect(stream.locked).toBe(false);
  });

  it('forwards response cancellation and releases the storage reader', async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream({ cancel });
    const { mount, diagnostics } = mountWithStream(stream);
    const response = await mount.proxy({ fileId: FILE_ID, ctx: OWNER });

    await response.body!.cancel('client-gone');

    expect(cancel).toHaveBeenCalledExactlyOnceWith('client-gone');
    expect(stream.locked).toBe(false);
    expect(diagnostics).toMatchObject([{ operation: 'proxy', outcome: 'proxy' }]);
  });

  it('describes and streams the authorized version from FileFn storage', async () => {
    const root = await mkdtemp(join(tmpdir(), 'filefn-mount-proxy-'));
    try {
      const fileFn = makeLocalFileFn(root, 'download_mount_proxy');
      const file = await uploadText(fileFn, OWNER, 'fixture.txt', 'FileFn download fixture');
      const { mount } = mountFor(fileFn.services.downloads);
      const target = { fileId: file.fileId, versionId: file.versionId, ctx: OWNER };

      const descriptor = await mount.describe(target);
      expect(descriptor.status).toBe(200);
      expect(descriptor.headers.get('Cache-Control')).toBe('no-store');
      expect(await descriptor.json()).toMatchObject({
        ok: true, data: { url: `/files/${file.fileId}/raw?disposition=attachment` },
      });

      const response = await mount.proxy(target);
      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Disposition')).toMatch(/^attachment;/);
      expect(await response.text()).toBe('FileFn download fixture');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
