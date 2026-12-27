import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { createLocalStorageAdapter } from '@superfunctions/storage-local';
import { describe, expect, it, vi } from 'vitest';
import { createFileFn, filefn, type FileFnServerConfig } from '../src/index.js';

describe('FileFn declaration', () => {
  it('describes seven tables without environment, networking or an adapter', () => {
    const env = process.env;
    const fetch = vi.fn(() => { throw new Error('unexpected fetch'); });
    vi.stubGlobal('fetch', fetch);
    try {
      process.env = {};
      const app = filefn({ namespace: 'test_files' });
      expect(app.config.namespace).toBe('test_files');
      expect(Reflect.get(app, Symbol.for('superfunctions.app'))).toEqual({
        libraryName: 'filefn', packageName: '@filefn/server',
      });
      const { version, schemas } = app.getSchema();
      expect(version).toBeGreaterThan(0);
      expect(schemas.map(({ modelName }) => modelName)).toEqual([
        'files', 'fileVersions', 'uploadSessions', 'uploadParts', 'filePermissions', 'fileShares', 'fileArtifacts',
      ]);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      process.env = env;
      vi.unstubAllGlobals();
    }
  });

  it('refuses different adapters before touching either and requires a database', () => {
    const readAdapter = vi.fn(() => { throw new Error('unexpected database access'); });
    const adapter = () => new Proxy(memoryAdapter(), { get: readAdapter });
    const storage = createLocalStorageAdapter({ rootDir: tmpdir() });

    expect(() => createFileFn({ database: adapter(), db: adapter(), storage })).toThrow('FILEFN_DATABASE_CONFLICT');
    expect(readAdapter).not.toHaveBeenCalled();
    expect(() => createFileFn({ storage })).toThrow('FILEFN_DATABASE_REQUIRED: database is required');
  });

  it.each(['declaration', 'legacy db', 'legacy same adapter'] as const)(
    'uploads, reads and deletes through %s',
    async (setup) => {
      const namespace = 'declaration_test';
      const relatedPaging = setup === 'declaration';
      const app = filefn({ namespace, relatedPaging });
      const schema = app.getSchema();
      const observeRelatedPageWork = vi.fn();
      const database = memoryAdapter({ adapterSchema: schema, observeRelatedPageWork });
      const rootDir = await mkdtemp(join(tmpdir(), 'filefn-declaration-'));
      try {
        const options: FileFnServerConfig = {
          database,
          storage: createLocalStorageAdapter({ rootDir }),
          policies: [{ name: 'text', contentTypes: ['text/plain'], visibility: 'private' }],
        };
        const { database: db, ...legacy } = options;
        const server = setup === 'declaration'
          ? app.createServer(options)
          : createFileFn({ ...legacy, namespace, db, ...(setup === 'legacy same adapter' && { database }) });
        expect(server.getSchema()).toEqual(schema);
        if (relatedPaging) {
          const files = schema.schemas.find(({ modelName }) => modelName === 'files');
          const permissions = schema.schemas.find(({ modelName }) => modelName === 'filePermissions');
          expect(files?.relatedPageIndexes).toEqual([{
            fields: [{ field: 'updatedAt', direction: 'desc' }, { field: 'fileId', direction: 'asc' }],
            unique: true,
          }]);
          expect(permissions?.relatedPageIndexes).toHaveLength(2);
          expect(permissions?.fields.fileId.references).toEqual({ model: 'files', field: 'fileId' });
        }

        const owner = { principalId: 'test-owner', tenantId: 'test-tenant' };
        const body = Buffer.from('hello from FileFn');
        const { uploadSessionId } = await server.createUploadSession({
          policy: 'text', fileName: 'note.txt', mimeType: 'text/plain', size: body.length,
        }, owner);
        const part = await server.services.uploads.uploadPartBytes(uploadSessionId, 1, body, body.length, owner);
        await server.completeUploadPart({ uploadSessionId, partNumber: 1, etag: part.etag, size: part.size }, owner);
        const { fileId } = await server.completeUploadSession({ uploadSessionId }, owner);

        expect((await server.listFiles({}, owner)).files.map((file) => file.fileId)).toEqual([fileId]);
        expect(observeRelatedPageWork).toHaveBeenCalledTimes(relatedPaging ? 1 : 0);
        const { stream } = await server.services.files.getDownloadStream(fileId, undefined, owner);
        expect(await new Response(stream).text()).toBe(body.toString());
        await server.deleteFile({ fileId }, owner);
        await expect(server.getFile({ fileId }, owner)).rejects.toMatchObject({ code: 'FILEFN_NOT_FOUND' });
      } finally {
        await rm(rootDir, { recursive: true, force: true });
      }
    },
  );
});
