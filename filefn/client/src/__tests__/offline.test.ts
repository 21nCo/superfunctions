import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFileFnClient } from '../index.js';
import type { FileFnClientConfig } from '../types.js';
import type { OfflineQueuePartition, OfflineQueuePrincipal } from '../offline/queue.js';
import { SharedLockManager, createStorage, deferred, replayScopeOf } from './helpers/offline-fixtures.js';

const BASE = 'https://files.example.com/api/files';
const ALICE: OfflineQueuePartition = { serviceId: 'svc-notes', principal: { kind: 'user', principalId: 'user-alice' } };

let storage: ReturnType<typeof createStorage>;
let locks: SharedLockManager;
let onlineListeners: Array<() => void>;
let server: ReturnType<typeof createServer>;

function setOnline(value: boolean) {
  Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, writable: true, value });
}

async function goOnline() {
  setOnline(true);
  for (const listener of [...onlineListeners]) listener();
}

function envelope(data: unknown): Response {
  return new Response(JSON.stringify({ ok: true, data }), { status: 200, headers: { 'content-type': 'application/json' } });
}

function failure(status: number, code: string, details?: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ ok: false, error: { code, message: code, details } }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * Accepts every upload; records each upload/init's file ID and idempotency
 * header, and each request path. `override` may answer a request instead.
 */
function createServer() {
  const inits: Array<{ fileId: string; key: string | null; bodyKey: unknown }> = [];
  const paths: string[] = [];
  // `ended`: keys whose session a replayed upload/init reports with that status.
  const state: { override?: (path: string) => Response | undefined; ended?: Map<string, 'expired' | 'aborted'> } = {};
  const fetch = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = String(input).slice(BASE.length);
    paths.push(path);
    const overridden = state.override?.(path);
    if (overridden) return overridden;
    if (path === '/upload/init') {
      const body = JSON.parse(String(init.body));
      const key = new Headers(init.headers).get('x-idempotency-key');
      inits.push({ fileId: body.fileId, key, bodyKey: body.idempotencyKey });
      const ended = key ? state.ended?.get(key) : undefined;
      return envelope({
        uploadSessionId: `sess_${inits.length}`,
        uploadMode: 'proxy',
        chunkSizeBytes: 1024,
        totalParts: 1,
        expiresAt: 'x',
        status: ended ?? 'pending',
        ...replayScopeOf(init),
      });
    }
    const sign = /^\/upload\/(sess_\d+)\/parts\/1\/sign$/.exec(path);
    if (sign) return envelope({ url: `/upload/${sign[1]}/parts/1`, headers: {}, expiresAt: 'x' });
    if (/^\/upload\/sess_\d+\/parts\/1$/.test(path)) return envelope({ etag: 'etag', recorded: true });
    const complete = /^\/upload\/sess_(\d+)\/complete$/.exec(path);
    if (complete) return envelope({ fileId: inits[Number(complete[1]) - 1].fileId, versionId: `ver_${complete[1]}` });
    if (path.startsWith('/') && init.method === 'GET') {
      const [fileId, , versionId] = path.slice(1).split('/');
      return envelope({ fileId, versionId: versionId ?? 'ver_remote_1', state: 'ready', source: { mode: 'original', url: '/remote' } });
    }
    return new Response('not found', { status: 404 });
  });
  return { fetch: fetch as unknown as typeof globalThis.fetch, calls: fetch, inits, paths, state };
}

/** Credentials issued for exactly `principal`, as offline.getAuthHeaders must return. */
function boundHeaders(principal: OfflineQueuePrincipal): Record<string, string> | null {
  return principal.kind === 'user' ? { authorization: `Bearer test-token-${principal.principalId}` } : null;
}

/** Clients a test made: disposed after it, so none of them drives a later test's queue. */
const clients: Array<{ dispose(): void }> = [];

function offlineClient(offline: Partial<NonNullable<FileFnClientConfig['offline']>> = {}, tab = 'tab-1', baseUrl = BASE) {
  return track(createFileFnClient({
    baseUrl,
    fetch: server.fetch,
    offline: {
      enabled: true,
      partition: ALICE,
      currentPrincipal: () => (offline.partition ?? ALICE).principal,
      getAuthHeaders: boundHeaders,
      ...offline,
      queue: { coordinator: locks.forTab(tab), ...offline.queue },
    },
  }));
}

function dataFiles(): string[] {
  return storage.root.files().filter((path) => path.endsWith('.bin'));
}

beforeEach(() => {
  storage = createStorage();
  locks = new SharedLockManager();
  server = createServer();
  onlineListeners = [];
  vi.stubGlobal('navigator', { storage: { getDirectory: async () => storage.root } });
  vi.stubGlobal('window', {
    addEventListener: (event: string, cb: () => void) => event === 'online' && onlineListeners.push(cb),
    removeEventListener: (event: string, cb: () => void) => {
      if (event === 'online') onlineListeners = onlineListeners.filter((l) => l !== cb);
    },
  });
  // Still a URL constructor, so the client can classify part URLs.
  vi.stubGlobal('URL', Object.assign(class extends URL {}, {
    createObjectURL: vi.fn((blob: Blob) => `blob:local-${blob.size}`),
    revokeObjectURL: vi.fn(),
  }));
  setOnline(false);
});

function track<T extends { dispose(): void }>(client: T): T {
  clients.push(client);
  return client;
}

afterEach(() => {
  for (const client of clients.splice(0)) client.dispose();
  vi.unstubAllGlobals();
});

