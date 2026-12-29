import { prismaAdapter } from '@superfunctions/db/adapters';
import type { StorageAdapter } from '@superfunctions/storage';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFileFn, getSchema } from '../index.js';

type Row = Record<string, unknown>;

// Matches rows as Prisma Client does: a condition whose value is undefined is
// left out, so it matches every row.
// https://www.prisma.io/docs/orm/prisma-client/special-fields-and-types/null-and-undefined
function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([field, value]) => {
    if (value === undefined) return true;
    if (field === 'AND') return (value as Row[]).every((part) => matches(row, part));
    const stored = row[field] ?? null;
    if (value === null || typeof value !== 'object') return stored === value;
    return Object.entries(value).every(([operator, operand]) => {
      if (operand === undefined) return true;
      if (operator === 'in') return (operand as unknown[]).includes(stored);
      if (operator === 'not') return stored !== operand;
      if (operator === 'lt') return stored !== null && (stored as string) < (operand as string);
      if (operator === 'gt') return stored !== null && (stored as string) > (operand as string);
      throw new Error(`unsupported test operator ${operator}`);
    });
  });
}

function prismaTable() {
  let rows: Row[] = [];
  const find = (where?: Row) => rows.filter((row) => matches(row, where));
  return {
    create: async ({ data }: { data: Row }) => { rows.push({ ...data }); return data; },
    findFirst: async ({ where }: { where?: Row }) => find(where)[0] ?? null,
    findMany: async ({ where }: { where?: Row } = {}) => find(where),
    updateMany: async ({ where, data }: { where?: Row; data: Row }) => {
      const found = find(where);
      for (const row of found) Object.assign(row, data);
      return { count: found.length };
    },
    deleteMany: async ({ where }: { where?: Row }) => {
      const found = new Set(find(where));
      rows = rows.filter((row) => !found.has(row));
      return { count: found.size };
    },
  };
}

const past = new Date(0).toISOString();
const saved = ['test-version-a', 'test-version-b'];
const refusedVersion = 'test-version-refused';

async function setup() {
  const tables = Object.fromEntries(getSchema().schemas.map(({ modelName }) => [modelName, prismaTable()]));
  const deleteObject = vi.fn(async () => undefined);
  const warn = vi.fn();
  const app = createFileFn({
    database: prismaAdapter({
      prisma: tables, provider: 'postgresql', modelMap: Object.fromEntries(Object.keys(tables).map((model) => [model, model])),
    }),
    storage: { name: 'test-storage', capabilities: {}, deleteObject } as unknown as StorageAdapter,
    policies: [{ name: 'docs', contentTypes: ['text/plain'], maxSizeBytes: 100 }],
    observability: { logger: { warn } },
  });
  for (const versionId of [...saved, refusedVersion]) {
    await tables.fileVersions.create({ data: { versionId, fileId: `file-of-${versionId}`, storageKey: `test/${versionId}` } });
  }
  const addSession = (uploadSessionId: string, fields: Row) => tables.uploadSessions.create({ data: {
    uploadSessionId, status: 'pending', policy: 'docs', uploadMode: 'proxy', storageKey: `test/${uploadSessionId}`,
    expiresAt: past, completionClaim: null, ...fields,
  } });
  // Swept after the publication under test: shows that the sweep goes on.
  const addPublication = async (publication: Row, fields: Row = {}) => {
    await addSession('test-publication', {
      status: 'refused', fileId: `file-of-${refusedVersion}`, completionClaim: `${past} test-refused`,
      completionPublication: {
        storageKey: 'test/test-publication', checksumSha256Base64: null, baseVersionId: null, unusedKeys: [], ...publication,
      },
      ...fields,
    });
    await addSession('test-expired', {});
  };
  const versions = async () => (await tables.fileVersions.findMany()).map(({ versionId }) => versionId);
  const sessions = async () => (await tables.uploadSessions.findMany()).map(({ uploadSessionId }) => uploadSessionId);
  return { app, deleteObject, warn, addPublication, versions, sessions };
}

describe('sweep of a publication without a usable version ID', () => {
  let fixture: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => { fixture = await setup(); });

  it.each<[string, Row, Row?]>([
    ['refused, absent', {}],
    ['refused, null', { versionId: null }],
    ['refused, absent with the init flag', { targetAtInit: true }],
    ['refused, absent with a false init flag', { targetAtInit: false }],
    ['refused, text with a false init flag', { versionId: refusedVersion, targetAtInit: false }],
    ['refused, text with a null init flag', { versionId: refusedVersion, targetAtInit: null }],
    ['refused, text with a text init flag', { versionId: refusedVersion, targetAtInit: 'true' }],
    ['deleted file, absent', { fileDeleted: true }, { status: 'completed', completionClaim: 'file-deleted' }],
  ])('keeps every row and object and finishes the sweep: %s', async (_case, publication, fields) => {
    const { app, deleteObject, warn, addPublication, versions, sessions } = fixture;
    await addPublication(publication, fields);

    expect(await app.cleanupExpiredSessions()).toEqual({ deletedSessions: 1, abortedMultipart: 0 });
    expect(await versions()).toEqual([...saved, refusedVersion]);
    expect(await sessions()).toEqual(['test-publication']);
    expect(deleteObject).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('cleanup record could not be read'), expect.objectContaining({ uploadSessionId: 'test-publication' }),
    );
  });
});
