import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { createLocalStorageAdapter } from '@superfunctions/storage-local';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DOCS_POLICY } from '../../tests/local-storage-harness.js';
import { createFileFn, type FileFn, type UploadSession } from '../index.js';

const owner = { principalId: 'test-owner' };
const namespace = 'completion_replay';
const fileId = 'file_replay_test';
const bytes = 'test upload';

function request(app: FileFn, path: string, init?: RequestInit) {
  return app.router.handle(new Request(`http://localhost/upload/${path}`, init));
}

async function initUpload(app: FileFn, key = 'test-upload-key'): Promise<string> {
  const response = await request(app, 'init', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-idempotency-key': key },
    body: JSON.stringify({ policy: DOCS_POLICY.name, fileId, fileName: 'note.txt', size: bytes.length, mimeType: 'text/plain' }),
  });
  expect(response?.status).toBe(200);
  return (await response!.json()).data.uploadSessionId;
}

function complete(app: FileFn, uploadSessionId: string) {
  return request(app, `${uploadSessionId}/complete`, { method: 'POST' });
}

async function completionData(response: Response | null) {
  expect(response?.status).toBe(200);
  return (await response!.json()).data;
}

describe('upload completion session binding', () => {
  let rootDir: string;
  let database: ReturnType<typeof memoryAdapter>;

  beforeEach(async () => {
    database = memoryAdapter();
    rootDir = await mkdtemp(join(tmpdir(), 'filefn-completion-replay-'));
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await rm(rootDir, { recursive: true, force: true });
  });

  function startServer() {
    return createFileFn({
      database,
      storage: createLocalStorageAdapter({ rootDir }),
      namespace,
      policies: [DOCS_POLICY],
      auth: { resolveSession: async () => owner },
    });
  }

  function sessionQuery(uploadSessionId: string) {
    return { model: 'uploadSessions', namespace, where: [{ field: 'uploadSessionId', operator: 'eq' as const, value: uploadSessionId }] };
  }

  async function stage(app: FileFn, key?: string) {
    const uploadSessionId = await initUpload(app, key);
    const response = await request(app, `${uploadSessionId}/parts/1`, {
      method: 'PUT',
      headers: { 'content-length': String(bytes.length) },
      body: bytes,
    });
    expect(response?.status).toBe(200);
    return uploadSessionId;
  }

  async function startStagedServer() {
    const app = startServer();
    return { app, uploadSessionId: await stage(app) };
  }

  async function completeReplacement(app: FileFn) {
    const uploadSessionId = await stage(app, 'test-replacement-key');
    return completionData(await complete(app, uploadSessionId));
  }

  async function expectPublishedRows(versionIds: string[]) {
    const files = await database.findMany({ model: 'files', namespace });
    const versions = await database.findMany<{ versionId: string }>({ model: 'fileVersions', namespace });
    expect(files).toHaveLength(versionIds.length ? 1 : 0);
    expect(versions.map(({ versionId }) => versionId).sort()).toEqual([...versionIds].sort());
  }

  async function persistedCompletion(uploadSessionId: string) {
    const row = await database.findOne<UploadSession>(sessionQuery(uploadSessionId));
    expect(row).toMatchObject({ status: 'completed', fileId, completionVersionId: expect.any(String) });
    return { uploadSessionId, fileId, versionId: row!.completionVersionId! };
  }

  it('completion-lost-response-replay-names-session', async () => {
    const { app: original, uploadSessionId } = await startStagedServer();
    await complete(original, uploadSessionId); // The caller never sees the response.
    const expected = await persistedCompletion(uploadSessionId);

    const restarted = startServer();
    const replaySessionId = await initUpload(restarted);
    expect(replaySessionId).toBe(uploadSessionId);
    const status = await request(restarted, `${replaySessionId}/status`);
    expect(status?.status).toBe(200);
    expect((await status!.json()).data.status).toBe('completed');
    const replay = await completionData(await complete(restarted, replaySessionId));
    // These ID comparisons are the binding check in @filefn/client 0.4.2.
    expect(replay).toEqual({ uploadSessionId: replaySessionId, fileId, versionId: expected.versionId });
    await expectPublishedRows([expected.versionId]);

    const replacement = await completeReplacement(restarted);
    expect(replacement.versionId).not.toBe(expected.versionId);
    expect(await restarted.getFile({ fileId }, owner)).toMatchObject({ currentVersionId: replacement.versionId });
    expect(await completionData(await complete(restarted, replaySessionId))).toEqual(expected);
    await expectPublishedRows([expected.versionId, replacement.versionId]);
  });

  it('first-completion-names-session', async () => {
    const { app, uploadSessionId } = await startStagedServer();
    const completed = await completionData(await complete(app, uploadSessionId));
    expect(completed).toEqual(await persistedCompletion(uploadSessionId));
  });

  it('concurrent-completion-loser-names-session', async () => {
    const { app, uploadSessionId } = await startStagedServer();
    const allowCommit = Promise.withResolvers<void>();
    const beforeCommit = Promise.withResolvers<void>();
    const update = database.update.bind(database);
    vi.spyOn(database, 'update').mockImplementation(async (params) => {
      if (params.model === 'uploadSessions' && params.data.status === 'completed') {
        beforeCommit.resolve();
        await allowCommit.promise;
      }
      return update(params);
    });

    const first = complete(app, uploadSessionId);
    await Promise.race([beforeCommit.promise, first]);
    const lookup = vi.spyOn(database, 'findOne');
    const second = complete(startServer(), uploadSessionId);
    try {
      // Let the second request reach the session lookup while the first holds the claim.
      await vi.waitFor(() => expect(lookup).toHaveBeenCalledWith(sessionQuery(uploadSessionId)));
    } finally {
      allowCommit.resolve();
    }
    const [winner, loser] = await Promise.all([first, second]);
    const expected = await persistedCompletion(uploadSessionId);
    expect(await completionData(winner)).toEqual(expected);
    expect(await completionData(loser)).toEqual(expected);
    await expectPublishedRows([expected.versionId]);
  });

  it('legacy-completed-session-without-version-omits-session', async () => {
    const { app, uploadSessionId } = await startStagedServer();
    await completionData(await complete(app, uploadSessionId));
    await database.update({ ...sessionQuery(uploadSessionId), data: { completionVersionId: null } });
    const replacement = await completeReplacement(app);

    const replay = await completionData(await complete(startServer(), uploadSessionId));
    expect(replay).toStrictEqual({ fileId, versionId: replacement.versionId });
  });

  it('expired-uncompleted-replay-refused-from-persisted-row', async () => {
    const { app, uploadSessionId } = await startStagedServer();
    const row = await database.findOne<UploadSession>(sessionQuery(uploadSessionId));
    vi.setSystemTime(Date.parse(row!.expiresAt) + 1);

    for (const server of [app, startServer()]) {
      expect(await initUpload(server)).toBe(uploadSessionId);
      const response = await complete(server, uploadSessionId);
      expect(response?.status).toBe(410);
      const envelope = await response!.json();
      expect(envelope.error.code).toBe('FILEFN_UPLOAD_EXPIRED');
      expect(envelope).not.toHaveProperty('data');
    }
    await expectPublishedRows([]);
  });
});
