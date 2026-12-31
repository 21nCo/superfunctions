import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  FileFnError,
  createDownloadMount,
  forbidden,
  notFound,
  type DownloadMount,
  type DownloadMountDescriptor,
  type DownloadMountDiagnostic,
  type DownloadMountFiles,
} from '../src/index.js';
import { DOCS_POLICY, makeLocalFileFn, uploadText } from './local-storage-harness.js';

type Ctx = { principalId: string; tenantId?: string; roles?: string[] };

const FILE_IDS = new Set(['file-png', 'file-html', 'file-svg']);
const HTML_FIXTURE = '<p>HTML file fixture</p>';

// Obviously fake credential values, so the redaction checks can look for them.
const FAKE_USER = 'test-storage-user';
const FAKE_PASS = 'test-storage-pass';
const FAKE_PATH_SECRET = 'test-secret-path-segment';
const FAKE_SIGNATURE = 'test-signature-value';
const SIGNED_URL = `https://storage.example.test/bucket/object?download-id=${FAKE_SIGNATURE}`;
const USERINFO_URL = `https://${FAKE_USER}:${FAKE_PASS}@storage.example.test/${FAKE_PATH_SECRET}/object?download-id=${FAKE_SIGNATURE}`;
const FAKE_BEARER = 'test-bearer-token';
const FAKE_QUERY_TOKEN = 'test-query-token';

const ALL_FAKE_SECRETS = [FAKE_USER, FAKE_PASS, FAKE_PATH_SECRET, FAKE_SIGNATURE, FAKE_BEARER, FAKE_QUERY_TOKEN];

const OWNER: Ctx = { principalId: 'owner', tenantId: 'tenant-1' };
const STRANGER: Ctx = { principalId: 'stranger', tenantId: 'tenant-2' };