describe('offline uploads through the client', () => {
  it('pins the replay service when the public client is constructed, before the queue is opened', async () => {
    vi.stubGlobal('document', { baseURI: 'https://files.example.com/api/home' });
    const client = offlineClient({ implicitReplay: false }, 'tab-1', './files');
    vi.stubGlobal('document', { baseURI: 'https://other.example.test/app/home' });
    const handle = client.uploadFile({ policy: 'p', file: new File(['one'], 'one.txt') });
    const queue = client.getOfflineQueue();
    await vi.waitFor(async () => expect(await queue.list()).toHaveLength(1));

    setOnline(true);
    expect(await client.createOfflineSync().syncAll()).toMatchObject({ succeeded: [handle.fileId] });
    await expect(handle.done()).resolves.toMatchObject({ fileId: handle.fileId });
    expect(server.calls).toHaveBeenCalledTimes(4);
    for (const [url, init] of server.calls.mock.calls) {
      expect(String(url).startsWith(`${BASE}/upload/`)).toBe(true);
      expect(init).toMatchObject({ credentials: 'omit', redirect: 'error' });
    }
  });

  it('TV-CLIENT-OFFLINE-001: stages offline into the partition and publishes once online, sending the key as a header', async () => {
    const client = offlineClient();
    const handle = client.uploadFile({ policy: 'p', file: new File(['content'], 'test.txt', { type: 'text/plain' }), idempotencyKey: 'test-idem-key-0001' });
    const done = handle.done();
    await vi.waitFor(async () => expect(await client.getOfflineQueue().list()).toHaveLength(1));
    expect(server.calls).not.toHaveBeenCalled();
    expect((await client.getOfflineQueue().list())[0]).toMatchObject({ entryId: handle.fileId, fileName: 'test.txt', state: 'provisional' });

    await goOnline();
    expect(await done).toEqual({ fileId: handle.fileId, versionId: 'ver_1' });
    // The caller's key prefixes the generation's own key, sent only as the header.
    expect(server.inits).toEqual([{ fileId: handle.fileId, key: expect.stringMatching(/^test-idem-key-0001:op_/), bodyKey: undefined }]);
    expect((await client.getOfflineQueue().list())[0]).toMatchObject({ state: 'published' });
    expect(dataFiles()).toEqual([]);
  });

  it('syncs right after staging when connectivity already returned', async () => {
    const client = offlineClient();
    const handle = client.uploadFile({ policy: 'p', file: new File(['content'], 'test.txt') });
    setOnline(true);
    expect(await handle.done()).toMatchObject({ fileId: handle.fileId });
  });

  it('TV-CLIENT-002: exposes a pending-local descriptor for a staged image', async () => {
    const client = offlineClient();
    const handle = client.uploadFile({ policy: 'p', file: new File(['image-bytes'], 'photo.jpg', { type: 'image/jpeg' }) });
    await vi.waitFor(async () => expect(await client.getPendingLocalDescriptor(handle.fileId)).not.toBeNull());
    const entry = (await client.getOfflineQueue().list())[0];

    expect(await client.getPendingLocalDescriptor(handle.fileId)).toEqual({
      fileId: handle.fileId,
      uploadSessionId: entry.operationId,
      state: 'pending-local',
      source: expect.objectContaining({ mode: 'local-object-url', kind: 'image', mimeType: 'image/jpeg', previewBehavior: 'direct-image', url: 'blob:local-11' }),
    });
  });

  it('TV-VIEW-002/003: prefers a pending-local PDF unless a version is requested', async () => {
    const client = offlineClient();
    const file = new File(['%PDF-1.4'], 'draft.pdf', { type: 'application/pdf' });
    const handle = client.uploadFile({ policy: 'p', file });
    await vi.waitFor(async () => expect(await client.getOfflineQueue().list()).toHaveLength(1));

    expect(await client.resolveRenderable({ fileId: handle.fileId, intent: 'preview', preferLocal: true })).toMatchObject({
      fileId: handle.fileId,
      state: 'pending-local',
      name: 'draft.pdf',
      size: file.size,
      source: { mode: 'placeholder', placeholderKind: 'pdf-processing' },
    });
    const remote = await client.resolveRenderable({ fileId: handle.fileId, versionId: 'ver_remote_1', intent: 'preview', preferLocal: true });
    expect(remote.versionId).toBe('ver_remote_1');
  });

  it('uses the remote descriptor if the public queue has been disposed', async () => {
    const client = offlineClient();
    client.getOfflineQueue().dispose();
    const fileId = 'file_00000000remote01';
    expect(await client.getPendingLocalDescriptor(fileId)).toBeNull();
    expect(await client.resolveRenderable({ fileId, intent: 'preview', preferLocal: true })).toMatchObject({
      fileId, versionId: 'ver_remote_1', state: 'ready',
    });
  });

  it('uses direct-pdf preview behavior when a preprocessor sets it', async () => {
    const client = offlineClient();
    const handle = client.uploadFile({
      policy: 'p',
      file: new File(['%PDF-1.4'], 'draft.pdf', { type: 'application/pdf' }),
      preprocessors: [{ name: 'pdf', matches: () => true, process: async (ctx) => ({ file: ctx.file, localSource: { previewBehavior: 'direct-pdf' } }) }],
    });
    await vi.waitFor(async () => expect(await client.getOfflineQueue().list()).toHaveLength(1));
    expect(await client.resolveRenderable({ fileId: handle.fileId, intent: 'preview', preferLocal: true })).toMatchObject({
      state: 'pending-local',
      source: { mode: 'original', url: 'blob:local-8' },
    });
  });

  it('TV-CLIENT-OFFLINE-003: aborting rejects done() and removes the staged entry', async () => {
    const client = offlineClient();
    const handle = client.uploadFile({ policy: 'p', file: new File(['content'], 'test.txt') });
    const done = handle.done();
    await vi.waitFor(async () => expect(await client.getOfflineQueue().list()).toHaveLength(1));
    handle.abort();
    await expect(done).rejects.toThrow('Aborted');
    await vi.waitFor(async () => expect(await client.getOfflineQueue().list()).toEqual([]));
    expect(dataFiles()).toEqual([]);
  });

  it('TV-CLIENT-OFFLINE-NEG-001: throws typed errors when offline staging cannot be bound, and refuses it where it cannot be durable', async () => {
    const file = new File(['content'], 'test.txt');
    expect(() => createFileFnClient({ baseUrl: BASE, offline: { enabled: true } }).uploadFile({ policy: 'p', file })).toThrow(
      expect.objectContaining({ code: 'FILEFN_OFFLINE_PARTITION_REQUIRED' }),
    );
    const guest = { serviceId: 'svc-notes', principal: { kind: 'guest', namespace: 'guest-ns-1' } } as const;
    expect(() =>
      createFileFnClient({ baseUrl: BASE, offline: { enabled: true, partition: guest, currentPrincipal: () => guest.principal } }).uploadFile({ policy: 'p', file }),
    ).toThrow(expect.objectContaining({ code: 'FILEFN_OFFLINE_GUEST_TRANSPORT_REQUIRED' }));

    // Without Web Locks the queue is still reachable for its capability result, and staging fails closed.
    // The built-in transport replays only with credentials bound to the partition's principal.
    expect(() =>
      createFileFnClient({ baseUrl: BASE, getAuthHeaders: () => ({}), offline: { enabled: true, partition: ALICE, currentPrincipal: () => ALICE.principal } })
        .uploadFile({ policy: 'p', file }),
    ).toThrow(expect.objectContaining({ code: 'FILEFN_OFFLINE_CREDENTIALS_REQUIRED' }));
    const unlocked = createFileFnClient({
      baseUrl: BASE,
      offline: { enabled: true, partition: ALICE, currentPrincipal: () => ALICE.principal, getAuthHeaders: boundHeaders },
    });
    expect(unlocked.getOfflineQueue().capabilities()).toMatchObject({ durable: false, reason: 'locks-unavailable' });
    await expect(unlocked.uploadFile({ policy: 'p', file }).done()).rejects.toMatchObject({
      code: 'FILEFN_QUEUE_REFUSED',
      details: { reason: 'locks-unavailable' },
    });
    vi.stubGlobal('navigator', { onLine: false });
    const noOpfs = offlineClient();
    expect(noOpfs.getOfflineQueue().capabilities()).toMatchObject({ durable: false, reason: 'storage-unavailable' });
    await expect(noOpfs.uploadFile({ policy: 'p', file }).done()).rejects.toMatchObject({ details: { reason: 'storage-unavailable' } });
    expect(() => noOpfs.uploadFile({ policy: 'p', file, idempotencyKey: ' padded ' })).toThrow(
      expect.objectContaining({ code: 'FILEFN_INVALID_IDEMPOTENCY_KEY' }),
    );
  });
});

