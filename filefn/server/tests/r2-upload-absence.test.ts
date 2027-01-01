import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { describe, expect, it } from 'vitest';
import { createR2StorageAdapter } from '../../../packages/storage-r2/src/adapter.js';
import { createFileFn, type UploadSession } from '../src/index.js';
import { DOCS_POLICY } from './local-storage-harness.js';

const uploadId = 'test-upload';

/** Sweeps an expired multipart upload whose abort R2 answers with a 404 and `fields` in its `root` element. */
async function sweep(fields: string, root = 'Error') {
  const database = memoryAdapter();
  const storage = createR2StorageAdapter({
    accountId: 'test-account', bucket: 'test-bucket', accessKeyId: 'test-access-key', secretAccessKey: 'test-secret-key',
    fetch: async (url, { method }) => {
      if (method === 'POST') {
        return new Response(`<InitiateMultipartUploadResult><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`);
      }
      return url.includes(`uploadId=${uploadId}`)
        ? new Response(`<${root}>${fields}</${root}>`, { status: 404 })
        : new Response(null, { status: 204 });
    },
  });
  const app = createFileFn({ database, storage, policies: [DOCS_POLICY] });
  const { uploadSessionId } = await app.createUploadSession(
    { policy: DOCS_POLICY.name, fileName: 'test.txt', mimeType: 'text/plain', size: 10 }, { principalId: 'test-owner' },
  );
  const query = {
    model: 'uploadSessions', namespace: 'filefn',
    where: [{ field: 'uploadSessionId', operator: 'eq' as const, value: uploadSessionId }],
  };
  expect(await database.findOne<UploadSession>(query)).toMatchObject({ storageUploadId: uploadId });
  await database.update({ ...query, data: { expiresAt: new Date(0).toISOString() } });
  const { deletedSessions } = await app.cleanupExpiredSessions();
  return { deletedSessions, session: await database.findOne<UploadSession>(query) };
}

describe.each([['plain', 'NoSuchUpload'], ['CDATA', '<![CDATA[NoSuchUpload]]>']])('R2 upload cleanup with a %s error code', (kind, code) => {
  // A code in CDATA never counted on its own, so such an answer must name the upload.
  it('drops the session for an answer that names nothing only when the code is plain', async () => {
    const { deletedSessions, session } = await sweep(`<Code>${code}</Code>`);
    expect(deletedSessions).toBe(kind === 'plain' ? 1 : 0);
    if (kind === 'plain') expect(session).toBeNull();
    else expect(session).toMatchObject({ storageUploadId: uploadId });
  });

  it.each([
    ['names this upload', `<UploadId>${uploadId}</UploadId>`],
    ['names this upload and bucket', `<BucketName>test-bucket</BucketName><UploadId>${uploadId}</UploadId>`],
    ['has ">" in a quoted attribute', `<UploadId note="a>b">${uploadId}</UploadId>`],
  ])('drops the session when the answer %s', async (_label, fields) => {
    expect(await sweep(`<Code>${code}</Code>${fields}`)).toEqual({ deletedSessions: 1, session: null });
  });

  it.each([
    ['names another upload', '<UploadId>test-other</UploadId>'],
    ['names this upload in another bucket', `<BucketName>test-other</BucketName><UploadId>${uploadId}</UploadId>`],
    ['has no closing tag', '<UploadId>test-other'],
    ['has a closing tag with another prefix', '<UploadId>test-other</s3:UploadId>'],
    ['hides another upload behind a nested match', `<Details><UploadId>${uploadId}</UploadId></Details><UploadId>test-other</UploadId>`],
    ['names another upload only in a nested error', '<Error><UploadId>test-other</UploadId></Error>'],
    ['names another upload only in a nested element', '<Details><UploadId>test-other</UploadId></Details>'],
    ['has an unclosed quote', '<UploadId note="a>test-other</UploadId>'],
    ['names another upload in a second error', '</Error><Error><UploadId>test-other</UploadId>'],
    ['names two uploads', `<UploadId>${uploadId}</UploadId><UploadId>test-other</UploadId>`],
  ])('keeps the session and its upload ID when the answer %s', async (_label, fields) => {
    const { deletedSessions, session } = await sweep(`<Code>${code}</Code>${fields}`);
    expect(deletedSessions).toBe(0);
    expect(session).toMatchObject({ storageUploadId: uploadId });
  });

  it.each([
    ['has no Error element', `<Code>${code}</Code><UploadId>${uploadId}</UploadId>`, 'Response'],
    ['has only a nested code, beside an empty one', `<Code/><Details><Code>${code}</Code><UploadId>test-other</UploadId></Details>`, 'Error'],
    ['has only a nested code', `<Details><Code>${code}</Code><UploadId>test-other</UploadId></Details>`, 'Error'],
  ])('keeps the session and its upload ID when the answer %s', async (_label, fields, root) => {
    const { deletedSessions, session } = await sweep(fields, root);
    expect(deletedSessions).toBe(0);
    expect(session).toMatchObject({ storageUploadId: uploadId });
  });
});

