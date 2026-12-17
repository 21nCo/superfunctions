import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { createLocalStorageAdapter } from '@superfunctions/storage-local';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultAuthorizer, createFileFn } from '../src/index.js';
import { BODY_IDEMPOTENCY_KEY_DEPRECATED, replayScopeOf } from '../src/upload-sessions/routes.js';
// The real client sources and its queue test doubles, so the test covers what an app runs.
import { createFileFnClient } from '../../client/src/index.js';
import { MemoryDirectory, MemoryFile, SharedLockManager, createStorage, readFramedFixture } from '../../client/src/__tests__/helpers/offline-fixtures.js';

const BASE = 'https://filefn.test';
const roots: string[] = [];

beforeEach(() => {
  vi.stubGlobal('navigator', { onLine: true });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function createApp(options: { writeOnly?: boolean; authOptional?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'filefn-offline-replay-'));
  roots.push(root);
  const database = memoryAdapter();
  const fileFn = createFileFn({
    database,
    storage: createLocalStorageAdapter({ rootDir: root }),
    authorizer: (() => {
      const base = createDefaultAuthorizer({ db: database });
      // A write-only uploader (an inbox or quarantine policy): never reads a file back.
      return options.writeOnly ? { canRead: async () => false, canWrite: base.canWrite.bind(base), canDelete: base.canDelete.bind(base) } : base;
    })(),
    policies: [{ name: 'doc', contentTypes: ['text/plain'], maxSizeBytes: 1024, visibility: 'private' } as any],
    auth: {
      required: !options.authOptional,
      resolveSession: async (request) => {
        const user = request.headers.get('x-test-user');
        return user ? { principalId: user } : null;
      },
    },
  });
  const requests: Array<{ method: string; path: string; key: string | null }> = [];
  // Whom the credentials resolve to (null: an expired or missing credential).
  let user: string | null = 'user-owner';
  /** Called after the server handled a request; throw to lose its response. */
  let afterResponse: ((path: string) => void | Promise<void>) | undefined;
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input instanceof Request ? input : new URL(String(input), BASE), init);
    if (user) request.headers.set('x-test-user', user);
    const body = init?.body;
    if (body instanceof Blob && !request.headers.has('content-length')) request.headers.set('content-length', String(body.size));
    const path = new URL(request.url).pathname;
    requests.push({ method: request.method, path, key: request.headers.get('x-idempotency-key') });
    const response = (await fileFn.router.handle(request)) ?? new Response('no route', { status: 404 });
    await afterResponse?.(path);
    return response;
  }) as typeof globalThis.fetch;
  const storage = createStorage();
  const locks = new SharedLockManager();
  const client = createFileFnClient({
    baseUrl: BASE,
    fetch,
    retryOptions: { maxRetries: 0 },
    offline: {
      enabled: true,
      partition: { serviceId: 'svc-notes', principal: { kind: 'user', principalId: 'user-owner' } },
      currentPrincipal: () => ({ kind: 'user', principalId: 'user-owner' }),
      getAuthHeaders: () => ({}),
      implicitReplay: false,
      queue: { coordinator: locks.forTab('tab-1'), getRoot: async () => storage.root },
    },
  });
  const queue = client.getOfflineQueue();
  const stage = async (fileId: string, idempotencyKey?: string) => {
    const result = await queue.stage({ policy: 'doc', file: new Blob(['hello'], { type: 'text/plain' }), fileName: 'a.txt', fileId, idempotencyKey });
    if (result.status !== 'staged') throw new Error('not staged');
  };
  const rows = async (model: string) => database.findMany<Record<string, any>>({ model });
  /** The journaled replay identity, read synchronously from the in-memory OPFS. */
  const journalKey = () => {
    const find = (dir: MemoryDirectory): MemoryFile | undefined => {
      for (const [name, entry] of dir.entries) {
        if (entry instanceof MemoryFile && name === 'journal.json') return entry;
        if (entry instanceof MemoryDirectory) {
          const found = find(entry);
          if (found) return found;
        }
      }
      return undefined;
    };
    return readFramedFixture<{ current: { replay: { idempotencyKey: string; retiredKeys: string[]; scope?: string } } }>(
      find(storage.root)!,
    ).current.replay;
  };
  return {
    fileFn, database, client, queue, stage, rows, requests, journalKey, fetch,
    signIn(next: string | null) {
      user = next;
    },
    loseResponse(match: (path: string) => boolean) {
      afterResponse = (path) => {
        if (!match(path)) return;
        afterResponse = undefined;
        throw new TypeError('fetch failed');
      };
    },
    /** Runs `fn` once, after the first response whose path matches. */
    afterFirst(match: (path: string) => boolean, fn: () => Promise<void>) {
      afterResponse = async (path) => {
        if (!match(path)) return;
        afterResponse = undefined;
        await fn();
      };
    },
  };
}