describe('offline replay lifecycle', () => {
  it('with implicit replay off, only a started OfflineSync advances work, and a disposed one stops', async () => {
    const client = offlineClient({ implicitReplay: false });
    const first = client.uploadFile({ policy: 'p', file: new File(['one'], 'one.txt') });
    await vi.waitFor(async () => expect(await client.getOfflineQueue().list()).toHaveLength(1));
    await client.getPendingLocalDescriptor(first.fileId);
    await client.resolveRenderable({ fileId: first.fileId, intent: 'preview', preferLocal: true });
    await goOnline();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(server.inits).toEqual([]);

    const sync = client.createOfflineSync();
    sync.start();
    expect(await first.done()).toMatchObject({ fileId: first.fileId });
    expect(server.inits).toHaveLength(1);

    sync.dispose();
    setOnline(false);
    const second = client.uploadFile({ policy: 'p', file: new File(['two'], 'two.txt') });
    await vi.waitFor(async () => expect(await client.getOfflineQueue().list()).toHaveLength(2));
    await goOnline();
    expect(await sync.syncAll()).toEqual({ succeeded: [], failed: [], totalProcessed: 0 });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(server.inits).toHaveLength(1);
    expect(() => sync.start()).toThrow('disposed');
    expect((await client.getOfflineQueue().get(second.fileId))?.state).toBe('provisional');
  });

  it('dispose on logout rejects pending done() and leaves the work to the next client of the same principal', async () => {
    const client = offlineClient();
    const handle = client.uploadFile({ policy: 'p', file: new File(['content'], 'test.txt') });
    const done = handle.done();
    await vi.waitFor(async () => expect(await client.getOfflineQueue().list()).toHaveLength(1));
    client.dispose();
    await expect(done).rejects.toMatchObject({ code: 'FILEFN_QUEUE_DISPOSED' });
    expect(() => client.getOfflineQueue()).toThrow(expect.objectContaining({ code: 'FILEFN_CLIENT_DISPOSED' }));
    expect(await client.getPendingLocalDescriptor(handle.fileId)).toBeNull();

    const bob = offlineClient({ partition: { serviceId: 'svc-notes', principal: { kind: 'user', principalId: 'user-bob' } } }, 'tab-1');
    expect(await bob.getPendingLocalDescriptor(handle.fileId)).toBeNull();
    expect(await bob.getOfflineQueue().list()).toEqual([]);

    setOnline(true);
    const returning = offlineClient({}, 'tab-1');
    expect(await returning.getOfflineQueue().list()).toMatchObject([{ entryId: handle.fileId }]);
    await returning.createOfflineSync().syncAll();
    expect((await returning.getOfflineQueue().get(handle.fileId))?.state).toBe('published');
    expect(server.inits).toHaveLength(1);
  });
  it('disposes every sync createOfflineSync made when the client is disposed', async () => {
    const onSyncError = vi.fn();
    const client = offlineClient({ implicitReplay: false });
    const sync = client.createOfflineSync({ onSyncError, retryDelayMs: 1 });
    sync.start();
    client.dispose();
    expect(sync.isDisposed).toBe(true);
    await goOnline();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(onSyncError).not.toHaveBeenCalled();
  });

  it('binds the replay service, partition and callbacks together before opening the queue', async () => {
    const asked: OfflineQueuePrincipal[] = [];
    const originalPrincipal = { kind: 'user' as const, principalId: 'user-alice' };
    const config: FileFnClientConfig = {
      baseUrl: BASE,
      fetch: server.fetch,
      offline: {
        enabled: true,
        partition: { serviceId: ALICE.serviceId, principal: originalPrincipal },
        implicitReplay: false,
        currentPrincipal: () => ALICE.principal,
        getAuthHeaders: (principal: OfflineQueuePrincipal) => {
          asked.push(principal);
          return boundHeaders(principal);
        },
        queue: { coordinator: locks.forTab('tab-1') },
      },
    };
    const client = track(createFileFnClient(config));
    // The app reuses its config object for another account and another server.
    originalPrincipal.principalId = 'user-bob';
    const newAuth = vi.fn(boundHeaders);
    config.offline!.partition = { serviceId: 'other-service', principal: originalPrincipal };
    config.offline!.currentPrincipal = () => originalPrincipal;
    config.offline!.getAuthHeaders = newAuth;
    config.baseUrl = 'https://other.example.com';
    const handle = client.uploadFile({ policy: 'p', file: new File(['content'], 'test.txt') });
    const queue = client.getOfflineQueue();
    expect(queue.partition).toEqual(ALICE);
    await vi.waitFor(async () => expect(await queue.list()).toHaveLength(1));
    setOnline(true);
    expect(await queue.process(handle.fileId)).toMatchObject({ status: 'published' });
    expect(new Set(asked.map((principal) => (principal.kind === 'user' ? principal.principalId : '')))).toEqual(new Set(['user-alice']));
    expect(newAuth).not.toHaveBeenCalled();
    expect(server.inits).toHaveLength(1);
  });
});

