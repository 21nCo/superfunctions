import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { createLocalStorageAdapter } from '@superfunctions/storage-local';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFileFn } from '../src/index.js';
import { replayScopeOf } from '../src/upload-sessions/routes.js';
// The real client sources: the header-key request every published client since the header form sends.
import { createFileFnClient } from '../../client/src/index.js';

const BASE = 'https://filefn.test';
const OWNER = { principalId: 'user-owner' };
const SCOPE = replayScopeOf(OWNER);
const FILE = 'file_00000000ordering1';
const roots: string[] = [];

type Row = Record<string, any>;

beforeEach(() => {
  vi.stubGlobal('navigator', { onLine: true });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

interface Control {
  /** Runs after a row read returns (before the caller sees it). */
  afterFindOne?: (query: { model: string; where?: Array<{ field: string; value: unknown }> }, row: Row | null) => Promise<void> | void;
  /** Runs inside the storage part signer, before it returns. */
  signGate?: () => Promise<void>;
}

/**
 * A FileFn over `database` and the storage under `root`; a second call with
 * the same two reopens the server over the persisted records.
 */
async function createServer(options: { multipart?: boolean; database?: ReturnType<typeof memoryAdapter>; root?: string } = {}) {
  const root = options.root ?? (await mkdtemp(join(tmpdir(), 'filefn-replay-ordering-')));
  if (!options.root) roots.push(root);
  const database = options.database ?? memoryAdapter();
  const control: Control = {};
  const local = createLocalStorageAdapter({ rootDir: root });
  const storage = options.multipart
    ? Object.assign(Object.create(local), {
        capabilities: { ...local.capabilities, signedUploadUrls: true, multipart: true },
        async createMultipartUpload() {
          return { uploadId: 'test-upload-id' };
        },
        async signMultipartUploadPartUrl({ partNumber }: { partNumber: number }) {
          await control.signGate?.();
          return { url: `https://storage.test/part/${partNumber}` };
        },
        async abortMultipartUpload() {},
      })
    : local;
  const gated = Object.assign(Object.create(database), {
    async findOne(query: Parameters<typeof database.findOne>[0]) {
      const row = await database.findOne(query);
      await control.afterFindOne?.(query as any, row as Row | null);
      return row;
    },
  }) as typeof database;
  const fileFn = createFileFn({
    database: gated,
    storage,
    policies: [{ name: 'doc', contentTypes: ['text/plain'], maxSizeBytes: 1024, visibility: 'private' } as any],
    auth: { required: true, resolveSession: async () => OWNER },
  });
  const requests: string[] = [];
  /** Throw from it to lose a response the server already applied. */
  let afterResponse: ((path: string) => void) | undefined;
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input instanceof Request ? input : new URL(String(input), BASE), init);
    const body = init?.body;
    if (body instanceof Blob && !request.headers.has('content-length')) request.headers.set('content-length', String(body.size));
    const path = new URL(request.url).pathname;
    requests.push(`${request.method} ${path}`);
    const response = (await fileFn.router.handle(request)) ?? new Response('no route', { status: 404 });
    afterResponse?.(path);
    return response;
  }) as typeof globalThis.fetch;
  const rows = (model: string) => database.findMany<Row>({ model });
  const session = async (id: string) => (await rows('uploadSessions')).find((row) => row.uploadSessionId === id)!;
  const updateSession = (id: string, data: Row) =>
    database.update({ model: 'uploadSessions', where: [{ field: 'uploadSessionId', operator: 'eq', value: id }], data });
  const init = async (headers: Record<string, string>, body: Record<string, unknown> = {}, fileId = FILE) => {
    const response = await fetch(`${BASE}/upload/init`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ policy: 'doc', fileName: 'a.txt', size: 5, mimeType: 'text/plain', fileId, ...body }),
    });
    const json = await response.json();
    return { status: response.status, data: json.data, error: json.error };
  };
  const client = createFileFnClient({ baseUrl: BASE, fetch, retryOptions: { maxRetries: 0 } });
  const upload = (idempotencyKey?: string, fileId = FILE) =>
    client.uploadFile({ policy: 'doc', file: new File(['hello'], 'a.txt', { type: 'text/plain' }), fileId, idempotencyKey }).done();
  return {
    fileFn, database, root, control, requests, rows, session, updateSession, init, upload, fetch,
    uploads: fileFn.services.uploads,
    loseResponse(match: (path: string) => boolean) {
      afterResponse = (path) => {
        if (!match(path)) return;
        afterResponse = undefined;
        throw new TypeError('fetch failed');
      };
    },
  };
}

