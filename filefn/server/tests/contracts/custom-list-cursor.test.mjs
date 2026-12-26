// Contract for FILE-106: a host with an `authorizer` lists files with sealed
// cursors only, and does not start without a `listCursorKey`. It runs in this
// package's vitest suite, and from source, with nothing installed or built, on Node 22.15 or later:
//   node --experimental-strip-types --test filefn/server/tests/contracts/custom-list-cursor.test.mjs
import assert from 'node:assert/strict';

if (!process.env.VITEST) await import('./source-hooks.mjs');
const { test } = process.env.VITEST ? await import('vitest') : await import('node:test');
const { createFileFn } = await import('../../src/index.ts');
const { memoryAdapter } = await import('@superfunctions/db/adapters/memory');

const listCursorKey = 'test-list-cursor-key-not-a-real-secret';
const storage = { capabilities: { signedDownloadUrls: true } };
const authorizer = {
  canRead: async (file) => file.fileId.startsWith('file_open'),
  canWrite: async () => false,
  canDelete: async () => false,
};
const reader = { principalId: 'user_reader', tenantId: 'org_a' };

// Newest first: two closed files, an open one, a closed one, an open one.
const rows = ['file_closed_1', 'file_closed_2', 'file_open_1', 'file_closed_3', 'file_open_2'].map((fileId, i) => ({
  fileId,
  ownerId: 'user_owner',
  tenantId: 'org_a',
  visibility: 'private',
  policy: 'docs',
  mimeType: 'text/plain',
  size: 1,
  name: `name-of-${fileId}.txt`,
  metadata: { note: `note-of-${fileId}` },
  currentVersionId: `ver_${fileId}`,
  createdAt: `2026-03-20T00:00:0${9 - i}.000Z`,
  updatedAt: `2026-03-20T00:00:0${9 - i}.000Z`,
}));
const closed = rows.filter((row) => row.fileId.startsWith('file_closed'));

async function seeded(options) {
  const database = memoryAdapter();
  await database.createMany({ model: 'files', data: rows, namespace: 'filefn' });
  return createFileFn({ database, storage, authorizer, listCursorKey, ...options }).services.files;
}

/** A cursor's text and every byte it carries, as text. */
function contents(cursor) {
  return cursor + Buffer.from(cursor, 'base64url').toString('latin1')
    + Buffer.from(cursor.slice(cursor.indexOf('.') + 1), 'base64url').toString('latin1');
}

test('createFileFn needs a valid listCursorKey with an authorizer, and none without', () => {
  const base = { database: memoryAdapter(), storage };
  assert.throws(() => createFileFn({ ...base, authorizer }), /listCursorKey is required with a custom authorizer/);
  assert.throws(() => createFileFn({ ...base, authorizer, listCursorKey: '' }), /at least 32 bytes/);
  assert.throws(() => createFileFn({ ...base, authorizer, listCursorKey: 'test-key-too-short' }), /at least 32 bytes/);
  assert.ok(createFileFn({ ...base, authorizer, listCursorKey }));
  assert.ok(createFileFn(base));
});

test('pages of one scanned file reach every readable file once and show nothing of the others', async () => {
  const files = await seeded({ listScanLimit: 1 });
  const listed = [];
  let cursor;
  let pages = 0;
  do {
    const page = await files.listFiles(reader, { limit: 5, cursor });
    listed.push(...page.files.map((file) => file.fileId));
    cursor = page.nextCursor;
    if (cursor) assert.match(cursor, /^lc1\./);
    const shown = JSON.stringify(page) + (cursor ? contents(cursor) : '');
    for (const row of closed) {
      for (const value of [row.fileId, row.updatedAt, row.name, row.metadata.note]) assert.ok(!shown.includes(value));
    }
    pages += 1;
  } while (cursor && pages < 20);
  assert.equal(cursor, undefined);
  assert.equal(pages, rows.length);
  assert.deepEqual(listed, ['file_open_1', 'file_open_2']);
});

test('a sealed cursor resumes only for its caller, unchanged', async () => {
  const files = await seeded({ listScanLimit: 2 });
  const ids = async (ctx, cursor) => (await files.listFiles(ctx, { limit: 5, cursor })).files.map((file) => file.fileId);
  const { nextCursor } = await files.listFiles(reader, { limit: 5 });
  assert.deepEqual(await ids(reader, nextCursor), ['file_open_1']);
  // Every refused cursor lists from the start: the two closed files, so nothing.
  assert.deepEqual(await ids({ ...reader, principalId: 'user_other' }, nextCursor), []);
  assert.deepEqual(await ids({ ...reader, tenantId: 'org_b' }, nextCursor), []);
  const middle = Math.floor(nextCursor.length / 2);
  const changed = nextCursor[middle] === 'A' ? 'B' : 'A';
  assert.deepEqual(await ids(reader, nextCursor.slice(0, middle) + changed + nextCursor.slice(middle + 1)), []);
});