describe('replay transport', () => {
  const BOB_PRINCIPAL: OfflineQueuePrincipal = { kind: 'user', principalId: 'user-bob' };

  async function stagedOffline(client: ReturnType<typeof offlineClient>) {
    const handle = client.uploadFile({ policy: 'p', file: new File(['content'], 'test.txt') });
    await vi.waitFor(async () => expect(await client.getOfflineQueue().list()).toHaveLength(1));
    setOnline(true);
    return handle;
  }

  it('sends no further request once the shared session switches accounts mid-upload, and resumes under the same key', async () => {
    let signedIn: OfflineQueuePrincipal = ALICE.principal;
    const client = offlineClient({ implicitReplay: false, currentPrincipal: () => signedIn });
    const handle = await stagedOffline(client);
    // Another tab sharing the cookies signs in as Bob while init is in flight.
    server.state.override = (path) => {
      if (path === '/upload/init') signedIn = BOB_PRINCIPAL;
      return undefined;
    };
    expect(await client.getOfflineQueue().process(handle.fileId)).toEqual({ status: 'stopped', reason: 'principal-mismatch' });
    expect(server.paths).toEqual(['/upload/init']);
    // Local reads and writes are refused while Bob is signed in.
    await expect(client.getOfflineQueue().list()).rejects.toMatchObject({ code: 'FILEFN_QUEUE_PRINCIPAL_MISMATCH' });
    expect(await client.getPendingLocalDescriptor(handle.fileId)).toBeNull();

    server.state.override = undefined;
    signedIn = ALICE.principal;
    expect(await client.getOfflineQueue().process(handle.fileId)).toMatchObject({ status: 'published' });
    expect(server.inits.map((i) => i.key)).toEqual([server.inits[0].key, server.inits[0].key]);
  });

  it('sends only credentials bound to the partition, even when the account switches away and back while headers resolve', async () => {
    let signedIn: OfflineQueuePrincipal = ALICE.principal;
    const client = createFileFnClient({
      baseUrl: BASE,
      fetch: server.fetch,
      // The shared session flips to Bob and back while its token is read.
      getAuthHeaders: () => {
        signedIn = BOB_PRINCIPAL;
        const headers = { authorization: 'Bearer test-token-bob' };
        signedIn = ALICE.principal;
        return headers;
      },
      offline: {
        enabled: true,
        partition: ALICE,
        implicitReplay: false,
        currentPrincipal: () => signedIn,
        getAuthHeaders: (principal) => (principal.kind === 'user' ? { authorization: `Bearer test-token-${principal.principalId}` } : null),
        queue: { coordinator: locks.forTab('tab-1') },
      },
    });
    const handle = await stagedOffline(client as ReturnType<typeof offlineClient>);
    expect(await client.getOfflineQueue().process(handle.fileId)).toMatchObject({ status: 'published' });
    const sent = server.calls.mock.calls.map(([, init]) => new Headers(init?.headers).get('authorization'));
    expect(sent.length).toBeGreaterThan(0);
    expect(new Set(sent)).toEqual(new Set(['Bearer test-token-user-alice']));
  });

  it('checks the principal before an automatic retry of a request', async () => {
    let signedIn: OfflineQueuePrincipal = ALICE.principal;
    const client = createFileFnClient({
      baseUrl: BASE,
      fetch: server.fetch,
      retryOptions: { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 1 },
      offline: {
        enabled: true,
        partition: ALICE,
        implicitReplay: false,
        currentPrincipal: () => signedIn,
        getAuthHeaders: boundHeaders,
        queue: { coordinator: locks.forTab('tab-1') },
      },
    });
    const handle = await stagedOffline(client as ReturnType<typeof offlineClient>);
    server.state.override = (path) => {
      if (path !== '/upload/init') return undefined;
      signedIn = BOB_PRINCIPAL;
      return failure(503, 'FILEFN_UNAVAILABLE');
    };
    expect(await client.getOfflineQueue().process(handle.fileId)).toEqual({ status: 'stopped', reason: 'principal-mismatch' });
    expect(server.paths).toEqual(['/upload/init']);
  });

  it.each([
    ['a retryable 409 from the proxy part route', '/parts/1', failure(409, 'FILEFN_UPLOAD_COMPLETION_IN_PROGRESS', { retryable: true }), 'same'],
    ['a 410 expiry from part signing', '/parts/1/sign', failure(410, 'FILEFN_UPLOAD_EXPIRED'), 'fresh'],
    ['a 410 abort from the proxy part route', '/parts/1', failure(410, 'FILEFN_UPLOAD_ABORTED'), 'fresh'],
    ['a 410 expiry from completion', '/complete', failure(410, 'FILEFN_UPLOAD_EXPIRED'), 'fresh'],
    ['a 403 from completion', '/complete', failure(403, 'FILEFN_FORBIDDEN'), 'same'],
    ['a status-only 423', '/complete', new Response('locked', { status: 423 }), 'same'],
    ['a completion that names no file', '/complete', envelope({ versionId: 'ver_x' }), 'same'],
  ] as const)('keeps the generation recoverable after %s', async (_label, suffix, response, key) => {
    const client = offlineClient({ implicitReplay: false });
    const handle = await stagedOffline(client);
    let failed = false;
    server.state.override = (path) => {
      if (failed || !path.endsWith(suffix) || (suffix === '/parts/1' && path.endsWith('/sign'))) return undefined;
      failed = true;
      return response.clone();
    };
    const queue = client.getOfflineQueue();
    // A request other than upload/init cannot tell an ended session from one a
    // live completion still finishes: the outcome stays unknown, same key.
    expect(await queue.process(handle.fileId)).toMatchObject({ status: 'provisional', reason: 'ambiguous', entry: { phase: 'uploading' } });
    if (key === 'same') {
      expect(await queue.process(handle.fileId)).toMatchObject({ status: 'published' });
      expect(server.inits).toHaveLength(2);
      expect(server.inits[1].key).toBe(server.inits[0].key);
    } else {
      // The replay's upload/init confirms the session ended: a fresh key is journaled and used at once.
      server.state.ended = new Map([[server.inits[0].key!, (response.status === 410 && suffix === '/parts/1' ? 'aborted' : 'expired')]]);
      expect(await queue.process(handle.fileId)).toMatchObject({ status: 'published' });
      expect(server.inits).toHaveLength(3);
      expect(server.inits[1].key).toBe(server.inits[0].key);
      expect(server.inits[2].key).not.toBe(server.inits[0].key);
    }
  });

  it('rejects an outstanding done() with the refused cancel when aborted during publication, and keeps the publication journaled', async () => {
    const publication = new Promise<never>(() => {});
    const client = offlineClient({ queue: { hooks: { publish: { run: () => publication } } } });
    const handle = await stagedOffline(client);
    const done = handle.done();
    // Never settles: the publication hangs until the client is disposed after the test.
    client.getOfflineQueue().processAll().catch(() => {});
    await vi.waitFor(async () => expect((await client.getOfflineQueue().list())[0]).toMatchObject({ phase: 'publishing' }));
    handle.abort();
    // The cancel's refusal is the handle's: the generation is not cancelled.
    await expect(done).rejects.toMatchObject({ code: 'FILEFN_QUEUE_UPLOAD_STARTED' });
    expect((await client.getOfflineQueue().list())[0]).toMatchObject({ phase: 'publishing', state: 'provisional' });
  });
});