describe('offline replay against the FileFn server', () => {
  it('reconciles a completed session from the same key to one stored file, without signing a part again', async () => {
    const app = await createApp();
    await app.stage('file_00000000replay01', 'test-replay-key-0001');
    app.loseResponse((path) => path.endsWith('/complete'));

    expect(await app.queue.process('file_00000000replay01')).toMatchObject({ status: 'provisional', reason: 'ambiguous' });
    expect(await app.queue.process('file_00000000replay01')).toMatchObject({
      status: 'published',
      entry: { upload: { fileId: 'file_00000000replay01' } },
    });

    const inits = app.requests.filter((r) => r.path === '/upload/init');
    // The caller's key prefixes the generation's own key, replayed unchanged.
    expect(inits[0].key).toMatch(/^test-replay-key-0001:op_/);
    expect(inits.map((r) => r.key)).toEqual([inits[0].key, inits[0].key]);
    expect(app.requests.filter((r) => r.path.endsWith('/sign'))).toHaveLength(1);
    // The replay confirmed the recorded version for the session owner: no file read.
    expect(app.requests.at(-1)).toMatchObject({ method: 'POST', path: '/upload/init' });
    expect(app.requests.filter((r) => r.method === 'GET' && r.path.includes('/versions/'))).toHaveLength(0);
    expect(await app.rows('files')).toHaveLength(1);
    expect(await app.rows('fileVersions')).toHaveLength(1);
    expect(await app.rows('uploadSessions')).toHaveLength(1);
  });

  it('settles a write-only uploader whose completion response was lost, without read permission on the file', async () => {
    const app = await createApp({ writeOnly: true });
    await app.stage('file_00000000replay03', 'test-replay-key-0009');
    app.loseResponse((path) => path.endsWith('/complete'));
    expect(await app.queue.process('file_00000000replay03')).toMatchObject({ status: 'provisional', reason: 'ambiguous' });

    expect(await app.queue.process('file_00000000replay03')).toMatchObject({
      status: 'published',
      entry: { upload: { fileId: 'file_00000000replay03' } },
    });
    const [version] = await app.rows('fileVersions');
    expect((await app.queue.get('file_00000000replay03'))?.upload?.versionId).toBe(version.versionId);
    // This uploader may not read the file, and the replay did not need to.
    expect((await app.fetch(`${BASE}/file_00000000replay03/versions/${version.versionId}`)).status).toBe(403);
    expect(app.requests.filter((r) => r.path.endsWith('/sign'))).toHaveLength(1);
    expect(await app.rows('files')).toHaveLength(1);
  });

  it('confirms a completed replay only while its recorded version is still stored', async () => {
    const app = await createApp({ writeOnly: true });
    const init = () =>
      app.fetch(`${BASE}/upload/init`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-idempotency-key': 'test-replay-key-0010' },
        body: JSON.stringify({ policy: 'doc', fileName: 'a.txt', size: 5, mimeType: 'text/plain', fileId: 'file_00000000replay04' }),
      }).then(async (response) => (await response.json()).data);
    await app.client.uploadFile({ policy: 'doc', file: new File(['hello'], 'a.txt', { type: 'text/plain' }), fileId: 'file_00000000replay04', idempotencyKey: 'test-replay-key-0010' }).done();
    const [version] = await app.rows('fileVersions');
    expect(await init()).toMatchObject({ status: 'completed', fileId: 'file_00000000replay04', versionId: version.versionId, versionConfirmed: true });

    expect((await app.fetch(`${BASE}/file_00000000replay04`, { method: 'DELETE' })).status).toBe(200);
    // A marked replay learns that the delete won; an unmarked one (published
    // clients read the version back on false) is refused instead.
    const marked = await app.fetch(`${BASE}/upload/init`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-idempotency-key': 'test-replay-key-0010', 'x-filefn-replay-scope': replayScopeOf({ principalId: 'user-owner' }) },
      body: JSON.stringify({ policy: 'doc', fileName: 'a.txt', size: 5, mimeType: 'text/plain', fileId: 'file_00000000replay04' }),
    });
    expect((await marked.json()).data).toMatchObject({ status: 'completed', versionId: version.versionId, versionConfirmed: false });
    const unmarked = await app.fetch(`${BASE}/upload/init`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-idempotency-key': 'test-replay-key-0010' },
      body: JSON.stringify({ policy: 'doc', fileName: 'a.txt', size: 5, mimeType: 'text/plain', fileId: 'file_00000000replay04' }),
    });
    expect(unmarked.status).toBe(409);
    expect((await unmarked.json()).error.code).toBe('FILEFN_UPLOAD_ALREADY_COMPLETED');
    expect(await app.rows('uploadSessions')).toHaveLength(1);
  });

  it('never confirms a completed session whose file was deleted and recreated under the same ID since', async () => {
    const app = await createApp();
    await app.stage('file_00000000replay02', 'test-replay-key-0005');
    app.loseResponse((path) => path.endsWith('/complete'));
    expect(await app.queue.process('file_00000000replay02')).toMatchObject({ status: 'provisional', reason: 'ambiguous' });
    expect((await app.fetch(`${BASE}/file_00000000replay02`, { method: 'DELETE' })).status).toBe(200);
    await app.client
      .uploadFile({ policy: 'doc', file: new File(['other'], 'b.txt', { type: 'text/plain' }), fileId: 'file_00000000replay02' })
      .done();

    expect(await app.queue.process('file_00000000replay02')).toMatchObject({
      status: 'provisional',
      reason: 'ambiguous',
      entry: { state: 'provisional', pending: { stage: 'upload' } },
    });
    // One part signed for the lost upload, one for the recreated file; none for the replay.
    expect(app.requests.filter((r) => r.path.endsWith('/sign'))).toHaveLength(2);
  });

  it('accepts the key from the header and, for one more minor version, from the body', async () => {
    const app = await createApp();
    const init = (headers: Record<string, string>, body: Record<string, unknown>) =>
      app.fetch(`${BASE}/upload/init`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ policy: 'doc', fileName: 'a.txt', size: 5, mimeType: 'text/plain', fileId: 'file_00000000legacy01', ...body }),
      }).then(async (response) => ({ status: response.status, json: await response.json() }));

    const legacy = await init({}, { idempotencyKey: 'test-replay-key-0002' });
    expect(legacy.status).toBe(200);
    expect(legacy.json.warnings).toContain(BODY_IDEMPOTENCY_KEY_DEPRECATED);
    const header = await init({ 'x-idempotency-key': 'test-replay-key-0002' }, {});
    expect(header.json.data.uploadSessionId).toBe(legacy.json.data.uploadSessionId);
    expect(header.json.data).toMatchObject({ status: 'pending' });
    expect(header.json.warnings).not.toContain(BODY_IDEMPOTENCY_KEY_DEPRECATED);
    expect((await init({ 'x-idempotency-key': 'test-replay-key-0002' }, { idempotencyKey: 'test-replay-key-0003' })).status).toBe(400);
    expect(await app.rows('uploadSessions')).toHaveLength(1);
  });

  it.each(['expired', 'aborted'] as const)(
    'gives a pre-0.5 client (body key only) whose session %s a fresh session it can finish, while the header form still replays it',
    async (ending) => {
      const app = await createApp();
      const fileId = 'file_00000000legacy02';
      const request = async (path: string, init: { method: string; headers?: Record<string, string>; body?: BodyInit }) => {
        const response = await app.fetch(path.startsWith('http') ? path : `${BASE}${path}`, init);
        const json = await response.json().catch(() => null);
        return { status: response.status, json };
      };
      const init = (headers: Record<string, string>, body: Record<string, unknown>) =>
        request('/upload/init', {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify({ policy: 'doc', fileName: 'a.txt', size: 5, mimeType: 'text/plain', fileId, ...body }),
        });
      // What @filefn/client 0.4 does with an init answer: sign, put and complete every part.
      const legacyFinish = async (sessionId: string, token?: string) => {
        const auth: Record<string, string> = token ? { 'x-upload-session-token': token } : {};
        const signed = await request(`/upload/${sessionId}/parts/1/sign`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...auth },
          body: JSON.stringify({ contentLength: 5 }),
        });
        expect(signed.status).toBe(200);
        const part = signed.json.data;
        const put = await app.fetch(new URL(part.url, BASE).toString(), {
          method: part.method ?? 'PUT',
          headers: { ...(part.headers ?? {}), ...auth },
          body: new Blob(['hello']),
        });
        expect(put.status).toBeLessThan(300);
        return request(`/upload/${sessionId}/complete`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...auth },
          body: JSON.stringify({}),
        });
      };
      const key = 'test-replay-key-0007';
      const first = await init({}, { idempotencyKey: key });
      expect(first.status).toBe(200);
      const firstId = first.json.data.uploadSessionId as string;
      if (ending === 'expired') {
        await app.database.update({
          model: 'uploadSessions',
          where: [{ field: 'uploadSessionId', operator: 'eq', value: firstId }],
          data: { expiresAt: new Date(Date.now() - 1000).toISOString() },
        });
      } else {
        expect((await request(`/upload/${firstId}/abort`, { method: 'POST' })).status).toBe(200);
      }

      // The 0.4 retry of the same record: a new session, which its flow finishes.
      const retry = await init({}, { idempotencyKey: key });
      expect(retry.status).toBe(200);
      expect(retry.json.warnings).toContain(BODY_IDEMPOTENCY_KEY_DEPRECATED);
      expect(retry.json.data.uploadSessionId).not.toBe(firstId);
      const finished = await legacyFinish(retry.json.data.uploadSessionId, retry.json.data.uploadSessionToken);
      expect(finished.status).toBe(200);
      expect(finished.json.data).toMatchObject({ fileId });

      // The header form (0.5) still replays the key's own session.
      const replay = await init({ 'x-idempotency-key': key }, {});
      expect(replay.json.data).toMatchObject({ uploadSessionId: firstId, status: ending });
    },
  );

  it('lets a pre-0.5 client (body key only) resume its session while parts can still be uploaded', async () => {
    const app = await createApp();
    const send = (body: Record<string, unknown>) =>
      app.fetch(`${BASE}/upload/init`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ policy: 'doc', fileName: 'a.txt', size: 5, mimeType: 'text/plain', fileId: 'file_00000000legacy03', ...body }),
      }).then(async (response) => ({ status: response.status, json: await response.json() }));
    const first = await send({ idempotencyKey: 'test-replay-key-0008' });
    const again = await send({ idempotencyKey: 'test-replay-key-0008' });
    expect(again.json.data.uploadSessionId).toBe(first.json.data.uploadSessionId);
    expect(await app.rows('uploadSessions')).toHaveLength(1);
  });

  it.each(['expired', 'aborted'] as const)('starts a %s session again under a fresh key journaled before the request', async (ending) => {
    const app = await createApp();
    await app.stage('file_00000000ending01', 'test-replay-key-0004');
    const firstKey = app.journalKey().idempotencyKey;
    // A first attempt created the session under the key, then the page went away.
    const session = await app.fileFn.createUploadSession(
      { policy: 'doc', fileName: 'a.txt', size: 5, mimeType: 'text/plain', fileId: 'file_00000000ending01', idempotencyKey: firstKey },
      { principalId: 'user-owner' },
    );
    if (ending === 'aborted') {
      await app.fileFn.services.uploads.abortSession(session.uploadSessionId, { principalId: 'user-owner' });
    } else {
      await app.database.update({
        model: 'uploadSessions',
        where: [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }],
        data: { expiresAt: new Date(Date.now() - 1000).toISOString() },
      });
    }
    const journaledAtInit: string[] = [];
    const original = app.requests.push.bind(app.requests);
    app.requests.push = (...items) => {
      for (const item of items) if (item.path === '/upload/init') journaledAtInit.push(app.journalKey().idempotencyKey);
      return original(...items);
    };

    expect(await app.queue.process('file_00000000ending01')).toMatchObject({ status: 'published' });
    const keys = app.requests.filter((r) => r.path === '/upload/init').map((r) => r.key);
    expect(keys[0]).toBe(firstKey);
    expect(keys).toHaveLength(2);
    expect(keys[1]).not.toBe(keys[0]);
    // Each request sent the key the journal held when it went out.
    expect(journaledAtInit).toEqual(keys);
    expect(app.journalKey()).toMatchObject({ retiredKeys: [firstKey] });
    expect(await app.rows('files')).toHaveLength(1);
  });

  it.each([
    ['expires', '/sign', 'expire'],
    ['is aborted', '/sign', 'abort'],
    ['expires', '/parts/1', 'expire'],
  ] as const)('starts again under a fresh key when the session %s after the response to %s', async (_label, after, ending) => {
    const app = await createApp();
    await app.stage('file_00000000ending02', 'test-replay-key-0006');
    app.afterFirst((path) => path.endsWith(after), async () => {
      const [session] = await app.rows('uploadSessions');
      if (ending === 'abort') {
        await app.fileFn.services.uploads.abortSession(session.uploadSessionId, { principalId: 'user-owner' });
        return;
      }
      await app.database.update({
        model: 'uploadSessions',
        where: [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }],
        data: { expiresAt: new Date(Date.now() - 1000).toISOString() },
      });
    });

    // The refusal of a request after upload/init leaves the outcome unknown: same key.
    expect(await app.queue.process('file_00000000ending02')).toMatchObject({ status: 'provisional', reason: 'ambiguous' });
    // The replay's upload/init confirms the session ended: a fresh key, journaled first.
    expect(await app.queue.process('file_00000000ending02')).toMatchObject({ status: 'published' });
    const keys = app.requests.filter((r) => r.path === '/upload/init').map((r) => r.key);
    expect(keys).toHaveLength(3);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
    expect(app.journalKey()).toMatchObject({ retiredKeys: [keys[0]] });
    expect(await app.rows('files')).toHaveLength(1);
  });

  it('starts again under a fresh key, not the same key in a loop, when a completion crashed past the session expiry', async () => {
    const app = await createApp();
    await app.stage('file_00000000ending03', 'test-replay-key-0007');
    // After the part is written, a completion claims the session and crashes
    // (its claim goes stale), and the session expires.
    app.afterFirst((path) => path.endsWith('/parts/1'), async () => {
      const [session] = await app.rows('uploadSessions');
      await app.database.update({
        model: 'uploadSessions',
        where: [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }],
        data: {
          status: 'completing',
          completionClaim: '2000-01-01T00:00:00.000Z test-claim-nonce',
          expiresAt: new Date(Date.now() - 1000).toISOString(),
        },
      });
    });

    // The refused completion leaves the outcome unknown to the client: same key.
    expect(await app.queue.process('file_00000000ending03')).toMatchObject({ status: 'provisional', reason: 'ambiguous' });
    // The replay's upload/init reports the end the refusal recorded: a fresh key.
    expect(await app.queue.process('file_00000000ending03')).toMatchObject({ status: 'published' });
    const keys = app.requests.filter((r) => r.path === '/upload/init').map((r) => r.key);
    expect(keys).toHaveLength(3);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
    expect(app.journalKey()).toMatchObject({ retiredKeys: [keys[0]] });
    expect(await app.rows('files')).toHaveLength(1);
  });

  it('keeps a replay provisional when the completed session never recorded its own version', async () => {
    const app = await createApp();
    await app.stage('file_00000000legacy02', 'test-replay-key-0007');
    app.loseResponse((path) => path.endsWith('/complete'));
    expect(await app.queue.process('file_00000000legacy02')).toMatchObject({ status: 'provisional', reason: 'ambiguous' });
    // A session completed before completion versions were recorded; the file has a newer version since.
    const [session] = await app.rows('uploadSessions');
    await app.database.update({
      model: 'uploadSessions',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }],
      data: { completionVersionId: null },
    });
    await app.client
      .uploadFile({ policy: 'doc', file: new File(['newer'], 'a.txt', { type: 'text/plain' }), fileId: 'file_00000000legacy02' })
      .done();

    expect(await app.queue.process('file_00000000legacy02')).toMatchObject({
      status: 'provisional',
      reason: 'ambiguous',
      entry: { state: 'provisional', pending: { stage: 'upload' } },
    });
    expect(app.requests.filter((r) => r.path.endsWith('/sign'))).toHaveLength(2);
    expect(app.requests.some((r) => r.method === 'GET' && r.path.includes('/versions/'))).toBe(false);
  });
});