function body(text = 'hello'): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

/** Init (header key), one proxy part and completion; returns the session and its result. */
async function completed(server: Awaited<ReturnType<typeof createServer>>, key: string) {
  const created = await server.fileFn.createUploadSession({ policy: 'doc', fileName: 'a.txt', size: 5, mimeType: 'text/plain', fileId: FILE, idempotencyKey: key }, OWNER);
  await server.uploads.uploadPartBytes(created.uploadSessionId, 1, body(), 5, OWNER);
  const result = await server.fileFn.completeUploadSession({ uploadSessionId: created.uploadSessionId }, OWNER);
  return { uploadSessionId: created.uploadSessionId, ...result };
}

/** As an earlier FileFn left a session: its file points at its version, the session never completed. */
async function legacyPublished(server: Awaited<ReturnType<typeof createServer>>, key: string, expiresInMs: number) {
  const done = await completed(server, key);
  await server.database.deleteMany({ model: 'uploadParts', where: [{ field: 'uploadSessionId', operator: 'eq', value: done.uploadSessionId }] });
  await server.updateSession(done.uploadSessionId, {
    status: 'in_progress',
    completionPublication: null,
    completionClaim: null,
    expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
  });
  return done;
}

/** The file delete's first step on a completed session (files/service.ts deleteFile). */
async function markFileDeleted(server: Awaited<ReturnType<typeof createServer>>, uploadSessionId: string) {
  const row = await server.session(uploadSessionId);
  await server.updateSession(uploadSessionId, { completionPublication: { ...row.completionPublication, fileDeleted: true } });
}

describe('a completed replay ordered against a file delete', () => {
  it.each(['fileVersions', 'files'])('never confirms a version whose delete marked the session during its %s read', async (model) => {
    const server = await createServer();
    const done = await completed(server, 'test-ordering-key-0101');
    const publication = (await server.session(done.uploadSessionId)).completionPublication;
    expect((await server.init({ 'x-idempotency-key': 'test-ordering-key-0101', 'x-filefn-replay-scope': SCOPE })).data).toMatchObject({ versionConfirmed: true });

    const markDuring = () => {
      server.control.afterFindOne = async (query) => {
        if (query.model !== model) return;
        server.control.afterFindOne = undefined;
        await markFileDeleted(server, done.uploadSessionId);
      };
    };
    const input = { policy: 'doc', fileName: 'a.txt', size: 5, mimeType: 'text/plain', fileId: FILE, idempotencyKey: 'test-ordering-key-0101' };
    markDuring();
    expect(await server.fileFn.createUploadSession(input, OWNER)).toMatchObject({
      uploadSessionId: done.uploadSessionId,
      status: 'completed',
      versionId: done.versionId,
      versionConfirmed: false,
    });

    // Published clients read the version back on anything but true: every HTTP replay is refused instead.
    for (const headers of [{ 'x-filefn-replay-scope': SCOPE }, {}]) {
      await server.updateSession(done.uploadSessionId, { completionPublication: publication });
      markDuring();
      const replay = await server.init({ 'x-idempotency-key': 'test-ordering-key-0101', ...headers });
      expect(replay.status).toBe(409);
      expect(replay.error.code).toBe('FILEFN_UPLOAD_ALREADY_COMPLETED');
    }
    // The rows are still readable: the delete has only marked the session so far.
    expect(await server.rows('fileVersions')).toHaveLength(1);
    expect(await server.rows('uploadSessions')).toHaveLength(1);
  });

  it('confirms a completed, undeleted session to a write-only owner and leaves the field out when its rows cannot be read', async () => {
    const server = await createServer();
    const done = await completed(server, 'test-ordering-key-0102');
    expect((await server.init({ 'x-idempotency-key': 'test-ordering-key-0102' })).data).toMatchObject({ versionId: done.versionId, versionConfirmed: true });
    server.control.afterFindOne = (query) => {
      if (query.model === 'files') throw new Error('test-files-read-failed');
    };
    const unknown = await server.init({ 'x-idempotency-key': 'test-ordering-key-0102' });
    expect(unknown.data).toMatchObject({ status: 'completed', versionId: done.versionId });
    expect(unknown.data.versionConfirmed).toBeUndefined();
  });

  it('gives a header-key client no upload success for a session a delete marked, even while its version row is readable', async () => {
    const server = await createServer();
    await server.upload('test-ordering-key-0103');
    const [row] = await server.rows('uploadSessions');
    await markFileDeleted(server, row.uploadSessionId);
    server.requests.length = 0;

    await expect(server.upload('test-ordering-key-0103')).rejects.toMatchObject({ code: 'FILEFN_UPLOAD_ALREADY_COMPLETED' });
    expect(server.requests).toEqual(['POST /upload/init']);
    expect(await server.rows('fileVersions')).toHaveLength(1);
  });
});