describe('local previews of a file staged by several entries', () => {
  it('previews the highest generation through the client and resolveRenderable, not the entry touched last', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-11-26T10:00:00.000Z'));
      const client = offlineClient({ implicitReplay: false });
      const queue = client.getOfflineQueue();
      const fileId = 'file_00000000preview1';
      const older = await queue.stage({ policy: 'p', file: new File(['old'], 'old.png', { type: 'image/png' }), fileId, entryId: 'older' });
      await queue.stage({ policy: 'p', file: new File(['newer!'], 'new.png', { type: 'image/png' }), fileId, entryId: 'newer' });
      if (older.status !== 'staged') throw new Error('not staged');
      vi.setSystemTime(new Date('2026-11-26T10:05:00.000Z'));
      // Touches only the older entry's journal.
      expect(await queue.hold('older', older.entry.generation)).toMatchObject({ status: 'held' });

      expect(await client.getPendingLocalDescriptor(fileId)).toMatchObject({ source: { url: 'blob:local-6' } });
      expect(await client.resolveRenderable({ fileId, intent: 'preview', preferLocal: true })).toMatchObject({
        state: 'pending-local',
        name: 'new.png',
        size: 6,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('previews the older pending generation through the client and resolveRenderable once the newer one is cancelled', async () => {
    const client = offlineClient({ implicitReplay: false });
    const queue = client.getOfflineQueue();
    const fileId = 'file_00000000preview2';
    await queue.stage({ policy: 'p', file: new File(['old'], 'old.png', { type: 'image/png' }), fileId, entryId: 'older' });
    await queue.stage({ policy: 'p', file: new File(['newer!'], 'new.png', { type: 'image/png' }), fileId, entryId: 'newer' });
    expect(await client.getPendingLocalDescriptor(fileId)).toMatchObject({ source: { url: 'blob:local-6' } });
    expect(await queue.cancel('newer')).toBe(true);
    expect(await client.getPendingLocalDescriptor(fileId)).toMatchObject({ source: { url: 'blob:local-3' } });
    expect(await client.resolveRenderable({ fileId, intent: 'preview', preferLocal: true })).toMatchObject({
      state: 'pending-local',
      name: 'old.png',
      size: 3,
    });
  });
});

describe('architecture reset: an offline upload is runnable only once its staging call lets it go', () => {
  /** Tab 1's coordinator: holds back the return of the next partition-lock request, or fails the next one. */
  function scriptedCoordinator() {
    const inner = locks.forTab('tab-1');
    const control: {
      hold?: Promise<void>;
      reached?: () => void;
      failNext?: Error;
      before?: Promise<void>;
      beforeReached?: () => void;
    } = {};
    const coordinator: typeof inner = {
      request: (async (lock: string, options: unknown, callback: unknown) => {
        const partitionLock =
          !lock.includes(':entry:') && !lock.includes(':admission:') && !lock.startsWith('filefn-offline-legacy:');
        if (partitionLock && control.failNext) {
          const error = control.failNext;
          control.failNext = undefined;
          throw error;
        }
        if (partitionLock && control.before) {
          const before = control.before;
          control.before = undefined;
          control.beforeReached?.();
          await before;
        }
        const value = await (inner.request as (...args: unknown[]) => Promise<unknown>)(lock, options, callback);
        if (partitionLock && control.hold) {
          const hold = control.hold;
          control.hold = undefined;
          control.reached?.();
          await hold;
        }
        return value;
      }) as typeof inner.request,
    };
    const holdNext = () => {
      let release!: () => void;
      let reached!: () => void;
      control.hold = new Promise<void>((resolve) => (release = resolve));
      const reachedPromise = new Promise<void>((resolve) => (reached = resolve));
      control.reached = reached;
      return { reached: reachedPromise, release };
    };
    /** Holds the next partition-lock request back before it asks for the lock. */
    const delayNext = () => {
      let release!: () => void;
      let reached!: () => void;
      control.before = new Promise<void>((resolve) => (release = resolve));
      const reachedPromise = new Promise<void>((resolve) => (reached = resolve));
      control.beforeReached = reached;
      return { reached: reachedPromise, release };
    };
    return { coordinator, holdNext, delayNext, control };
  }

  it('cancels a generation aborted while it is staged: another tab never uploads it', async () => {
    const scripted = scriptedCoordinator();
    const client = offlineClient({ implicitReplay: false, queue: { coordinator: scripted.coordinator } });
    const other = offlineClient({ implicitReplay: false }, 'tab-2').getOfflineQueue();
    const gate = scripted.holdNext();
    const handle = client.uploadFile({ policy: 'p', file: new File(['content'], 'test.txt') });
    const done = handle.done();
    await gate.reached;
    // Staged and journaled, but the staging call has not let it go: another tab's pass does not run it.
    expect(await other.processAll()).toEqual([{ entryId: handle.fileId, result: expect.objectContaining({ status: 'provisional', reason: 'held' }) }]);
    handle.abort();
    gate.release();
    await expect(done).rejects.toThrow('Aborted');
    expect(await other.processAll()).toEqual([]);
    expect(await other.list()).toEqual([]);
    expect(server.inits).toEqual([]);
  });

  it('rejects the handle when the abort cannot be journaled; the admission hold ends with the call', async () => {
    const scripted = scriptedCoordinator();
    const client = offlineClient({ implicitReplay: false, queue: { coordinator: scripted.coordinator } });
    const other = offlineClient({ implicitReplay: false }, 'tab-2').getOfflineQueue();
    const gate = scripted.holdNext();
    const handle = client.uploadFile({ policy: 'p', file: new File(['content'], 'test.txt') });
    const done = handle.done();
    await gate.reached;
    handle.abort();
    const lost = new Error('test lock lost');
    scripted.control.failNext = lost;
    gate.release();
    await expect(done).rejects.toBe(lost);
    // The abort was never journaled: the hold was the call's, and the call is
    // over, so the generation is its principal's to run (never held forever).
    expect(await other.list()).toEqual([expect.objectContaining({ entryId: handle.fileId, holds: [] })]);
    expect(await other.processAll()).toEqual([{ entryId: handle.fileId, result: expect.objectContaining({ status: 'published' }) }]);
  });
  it('decides release or cancellation in the transaction that ends the hold: an abort while it waits sends nothing', async () => {
    const scripted = scriptedCoordinator();
    const client = offlineClient({ implicitReplay: false, queue: { coordinator: scripted.coordinator } });
    const other = offlineClient({ implicitReplay: false }, 'tab-2').getOfflineQueue();
    const staged = scripted.holdNext();
    const handle = client.uploadFile({ policy: 'p', file: new File(['content'], 'test.txt') });
    const done = handle.done();
    await staged.reached;
    // The request that ends the staging hold waits for the lock, then holds its return.
    const entering = scripted.delayNext();
    staged.release();
    await entering.reached;
    const ending = scripted.holdNext();
    expect(await other.processAll()).toEqual([{ entryId: handle.fileId, result: expect.objectContaining({ reason: 'held' }) }]);
    handle.abort();
    entering.release();
    await ending.reached;
    // Committed by now, and nothing was ever runnable: another tab polling finds nothing to send.
    expect(await other.processAll()).toEqual([]);
    ending.release();
    await expect(done).rejects.toThrow('Aborted');
    expect(await other.list()).toEqual([]);
    expect(server.inits).toEqual([]);
  });

  it('an abort while the staging call returns from its committed release cancels through the partition lock at once', async () => {
    const scripted = scriptedCoordinator();
    const client = offlineClient({ implicitReplay: false, queue: { coordinator: scripted.coordinator } });
    const other = offlineClient({ implicitReplay: false }, 'tab-2').getOfflineQueue();
    const staged = scripted.holdNext();
    const handle = client.uploadFile({ policy: 'p', file: new File(['content'], 'test.txt') });
    const done = handle.done();
    await staged.reached;
    // The transaction that ends the staging hold commits the release, then holds its return.
    const ending = scripted.holdNext();
    staged.release();
    await ending.reached;
    handle.abort();
    // Requested at once, not when the staging call returns: no tab finds anything to send.
    await vi.waitFor(async () => expect(await other.list()).toEqual([]));
    expect(await other.processAll()).toEqual([]);
    ending.release();
    await expect(done).rejects.toThrow('Aborted');
    expect(server.inits).toEqual([]);
  });

  it('an abort after another tab claimed the upload keeps the generation and its key, and rejects done() typed', async () => {
    const client = offlineClient({ implicitReplay: false });
    const other = offlineClient({ implicitReplay: false }, 'tab-2').getOfflineQueue();
    // The first completion's outcome is unknown (another request is completing it).
    server.state.override = (path) => (path === '/upload/sess_1/complete' ? failure(409, 'FILEFN_UPLOAD_COMPLETION_IN_PROGRESS') : undefined);
    const handle = client.uploadFile({ policy: 'p', file: new File(['content'], 'test.txt') });
    const done = handle.done();
    void done.catch(() => {});
    await vi.waitFor(async () => {
      await other.processAll();
      expect(server.inits).toHaveLength(1);
    });
    handle.abort();
    await expect(done).rejects.toMatchObject({ code: 'FILEFN_QUEUE_UPLOAD_STARTED' });
    // Nothing was removed: journal, key and bytes stay for the replay.
    expect(await other.list()).toEqual([expect.objectContaining({ entryId: handle.fileId, phase: 'uploading', state: 'provisional' })]);
    server.state.override = undefined;
    expect(await other.processAll()).toEqual([{ entryId: handle.fileId, result: expect.objectContaining({ status: 'published' }) }]);
    expect(server.inits).toHaveLength(2);
    expect(server.inits[1].key).toBe(server.inits[0].key);
  });

  it('a reload between the staging commit and the release leaves the generation to replay under its recorded key', async () => {
    const scripted = scriptedCoordinator();
    const client = offlineClient({ implicitReplay: false, queue: { coordinator: scripted.coordinator } });
    const staged = scripted.holdNext();
    const handle = client.uploadFile({ policy: 'p', file: new File(['content'], 'test.txt'), idempotencyKey: 'test-idem-key-0001' });
    const done = handle.done();
    void done.catch(() => {});
    await staged.reached;
    // The tab goes away: its locks, the staging call's admission lock included, are released.
    locks.closeTab('tab-1');
    staged.release();
    await expect(done).rejects.toThrow();
    const reloaded = offlineClient({ implicitReplay: false }, 'tab-3').getOfflineQueue();
    const [entry] = await reloaded.list();
    expect(entry).toMatchObject({ entryId: handle.fileId, holds: [] });
    expect(await reloaded.processAll()).toEqual([{ entryId: handle.fileId, result: expect.objectContaining({ status: 'published' }) }]);
    expect(server.inits).toEqual([{ fileId: handle.fileId, key: `test-idem-key-0001:${entry.operationId}`, bodyKey: undefined }]);
  });

  it('a disposal between the staging commit and the release leaves the generation runnable', async () => {
    const scripted = scriptedCoordinator();
    const client = offlineClient({ implicitReplay: false, queue: { coordinator: scripted.coordinator } });
    const staged = scripted.holdNext();
    const handle = client.uploadFile({ policy: 'p', file: new File(['content'], 'test.txt') });
    const done = handle.done();
    void done.catch(() => {});
    await staged.reached;
    client.dispose();
    staged.release();
    await expect(done).rejects.toThrow();
    const next = offlineClient({ implicitReplay: false }).getOfflineQueue();
    expect(await next.processAll()).toEqual([{ entryId: handle.fileId, result: expect.objectContaining({ status: 'published' }) }]);
    expect(server.inits).toHaveLength(1);
  });

  it('a principal switch that refuses a committed staging leaves it runnable for its principal', async () => {
    const scripted = scriptedCoordinator();
    let current: OfflineQueuePrincipal = ALICE.principal;
    const client = offlineClient({
      implicitReplay: false,
      currentPrincipal: () => current,
      queue: { coordinator: scripted.coordinator },
    });
    const staged = scripted.holdNext();
    const handle = client.uploadFile({ policy: 'p', file: new File(['content'], 'test.txt') });
    const done = handle.done();
    void done.catch(() => {});
    await staged.reached;
    // Another tab signs in as Bob before the staging call returns.
    current = { kind: 'user', principalId: 'user-bob' };
    staged.release();
    await expect(done).rejects.toMatchObject({ code: 'FILEFN_QUEUE_REFUSED' });
    expect(server.inits).toEqual([]);
    // Alice is back (here, in another tab): her generation replays.
    current = ALICE.principal;
    const alice = offlineClient({ implicitReplay: false }, 'tab-2').getOfflineQueue();
    expect(await alice.processAll()).toEqual([{ entryId: handle.fileId, result: expect.objectContaining({ status: 'published' }) }]);
    expect(server.inits).toHaveLength(1);
  });
});

describe('round 21: the built-in uploader marks a generation dispatched only right before a request goes out', () => {
  it.each([
    ['stall', 'credentials that have not resolved yet'],
    ['null', 'no credentials for the principal'],
  ] as const)('an uploadFile abort with %s credentials (%s) cancels the generation and sends nothing', async (mode, _label) => {
    let asked!: () => void;
    const askedForCredentials = new Promise<void>((resolve) => (asked = resolve));
    const getAuthHeaders = vi.fn(() => {
      asked();
      return mode === 'stall' ? new Promise<Record<string, string> | null>(() => {}) : Promise.resolve(null);
    });
    const client = offlineClient({ implicitReplay: false, getAuthHeaders });
    const handle = client.uploadFile({ policy: 'p', file: new File(['content'], 'test.txt') });
    const done = handle.done();
    void done.catch(() => {});
    const queue = client.getOfflineQueue();
    await vi.waitFor(async () => expect(await queue.list()).toEqual([expect.objectContaining({ entryId: handle.fileId, holds: [] })]));
    setOnline(true);
    const pass = queue.process(handle.fileId);
    await askedForCredentials;
    if (mode === 'null') {
      // The generation waits for credentials under its key: nothing was sent.
      expect(await pass).toMatchObject({ status: 'provisional' });
    }
    handle.abort();
    await expect(done).rejects.toThrow('Aborted');
    expect(await queue.list()).toEqual([]);
    if (mode === 'stall') expect(await pass).toMatchObject({ status: expect.stringMatching(/^(stopped|not-found|superseded)$/) });
    expect(server.calls).not.toHaveBeenCalled();
    expect(dataFiles()).toEqual([]);
  });

  it('an abort after the first request was admitted still keeps the generation (FILEFN_QUEUE_UPLOAD_STARTED)', async () => {
    let admitted!: () => void;
    const initSent = new Promise<void>((resolve) => (admitted = resolve));
    let releaseInit!: () => void;
    const initGate = new Promise<void>((resolve) => (releaseInit = resolve));
    const client = offlineClient({ implicitReplay: false });
    const original = server.calls.getMockImplementation()!;
    // The first upload/init is admitted and sent, then its answer is held back.
    server.calls.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/upload/init')) {
        admitted();
        await initGate;
      }
      return original(input, init);
    });
    const handle = client.uploadFile({ policy: 'p', file: new File(['content'], 'test.txt') });
    const done = handle.done();
    void done.catch(() => {});
    const queue = client.getOfflineQueue();
    await vi.waitFor(async () => expect(await queue.list()).toEqual([expect.objectContaining({ entryId: handle.fileId, holds: [] })]));
    setOnline(true);
    const pass = queue.process(handle.fileId);
    await initSent;
    handle.abort();
    await expect(done).rejects.toMatchObject({ code: 'FILEFN_QUEUE_UPLOAD_STARTED' });
    releaseInit();
    await pass;
    expect(await queue.list()).toEqual([expect.objectContaining({ entryId: handle.fileId })]);
  });
});