describe('offline replays bound to the account of their first upload/init', () => {
  const FILE = 'file_00000000scope001';

  it('creates nothing for a replay whose credential resolves to no one, even where auth is optional', async () => {
    const app = await createApp({ authOptional: true });
    await app.stage(FILE, 'test-replay-key-0201');
    app.signIn(null);
    expect(await app.queue.process(FILE)).toMatchObject({ status: 'provisional', reason: 'ambiguous' });
    expect(await app.rows('uploadSessions')).toHaveLength(0);
    expect(app.requests.map((r) => r.path)).toEqual(['/upload/init']);
    // Ordinary anonymous uploads are unchanged.
    await app.client.uploadFile({ policy: 'doc', file: new File(['anon'], 'b.txt', { type: 'text/plain' }), fileId: 'file_00000000anonym01' }).done();
    expect((await app.rows('uploadSessions')).map((row) => row.ownerId)).toEqual(['anonymous']);

    app.signIn('user-owner');
    expect(await app.queue.process(FILE)).toMatchObject({ status: 'published' });
    const files = await app.rows('files');
    expect(files.find((file) => file.fileId === FILE)?.ownerId).toBe('user-owner');
    expect(app.journalKey()).toMatchObject({ retiredKeys: [], scope: expect.stringMatching(/^rs_/) });
    expect(new Set(app.requests.filter((r) => r.path === '/upload/init' && r.key).map((r) => r.key))).toEqual(new Set([app.journalKey().idempotencyKey]));
  });

  it('keeps a replay provisional under the same key while its credential resolves to another owner', async () => {
    const app = await createApp();
    await app.stage(FILE, 'test-replay-key-0202');
    // Lost before completion: no file exists yet that another owner could not write.
    app.loseResponse((path) => path.endsWith('/parts/1'));
    expect(await app.queue.process(FILE)).toMatchObject({ status: 'provisional', reason: 'ambiguous' });

    app.signIn('user-other');
    expect(await app.queue.process(FILE)).toMatchObject({ status: 'provisional', reason: 'ambiguous' });
    expect((await app.rows('uploadSessions')).map((row) => row.ownerId)).toEqual(['user-owner']);

    app.signIn('user-owner');
    expect(await app.queue.process(FILE)).toMatchObject({ status: 'published' });
    expect(await app.rows('files')).toHaveLength(1);
    expect(app.requests.filter((r) => r.path.endsWith('/sign'))).toHaveLength(1);
    expect(new Set(app.requests.filter((r) => r.path === '/upload/init').map((r) => r.key))).toEqual(new Set([app.journalKey().idempotencyKey]));
  });

  it('creates nothing for a first replay whose credential resolves to another owner or the shared anonymous principal', async () => {
    const app = await createApp({ authOptional: true });
    await app.stage(FILE, 'test-replay-key-0204');
    // The generation's first init is already pinned to the partition's account.
    app.signIn('user-other');
    expect(await app.queue.process(FILE)).toMatchObject({ status: 'provisional', reason: 'ambiguous' });
    app.signIn('anonymous');
    expect(await app.queue.process(FILE)).toMatchObject({ status: 'provisional', reason: 'ambiguous' });
    expect(await app.rows('uploadSessions')).toHaveLength(0);
    // The partition account's scope was journaled with the key before the first init was sent.
    expect(app.journalKey()).toMatchObject({ retiredKeys: [], scope: replayScopeOf({ principalId: 'user-owner' }) });

    app.signIn('user-owner');
    expect(await app.queue.process(FILE)).toMatchObject({ status: 'published' });
    expect((await app.rows('uploadSessions')).map((row) => row.ownerId)).toEqual(['user-owner']);
    expect(new Set(app.requests.filter((r) => r.path === '/upload/init').map((r) => r.key))).toEqual(new Set([app.journalKey().idempotencyKey]));
  });

  it('refuses a marked upload/init from no account or the anonymous principal (401) and from another account (409), creating nothing', async () => {
    const app = await createApp({ authOptional: true });
    const init = (user: string | null, scope: string) =>
      app.fileFn.router.handle(
        new Request(`${BASE}/upload/init`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-idempotency-key': 'test-replay-key-0203',
            'x-filefn-replay-scope': scope,
            ...(user !== null ? { 'x-test-user': user } : {}),
          },
          body: JSON.stringify({ policy: 'doc', fileName: 'a.txt', size: 5, mimeType: 'text/plain', fileId: FILE }),
        }),
      ) as Promise<Response>;
    const ownerScope = replayScopeOf({ principalId: 'user-owner' });
    expect(ownerScope).toMatch(/^rs_[0-9a-f]{64}$/);
    for (const user of [null, 'anonymous']) {
      const refused = await init(user, ownerScope);
      expect(refused.status).toBe(401);
      expect(await refused.json()).toMatchObject({ error: { code: 'FILEFN_AUTH_REQUIRED' } });
    }
    // No unpinned form: a first init names the account it must act for.
    for (const [user, scope] of [['user-owner', 'unpinned'], ['user-other', ownerScope]] as const) {
      const refused = await init(user, scope);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ error: { code: 'FILEFN_REPLAY_SCOPE_MISMATCH' } });
    }
    expect(await app.rows('uploadSessions')).toHaveLength(0);
    const own = await init('user-owner', ownerScope);
    expect(((await own.json()) as { data: { replayScope: string } }).data.replayScope).toBe(ownerScope);
    expect((await app.rows('uploadSessions')).map((row) => row.ownerId)).toEqual(['user-owner']);
  });

  it('refuses a marked upload/init without a key (400) before creating a session, and keeps both key forms', async () => {
    const app = await createApp();
    const scope = replayScopeOf({ principalId: 'user-owner' });
    const init = (headers: Record<string, string>, body: Record<string, unknown> = {}) =>
      app.fileFn.router
        .handle(
          new Request(`${BASE}/upload/init`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-test-user': 'user-owner', 'x-filefn-replay-scope': scope, ...headers },
            body: JSON.stringify({ policy: 'doc', fileName: 'a.txt', size: 5, mimeType: 'text/plain', fileId: FILE, ...body }),
          }),
        )
        .then(async (response) => ({ status: response!.status, json: await response!.json() }));

    for (const [headers, body] of [
      [{}, {}],
      [{ 'x-idempotency-key': '' }, {}],
      [{}, { idempotencyKey: '' }],
      // One usable key and a blank one in the other place, or a blank body key.
      [{ 'x-idempotency-key': '' }, { idempotencyKey: 'test-replay-key-0206' }],
      [{ 'x-idempotency-key': 'test-replay-key-0206' }, { idempotencyKey: '' }],
      [{}, { idempotencyKey: '   ' }],
    ] as const) {
      const refused = await init(headers, body);
      expect(refused.status).toBe(400);
      expect(refused.json).toMatchObject({ ok: false, error: { code: 'FILEFN_INVALID_REQUEST', details: { field: 'idempotencyKey' } } });
    }
    expect(await app.rows('uploadSessions')).toHaveLength(0);
    // A conflicting header and body pair is refused before any mutation.
    expect((await init({ 'x-idempotency-key': 'test-replay-key-0204' }, { idempotencyKey: 'test-replay-key-0205' })).status).toBe(400);
    expect(await app.rows('uploadSessions')).toHaveLength(0);

    const legacy = await init({}, { idempotencyKey: 'test-replay-key-0204' });
    expect(legacy.status).toBe(200);
    expect(legacy.json.warnings).toContain(BODY_IDEMPOTENCY_KEY_DEPRECATED);
    expect(legacy.json.data.replayScope).toBe(scope);
    const header = await init({ 'x-idempotency-key': 'test-replay-key-0204' });
    expect(header.json.data.uploadSessionId).toBe(legacy.json.data.uploadSessionId);
    expect(await app.rows('uploadSessions')).toHaveLength(1);
  });
});