function fakeFiles(
  sign: (fileId: string, versionId: string) => Promise<DownloadMountDescriptor> = async (fileId, versionId) => ({
    url: SIGNED_URL,
    source: 'signed',
    fileId,
    versionId,
  }),
  config: { missingVersions?: Set<string>; canStream?: boolean } = {},
) {
  const authorise = (fileId: string, ctx: Ctx) => {
    if (!FILE_IDS.has(fileId)) throw forbidden();
    if (ctx.principalId !== OWNER.principalId) throw forbidden();
  };
  const checkVersion = (fileId: string, versionId: string) => {
    if (config.missingVersions?.has(`${fileId}:${versionId}`)) {
      throw notFound('Version');
    }
    return { fileId, versionId, canStream: config.canStream ?? true };
  };
  const getFile = vi.fn(async (fileId: string, ctx: Ctx) => {
    authorise(fileId, ctx);
    return { currentVersionId: 'ver-1' };
  });
  const getVersion = vi.fn(async (fileId: string, versionId: string | undefined, ctx: Ctx) => {
    authorise(fileId, ctx);
    return checkVersion(fileId, versionId ?? 'ver-1');
  });
  const files = {
    getFile,
    getVersion,
    getDownloadUrl: vi.fn<DownloadMountFiles<Ctx>['getDownloadUrl']>(async (fileId, versionId, ctx) => {
      authorise(fileId, ctx);
      return sign(fileId, versionId ?? 'ver-1');
    }),
    getDownloadStream: vi.fn<DownloadMountFiles<Ctx>['getDownloadStream']>(),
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
      const response = await mount.describe({ fileId, ctx: OWNER, disposition, requestId: 'req-1', correlationId: 'host-1' });

      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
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
          correlationId: 'host-1',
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
      expect(response.headers.get('Cache-Control')).toBe('no-store');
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
      descriptor: { url: SIGNED_URL, source: 'signed', fileId: 'file-png', versionId: 'ver-1' } as const,
      expectedData: { url: SIGNED_URL },
      disposition: 'inline' as const,
      enforcesAttachment: false,
    },
    {
      label: 'absolute signed attachment URL when signer enforces attachment',
      descriptor: { url: SIGNED_URL, source: 'signed', fileId: 'file-png', versionId: 'ver-1' } as const,
      expectedData: { url: SIGNED_URL },
      disposition: 'attachment' as const,
      enforcesAttachment: true,
    },
    {
      label: 'descriptor carrying request headers',
      descriptor: { url: '/storage/object', headers: { 'x-storage-auth': 'test-header-credential' }, source: 'signed', fileId: 'file-png', versionId: 'ver-1' } as const,
      expectedData: { url: '/storage/object', headers: { 'x-storage-auth': 'test-header-credential' } },
      disposition: 'attachment' as const,
      enforcesAttachment: true,
    },
    {
      label: 'root-relative signed URL without headers',
      descriptor: { url: `/signed/object?sig=${FAKE_SIGNATURE}`, source: 'signed', fileId: 'file-png', versionId: 'ver-1' } as const,
      expectedData: { url: `/signed/object?sig=${FAKE_SIGNATURE}` },
      disposition: 'inline' as const,
      enforcesAttachment: false,
    },
    {
      label: 'signer URL under /proxy/ with query signature',
      descriptor: { url: `/proxy/files/file-png/download?sig=${FAKE_SIGNATURE}`, source: 'signed', fileId: 'file-png', versionId: 'ver-1' } as const,
      expectedData: { url: `/proxy/files/file-png/download?sig=${FAKE_SIGNATURE}` },
      disposition: 'inline' as const,
      enforcesAttachment: false,
    },
    {
      label: 'signer URL under /proxy/ with auth headers',
      descriptor: { url: '/proxy/files/file-png/download', headers: { 'x-storage-auth': 'test-header-credential' }, source: 'signed', fileId: 'file-png', versionId: 'ver-1' } as const,
      expectedData: { url: '/proxy/files/file-png/download', headers: { 'x-storage-auth': 'test-header-credential' } },
      disposition: 'inline' as const,
      enforcesAttachment: false,
    },
    {
      label: 'custom signed URL matching built-in fallback path with explicit source',
      descriptor: { url: '/proxy/files/file-png/download', source: 'signed', fileId: 'file-png', versionId: 'ver-1' } as const,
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
      expect(files.getDownloadUrl).toHaveBeenCalledWith('file-png', 'ver-1', OWNER, { disposition });
      expect(diagnostics).toEqual([
        { operation: 'describe', outcome: 'signed', reason: undefined, fileId: 'file-png', versionId: undefined, correlationId: undefined },
      ]);
    },
  );

  it.each([
    {
      label: 'an unsigned result for an explicit version',
      descriptor: { source: 'proxy' } as DownloadMountDescriptor,
      versionId: 'v2' as string | undefined,
      expectedUrl: '/app/files/file-svg/versions/v2/raw?disposition=inline',
    },
    {
      label: 'an unsigned result that also carries a URL',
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

    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect((await response.json()).data).toEqual({ url: expectedUrl });
    expect(diagnostics[0]).toMatchObject({ outcome: 'proxy', reason: 'storage-cannot-sign' });
  });

  it.each([
    { label: 'the current version', versionId: undefined, signerGuaranteesSafeHeaders: false },
    { label: 'an explicit version', versionId: 'ver-missing', signerGuaranteesSafeHeaders: false },
    { label: 'the current version (storage cannot sign)', versionId: undefined, signerGuaranteesSafeHeaders: true },
    { label: 'an explicit version (storage cannot sign)', versionId: 'ver-missing', signerGuaranteesSafeHeaders: true },
  ])('returns 404 in describe when $label is absent', async ({ versionId, signerGuaranteesSafeHeaders }) => {
    // This service authorises the file but never looks the version up itself.
    const files = fakeFiles(async () => ({ source: 'proxy' }), {
      missingVersions: new Set(['file-png:ver-1', 'file-png:ver-missing']),
    });
    const { mount } = mountWith(files, { signerGuaranteesSafeHeaders, signerEnforcesAttachment: signerGuaranteesSafeHeaders });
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
    files.getFile.mockResolvedValueOnce({ currentVersionId: '' });
    const { mount } = mountWith(files);
    const response = await mount.describe({ fileId: 'file-png', ctx: OWNER });

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ ok: false, error: { code: 'FILEFN_NOT_FOUND' } });
    expect(files.getDownloadUrl).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'another version', record: { fileId: 'file-png', versionId: 'ver-other', canStream: true } },
    { label: 'another file', record: { fileId: 'file-html', versionId: 'ver-1', canStream: true } },
    { label: 'nothing', record: undefined },
  ])('returns 404 in unsigned describe when the version lookup answers with $label', async ({ record }) => {
    const files = fakeFiles();
    files.getVersion.mockResolvedValueOnce(record as { fileId: string; versionId: string; canStream: boolean });
    const { mount } = mountWith(files);

    expect((await mount.describe({ fileId: 'file-png', ctx: OWNER })).status).toBe(404);
  });

  it.each([
    { label: 'signing is ruled out', options: {} },
    { label: 'attachment signing is ruled out', options: { signerGuaranteesSafeHeaders: true } },
    { label: 'storage cannot sign', options: { signerGuaranteesSafeHeaders: true, signerEnforcesAttachment: true } },
  ])('refuses to advertise a proxy its storage cannot stream when $label', async ({ options }) => {
    const { mount, diagnostics } = mountWith(fakeFiles(async () => ({ source: 'proxy' }), { canStream: false }), options);
    const response = await mount.describe({ fileId: 'file-png', ctx: OWNER });

    expect(response.status).toBe(500);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({
      ok: false,
      error: { code: 'FILEFN_DOWNLOAD_UNAVAILABLE', message: 'The download is unavailable' },
    });
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({ outcome: 'error', reason: 'storage-cannot-stream', fileId: 'file-png' });
  });

  it('refuses a descriptor without a source instead of guessing from its URL', async () => {
    const untyped = { url: SIGNED_URL } as DownloadMountDescriptor;
    const { mount, diagnostics } = mountWith(fakeFiles(async () => untyped), { signerGuaranteesSafeHeaders: true });
    const response = await mount.describe({ fileId: 'file-png', ctx: OWNER, disposition: 'inline' });

    expect(response.status).toBe(500);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expectNoSecrets(await response.text());
    expect(diagnostics[0]).toMatchObject({ outcome: 'error', reason: 'descriptor-source-missing' });
  });

  it('keeps the authorization context type on the exported mount type', () => {
    const { mount } = mountWith(fakeFiles());
    expectTypeOf(mount).toEqualTypeOf<DownloadMount<Ctx>>();
    expectTypeOf(mount.describe).parameter(0).toHaveProperty('ctx').toEqualTypeOf<Ctx>();
    expect(Object.keys(mount)).toEqual(['describe', 'proxy']);
  });

  it('classifies an absolute host proxyUrl as proxy and marks it no-store', async () => {
    const { mount, diagnostics } = mountWith(fakeFiles(), {
      proxyUrl: (fileId, _versionId, disposition) => `https://app.example.test/files/${fileId}/raw?disposition=${disposition}`,
    });
    const response = await mount.describe({ fileId: 'file-png', ctx: OWNER, disposition: 'inline' });

    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect((await response.json()).data).toEqual({ url: 'https://app.example.test/files/file-png/raw?disposition=inline' });
    expect(diagnostics[0]).toMatchObject({ outcome: 'proxy', reason: 'signer-headers-unverified' });
  });

  it.each([
    { label: 'path', url: '/raw/example-ticket/file-png' },
    { label: 'query', url: '/raw/file-png?ticket=example-ticket' },
  ])('never lets a cache keep a host proxyUrl with a ticket in its $label', async ({ url }) => {
    const { mount, diagnostics } = mountWith(fakeFiles(), { proxyUrl: () => url });
    const response = await mount.describe({ fileId: 'file-png', ctx: OWNER });

    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect((await response.json()).data).toEqual({ url });
    expect(JSON.stringify(diagnostics)).not.toContain('example-ticket');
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

describe('download mount version check', () => {
  const signing = { signerGuaranteesSafeHeaders: true, signerEnforcesAttachment: true };

  it.each([
    { label: 'a missing file ID', fileId: undefined },
    { label: 'an empty file ID', fileId: '' },
  ])('rejects $label before calling the file source', async ({ fileId }) => {
    const files = fakeFiles();
    const { mount, diagnostics } = mountWith(files, signing);
    const response = await mount.describe({ fileId: fileId as string, versionId: 'ver-2', ctx: OWNER });

    expect(response.status).toBe(400);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({ ok: false, error: { code: 'FILEFN_INVALID_FILE_ID', message: 'Invalid file ID' } });
    expect(files.getFile).not.toHaveBeenCalled();
    expect(files.getVersion).not.toHaveBeenCalled();
    expect(files.getDownloadUrl).not.toHaveBeenCalled();
    expect(diagnostics).toMatchObject([{ operation: 'describe', outcome: 'error', status: 400, fileId: '[REDACTED]' }]);
  });

  it.each([
    { label: 'a missing version', versionId: 'ver-missing', record: undefined },
    { label: 'a missing current version', versionId: undefined, record: undefined },
    { label: 'a record for another version', versionId: 'ver-1', record: { fileId: 'file-png', versionId: 'ver-other' } },
    { label: 'a record for another file', versionId: 'ver-1', record: { fileId: 'file-html', versionId: 'ver-1' } },
  ])('refuses $label before signing', async ({ versionId, record }) => {
    const files = fakeFiles(undefined, { missingVersions: new Set(['file-png:ver-1', 'file-png:ver-missing']) });
    if (record) files.getVersion.mockResolvedValueOnce({ ...record, canStream: true });
    const { mount, diagnostics } = mountWith(files, signing);
    const response = await mount.describe({ fileId: 'file-png', versionId, ctx: OWNER });

    expect(response.status).toBe(404);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toMatchObject({ ok: false, error: { code: 'FILEFN_NOT_FOUND' } });
    expect(files.getDownloadUrl).not.toHaveBeenCalled();
    expect(files.getDownloadStream).not.toHaveBeenCalled();
    expect(diagnostics).toMatchObject([{ operation: 'describe', outcome: 'error', status: 404 }]);
  });

  it.each([
    { label: 'an empty version ID', versionId: '' },
    { label: 'a null version ID', versionId: null },
  ])('rejects $label even when the file has a current version', async ({ versionId }) => {
    const files = fakeFiles();
    const { mount } = mountWith(files, signing);

    expect((await mount.describe({ fileId: 'file-png', versionId: versionId as string, ctx: OWNER })).status).toBe(404);
    expect(files.getFile).not.toHaveBeenCalled();
    expect(files.getVersion).not.toHaveBeenCalled();
    expect(files.getDownloadUrl).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'the current version', versionId: undefined, checked: 'ver-1' },
    { label: 'an explicit version', versionId: 'ver-2', checked: 'ver-2' },
  ])('signs exactly $label it checked, reading its ID once', async ({ versionId, checked }) => {
    const files = fakeFiles();
    const record = { fileId: 'file-png', versionId: checked, canStream: true };
    const readVersionId = vi.fn(() => checked);
    Object.defineProperty(record, 'versionId', { get: readVersionId });
    files.getVersion.mockResolvedValueOnce(record);
    const { mount } = mountWith(files, signing);

    expect((await mount.describe({ fileId: 'file-png', versionId, ctx: OWNER })).status).toBe(200);
    expect(files.getVersion).toHaveBeenCalledTimes(1);
    expect(readVersionId).toHaveBeenCalledTimes(1);
    expect(files.getDownloadUrl).toHaveBeenCalledWith('file-png', checked, OWNER, { disposition: 'attachment' });
  });

  it.each([
    { label: 'another file', ids: { fileId: 'file-html', versionId: 'ver-2' } },
    { label: 'another version', ids: { fileId: 'file-png', versionId: 'ver-1' } },
    { label: 'a missing file ID', ids: { versionId: 'ver-2' } },
    { label: 'a missing version ID', ids: { fileId: 'file-png' } },
    { label: 'no IDs', ids: {} },
  ])('refuses a signed descriptor with $label and keeps its credentials private', async ({ ids }) => {
    const descriptor = {
      source: 'signed',
      url: USERINFO_URL,
      headers: { 'x-storage-auth': FAKE_BEARER },
      ...ids,
    } as DownloadMountDescriptor;
    const proxyUrl = vi.fn(() => '/raw/file-png');
    const { mount, diagnostics } = mountWith(fakeFiles(async () => descriptor), { ...signing, proxyUrl });
    const response = await mount.describe({ fileId: 'file-png', versionId: 'ver-2', ctx: OWNER });
    const body = await response.text();

    expect(response.status).toBe(500);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(JSON.parse(body)).toEqual({
      ok: false,
      error: { code: 'FILEFN_DOWNLOAD_UNAVAILABLE', message: 'The download is unavailable' },
    });
    expectNoSecrets(body);
    expectNoSecrets(JSON.stringify(diagnostics));
    expect(diagnostics).toEqual([{
      operation: 'describe',
      outcome: 'error',
      reason: 'descriptor-target-mismatch',
      fileId: 'file-png',
      versionId: 'ver-2',
      correlationId: undefined,
      status: 500,
      code: 'FILEFN_DOWNLOAD_UNAVAILABLE',
      message: 'The download is unavailable',
    }]);
    expect(proxyUrl).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'a missing URL', address: {} },
    { label: 'an empty URL', address: { url: '' } },
    { label: 'a whitespace-only URL', address: { url: ' ' } },
    { label: 'a non-string URL', address: { url: 12 } },
  ])('refuses a signed descriptor with $label', async ({ address }) => {
    const files = fakeFiles(async (fileId, versionId) => ({
      source: 'signed', fileId, versionId, ...address,
    }) as DownloadMountDescriptor);
    const proxyUrl = vi.fn(() => '/raw/file-png');
    const { mount, diagnostics } = mountWith(files, { ...signing, proxyUrl });
    const response = await mount.describe({ fileId: 'file-png', versionId: 'ver-2', ctx: OWNER });

    expect(response.status).toBe(500);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({
      ok: false,
      error: { code: 'FILEFN_DOWNLOAD_UNAVAILABLE', message: 'The download is unavailable' },
    });
    expect(diagnostics).toMatchObject([{ operation: 'describe', outcome: 'error', reason: 'descriptor-url-invalid' }]);
    expect(proxyUrl).not.toHaveBeenCalled();
  });

  it('reuses the version check when storage cannot sign', async () => {
    const files = fakeFiles(async () => ({ source: 'proxy' }));
    const { mount } = mountWith(files, signing);

    expect((await mount.describe({ fileId: 'file-png', ctx: OWNER })).status).toBe(200);
    expect(files.getFile).toHaveBeenCalledTimes(1);
    expect(files.getVersion).toHaveBeenCalledTimes(1);
  });
});

