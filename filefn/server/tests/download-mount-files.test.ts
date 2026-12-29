import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { createRoutedStorageAdapter, type StorageAdapter } from '@superfunctions/storage';
import { createLocalStorageAdapter } from '@superfunctions/storage-local';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFileFn } from '../src/index.js';
import { DOCS_POLICY, makeLocalFileFn, uploadText } from './local-storage-harness.js';

const OWNER = { principalId: 'owner', tenantId: 'tenant-1' };
const STRANGER = { principalId: 'stranger', tenantId: 'tenant-2' };

describe('download mount over FileFn services', () => {
  let rootDir: string | undefined;

  afterEach(async () => {
    if (rootDir) await rm(rootDir, { recursive: true, force: true });
    rootDir = undefined;
  });

  type Changes = Partial<Omit<StorageAdapter, 'capabilities'>> & {
    capabilities?: Partial<StorageAdapter['capabilities']>;
  };

  const namespace = 'download_mount_test';
  const firstText = '<p>First version</p>';
  const secondText = '<p>Second version with new content</p>';

  /** An uploaded HTML file on local storage; `changes` alter its storage target once uploaded. */
  async function uploadHtml(changes?: Changes) {
    rootDir = await mkdtemp(join(tmpdir(), 'filefn-download-mount-'));
    const policy = { ...DOCS_POLICY, contentTypes: ['text/html'], visibility: 'shared' as const };
    const database = memoryAdapter();
    const local = createLocalStorageAdapter({ rootDir });
    const special: StorageAdapter = { ...local };
    const fileFn = changes
      ? createFileFn({
          database,
          // Routed, as a routed adapter has every method whatever the target can do.
          storage: createRoutedStorageAdapter({
            defaultTarget: 'plain',
            adapters: { plain: local, special },
          }),
          namespace,
          policies: [{ ...policy, storageTarget: 'special' }],
          signedUrlTtlSeconds: 120,
        })
      : makeLocalFileFn(rootDir, namespace, [policy]);
    const asHtml: typeof fileFn = {
      ...fileFn,
      createUploadSession: (input, ctx) => fileFn.createUploadSession({ ...input, mimeType: 'text/html' }, ctx),
    };
    const file = await uploadText(asHtml, OWNER, 'fixture.html', firstText);
    // A proxied upload reads its parts back, so a sign-only target starts here.
    Object.assign(special, changes, { capabilities: { ...local.capabilities, ...changes?.capabilities } });
    return { files: fileFn.services.downloads, file, asHtml, database };
  }

  it.each([false, true])("keeps a signer URL that equals FileFn's proxy path (headers: %s)", async (withHeaders) => {
    const headers = withHeaders ? { 'x-storage-auth': 'test-header-credential' } : undefined;
    const signDownloadUrl = vi.fn<NonNullable<StorageAdapter['signDownloadUrl']>>();
    const { files, file, asHtml } = await uploadHtml({ capabilities: { signedDownloadUrls: true }, signDownloadUrl });
    const latest = await uploadText(asHtml, OWNER, 'fixture.html', secondText, 'docs', { fileId: file.fileId });
    const peer = { principalId: 'peer', tenantId: OWNER.tenantId };

    expect(latest.versionId).not.toBe(file.versionId);
    expect(await files.getFile(file.fileId, peer)).toMatchObject({ currentVersionId: latest.versionId });

    for (const [requested, expected, text] of [
      [file.versionId, file.versionId, firstText],
      [undefined, latest.versionId, secondText],
    ] as const) {
      const binding = { fileId: file.fileId, versionId: expected };
      const stored = await asHtml.services.files.getFile(file.fileId, peer, expected);
      const url = requested === undefined
        ? `/proxy/files/${file.fileId}/download`
        : `/proxy/files/${file.fileId}/versions/${requested}/download`;
      signDownloadUrl.mockResolvedValueOnce({ url, headers });
      expect(await files.getVersion(file.fileId, requested, peer)).toEqual({ ...binding, canStream: true });
      expect(await files.getDownloadUrl(file.fileId, requested, peer)).toEqual({
        source: 'signed', ...binding, url, headers,
      });
      expect(signDownloadUrl).toHaveBeenLastCalledWith(expect.objectContaining({
        key: stored.storageKey,
        expiresInSeconds: 120,
        constraints: { responseContentType: 'application/octet-stream' },
      }));

      const result = await files.getDownloadStream(file.fileId, requested, peer);
      expect(result).toMatchObject({
        ...binding, contentType: 'text/html', size: Buffer.byteLength(text), fileName: 'fixture.html',
      });
      expect(await new Response(result.stream).text()).toBe(text);
    }
    expect(signDownloadUrl).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('returns 404 for a removed version (explicit: %s)', async (explicit) => {
    const signDownloadUrl = vi.fn(async () => ({ url: 'https://storage.example.test/download' }));
    const { files, file, database } = await uploadHtml({ capabilities: { signedDownloadUrls: true }, signDownloadUrl });
    // The files row can still point at a version removed mid-delete.
    await database.delete({
      model: 'fileVersions',
      namespace,
      where: [{ field: 'versionId', operator: 'eq', value: file.versionId }],
    });

    const versionId = explicit ? file.versionId : undefined;
    await expect(files.getVersion(file.fileId, versionId, OWNER)).rejects.toMatchObject({ status: 404 });
    await expect(files.getDownloadUrl(file.fileId, versionId, OWNER)).rejects.toMatchObject({ status: 404 });
    await expect(files.getDownloadStream(file.fileId, versionId, OWNER)).rejects.toMatchObject({ status: 404 });
    expect(signDownloadUrl).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'mismatched readable file ID', model: 'files', field: 'fileId', id: 'different-id', caller: OWNER },
    { name: 'mismatched unreadable file ID', model: 'files', field: 'fileId', id: 'different-id', caller: STRANGER },
    { name: 'mismatched version ID', model: 'fileVersions', field: 'versionId', id: 'different-id', caller: OWNER },
    { name: 'explicit empty version ID', model: 'fileVersions', field: 'versionId', id: '', caller: OWNER },
  ] as const)('returns 404 for a $name', async ({ model, field, id, caller }) => {
    const signDownloadUrl = vi.fn(async () => ({ url: 'https://storage.example.test/download' }));
    const openDownloadStream = vi.fn(async () => new ReadableStream());
    const { files, file, database } = await uploadHtml({
      capabilities: { signedDownloadUrls: true },
      signDownloadUrl,
      openDownloadStream,
    });
    const findOne = database.findOne.bind(database);
    database.findOne = (query) => findOne(query.model === model ? {
      ...query,
      where: [{ field, operator: 'eq', value: file[field] }],
    } : query);

    const requested = { fileId: file.fileId, versionId: file.versionId, [field]: id };
    if (field === 'fileId') {
      await expect.soft(files.getFile(requested.fileId, caller)).rejects.toMatchObject({ status: 404 });
    }
    await expect.soft(files.getVersion(requested.fileId, requested.versionId, caller)).rejects.toMatchObject({ status: 404 });
    await expect.soft(files.getDownloadUrl(requested.fileId, requested.versionId, caller)).rejects.toMatchObject({ status: 404 });
    await expect.soft(files.getDownloadStream(requested.fileId, requested.versionId, caller)).rejects.toMatchObject({ status: 404 });
    expect(signDownloadUrl).not.toHaveBeenCalled();
    expect(openDownloadStream).not.toHaveBeenCalled();
  });

  it.each([false, true])('denies callers in another tenant before accessing storage (explicit: %s)', async (explicit) => {
    const signDownloadUrl = vi.fn(async () => ({ url: 'https://storage.example.test/download' }));
    const openDownloadStream = vi.fn(async () => new ReadableStream());
    const { files, file } = await uploadHtml({
      capabilities: { signedDownloadUrls: true },
      signDownloadUrl,
      openDownloadStream,
    });

    const versionId = explicit ? file.versionId : undefined;
    await expect(files.getVersion(file.fileId, versionId, STRANGER)).rejects.toMatchObject({ status: 403 });
    await expect(files.getDownloadUrl(file.fileId, versionId, STRANGER)).rejects.toMatchObject({ status: 403 });
    await expect(files.getDownloadStream(file.fileId, versionId, STRANGER)).rejects.toMatchObject({ status: 403 });
    expect(signDownloadUrl).not.toHaveBeenCalled();
    expect(openDownloadStream).not.toHaveBeenCalled();
  });

  it('returns a proxy result for local storage that cannot sign', async () => {
    const { files, file } = await uploadHtml();
    expect(await files.getVersion(file.fileId, file.versionId, OWNER)).toMatchObject({ canStream: true });
    expect(await files.getDownloadUrl(file.fileId, file.versionId, OWNER)).toEqual({ source: 'proxy' });
  });

  it('judges streaming by the storage target that holds the file', async () => {
    const signDownloadUrl = vi.fn(async () => ({ url: 'https://storage.example.test/download' }));
    const openDownloadStream = vi.fn(async () => new ReadableStream());
    const { files, file } = await uploadHtml({
      capabilities: { signedDownloadUrls: true, proxyStreamingDownload: false },
      openDownloadStream,
      signDownloadUrl,
    });
    expect(await files.getVersion(file.fileId, file.versionId, OWNER)).toEqual({
      fileId: file.fileId, versionId: file.versionId, canStream: false,
    });
    expect(await files.getDownloadUrl(file.fileId, file.versionId, OWNER)).toMatchObject({
      source: 'signed', fileId: file.fileId, versionId: file.versionId,
    });
    await expect(files.getDownloadStream(file.fileId, file.versionId, OWNER))
      .rejects.toThrow('Storage adapter does not support streaming');
    expect(openDownloadStream).not.toHaveBeenCalled();
  });

  it('uses the replacement version’s recorded target and reads the file once for a current stream', async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'filefn-download-mount-'));
    const database = memoryAdapter();
    const findOne = vi.spyOn(database, 'findOne');
    const original = createLocalStorageAdapter({ rootDir: join(rootDir, 'original') });
    const replacement = createLocalStorageAdapter({ rootDir: join(rootDir, 'replacement') });
    const signedUrl = 'https://replacement.example.test/download';
    const signDownloadUrl = vi.fn(async (_input: { key: string }) => ({ url: signedUrl }));
    const fileFn = createFileFn({
      database,
      storage: createRoutedStorageAdapter({ adapters: { original, replacement } }),
      policies: [
        { ...DOCS_POLICY, storageTarget: 'original' },
        { ...DOCS_POLICY, name: 'replacement', storageTarget: 'replacement' },
      ],
    });
    const { fileId, versionId: originalId } = await uploadText(fileFn, OWNER, 'fixture.txt', firstText);
    const { versionId } = await uploadText(fileFn, OWNER, 'fixture.txt', secondText, 'replacement', { fileId });
    original.capabilities = { ...original.capabilities, proxyStreamingDownload: false };
    original.openDownloadStream = undefined;
    replacement.capabilities = { ...replacement.capabilities, signedDownloadUrls: true };
    replacement.signDownloadUrl = signDownloadUrl;

    const { downloads, files } = fileFn.services;
    const stored = await files.getFile(fileId, OWNER, versionId);
    expect(stored.policy).toBe('docs');
    expect(await downloads.getVersion(fileId, originalId, OWNER)).toEqual({ fileId, versionId: originalId, canStream: false });
    expect(await downloads.getDownloadUrl(fileId, originalId, OWNER)).toEqual({ source: 'proxy' });
    expect.soft(await downloads.getVersion(fileId, undefined, OWNER)).toEqual({ fileId, versionId, canStream: true });
    expect.soft(await downloads.getDownloadUrl(fileId, versionId, OWNER)).toMatchObject({
      source: 'signed', fileId, versionId, url: signedUrl,
    });
    expect.soft(signDownloadUrl).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: stored.storageKey }));

    findOne.mockClear();
    const download = downloads.getDownloadStream(fileId, undefined, OWNER);
    await expect.soft(download).resolves.toMatchObject({ fileId, versionId });
    await expect.soft(download.then(({ stream }) => new Response(stream).text())).resolves.toBe(secondText);
    expect(findOne.mock.calls.filter(([query]) => query.model === 'files')).toHaveLength(1);
  });
});