describe('replays of a session whose completion was already decided', () => {
  const FILE = 'file_00000000decided1';

  it('finishes an expired session an earlier FileFn left partly published with the completion call, signing no part', async () => {
    const app = await createApp();
    await app.stage(FILE, 'test-replay-key-0211');
    app.loseResponse((path) => path.endsWith('/complete'));
    expect(await app.queue.process(FILE)).toMatchObject({ status: 'provisional', reason: 'ambiguous' });
    // As an earlier FileFn left it: the file points at the version, the session never completed.
    const [session] = await app.rows('uploadSessions');
    await app.database.update({
      model: 'uploadSessions',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }],
      data: { status: 'in_progress', completionPublication: null, expiresAt: new Date(Date.now() - 1000).toISOString() },
    });
    expect(await app.rows('uploadParts')).toHaveLength(0);

    expect(await app.queue.process(FILE)).toMatchObject({ status: 'published' });
    expect(app.requests.filter((r) => r.path.endsWith('/sign'))).toHaveLength(1);
    expect(await app.rows('files')).toHaveLength(1);
    expect(await app.rows('fileVersions')).toHaveLength(1);
  });

  it('reconciles a session that completed between the replay and its status read, without a part or a second completion', async () => {
    const app = await createApp();
    await app.stage(FILE, 'test-replay-key-0212');
    app.loseResponse((path) => path.endsWith('/parts/1'));
    expect(await app.queue.process(FILE)).toMatchObject({ status: 'provisional', reason: 'ambiguous' });
    const [session] = await app.rows('uploadSessions');
    // Another tab's completion lands right after this replay's upload/init answered in_progress.
    app.afterFirst((path) => path === '/upload/init', async () => {
      await app.fileFn.completeUploadSession({ uploadSessionId: session.uploadSessionId }, { principalId: 'user-owner' });
    });
    expect(await app.queue.process(FILE)).toMatchObject({ status: 'published' });
    expect(app.requests.filter((r) => r.path.endsWith('/sign'))).toHaveLength(1);
    expect(app.requests.filter((r) => r.path.endsWith('/complete'))).toHaveLength(0);
    expect(await app.rows('files')).toHaveLength(1);
  });
});