describe('stalled offline upload preparation', () => {
  it.each([
    ['abort', { name: 'AbortError' }],
    ['dispose', { code: 'FILEFN_CLIENT_DISPOSED' }],
  ] as const)('%s settles done promptly and late preparation stages nothing', async (stop, expected) => {
    const preprocessing = deferred<void>();
    const gate = deferred<void>();
    const client = offlineClient({ implicitReplay: false });
    const handle = client.uploadFile({
      policy: 'p',
      file: new File(['content'], 'test.txt'),
      preprocessors: [{
        name: 'stall',
        matches: () => true,
        process: async (ctx) => {
          preprocessing.resolve();
          await gate.promise;
          return { file: ctx.file };
        },
      }],
    });
    const done = handle.done();
    void done.catch(() => {});
    try {
      await preprocessing.promise;
      if (stop === 'abort') handle.abort();
      else client.dispose();
      await expect(done).rejects.toMatchObject(expected);
    } finally {
      gate.resolve();
    }
    // Flush the continuation of the released preprocessor and any staging it attempts.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const queue = (stop === 'dispose' ? offlineClient({ implicitReplay: false }) : client).getOfflineQueue();
    expect(await queue.list()).toEqual([]);
    setOnline(true);
    expect(await queue.process(handle.fileId)).toMatchObject({ status: 'not-found' });
    expect(server.calls).not.toHaveBeenCalled();
    expect(dataFiles()).toEqual([]);
  });
});

