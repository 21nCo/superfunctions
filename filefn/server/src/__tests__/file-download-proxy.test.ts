import { createHash } from 'node:crypto';
import type { StorageAdapter } from '@superfunctions/storage';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createFileRoutes } from '../files/routes.js';
import { createFileService } from '../files/service.js';
import { DEFAULT_STORAGE_TARGET } from '../policies.js';

describe('Proxy Download', () => {
  const mockDb = {
    findOne: vi.fn(),
  };

  const mockStorage = {
    capabilities: {
      signedDownloadUrls: false, // Force proxy
    },
    signDownloadUrl: vi.fn(),
    openDownloadStream: vi.fn<NonNullable<StorageAdapter['openDownloadStream']>>(),
  };

  const mockAuthorizer = {
    canRead: vi.fn().mockResolvedValue(true),
  };

  const service = createFileService({
    db: mockDb as any,
    storage: mockStorage as any,
    events: {} as any,
    listCursorKey: 'test-list-cursor-key-not-a-real-secret',
    authorizer: mockAuthorizer as any,
  });

  const routes = createFileRoutes({
    service,
    auth: { required: false },
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.findOne.mockReset();
  });

  it('getDownloadUrl returns proxy URL when signed URLs unsupported', async () => {
    mockDb.findOne
      .mockResolvedValueOnce({ fileId: 'f1', currentVersionId: 'v1' }) // getFile
      .mockResolvedValueOnce({ versionId: 'v1', storageKey: 'k1', fileId: 'f1' }); // getVersion

    const req = new Request('http://localhost/f1/download', { method: 'GET' });
    const res = await routes.downloadFile(req, 'f1');
    
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.url).toMatch(/\/proxy\/files\/f1\/download$/);
  });

  it('getDownloadUrl returns version proxy URL when versionId is provided', async () => {
    mockDb.findOne
      .mockResolvedValueOnce({ fileId: 'f1', currentVersionId: 'v1' }) // getFile
      .mockResolvedValueOnce({ versionId: 'v2', storageKey: 'k2', fileId: 'f1' }); // getVersionChecked(v2)

    const req = new Request('http://localhost/f1/versions/v2/download', { method: 'GET' });
    const res = await routes.downloadFile(req, 'f1', 'v2');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.url).toMatch(/\/proxy\/files\/f1\/versions\/v2\/download$/);
    expect(body.data.url).not.toMatch(/^proxy:\/\//);
  });

  describe('proxy download bytes', () => {
    const size = 3 * 1024 * 1024;
    const start = size - 6;
    const endInclusive = size - 2;
    const body = Buffer.alloc(size);
    body.write('abcdef', start);
    const checksum = createHash('sha256').update(body).digest('base64');
    const etag = `"sha256-${checksum}"`;
    const partial = { range: `bytes=${start}-${endInclusive}` };
    const wholeStorageRead = { key: 'k1', target: DEFAULT_STORAGE_TARGET };

    function stubVersion(
      versionId = 'v1',
      versionChecksum: string | null = checksum,
      storageTarget: string | null = DEFAULT_STORAGE_TARGET,
      versionFileId = 'f1',
    ) {
      mockDb.findOne
        .mockResolvedValueOnce({ fileId: 'f1', currentVersionId: 'v1', name: 'sample.html' })
        .mockResolvedValueOnce({
          fileId: versionFileId, versionId, storageKey: versionId === 'v1' ? 'k1' : 'k2',
          mimeType: 'text/html', size, checksumSha256Base64: versionChecksum, storageTarget,
        });
      mockStorage.openDownloadStream.mockImplementation(async ({ range }) => {
        const bytes = range ? body.subarray(range.start, range.endInclusive + 1) : body;
        return new Blob([new Uint8Array(bytes)]).stream();
      });
    }

    it.each<{ label: string; headers: HeadersInit; checksum: string | null }>([
      { label: 'no Range', headers: {}, checksum },
      { label: 'a mismatched If-Range', headers: { ...partial, 'if-range': '"old"' }, checksum },
      { label: 'an If-Range without a validator', headers: { ...partial, 'if-range': etag }, checksum: null },
    ])('sends the whole file for $label', async ({ headers, checksum: versionChecksum }) => {
      stubVersion('v1', versionChecksum);
      const req = new Request('http://localhost/proxy/files/f1/download', { headers });
      const res = await routes.proxyDownloadFile(req, 'f1');

      expect(res.status).toBe(200);
      expect(res.headers.get('accept-ranges')).toBe('bytes');
      expect(res.headers.get('content-range')).toBeNull();
      expect(res.headers.get('content-length')).toBe(String(size));
      expect(res.headers.get('etag')).toBe(versionChecksum ? etag : null);
      expect(Buffer.from(await res.arrayBuffer()).equals(body)).toBe(true);
      expect(mockStorage.openDownloadStream).toHaveBeenCalledExactlyOnceWith(wholeStorageRead);
    });

    it('allows the existing stream method to be called without a service receiver', async () => {
      stubVersion();
      const { getDownloadStream } = service;
      const result = await getDownloadStream('f1', undefined, {});
      expect(result).toMatchObject({ size, fileName: 'sample.html' });
      expect(mockStorage.openDownloadStream).toHaveBeenCalledExactlyOnceWith(wholeStorageRead);
    });

    it('reads only the requested bytes of the selected version when If-Range matches', async () => {
      stubVersion('v2', checksum, 'test-originals');
      const req = new Request('http://localhost/proxy/files/f1/versions/v2/download', {
        headers: { ...partial, 'if-range': etag },
      });
      const res = await routes.proxyDownloadFile(req, 'f1', 'v2');

      expect(res.status).toBe(206);
      expect(res.headers.get('accept-ranges')).toBe('bytes');
      expect(res.headers.get('content-range')).toBe(`bytes ${start}-${endInclusive}/${size}`);
      expect(res.headers.get('content-length')).toBe('5');
      expect(res.headers.get('etag')).toBe(etag);
      expect(res.headers.get('content-type')).toBe('application/octet-stream');
      expect(res.headers.get('content-disposition')).toMatch(/^attachment;/);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(await res.text()).toBe('abcde');
      expect(mockStorage.openDownloadStream).toHaveBeenCalledExactlyOnceWith({
        key: 'k2', target: 'test-originals', range: { start, endInclusive },
      });
    });

    it('returns an empty 416 without opening storage', async () => {
      stubVersion();
      const req = new Request('http://localhost/proxy/files/f1/download', { headers: { range: `bytes=${size}-` } });
      const res = await routes.proxyDownloadFile(req, 'f1');

      expect(res.status).toBe(416);
      expect(res.headers.get('accept-ranges')).toBe('bytes');
      expect(res.headers.get('content-range')).toBe(`bytes */${size}`);
      expect(res.headers.get('content-length')).toBe('0');
      expect(await res.text()).toBe('');
      expect(mockStorage.openDownloadStream).not.toHaveBeenCalled();
    });

    it.each([
      { label: 'the file ID is not exact', fileId: 'F1', versionFileId: 'f1' },
      { label: 'the version belongs to another file', fileId: 'f1', versionFileId: 'f2' },
    ])('returns 404 before opening a range when $label', async ({ fileId, versionFileId }) => {
      stubVersion('v2', checksum, undefined, versionFileId);
      const req = new Request(`http://localhost/proxy/files/${fileId}/versions/v2/download`, { headers: partial });
      const res = await routes.proxyDownloadFile(req, fileId, 'v2');

      expect(res.status).toBe(404);
      expect(mockStorage.openDownloadStream).not.toHaveBeenCalled();
    });

    it('identifies the file and resolved current version on a 206', async () => {
      stubVersion();
      const req = new Request('http://localhost/proxy/files/f1/download', { headers: partial });
      const res = await routes.proxyDownloadFile(req, 'f1');

      expect(res.status).toBe(206);
      expect(res.headers.get('x-filefn-file-id')).toBe('f1');
      expect(res.headers.get('x-filefn-version-id')).toBe('v1');
    });

    it.each<{ label: string; headers: Record<string, string>; status: number; method?: string }>([
      { label: 'no Range', headers: {}, status: 200 },
      { label: 'a plain Range', headers: partial, status: 206 },
      { label: 'the checksum in If-Range', headers: { ...partial, 'if-range': etag }, status: 200 },
      { label: 'the checksum in If-None-Match', headers: { 'if-none-match': etag }, status: 200 },
      { label: 'a HEAD request', headers: {}, status: 200, method: 'HEAD' },
    ])('sends no ETag for a version without a recorded target and $label', async ({ headers, status, method }) => {
      stubVersion('v1', checksum, null);
      const req = new Request('http://localhost/proxy/files/f1/download', { headers, method });
      const res = await routes.proxyDownloadFile(req, 'f1');

      expect(res.status).toBe(status);
      expect(res.headers.get('etag')).toBeNull();
      const expected = status === 206 ? body.subarray(start, endInclusive + 1) : body;
      expect(Buffer.from(await res.arrayBuffer()).equals(expected)).toBe(true);
    });

    describe.each([
      { label: 'without a Range', range: {}, status: 200 },
      { label: 'with a Range', range: partial, status: 206 },
      { label: 'with an unsatisfiable Range', range: { range: `bytes=${size}-` }, status: 416 },
    ])('If-Match $label', ({ range, status }) => {
      it.each<{ label: string; ifMatch: string; target?: null; passes: boolean }>([
        { label: 'the current tag', ifMatch: etag, passes: true },
        { label: 'another tag', ifMatch: '"old"', passes: false },
        { label: 'a list with the current tag', ifMatch: `"old,er" ,\t${etag}, "other"`, passes: true },
        { label: 'a list without the current tag', ifMatch: '"old", "other"', passes: false },
        { label: 'the current tag as a weak tag', ifMatch: `W/${etag}`, passes: false },
        { label: 'an empty value', ifMatch: '', passes: false },
        { label: '*', ifMatch: '*', passes: true },
        { label: '* for a version without an ETag', ifMatch: '*', target: null, passes: true },
        { label: 'the checksum for a version without an ETag', ifMatch: etag, target: null, passes: false },
        { label: 'an empty value for a version without an ETag', ifMatch: '', target: null, passes: false },
      ])('$label', async ({ ifMatch, target, passes }) => {
        stubVersion('v1', checksum, target);
        const req = new Request('http://localhost/proxy/files/f1/download', { headers: { ...range, 'if-match': ifMatch } });
        const res = await routes.proxyDownloadFile(req, 'f1');

        expect(res.status).toBe(passes ? status : 412);
        expect(res.headers.get('etag')).toBe(target === null ? null : etag);
        if (!passes) {
          expect(await res.text()).toBe('');
          expect(mockStorage.openDownloadStream).not.toHaveBeenCalled();
        }
      });
    });

    it('returns 412 for a failed If-Match before looking at If-None-Match and Range', async () => {
      stubVersion();
      const headers = { ...partial, 'if-match': '"old"', 'if-none-match': etag };
      const req = new Request('http://localhost/proxy/files/f1/download', { headers });
      const res = await routes.proxyDownloadFile(req, 'f1');

      expect(res.status).toBe(412);
      expect(res.headers.get('content-range')).toBeNull();
      expect(await res.text()).toBe('');
      expect(mockStorage.openDownloadStream).not.toHaveBeenCalled();
    });

    it('denies an unauthorized range request before opening storage', async () => {
      mockDb.findOne.mockResolvedValueOnce({ fileId: 'f1', currentVersionId: 'v1' });
      mockAuthorizer.canRead.mockResolvedValueOnce(false);
      const req = new Request('http://localhost/proxy/files/f1/download', { headers: partial });
      const res = await routes.proxyDownloadFile(req, 'f1');

      expect(res.status).toBe(403);
      expect(res.headers.get('content-range')).toBeNull();
      expect(mockStorage.openDownloadStream).not.toHaveBeenCalled();
    });
  });
});