describe('download mount failures', () => {
  const leakyError = () =>
    new Error(`GET ${USERINFO_URL} failed: Authorization: Bearer ${FAKE_BEARER}; see /internal/object?token=${FAKE_QUERY_TOKEN}`);

  it.each([
    { operation: 'describe' as const, stage: 'file lookup', reportedFileId: '[REDACTED]' },
    { operation: 'describe' as const, stage: 'version lookup', reportedFileId: '[REDACTED]' },
    // The file is confirmed by then, so its ID is reported.
    { operation: 'describe' as const, stage: 'signing', reportedFileId: 'file-png' },
  ])('answers a storage failure during $stage in $operation with a generic error and controlled diagnostic', async ({ operation, stage, reportedFileId }) => {
    const files = fakeFiles(async () => {
      throw leakyError();
    });
    if (stage === 'file lookup') files.getFile.mockRejectedValueOnce(leakyError());
    if (stage === 'version lookup') files.getVersion.mockRejectedValueOnce(leakyError());
    const { mount, diagnostics } = mountWith(files, {
      signerGuaranteesSafeHeaders: true,
      signerEnforcesAttachment: true,
    });
    const response = await mount[operation]({ fileId: 'file-png', ctx: OWNER, requestId: 'req-9', correlationId: 'host-9' });
    const body = await response.text();

    expect(files.getVersion).toHaveBeenCalledTimes(stage === 'file lookup' ? 0 : 1);
    expect(files.getDownloadUrl).toHaveBeenCalledTimes(stage === 'signing' ? 1 : 0);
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
        reason: undefined,
        fileId: reportedFileId,
        versionId: undefined,
        correlationId: 'host-9',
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


  it('keeps credentials sent in place of identifiers out of describe diagnostics', async () => {
    const { mount, diagnostics } = mountWith(fakeFiles());
    const untrusted = [USERINFO_URL, FAKE_BEARER, `file_${FAKE_QUERY_TOKEN}`];
    for (const value of untrusted) {
      await mount.describe({ fileId: value, versionId: value, ctx: OWNER, requestId: value });
    }
    await mount.describe({ fileId: 'file-png', ctx: OWNER, requestId: FAKE_BEARER, correlationId: USERINFO_URL });

    expectNoSecrets(JSON.stringify(diagnostics));
    expect(diagnostics).toHaveLength(4);
    for (const diagnostic of diagnostics.slice(0, 3)) {
      expect(diagnostic).toMatchObject({ outcome: 'error', fileId: '[REDACTED]', versionId: '[REDACTED]' });
      expect(diagnostic).not.toHaveProperty('requestId');
    }
    expect(diagnostics[3]).toMatchObject({ outcome: 'proxy', fileId: 'file-png', correlationId: '[REDACTED]' });
  });

  it.each([
    { label: 'server', fileId: 'file_00000000000000000000' },
    { label: 'client SDK', fileId: `file_${'0'.repeat(32)}` },
  ])('redacts unverified IDs that resemble $label-generated identifiers', async ({ fileId }) => {
    const { mount, diagnostics } = mountWith(fakeFiles());
    const ids = {
      fileId,
      versionId: 'ver_00000000000000000001',
      correlationId: '00000000-0000-4000-8000-000000000001',
    };
    expect((await mount.describe({ ...ids, ctx: OWNER })).status).toBe(403);
    expect(diagnostics).toMatchObject([{
      outcome: 'error',
      fileId: '[REDACTED]',
      versionId: '[REDACTED]',
      correlationId: ids.correlationId,
    }]);
  });

  it.each([
    { outcome: 'signed', status: 200 },
    { outcome: 'error', status: 500 },
  ])('keeps the initial request metadata for the $outcome diagnostic', async ({ outcome, status }) => {
    const ids = { fileId: 'file-png', versionId: 'ver-2', correlationId: 'host-2' };
    const request = { ...ids, ctx: OWNER, requestId: 'req-2' };
    const files = fakeFiles();
    files.getVersion.mockImplementationOnce(async () => {
      await Promise.resolve();
      Object.assign(request, { fileId: 'file-html', versionId: 'ver-3', correlationId: 'host-3', requestId: 'req-3' });
      return { fileId: ids.fileId, versionId: ids.versionId, canStream: true };
    });
    if (outcome === 'error') files.getDownloadUrl.mockRejectedValueOnce(leakyError());
    const { mount, diagnostics } = mountWith(files, {
      signerGuaranteesSafeHeaders: true,
      signerEnforcesAttachment: true,
    });

    const response = await mount.describe(request);
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ requestId: 'req-2' });
    expect(diagnostics).toMatchObject([{ outcome, ...ids }]);
  });

  it.each(['', ' \t '])('refuses a blank host proxy address (%j)', async (url) => {
    const { mount, diagnostics } = mountWith(fakeFiles(), { proxyUrl: () => url });
    const response = await mount.describe({ fileId: 'file-png', ctx: OWNER });

    expect(response.status).toBe(500);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({
      ok: false,
      error: { code: 'FILEFN_DOWNLOAD_UNAVAILABLE', message: 'The download is unavailable' },
    });
    expect(diagnostics).toMatchObject([{ outcome: 'error', reason: 'descriptor-url-invalid' }]);
  });

  it('reports the longest client-chosen file ID once the file is found', async () => {
    const fileId = `file_${'A'.repeat(64)}`;
    const files = fakeFiles();
    files.getFile.mockResolvedValueOnce({ currentVersionId: 'ver-1' });
    files.getVersion.mockResolvedValueOnce({ fileId, versionId: 'ver-1', canStream: true });
    const { mount, diagnostics } = mountWith(files);

    expect((await mount.describe({ fileId, ctx: OWNER })).status).toBe(200);
    expect(diagnostics[0]).toMatchObject({ outcome: 'proxy', fileId });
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
      expect((await asyncRejectMount.describe({ fileId: 'file-png', ctx: OWNER })).status).toBe(200);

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

  async function uploadHtml() {
    rootDir = await mkdtemp(join(tmpdir(), 'filefn-download-mount-describe-'));
    const policy = { ...DOCS_POLICY, contentTypes: ['text/html'], visibility: 'shared' as const };
    const fileFn = makeLocalFileFn(rootDir, 'download_mount_describe_test', [policy]);
    const asHtml: typeof fileFn = {
      ...fileFn,
      createUploadSession: (input, ctx) => fileFn.createUploadSession({ ...input, mimeType: 'text/html' }, ctx),
    };
    const file = await uploadText(asHtml, OWNER, 'fixture.html', HTML_FIXTURE);
    return { files: fileFn.services.downloads, file };
  }

  it('describes the proxy for an authorised reader of a tenant-shared file', async () => {
    const { files, file } = await uploadHtml();

    const sameTenantPeer: Ctx = { principalId: 'peer', tenantId: 'tenant-1' };
    const { mount, diagnostics } = mountWith(files, { signerGuaranteesSafeHeaders: true });

    // Local storage cannot sign, so the unsigned fallback points at the host's proxy.
    const descriptor = await mount.describe({ fileId: file.fileId, ctx: sameTenantPeer, disposition: 'inline' });
    expect(descriptor.status).toBe(200);
    expect(descriptor.headers.get('Cache-Control')).toBe('no-store');
    expect((await descriptor.json()).data).toEqual({ url: `/app/files/${file.fileId}/raw?disposition=inline` });
    expect(diagnostics[0]).toMatchObject({ outcome: 'proxy', reason: 'storage-cannot-sign', fileId: file.fileId });

    expect((await mount.describe({ fileId: file.fileId, ctx: STRANGER, disposition: 'inline' })).status).toBe(403);
    expect(diagnostics.at(-1)).toMatchObject({ outcome: 'error', status: 403, fileId: '[REDACTED]' });
  });

  it('returns 404 in unsigned describe when the FileFn version row is gone', async () => {
    const { files, file } = await uploadHtml();
    // The files row can still point at a version removed mid-delete.
    const stale: typeof files = {
      ...files,
      getFile: async (fileId, ctx) => ({ ...(await files.getFile(fileId, ctx)), currentVersionId: 'ver_removed' }),
    };

    expect((await mountWith(files).mount.describe({ fileId: file.fileId, ctx: OWNER })).status).toBe(200);
    expect((await mountWith(files).mount.describe({ fileId: file.fileId, versionId: 'ver_removed', ctx: OWNER })).status).toBe(404);
    expect((await mountWith(stale).mount.describe({ fileId: file.fileId, ctx: OWNER })).status).toBe(404);
    expect(
      (await mountWith(stale, { signerGuaranteesSafeHeaders: true }).mount.describe({ fileId: file.fileId, ctx: OWNER })).status,
    ).toBe(404);
  });
});