describe('offline admission before durable staging', () => {
  it.each([
    { phase: 'blob bytes', stop: 'abort', expected: { name: 'AbortError' } },
    { phase: 'storage root', stop: 'abort', expected: { name: 'AbortError' } },
    { phase: 'blob bytes', stop: 'dispose', expected: { code: 'FILEFN_QUEUE_DISPOSED' } },
    { phase: 'storage root', stop: 'dispose', expected: { code: 'FILEFN_QUEUE_DISPOSED' } },
  ])('$stop settles done while waiting for $phase', async ({ phase, stop, expected }) => {
    const reached = deferred<void>();
    const release = deferred<void>();
    const file = new File(['body'], 'test.txt');
    const getRoot = async () => {
      if (phase === 'storage root') {
        reached.resolve();
        await release.promise;
      }
      return storage.root;
    };
    if (phase === 'blob bytes') {
      const read = file.arrayBuffer.bind(file);
      vi.spyOn(file, 'arrayBuffer').mockImplementation(async () => {
        reached.resolve();
        await release.promise;
        return read();
      });
    }
    const client = offlineClient({ implicitReplay: false, queue: { getRoot } });
    const upload = client.uploadFile({ policy: 'p', file });
    const settled = vi.fn();
    const done = upload.done().then(settled, settled);
    try {
      await reached.promise;
      if (stop === 'abort') upload.abort();
      else client.dispose();
      await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(expect.objectContaining(expected)));
      expect(dataFiles()).toEqual([]);
    } finally {
      release.resolve();
      await done;
    }
    const fresh = offlineClient({ implicitReplay: false }, 'tab-2');
    expect(await fresh.getOfflineQueue().list()).toEqual([]);
    expect(server.calls).not.toHaveBeenCalled();
  });
});