describe('part signing ordered against the session ending', () => {
  async function pausedSign(change: (server: Awaited<ReturnType<typeof createServer>>, id: string) => Promise<void>) {
    const server = await createServer({ multipart: true });
    const created = await server.fileFn.createUploadSession({ policy: 'doc', fileName: 'a.txt', size: 5, mimeType: 'text/plain', fileId: FILE }, OWNER);
    expect(created.uploadMode).toBe('multipart-signed-url');
    let reached!: () => void;
    const atSigner = new Promise<void>((resolve) => (reached = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    server.control.signGate = async () => {
      server.control.signGate = undefined;
      reached();
      await released;
    };
    const signing = server.uploads.signPart(created.uploadSessionId, 1, 5, OWNER);
    await atSigner;
    await change(server, created.uploadSessionId);
    release();
    return { server, signing, uploadSessionId: created.uploadSessionId };
  }

  it.each([
    ['aborted', 'FILEFN_UPLOAD_ABORTED', async (server: any, id: string) => server.fileFn.abortUploadSession({ uploadSessionId: id }, OWNER)],
    ['past its expiry', 'FILEFN_UPLOAD_EXPIRED', async (server: any, id: string) => server.updateSession(id, { expiresAt: new Date(Date.now() - 1000).toISOString() })],
    ['claimed by a completion', 'FILEFN_UPLOAD_COMPLETION_IN_PROGRESS', async (server: any, id: string) =>
      server.updateSession(id, { status: 'completing', completionClaim: `${new Date().toISOString()} test-claim` })],
    ['completed', 'FILEFN_UPLOAD_ALREADY_COMPLETED', async (server: any, id: string) => server.updateSession(id, { status: 'completed' })],
  ])('discards the URL of a session %s while it was signed', async (_label, code, change) => {
    const { signing } = await pausedSign(change);
    await expect(signing).rejects.toMatchObject({ code });
  });

  it('returns no URL when the session cannot be read again after signing', async () => {
    const { server, signing } = await pausedSign(async (server) => {
      server.control.afterFindOne = (query) => {
        if (query.model === 'uploadSessions') throw new Error('test-session-read-failed');
      };
    });
    await expect(signing).rejects.toThrow('test-session-read-failed');
    server.control.afterFindOne = undefined;
  });

  it('still signs a part for a session that takes parts', async () => {
    const { signing } = await pausedSign(async () => {});
    await expect(signing).resolves.toMatchObject({ url: 'https://storage.test/part/1' });
  });
});

describe('a session an earlier FileFn left partly published', () => {
  it.each([
    ['before its expiry', 3_600_000],
    ['past its expiry', -1000],
  ])('reports its completion decided %s, signs no part, and finishes it under the original session', async (_label, expiresInMs) => {
    const server = await createServer();
    const key = 'test-ordering-key-0301';
    const done = await legacyPublished(server, key, expiresInMs);

    // Signing first: nothing adopted the session yet.
    await expect(server.uploads.signPart(done.uploadSessionId, 1, 5, OWNER)).rejects.toMatchObject({ code: 'FILEFN_UPLOAD_COMPLETION_IN_PROGRESS' });
    const replay = await server.init({ 'x-idempotency-key': key });
    expect(replay.data).toMatchObject({ uploadSessionId: done.uploadSessionId, status: 'in_progress', completionStarted: true });
    expect(await server.uploads.getSessionStatus(done.uploadSessionId, OWNER)).toMatchObject({ status: 'in_progress', completionStarted: true });
    await expect(server.fileFn.completeUploadSession({ uploadSessionId: done.uploadSessionId }, OWNER)).resolves.toMatchObject({
      fileId: done.fileId,
      versionId: done.versionId,
    });
    expect(await server.rows('fileVersions')).toHaveLength(1);
    expect(await server.rows('uploadSessions')).toHaveLength(1);
    expect(await server.rows('uploadParts')).toHaveLength(0);
  });

  it.each(['in_progress', 'pending'])('sends no part for a %s session while its adoption is inconclusive (its object is not confirmed in storage)', async (status) => {
    const server = await createServer();
    const key = 'test-ordering-key-0302';
    const done = await legacyPublished(server, key, 3_600_000);
    await server.updateSession(done.uploadSessionId, { status });
    const row = await server.session(done.uploadSessionId);
    await server.database.deleteMany({ model: 'fileVersions', where: [{ field: 'versionId', operator: 'eq', value: done.versionId }] });
    await rm(join(server.root, row.storageKey), { force: true });

    expect((await server.init({ 'x-idempotency-key': key })).data).toMatchObject({ status: 'in_progress', completionStarted: true });
    expect(await server.uploads.getSessionStatus(done.uploadSessionId, OWNER)).toMatchObject({ status: 'in_progress', completionStarted: true });
    await expect(server.uploads.signPart(done.uploadSessionId, 1, 5, OWNER)).rejects.toMatchObject({ code: 'FILEFN_UPLOAD_COMPLETION_IN_PROGRESS' });
    expect(await server.session(done.uploadSessionId)).toMatchObject({ status });
  });

  it('passes a failed read on instead of reporting an ordinary session\'s completion started', async () => {
    const server = await createServer();
    const key = 'test-ordering-key-0303';
    const created = await server.fileFn.createUploadSession({ policy: 'doc', fileName: 'a.txt', size: 5, mimeType: 'text/plain', fileId: FILE, idempotencyKey: key }, OWNER);
    server.control.afterFindOne = (query) => {
      if (query.model === 'fileVersions') throw new Error('test-version-read-failed');
    };
    await expect(server.uploads.getSessionStatus(created.uploadSessionId, OWNER)).rejects.toThrow('test-version-read-failed');
    await expect(server.uploads.createSession({ policy: 'doc', fileName: 'a.txt', size: 5, mimeType: 'text/plain', fileId: FILE, idempotencyKey: key }, OWNER)).rejects.toThrow('test-version-read-failed');
    server.control.afterFindOne = undefined;
    expect(await server.uploads.getSessionStatus(created.uploadSessionId, OWNER)).toMatchObject({ status: 'pending' });
    expect((await server.uploads.getSessionStatus(created.uploadSessionId, OWNER)).completionStarted).toBeUndefined();
  });
});

describe('a pre-0.5 client (body key only) replaying a decided completion', () => {
  /** What a pre-0.5 client does with an init answer: sign and put parts 1..totalParts, then complete. */
  async function legacyFlow(server: Awaited<ReturnType<typeof createServer>>, key: string) {
    const answer = await server.init({}, { idempotencyKey: key });
    expect(answer.status).toBe(200);
    const { uploadSessionId, totalParts } = answer.data;
    for (let part = 1; part <= (totalParts ?? 1); part += 1) {
      const signed = await server.fetch(`${BASE}/upload/${uploadSessionId}/parts/${part}/sign`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contentLength: 5 }),
      });
      expect(signed.status).toBe(200);
      const { url, headers } = (await signed.json()).data;
      expect((await server.fetch(new URL(url, BASE).toString(), { method: 'PUT', headers, body: new Blob(['hello']) })).status).toBeLessThan(300);
    }
    const completion = await server.fetch(`${BASE}/upload/${uploadSessionId}/complete`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    return { answer: answer.data, status: completion.status, result: (await completion.json()).data };
  }

  it('signs no part for a completed session and resolves to the original result', async () => {
    const server = await createServer();
    const key = 'test-ordering-key-0401';
    const done = await completed(server, key);
    server.requests.length = 0;

    const flow = await legacyFlow(server, key);
    expect(flow.answer).toMatchObject({ uploadSessionId: done.uploadSessionId, totalParts: 0 });
    expect(flow.status).toBe(200);
    expect(flow.result).toMatchObject({ fileId: done.fileId, versionId: done.versionId });
    expect(server.requests.filter((r) => r.endsWith('/sign'))).toHaveLength(0);
    expect(await server.rows('uploadSessions')).toHaveLength(1);
    expect(await server.rows('fileVersions')).toHaveLength(1);
  });

  it('returns a completed session a delete marked without creating a session', async () => {
    const server = await createServer();
    const key = 'test-ordering-key-0402';
    const done = await completed(server, key);
    await markFileDeleted(server, done.uploadSessionId);

    const answer = await server.init({}, { idempotencyKey: key });
    expect(answer.data).toMatchObject({ uploadSessionId: done.uploadSessionId, totalParts: 0 });
    expect(await server.rows('uploadSessions')).toHaveLength(1);
  });

  it('refuses a completed row that recorded no version, instead of resolving to the current version of its file', async () => {
    const server = await createServer();
    const key = 'test-ordering-key-0404';
    const done = await completed(server, key);
    await server.updateSession(done.uploadSessionId, { completionVersionId: null });
    await server.upload('test-ordering-key-0405');

    const answer = await server.init({}, { idempotencyKey: key });
    expect(answer.status).toBe(409);
    expect(answer.error.code).toBe('FILEFN_UPLOAD_ALREADY_COMPLETED');
    expect(await server.rows('uploadSessions')).toHaveLength(2);
  });

  it.each(['completing', 'publishing', 'in_progress with completionStarted'] as const)(
    'returns a session in %s with no part to sign, and still publishes once',
    async (state) => {
      const server = await createServer();
      const key = 'test-ordering-key-0403';
      let uploadSessionId: string;
      let expected: { fileId: string; versionId: string } | undefined;
      if (state === 'completing') {
        const created = await server.fileFn.createUploadSession({ policy: 'doc', fileName: 'a.txt', size: 5, mimeType: 'text/plain', fileId: FILE, idempotencyKey: key }, OWNER);
        uploadSessionId = created.uploadSessionId;
        await server.uploads.uploadPartBytes(uploadSessionId, 1, body(), 5, OWNER);
        // A claim another process took, which then stalled past the completion timeout.
        await server.updateSession(uploadSessionId, { status: 'completing', completionClaim: `${new Date().toISOString()} test-claim` });
        const answer = await server.init({}, { idempotencyKey: key });
        expect(answer.data).toMatchObject({ uploadSessionId, totalParts: 0, status: 'in_progress', completionStarted: true });
        await server.updateSession(uploadSessionId, { completionClaim: `${new Date(Date.now() - 3_600_000).toISOString()} test-claim` });
      } else {
        const done = await legacyPublished(server, key, 3_600_000);
        uploadSessionId = done.uploadSessionId;
        expected = done;
        // publishing: adopted first (a status read finds the earlier publication).
        if (state === 'publishing') await server.uploads.getSessionStatus(uploadSessionId, OWNER);
        expect((await server.session(uploadSessionId)).status).toBe(state === 'publishing' ? 'publishing' : 'in_progress');
      }
      server.requests.length = 0;

      const flow = await legacyFlow(server, key);
      expect(flow.answer).toMatchObject({ uploadSessionId, totalParts: 0 });
      expect(flow.status).toBe(200);
      if (expected) expect(flow.result).toMatchObject({ fileId: expected.fileId, versionId: expected.versionId });
      expect(flow.result.fileId).toBe(FILE);
      expect(server.requests.filter((r) => r.endsWith('/sign'))).toHaveLength(0);
      expect(await server.rows('uploadSessions')).toHaveLength(1);
      expect(await server.rows('fileVersions')).toHaveLength(1);
    },
  );
});