describe('session outcomes a replay settles under the same key', () => {
  const owner = { principalId: 'user-owner' };

  /** A FileFn whose proxy part writes run `beforeClose` right before they commit. */
  async function createServer(beforeClose?: () => Promise<void>) {
    const root = await mkdtemp(join(tmpdir(), 'filefn-offline-outcome-'));
    roots.push(root);
    const database = memoryAdapter();
    const local = createLocalStorageAdapter({ rootDir: root });
    const storage = Object.assign(Object.create(local), {
      async openUploadStream(params: Parameters<NonNullable<typeof local.openUploadStream>>[0]) {
        const inner = (await local.openUploadStream!(params)).getWriter();
        return new WritableStream<Uint8Array>({
          write: (chunk) => inner.write(chunk),
          close: async () => {
            await beforeClose?.();
            await inner.close();
          },
        });
      },
    });
    // `gate`, when set, runs before each read of a session's recorded parts.
    const control: { gate?: () => Promise<void>; failVersionRead?: boolean } = {};
    const gated = Object.assign(Object.create(database), {
      async findOne(query: Parameters<typeof database.findOne>[0]) {
        if (query.model === 'fileVersions' && control.failVersionRead) throw new Error('test-version-read-failed');
        return database.findOne(query);
      },
      async findMany(query: { model: string }) {
        if (query.model === 'uploadParts') await control.gate?.();
        return database.findMany(query as Parameters<typeof database.findMany>[0]);
      },
    }) as typeof database;
    const fileFn = createFileFn({ database: gated, storage, policies: [{ name: 'doc', maxSizeBytes: 1024 }] });
    return {
      fileFn,
      database,
      control,
      session: async (id: string) =>
        (await database.findMany<Record<string, any>>({ model: 'uploadSessions' })).find((row) => row.uploadSessionId === id)!,
      updateSession: (id: string, data: Record<string, unknown>) =>
        database.update({ model: 'uploadSessions', where: [{ field: 'uploadSessionId', operator: 'eq', value: id }], data }),
    };
  }

  function body(bytes: number): ReadableStream<Uint8Array> {
    return new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(bytes));
        controller.close();
      },
    });
  }

  it('reports a session another request completed during a proxy part write as completed, not aborted', async () => {
    let completeNow: (() => Promise<void>) | undefined;
    const server = await createServer(async () => completeNow?.());
    const session = await server.fileFn.createUploadSession({ policy: 'doc', fileName: 'a.bin', size: 4, mimeType: 'application/octet-stream' }, owner);
    completeNow = async () => {
      await server.updateSession(session.uploadSessionId, { status: 'completed' });
    };
    await expect(server.fileFn.services.uploads.uploadPartBytes(session.uploadSessionId, 1, body(4), 4, owner)).rejects.toMatchObject({
      code: 'FILEFN_UPLOAD_ALREADY_COMPLETED',
    });
  });

  it('waits for a live completion past the session expiry instead of reporting it expired', async () => {
    const server = await createServer();
    const session = await server.fileFn.createUploadSession({ policy: 'doc', fileName: 'a.bin', size: 4, mimeType: 'application/octet-stream' }, owner);
    await server.fileFn.services.uploads.uploadPartBytes(session.uploadSessionId, 1, body(4), 4, owner);
    // Another request holds a fresh completion claim; the session expires meanwhile.
    await server.updateSession(session.uploadSessionId, {
      status: 'completing',
      completionClaim: `${new Date().toISOString()} test-claim-nonce`,
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    const completing = server.fileFn.completeUploadSession({ uploadSessionId: session.uploadSessionId }, owner);
    // The holder finishes and records its version.
    setTimeout(() => {
      void server.updateSession(session.uploadSessionId, {
        status: 'completed',
        fileId: 'file_00000000outcome1',
        completionVersionId: 'ver_test_0001',
      });
    }, 50);
    await expect(completing).resolves.toMatchObject({ fileId: 'file_00000000outcome1', versionId: 'ver_test_0001' });
  });

  const init = { policy: 'doc', fileName: 'a.bin', size: 4, mimeType: 'application/octet-stream', fileId: 'file_00000000outcome2' };

  it('reports a replayed session expired only after ending it, so a completion that passed its expiry check cannot publish', async () => {
    const server = await createServer();
    const key = 'test-replay-key-0101';
    const session = await server.fileFn.createUploadSession({ ...init, idempotencyKey: key }, owner);
    await server.fileFn.services.uploads.uploadPartBytes(session.uploadSessionId, 1, body(4), 4, owner);
    // A completion passed its expiry check and is admitting the session when it expires.
    let admitting!: () => void;
    const reached = new Promise<void>((resolve) => (admitting = resolve));
    let resume!: () => void;
    server.control.gate = () => {
      server.control.gate = undefined;
      admitting();
      return new Promise<void>((resolve) => (resume = resolve));
    };
    const completing = server.fileFn.completeUploadSession({ uploadSessionId: session.uploadSessionId }, owner);
    completing.catch(() => {});
    await reached;
    await server.updateSession(session.uploadSessionId, { expiresAt: new Date(Date.now() - 1000).toISOString() });

    const replay = await server.fileFn.createUploadSession({ ...init, idempotencyKey: key }, owner);
    expect(replay).toMatchObject({ uploadSessionId: session.uploadSessionId, status: 'expired' });
    expect(await server.session(session.uploadSessionId)).toMatchObject({ status: 'refused', admission: 'expired' });

    resume();
    await expect(completing).rejects.toMatchObject({ code: 'FILEFN_UPLOAD_EXPIRED' });
    expect(await server.database.findMany({ model: 'fileVersions' })).toHaveLength(0);
  });

  it('ends a session whose completion crashed past its expiry, so the replay and a completion agree on expired', async () => {
    const server = await createServer();
    // The completion holding each session crashed long ago (its claim is stale)
    // and the session has since expired.
    const crashed = {
      status: 'completing',
      completionClaim: '2000-01-01T00:00:00.000Z test-claim-nonce',
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    };

    // The replay comes first: it ends the session, and completion agrees.
    const replayKey = 'test-replay-key-0111';
    const first = await server.fileFn.createUploadSession({ ...init, idempotencyKey: replayKey }, owner);
    await server.fileFn.services.uploads.uploadPartBytes(first.uploadSessionId, 1, body(4), 4, owner);
    await server.updateSession(first.uploadSessionId, crashed);
    expect(await server.fileFn.createUploadSession({ ...init, idempotencyKey: replayKey }, owner)).toMatchObject({
      uploadSessionId: first.uploadSessionId,
      status: 'expired',
    });
    expect(await server.session(first.uploadSessionId)).toMatchObject({ status: 'refused', admission: 'expired' });
    await expect(server.fileFn.completeUploadSession({ uploadSessionId: first.uploadSessionId }, owner)).rejects.toMatchObject({
      code: 'FILEFN_UPLOAD_EXPIRED',
    });

    // Completion comes first: its 410 is recorded, so the replay of the key
    // reports the same end instead of in_progress (no same-key loop).
    const completeKey = 'test-replay-key-0112';
    const second = await server.fileFn.createUploadSession({ ...init, idempotencyKey: completeKey }, owner);
    await server.fileFn.services.uploads.uploadPartBytes(second.uploadSessionId, 1, body(4), 4, owner);
    await server.updateSession(second.uploadSessionId, crashed);
    await expect(server.fileFn.completeUploadSession({ uploadSessionId: second.uploadSessionId }, owner)).rejects.toMatchObject({
      code: 'FILEFN_UPLOAD_EXPIRED',
    });
    expect(await server.session(second.uploadSessionId)).toMatchObject({ status: 'refused', admission: 'expired' });
    expect(await server.fileFn.createUploadSession({ ...init, idempotencyKey: completeKey }, owner)).toMatchObject({
      uploadSessionId: second.uploadSessionId,
      status: 'expired',
    });
    expect(await server.database.findMany({ model: 'fileVersions' })).toHaveLength(0);
  });

  it('gives an expired body-key session whose legacy publication check fails back with no part to sign', async () => {
    const server = await createServer();
    const input = { ...init, idempotencyKey: 'test-replay-key-adoption' };
    const first = await server.fileFn.createUploadSession(input, owner);
    await server.updateSession(first.uploadSessionId, {
      status: 'in_progress',
      completionPublication: null,
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    server.control.failVersionRead = true;

    const uploads = server.fileFn.services.uploads;
    // Inconclusive: no part is sent, the completion call (retryable) decides it.
    expect(await uploads.createSession(input, owner)).toMatchObject({
      uploadSessionId: first.uploadSessionId,
      status: 'in_progress',
      completionStarted: true,
    });
    const retry = await uploads.createSession(input, owner, { legacyBodyKey: true });
    expect(retry).toMatchObject({ uploadSessionId: first.uploadSessionId, totalParts: 0 });
    expect(await server.database.findMany({ model: 'uploadSessions' })).toHaveLength(1);
    expect(await server.session(first.uploadSessionId)).toMatchObject({ status: 'in_progress' });
  });

  it('takes no more part work and no completion for a session recorded as expired, whatever the worker clock says', async () => {
    let endNow: (() => Promise<void>) | undefined;
    const server = await createServer(async () => endNow?.());
    const session = await server.fileFn.createUploadSession(init, owner);
    await server.fileFn.services.uploads.uploadPartBytes(session.uploadSessionId, 1, body(4), 4, owner);
    // A replay ended it; this worker's clock still puts its expiry in the future.
    await server.updateSession(session.uploadSessionId, { status: 'refused', admission: 'expired', expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    const uploads = server.fileFn.services.uploads;
    const expired = { code: 'FILEFN_UPLOAD_EXPIRED' };
    expect(await uploads.getSessionStatus(session.uploadSessionId, owner)).toMatchObject({ status: 'expired' });
    await expect(uploads.signPart(session.uploadSessionId, 1, 4, owner)).rejects.toMatchObject(expired);
    await expect(uploads.uploadPartBytes(session.uploadSessionId, 1, body(4), 4, owner)).rejects.toMatchObject(expired);
    await expect(uploads.completePart(session.uploadSessionId, 1, 'test-etag', 4, owner)).rejects.toMatchObject(expired);
    await expect(server.fileFn.completeUploadSession({ uploadSessionId: session.uploadSessionId }, owner)).rejects.toMatchObject(expired);
    expect(await server.session(session.uploadSessionId)).toMatchObject({ status: 'refused', admission: 'expired' });
    expect(await server.database.findMany({ model: 'fileVersions' })).toHaveLength(0);

    // A proxy part write that the replay's end overtakes is not recorded either.
    const other = await server.fileFn.createUploadSession({ ...init, fileId: 'file_00000000outcome3' }, owner);
    endNow = async () => {
      endNow = undefined;
      await server.updateSession(other.uploadSessionId, { status: 'refused', admission: 'expired' });
    };
    await expect(uploads.uploadPartBytes(other.uploadSessionId, 1, body(4), 4, owner)).rejects.toMatchObject(expired);
    const parts = await server.database.findMany<Record<string, any>>({ model: 'uploadParts' });
    expect(parts.filter((part) => part.uploadSessionId === other.uploadSessionId)).toHaveLength(0);
  });

  it('finishes an expired session an earlier FileFn left partly published instead of reporting it ended', async () => {
    const server = await createServer();
    const key = 'test-replay-key-0102';
    const session = await server.fileFn.createUploadSession({ ...init, idempotencyKey: key }, owner);
    await server.fileFn.services.uploads.uploadPartBytes(session.uploadSessionId, 1, body(4), 4, owner);
    const stored = await server.fileFn.completeUploadSession({ uploadSessionId: session.uploadSessionId }, owner);
    // As an earlier FileFn left it: the file points at the version, the session never completed.
    await server.updateSession(session.uploadSessionId, {
      status: 'in_progress',
      completionPublication: null,
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });

    const replay = await server.fileFn.createUploadSession({ ...init, idempotencyKey: key }, owner);
    expect(replay.status).not.toBe('expired');
    expect((await server.session(session.uploadSessionId)).status).not.toBe('expired');
    await expect(server.fileFn.completeUploadSession({ uploadSessionId: session.uploadSessionId }, owner)).resolves.toMatchObject(stored);
    expect(await server.database.findMany({ model: 'fileVersions' })).toHaveLength(1);
  });
});