describe('PR round 5: an admission refused as its coordinator returns withdraws the dispatched mark', () => {
  type Dir = { values(): AsyncIterable<{ kind: string; name: string }>; getDirectoryHandle(name: string): Promise<Dir>; getFileHandle(name: string): Promise<{ getFile(): Promise<Blob> }> };

  /** How many journals in storage mark their generation dispatched. */
  async function dispatchedMarks(): Promise<number> {
    let count = 0;
    const walk = async (dir: Dir): Promise<void> => {
      for await (const entry of dir.values()) {
        if (entry.kind === 'directory') await walk(await dir.getDirectoryHandle(entry.name));
        else if (entry.name === 'journal.json' && (await (await (await dir.getFileHandle(entry.name)).getFile()).text()).includes('"dispatched":true')) count++;
      }
    };
    await walk(storage.root as unknown as Dir);
    return count;
  }

  /** Tab 1's coordinator: runs `action` once, as the partition-lock request that wrote the first dispatched mark returns. */
  function onAdmissionReturn(action: () => void | Promise<void>) {
    const inner = locks.forTab('tab-1');
    let fired = false;
    const coordinator: typeof inner = {
      request: (async (lock: string, options: unknown, callback: unknown) => {
        const value = await (inner.request as (...args: unknown[]) => Promise<unknown>)(lock, options, callback);
        const partitionLock = !lock.includes(':entry:') && !lock.includes(':admission:') && !lock.startsWith('filefn-offline-legacy:');
        if (partitionLock && !fired && (await dispatchedMarks()) > 0) {
          fired = true;
          await action();
        }
        return value;
      }) as typeof inner.request,
    };
    return coordinator;
  }

  it.each(['principal switch', 'pass abort'] as const)('a %s there sends nothing, and an uploadFile abort then removes the generation', async (mode) => {
    let current: OfflineQueuePrincipal = ALICE.principal;
    const passController = new AbortController();
    const coordinator = onAdmissionReturn(() => {
      if (mode === 'principal switch') current = { kind: 'user', principalId: 'user-bob' };
      else passController.abort();
    });
    const client = offlineClient({ implicitReplay: false, currentPrincipal: () => current, queue: { coordinator } });
    const handle = client.uploadFile({ policy: 'p', file: new File(['content'], 'test.txt') });
    const done = handle.done();
    void done.catch(() => {});
    const queue = client.getOfflineQueue();
    await vi.waitFor(async () => expect(await queue.list()).toEqual([expect.objectContaining({ entryId: handle.fileId, holds: [] })]));
    setOnline(true);
    const result = await queue.process(handle.fileId, { signal: passController.signal });
    expect(result).toMatchObject(mode === 'principal switch' ? { status: 'stopped', reason: 'principal-mismatch' } : { status: 'stopped' });
    expect(server.calls).not.toHaveBeenCalled();
    // A stopped pass returns before its step settles; under the same
    // principal the step then clears the journal mark.
    if (mode === 'pass abort') await vi.waitFor(async () => expect(await dispatchedMarks()).toBe(0));
    current = ALICE.principal;
    handle.abort();
    await expect(done).rejects.toThrow('Aborted');
    expect(await queue.list()).toEqual([]);
    expect(server.calls).not.toHaveBeenCalled();
    expect(dataFiles()).toEqual([]);
  });

  it('keeps the mark when another tab wrote the generation before the refusal: the abort reports the upload started', async () => {
    const passController = new AbortController();
    let fileId = '';
    const coordinator = onAdmissionReturn(async () => {
      passController.abort();
      // While the admitting coordinator has not returned, another tab writes the record.
      const other = offlineClient({ implicitReplay: false }, 'tab-2').getOfflineQueue();
      const held = await other.hold(fileId, 1);
      if (held.status !== 'held') throw new Error('not held');
      expect(await other.release(fileId, 1, held.holdId)).toBe(true);
    });
    const client = offlineClient({ implicitReplay: false, queue: { coordinator } });
    const handle = client.uploadFile({ policy: 'p', file: new File(['content'], 'test.txt') });
    fileId = handle.fileId;
    const done = handle.done();
    void done.catch(() => {});
    const queue = client.getOfflineQueue();
    await vi.waitFor(async () => expect(await queue.list()).toEqual([expect.objectContaining({ entryId: fileId, generation: 1, holds: [] })]));
    setOnline(true);
    expect(await queue.process(fileId, { signal: passController.signal })).toMatchObject({ status: 'stopped' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await dispatchedMarks()).toBe(1);
    handle.abort();
    await expect(done).rejects.toMatchObject({ code: 'FILEFN_QUEUE_UPLOAD_STARTED' });
    expect(await queue.list()).toEqual([expect.objectContaining({ entryId: fileId })]);
    expect(server.calls).not.toHaveBeenCalled();
  });
});
