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

describe.each([['plain', 'NoSuchUpload'], ['CDATA', '<![CDATA[NoSuchUpload]]>']])('R2 upload cleanup with a %s error code', (_kind, code) => {
  it.each([
    ['names nothing', ''],
    ['names this upload', `<UploadId>${uploadId}</UploadId>`],
    ['has ">" in a quoted attribute', `<UploadId note="a>b">${uploadId}</UploadId>`],
  ])('drops the session when the answer %s', async (_label, fields) => {
    expect(await sweep(`<Code>${code}</Code>${fields}`)).toEqual({ deletedSessions: 1, session: null });
  });

  it.each([
    ['names another upload', '<UploadId>test-other</UploadId>'],
    ['has no closing tag', '<UploadId>test-other'],
    ['has a closing tag with another prefix', '<UploadId>test-other</s3:UploadId>'],
    ['hides another upload behind a nested match', `<Details><UploadId>${uploadId}</UploadId></Details><UploadId>test-other</UploadId>`],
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

it.each(['<Code/>', '<Code></Code>'])('keeps the session when the answer has an empty code: %s', async (code) => {
  expect((await sweep(code)).session).toMatchObject({ storageUploadId: uploadId });
});