// `&#X55;` is not a reference XML knows (only a small x is), so these codes have no single reading.
it.each([
  ['CDATA', 'the key', '<![CDATA[NoSuch]]>&#X55;pload', '<Key>test-key</Key>'],
  ['CDATA', 'this upload', '<![CDATA[NoSuch]]>&#X55;pload', `<UploadId>${uploadId}</UploadId>`],
  ['plain', 'only the key', 'NoSuch&#X55;pload', '<Key>test-key</Key>'],
  ['plain', 'this upload', 'NoSuch&#X55;pload', `<UploadId>${uploadId}</UploadId>`],
])('keeps the session when an unreadable %s code comes with %s', async (_kind, _label, code, fields) => {
  const { deletedSessions, session } = await sweep(`<Code>${code}</Code>${fields}`);
  expect(deletedSessions).toBe(0);
  expect(session).toMatchObject({ storageUploadId: uploadId });
});

it.each(['<Code/>', '<Code></Code>'])('keeps the session when the answer has an empty code: %s', async (code) => {
  expect((await sweep(code)).session).toMatchObject({ storageUploadId: uploadId });
});

// Holds `&AMP;` literally: XML must write it as `&amp;AMP;`, and does not know `&AMP;`.
const storageKey = 'test-object&AMP;key';
const escapedKey = 'test-object&amp;AMP;key';

/** Deletes a file whose object delete R2 answers with a 404 and `fields`, and returns the objects still recorded. */
async function recordedAfterDelete(fields: string, key = storageKey) {
  const database = memoryAdapter();
  const storage = createR2StorageAdapter({
    accountId: 'test-account', bucket: 'test-bucket', accessKeyId: 'test-access-key', secretAccessKey: 'test-secret-key',
    fetch: async (_url, { method }) => method === 'DELETE'
      ? new Response(`<Error>${fields}</Error>`, { status: 404 })
      : new Response(null, { headers: { 'content-length': '10' } }),
  });
  const { files } = createFileFn({ database, storage, policies: [DOCS_POLICY] }).services;
  const { file } = await files.importObject({
    storageKey: key, tenantId: null, principalId: 'test-owner', policy: DOCS_POLICY.name, fileName: 'test.txt', mimeType: 'text/plain', size: 10,
  });
  await files.deleteFile(file.fileId, { principalId: 'test-owner' });
  const records = await database.findMany<{ storageKey: string }>({ model: 'fileArtifacts', namespace: 'filefn' });
  return records.map((record) => record.storageKey);
}

describe.each([['plain', 'NoSuchKey'], ['CDATA', '<![CDATA[NoSuchKey]]>']])('R2 file deletion with a %s error code', (kind, code) => {
  it.each([
    ['names nothing', '', kind === 'plain' ? [] : [storageKey]],
    ['names this object', `<Key>${escapedKey}</Key>`, []],
    ['names this object and bucket', `<BucketName>test-bucket</BucketName><Key>${escapedKey}</Key>`, []],
    ['names this object in another bucket', `<BucketName>test-other</BucketName><Key>${escapedKey}</Key>`, [storageKey]],
    ['names only another bucket', '<BucketName>test-other</BucketName>', [storageKey]],
    ['names a key with an unknown reference', `<Key>${storageKey}</Key>`, [storageKey]],
    ['names another object', '<Key>test-other-key</Key>', [storageKey]],
    ['names another object only in a nested error', '<Error><Key>test-other-key</Key></Error>', [storageKey]],
    ['names two objects', `<Key>${escapedKey}</Key><Key>test-other-key</Key>`, [storageKey]],
    ['has no closing tag', '<Key>test-other-key', [storageKey]],
  ])('keeps the record unless this object is gone, when the answer %s', async (_label, fields, recorded) => {
    expect(await recordedAfterDelete(`<Code>${code}</Code>${fields}`)).toEqual(recorded);
  });

  it.each([
    ['a carriage return in text', 'test\robject', '<Key>test\robject</Key>', false],
    ['a carriage return in CDATA', 'test\robject', '<Key><![CDATA[test\robject]]></Key>', false],
    ['a carriage return and line feed', 'test\r\nobject', '<Key>test\r\nobject</Key>', false],
    ['a carriage return as a reference', 'test\robject', '<Key>test&#13;object</Key>', true],
    ['a reference with an upper-case X', 'test-object', '<Key>test&#X2D;object</Key>', false],
    ['a reference with a lower-case x', 'test-object', '<Key>test&#x2D;object</Key>', true],
    ['a written-out "]]>"', 'test]]>object', '<Key>test]]>object</Key>', false],
    ['an escaped "]]>"', 'test]]>object', '<Key>test]]&gt;object</Key>', true],
  ])('drops the record only for a name with one reading: %s', async (_label, key, fields, gone) => {
    expect(await recordedAfterDelete(`<Code>${code}</Code>${fields}`, key)).toEqual(gone ? [] : [key]);
  });
});

it.each([
  ['CDATA', 'this object', '<![CDATA[NoSuch]]>&#X4B;ey', `<Key>${escapedKey}</Key>`],
  ['CDATA', 'only an upload', '<![CDATA[NoSuch]]>&#X4B;ey', `<UploadId>${uploadId}</UploadId>`],
  ['plain', 'this object', 'NoSuch&#X4B;ey', `<Key>${escapedKey}</Key>`],
  ['plain', 'only an upload', 'NoSuch&#X4B;ey', `<UploadId>${uploadId}</UploadId>`],
])('keeps the deletion record when an unreadable %s code comes with %s', async (_kind, _label, code, fields) => {
  expect(await recordedAfterDelete(`<Code>${code}</Code>${fields}`)).toEqual([storageKey]);
});