describe('header-key replay with a published client over a reopened server', () => {
  it.each([
    ['right after the lost reply', async () => {}],
    ['past its TTL', async (server: any, id: string) => server.updateSession(id, { expiresAt: new Date(Date.now() - 1000).toISOString() })],
    ['while a later version is current', async (server: any) => server.upload('test-ordering-key-0599')],
  ])('confirms the original session, file and version %s without uploading again', async (_label, before) => {
    const first = await createServer();
    const key = 'test-ordering-key-0501';
    first.loseResponse((path) => path.endsWith('/complete'));
    await expect(first.upload(key)).rejects.toThrow();
    const [row] = await first.rows('uploadSessions');
    expect(row.status).toBe('completed');

    // The server restarts over the persisted records.
    const server = await createServer({ database: first.database, root: first.root });
    await before(server, row.uploadSessionId);
    const sessions = (await server.rows('uploadSessions')).length;
    const versions = (await server.rows('fileVersions')).length;
    server.requests.length = 0;

    await expect(server.upload(key)).resolves.toMatchObject({ fileId: FILE, versionId: row.completionVersionId });
    expect(server.requests).toEqual(['POST /upload/init']);
    expect(await server.rows('uploadSessions')).toHaveLength(sessions);
    expect(await server.rows('fileVersions')).toHaveLength(versions);
  });

  it('settles a decided earlier publication past its TTL under its original session, publishing once and signing no part', async () => {
    const server = await createServer();
    const key = 'test-ordering-key-0502';
    const done = await legacyPublished(server, key, -1000);
    server.requests.length = 0;

    await expect(server.upload(key)).resolves.toMatchObject({ fileId: done.fileId, versionId: done.versionId });
    expect(server.requests.filter((r) => r.endsWith('/sign'))).toHaveLength(0);
    expect(server.requests).toContain(`POST /upload/${done.uploadSessionId}/complete`);
    expect(await server.rows('uploadSessions')).toHaveLength(1);
    expect(await server.rows('fileVersions')).toHaveLength(1);
  });

  it('reports a session that expired without publishing as expired for the original key', async () => {
    const server = await createServer();
    const key = 'test-ordering-key-0503';
    const created = await server.fileFn.createUploadSession({ policy: 'doc', fileName: 'a.txt', size: 5, mimeType: 'text/plain', fileId: FILE, idempotencyKey: key }, OWNER);
    await server.updateSession(created.uploadSessionId, { expiresAt: new Date(Date.now() - 1000).toISOString() });

    expect((await server.init({ 'x-idempotency-key': key })).data).toMatchObject({ uploadSessionId: created.uploadSessionId, status: 'expired' });
    await expect(server.upload(key)).rejects.toMatchObject({ details: { status: 'expired' } });
    expect(await server.rows('fileVersions')).toHaveLength(0);
  });

  it('never substitutes the current version for a completed row that recorded none', async () => {
    const server = await createServer();
    const key = 'test-ordering-key-0504';
    const done = await completed(server, key);
    await server.updateSession(done.uploadSessionId, { completionVersionId: null });
    await server.upload('test-ordering-key-0505');
    server.requests.length = 0;

    await expect(server.upload(key)).rejects.toThrow();
    expect(server.requests).toEqual(['POST /upload/init']);
    expect((await server.init({ 'x-idempotency-key': key })).data).toEqual(expect.not.objectContaining({ versionId: expect.anything() }));
  });
});
