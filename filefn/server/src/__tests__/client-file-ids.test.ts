import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { instrumentAdapter, type Adapter } from '@superfunctions/db';
import { normalizeObservability } from '@superfunctions/observability';
import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import type { StorageAdapter } from '@superfunctions/storage';
import { createNotFoundError } from '@superfunctions/storage/internal/errors';
import type { Authorizer } from '@superfunctions/files';
import { createDefaultAuthorizer, createFileFn, type FileFnConfig, type QuotaProvider } from '../index.js';
import { getSchema, getSchemaMap } from '../schema.js';
import { deriveImportId, generateFileFnId, stitchKey } from '../ids.js';
import { findImportedKeys, findStorageRefUse, storageRef } from '../storage-references.js';
import {
  createKeyedSerializer,
  isValidClientFileId,
  parseRequestedFileId,
  SERIALIZED_WAIT_TIMEOUT_MS,
} from '../upload-sessions/file-id.js';
import { generateFileId } from '../../../client/src/upload-manager.js';
import { deferred } from '../../../client/src/__tests__/helpers/queue-tabs.js';

type Mode = 'multipart' | 'proxy';

/**
 * Byte-keeping storage fixture. In multipart mode the test plays the client's
 * PUT to a signed part URL with `putSignedPart`; completion concatenates the
 * parts into the object. In proxy mode FileFn streams the bytes itself.
 */
function createStorage(mode: Mode) {
  const objects = new Map<string, Uint8Array>();
  const uploads = new Map<string, { key: string; parts: Map<number, Uint8Array> }>();
  /** Keys whose next deleteObject calls fail (count per key). */
  const deleteFailures = new Map<string, number>();
  /** Storage completion of these final keys waits for the promise. */
  const gates = new Map<string, Promise<void>>();
  /** statObject of these keys waits for the promise (after storage completion). */
  const statHolds = new Map<string, Promise<void>>();
  /** Storage-completion attempts per final key. */
  const finalizeAttempts = new Map<string, number>();
  let onFinalize: ((key: string, attempt: number) => void) | undefined;
  /** Like the local adapter, opening an upload stream empties the object at once. */
  let truncateOnOpen = false;
  const noteFinalize = (key: string) => {
    const attempt = (finalizeAttempts.get(key) ?? 0) + 1;
    finalizeAttempts.set(key, attempt);
    onFinalize?.(key, attempt);
  };
  let uploadCounter = 0;

  const storage: StorageAdapter = {
    name: `test-${mode}`,
    capabilities: {
      signedUploadUrls: mode === 'multipart',
      signedDownloadUrls: false,
      multipart: mode === 'multipart',
      proxyStreamingUpload: mode === 'proxy',
      proxyStreamingDownload: true,
    },
    async createMultipartUpload(input) {
      const uploadId = `mpu_${++uploadCounter}`;
      uploads.set(uploadId, { key: input.key, parts: new Map() });
      return { uploadId };
    },
    async signMultipartUploadPartUrl(input) {
      return { url: `https://storage.test/${input.uploadId}/${input.partNumber}`, headers: {} };
    },
    async completeMultipartUpload(input) {
      noteFinalize(input.key);
      const upload = uploads.get(input.uploadId);
      if (!upload) {
        // S3 and R2 answer NoSuchUpload.
        throw new Error(`NoSuchUpload: ${input.uploadId}`);
      }
      await gates.get(upload.key);
      const chunks = input.parts.map((part) => upload.parts.get(part.partNumber)!);
      objects.set(upload.key, Buffer.concat(chunks));
      uploads.delete(input.uploadId);
    },
    async abortMultipartUpload(input) {
      uploads.delete(input.uploadId);
    },
    async statObject(input) {
      await statHolds.get(input.key);
      const bytes = objects.get(input.key);
      if (!bytes) throw createNotFoundError(`object not found: ${input.key}`);
      return { key: input.key, size: bytes.byteLength };
    },
    async deleteObject(input) {
      const failures = deleteFailures.get(input.key) ?? 0;
      if (failures > 0) {
        deleteFailures.set(input.key, failures - 1);
        throw new Error(`transient delete failure: ${input.key}`);
      }
      objects.delete(input.key);
    },
    async openUploadStream(input) {
      if (!input.key.includes('.part')) noteFinalize(input.key);
      await gates.get(input.key);
      if (truncateOnOpen) objects.set(input.key, new Uint8Array(0));
      const chunks: Uint8Array[] = [];
      return new WritableStream<Uint8Array>({
        write(chunk) {
          chunks.push(chunk);
        },
        close() {
          objects.set(input.key, Buffer.concat(chunks));
        },
      });
    },
    async openDownloadStream(input) {
      const bytes = objects.get(input.key);
      if (!bytes) throw new Error(`object not found: ${input.key}`);
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      });
    },
  };

  return {
    storage,
    objects,
    uploads,
    deleteFailures,
    /**
     * Holds the first completion of `key` after it finalized storage until a
     * second finalization of the same key starts, or `maxMs` passes.
     */
    holdAfterFirstFinalize(key: string, maxMs = 50) {
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      statHolds.set(key, Promise.race([released, new Promise<void>((resolve) => setTimeout(resolve, maxMs))]));
      onFinalize = (finalized, attempt) => {
        if (finalized === key && attempt >= 2) release();
      };
      return () => finalizeAttempts.get(key) ?? 0;
    },
    /** Holds statObject of `key` (after storage completion) until the returned release is called. */
    holdStat(key: string): () => void {
      let release!: () => void;
      statHolds.set(key, new Promise<void>((resolve) => { release = resolve; }));
      return () => {
        statHolds.delete(key);
        release();
      };
    },
    finalizeCount(key: string): number {
      return finalizeAttempts.get(key) ?? 0;
    },
    /** Opening an upload stream truncates the object, as on the local adapter. */
    truncateObjectsOnOpen() {
      truncateOnOpen = true;
    },
    /** Holds storage completion of `key` until the returned release is called. */
    gate(key: string): () => void {
      let release!: () => void;
      gates.set(key, new Promise<void>((resolve) => { release = resolve; }));
      return () => {
        gates.delete(key);
        release();
      };
    },
    putSignedPart(url: string, bytes: Uint8Array): string {
      const [uploadId, partNumber] = new URL(url).pathname.slice(1).split('/');
      const upload = uploads.get(uploadId);
      if (!upload) throw new Error(`no such upload: ${uploadId}`);
      upload.parts.set(Number(partNumber), bytes);
      return `"${createHash('md5').update(bytes).digest('hex')}"`;
    },
  };
}

/**
 * Memory adapter that enforces the unique `files.fileId` and
 * `fileVersions.versionId` columns, like Postgres. `hooks` let a test hold an
 * insert to line up two processes' commit sections.
 */
function createUniqueEnforcingDb(hooks: {
  before?: (model: string) => Promise<void>;
  after?: (model: string) => void;
  afterFindOne?: (model: string, result: unknown) => Promise<void>;
}): Adapter {
  const base = memoryAdapter();
  const uniqueColumns: Record<string, string> = { files: 'fileId', fileVersions: 'versionId', uploadSessions: 'scopedIdempotencyKey' };
  return {
    ...base,
    async findOne(params) {
      const result = await base.findOne(params);
      await hooks.afterFindOne?.(params.model, result);
      return result as any;
    },
    async create(params) {
      await hooks.before?.(params.model);
      const column = uniqueColumns[params.model];
      // A unique index ignores NULLs (unkeyed upload sessions).
      if (column && params.data[column] != null) {
        const existing = await base.findOne({
          model: params.model,
          where: [{ field: column, operator: 'eq', value: params.data[column] }],
          namespace: params.namespace,
        });
        if (existing) {
          throw new Error(`duplicate key value violates unique constraint "${params.model}_${column}"`);
        }
      }
      const created = await base.create(params);
      hooks.after?.(params.model);
      return created;
    },
  } as Adapter;
}

function createApp(options: {
  mode: Mode;
  database?: Adapter;
  storageFixture?: ReturnType<typeof createStorage>;
  quota?: QuotaProvider;
  observability?: FileFnConfig['observability'];
  /** Use the grant-aware authorizer instead of the owner-only default. */
  grants?: boolean;
  authorizer?: Authorizer;
  /** `createFileFn` of a separately loaded module graph, to model another process. */
  createFileFn?: typeof createFileFn;
  dedup?: boolean;
  completionTimeoutSeconds?: number;
}) {
  const fixture = options.storageFixture ?? createStorage(options.mode);
  const database = options.database ?? memoryAdapter();
  const fileFn = (options.createFileFn ?? createFileFn)({
    database,
    listCursorKey: 'test-list-cursor-key-not-a-real-secret',
    authorizer: options.authorizer ?? (options.grants ? createDefaultAuthorizer({ db: database }) : undefined),
    storage: fixture.storage,
    policies: [{ name: 'doc', contentTypes: ['text/plain'], visibility: 'private' }],
    quota: options.quota,
    observability: options.observability,
    dedup: options.dedup ? { enabled: true } : undefined,
    completionTimeoutSeconds: options.completionTimeoutSeconds,
    auth: {
      required: false,
      resolveSession: async (request) => {
        const user = request.headers.get('x-test-user');
        return user ? { principalId: user } : null;
      },
    },
  });

  async function call(method: string, path: string, init: { user?: string; token?: string; body?: unknown; headers?: Record<string, string>; raw?: BodyInit } = {}) {
    const headers: Record<string, string> = { ...init.headers };
    if (init.user) headers['x-test-user'] = init.user;
    if (init.token) headers['x-upload-session-token'] = init.token;
    let body: BodyInit | undefined = init.raw;
    if (init.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(init.body);
    }
    const response = await fileFn.router.handle(new Request(`https://filefn.test${path}`, { method, headers, body }));
    if (!response) throw new Error(`no route for ${method} ${path}`);
    return { status: response.status, json: (await response.json()) as any };
  }

  async function init(user: string | undefined, fileId: unknown, bytes: Uint8Array, headers?: Record<string, string>) {
    return call('POST', '/upload/init', {
      user,
      headers,
      body: { policy: 'doc', fileName: 'note.txt', size: bytes.byteLength, mimeType: 'text/plain', ...(fileId === undefined ? {} : { fileId }) },
    });
  }

  /** Inits and uploads every part; returns what is needed to complete. */
  async function stage(user: string | undefined, fileId: unknown, text: string) {
    const bytes = Buffer.from(text);
    const started = await init(user, fileId, bytes);
    expect(started.status).toBe(200);
    const { uploadSessionId, uploadSessionToken } = started.json.data;
    const auth = { user, token: uploadSessionToken };
    if (options.mode === 'proxy') {
      const put = await call('PUT', `/upload/${uploadSessionId}/parts/1`, { ...auth, raw: bytes, headers: { 'content-type': 'text/plain' } });
      expect(put.status).toBe(200);
    } else {
      const signed = await call('POST', `/upload/${uploadSessionId}/parts/1/sign`, { ...auth, body: { contentLength: bytes.byteLength } });
      expect(signed.status).toBe(200);
      const etag = fixture.putSignedPart(signed.json.data.url, bytes);
      const recorded = await call('POST', `/upload/${uploadSessionId}/parts/1/complete`, { ...auth, body: { etag, size: bytes.byteLength } });
      expect(recorded.status).toBe(200);
    }
    const session = await fileFn.services.uploads.getSessionStatus(uploadSessionId, { principalId: user }, uploadSessionToken);
    return {
      uploadSessionId,
      fileId: session.fileId!,
      token: uploadSessionToken as string | undefined,
      complete: () => call('POST', `/upload/${uploadSessionId}/complete`, auth),
    };
  }

  async function readBytes(fileId: string, principalId: string | undefined) {
    if (!principalId || principalId === 'anonymous') {
      // Nobody owns an anonymous upload (FILE-30 F-02), so an unauthenticated
      // caller cannot read a private one back; read the stored object instead.
      await expect(fileFn.services.files.getDownloadStream(fileId, undefined, { principalId }))
        .rejects.toMatchObject({ code: 'FILEFN_FORBIDDEN' });
      const file = await database.findOne<{ currentVersionId: string }>({
        model: 'files', where: [{ field: 'fileId', operator: 'eq', value: fileId }], namespace: 'filefn',
      });
      const version = await database.findOne<{ storageKey: string }>({
        model: 'fileVersions', where: [{ field: 'versionId', operator: 'eq', value: file!.currentVersionId }], namespace: 'filefn',
      });
      return Buffer.from(fixture.objects.get(version!.storageKey)!).toString();
    }
    const download = await fileFn.services.files.getDownloadStream(fileId, undefined, { principalId });
    return new Response(download.stream).text();
  }

  return { fileFn, fixture, call, init, stage, readBytes };
}

async function rawSession(db: Adapter, uploadSessionId: string) {
  return db.findOne<{ status: string; storageKey: string; fileId: string }>({
    model: 'uploadSessions',
    where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }],
    namespace: 'filefn',
  });
}

async function fileRows(db: Adapter, fileId: string) {
  return db.findMany<{ ownerId: string; currentVersionId: string }>({
    model: 'files',
    where: [{ field: 'fileId', operator: 'eq', value: fileId }],
    namespace: 'filefn',
  });
}

async function versionRows(db: Adapter, fileId: string) {
  return db.findMany<{ versionId: string }>({
    model: 'fileVersions',
    where: [{ field: 'fileId', operator: 'eq', value: fileId }],
    namespace: 'filefn',
  });
}

const CLIENT_ID = 'file_offlineCapture01';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('client-chosen file ID grammar', () => {
  it('accepts file_ plus 8 to 64 characters, server IDs and generateFileId() output', () => {
    const accepted = [
      `file_${'a'.repeat(8)}`,
      `file_${'Z9_-'.repeat(16)}`,
      generateFileFnId('file'),
      'file_l1x2y3z4_abc12345',
      generateFileId(),
    ];
    // The server accepts IDs from all of the client's generators.
    const real = globalThis.crypto;
    vi.stubGlobal('crypto', { getRandomValues: real.getRandomValues.bind(real) });
    accepted.push(generateFileId());
    vi.stubGlobal('crypto', undefined);
    accepted.push(generateFileId());
    for (const id of accepted) {
      expect(isValidClientFileId(id), id).toBe(true);
      expect(parseRequestedFileId(id)).toBe(id);
    }
    expect(`file_${'Z9_-'.repeat(16)}`).toHaveLength(69);
  });

  it('rejects other IDs with FILEFN_INVALID_FILE_ID and generates one for null or omitted', () => {
    const rejected: unknown[] = [
      `file_${'a'.repeat(7)}`,
      `file_${'a'.repeat(65)}`,
      'file-xxxxxxxx',
      'offline_abcdefgh12',
      '',
      'file_abc.defgh',
      ' file_abcdefgh',
      42,
      { id: 'file_abcdefgh' },
      ['file_abcdefgh'],
    ];
    for (const value of rejected) {
      expect(isValidClientFileId(value)).toBe(false);
      expect(() => parseRequestedFileId(value)).toThrow(expect.objectContaining({ code: 'FILEFN_INVALID_FILE_ID', status: 400 }));
    }
    expect(parseRequestedFileId(null)).toBeUndefined();
    expect(parseRequestedFileId(undefined)).toBeUndefined();
  });

  it('refuses an invalid ID at upload/init with 400 before any session or storage upload', async () => {
    const app = createApp({ mode: 'multipart' });
    for (const fileId of ['file-xxxxxxxx', '', 12345678, `file_${'a'.repeat(65)}`]) {
      const res = await app.init('user_a', fileId, Buffer.from('x'));
      expect(res.status).toBe(400);
      expect(res.json.error.code).toBe('FILEFN_INVALID_FILE_ID');
    }
    expect(app.fixture.uploads.size).toBe(0);
  });

  it('generates a server ID when fileId is null or omitted', async () => {
    const app = createApp({ mode: 'proxy' });
    for (const fileId of [null, undefined]) {
      const staged = await app.stage('user_a', fileId, 'generated');
      expect(isValidClientFileId(staged.fileId)).toBe(true);
      const done = await staged.complete();
      expect(done.status).toBe(200);
      expect(done.json.data.fileId).toBe(staged.fileId);
    }
  });
});

describe('client-chosen file IDs: first completion wins', () => {
  it('creates the file under the client-chosen ID', async () => {
    const app = createApp({ mode: 'proxy' });
    const staged = await app.stage('user_a', CLIENT_ID, 'captured offline');
    const done = await staged.complete();
    expect(done.status).toBe(200);
    expect(done.json.data.fileId).toBe(CLIENT_ID);
    expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('captured offline');
  });

  for (const mode of ['multipart', 'proxy'] as const) {
    for (const [first, second] of [
      ['user_a', 'user_b'],
      ['user_a', undefined],
      [undefined, undefined],
    ] as const) {
      it(`${mode}: two ${first ?? 'anonymous'}/${second ?? 'anonymous'} completions racing on one new ID give one 200 and one 403`, async () => {
        const database = memoryAdapter();
        const app = createApp({ mode, database });
        const a = await app.stage(first, CLIENT_ID, 'bytes from A');
        const b = await app.stage(second, CLIENT_ID, 'bytes from B!');
        const keyA = (await rawSession(database, a.uploadSessionId))!.storageKey;
        const keyB = (await rawSession(database, b.uploadSessionId))!.storageKey;
        expect(keyA).not.toBe(keyB);

        const [resA, resB] = await Promise.all([a.complete(), b.complete()]);
        expect([resA.status, resB.status].sort()).toEqual([200, 403]);
        const aWon = resA.status === 200;
        const [winner, loser] = aWon ? [a, b] : [b, a];
        const [winnerUser, winnerText, winnerKey, loserKey] = aWon
          ? [first, 'bytes from A', keyA, keyB]
          : [second, 'bytes from B!', keyB, keyA];
        expect((aWon ? resB : resA).json.error.code).toBe('FILEFN_FORBIDDEN');

        const rows = await fileRows(database, CLIENT_ID);
        expect(rows).toHaveLength(1);
        expect(rows[0].ownerId).toBe(winnerUser ?? 'anonymous');
        expect(await app.readBytes(CLIENT_ID, winnerUser ?? 'anonymous')).toBe(winnerText);
        expect(app.fixture.objects.has(winnerKey)).toBe(true);
        expect(app.fixture.objects.has(loserKey)).toBe(false);
        expect([...app.fixture.objects.keys()].filter((key) => key.startsWith(`${loserKey}.part`))).toEqual([]);
        expect(app.fixture.uploads.size).toBe(0);
        expect((await rawSession(database, loser.uploadSessionId))!.status).toBe('refused');
        expect((await rawSession(database, winner.uploadSessionId))!.status).toBe('completed');
      });
    }
  }

  it('late completer: init before the file exists, completion after another principal created it', async () => {
    for (const granted of [false, true]) {
      const database = memoryAdapter();
      const app = createApp({ mode: 'multipart', database, grants: true });
      const b = await app.stage('user_b', CLIENT_ID, 'late bytes');
      const a = await app.stage('user_a', CLIENT_ID, 'first bytes');
      const created = await a.complete();
      expect(created.status).toBe(200);
      if (granted) {
        await app.fileFn.services.grants.createGrant({ fileId: CLIENT_ID, userId: 'user_b', canWrite: true }, { principalId: 'user_a' });
      }

      const late = await b.complete();
      const rows = await fileRows(database, CLIENT_ID);
      expect(rows).toHaveLength(1);
      expect(rows[0].ownerId).toBe('user_a');
      if (granted) {
        expect(late.status).toBe(200);
        expect(late.json.data.fileId).toBe(CLIENT_ID);
        expect(rows[0].currentVersionId).toBe(late.json.data.versionId);
        expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('late bytes');
      } else {
        expect(late.status).toBe(403);
        expect(late.json.error.code).toBe('FILEFN_FORBIDDEN');
        expect(rows[0].currentVersionId).toBe(created.json.data.versionId);
        expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('first bytes');
        expect((await rawSession(database, b.uploadSessionId))!.status).toBe('refused');
        expect(app.fixture.uploads.size).toBe(0);
        expect(app.fixture.objects.size).toBe(1);
      }
    }
  });

  it('a retried init with the same idempotency key returns the same session and file ID', async () => {
    const app = createApp({ mode: 'proxy' });
    for (const fileId of [CLIENT_ID, undefined]) {
      const headers = { 'x-idempotency-key': `idem-${fileId ?? 'generated'}` };
      const bytes = Buffer.from('retry');
      const first = await app.init('user_a', fileId, bytes, headers);
      const retried = await app.init('user_a', fileId, bytes, headers);
      expect(first.status).toBe(200);
      expect(retried.status).toBe(200);
      expect(retried.json.data.uploadSessionId).toBe(first.json.data.uploadSessionId);
      const firstStatus = await app.call('GET', `/upload/${first.json.data.uploadSessionId}/status`, { user: 'user_a' });
      expect(firstStatus.json.data.fileId).toBe(fileId ?? firstStatus.json.data.fileId);
      expect(isValidClientFileId(firstStatus.json.data.fileId)).toBe(true);
      const retriedStatus = await app.call('GET', `/upload/${retried.json.data.uploadSessionId}/status`, { user: 'user_a' });
      expect(retriedStatus.json.data.fileId).toBe(firstStatus.json.data.fileId);
    }
  });

  it('refuses init on another principal\'s existing file with 403', async () => {
    const app = createApp({ mode: 'multipart' });
    const owned = await app.stage('user_a', CLIENT_ID, 'owned');
    expect((await owned.complete()).status).toBe(200);
    const uploadsBefore = app.fixture.uploads.size;

    for (const user of ['user_b', undefined]) {
      const res = await app.init(user, CLIENT_ID, Buffer.from('foreign'));
      expect(res.status).toBe(403);
      expect(res.json.error.code).toBe('FILEFN_FORBIDDEN');
    }
    expect(app.fixture.uploads.size).toBe(uploadsBefore);
  });

  it('a second completion call of the winning session returns the same result and keeps the bytes', async () => {
    const app = createApp({ mode: 'proxy' });
    const staged = await app.stage('user_a', CLIENT_ID, 'kept bytes');
    const first = await staged.complete();
    const second = await staged.complete();
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.json.data).toEqual(first.json.data);
    expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('kept bytes');
  });

  it('serializes per-request FileFn instances that share one memory adapter in a process', async () => {
    // Hosts such as the Worker fixture build FileFn per request over one adapter.
    const database = memoryAdapter();
    const storageFixture = createStorage('proxy');
    const first = createApp({ mode: 'proxy', database, storageFixture });
    const second = createApp({ mode: 'proxy', database, storageFixture });
    const a = await first.stage('user_a', CLIENT_ID, 'instance one');
    const b = await second.stage('user_b', CLIENT_ID, 'instance two');
    const keyA = (await rawSession(database, a.uploadSessionId))!.storageKey;
    const keyB = (await rawSession(database, b.uploadSessionId))!.storageKey;

    const [resA, resB] = await Promise.all([a.complete(), b.complete()]);
    expect([resA.status, resB.status].sort()).toEqual([200, 403]);
    const aWon = resA.status === 200;
    const rows = await fileRows(database, CLIENT_ID);
    expect(rows).toHaveLength(1);
    expect(rows[0].ownerId).toBe(aWon ? 'user_a' : 'user_b');
    expect(storageFixture.objects.has(aWon ? keyA : keyB)).toBe(true);
    expect(storageFixture.objects.has(aWon ? keyB : keyA)).toBe(false);
  });

  it('serializes FileFn instances built over different wrappers of one memory adapter', async () => {
    // Each wrapper is a separate adapter object that forwards to one store.
    const database = memoryAdapter();
    const storageFixture = createStorage('proxy');
    const first = createApp({ mode: 'proxy', database: { ...database } as Adapter, storageFixture });
    const second = createApp({ mode: 'proxy', database: { ...database } as Adapter, storageFixture });
    const a = await first.stage('user_a', CLIENT_ID, 'wrapper one');
    const b = await second.stage('user_b', CLIENT_ID, 'wrapper two');
    const keyA = (await rawSession(database, a.uploadSessionId))!.storageKey;
    const keyB = (await rawSession(database, b.uploadSessionId))!.storageKey;

    const [resA, resB] = await Promise.all([a.complete(), b.complete()]);
    expect([resA.status, resB.status].sort()).toEqual([200, 403]);
    const aWon = resA.status === 200;
    const rows = await fileRows(database, CLIENT_ID);
    expect(rows).toHaveLength(1);
    expect(rows[0].ownerId).toBe(aWon ? 'user_a' : 'user_b');
    expect(await first.readBytes(CLIENT_ID, aWon ? 'user_a' : 'user_b')).toBe(aWon ? 'wrapper one' : 'wrapper two');
    expect(storageFixture.objects.has(aWon ? keyB : keyA)).toBe(false);
  });

  it('serializes FileFn instances built over one instrumented memory adapter', async () => {
    const silent = { debug() {}, info() {}, warn() {}, error() {} };
    const store = memoryAdapter();
    const database = instrumentAdapter(store, { observability: normalizeObservability({ logger: silent }) });
    // Every read of `internal` returns a new proxy, so it cannot identify the store.
    expect(database.internal).not.toBe(database.internal);
    const storageFixture = createStorage('proxy');
    const first = createApp({ mode: 'proxy', database, storageFixture });
    const second = createApp({ mode: 'proxy', database, storageFixture });
    const a = await first.stage('user_a', CLIENT_ID, 'instrumented one');
    const b = await second.stage('user_b', CLIENT_ID, 'instrumented two');
    const keyA = (await rawSession(store, a.uploadSessionId))!.storageKey;
    const keyB = (await rawSession(store, b.uploadSessionId))!.storageKey;

    const [resA, resB] = await Promise.all([a.complete(), b.complete()]);
    expect([resA.status, resB.status].sort()).toEqual([200, 403]);
    const aWon = resA.status === 200;
    const rows = await fileRows(store, CLIENT_ID);
    expect(rows).toHaveLength(1);
    expect(rows[0].ownerId).toBe(aWon ? 'user_a' : 'user_b');
    expect(await first.readBytes(CLIENT_ID, aWon ? 'user_a' : 'user_b')).toBe(aWon ? 'instrumented one' : 'instrumented two');
    expect(storageFixture.objects.has(aWon ? keyB : keyA)).toBe(false);
  });

  for (const mode of ['multipart', 'proxy'] as const) {
    it(`${mode}: two concurrent completion calls of one session return the same result and keep the bytes`, async () => {
      const database = memoryAdapter();
      const app = createApp({ mode, database });
      const staged = await app.stage('user_a', CLIENT_ID, 'one session, two calls');
      const key = (await rawSession(database, staged.uploadSessionId))!.storageKey;
      // The first call stalls after finalizing storage; the second must not
      // finalize storage again over it.
      const finalizations = app.fixture.holdAfterFirstFinalize(key);
      const [first, second] = await Promise.all([staged.complete(), staged.complete()]);
      expect(finalizations()).toBe(1);
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(second.json.data).toEqual(first.json.data);
      expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('one session, two calls');
    });
  }

  it('a quota-refused init leaves no session row and no storage upload', async () => {
    const database = memoryAdapter();
    const quota: QuotaProvider = {
      async checkQuota() { return { allowed: false, current: 10, limit: 10 }; },
      async recordUsage() {},
    };
    const app = createApp({ mode: 'multipart', database, quota });
    const res = await app.init('user_a', CLIENT_ID, Buffer.from('too big'));
    expect(res.status).toBe(402);
    expect(res.json.error.code).toBe('FILEFN_QUOTA_EXCEEDED');
    expect(await database.findMany({ model: 'uploadSessions', namespace: 'filefn' })).toEqual([]);
    expect(app.fixture.uploads.size).toBe(0);
  });

  it('keeps a multipart completion retryable while final-object stat is unavailable', async () => {
    const fixture = createStorage('multipart');
    const stat = fixture.storage.statObject!;
    let statAvailable = false;
    fixture.storage.statObject = async (input) => {
      if (!statAvailable) throw new Error('test storage stat timed out');
      return stat.call(fixture.storage, input);
    };
    const app = createApp({ mode: 'multipart', storageFixture: fixture });
    const staged = await app.stage('user_a', CLIENT_ID, 'test retry');
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const failed = await staged.complete();
      expect(failed.status).toBe(500);
      expect(failed.json.error).toEqual({
        code: 'FILEFN_STORAGE_STAT_UNAVAILABLE', message: 'Upload size cannot be verified',
      });
    }
    statAvailable = true;
    expect((await staged.complete()).status).toBe(200);
  });

  it.each([true, false])('hides the owner quota outcome (allowed=%s) when upload completion is forbidden', async (allowed) => {
    let withinQuota = true;
    const observed: string[] = [];
    const app = createApp({
      mode: 'proxy',
      quota: {
        async checkQuota() { return { allowed: withinQuota, current: 10, limit: 10 }; },
        async recordUsage() {},
      },
      observability: { metrics: (metric) => { observed.push(metric.kind); } },
    });
    const pending = await app.stage('user_b', CLIENT_ID, 'pending upload');
    const owner = await app.stage('user_a', CLIENT_ID, 'owner upload');
    expect((await owner.complete()).status).toBe(200);

    withinQuota = allowed;
    const response = await app.fileFn.router.handle(new Request(`https://filefn.test/upload/${pending.uploadSessionId}/complete`, {
      method: 'POST',
      headers: { 'x-test-user': 'user_b' },
    }));
    expect(response?.status).toBe(403);
    expect(response?.headers.get('server-timing')).toBeTruthy();
    expect(response?.headers.get('server-timing')).not.toContain('filefn.quota');
    expect(observed).not.toContain('filefn.quota');
  });
});

/** Loads FileFn from a fresh module graph: separate module state, as in another process. */
async function loadProcess(): Promise<typeof createFileFn> {
  vi.resetModules();
  return (await import('../index.js')).createFileFn;
}

describe('client-chosen file IDs across processes (unique-enforcing adapter)', () => {
  /**
   * Two processes (separately loaded FileFn modules, so separate in-process
   * locks) share one database and one storage. The first `files` insert is held
   * until a second one arrives, so both completions have read "no file" and the
   * unique constraint, not the in-process lock, decides the winner. The second
   * insert is released only once the winner's version row exists.
   */
  async function createTwoProcesses(mode: Mode) {
    let filesInserts = 0;
    let firstArrived!: () => void;
    const firstArrival = new Promise<void>((resolve) => { firstArrived = resolve; });
    let secondArrived!: () => void;
    const secondArrival = new Promise<void>((resolve) => { secondArrived = resolve; });
    let winnerVersionWritten!: () => void;
    const winnerVersion = new Promise<void>((resolve) => { winnerVersionWritten = resolve; });

    const database = createUniqueEnforcingDb({
      async before(model) {
        if (model !== 'files') return;
        filesInserts += 1;
        if (filesInserts === 1) {
          firstArrived();
          await secondArrival;
        } else if (filesInserts === 2) {
          secondArrived();
          await winnerVersion;
        }
      },
      after(model) {
        if (model === 'fileVersions') winnerVersionWritten();
      },
    });
    const storageFixture = createStorage(mode);
    const one = createApp({ mode, database, storageFixture, createFileFn: await loadProcess() });
    const two = createApp({ mode, database, storageFixture, createFileFn: await loadProcess() });
    return { database, storageFixture, one, two, firstArrival, filesInserts: () => filesInserts };
  }

  for (const mode of ['multipart', 'proxy'] as const) {
    it(`${mode}: the loser of the insert gets 403 and its object is deleted`, async () => {
      const { database, storageFixture, one, two, filesInserts } = await createTwoProcesses(mode);
      const a = await one.stage('user_a', CLIENT_ID, 'process one bytes');
      const b = await two.stage('user_b', CLIENT_ID, 'process two');
      const keyA = (await rawSession(database, a.uploadSessionId))!.storageKey;
      const keyB = (await rawSession(database, b.uploadSessionId))!.storageKey;

      const [resA, resB] = await Promise.all([a.complete(), b.complete()]);
      expect(filesInserts()).toBe(2);
      expect([resA.status, resB.status].sort()).toEqual([200, 403]);
      const aWon = resA.status === 200;
      const rows = await fileRows(database, CLIENT_ID);
      expect(rows).toHaveLength(1);
      expect(rows[0].ownerId).toBe(aWon ? 'user_a' : 'user_b');
      expect(await one.readBytes(CLIENT_ID, aWon ? 'user_a' : 'user_b')).toBe(aWon ? 'process one bytes' : 'process two');
      expect(storageFixture.objects.has(aWon ? keyA : keyB)).toBe(true);
      expect(storageFixture.objects.has(aWon ? keyB : keyA)).toBe(false);
      expect((await rawSession(database, (aWon ? b : a).uploadSessionId))!.status).toBe('refused');
    });
  }

  it('the loser of the insert with write permission on the winner\'s row adds a version', async () => {
    // The same principal on two devices: it owns the row the other session inserted.
    const { database, storageFixture, one, two, firstArrival, filesInserts } = await createTwoProcesses('proxy');
    const a = await one.stage('user_a', CLIENT_ID, 'from device one');
    const b = await two.stage('user_a', CLIENT_ID, 'from device two');
    const keyB = (await rawSession(database, b.uploadSessionId))!.storageKey;

    const completingA = a.complete();
    await firstArrival;
    const [resA, resB] = await Promise.all([completingA, b.complete()]);
    expect(filesInserts()).toBe(2);
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    expect(resB.json.data.fileId).toBe(CLIENT_ID);
    const rows = await fileRows(database, CLIENT_ID);
    expect(rows).toHaveLength(1);
    expect(rows[0].currentVersionId).toBe(resB.json.data.versionId);
    const versions = await database.findMany<{ versionId: string }>({
      model: 'fileVersions',
      where: [{ field: 'fileId', operator: 'eq', value: CLIENT_ID }],
      namespace: 'filefn',
    });
    expect(versions.map((v) => v.versionId).sort()).toEqual([resA.json.data.versionId, resB.json.data.versionId].sort());
    expect(storageFixture.objects.has(keyB)).toBe(true);
    expect(await one.readBytes(CLIENT_ID, 'user_a')).toBe('from device two');
  });

  for (const user of ['user_a', undefined] as const) {
    it(`a second completion of the same ${user ? 'named' : 'anonymous'} session while the first is between its files and version inserts finishes that publication, returns the same result and finalizes storage once`, async () => {
      // Process one moves the session to 'publishing', inserts the files row,
      // then is held before its version insert while process two completes the
      // same session: two finishes the recorded publication (one version row).
      let versionInserts = 0;
      let heldAtVersion!: () => void;
      const firstHeld = new Promise<void>((resolve) => { heldAtVersion = resolve; });
      let releaseFirst!: () => void;
      const firstReleased = new Promise<void>((resolve) => { releaseFirst = resolve; });
      const database = createUniqueEnforcingDb({
        async before(model) {
          if (model !== 'fileVersions') return;
          versionInserts += 1;
          if (versionInserts === 1) {
            heldAtVersion();
            await firstReleased;
          }
        },
      });
      // Strict fixture: a second storage finalization would fail (NoSuchUpload).
      const storageFixture = createStorage('multipart');
      const one = createApp({ mode: 'multipart', database, storageFixture, createFileFn: await loadProcess() });
      const two = createApp({ mode: 'multipart', database, storageFixture, createFileFn: await loadProcess() });
      const staged = await one.stage(user, CLIENT_ID, 'same session bytes');
      const key = (await rawSession(database, staged.uploadSessionId))!.storageKey;
      const completeIn = (app: typeof one) => app.call('POST', `/upload/${staged.uploadSessionId}/complete`, { user, token: staged.token });

      const first = completeIn(one);
      await firstHeld;
      expect(await fileRows(database, CLIENT_ID)).toHaveLength(1);
      const pendingSecond = completeIn(two);
      await new Promise((resolve) => setTimeout(resolve, 50));
      releaseFirst();
      const [firstResult, second] = await Promise.all([first, pendingSecond]);
      expect(storageFixture.finalizeCount(key)).toBe(1);
      expect(await versionRows(database, CLIENT_ID)).toHaveLength(1);

      expect(second.status).toBe(200);
      expect(firstResult.status).toBe(200);
      expect(firstResult.json.data).toEqual(second.json.data);
      expect(second.json.data.fileId).toBe(CLIENT_ID);
      expect(storageFixture.objects.has(key)).toBe(true);
      expect(await one.readBytes(CLIENT_ID, user ?? 'anonymous')).toBe('same session bytes');
      expect((await rawSession(database, staged.uploadSessionId))!.status).toBe('completed');
      const rows = await fileRows(database, CLIENT_ID);
      expect(rows).toHaveLength(1);
      expect(rows[0].currentVersionId).toBe(second.json.data.versionId);
    });
  }

  it('a concurrent second completion call of the same session in another process finishes the same publication and creates the file once', async () => {
    // Process one is held at its files insert (it has finalized storage and
    // recorded its publication); the duplicate in process two finishes that
    // publication, never one of its own: the unique insert admits one files row.
    let filesInserts = 0;
    let firstArrived!: () => void;
    const firstArrival = new Promise<void>((resolve) => { firstArrived = resolve; });
    let releaseFirst!: () => void;
    const firstReleased = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const database = createUniqueEnforcingDb({
      async before(model) {
        if (model !== 'files') return;
        filesInserts += 1;
        if (filesInserts > 1) return;
        firstArrived();
        await firstReleased;
      },
    });
    const storageFixture = createStorage('multipart');
    const one = createApp({ mode: 'multipart', database, storageFixture, createFileFn: await loadProcess() });
    const two = createApp({ mode: 'multipart', database, storageFixture, createFileFn: await loadProcess() });
    const staged = await one.stage('user_a', CLIENT_ID, 'same session');
    const key = (await rawSession(database, staged.uploadSessionId))!.storageKey;

    const first = staged.complete();
    await firstArrival;
    const pendingSecond = two.call('POST', `/upload/${staged.uploadSessionId}/complete`, { user: 'user_a' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    releaseFirst();
    const [firstResult, second] = await Promise.all([first, pendingSecond]);
    expect(filesInserts).toBe(2);
    expect(await fileRows(database, CLIENT_ID)).toHaveLength(1);
    expect(await versionRows(database, CLIENT_ID)).toHaveLength(1);
    expect(storageFixture.finalizeCount(key)).toBe(1);
    expect(firstResult.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.json.data).toEqual(firstResult.json.data);
    expect(firstResult.json.data.fileId).toBe(CLIENT_ID);
    expect(storageFixture.objects.has(key)).toBe(true);
    expect(await one.readBytes(CLIENT_ID, 'user_a')).toBe('same session');
    expect((await rawSession(database, staged.uploadSessionId))!.status).toBe('completed');
  });

  it('a refused retry deletes the final object an interrupted attempt left', async () => {
    // A's first completion finalizes its object, then fails on the files insert
    // (not a unique conflict). B then creates the ID. A's retry is refused.
    let failNextFilesInsert = true;
    const database = createUniqueEnforcingDb({
      async before(model) {
        if (model === 'files' && failNextFilesInsert) {
          failNextFilesInsert = false;
          throw new Error('connection reset');
        }
      },
    });
    const storageFixture = createStorage('multipart');
    const app = createApp({ mode: 'multipart', database, storageFixture });
    const a = await app.stage('user_a', CLIENT_ID, 'interrupted');
    const keyA = (await rawSession(database, a.uploadSessionId))!.storageKey;
    await expect(a.complete()).rejects.toThrow('connection reset');
    expect(storageFixture.objects.has(keyA)).toBe(true);

    const b = await app.stage('user_b', CLIENT_ID, 'created by b');
    expect((await b.complete()).status).toBe(200);

    const retried = await a.complete();
    expect(retried.status).toBe(403);
    expect(retried.json.error.code).toBe('FILEFN_FORBIDDEN');
    expect(storageFixture.objects.has(keyA)).toBe(false);
    expect((await rawSession(database, a.uploadSessionId))!.status).toBe('refused');
    expect(await app.readBytes(CLIENT_ID, 'user_b')).toBe('created by b');
  });

  it('a stalled completion resuming after a takeover and a later writer moved the file on returns the recorded result', async () => {
    // The anonymous session's first call publishes it (it created the file)
    // and stalls before its version insert. A second call finishes the
    // publication, an editor adds a later version, and the first resumes.
    let holdNextVersionMiss = false;
    let stalled!: () => void;
    const duplicateStalled = new Promise<void>((resolve) => { stalled = resolve; });
    let resume!: () => void;
    const resumed = new Promise<void>((resolve) => { resume = resolve; });
    let publishingSessionId: string | undefined;
    const database: Adapter = createUniqueEnforcingDb({
      async afterFindOne(model, result) {
        // The version check of the publication (not the one before the claim).
        if (
          model === 'fileVersions' && result === null && holdNextVersionMiss &&
          (await rawSession(database, publishingSessionId!))?.status === 'publishing'
        ) {
          holdNextVersionMiss = false;
          stalled();
          await resumed;
        }
      },
    });
    const editorAuthorizer: Authorizer = {
      async canRead(file, ctx) { return file.ownerId === (ctx.principalId ?? 'anonymous') || ctx.principalId === 'editor'; },
      async canWrite(file, ctx) { return file.ownerId === ctx.principalId || ctx.principalId === 'editor'; },
      async canDelete(file, ctx) { return file.ownerId === ctx.principalId; },
    };
    const storageFixture = createStorage('multipart');
    const completionTimeoutSeconds = 0.05;
    const app = createApp({ mode: 'multipart', database, storageFixture, authorizer: editorAuthorizer, completionTimeoutSeconds, createFileFn: await loadProcess() });
    const other = createApp({ mode: 'multipart', database, storageFixture, authorizer: editorAuthorizer, completionTimeoutSeconds, createFileFn: await loadProcess() });
    const staged = await app.stage(undefined, CLIENT_ID, 'anonymous capture');
    const key = (await rawSession(database, staged.uploadSessionId))!.storageKey;
    publishingSessionId = staged.uploadSessionId;

    holdNextVersionMiss = true;
    const duplicate = other.call('POST', `/upload/${staged.uploadSessionId}/complete`, { token: staged.token });
    await duplicateStalled;
    expect((await rawSession(database, staged.uploadSessionId))!.status).toBe('publishing');
    await new Promise((resolve) => setTimeout(resolve, 60));
    const first = await staged.complete();
    expect(first.status).toBe(200);
    const edit = await app.stage('editor', CLIENT_ID, 'edited later');
    const edited = await edit.complete();
    expect(edited.status).toBe(200);
    resume();
    const second = await duplicate;

    expect(second.status).toBe(200);
    expect(second.json.data).toEqual(first.json.data);
    expect(storageFixture.finalizeCount(key)).toBe(1);
    expect(app.fixture.objects.has(key)).toBe(true);
    expect((await rawSession(database, staged.uploadSessionId))!.status).toBe('completed');
    expect((await fileRows(database, CLIENT_ID))[0].currentVersionId).toBe(edited.json.data.versionId);
  });

});

describe('refused completion cleanup', () => {
  const expireSession = (database: Adapter, uploadSessionId: string) =>
    database.update({
      model: 'uploadSessions',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }],
      data: { expiresAt: new Date(Date.now() - 1000).toISOString() },
      namespace: 'filefn',
    });
  const partRows = (database: Adapter, uploadSessionId: string) =>
    database.findMany({
      model: 'uploadParts',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }],
      namespace: 'filefn',
    });

  /**
   * user_b's completion is refused after user_a created CLIENT_ID; the first
   * `failures` deletes of the loser's own key fail. A commit-time refusal puts
   * the loser in another process (one process serializes completions per ID).
   */
  async function refuseLoser(options: { stage: 'early' | 'commit'; mode?: Mode; dedup?: boolean; failures: number }) {
    const mode = options.mode ?? 'multipart';
    const database = memoryAdapter();
    const storageFixture = createStorage(mode);
    const app = createApp({ mode, database, storageFixture, dedup: options.dedup });
    const loserApp = options.stage === 'commit'
      ? createApp({ mode, database, storageFixture, dedup: options.dedup, createFileFn: await loadProcess() })
      : app;
    const text = options.dedup ? 'same bytes' : 'loser bytes';
    const loser = await loserApp.stage('user_b', CLIENT_ID, text);
    const winner = await app.stage('user_a', CLIENT_ID, options.dedup ? 'same bytes' : 'winner bytes');
    const loserKey = (await rawSession(database, loser.uploadSessionId))!.storageKey;
    const winnerKey = (await rawSession(database, winner.uploadSessionId))!.storageKey;
    let refused;
    if (options.stage === 'early') {
      // The loser's earlier attempt finalized its object, then failed.
      await storageFixture.storage.completeMultipartUpload!({
        key: loserKey,
        uploadId: [...storageFixture.uploads.entries()].find(([, upload]) => upload.key === loserKey)![0],
        parts: [{ partNumber: 1, etag: 'x' }],
      });
      expect((await winner.complete()).status).toBe(200);
      storageFixture.deleteFailures.set(loserKey, options.failures);
      refused = await loser.complete();
    } else {
      storageFixture.deleteFailures.set(loserKey, options.failures);
      const release = storageFixture.gate(loserKey);
      const losing = loser.complete();
      expect((await winner.complete()).status).toBe(200);
      release();
      refused = await losing;
    }
    expect(refused.status).toBe(403);
    expect(refused.json.error.code).toBe('FILEFN_FORBIDDEN');
    return { database, storageFixture, app, loser, loserKey, winnerKey };
  }

  /** The session is fenced: refused (clients see aborted), and a retry is refused without publishing. */
  async function expectFenced(app: ReturnType<typeof createApp>, database: Adapter, loser: { uploadSessionId: string; complete: () => Promise<{ status: number; json: any }> }) {
    expect((await rawSession(database, loser.uploadSessionId))!.status).toBe('refused');
    const retried = await loser.complete();
    expect(retried.status).toBe(410);
    expect(retried.json.error.code).toBe('FILEFN_UPLOAD_ABORTED');
    expect(await fileRows(database, CLIENT_ID)).toHaveLength(1);
  }

  for (const stage of ['early', 'commit'] as const) {
    it(`a refused completion whose object delete fails (${stage} refusal) is fenced as refused, and the expiry sweep deletes its object`, async () => {
      const { database, storageFixture, app, loser, loserKey } = await refuseLoser({ stage, failures: 1 });
      expect(storageFixture.objects.has(loserKey)).toBe(true);
      await expectFenced(app, database, loser);
      expect(storageFixture.objects.has(loserKey)).toBe(true);

      // The sweep retries the delete before dropping the session.
      await expireSession(database, loser.uploadSessionId);
      storageFixture.deleteFailures.set(loserKey, 1);
      await app.fileFn.services.uploads.cleanupExpiredSessions();
      expect(await rawSession(database, loser.uploadSessionId)).not.toBeNull();
      expect(storageFixture.objects.has(loserKey)).toBe(true);
      await app.fileFn.services.uploads.cleanupExpiredSessions();
      expect(await rawSession(database, loser.uploadSessionId)).toBeNull();
      expect(storageFixture.objects.has(loserKey)).toBe(false);
      expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('winner bytes');
    });
  }

  it('a dedup-reused refusal whose own-object delete fails is fenced, and the sweep deletes its object but keeps the shared one', async () => {
    // The refusal's delete of the loser's object fails (dedup keeps a session's
    // own object until the session is completed, so it never deletes it here).
    const { database, storageFixture, app, loser, loserKey, winnerKey } = await refuseLoser({ stage: 'commit', dedup: true, failures: 1 });
    expect(storageFixture.objects.has(loserKey)).toBe(true);
    await expectFenced(app, database, loser);

    await expireSession(database, loser.uploadSessionId);
    await app.fileFn.services.uploads.cleanupExpiredSessions();
    expect(await rawSession(database, loser.uploadSessionId)).toBeNull();
    expect(storageFixture.objects.has(loserKey)).toBe(false);
    expect(storageFixture.objects.has(winnerKey)).toBe(true);
    expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('same bytes');
  });

  it('deleting the winner\'s file keeps a refused session with a failed delete until the sweep deletes its object', async () => {
    const { database, storageFixture, app, loser, loserKey } = await refuseLoser({ stage: 'commit', mode: 'proxy', failures: 1 });
    await app.fileFn.services.files.deleteFile(CLIENT_ID, { principalId: 'user_a' });
    expect(await fileRows(database, CLIENT_ID)).toHaveLength(0);
    expect((await rawSession(database, loser.uploadSessionId))!.status).toBe('refused');
    expect(await partRows(database, loser.uploadSessionId)).toHaveLength(1);
    expect(storageFixture.objects.has(loserKey)).toBe(true);

    await expireSession(database, loser.uploadSessionId);
    await app.fileFn.services.uploads.cleanupExpiredSessions();
    expect(await rawSession(database, loser.uploadSessionId)).toBeNull();
    expect(storageFixture.objects.has(loserKey)).toBe(false);
  });

  it('an owner\'s abort of a refused session with a failed delete leaves its record for the sweep', async () => {
    const { database, storageFixture, app, loser, loserKey } = await refuseLoser({ stage: 'commit', mode: 'proxy', failures: 1 });
    const aborted = await app.call('POST', `/upload/${loser.uploadSessionId}/abort`, { user: 'user_b' });
    expect(aborted.status).toBe(200);
    expect(await partRows(database, loser.uploadSessionId)).toHaveLength(1);

    await expireSession(database, loser.uploadSessionId);
    await app.fileFn.services.uploads.cleanupExpiredSessions();
    expect(await rawSession(database, loser.uploadSessionId)).toBeNull();
    expect(storageFixture.objects.has(loserKey)).toBe(false);
  });

  /**
   * A zero-byte proxy upload (no part rows) by user_b, refused at commit in
   * another process after user_a created CLIENT_ID; the first `failures`
   * deletes of the loser's own key fail.
   */
  async function refuseZeroByteLoser(options: { dedup: boolean; failures: number }) {
    const database = memoryAdapter();
    const storageFixture = createStorage('proxy');
    const app = createApp({ mode: 'proxy', database, storageFixture, dedup: options.dedup });
    const loserApp = createApp({ mode: 'proxy', database, storageFixture, dedup: options.dedup, createFileFn: await loadProcess() });
    const started = await loserApp.init('user_b', CLIENT_ID, new Uint8Array(0));
    expect(started.status).toBe(200);
    const { uploadSessionId, uploadSessionToken } = started.json.data;
    const loser = {
      uploadSessionId,
      complete: () => loserApp.call('POST', `/upload/${uploadSessionId}/complete`, { user: 'user_b', token: uploadSessionToken }),
    };
    const winnerStarted = await app.init('user_a', CLIENT_ID, new Uint8Array(0));
    expect(winnerStarted.status).toBe(200);
    const winnerSession = winnerStarted.json.data;
    const loserKey = (await rawSession(database, uploadSessionId))!.storageKey;
    const winnerKey = (await rawSession(database, winnerSession.uploadSessionId))!.storageKey;
    storageFixture.deleteFailures.set(loserKey, options.failures);
    const release = storageFixture.gate(loserKey);
    const losing = loser.complete();
    const won = await app.call('POST', `/upload/${winnerSession.uploadSessionId}/complete`, { user: 'user_a', token: winnerSession.uploadSessionToken });
    expect(won.status).toBe(200);
    release();
    const refused = await losing;
    expect(refused.status).toBe(403);
    expect(refused.json.error.code).toBe('FILEFN_FORBIDDEN');
    expect(await partRows(database, uploadSessionId)).toHaveLength(0);
    return { database, storageFixture, app, loser, loserKey, winnerKey, uploadSessionToken };
  }

  for (const dedup of [false, true]) {
    it(`a zero-byte refusal${dedup ? ' with dedup' : ''} whose own-object delete fails keeps its record until a sweep deletes the object`, async () => {
      // With dedup, dedup's own delete of the loser's object fails too.
      const { database, storageFixture, app, loser, loserKey, winnerKey, uploadSessionToken } =
        await refuseZeroByteLoser({ dedup, failures: dedup ? 2 : 1 });
      expect(storageFixture.objects.has(loserKey)).toBe(true);
      await expectFenced(app, database, loser);
      const status = await app.fileFn.services.uploads.getSessionStatus(loser.uploadSessionId, { principalId: 'user_b' }, uploadSessionToken);
      expect(status.status).toBe('aborted');

      await expireSession(database, loser.uploadSessionId);
      storageFixture.deleteFailures.set(loserKey, 1);
      await app.fileFn.services.uploads.cleanupExpiredSessions();
      expect((await rawSession(database, loser.uploadSessionId))!.status).toBe('refused');
      expect(storageFixture.objects.has(loserKey)).toBe(true);
      await app.fileFn.services.uploads.cleanupExpiredSessions();
      expect(await rawSession(database, loser.uploadSessionId)).toBeNull();
      expect(storageFixture.objects.has(loserKey)).toBe(false);
      expect(storageFixture.objects.has(winnerKey)).toBe(true);
      expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('');
    });
  }

  it('a zero-byte refused session survives an owner abort and deleting the winner\'s file until the sweep deletes its object', async () => {
    const { database, storageFixture, app, loser, loserKey, uploadSessionToken } = await refuseZeroByteLoser({ dedup: false, failures: 1 });
    const aborted = await app.call('POST', `/upload/${loser.uploadSessionId}/abort`, { user: 'user_b', token: uploadSessionToken });
    expect(aborted.status).toBe(200);
    await app.fileFn.services.files.deleteFile(CLIENT_ID, { principalId: 'user_a' });
    expect(await fileRows(database, CLIENT_ID)).toHaveLength(0);
    expect((await rawSession(database, loser.uploadSessionId))!.status).toBe('refused');
    expect(storageFixture.objects.has(loserKey)).toBe(true);

    await expireSession(database, loser.uploadSessionId);
    await app.fileFn.services.uploads.cleanupExpiredSessions();
    expect(await rawSession(database, loser.uploadSessionId)).toBeNull();
    expect(storageFixture.objects.has(loserKey)).toBe(false);
  });

  it('a refusal whose proxy part delete fails is fenced with its parts until the sweep deletes them', async () => {
    const database = memoryAdapter();
    const storageFixture = createStorage('proxy');
    const app = createApp({ mode: 'proxy', database, storageFixture });
    const loser = await app.stage('user_b', CLIENT_ID, 'loser part');
    const winner = await app.stage('user_a', CLIENT_ID, 'winner');
    expect((await winner.complete()).status).toBe(200);
    const loserKey = (await rawSession(database, loser.uploadSessionId))!.storageKey;
    const partKey = `${loserKey}.part1`;
    expect(storageFixture.objects.has(partKey)).toBe(true);
    storageFixture.deleteFailures.set(partKey, 1);

    const refused = await loser.complete();
    expect(refused.status).toBe(403);
    expect(storageFixture.objects.has(partKey)).toBe(true);
    expect(await partRows(database, loser.uploadSessionId)).toHaveLength(1);
    await expectFenced(app, database, loser);

    await expireSession(database, loser.uploadSessionId);
    await app.fileFn.services.uploads.cleanupExpiredSessions();
    expect(storageFixture.objects.has(partKey)).toBe(false);
    expect(await rawSession(database, loser.uploadSessionId)).toBeNull();
  });

  it('a commit-time refusal whose proxy part delete fails is fenced until the sweep deletes the part', async () => {
    const database = memoryAdapter();
    const storageFixture = createStorage('proxy');
    const app = createApp({ mode: 'proxy', database, storageFixture });
    const loserApp = createApp({ mode: 'proxy', database, storageFixture, createFileFn: await loadProcess() });
    const loser = await loserApp.stage('user_b', CLIENT_ID, 'loser part');
    const winner = await app.stage('user_a', CLIENT_ID, 'winner');
    const loserKey = (await rawSession(database, loser.uploadSessionId))!.storageKey;
    const partKey = `${loserKey}.part1`;
    // The refusal's part delete fails (stitching keeps the parts).
    storageFixture.deleteFailures.set(partKey, 1);
    const release = storageFixture.gate(loserKey);
    const losing = loser.complete();
    expect((await winner.complete()).status).toBe(200);
    release();
    const refused = await losing;

    expect(refused.status).toBe(403);
    expect(storageFixture.objects.has(partKey)).toBe(true);
    expect(storageFixture.objects.has(loserKey)).toBe(false);
    await expectFenced(app, database, loser);

    await expireSession(database, loser.uploadSessionId);
    await app.fileFn.services.uploads.cleanupExpiredSessions();
    expect(storageFixture.objects.has(partKey)).toBe(false);
    expect(await rawSession(database, loser.uploadSessionId)).toBeNull();
  });
});


/** Lets pending promise continuations (not timers) run. */
async function flushPromises(rounds = 50) {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** Rejects if `promise` has not settled within `ms` of real time. */
function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`not settled within ${ms}ms`)), ms)),
  ]);
}

describe('in-process completion serialization bound', () => {
  it('a waiter fails fast with the retryable error by its own timer when the holder never settles and armed no timer', async () => {
    const run = createKeyedSerializer({ waitTimeoutMs: 20 });
    // Timers armed while the holder starts never fire (as in a cancelled
    // Workers request), so only a timer the waiter arms can bound its wait.
    vi.stubGlobal('setTimeout', () => 0);
    void run('k', () => new Promise<never>(() => {}));
    await Promise.resolve();
    await Promise.resolve();
    vi.unstubAllGlobals();

    let ran = false;
    const waited = run('k', async () => {
      ran = true;
    });
    const error = await within(waited.then(() => null, (err: unknown) => err), 2000);
    expect(error).toMatchObject({ code: 'FILEFN_UPLOAD_COMPLETION_IN_PROGRESS', status: 409, details: { retryable: true } });
    expect(ran).toBe(false);
    // Timed-out waiters leave nothing behind: only the holder's entry remains.
    await Promise.all([1, 2, 3].map(() => run('k', async () => {}).catch(() => {})));
    expect(run.activeKeys()).toBe(1);
  });

  it('a waiter never runs while a slow holder is still running, and the key is released when it settles', async () => {
    const run = createKeyedSerializer({ waitTimeoutMs: 250 });
    let finishHolder!: () => void;
    let holderRunning = true;
    const holder = run('k', () => new Promise<void>((resolve) => {
      finishHolder = () => {
        holderRunning = false;
        resolve();
      };
    }));
    const overlapped: boolean[] = [];
    const timedOut = run('k', async () => {
      overlapped.push(holderRunning);
    });
    await expect(timedOut).rejects.toMatchObject({ code: 'FILEFN_UPLOAD_COMPLETION_IN_PROGRESS' });
    // A call that arrives before the holder settles waits for it, then runs.
    const queued = run('k', async () => {
      overlapped.push(holderRunning);
    });
    await flushPromises(5);
    finishHolder();
    await holder;
    await queued;
    expect(overlapped).toEqual([false]);
    expect(run.activeKeys()).toBe(0);
  });

  it('calls that settle in time run one at a time and leave no key behind', async () => {
    const run = createKeyedSerializer({ waitTimeoutMs: 1000 });
    let running = 0;
    let maxRunning = 0;
    const task = async () => {
      running++;
      maxRunning = Math.max(maxRunning, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running--;
    };
    await Promise.all([run('k', task), run('k', task), run('k', task)]);
    expect(maxRunning).toBe(1);
    expect(run.activeKeys()).toBe(0);
  });

  it('a waiter takes the key from a holder past its evictableAt, and the evicted holder no longer releases it', async () => {
    const run = createKeyedSerializer({ waitTimeoutMs: 250 });
    let finishEvicted!: () => void;
    const evicted = run('k', () => new Promise<void>((resolve) => { finishEvicted = resolve; }), { evictableAt: Date.now() });
    let finishTaker!: () => void;
    let takerRunning = false;
    const taker = run('k', () => new Promise<void>((resolve) => {
      takerRunning = true;
      finishTaker = () => {
        takerRunning = false;
        resolve();
      };
    }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(takerRunning).toBe(true);

    finishEvicted();
    await evicted;
    const overlapped: boolean[] = [];
    const next = run('k', async () => {
      overlapped.push(takerRunning);
    });
    await flushPromises(5);
    expect(overlapped).toEqual([]);
    finishTaker();
    await taker;
    await next;
    expect(overlapped).toEqual([false]);
    expect(run.activeKeys()).toBe(0);
  });

  it('a holder whose evictableAt has not passed keeps its key', async () => {
    const run = createKeyedSerializer({ waitTimeoutMs: 20 });
    void run('k', () => new Promise<never>(() => {}), { evictableAt: Date.now() + 60_000 });
    await expect(run('k', async () => {})).rejects.toMatchObject({ code: 'FILEFN_UPLOAD_COMPLETION_IN_PROGRESS' });
  });

  it('calls of a group run one at a time even when both probe a busy key at once, and never wait on another group', async () => {
    const run = createKeyedSerializer({ waitTimeoutMs: 60_000 });
    const sameGroup = (group: string) => async (members: readonly string[]) => members.some((member) => member.startsWith(group));
    let releaseX!: () => void;
    const x = run('k', () => new Promise<void>((resolve) => { releaseX = resolve; }), { member: 'x1', sharesKeyWith: sameGroup('x') });
    const order: string[] = [];
    let releaseY1!: () => void;
    const y1 = run('k', async () => {
      order.push('y1 start');
      await new Promise<void>((resolve) => { releaseY1 = resolve; });
      order.push('y1 end');
    }, { member: 'y1', sharesKeyWith: sameGroup('y') });
    const y2 = run('k', async () => { order.push('y2'); }, { member: 'y2', sharesKeyWith: sameGroup('y') });
    await flushPromises();
    expect(order).toEqual(['y1 start']);
    releaseY1();
    await Promise.all([y1, y2]);
    expect(order).toEqual(['y1 start', 'y1 end', 'y2']);
    expect(run.activeKeys()).toBe(1);
    releaseX();
    await x;
    expect(run.activeKeys()).toBe(0);
  });

  it('a call whose group probe stalls fails with the retryable error by its wait bound, without running', async () => {
    const run = createKeyedSerializer({ waitTimeoutMs: 20 });
    let releaseX!: () => void;
    const x = run('k', () => new Promise<void>((resolve) => { releaseX = resolve; }), { member: 'x1' });
    let ran = false;
    const stalled = run('k', async () => { ran = true; }, { member: 'y1', sharesKeyWith: () => new Promise<boolean>(() => {}) });
    await expect(stalled).rejects.toMatchObject({ code: 'FILEFN_UPLOAD_COMPLETION_IN_PROGRESS' });
    expect(ran).toBe(false);
    releaseX();
    await x;
    expect(run.activeKeys()).toBe(0);
  });

  it('a call whose group probe succeeds late fails at its original wait bound, without running or staying queued', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const run = createKeyedSerializer({ waitTimeoutMs: 30_000 });
    let releaseX!: () => void;
    const x = run('k', () => new Promise<void>((resolve) => { releaseX = resolve; }), { member: 'x1' });
    let ran = false;
    let outcome: string | undefined;
    void run('k', async () => { ran = true; }, {
      member: 'x2',
      sharesKeyWith: () => new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 29_000)),
    }).then(() => { outcome = 'ran'; }, (error: { code?: string }) => { outcome = error.code; });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toBe('FILEFN_UPLOAD_COMPLETION_IN_PROGRESS');
    releaseX();
    await x;
    await flushPromises();
    expect(ran).toBe(false);
    expect(run.activeKeys()).toBe(0);
  });

  for (const handover of ['release', 'eviction'] as const) {
    it(`a keepWaiting call whose group probe succeeds late keeps waiting past the bound and runs on ${handover}`, async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const run = createKeyedSerializer({ waitTimeoutMs: 30_000 });
      let releaseX!: () => void;
      const evictableAt = handover === 'eviction' ? Date.now() + 75_000 : undefined;
      const x = run('k', () => new Promise<void>((resolve) => { releaseX = resolve; }), { member: 'x1', evictableAt });
      let ran = false;
      const late = run('k', async () => { ran = true; }, {
        member: 'x2',
        keepWaiting: true,
        sharesKeyWith: () => new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 29_000)),
      });
      await vi.advanceTimersByTimeAsync(70_000);
      expect(ran).toBe(false);
      if (handover === 'release') releaseX();
      else await vi.advanceTimersByTimeAsync(30_000);
      await late;
      expect(ran).toBe(true);
      releaseX();
      await x;
      expect(run.activeKeys()).toBe(0);
    });
  }

  for (const mode of ['multipart', 'proxy'] as const) {
    it(`${mode}: a retried completion while the first call is still running past the wait bound gets 409 and storage is finalized once`, async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const database = memoryAdapter();
      const app = createApp({ mode, database });
      const staged = await app.stage('user_a', CLIENT_ID, 'slow but alive');
      const key = (await rawSession(database, staged.uploadSessionId))!.storageKey;
      // The first call stalls after finalizing storage and resumes later.
      const resume = app.fixture.holdStat(key);
      const first = staged.complete();
      await flushPromises();
      expect(app.fixture.finalizeCount(key)).toBe(1);

      const retried = staged.complete();
      await flushPromises();
      await vi.advanceTimersByTimeAsync(SERIALIZED_WAIT_TIMEOUT_MS);
      const busy = await retried;
      expect(busy.status).toBe(409);
      expect(busy.json.error.code).toBe('FILEFN_UPLOAD_COMPLETION_IN_PROGRESS');

      resume();
      const done = await first;
      expect(done.status).toBe(200);
      expect(app.fixture.finalizeCount(key)).toBe(1);
      const again = await staged.complete();
      expect(again.status).toBe(200);
      expect(again.json.data).toEqual(done.json.data);
      expect(app.fixture.finalizeCount(key)).toBe(1);
      expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('slow but alive');
    });
  }

  /** A memory adapter whose first files insert, once armed, waits for release() and then runs afterInsert. */
  function holdFirstFilesInsert() {
    const base = memoryAdapter();
    let hold: Promise<void> | undefined;
    let release!: () => void;
    const control = {
      afterInsert: undefined as (() => Promise<void>) | undefined,
      arm() { hold = new Promise<void>((resolve) => { release = resolve; }); },
      release: () => release(),
    };
    const database = {
      ...base,
      async create(params: Parameters<Adapter['create']>[0]) {
        if (params.model === 'files' && hold) {
          const waitFor = hold;
          hold = undefined;
          await waitFor;
          const created = await base.create(params);
          await control.afterInsert?.();
          return created;
        }
        return base.create(params);
      },
    } as Adapter;
    expect(database.capabilities.schema.constraints).toBe(false);
    return { base, database, control };
  }

  for (const granted of [false, true]) {
    it(`memory adapter: a completion of the same new ID behind a commit held past the wait bound gets 409 before its storage step, then ${granted ? 'adds a version' : '403'}`, async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { database, control } = holdFirstFilesInsert();
      const app = createApp({ mode: 'multipart', database, grants: true });
      const a = await app.stage('user_a', CLIENT_ID, 'holder bytes');
      const b = await app.stage('user_b', CLIENT_ID, 'waiter bytes');
      const keyB = (await rawSession(database, b.uploadSessionId))!.storageKey;
      control.arm();
      const first = a.complete();
      await flushPromises();

      const waiting = b.complete();
      await flushPromises();
      await vi.advanceTimersByTimeAsync(SERIALIZED_WAIT_TIMEOUT_MS);
      const busy = await waiting;
      expect(busy.status).toBe(409);
      expect(busy.json.error.code).toBe('FILEFN_UPLOAD_COMPLETION_IN_PROGRESS');
      expect(app.fixture.finalizeCount(keyB)).toBe(0);
      expect(await fileRows(database, CLIENT_ID)).toHaveLength(0);

      control.release();
      expect((await first).status).toBe(200);
      if (granted) {
        await app.fileFn.services.grants.createGrant({ fileId: CLIENT_ID, userId: 'user_b', canWrite: true }, { principalId: 'user_a' });
      }
      const retried = await b.complete();
      const rows = await fileRows(database, CLIENT_ID);
      expect(rows).toHaveLength(1);
      expect(rows[0].ownerId).toBe('user_a');
      if (granted) {
        expect(retried.status).toBe(200);
        expect(rows[0].currentVersionId).toBe(retried.json.data.versionId);
        expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('waiter bytes');
      } else {
        expect(retried.status).toBe(403);
        expect(app.fixture.objects.has(keyB)).toBe(false);
        expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('holder bytes');
      }
    });

    it(`memory adapter: a completion whose storage step finished behind a commit of the same new ID keeps waiting past the bound, never a 409, then ${granted ? 'adds a version' : '403'}`, async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { database, control } = holdFirstFilesInsert();
      const app = createApp({ mode: 'multipart', database, grants: true });
      const a = await app.stage('user_a', CLIENT_ID, 'holder bytes');
      const b = await app.stage('user_b', CLIENT_ID, 'waiter bytes');
      const keyB = (await rawSession(database, b.uploadSessionId))!.storageKey;
      if (granted) {
        // Still inside the holder's commit, so before the waiter's commit runs.
        control.afterInsert = async () => {
          await app.fileFn.services.grants.createGrant({ fileId: CLIENT_ID, userId: 'user_b', canWrite: true }, { principalId: 'user_a' });
        };
      }
      // B passes its pre-storage wait, then A's commit starts while B is in storage.
      const resumeB = app.fixture.holdStat(keyB);
      let settled = false;
      const waiting = b.complete().finally(() => { settled = true; });
      await flushPromises();
      expect(app.fixture.finalizeCount(keyB)).toBe(1);
      control.arm();
      const first = a.complete();
      await flushPromises();
      resumeB();
      await flushPromises();
      await vi.advanceTimersByTimeAsync(3 * SERIALIZED_WAIT_TIMEOUT_MS);
      expect(settled).toBe(false);
      expect(await fileRows(database, CLIENT_ID)).toHaveLength(0);

      control.release();
      expect((await first).status).toBe(200);
      const done = await waiting;
      const rows = await fileRows(database, CLIENT_ID);
      expect(rows).toHaveLength(1);
      expect(rows[0].ownerId).toBe('user_a');
      if (granted) {
        expect(done.status).toBe(200);
        expect(rows[0].currentVersionId).toBe(done.json.data.versionId);
        expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('waiter bytes');
      } else {
        expect(done.status).toBe(403);
        expect(app.fixture.objects.has(keyB)).toBe(false);
        expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('holder bytes');
      }
    });
  }

  it('memory adapter: a completion held in storage does not block another session of the same new ID, and the first commit wins', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const database = memoryAdapter();
    const app = createApp({ mode: 'multipart', database });
    const a = await app.stage('user_a', CLIENT_ID, 'held in storage');
    const b = await app.stage('user_b', CLIENT_ID, 'prompt bytes');
    const keyA = (await rawSession(database, a.uploadSessionId))!.storageKey;
    const keyB = (await rawSession(database, b.uploadSessionId))!.storageKey;
    const resume = app.fixture.holdStat(keyA);
    const held = a.complete();
    await flushPromises();

    let settled = false;
    const other = b.complete().finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(SERIALIZED_WAIT_TIMEOUT_MS - 1);
    expect(settled).toBe(true);
    expect((await other).status).toBe(200);

    resume();
    const lost = await held;
    expect(lost.status).toBe(403);
    const rows = await fileRows(database, CLIENT_ID);
    expect(rows).toHaveLength(1);
    expect(rows[0].ownerId).toBe('user_b');
    expect(app.fixture.objects.has(keyA)).toBe(false);
    expect(app.fixture.objects.has(keyB)).toBe(true);
    expect(await app.readBytes(CLIENT_ID, 'user_b')).toBe('prompt bytes');
  });

  it('memory adapters: a completion held in storage on one store does not make a completion of the same ID on another store wait', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const databaseOne = memoryAdapter();
    const one = createApp({ mode: 'multipart', database: databaseOne });
    const two = createApp({ mode: 'multipart', database: memoryAdapter() });
    const a = await one.stage('user_a', CLIENT_ID, 'bytes in one');
    const b = await two.stage('user_b', CLIENT_ID, 'bytes in two');
    const keyA = (await rawSession(databaseOne, a.uploadSessionId))!.storageKey;
    const resume = one.fixture.holdStat(keyA);
    const held = a.complete();
    await flushPromises();
    try {
      let settled = false;
      const other = b.complete().finally(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(SERIALIZED_WAIT_TIMEOUT_MS - 1);
      expect(settled).toBe(true);
      expect((await other).status).toBe(200);
      expect(await two.readBytes(CLIENT_ID, 'user_b')).toBe('bytes in two');
    } finally {
      resume();
    }
    expect((await held).status).toBe(200);
    expect(await one.readBytes(CLIENT_ID, 'user_a')).toBe('bytes in one');
  });

  it('memory adapters: a commit stalled in the database on one store does not make a completion of the same ID on another store wait', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { database, control } = holdFirstFilesInsert();
    const one = createApp({ mode: 'multipart', database });
    const two = createApp({ mode: 'multipart', database: memoryAdapter() });
    const a = await one.stage('user_a', CLIENT_ID, 'bytes in one');
    const b = await two.stage('user_b', CLIENT_ID, 'bytes in two');
    control.arm();
    const held = a.complete();
    await flushPromises();
    try {
      let settled = false;
      const other = b.complete().finally(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(SERIALIZED_WAIT_TIMEOUT_MS - 1);
      expect(settled).toBe(true);
      expect((await other).status).toBe(200);
      expect(await two.readBytes(CLIENT_ID, 'user_b')).toBe('bytes in two');
    } finally {
      control.release();
    }
    expect((await held).status).toBe(200);
    expect(await one.readBytes(CLIENT_ID, 'user_a')).toBe('bytes in one');
  });

  it('memory adapters: a completion past its storage step on one store does not wait for a commit of the same ID stalled in another store', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { database, control } = holdFirstFilesInsert();
    const databaseTwo = memoryAdapter();
    const one = createApp({ mode: 'multipart', database });
    const two = createApp({ mode: 'multipart', database: databaseTwo });
    const a = await one.stage('user_a', CLIENT_ID, 'bytes in one');
    const b = await two.stage('user_b', CLIENT_ID, 'bytes in two');
    const keyB = (await rawSession(databaseTwo, b.uploadSessionId))!.storageKey;
    const resumeB = two.fixture.holdStat(keyB);
    let settled = false;
    const other = b.complete().finally(() => { settled = true; });
    await flushPromises();
    expect(two.fixture.finalizeCount(keyB)).toBe(1);
    control.arm();
    const held = a.complete();
    await flushPromises();
    try {
      resumeB();
      await vi.advanceTimersByTimeAsync(SERIALIZED_WAIT_TIMEOUT_MS - 1);
      expect(settled).toBe(true);
      expect((await other).status).toBe(200);
      expect(await two.readBytes(CLIENT_ID, 'user_b')).toBe('bytes in two');
    } finally {
      control.release();
    }
    expect((await held).status).toBe(200);
    expect(await one.readBytes(CLIENT_ID, 'user_a')).toBe('bytes in one');
  });

  it('memory adapters: two completions of one new ID on a store serialize among themselves, not behind a commit stalled in another store', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { database, control } = holdFirstFilesInsert();
    const databaseTwo = memoryAdapter();
    const one = createApp({ mode: 'multipart', database });
    const two = createApp({ mode: 'multipart', database: databaseTwo });
    const a = await one.stage('user_a', CLIENT_ID, 'bytes in one');
    const b1 = await two.stage('user_b', CLIENT_ID, 'bytes of b1');
    const b2 = await two.stage('user_c', CLIENT_ID, 'bytes of b2');
    const key1 = (await rawSession(databaseTwo, b1.uploadSessionId))!.storageKey;
    const key2 = (await rawSession(databaseTwo, b2.uploadSessionId))!.storageKey;
    control.arm();
    const held = a.complete();
    await flushPromises();
    try {
      let settled = 0;
      const both = Promise.all([b1.complete(), b2.complete()].map((call) => call.finally(() => { settled += 1; })));
      await vi.advanceTimersByTimeAsync(SERIALIZED_WAIT_TIMEOUT_MS - 1);
      expect(settled).toBe(2);
      const [res1, res2] = await both;
      expect([res1.status, res2.status].sort()).toEqual([200, 403]);
      const firstWon = res1.status === 200;
      const rows = await fileRows(databaseTwo, CLIENT_ID);
      expect(rows).toHaveLength(1);
      expect(rows[0].ownerId).toBe(firstWon ? 'user_b' : 'user_c');
      expect(two.fixture.objects.has(firstWon ? key2 : key1)).toBe(false);
      expect(await two.readBytes(CLIENT_ID, firstWon ? 'user_b' : 'user_c')).toBe(firstWon ? 'bytes of b1' : 'bytes of b2');
    } finally {
      control.release();
    }
    expect((await held).status).toBe(200);
  });

  for (const wrap of ['spread', 'instrumented'] as const) {
    it(`memory adapter: a completion through another adapter object (${wrap}) over the store waits for a commit of the same ID stalled in it, then 403`, async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { base, database, control } = holdFirstFilesInsert();
      const silent = { debug() {}, info() {}, warn() {}, error() {} };
      const other = wrap === 'spread'
        ? ({ ...base } as Adapter)
        : instrumentAdapter(base, { observability: normalizeObservability({ logger: silent }) });
      const storageFixture = createStorage('multipart');
      const one = createApp({ mode: 'multipart', database, storageFixture });
      const two = createApp({ mode: 'multipart', database: other, storageFixture });
      const a = await one.stage('user_a', CLIENT_ID, 'stalled winner');
      const b = await two.stage('user_b', CLIENT_ID, 'same store loser');
      const keyB = (await rawSession(base, b.uploadSessionId))!.storageKey;
      control.arm();
      const first = a.complete();
      await flushPromises();
      let settled = false;
      const second = b.complete().finally(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(SERIALIZED_WAIT_TIMEOUT_MS / 2);
      expect(settled).toBe(false);
      expect(storageFixture.finalizeCount(keyB)).toBe(0);

      control.release();
      expect((await first).status).toBe(200);
      expect((await second).status).toBe(403);
      const rows = await fileRows(base, CLIENT_ID);
      expect(rows).toHaveLength(1);
      expect(rows[0].ownerId).toBe('user_a');
      expect(storageFixture.objects.has(keyB)).toBe(false);
      expect(await one.readBytes(CLIENT_ID, 'user_a')).toBe('stalled winner');
    });
  }

  for (const phase of ['before its storage step', 'at its commit step'] as const) {
    it(`unique-enforcing adapter: a completion that waited out a commit stalled on the same ID ${phase} takes the key, and the unique insert arbitrates them`, async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      let holdFilesInsert: Promise<void> | undefined;
      const uniqueDb = createUniqueEnforcingDb({
        before: async (model) => {
          // Holds only the first files insert once armed: A's, inside its commit step.
          if (model === 'files' && holdFilesInsert) {
            const hold = holdFilesInsert;
            holdFilesInsert = undefined;
            await hold;
          }
        },
      });
      const database = {
        ...uniqueDb,
        capabilities: { ...uniqueDb.capabilities, schema: { ...uniqueDb.capabilities.schema, constraints: true } },
      } as Adapter;
      const storageFixture = createStorage('multipart');
      const app = createApp({ mode: 'multipart', database, storageFixture });
      const a = await app.stage('user_a', CLIENT_ID, 'stalled bytes');
      const b = await app.stage('user_b', CLIENT_ID, 'prompt bytes');
      const keyA = (await rawSession(database, a.uploadSessionId))!.storageKey;
      const keyB = (await rawSession(database, b.uploadSessionId))!.storageKey;
      let releaseInsert!: () => void;
      const arm = () => { holdFilesInsert = new Promise<void>((resolve) => { releaseInsert = resolve; }); };

      let prompt: ReturnType<typeof b.complete>;
      if (phase === 'before its storage step') {
        arm();
        const stalled = a.complete();
        await flushPromises();
        prompt = b.complete();
        await flushPromises();
        expect(storageFixture.finalizeCount(keyB)).toBe(0);
        await vi.advanceTimersByTimeAsync(SERIALIZED_WAIT_TIMEOUT_MS);
        const won = await prompt;
        expect(won.status).toBe(200);
        releaseInsert();
        expect((await stalled).status).toBe(403);
      } else {
        // B passes its pre-storage wait, then A's commit stalls while B is in storage.
        const resumeB = storageFixture.holdStat(keyB);
        prompt = b.complete();
        await flushPromises();
        arm();
        const stalled = a.complete();
        await flushPromises();
        resumeB();
        await flushPromises();
        expect(storageFixture.finalizeCount(keyB)).toBe(1);
        await vi.advanceTimersByTimeAsync(SERIALIZED_WAIT_TIMEOUT_MS);
        const won = await prompt;
        expect(won.status).toBe(200);
        releaseInsert();
        expect((await stalled).status).toBe(403);
      }
      const rows = await fileRows(database, CLIENT_ID);
      expect(rows).toHaveLength(1);
      expect(rows[0].ownerId).toBe('user_b');
      expect(storageFixture.objects.has(keyA)).toBe(false);
      expect(storageFixture.objects.has(keyB)).toBe(true);
      expect(await app.readBytes(CLIENT_ID, 'user_b')).toBe('prompt bytes');
    });
  }

  it('unique-enforcing adapters: completions of one new ID against two databases in one process do not wait on each other', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const uniqueDatabase = () => {
      const uniqueDb = createUniqueEnforcingDb({});
      return {
        ...uniqueDb,
        capabilities: { ...uniqueDb.capabilities, schema: { ...uniqueDb.capabilities.schema, constraints: true } },
      } as Adapter;
    };
    const databaseOne = uniqueDatabase();
    const one = createApp({ mode: 'multipart', database: databaseOne });
    const two = createApp({ mode: 'multipart', database: uniqueDatabase() });
    const a = await one.stage('user_a', CLIENT_ID, 'bytes in one');
    const b = await two.stage('user_b', CLIENT_ID, 'bytes in two');
    const keyA = (await rawSession(databaseOne, a.uploadSessionId))!.storageKey;
    const resume = one.fixture.holdStat(keyA);
    const held = a.complete();
    await flushPromises();

    try {
      let settled = false;
      const other = b.complete().finally(() => { settled = true; });
      // Short of the wait bound, after which a waiter would take the key.
      await vi.advanceTimersByTimeAsync(SERIALIZED_WAIT_TIMEOUT_MS - 1);
      expect(settled).toBe(true);
      const done = await other;
      expect(done.status).toBe(200);
      expect(await two.readBytes(CLIENT_ID, 'user_b')).toBe('bytes in two');
    } finally {
      resume();
    }
    expect((await held).status).toBe(200);
    expect(await one.readBytes(CLIENT_ID, 'user_a')).toBe('bytes in one');
  });

  it('a completion behind a call that never settles reports the session expired once it has expired', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const database = memoryAdapter();
    const app = createApp({ mode: 'multipart', database });
    // Its own ID: the stuck call keeps holding this process's key for it.
    const staged = await app.stage('user_a', 'file_neverSettles01', 'never finishes');
    // The first call's storage completion never resolves (a cancelled request).
    app.fixture.storage.completeMultipartUpload = () => new Promise<never>(() => {});
    void staged.complete();
    await flushPromises();

    const early = staged.complete();
    await flushPromises();
    await vi.advanceTimersByTimeAsync(SERIALIZED_WAIT_TIMEOUT_MS);
    expect((await early).status).toBe(409);

    vi.setSystemTime(Date.now() + 2 * 86_400_000);
    const late = staged.complete();
    await flushPromises();
    await vi.advanceTimersByTimeAsync(2 * SERIALIZED_WAIT_TIMEOUT_MS);
    const expired = await late;
    expect(expired.status).toBe(410);
    expect(expired.json.error.code).toBe('FILEFN_UPLOAD_EXPIRED');
  });
});

describe('expiry cleanup of a session whose object another file shares', () => {
  /**
   * A publishes a version but its session stays pending; B dedups onto A's
   * object; deleting A's file keeps the shared object and fails before it
   * removes A's session. Returns the app with A's session pending.
   */
  async function setupSharedObject() {
    const base = memoryAdapter();
    const failNext = new Set<string>();
    const findManyModels: string[] = [];
    const database = {
      ...base,
      async update(params: Parameters<Adapter['update']>[0]) {
        if (params.model === 'uploadSessions' && (params.data as { status?: string }).status === 'completed' && failNext.delete('session-completed')) {
          throw new Error('transient update failure');
        }
        return base.update(params);
      },
      async findMany(params: Parameters<Adapter['findMany']>[0]) {
        findManyModels.push(params.model);
        if (params.model === 'fileArtifacts' && params.where?.length && failNext.delete('artifact-list')) {
          throw new Error('transient list failure');
        }
        return base.findMany(params);
      },
    } as Adapter;
    const storageFixture = createStorage('multipart');
    const app = createApp({ mode: 'multipart', database, storageFixture, dedup: true });

    // A publishes its version, but marking its session completed fails.
    const a = await app.stage('user_a', CLIENT_ID, 'shared bytes');
    const keyA = (await rawSession(database, a.uploadSessionId))!.storageKey;
    failNext.add('session-completed');
    await expect(app.fileFn.services.uploads.completeSession(a.uploadSessionId, { principalId: 'user_a' }, a.token)).rejects.toThrow('transient update failure');
    expect((await rawSession(database, a.uploadSessionId))!.status).toBe('publishing');
    // As a session an earlier FileFn left open after publishing its version.
    await database.update({
      model: 'uploadSessions',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: a.uploadSessionId }],
      data: { status: 'pending' },
      namespace: 'filefn',
    });

    // B uploads the same bytes under another ID; its version points at A's
    // object, as an earlier FileFn stored it.
    const b = await app.stage('user_b', undefined, 'shared bytes');
    expect((await b.complete()).status).toBe(200);
    const { storageKey: keyB, completionVersionId } = (await rawSession(database, b.uploadSessionId))!;
    await database.update({
      model: 'fileVersions',
      where: [{ field: 'versionId', operator: 'eq', value: completionVersionId! }],
      data: { storageKey: keyA },
      namespace: 'filefn',
    });
    storageFixture.objects.delete(keyB);
    expect(await app.readBytes(b.fileId, 'user_b')).toBe('shared bytes');

    // Deleting A removes A's version, keeps the shared object, then fails
    // before it removes A's pending session.
    failNext.add('artifact-list');
    await expect(app.fileFn.services.files.deleteFile(CLIENT_ID, { principalId: 'user_a' })).rejects.toThrow();
    expect(await rawSession(database, a.uploadSessionId)).not.toBeNull();
    expect(storageFixture.objects.has(keyA)).toBe(true);

    const expire = (uploadSessionId: string) =>
      database.update({
        model: 'uploadSessions',
        where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }],
        data: { expiresAt: new Date(Date.now() - 1000).toISOString() },
        namespace: 'filefn',
      });
    return { database, storageFixture, app, a, b, keyA, expire, findManyModels };
  }

  it('keeps an object a dedup version of another file references after the session\'s own version was deleted', async () => {
    const { database, storageFixture, app, a, b, keyA, expire } = await setupSharedObject();
    await expire(a.uploadSessionId);
    await app.fileFn.services.uploads.cleanupExpiredSessions();
    expect(await rawSession(database, a.uploadSessionId)).toBeNull();
    expect(storageFixture.objects.has(keyA)).toBe(true);
    expect(await app.readBytes(b.fileId, 'user_b')).toBe('shared bytes');
  });

  it('runs one reference lookup per sweep, deleting fenced refused and unpublished pending objects and keeping shared ones', async () => {
    const { database, storageFixture, app, a, b, keyA, expire, findManyModels } = await setupSharedObject();
    await expire(a.uploadSessionId);

    // Three expired sessions a refusal fenced (status refused) whose
    // final object is still there, and one expired pending session whose
    // completion finalized its object: the sweep ends it as aborted, so no
    // completion can publish that object any more, and deletes it.
    const stageWithObject = async (user: string) => {
      const staged = await app.stage(user, undefined, `own object of ${user}`);
      const key = (await rawSession(database, staged.uploadSessionId))!.storageKey;
      storageFixture.objects.set(key, Buffer.from(`own object of ${user}`));
      await expire(staged.uploadSessionId);
      return { uploadSessionId: staged.uploadSessionId, key };
    };
    const fenced = [];
    for (const user of ['user_c', 'user_d', 'user_e']) {
      const staged = await stageWithObject(user);
      await database.update({
        model: 'uploadSessions',
        where: [{ field: 'uploadSessionId', operator: 'eq', value: staged.uploadSessionId }],
        data: { status: 'refused' },
        namespace: 'filefn',
      });
      fenced.push(staged);
    }
    const pending = await stageWithObject('user_f');

    findManyModels.length = 0;
    const result = await app.fileFn.services.uploads.cleanupExpiredSessions();
    expect(result.deletedSessions).toBe(5);
    expect(findManyModels.filter((model) => model === 'fileVersions')).toHaveLength(1);
    expect(findManyModels.filter((model) => model === 'fileArtifacts')).toHaveLength(1);
    expect(findManyModels.filter((model) => model === 'files')).toHaveLength(1);

    for (const session of fenced) {
      expect(storageFixture.objects.has(session.key)).toBe(false);
      expect(await rawSession(database, session.uploadSessionId)).toBeNull();
    }
    expect(storageFixture.objects.has(pending.key)).toBe(false);
    expect(await rawSession(database, pending.uploadSessionId)).toBeNull();
    expect(await rawSession(database, a.uploadSessionId)).toBeNull();
    expect(storageFixture.objects.has(keyA)).toBe(true);
    expect(await app.readBytes(b.fileId, 'user_b')).toBe('shared bytes');
  });
});

describe('expiry cleanup while a completion of the expired session is running', () => {
  /** Starts a sweep and holds it at its first storage call, after everything it reads up front. */
  async function pauseSweepAtAbort(storageFixture: ReturnType<typeof createStorage>, app: ReturnType<typeof createApp>) {
    let paused!: () => void;
    const sweepPaused = new Promise<void>((resolve) => { paused = resolve; });
    let resumeSweep!: () => void;
    const sweepResumed = new Promise<void>((resolve) => { resumeSweep = resolve; });
    const abort = storageFixture.storage.abortMultipartUpload!.bind(storageFixture.storage);
    storageFixture.storage.abortMultipartUpload = async (input) => {
      paused();
      await sweepResumed;
      return abort(input);
    };
    const sweep = app.fileFn.services.uploads.cleanupExpiredSessions();
    await sweepPaused;
    return { sweep, resumeSweep };
  }

  /** A's completion finalized its object and is held before publishing; then A's session expires. */
  async function startHeldCompletion(completionTimeoutSeconds?: number) {
    const database = memoryAdapter();
    const storageFixture = createStorage('multipart');
    const app = createApp({ mode: 'multipart', database, storageFixture, dedup: true, completionTimeoutSeconds });
    const a = await app.stage('user_a', CLIENT_ID, 'shared bytes');
    const keyA = (await rawSession(database, a.uploadSessionId))!.storageKey;
    const resume = storageFixture.holdStat(keyA);
    const completion = a.complete();
    await flushPromises();
    expect(storageFixture.objects.has(keyA)).toBe(true);
    await database.update({
      model: 'uploadSessions',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: a.uploadSessionId }],
      data: { expiresAt: new Date(Date.now() - 1000).toISOString() },
      namespace: 'filefn',
    });
    return { database, storageFixture, app, a, keyA, resume, completion };
  }

  it('keeps an object published after the sweep read the session', async () => {
    // A's claim is stale by the time the sweep reads the session, so the sweep
    // takes it up; A still holds it and publishes.
    const { storageFixture, app, keyA, resume, completion } = await startHeldCompletion(0.05);
    await new Promise((resolve) => setTimeout(resolve, 60));
    const { sweep, resumeSweep } = await pauseSweepAtAbort(storageFixture, app);

    // A publishes, then B uploads identical bytes.
    resume();
    expect((await completion).status).toBe(200);
    const b = await app.stage('user_b', undefined, 'shared bytes');
    expect((await b.complete()).status).toBe(200);

    resumeSweep();
    await sweep;
    expect(storageFixture.objects.has(keyA)).toBe(true);
    expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('shared bytes');
    expect(await app.readBytes(b.fileId, 'user_b')).toBe('shared bytes');
  });

  it('leaves an expired session whose completion is still running (live claim) to that completion', async () => {
    const { database, storageFixture, app, a, keyA, resume, completion } = await startHeldCompletion();
    const result = await app.fileFn.services.uploads.cleanupExpiredSessions();
    expect(result.deletedSessions).toBe(0);
    expect(result.abortedMultipart).toBe(0);
    expect(storageFixture.objects.has(keyA)).toBe(true);

    resume();
    const ended = await completion;
    expect(ended.status).toBe(200);
    expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('shared bytes');
    expect((await rawSession(database, a.uploadSessionId))!.status).toBe('completed');
  });

  it('ends a stale completion the sweep finds first and deletes its unpublished object', async () => {
    const { database, storageFixture, app, a, keyA, resume, completion } = await startHeldCompletion(0.05);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(await app.fileFn.services.uploads.cleanupExpiredSessions()).toMatchObject({ deletedSessions: 1 });
    expect(await rawSession(database, a.uploadSessionId)).toBeNull();
    expect(storageFixture.objects.has(keyA)).toBe(false);

    // The stalled holder lost its claim: it publishes nothing.
    resume();
    expect((await completion).status).not.toBe(200);
    expect(await fileRows(database, CLIENT_ID)).toHaveLength(0);
  });

  it('leaves a newer claim and its object when the sweep loses its claim comparison', async () => {
    const { database, storageFixture, app, a, keyA, resume, completion } = await startHeldCompletion(0.05);
    await new Promise((resolve) => setTimeout(resolve, 60));
    const { sweep, resumeSweep } = await pauseSweepAtAbort(storageFixture, app);
    // Another process takes the stale claim over after the sweep read it.
    const newerClaim = `${new Date().toISOString()} 000000000001 retake`;
    await database.update({
      model: 'uploadSessions',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: a.uploadSessionId }],
      data: { completionClaim: newerClaim },
      namespace: 'filefn',
    });
    resumeSweep();
    expect(await sweep).toMatchObject({ deletedSessions: 0 });
    expect(await rawSession(database, a.uploadSessionId)).toMatchObject({ status: 'completing', completionClaim: newerClaim });
    expect(storageFixture.objects.has(keyA)).toBe(true);
    resume();
    expect((await completion).status).not.toBe(200);
  });
});

/**
 * The shipped Prisma adapter's update runs updateMany, then finds the row with
 * the same predicate, and throws ADAPTER_NOT_FOUND when either matches nothing.
 */
function prismaStyleUpdate(base: Adapter): Adapter {
  return {
    ...base,
    async update(params: Parameters<Adapter['update']>[0]) {
      const notFound = () => Object.assign(new Error('ADAPTER_NOT_FOUND'), { code: 'ADAPTER_NOT_FOUND' });
      const count = await base.updateMany(params);
      if (!count) throw notFound();
      const row = await base.findOne({ model: params.model, where: params.where, namespace: params.namespace });
      if (!row) throw notFound();
      return row as any;
    },
  } as Adapter;
}

describe('conditional session status writes on Prisma-style update semantics', () => {
  for (const mode of ['multipart', 'proxy'] as const) {
    it(`${mode}: the first part moves the session to in_progress and the completion succeeds`, async () => {
      const database = prismaStyleUpdate(memoryAdapter());
      const app = createApp({ mode, database });
      const staged = await app.stage('user_a', CLIENT_ID, 'hello prisma');
      expect((await rawSession(database, staged.uploadSessionId))!.status).toBe('in_progress');
      const done = await staged.complete();
      expect(done.status).toBe(200);
      expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('hello prisma');
    });
  }

  it('an owner abort that read an open session refused before its write succeeds and leaves it refused', async () => {
    const base = memoryAdapter();
    let refuseOnRead: string | undefined;
    const database = prismaStyleUpdate({
      ...base,
      async findOne(params: Parameters<Adapter['findOne']>[0]) {
        const row = await base.findOne<{ uploadSessionId: string }>(params);
        if (params.model === 'uploadSessions' && row && row.uploadSessionId === refuseOnRead) {
          refuseOnRead = undefined;
          // A refusal lands between the abort's read and its write.
          await base.updateMany({ model: 'uploadSessions', where: params.where, data: { status: 'refused' }, namespace: params.namespace });
        }
        return row as any;
      },
    } as Adapter);
    const app = createApp({ mode: 'proxy', database });
    const staged = await app.stage('user_a', CLIENT_ID, 'aborted late');
    refuseOnRead = staged.uploadSessionId;
    await app.fileFn.services.uploads.abortSession(staged.uploadSessionId, { principalId: 'user_a' }, staged.token);
    expect((await rawSession(database, staged.uploadSessionId))!.status).toBe('refused');
  });
});

describe('upload completion fencing (FILE-19)', () => {
  /** The session's claim, dated past the default completion timeout. */
  async function agedClaim(database: Adapter, uploadSessionId: string) {
    const claim = (await rawSession(database, uploadSessionId))!.completionClaim as string;
    return [new Date(Date.now() - 901_000).toISOString(), ...claim.split(' ').slice(1)].join(' ');
  }
  async function setSession(database: Adapter, uploadSessionId: string, data: Record<string, unknown>) {
    await database.update({
      model: 'uploadSessions',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }],
      data,
      namespace: 'filefn',
    });
  }

  for (const mode of ['multipart', 'proxy'] as const) {
    it(`${mode}: an abort during completion gets 409 and the file is published once`, async () => {
      const database = memoryAdapter();
      const app = createApp({ mode, database });
      const uploaded: string[] = [];
      app.fileFn.events.on('file:uploaded', (event) => uploaded.push(event.versionId));
      const staged = await app.stage('user_a', CLIENT_ID, 'kept bytes');
      const auth = { user: 'user_a', token: staged.token };
      const key = (await rawSession(database, staged.uploadSessionId))!.storageKey;
      const release = app.fixture.gate(key);
      const completion = staged.complete();
      await flushPromises();
      expect((await rawSession(database, staged.uploadSessionId))!.status).toBe('completing');

      const abort = await app.call('POST', `/upload/${staged.uploadSessionId}/abort`, auth);
      expect(abort.status).toBe(409);
      expect(abort.json.error.code).toBe('FILEFN_UPLOAD_COMPLETION_IN_PROGRESS');
      const part = await app.call('POST', `/upload/${staged.uploadSessionId}/parts/1/complete`, { ...auth, body: { etag: '"other"', size: 1 } });
      expect(part.status).toBe(409);
      expect(part.json.error.code).toBe('FILEFN_UPLOAD_COMPLETION_IN_PROGRESS');
      const status = await app.call('GET', `/upload/${staged.uploadSessionId}/status`, auth);
      expect(status.json.data.status).toBe('in_progress');

      release();
      const done = await completion;
      expect(done.status).toBe(200);
      expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('kept bytes');
      expect(app.fixture.finalizeCount(key)).toBe(1);
      expect(uploaded).toEqual([done.json.data.versionId]);
      expect((await rawSession(database, staged.uploadSessionId))!.status).toBe('completed');
      const lateAbort = await app.call('POST', `/upload/${staged.uploadSessionId}/abort`, auth);
      expect(lateAbort.json.error.code).toBe('FILEFN_UPLOAD_ALREADY_COMPLETED');
    });

    it(`${mode}: two concurrent completion calls in two processes return the same result and publish once`, async () => {
      const database = createUniqueEnforcingDb({});
      const storageFixture = createStorage(mode);
      const one = createApp({ mode, database, storageFixture, createFileFn: await loadProcess() });
      const two = createApp({ mode, database, storageFixture, createFileFn: await loadProcess() });
      const uploaded: string[] = [];
      for (const app of [one, two]) app.fileFn.events.on('file:uploaded', (event) => uploaded.push(event.versionId));
      const staged = await one.stage('user_a', CLIENT_ID, 'published once');
      const key = (await rawSession(database, staged.uploadSessionId))!.storageKey;
      const release = storageFixture.gate(key);

      const first = staged.complete();
      await flushPromises();
      const second = two.call('POST', `/upload/${staged.uploadSessionId}/complete`, { user: 'user_a' });
      await new Promise((resolve) => setTimeout(resolve, 50));
      release();
      const [firstResult, secondResult] = await Promise.all([first, second]);

      expect(firstResult.status).toBe(200);
      expect(secondResult.status).toBe(200);
      expect(secondResult.json.data).toEqual(firstResult.json.data);
      expect(storageFixture.finalizeCount(key)).toBe(1);
      expect(uploaded).toEqual([firstResult.json.data.versionId]);
      expect(await fileRows(database, CLIENT_ID)).toHaveLength(1);
      expect(await one.readBytes(CLIENT_ID, 'user_a')).toBe('published once');
    });
  }

  it('an abort whose write races a completion claim gets 409 and leaves the session to the completion', async () => {
    const base = memoryAdapter();
    let claimBeforeAbortWrite: string | undefined;
    const database = {
      ...base,
      async update(params: Parameters<Adapter['update']>[0]) {
        const sessionId = claimBeforeAbortWrite;
        if (params.model === 'uploadSessions' && (params.data as { status?: string }).status === 'aborted' && sessionId) {
          // Another process claims the session between the abort's read and write.
          claimBeforeAbortWrite = undefined;
          await setSession(base, sessionId, { status: 'completing', completionClaim: `${new Date().toISOString()} other` });
        }
        return base.update(params);
      },
    } as Adapter;
    const app = createApp({ mode: 'multipart', database });
    const staged = await app.stage('user_a', CLIENT_ID, 'claimed first');
    claimBeforeAbortWrite = staged.uploadSessionId;

    const abort = await app.call('POST', `/upload/${staged.uploadSessionId}/abort`, { user: 'user_a', token: staged.token });
    expect(abort.status).toBe(409);
    expect(abort.json.error.code).toBe('FILEFN_UPLOAD_COMPLETION_IN_PROGRESS');
    expect((await rawSession(database, staged.uploadSessionId))!.status).toBe('completing');
    // The storage upload the completion needs was left alone.
    expect(app.fixture.uploads.size).toBe(1);
  });

  it('a stale completing session left by a crashed completer is taken over and completes', async () => {
    const database = memoryAdapter();
    const app = createApp({ mode: 'multipart', database });
    const staged = await app.stage('user_a', CLIENT_ID, 'taken over');
    // Claimed past the default 900 s completion timeout by a process that crashed.
    const crashedClaim = `${new Date(Date.now() - 901_000).toISOString()} crashed`;
    await setSession(database, staged.uploadSessionId, { status: 'completing', completionClaim: crashedClaim });

    const abort = await app.call('POST', `/upload/${staged.uploadSessionId}/abort`, { user: 'user_a', token: staged.token });
    expect(abort.status).toBe(409);
    const done = await staged.complete();
    expect(done.status).toBe(200);
    expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('taken over');
    const row = (await rawSession(database, staged.uploadSessionId)) as { status: string; completionClaim: string };
    expect(row.status).toBe('completed');
    expect(row.completionClaim).not.toBe(crashedClaim);
  });

  it.each(['completion', 'replay', 'replay then abort'] as const)(
    'cleans up a finalized object when %s encounters an expired stale claim',
    async (via) => {
      const database = memoryAdapter();
      const app = createApp({ mode: 'multipart', database });
      const headers = { 'x-idempotency-key': 'test-stale-claim-expiry-key' };
      const body = Buffer.from('finalized, never published');
      const started = await app.init('user_a', CLIENT_ID, body, headers);
      const uploadSessionId = started.json.data.uploadSessionId;
      const route = `/upload/${uploadSessionId}`;
      const key = (await rawSession(database, uploadSessionId))!.storageKey;
      app.fixture.objects.set(key, body);
      const staleClaim = `${new Date(Date.now() - 901_000).toISOString()} stalled`;
      await setSession(database, uploadSessionId, { status: 'completing', completionClaim: staleClaim, expiresAt: new Date(Date.now() - 1_000).toISOString() });

      if (via === 'completion') {
        expect((await app.call('POST', `${route}/complete`, { user: 'user_a' })).status).toBe(410);
      } else {
        expect((await app.init('user_a', CLIENT_ID, body, headers)).json.data).toMatchObject({ uploadSessionId, status: 'expired' });
        if (via === 'replay then abort') {
          expect((await app.call('POST', `${route}/abort`, { user: 'user_a' })).status).toBe(200);
        }
      }
      expect(await rawSession(database, uploadSessionId)).toMatchObject({ status: 'refused', admission: 'expired', completionClaim: staleClaim });
      await app.fileFn.services.uploads.cleanupExpiredSessions();
      expect(await rawSession(database, uploadSessionId)).toBeNull();
      expect(app.fixture.objects.has(key)).toBe(false);
    },
  );

  it('a completion behind a live claim of another process gets the retryable 409 after the wait bound, changing nothing', async () => {
    const database = memoryAdapter();
    const app = createApp({ mode: 'multipart', database });
    const staged = await app.stage('user_a', CLIENT_ID, 'still held');
    const key = (await rawSession(database, staged.uploadSessionId))!.storageKey;
    const liveClaim = `${new Date().toISOString()} live`;
    await setSession(database, staged.uploadSessionId, { status: 'completing', completionClaim: liveClaim });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const pending = staged.complete();
    await vi.advanceTimersByTimeAsync(SERIALIZED_WAIT_TIMEOUT_MS + 1_000);
    const res = await pending;
    expect(res.status).toBe(409);
    expect(res.json.error.code).toBe('FILEFN_UPLOAD_COMPLETION_IN_PROGRESS');
    expect(res.json.error.details).toEqual({ retryable: true });
    expect(app.fixture.finalizeCount(key)).toBe(0);
    const row = (await rawSession(database, staged.uploadSessionId)) as { status: string; completionClaim: string };
    expect(row).toMatchObject({ status: 'completing', completionClaim: liveClaim });
  });

  it('proxy: a completion that stalled past the timeout and was taken over writes nothing when it resumes, so the published bytes stay intact', async () => {
    // Process one claims the session and stalls before its storage step. Process
    // two takes the stale session over, stitches, deletes the parts and
    // publishes. Process one then resumes.
    const shared = createUniqueEnforcingDb({});
    let holdNextVersionMiss = false;
    let stalled!: () => void;
    const holderStalled = new Promise<void>((resolve) => { stalled = resolve; });
    let resume!: () => void;
    const resumed = new Promise<void>((resolve) => { resume = resolve; });
    const holderDb = {
      ...shared,
      async findOne(params: Parameters<Adapter['findOne']>[0]) {
        const result = await shared.findOne(params);
        // The holder's claim check right before its stitch.
        if (params.model === 'uploadSessions' && (result as { status?: string } | null)?.status === 'completing' && holdNextVersionMiss) {
          holdNextVersionMiss = false;
          stalled();
          await resumed;
        }
        return result;
      },
    } as Adapter;
    const storageFixture = createStorage('proxy');
    const completionTimeoutSeconds = 0.05;
    const holder = createApp({ mode: 'proxy', database: holderDb, storageFixture, completionTimeoutSeconds, createFileFn: await loadProcess() });
    const taker = createApp({ mode: 'proxy', database: shared, storageFixture, completionTimeoutSeconds, createFileFn: await loadProcess() });
    const staged = await holder.stage('user_a', CLIENT_ID, 'published by the taker');
    const key = (await rawSession(shared, staged.uploadSessionId))!.storageKey;

    holdNextVersionMiss = true;
    const first = staged.complete();
    await holderStalled;
    await new Promise((resolve) => setTimeout(resolve, 60));
    const second = await taker.call('POST', `/upload/${staged.uploadSessionId}/complete`, { user: 'user_a' });
    expect(second.status).toBe(200);
    expect(storageFixture.objects.has(`${key}.part1`)).toBe(false);
    resume();
    const resumedResult = await first;

    expect(resumedResult.status).toBe(200);
    expect(resumedResult.json.data).toEqual(second.json.data);
    // The taker stitched into its own object. The resumed call, past its claim
    // check, stitched the session's key (its own), found the parts gone and
    // published nothing; its object is deleted.
    expect(storageFixture.objects.has(key)).toBe(false);
    expect(await taker.readBytes(CLIENT_ID, 'user_a')).toBe('published by the taker');
  });

  it('proxy: a holder stalled inside opening its stitch, taken over, cannot truncate the published object when it resumes', async () => {
    const shared = createUniqueEnforcingDb({});
    const storageFixture = createStorage('proxy');
    storageFixture.truncateObjectsOnOpen();
    const completionTimeoutSeconds = 0.05;
    const holder = createApp({ mode: 'proxy', database: shared, storageFixture, completionTimeoutSeconds, createFileFn: await loadProcess() });
    const taker = createApp({ mode: 'proxy', database: shared, storageFixture, completionTimeoutSeconds, createFileFn: await loadProcess() });
    const uploaded: string[] = [];
    for (const app of [holder, taker]) app.fileFn.events.on('file:uploaded', (event) => uploaded.push(event.versionId));
    const staged = await holder.stage('user_a', CLIENT_ID, 'intact bytes');
    const key = (await rawSession(shared, staged.uploadSessionId))!.storageKey;

    // The holder passed its claim check and is inside openUploadStream.
    const release = storageFixture.gate(key);
    const first = staged.complete();
    await flushPromises();
    expect(storageFixture.finalizeCount(key)).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 60));
    const second = await taker.call('POST', `/upload/${staged.uploadSessionId}/complete`, { user: 'user_a' });
    expect(second.status).toBe(200);
    release();
    const resumedResult = await first;

    expect(resumedResult.status).toBe(200);
    expect(resumedResult.json.data).toEqual(second.json.data);
    expect(uploaded).toEqual([second.json.data.versionId]);
    expect(await taker.readBytes(CLIENT_ID, 'user_a')).toBe('intact bytes');
    // The holder's own (truncated) object is deleted; so are the parts.
    expect(storageFixture.objects.has(key)).toBe(false);
    expect(storageFixture.objects.has(`${key}.part1`)).toBe(false);
  });

  /**
   * An authorizer whose `pauseAt`-th canWrite call (1-based) of a non-owner
   * after `arm()` waits for `resume` and then answers `answer`; every other call
   * allows the editor.
   */
  function pausingAuthorizer(pauseAt: number, answer: boolean) {
    let armed = false;
    let calls = 0;
    let paused!: () => void;
    const pausedAt = new Promise<void>((resolve) => { paused = resolve; });
    let resume!: () => void;
    const resumed = new Promise<void>((resolve) => { resume = resolve; });
    const authorizer: Authorizer = {
      async canRead(file, ctx) { return file.ownerId === ctx.principalId || ctx.principalId === 'editor'; },
      async canWrite(file, ctx) {
        if (file.ownerId === ctx.principalId) return true;
        if (armed) calls += 1;
        if (armed && calls === pauseAt) {
          paused();
          await resumed;
          return answer;
        }
        return ctx.principalId === 'editor';
      },
      async canDelete(file, ctx) { return file.ownerId === ctx.principalId; },
    };
    return { authorizer, pausedAt, resume, arm: () => { armed = true; } };
  }

  const editorAuthorizer: Authorizer = {
    async canRead(file, ctx) { return file.ownerId === ctx.principalId || ctx.principalId === 'editor'; },
    async canWrite(file, ctx) { return file.ownerId === ctx.principalId || ctx.principalId === 'editor'; },
    async canDelete(file, ctx) { return file.ownerId === ctx.principalId; },
  };

  /** user_a owns CLIENT_ID; the editor stages a new version of it in the holder process. */
  async function editorSessionOnOwnedFile(holderAuthorizer: Authorizer, holderDb?: (shared: Adapter) => Adapter) {
    const database = createUniqueEnforcingDb({});
    const storageFixture = createStorage('multipart');
    const completionTimeoutSeconds = 0.05;
    const holder = createApp({ mode: 'multipart', database: holderDb ? holderDb(database) : database, storageFixture, authorizer: holderAuthorizer, completionTimeoutSeconds, createFileFn: await loadProcess() });
    const taker = createApp({ mode: 'multipart', database, storageFixture, authorizer: editorAuthorizer, completionTimeoutSeconds, createFileFn: await loadProcess() });
    const created = await taker.stage('user_a', CLIENT_ID, 'original');
    expect((await created.complete()).status).toBe(200);
    const staged = await holder.stage('editor', CLIENT_ID, 'edited');
    return { database, holder, taker, staged };
  }

  it('a holder paused in its commit\'s write check, taken over, never moves the file back from a later version', async () => {
    const pausing = pausingAuthorizer(2, true);
    const { database, taker, staged } = await editorSessionOnOwnedFile(pausing.authorizer);
    pausing.arm();
    const first = staged.complete();
    await pausing.pausedAt;
    await new Promise((resolve) => setTimeout(resolve, 60));
    const second = await taker.call('POST', `/upload/${staged.uploadSessionId}/complete`, { user: 'editor' });
    expect(second.status).toBe(200);
    const later = await taker.stage('user_a', CLIENT_ID, 'later');
    const laterDone = await later.complete();
    expect(laterDone.status).toBe(200);
    pausing.resume();
    const resumedResult = await first;

    expect(resumedResult.status).toBe(200);
    expect(resumedResult.json.data).toEqual(second.json.data);
    expect((await fileRows(database, CLIENT_ID))[0].currentVersionId).toBe(laterDone.json.data.versionId);
    expect(await taker.readBytes(CLIENT_ID, 'user_a')).toBe('later');
  });

  it('a holder paused inside its file write, taken over, moves the file only from the version it read', async () => {
    let holdFilesWrite = false;
    let paused!: () => void;
    const pausedAt = new Promise<void>((resolve) => { paused = resolve; });
    let resume!: () => void;
    const resumed = new Promise<void>((resolve) => { resume = resolve; });
    const { database, taker, staged } = await editorSessionOnOwnedFile(editorAuthorizer, (shared) => ({
      ...shared,
      async update(params: Parameters<Adapter['update']>[0]) {
        if (params.model === 'files' && holdFilesWrite) {
          holdFilesWrite = false;
          paused();
          await resumed;
        }
        return shared.update(params);
      },
    }) as Adapter);
    holdFilesWrite = true;
    const first = staged.complete();
    await pausedAt;
    await new Promise((resolve) => setTimeout(resolve, 60));
    const second = await taker.call('POST', `/upload/${staged.uploadSessionId}/complete`, { user: 'editor' });
    expect(second.status).toBe(200);
    const later = await taker.stage('user_a', CLIENT_ID, 'later');
    const laterDone = await later.complete();
    expect(laterDone.status).toBe(200);
    resume();
    const resumedResult = await first;

    expect(resumedResult.status).toBe(200);
    expect(resumedResult.json.data).toEqual(second.json.data);
    expect((await fileRows(database, CLIENT_ID))[0].currentVersionId).toBe(laterDone.json.data.versionId);
    expect(await taker.readBytes(CLIENT_ID, 'user_a')).toBe('later');
  });

  for (const stage of ['early', 'commit'] as const) {
    it(`a holder that resumes with a stale ${stage} refusal after a takeover completed the session refuses and deletes nothing`, async () => {
      const pausing = pausingAuthorizer(stage === 'early' ? 1 : 2, false);
      const { database, taker, staged } = await editorSessionOnOwnedFile(pausing.authorizer);
      pausing.arm();
      const first = staged.complete();
      await pausing.pausedAt;
      await new Promise((resolve) => setTimeout(resolve, 60));
      const second = await taker.call('POST', `/upload/${staged.uploadSessionId}/complete`, { user: 'editor' });
      expect(second.status).toBe(200);
      pausing.resume();
      const resumedResult = await first;

      expect(resumedResult.status).toBe(200);
      expect(resumedResult.json.data).toEqual(second.json.data);
      expect((await rawSession(database, staged.uploadSessionId))!.status).toBe('completed');
      const retried = await taker.call('POST', `/upload/${staged.uploadSessionId}/complete`, { user: 'editor' });
      expect(retried.status).toBe(200);
      expect(retried.json.data).toEqual(second.json.data);
      expect(await taker.readBytes(CLIENT_ID, 'user_a')).toBe('edited');
    });
  }

  it('proxy: a stitch that fails part-way never commits the object, and the released session completes on retry', async () => {
    const database = memoryAdapter();
    const app = createApp({ mode: 'proxy', database });
    const staged = await app.stage('user_a', CLIENT_ID, 'stitched later');
    const key = (await rawSession(database, staged.uploadSessionId))!.storageKey;
    const download = app.fixture.storage.openDownloadStream!.bind(app.fixture.storage);
    app.fixture.storage.openDownloadStream = async () => {
      throw new Error('part read failed');
    };
    await expect(staged.complete()).rejects.toThrow('part read failed');
    expect(app.fixture.objects.has(key)).toBe(false);
    expect(await rawSession(database, staged.uploadSessionId)).toMatchObject({ status: 'in_progress' });

    app.fixture.storage.openDownloadStream = download;
    const done = await staged.complete();
    expect(done.status).toBe(200);
    expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('stitched later');
  });

  for (const mode of ['multipart', 'proxy'] as const) {
    it(`${mode}: a session whose crashed completer finalized storage but published nothing is taken over and completes from the stored object`, async () => {
      const base = memoryAdapter();
      let crashAtPublishing = true;
      const database = {
        ...base,
        async update(params: Parameters<Adapter['update']>[0]) {
          if ((params.data as { status?: string }).status === 'publishing' && crashAtPublishing) {
            crashAtPublishing = false;
            throw new Error('process crashed');
          }
          return base.update(params);
        },
      } as Adapter;
      const app = createApp({ mode, database });
      const uploaded: string[] = [];
      app.fileFn.events.on('file:uploaded', (event) => uploaded.push(event.versionId));
      const staged = await app.stage('user_a', CLIENT_ID, 'finalized once');
      const key = (await rawSession(database, staged.uploadSessionId))!.storageKey;
      // Storage was finalized before the move to 'publishing'; the completer
      // then died holding its claim. Multipart: the upload is consumed. Proxy: the
      // parts stay until the session is completed (the failed call deleted the
      // object it stitched), so the call taking over stitches again.
      await expect(staged.complete()).rejects.toThrow('process crashed');
      if (mode === 'multipart') {
        expect(app.fixture.uploads.size).toBe(0);
      } else {
        expect(app.fixture.objects.has(`${key}.part1`)).toBe(true);
      }
      await setSession(database, staged.uploadSessionId, {
        status: 'completing',
        completionClaim: `${new Date(Date.now() - 901_000).toISOString()} crashed`,
      });

      const done = await staged.complete();
      expect(done.status).toBe(200);
      expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('finalized once');
      expect(uploaded).toEqual([done.json.data.versionId]);
      expect((await rawSession(database, staged.uploadSessionId))!.status).toBe('completed');
      expect(app.fixture.objects.has(`${key}.part1`)).toBe(false);
    });
  }

  it('a stale claim whose takeover the quota refuses is ended, so the owner can abort the session', async () => {
    const database = memoryAdapter();
    let allowed = true;
    const quota: QuotaProvider = {
      async checkQuota() { return { allowed, current: 10, limit: 10 }; },
      async recordUsage() {},
    };
    const app = createApp({ mode: 'multipart', database, quota });
    const staged = await app.stage('user_a', CLIENT_ID, 'over quota');
    await setSession(database, staged.uploadSessionId, {
      status: 'completing',
      completionClaim: `${new Date(Date.now() - 901_000).toISOString()} crashed`,
    });
    allowed = false;

    const refused = await staged.complete();
    expect(refused.status).toBe(402);
    expect(refused.json.error.code).toBe('FILEFN_QUOTA_EXCEEDED');
    expect((await rawSession(database, staged.uploadSessionId))!.status).toBe('in_progress');
    const abort = await app.call('POST', `/upload/${staged.uploadSessionId}/abort`, { user: 'user_a', token: staged.token });
    expect(abort.status).toBe(200);
    expect((await rawSession(database, staged.uploadSessionId))!.status).toBe('aborted');
  });

  it('a takeover of a stale session that fails before publishing releases it, so the owner can abort it', async () => {
    const database = memoryAdapter();
    const app = createApp({ mode: 'multipart', database });
    const staged = await app.stage('user_a', CLIENT_ID, 'never published');
    await setSession(database, staged.uploadSessionId, {
      status: 'completing',
      completionClaim: `${new Date(Date.now() - 901_000).toISOString()} crashed`,
    });
    app.fixture.storage.completeMultipartUpload = async () => {
      throw new Error('storage unavailable');
    };
    await expect(staged.complete()).rejects.toThrow('storage unavailable');
    expect(await rawSession(database, staged.uploadSessionId)).toMatchObject({ status: 'in_progress' });

    const abort = await app.call('POST', `/upload/${staged.uploadSessionId}/abort`, { user: 'user_a', token: staged.token });
    expect(abort.status).toBe(200);
    expect((await rawSession(database, staged.uploadSessionId))!.status).toBe('aborted');
  });

  it('a completion that sees the published version of a sibling call, which then completes the session, returns the recorded result', async () => {
    // Process one publishes the version and pauses before marking the session
    // completed. Process two sees the published version; process one then
    // completes the session, deleting its parts, before process two goes on.
    const shared = createUniqueEnforcingDb({});
    let holdCompletedWrite = true;
    let paused!: () => void;
    const holderPaused = new Promise<void>((resolve) => { paused = resolve; });
    let proceed!: () => void;
    const holderProceeds = new Promise<void>((resolve) => { proceed = resolve; });
    const holderDb = {
      ...shared,
      async update(params: Parameters<Adapter['update']>[0]) {
        if (params.model === 'uploadSessions' && (params.data as { status?: string }).status === 'completed' && holdCompletedWrite) {
          holdCompletedWrite = false;
          paused();
          await holderProceeds;
        }
        return shared.update(params);
      },
    } as Adapter;
    let holderDone: Promise<unknown> | undefined;
    let releaseOnPublishedVersion = true;
    const siblingDb = {
      ...shared,
      async findOne(params: Parameters<Adapter['findOne']>[0]) {
        const result = await shared.findOne(params);
        if (params.model === 'fileVersions' && result && releaseOnPublishedVersion) {
          releaseOnPublishedVersion = false;
          proceed();
          await holderDone;
        }
        return result;
      },
    } as Adapter;
    const storageFixture = createStorage('multipart');
    const holder = createApp({ mode: 'multipart', database: holderDb, storageFixture, createFileFn: await loadProcess() });
    const sibling = createApp({ mode: 'multipart', database: siblingDb, storageFixture, createFileFn: await loadProcess() });
    const uploaded: string[] = [];
    for (const app of [holder, sibling]) app.fileFn.events.on('file:uploaded', (event) => uploaded.push(event.versionId));
    const staged = await holder.stage('user_a', CLIENT_ID, 'completed by one');
    const key = (await rawSession(shared, staged.uploadSessionId))!.storageKey;

    holderDone = staged.complete();
    await holderPaused;
    const second = await sibling.call('POST', `/upload/${staged.uploadSessionId}/complete`, { user: 'user_a' });
    const first = (await holderDone) as Awaited<ReturnType<typeof staged.complete>>;

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.json.data).toEqual(first.json.data);
    expect(uploaded).toEqual([first.json.data.versionId]);
    expect(storageFixture.finalizeCount(key)).toBe(1);
  });

  it('a completion that fails before publishing releases its claim, so a retry completes at once', async () => {
    const database = memoryAdapter();
    const app = createApp({ mode: 'multipart', database });
    const staged = await app.stage('user_a', CLIENT_ID, 'retried');
    const finalize = app.fixture.storage.completeMultipartUpload!.bind(app.fixture.storage);
    app.fixture.storage.completeMultipartUpload = async () => {
      throw new Error('storage unavailable');
    };
    await expect(staged.complete()).rejects.toThrow('storage unavailable');
    expect(await rawSession(database, staged.uploadSessionId)).toMatchObject({ status: 'in_progress' });

    app.fixture.storage.completeMultipartUpload = finalize;
    const done = await within(staged.complete(), 1_000);
    expect(done.status).toBe(200);
    expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('retried');
  });

  /** An app whose next version insert fails once, after the files write landed. */
  function failingVersionInsert(mode: Mode) {
    const base = memoryAdapter();
    let failNext = false;
    const database = {
      ...base,
      async create(params: Parameters<Adapter['create']>[0]) {
        if (params.model === 'fileVersions' && failNext) {
          failNext = false;
          throw new Error('version insert failed');
        }
        return base.create(params);
      },
    } as Adapter;
    const app = createApp({ mode, database });
    const uploaded: string[] = [];
    app.fileFn.events.on('file:uploaded', (event) => uploaded.push(event.versionId));
    return { database, app, uploaded, failNextVersionInsert: () => { failNext = true; } };
  }

  for (const mode of ['multipart', 'proxy'] as const) {
    for (const replace of [false, true]) {
      it(`${mode}: a ${replace ? 'replacement' : 'new file'} whose version insert fails stays publishing, so an abort gets 409 and a retry publishes the same version once`, async () => {
        const { database, app, uploaded, failNextVersionInsert } = failingVersionInsert(mode);
        if (replace) expect((await (await app.stage('user_a', CLIENT_ID, 'original')).complete()).status).toBe(200);
        const staged = await app.stage('user_a', CLIENT_ID, 'replacement');
        const versionId = ((await rawSession(database, staged.uploadSessionId)) as unknown as { completionVersionId: string }).completionVersionId;
        failNextVersionInsert();
        await expect(staged.complete()).rejects.toThrow('version insert failed');
        // A new file is created first; a replacement moves the file only after
        // its version row exists, so the file keeps its readable version.
        const pointer = (await fileRows(database, CLIENT_ID))[0].currentVersionId;
        if (replace) {
          expect(pointer).not.toBe(versionId);
          expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('original');
        } else {
          expect(pointer).toBe(versionId);
        }
        expect((await rawSession(database, staged.uploadSessionId))!.status).toBe('publishing');

        const abort = await app.call('POST', `/upload/${staged.uploadSessionId}/abort`, { user: 'user_a', token: staged.token });
        expect(abort.status).toBe(409);
        expect(abort.json.error.code).toBe('FILEFN_UPLOAD_COMPLETION_IN_PROGRESS');
        expect((await rawSession(database, staged.uploadSessionId))!.status).toBe('publishing');

        // Any completion call finishes the recorded publication at once.
        const done = await within(staged.complete(), 1_000);
        expect(done.status).toBe(200);
        expect(done.json.data).toEqual({ uploadSessionId: staged.uploadSessionId, fileId: CLIENT_ID, versionId });
        expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('replacement');
        expect(uploaded).toHaveLength(replace ? 2 : 1);
        expect(uploaded.at(-1)).toBe(versionId);
        expect((await rawSession(database, staged.uploadSessionId))!.status).toBe('completed');
      });
    }
  }

  const refusingQuota: QuotaProvider = {
    async checkQuota() { return { allowed: false, current: 10, limit: 10 }; },
    async recordUsage() {},
  };

  /**
   * Process one (the holder) stalls at `stallAt` past the completion timeout;
   * process two, refused by its quota, then completes the session and the
   * owner aborts it; then the holder resumes.
   */
  async function stalledHolderThenRefusedTakerAndAbort(kind: 'create' | 'replace', stallAt: 'files-write' | 'publishing-write') {
    const shared = createUniqueEnforcingDb({});
    let armed = false;
    let stalled!: () => void;
    const holderStalled = new Promise<void>((resolve) => { stalled = resolve; });
    let resume!: () => void;
    const holderResumes = new Promise<void>((resolve) => { resume = resolve; });
    const stall = async (hit: boolean) => {
      if (armed && hit) {
        armed = false;
        stalled();
        await holderResumes;
      }
    };
    const filesWrite = (model: string) => stallAt === 'files-write' && model === 'files';
    const holderDb = {
      ...shared,
      async create(params: Parameters<Adapter['create']>[0]) { await stall(filesWrite(params.model)); return shared.create(params); },
      async updateMany(params: Parameters<Adapter['updateMany']>[0]) { await stall(filesWrite(params.model)); return shared.updateMany(params); },
      async update(params: Parameters<Adapter['update']>[0]) {
        await stall(filesWrite(params.model) || (stallAt === 'publishing-write' && (params.data as { status?: string }).status === 'publishing'));
        return shared.update(params);
      },
    } as Adapter;
    const storageFixture = createStorage('multipart');
    const completionTimeoutSeconds = 0.05;
    const holder = createApp({ mode: 'multipart', database: holderDb, storageFixture, completionTimeoutSeconds, createFileFn: await loadProcess() });
    const taker = createApp({ mode: 'multipart', database: shared, storageFixture, completionTimeoutSeconds, quota: refusingQuota, createFileFn: await loadProcess() });
    const uploaded: string[] = [];
    for (const app of [holder, taker]) app.fileFn.events.on('file:uploaded', (event) => uploaded.push(event.versionId));
    if (kind === 'replace') expect((await (await holder.stage('user_a', CLIENT_ID, 'original')).complete()).status).toBe(200);
    uploaded.length = 0;
    const staged = await holder.stage('user_a', CLIENT_ID, 'replacement');
    armed = true;
    const holderDone = staged.complete();
    await holderStalled;
    await new Promise((resolve) => setTimeout(resolve, 60));
    const takerResult = await taker.call('POST', `/upload/${staged.uploadSessionId}/complete`, { user: 'user_a' });
    const abort = await taker.call('POST', `/upload/${staged.uploadSessionId}/abort`, { user: 'user_a' });
    resume();
    const holderResult = await holderDone;
    const versions = (await versionRows(shared, CLIENT_ID)).map((version) => version.versionId);
    const files = await fileRows(shared, CLIENT_ID);
    for (const file of files) expect(versions).toContain(file.currentVersionId);
    return { shared, holder, staged, takerResult, abort, holderResult, versions, files, uploaded };
  }

  for (const kind of ['create', 'replace'] as const) {
    it(`${kind}: a holder stalled inside its files write is finished by a quota-refused taker, so the abort gets 409 and no file points at a missing version`, async () => {
      const run = await stalledHolderThenRefusedTakerAndAbort(kind, 'files-write');
      expect(run.takerResult.status).toBe(200);
      expect(run.abort.status).toBe(409);
      expect(run.holderResult.status).toBe(200);
      expect(run.holderResult.json.data).toEqual(run.takerResult.json.data);
      expect(run.files[0].currentVersionId).toBe(run.takerResult.json.data.versionId);
      expect(run.versions).toHaveLength(kind === 'replace' ? 2 : 1);
      expect(run.uploaded).toEqual([run.takerResult.json.data.versionId]);
      expect(await run.holder.readBytes(CLIENT_ID, 'user_a')).toBe('replacement');
      expect((await rawSession(run.shared, run.staged.uploadSessionId))!.status).toBe('completed');
    });

    it(`${kind}: a holder stalled before its move to publishing, ended by a quota-refused taker and aborted, writes nothing when it resumes`, async () => {
      const run = await stalledHolderThenRefusedTakerAndAbort(kind, 'publishing-write');
      expect(run.takerResult.status).toBe(402);
      expect(run.abort.status).toBe(200);
      expect(run.holderResult.status).toBe(410);
      expect(run.versions).toHaveLength(kind === 'replace' ? 1 : 0);
      expect(run.files).toHaveLength(kind === 'replace' ? 1 : 0);
      if (kind === 'replace') expect(await run.holder.readBytes(CLIENT_ID, 'user_a')).toBe('original');
      expect(run.uploaded).toEqual([]);
      expect((await rawSession(run.shared, run.staged.uploadSessionId))!.status).toBe('aborted');
    });
  }

  it('a session from before init allocated its version, whose completion failed after publishing, completes the same version on retry', async () => {
    const { database, app, uploaded, failNextVersionInsert } = failingVersionInsert('multipart');
    const staged = await app.stage('user_a', CLIENT_ID, 'legacy bytes');
    await setSession(database, staged.uploadSessionId, { completionVersionId: null });
    failNextVersionInsert();
    await expect(staged.complete()).rejects.toThrow('version insert failed');
    const published = (await fileRows(database, CLIENT_ID))[0].currentVersionId;

    const done = await staged.complete();
    expect(done.status).toBe(200);
    expect(done.json.data).toEqual({ uploadSessionId: staged.uploadSessionId, fileId: CLIENT_ID, versionId: published });
    expect((await versionRows(database, CLIENT_ID)).map((version) => version.versionId)).toEqual([published]);
    expect(uploaded).toEqual([published]);
    expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('legacy bytes');
  });

  it('a publishing session past its expiry is finished by a completion call, or by the expiry sweep when no call comes', async () => {
    for (const finisher of ['completion', 'sweep'] as const) {
      const { database, app, uploaded, failNextVersionInsert } = failingVersionInsert('proxy');
      const staged = await app.stage('user_a', CLIENT_ID, 'kept past expiry');
      const versionId = ((await rawSession(database, staged.uploadSessionId)) as unknown as { completionVersionId: string }).completionVersionId;
      failNextVersionInsert();
      await expect(staged.complete()).rejects.toThrow('version insert failed');
      await setSession(database, staged.uploadSessionId, { expiresAt: new Date(Date.now() - 1000).toISOString() });

      if (finisher === 'completion') {
        const done = await staged.complete();
        expect(done.status).toBe(200);
      }
      const swept = await app.fileFn.services.uploads.cleanupExpiredSessions();
      expect(swept.deletedSessions).toBe(0);
      expect((await rawSession(database, staged.uploadSessionId))!.status).toBe('completed');
      expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('kept past expiry');
      expect(uploaded).toEqual([versionId]);
      expect((await staged.complete()).json.data).toEqual({ uploadSessionId: staged.uploadSessionId, fileId: CLIENT_ID, versionId });
      expect((await app.call('DELETE', `/${CLIENT_ID}`, { user: 'user_a' })).status).toBe(200);
    }
  });

  it('deleting a file while a session of it is publishing gets 409 and keeps the file; the delete succeeds once it completes', async () => {
    const { database, app, failNextVersionInsert } = failingVersionInsert('proxy');
    expect((await (await app.stage('user_a', CLIENT_ID, 'original')).complete()).status).toBe(200);
    const staged = await app.stage('user_a', CLIENT_ID, 'replacement');
    failNextVersionInsert();
    await expect(staged.complete()).rejects.toThrow('version insert failed');

    const refused = await app.call('DELETE', `/${CLIENT_ID}`, { user: 'user_a' });
    expect(refused.status).toBe(409);
    expect(refused.json.error.code).toBe('FILEFN_UPLOAD_COMPLETION_IN_PROGRESS');
    expect((await rawSession(database, staged.uploadSessionId))!.status).toBe('publishing');
    expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('original');

    expect((await staged.complete()).status).toBe(200);
    expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('replacement');
    expect((await app.call('DELETE', `/${CLIENT_ID}`, { user: 'user_a' })).status).toBe(200);
  });

  for (const failure of ['part-rows', 'part-object'] as const) {
    it(`a ${failure} cleanup failure after completion still records usage and emits once, and the sweep finishes the cleanup`, async () => {
      const base = memoryAdapter();
      let failPartRows = failure === 'part-rows';
      const database = {
        ...base,
        async deleteMany(params: Parameters<Adapter['deleteMany']>[0]) {
          if (params.model === 'uploadParts' && failPartRows) {
            failPartRows = false;
            throw new Error('part rows delete failed');
          }
          return base.deleteMany(params);
        },
      } as Adapter;
      const usage: number[] = [];
      const quota: QuotaProvider = {
        async checkQuota() { return { allowed: true, current: 0, limit: 100 }; },
        async recordUsage(input) { usage.push(input.bytes); },
      };
      const app = createApp({ mode: 'proxy', database, quota });
      const uploaded: string[] = [];
      app.fileFn.events.on('file:uploaded', (event) => uploaded.push(event.versionId));
      const staged = await app.stage('user_a', CLIENT_ID, 'cleaned later');
      const key = (await rawSession(database, staged.uploadSessionId))!.storageKey;
      if (failure === 'part-object') app.fixture.deleteFailures.set(`${key}.part1`, 1);

      const done = await staged.complete();
      expect(done.status).toBe(200);
      expect(uploaded).toEqual([done.json.data.versionId]);
      expect(usage).toEqual(['cleaned later'.length]);
      const parts = () => database.findMany({ model: 'uploadParts', where: [{ field: 'uploadSessionId', operator: 'eq', value: staged.uploadSessionId }], namespace: 'filefn' });
      expect(await parts()).toHaveLength(1);
      expect(app.fixture.objects.has(`${key}.part1`)).toBe(failure === 'part-object');

      await app.fileFn.services.uploads.cleanupExpiredSessions();
      expect(await parts()).toHaveLength(0);
      expect(app.fixture.objects.has(`${key}.part1`)).toBe(false);
      expect(uploaded).toHaveLength(1);
      expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('cleaned later');
    });
  }

  it('proxy: a retry in the holder\'s own process takes over a completion stalled past the timeout', async () => {
    const database = memoryAdapter();
    const app = createApp({ mode: 'proxy', database, completionTimeoutSeconds: 1 });
    const staged = await app.stage('user_a', CLIENT_ID, 'taken over in process');
    const key = (await rawSession(database, staged.uploadSessionId))!.storageKey;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const release = app.fixture.gate(key);
    const stalled = staged.complete();
    await vi.advanceTimersByTimeAsync(10);
    expect((await rawSession(database, staged.uploadSessionId))!.status).toBe('completing');

    const retry = staged.complete();
    await vi.advanceTimersByTimeAsync(SERIALIZED_WAIT_TIMEOUT_MS + 1_000);
    const done = await retry;
    expect(done.status).toBe(200);
    vi.useRealTimers();
    release();
    const resumed = await stalled;
    expect(resumed.status).toBe(200);
    expect(resumed.json.data).toEqual(done.json.data);
    expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('taken over in process');
  });

  for (const next of ['abort', 'complete'] as const) {
    it(`proxy: the object a crashed retake stitched survives a quota-refused end of its claim, and ${next === 'abort' ? 'an abort' : 'the completion'} deletes it`, async () => {
      const database = memoryAdapter();
      let allowed = true;
      const quota: QuotaProvider = {
        async checkQuota() { return { allowed, current: 10, limit: 10 }; },
        async recordUsage() {},
      };
      const app = createApp({ mode: 'proxy', database, quota });
      const staged = await app.stage('user_a', CLIENT_ID, 'retaken');
      const key = (await rawSession(database, staged.uploadSessionId))!.storageKey;
      // A retake that stitched its own object and crashed.
      app.fixture.objects.set(`${key}.cabc123`, Buffer.from('retaken'));
      await setSession(database, staged.uploadSessionId, {
        status: 'completing',
        completionClaim: `${new Date(Date.now() - 901_000).toISOString()} abc123 retake`,
      });
      allowed = false;
      expect((await staged.complete()).status).toBe(402);
      expect((await rawSession(database, staged.uploadSessionId))!.status).toBe('in_progress');

      if (next === 'abort') {
        expect((await app.call('POST', `/upload/${staged.uploadSessionId}/abort`, { user: 'user_a', token: staged.token })).status).toBe(200);
      } else {
        allowed = true;
        expect((await staged.complete()).status).toBe(200);
        expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('retaken');
      }
      expect(app.fixture.objects.has(`${key}.cabc123`)).toBe(false);
    });
  }

  /** A gate a hooked adapter call waits at, once armed. */
  function stallGate() {
    let armed = false;
    let stalled!: () => void;
    const reached = new Promise<void>((resolve) => { stalled = resolve; });
    let resume!: () => void;
    const resumed = new Promise<void>((resolve) => { resume = resolve; });
    return {
      reached,
      resume,
      arm: () => { armed = true; },
      async at(hit: boolean) {
        if (!armed || !hit) return;
        armed = false;
        stalled();
        await resumed;
      },
    };
  }

  for (const kind of ['create', 'replace'] as const) {
    it(`${kind}: a call finishing a publication that resumes after a sibling completed it and the file was deleted leaves the file deleted`, async () => {
      const shared = createUniqueEnforcingDb({});
      const gate = stallGate();
      // create: the holder stalls at its files insert; replace: at its version insert.
      const stalledModel = kind === 'create' ? 'files' : 'fileVersions';
      const holderDb = {
        ...shared,
        async create(params: Parameters<Adapter['create']>[0]) {
          await gate.at(params.model === stalledModel);
          return shared.create(params);
        },
      } as Adapter;
      const storageFixture = createStorage('multipart');
      const holder = createApp({ mode: 'multipart', database: holderDb, storageFixture, createFileFn: await loadProcess() });
      const sibling = createApp({ mode: 'multipart', database: shared, storageFixture, createFileFn: await loadProcess() });
      if (kind === 'replace') expect((await (await sibling.stage('user_a', CLIENT_ID, 'original')).complete()).status).toBe(200);
      const staged = await holder.stage('user_a', CLIENT_ID, 'replacement');
      gate.arm();
      const holderDone = staged.complete();
      await gate.reached;
      expect((await rawSession(shared, staged.uploadSessionId))!.status).toBe('publishing');

      const finished = await sibling.call('POST', `/upload/${staged.uploadSessionId}/complete`, { user: 'user_a' });
      expect(finished.status).toBe(200);
      expect((await sibling.call('DELETE', `/${CLIENT_ID}`, { user: 'user_a' })).status).toBe(200);
      gate.resume();
      const resumed = await holderDone;

      expect(resumed.status).toBe(200);
      expect(resumed.json.data).toEqual(finished.json.data);
      expect(await fileRows(shared, CLIENT_ID)).toHaveLength(0);
      expect(await versionRows(shared, CLIENT_ID)).toHaveLength(0);
    });
  }

  it('deleting a file whose open session a completion claims after the delete read it gets 409 and leaves the session and its parts', async () => {
    const base = memoryAdapter();
    let claimAfterRead: string | undefined;
    const database = {
      ...base,
      async findMany(params: Parameters<Adapter['findMany']>[0]) {
        const result = await base.findMany(params);
        const sessionId = claimAfterRead;
        if (params.model === 'uploadSessions' && sessionId) {
          claimAfterRead = undefined;
          await setSession(base, sessionId, { status: 'completing', completionClaim: `${new Date().toISOString()} other` });
        }
        return result;
      },
    } as Adapter;
    const app = createApp({ mode: 'proxy', database });
    expect((await (await app.stage('user_a', CLIENT_ID, 'original')).complete()).status).toBe(200);
    const staged = await app.stage('user_a', CLIENT_ID, 'claimed meanwhile');
    const key = (await rawSession(database, staged.uploadSessionId))!.storageKey;
    claimAfterRead = staged.uploadSessionId;

    const refused = await app.call('DELETE', `/${CLIENT_ID}`, { user: 'user_a' });
    expect(refused.status).toBe(409);
    expect(refused.json.error.code).toBe('FILEFN_UPLOAD_COMPLETION_IN_PROGRESS');
    expect((await rawSession(database, staged.uploadSessionId))!.status).toBe('completing');
    expect(app.fixture.objects.has(`${key}.part1`)).toBe(true);
    expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('original');
  });

  it('a failed read right after the session is completed never skips usage or file:uploaded', async () => {
    const base = memoryAdapter();
    let completed = false;
    let failNextVersionRead = true;
    const database = {
      ...base,
      async update(params: Parameters<Adapter['update']>[0]) {
        const result = await base.update(params);
        if (params.model === 'uploadSessions' && (params.data as { status?: string }).status === 'completed') completed = true;
        return result;
      },
      async findOne(params: Parameters<Adapter['findOne']>[0]) {
        if (completed && failNextVersionRead && params.model === 'fileVersions') {
          failNextVersionRead = false;
          throw new Error('version read failed');
        }
        return base.findOne(params);
      },
    } as Adapter;
    const usage: number[] = [];
    const quota: QuotaProvider = {
      async checkQuota() { return { allowed: true, current: 0, limit: 100 }; },
      async recordUsage(input) { usage.push(input.bytes); },
    };
    const app = createApp({ mode: 'multipart', database, quota });
    const uploaded: string[] = [];
    app.fileFn.events.on('file:uploaded', (event) => uploaded.push(event.versionId));
    const staged = await app.stage('user_a', CLIENT_ID, 'effects once');
    const done = await staged.complete();
    expect(done.status).toBe(200);
    expect(uploaded).toEqual([done.json.data.versionId]);
    expect(usage).toEqual(['effects once'.length]);
  });

  it('proxy: a retake object of a publication refused for another principal\'s new file is kept until the sweep deletes it', async () => {
    const shared = createUniqueEnforcingDb({});
    const gate = stallGate();
    const holderDb = {
      ...shared,
      async create(params: Parameters<Adapter['create']>[0]) {
        await gate.at(params.model === 'files');
        return shared.create(params);
      },
    } as Adapter;
    const storageFixture = createStorage('proxy');
    const holder = createApp({ mode: 'proxy', database: holderDb, storageFixture, createFileFn: await loadProcess() });
    const rival = createApp({ mode: 'proxy', database: shared, storageFixture, createFileFn: await loadProcess() });
    const staged = await holder.stage('user_a', CLIENT_ID, 'refused bytes');
    const key = (await rawSession(shared, staged.uploadSessionId))!.storageKey;
    // Claimed and released before, so this completion is a retake with an object of its own.
    await setSession(shared, staged.uploadSessionId, { completionClaim: `${new Date(Date.now() - 901_000).toISOString()} n0 retake` });
    gate.arm();
    const holderDone = staged.complete();
    await gate.reached;
    const retakeKey = [...storageFixture.objects.keys()].find((k) => k.startsWith(`${key}.c`))!;
    expect(retakeKey).toBeDefined();

    expect((await (await rival.stage('user_b', CLIENT_ID, 'rival bytes')).complete()).status).toBe(200);
    storageFixture.deleteFailures.set(retakeKey, 1);
    gate.resume();
    const refused = await holderDone;
    expect(refused.status).toBe(403);
    expect((await rawSession(shared, staged.uploadSessionId))!.status).toBe('refused');
    expect(storageFixture.objects.has(retakeKey)).toBe(true);

    // Expired but refused just now: a write started before the refusal may still land, so its record stays.
    await setSession(shared, staged.uploadSessionId, { expiresAt: new Date(Date.now() - 1000).toISOString() });
    await holder.fileFn.services.uploads.cleanupExpiredSessions();
    expect((await rawSession(shared, staged.uploadSessionId))!.status).toBe('refused');
    // Expired, and refused longer than the completion timeout ago.
    await setSession(shared, staged.uploadSessionId, { expiresAt: new Date(Date.now() - 1000).toISOString(), completionClaim: await agedClaim(shared, staged.uploadSessionId) });
    await holder.fileFn.services.uploads.cleanupExpiredSessions();
    expect(storageFixture.objects.has(retakeKey)).toBe(false);
    // The refused publication's record stays for good.
    expect((await rawSession(shared, staged.uploadSessionId))!.status).toBe('refused');
    expect(await rival.readBytes(CLIENT_ID, 'user_b')).toBe('rival bytes');
  });

  for (const next of ['abort', 'complete'] as const) {
    it(`proxy: the objects of two consecutive crashed retakes stay known, and ${next === 'abort' ? 'an abort' : 'the completion'} deletes both`, async () => {
      const database = memoryAdapter();
      let allowed = true;
      const quota: QuotaProvider = {
        async checkQuota() { return { allowed, current: 10, limit: 10 }; },
        async recordUsage() {},
      };
      const app = createApp({ mode: 'proxy', database, quota });
      const staged = await app.stage('user_a', CLIENT_ID, 'retaken twice');
      const key = (await rawSession(database, staged.uploadSessionId))!.storageKey;
      // Retake nA stitched and crashed; retake nB took it over, stitched and crashed.
      app.fixture.objects.set(`${key}.cnA`, Buffer.from('retaken twice'));
      app.fixture.objects.set(`${key}.cnB`, Buffer.from('retaken twice'));
      await setSession(database, staged.uploadSessionId, {
        status: 'completing',
        completionClaim: `${new Date(Date.now() - 901_000).toISOString()} nB retake nA`,
      });

      if (next === 'abort') {
        allowed = false;
        expect((await staged.complete()).status).toBe(402);
        expect((await app.call('POST', `/upload/${staged.uploadSessionId}/abort`, { user: 'user_a', token: staged.token })).status).toBe(200);
      } else {
        expect((await staged.complete()).status).toBe(200);
        expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('retaken twice');
      }
      expect(app.fixture.objects.has(`${key}.cnA`)).toBe(false);
      expect(app.fixture.objects.has(`${key}.cnB`)).toBe(false);
    });
  }

  for (const swept of [false, true]) it(`a refused publication's insert that resumes after the rival file was deleted${swept ? ' and the refused session swept' : ''} leaves no file or version`, async () => {
    const shared = createUniqueEnforcingDb({});
    const gate = stallGate();
    const holderDb = {
      ...shared,
      async create(params: Parameters<Adapter['create']>[0]) {
        await gate.at(params.model === 'files');
        return shared.create(params);
      },
    } as Adapter;
    const storageFixture = createStorage('multipart');
    const holder = createApp({ mode: 'multipart', database: holderDb, storageFixture, createFileFn: await loadProcess() });
    const other = createApp({ mode: 'multipart', database: shared, storageFixture, createFileFn: await loadProcess() });
    const staged = await holder.stage('user_a', CLIENT_ID, 'refused bytes');
    gate.arm();
    const holderDone = staged.complete();
    await gate.reached;

    expect((await (await other.stage('user_b', CLIENT_ID, 'rival bytes')).complete()).status).toBe(200);
    const refused = await other.call('POST', `/upload/${staged.uploadSessionId}/complete`, { user: 'user_a' });
    expect(refused.status).toBe(403);
    if (swept) {
      await setSession(shared, staged.uploadSessionId, { expiresAt: new Date(Date.now() - 1000).toISOString(), completionClaim: await agedClaim(shared, staged.uploadSessionId) });
      await other.fileFn.services.uploads.cleanupExpiredSessions();
      expect((await rawSession(shared, staged.uploadSessionId))!.status).toBe('refused');
    }
    expect((await other.call('DELETE', `/${CLIENT_ID}`, { user: 'user_b' })).status).toBe(200);
    gate.resume();
    const resumed = await holderDone;

    expect(resumed.status).toBe(410);
    expect(await fileRows(shared, CLIENT_ID)).toHaveLength(0);
    expect(await versionRows(shared, CLIENT_ID)).toHaveLength(0);
  });


  it('a file delete during which a publishing session finishes deletes its version\'s object and releases its bytes too', async () => {
    const base = memoryAdapter();
    let failNextVersionInsert = false;
    let finishDuringDelete: (() => Promise<unknown>) | undefined;
    const database = {
      ...base,
      async create(params: Parameters<Adapter['create']>[0]) {
        if (params.model === 'fileVersions' && failNextVersionInsert) {
          failNextVersionInsert = false;
          throw new Error('version insert failed');
        }
        return base.create(params);
      },
      async findMany(params: Parameters<Adapter['findMany']>[0]) {
        const finish = finishDuringDelete;
        if (params.model === 'uploadSessions' && finish) {
          finishDuringDelete = undefined;
          await finish();
        }
        return base.findMany(params);
      },
    } as Adapter;
    const usage: number[] = [];
    const quota: QuotaProvider = {
      async checkQuota() { return { allowed: true, current: 0, limit: 100 }; },
      async recordUsage(input) { usage.push(input.bytes); },
    };
    const app = createApp({ mode: 'proxy', database, quota });
    expect((await (await app.stage('user_a', CLIENT_ID, 'original')).complete()).status).toBe(200);
    const staged = await app.stage('user_a', CLIENT_ID, 'replacement');
    failNextVersionInsert = true;
    await expect(staged.complete()).rejects.toThrow('version insert failed');
    const key = (await rawSession(database, staged.uploadSessionId))!.storageKey;
    // The publication finishes as the delete reads the file's sessions.
    finishDuringDelete = async () => expect((await staged.complete()).status).toBe(200);

    expect((await app.call('DELETE', `/${CLIENT_ID}`, { user: 'user_a' })).status).toBe(200);
    expect(app.fixture.objects.has(key)).toBe(false);
    expect(usage.reduce((sum, bytes) => sum + bytes, 0)).toBe(0);
    expect(await versionRows(database, CLIENT_ID)).toHaveLength(0);
  });

  describe('final publication reset (PR #362 round 2)', () => {
    /** A unique-enforcing db whose next files or fileVersions insert can be failed once. */
    function failableDb() {
      const shared = createUniqueEnforcingDb({});
      let failure: { model: string; error?: Error } | undefined;
      const database = {
        ...shared,
        async create(params: Parameters<Adapter['create']>[0]) {
          if (failure?.model === params.model) {
            const error = failure.error ?? new Error(`${params.model} insert failed`);
            failure = undefined;
            throw error;
          }
          return shared.create(params);
        },
      } as Adapter;
      return { shared, database, failNext: (model: string, error?: Error) => { failure = { model, error }; } };
    }
    const currentOf = async (db: Adapter) => (await fileRows(db, CLIENT_ID))[0]?.currentVersionId;
    const sessionVersion = async (db: Adapter, id: string) => ((await rawSession(db, id)) as unknown as { completionVersionId: string }).completionVersionId;
    const versionIds = async (db: Adapter) => (await versionRows(db, CLIENT_ID)).map((row) => row.versionId);

    // publication-rolls-back-later-version
    it('a crashed new-file publication retried after a later replacement keeps the later version current and joins the history', async () => {
      const { database, failNext } = failableDb();
      const app = createApp({ mode: 'multipart', database });
      const first = await app.stage('user_a', CLIENT_ID, 'first');
      const v1 = await sessionVersion(database, first.uploadSessionId);
      failNext('fileVersions');
      await expect(first.complete()).rejects.toThrow('fileVersions insert failed');
      expect(await currentOf(database)).toBe(v1);
      const second = await app.stage('user_a', CLIENT_ID, 'second');
      const done2 = await second.complete();
      expect(done2.status).toBe(200);
      const v2 = done2.json.data.versionId;

      const retry = await first.complete();
      expect(retry.status).toBe(200);
      expect(retry.json.data.versionId).toBe(v1);
      expect(await currentOf(database)).toBe(v2);
      expect((await versionIds(database)).sort()).toEqual([v1, v2].sort());
      expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('second');
      expect((await rawSession(database, first.uploadSessionId))!.status).toBe('completed');
    });

    // publication-base-rewrite-claim-collision (pullfrog PRRT_kwDOP-e7KM64iNpl)
    it('overlapping base rewrites within one millisecond never move the file off a later writer\'s version', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date('2026-11-17T12:00:00.000Z'));
        const { shared, database, failNext } = failableDb();
        const storageFixture = createStorage('multipart');
        const p0 = createApp({ mode: 'multipart', database, storageFixture, createFileFn: await loadProcess() });
        const bFilesRead = stallGate();
        const bAfterRewrite = stallGate();
        const aAfterRewrite = stallGate();
        const isBaseRewrite = (p: Parameters<Adapter['update']>[0]) =>
          p.model === 'uploadSessions' && !!(p.data as { completionPublication?: unknown }).completionPublication && (p.data as { status?: unknown }).status === undefined;
        // Each pauses after its rewrite attempt, whether it applied or not.
        const dbA = { ...shared, async update(p: Parameters<Adapter['update']>[0]) { try { return await shared.update(p); } finally { await aAfterRewrite.at(isBaseRewrite(p)); } } } as Adapter;
        const dbB = {
          ...shared,
          async findOne(p: Parameters<Adapter['findOne']>[0]) { await bFilesRead.at(p.model === 'files'); return shared.findOne(p); },
          async update(p: Parameters<Adapter['update']>[0]) { try { return await shared.update(p); } finally { await bAfterRewrite.at(isBaseRewrite(p)); } },
        } as Adapter;
        const pA = createApp({ mode: 'multipart', database: dbA, storageFixture, createFileFn: await loadProcess() });
        const pB = createApp({ mode: 'multipart', database: dbB, storageFixture, createFileFn: await loadProcess() });

        const original = await p0.stage('user_a', CLIENT_ID, 'original-old');
        const v0 = await sessionVersion(shared, original.uploadSessionId);
        const rival1 = await p0.stage('user_a', CLIENT_ID, 'rival-1');
        const rival2 = await p0.stage('user_a', CLIENT_ID, 'rival-2');
        failNext('files', Object.assign(new Error('files insert failed'), { code: 'ADAPTER_DUPLICATE_KEY' }));
        await expect(original.complete()).rejects.toThrow('files insert failed');
        const claimC = (await rawSession(shared, original.uploadSessionId))!.completionClaim;
        expect((await rawSession(shared, original.uploadSessionId))!.status).toBe('publishing');
        expect((await rival1.complete()).status).toBe(200);

        bFilesRead.arm();
        const B = pB.call('POST', `/upload/${original.uploadSessionId}/complete`, { user: 'user_a' });
        await bFilesRead.reached;
        aAfterRewrite.arm();
        const A = pA.call('POST', `/upload/${original.uploadSessionId}/complete`, { user: 'user_a' });
        await aAfterRewrite.reached;
        expect((await rawSession(shared, original.uploadSessionId))!.completionClaim).not.toBe(claimC);
        const r2 = await rival2.complete();
        expect(r2.status).toBe(200);
        const V2 = r2.json.data.versionId;
        bAfterRewrite.arm();
        bFilesRead.resume();
        await bAfterRewrite.reached;
        aAfterRewrite.resume();
        const a = await A;
        bAfterRewrite.resume();
        const b = await B;

        expect(a.status).toBe(200);
        expect(b.status).toBe(200);
        expect(a.json.data.versionId).toBe(v0);
        expect(b.json.data.versionId).toBe(v0);
        expect(await currentOf(shared)).toBe(V2);
        expect(await versionIds(shared)).toContain(v0);
      } finally {
        vi.useRealTimers();
      }
    });

    // expired-completing-session-loses-upload: what base f34442366 left after a
    // crash between its files insert and its version insert.
    async function legacyCrashState(options: { status?: 'in_progress' | 'completing' } = {}) {
      const { shared, database, failNext } = failableDb();
      const storageFixture = createStorage('multipart');
      const app = createApp({ mode: 'multipart', database, storageFixture });
      const staged = await app.stage('user_a', CLIENT_ID, 'legacy');
      const v = await sessionVersion(shared, staged.uploadSessionId);
      failNext('fileVersions');
      await expect(staged.complete()).rejects.toThrow('fileVersions insert failed');
      expect(await currentOf(shared)).toBe(v);
      await setSession(shared, staged.uploadSessionId, {
        status: options.status ?? 'in_progress',
        completionClaim: options.status === 'completing' ? `${new Date(Date.now() - 901_000).toISOString()} n0` : null,
        completionPublication: null,
      });
      return { shared, storageFixture, app, staged, v };
    }

    it('the expiry sweep leaves an old partly published session as it is without its policy, and finishes it once the policy is back', async () => {
      const { shared, app, staged } = await legacyCrashState({ status: 'completing' });
      await setSession(shared, staged.uploadSessionId, { policy: 'test-removed-policy', expiresAt: new Date(Date.now() - 1000).toISOString(), uploadtarget: null });
      await app.fileFn.cleanupExpiredSessions();
      // Ending it as aborted would let a later sweep delete the object its file points at.
      expect(await rawSession(shared, staged.uploadSessionId)).toMatchObject({ status: 'completing' });

      await setSession(shared, staged.uploadSessionId, { policy: 'doc' });
      await app.fileFn.cleanupExpiredSessions();
      expect(await rawSession(shared, staged.uploadSessionId)).toMatchObject({ status: 'completed' });
      expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('legacy');
    });

    it('the expiry sweep finishes an old partly published session instead of deleting it', async () => {
      const { shared, app, staged, v } = await legacyCrashState();
      await setSession(shared, staged.uploadSessionId, { expiresAt: new Date(Date.now() - 1000).toISOString() });
      await app.fileFn.services.uploads.cleanupExpiredSessions();
      expect((await rawSession(shared, staged.uploadSessionId))!.status).toBe('completed');
      expect(await versionIds(shared)).toContain(v);
      const retry = await staged.complete();
      expect(retry.status).toBe(200);
      expect(retry.json.data.versionId).toBe(v);
      expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('legacy');
    });

    for (const status of ['in_progress', 'completing'] as const) {
      it(`an old partly published ${status} session is finished without quota or parts, and an abort gets 409`, async () => {
        const { shared, storageFixture, staged, v } = await legacyCrashState({ status });
        const usage: number[] = [];
        const refusing: QuotaProvider = {
          async checkQuota() { return { allowed: false, current: 10, limit: 10 }; },
          async recordUsage(input) { usage.push(input.bytes); },
        };
        const other = createApp({ mode: 'multipart', database: shared, storageFixture, quota: refusing, createFileFn: await loadProcess() });
        await shared.deleteMany({ model: 'uploadParts', where: [{ field: 'uploadSessionId', operator: 'eq', value: staged.uploadSessionId }], namespace: 'filefn' });

        const abort = await other.call('POST', `/upload/${staged.uploadSessionId}/abort`, { user: 'user_a' });
        expect(abort.status).toBe(409);
        // An in_progress one is adopted as a publication; a completing one is held.
        expect((await rawSession(shared, staged.uploadSessionId))!.status).toBe(status === 'in_progress' ? 'publishing' : 'completing');
        const retry = await other.call('POST', `/upload/${staged.uploadSessionId}/complete`, { user: 'user_a' });
        expect(retry.status).toBe(200);
        expect(retry.json.data.versionId).toBe(v);
        expect(usage).toEqual(['legacy'.length]);
        expect(await versionIds(shared)).toEqual([v]);
        expect(await other.readBytes(CLIENT_ID, 'user_a')).toBe('legacy');
      });
    }

    // stale-completion-writes-after-claim-loss residual
    function lateInsertSetup(sessionReadFailures: number) {
      const { shared, database, failNext } = failableDb();
      const storageFixture = createStorage('multipart');
      const stall = stallGate();
      let failReads = 0;
      const dbH = {
        ...shared,
        async create(p: Parameters<Adapter['create']>[0]) {
          await stall.at(p.model === 'files');
          const r = await shared.create(p);
          if (p.model === 'files') failReads = sessionReadFailures;
          return r;
        },
        async findOne(p: Parameters<Adapter['findOne']>[0]) {
          if (failReads > 0 && p.model === 'uploadSessions') { failReads--; throw new Error('injected session read failure'); }
          return shared.findOne(p);
        },
      } as Adapter;
      return { shared, database, failNext, storageFixture, stall, dbH };
    }

    for (const readFailures of [1, 3]) {
      it(`a write in flight after the session completed and its file was deleted never resurrects the file${readFailures === 3 ? ' (its check failing: the sweep removes it)' : ''}`, async () => {
        const { shared, database, failNext, storageFixture, stall, dbH } = lateInsertSetup(readFailures);
        const p0 = createApp({ mode: 'multipart', database, storageFixture, createFileFn: await loadProcess() });
        const pH = createApp({ mode: 'multipart', database: dbH, storageFixture, createFileFn: await loadProcess() });
        const pS = createApp({ mode: 'multipart', database: shared, storageFixture, createFileFn: await loadProcess() });
        const staged = await p0.stage('user_a', CLIENT_ID, 'deleted later');
        failNext('files');
        await expect(staged.complete()).rejects.toThrow('files insert failed');
        stall.arm();
        const H = pH.call('POST', `/upload/${staged.uploadSessionId}/complete`, { user: 'user_a' }).catch((err: unknown) => ({ status: -1, json: String(err) }));
        await stall.reached;
        expect((await pS.call('POST', `/upload/${staged.uploadSessionId}/complete`, { user: 'user_a' })).status).toBe(200);
        expect((await pS.call('DELETE', `/${CLIENT_ID}`, { user: 'user_a' })).status).toBe(200);
        stall.resume();
        const h = await H;

        if (readFailures === 1) {
          expect(h.status).toBe(200);
        } else {
          // The check could not be read: the row stays until the sweep.
          expect(h.status).toBe(-1);
          expect(await fileRows(shared, CLIENT_ID)).toHaveLength(1);
          await pS.fileFn.services.uploads.cleanupExpiredSessions();
        }
        expect(await fileRows(shared, CLIENT_ID)).toHaveLength(0);
        expect(await versionRows(shared, CLIENT_ID)).toHaveLength(0);
      });
    }

    it('an error of the completing call\'s own effects reaches its caller', async () => {
      const database = memoryAdapter();
      const quota: QuotaProvider = {
        async checkQuota() { return { allowed: true, current: 0, limit: 10 }; },
        async recordUsage() { throw new Error('usage store down'); },
      };
      const app = createApp({ mode: 'multipart', database, quota });
      const staged = await app.stage('user_a', CLIENT_ID, 'effects fail');
      await expect(staged.complete()).rejects.toThrow('usage store down');
      expect((await rawSession(database, staged.uploadSessionId))!.status).toBe('completed');
    });

    it('a file delete that fails after marking its completed sessions leaves the file to its retry, not to the sweep', async () => {
      const base = memoryAdapter();
      let failVersionsRead = false;
      const database = {
        ...base,
        async findMany(params: Parameters<Adapter['findMany']>[0]) {
          if (failVersionsRead && params.model === 'fileVersions') { failVersionsRead = false; throw new Error('versions read failed'); }
          return base.findMany(params);
        },
      } as Adapter;
      const app = createApp({ mode: 'multipart', database });
      const staged = await app.stage('user_a', CLIENT_ID, 'kept');
      const done = await staged.complete();
      expect(done.status).toBe(200);
      failVersionsRead = true;
      await expect(app.call('DELETE', `/${CLIENT_ID}`, { user: 'user_a' })).rejects.toThrow('versions read failed');
      await app.fileFn.services.uploads.cleanupExpiredSessions();
      expect(await fileRows(database, CLIENT_ID)).toHaveLength(1);
      expect(await versionIds(database)).toEqual([done.json.data.versionId]);
      expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('kept');
      expect((await app.call('DELETE', `/${CLIENT_ID}`, { user: 'user_a' })).status).toBe(200);
      expect(await fileRows(database, CLIENT_ID)).toHaveLength(0);
    });

    it('an old replacement that inserted its version but never moved the file is published normally', async () => {
      const database = memoryAdapter();
      const app = createApp({ mode: 'multipart', database });
      expect((await (await app.stage('user_a', CLIENT_ID, 'original')).complete()).status).toBe(200);
      const replacement = await app.stage('user_a', CLIENT_ID, 'replacement');
      const session = (await rawSession(database, replacement.uploadSessionId))!;
      const v1 = (session as unknown as { completionVersionId: string }).completionVersionId;
      // What base f34442366 left after a crash between a version insert and the file move.
      await database.create({
        model: 'fileVersions',
        data: { versionId: v1, fileId: CLIENT_ID, storageKey: session.storageKey, mimeType: 'text/plain', size: 'replacement'.length, checksumSha256Base64: null, tenantId: null, createdAt: new Date().toISOString() },
        namespace: 'filefn',
      });
      const done = await replacement.complete();
      expect(done.status).toBe(200);
      expect(done.json.data.versionId).toBe(v1);
      expect(await currentOf(database)).toBe(v1);
      expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('replacement');
    });

    it('a late row of a file whose first delete failed after marking is still swept once a retried delete succeeds', async () => {
      const { shared, database, failNext, storageFixture, stall, dbH } = lateInsertSetup(3);
      let failVersionsRead = false;
      const dbS = {
        ...shared,
        async findMany(params: Parameters<Adapter['findMany']>[0]) {
          if (failVersionsRead && params.model === 'fileVersions') { failVersionsRead = false; throw new Error('versions read failed'); }
          return shared.findMany(params);
        },
      } as Adapter;
      const p0 = createApp({ mode: 'multipart', database, storageFixture, createFileFn: await loadProcess() });
      const pH = createApp({ mode: 'multipart', database: dbH, storageFixture, createFileFn: await loadProcess() });
      const pS = createApp({ mode: 'multipart', database: dbS, storageFixture, createFileFn: await loadProcess() });
      const staged = await p0.stage('user_a', CLIENT_ID, 'deleted twice');
      failNext('files');
      await expect(staged.complete()).rejects.toThrow('files insert failed');
      stall.arm();
      const H = pH.call('POST', `/upload/${staged.uploadSessionId}/complete`, { user: 'user_a' }).catch((err: unknown) => ({ status: -1, json: String(err) }));
      await stall.reached;
      expect((await pS.call('POST', `/upload/${staged.uploadSessionId}/complete`, { user: 'user_a' })).status).toBe(200);
      failVersionsRead = true;
      await expect(pS.call('DELETE', `/${CLIENT_ID}`, { user: 'user_a' })).rejects.toThrow('versions read failed');
      expect((await pS.call('DELETE', `/${CLIENT_ID}`, { user: 'user_a' })).status).toBe(200);
      stall.resume();
      expect((await H).status).toBe(-1);
      expect(await fileRows(shared, CLIENT_ID)).toHaveLength(1);

      await pS.fileFn.services.uploads.cleanupExpiredSessions();
      expect(await fileRows(shared, CLIENT_ID)).toHaveLength(0);
      expect(await versionRows(shared, CLIENT_ID)).toHaveLength(0);
    });

    it('the sweep keeps checking a deleted file\'s publication after the completion timeout', async () => {
      const database = memoryAdapter();
      const app = createApp({ mode: 'multipart', database });
      const staged = await app.stage('user_a', CLIENT_ID, 'deleted');
      expect((await staged.complete()).status).toBe(200);
      expect((await app.call('DELETE', `/${CLIENT_ID}`, { user: 'user_a' })).status).toBe(200);
      expect((await rawSession(database, staged.uploadSessionId))!.completionClaim).toBe('file-deleted');
      await app.fileFn.services.uploads.cleanupExpiredSessions();
      expect((await rawSession(database, staged.uploadSessionId))!.completionClaim).toBe('file-deleted');
      const session = (await rawSession(database, staged.uploadSessionId))!;
      await setSession(database, staged.uploadSessionId, {
        completionPublication: { ...session.completionPublication, fileDeletedAt: new Date(Date.now() - 901_000).toISOString() },
      });
      await app.fileFn.services.uploads.cleanupExpiredSessions();
      expect((await rawSession(database, staged.uploadSessionId))!.completionClaim).toBe('file-deleted');
      expect((await staged.complete()).status).toBe(200);
    });

    // Owner amendment 2026-11-18 (PR review round 3): permanent tombstones,
    // the legacy retained-bytes check and stitch-before-row expiry cleanup.
    it('a write landing after the completion timeout, past a sweep, is still removed and the deleted file stays deleted', async () => {
      const { shared, database, failNext, storageFixture, stall, dbH } = lateInsertSetup(3);
      const p0 = createApp({ mode: 'multipart', database, storageFixture, createFileFn: await loadProcess() });
      const pH = createApp({ mode: 'multipart', database: dbH, storageFixture, createFileFn: await loadProcess() });
      const pS = createApp({ mode: 'multipart', database: shared, storageFixture, createFileFn: await loadProcess() });
      const staged = await p0.stage('user_a', CLIENT_ID, 'deleted long ago');
      failNext('files');
      await expect(staged.complete()).rejects.toThrow('files insert failed');
      stall.arm();
      const H = pH.call('POST', `/upload/${staged.uploadSessionId}/complete`, { user: 'user_a' }).catch((err: unknown) => ({ status: -1, json: String(err) }));
      await stall.reached;
      expect((await pS.call('POST', `/upload/${staged.uploadSessionId}/complete`, { user: 'user_a' })).status).toBe(200);
      expect((await pS.call('DELETE', `/${CLIENT_ID}`, { user: 'user_a' })).status).toBe(200);
      // The helper stays paused past the completion timeout, and a sweep runs then.
      const session = (await rawSession(shared, staged.uploadSessionId))!;
      await setSession(shared, staged.uploadSessionId, {
        completionPublication: { ...session.completionPublication, fileDeletedAt: new Date(Date.now() - 901_000).toISOString() },
      });
      await pS.fileFn.services.uploads.cleanupExpiredSessions();
      stall.resume();
      expect((await H).status).toBe(-1);
      expect(await fileRows(shared, CLIENT_ID)).toHaveLength(1);

      await pS.fileFn.services.uploads.cleanupExpiredSessions();
      expect(await fileRows(shared, CLIENT_ID)).toHaveLength(0);
      expect(await versionRows(shared, CLIENT_ID)).toHaveLength(0);
      await expect(pS.readBytes(CLIENT_ID, 'user_a')).rejects.toMatchObject({ status: 404 });
    });

    it('a refused publication\'s write landing after its record was swept past the timeout is still removed', async () => {
      const { shared, storageFixture, stall, dbH } = lateInsertSetup(3);
      const pH = createApp({ mode: 'multipart', database: dbH, storageFixture, createFileFn: await loadProcess() });
      const pS = createApp({ mode: 'multipart', database: shared, storageFixture, createFileFn: await loadProcess() });
      const staged = await pS.stage('user_a', CLIENT_ID, 'refused late');
      stall.arm();
      const H = pH.call('POST', `/upload/${staged.uploadSessionId}/complete`, { user: 'user_a' }).catch((err: unknown) => ({ status: -1, json: String(err) }));
      await stall.reached;
      expect((await (await pS.stage('user_b', CLIENT_ID, 'rival bytes')).complete()).status).toBe(200);
      expect((await pS.call('POST', `/upload/${staged.uploadSessionId}/complete`, { user: 'user_a' })).status).toBe(403);
      await setSession(shared, staged.uploadSessionId, { expiresAt: new Date(Date.now() - 1000).toISOString(), completionClaim: await agedClaim(shared, staged.uploadSessionId) });
      await pS.fileFn.services.uploads.cleanupExpiredSessions();
      expect((await pS.call('DELETE', `/${CLIENT_ID}`, { user: 'user_b' })).status).toBe(200);
      stall.resume();
      expect((await H).status).toBe(-1);
      expect(await fileRows(shared, CLIENT_ID)).toHaveLength(1);

      await pS.fileFn.services.uploads.cleanupExpiredSessions();
      expect(await fileRows(shared, CLIENT_ID)).toHaveLength(0);
      expect(await versionRows(shared, CLIENT_ID)).toHaveLength(0);
      // The refused publication's record stays for good.
      expect((await rawSession(shared, staged.uploadSessionId))!.status).toBe('refused');
    });

    it('an old partly published session whose own object is gone is never completed, aborted or expired, and runs no effects', async () => {
      const { shared, storageFixture, staged, v } = await legacyCrashState();
      // Base dedup deleted the session's own object before creating the file.
      storageFixture.objects.delete((await rawSession(shared, staged.uploadSessionId))!.storageKey);
      const usage: number[] = [];
      const quota: QuotaProvider = {
        async checkQuota() { return { allowed: true, current: 0, limit: 100 }; },
        async recordUsage(input) { usage.push(input.bytes); },
      };
      const other = createApp({ mode: 'multipart', database: shared, storageFixture, quota, createFileFn: await loadProcess() });
      const uploaded: string[] = [];
      other.fileFn.events.on('file:uploaded', (event) => uploaded.push(event.versionId));

      expect((await other.call('POST', `/upload/${staged.uploadSessionId}/complete`, { user: 'user_a' })).status).toBe(409);
      expect((await other.call('POST', `/upload/${staged.uploadSessionId}/abort`, { user: 'user_a' })).status).toBe(409);
      await setSession(shared, staged.uploadSessionId, { expiresAt: new Date(Date.now() - 1000).toISOString() });
      await other.fileFn.services.uploads.cleanupExpiredSessions();
      expect((await other.call('POST', `/upload/${staged.uploadSessionId}/complete`, { user: 'user_a' })).status).toBe(409);

      expect((await rawSession(shared, staged.uploadSessionId))!.status).toBe('in_progress');
      expect(usage).toEqual([]);
      expect(uploaded).toEqual([]);
      expect(await versionIds(shared)).toEqual([]);
      expect(await currentOf(shared)).toBe(v);
    });

    for (const first of ['sweep', 'abort'] as const) {
      it(`proxy: a retake object whose delete fails in ${first === 'abort' ? 'an abort and ' : ''}the expiry sweep keeps the session row until a later sweep deletes it`, async () => {
        const database = memoryAdapter();
        const app = createApp({ mode: 'proxy', database });
        const staged = await app.stage('user_a', CLIENT_ID, 'expired retake');
        const key = (await rawSession(database, staged.uploadSessionId))!.storageKey;
        const retakeKey = `${key}.cnA`;
        // A released retake left its stitched object.
        app.fixture.objects.set(retakeKey, Buffer.from('expired retake'));
        await setSession(database, staged.uploadSessionId, { status: 'in_progress', completionClaim: `${new Date(Date.now() - 901_000).toISOString()} nA retake` });
        app.fixture.deleteFailures.set(retakeKey, first === 'abort' ? 2 : 1);
        if (first === 'abort') {
          expect((await app.call('POST', `/upload/${staged.uploadSessionId}/abort`, { user: 'user_a', token: staged.token })).status).toBe(200);
          expect(app.fixture.objects.has(retakeKey)).toBe(true);
        }
        await setSession(database, staged.uploadSessionId, { expiresAt: new Date(Date.now() - 1000).toISOString() });

        await app.fileFn.services.uploads.cleanupExpiredSessions();
        expect(app.fixture.objects.has(retakeKey)).toBe(true);
        expect((await rawSession(database, staged.uploadSessionId))!.status).toBe('aborted');
        await app.fileFn.services.uploads.cleanupExpiredSessions();
        expect(app.fixture.objects.has(retakeKey)).toBe(false);
        expect(await rawSession(database, staged.uploadSessionId)).toBeNull();
      });
    }
  });
});

describe('idempotency key admission of overlapping inits', () => {
  const KEY = { 'x-idempotency-key': 'test-overlapping-init-key' };
  const bytes = Buffer.from('overlap');

  async function keyedSessions(db: Adapter) {
    const rows = await db.findMany<{ uploadSessionId: string; scopedIdempotencyKey: string | null }>({ model: 'uploadSessions', namespace: 'filefn' });
    return rows.filter((row) => row.scopedIdempotencyKey);
  }

  it('admits one session for identical overlapping inits on the memory adapter', async () => {
    const base = memoryAdapter();
    // Every session insert yields, so both inits look the key up before either inserts.
    const database = {
      ...base,
      async create(params) {
        if (params.model === 'uploadSessions') await new Promise((resolve) => setTimeout(resolve, 20));
        return base.create(params);
      },
    } as Adapter;
    const app = createApp({ mode: 'multipart', database });
    const [one, two] = await Promise.all([
      app.init('alice', CLIENT_ID, bytes, KEY),
      app.init('alice', CLIENT_ID, bytes, KEY),
    ]);
    expect([one.status, two.status]).toEqual([200, 200]);
    expect(two.json.data.uploadSessionId).toBe(one.json.data.uploadSessionId);
    expect(await keyedSessions(base)).toHaveLength(1);
    // The loser's multipart upload was released.
    expect(app.fixture.uploads.size).toBe(1);

    const [same, other] = await Promise.all([
      app.init('alice', CLIENT_ID, bytes, KEY),
      app.init('alice', CLIENT_ID, Buffer.from('a different payload'), KEY),
    ]);
    expect(same.status).toBe(200);
    expect(same.json.data.uploadSessionId).toBe(one.json.data.uploadSessionId);
    expect(other.status).toBe(409);
    expect(await keyedSessions(base)).toHaveLength(1);
    expect(app.fixture.uploads.size).toBe(1);
  });

  it.each([
    { abortFails: false, fallbackFails: false },
    { abortFails: true, fallbackFails: false },
    { abortFails: true, fallbackFails: true },
  ])('gives the losing process a retryable refusal, then the admitted session, when the unique key decides (abort fails: $abortFails, fallback row fails: $fallbackFails)', async ({ abortFails, fallbackFails }) => {
    let inserts = 0;
    let firstArrived!: () => void;
    const firstArrival = new Promise<void>((resolve) => { firstArrived = resolve; });
    let secondArrived!: () => void;
    const secondArrival = new Promise<void>((resolve) => { secondArrived = resolve; });
    let firstInserted!: () => void;
    const firstInsert = new Promise<void>((resolve) => { firstInserted = resolve; });
    const database = createUniqueEnforcingDb({
      async before(model) {
        if (model !== 'uploadSessions') return;
        inserts += 1;
        if (inserts === 1) {
          firstArrived();
          await secondArrival;
        } else if (inserts === 2) {
          secondArrived();
          await firstInsert;
        } else if (fallbackFails) {
          throw new Error('test-fallback-insert-failed');
        }
      },
      after(model) {
        if (model === 'uploadSessions') firstInserted();
      },
    });
    const storageFixture = createStorage('multipart');
    const abort = storageFixture.storage.abortMultipartUpload!;
    if (abortFails) storageFixture.storage.abortMultipartUpload = async () => { throw new Error('test-abort-unavailable'); };
    const one = createApp({ mode: 'multipart', database, storageFixture, createFileFn: await loadProcess() });
    const two = createApp({ mode: 'multipart', database, storageFixture, createFileFn: await loadProcess() });
    const first = one.init('alice', CLIENT_ID, bytes, KEY);
    await firstArrival;
    const secondCall = two.init('alice', CLIENT_ID, bytes, KEY);
    if (fallbackFails) {
      // The loser's allocation could not be recorded: the failure surfaces, never an admitted session.
      await expect(secondCall).rejects.toThrow('test-fallback-insert-failed');
      expect((await first).status).toBe(200);
      expect(await keyedSessions(database)).toHaveLength(1);
      return;
    }
    const second = await secondCall;
    const winner = await first;
    // The winner was still pending admission when the loser read it: never handed out, a retryable refusal.
    expect([winner.status, second.status]).toEqual([200, 409]);
    expect(second.json.error).toMatchObject({ code: 'FILEFN_UPLOAD_COMPLETION_IN_PROGRESS' });
    const retried = await two.init('alice', CLIENT_ID, bytes, KEY);
    expect(retried.json.data.uploadSessionId).toBe(winner.json.data.uploadSessionId);
    expect(await keyedSessions(database)).toHaveLength(1);
    if (!abortFails) {
      expect(inserts).toBe(2);
      expect(storageFixture.uploads.size).toBe(1);
    } else {
      // The loser's upload is kept in an unkeyed session row, for the expiry sweep to release.
      expect(storageFixture.uploads.size).toBe(2);
      const rows = await database.findMany<{ uploadSessionId: string; scopedIdempotencyKey: string | null; storageUploadId: string }>({ model: 'uploadSessions', namespace: 'filefn' });
      expect(rows.map((row) => row.storageUploadId).sort()).toEqual([...storageFixture.uploads.keys()].sort());
      const unkeyed = rows.find((row) => !row.scopedIdempotencyKey)!;
      expect(unkeyed).toBeDefined();
      await database.update({
        model: 'uploadSessions',
        where: [{ field: 'uploadSessionId', operator: 'eq', value: unkeyed.uploadSessionId }],
        data: { expiresAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString() },
        namespace: 'filefn',
      });
      // A sweep whose abort fails again keeps the row and its upload ID.
      await one.fileFn.services.uploads.cleanupExpiredSessions();
      expect(await rawSession(database, unkeyed.uploadSessionId)).toMatchObject({ storageUploadId: unkeyed.storageUploadId });
      expect(storageFixture.uploads.size).toBe(2);
      storageFixture.storage.abortMultipartUpload = abort;
      await one.fileFn.services.uploads.cleanupExpiredSessions();
      expect(await rawSession(database, unkeyed.uploadSessionId)).toBeNull();
      expect(storageFixture.uploads.size).toBe(1);
    }
  });

  it('declares a unique session key and advertises the current schema version', () => {
    const sessions = getSchemaMap().uploadSessions;
    expect(sessions.fields.idempotencyKey).toMatchObject({ unique: true });
    // The version the CLI discovers from the package manifest is the schema's.
    const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    expect(manifest.superfunctions.schemaVersion).toBe(getSchema().version);
  });

  it('keeps its key out of a 0.7 server\u2019s sight, whose identical retry starts a second session', async () => {
    const base = memoryAdapter();
    let reach!: () => void;
    const reached = new Promise<void>((resolve) => { reach = resolve; });
    let open!: () => void;
    const opened = new Promise<void>((resolve) => { open = resolve; });
    // The init holds at its admission read, after its session is inserted.
    const database = {
      ...base,
      async findMany(params) {
        const rows = (await base.findMany(params)) as unknown[];
        if (params.model === 'uploadSessions' && params.where?.some((w) => w.field === 'scopedIdempotencyKey') && rows.length > 0) {
          reach();
          await opened;
        }
        return rows as any;
      },
    } as Adapter;
    const app = createApp({ mode: 'multipart', database });
    const init = app.init('alice', CLIENT_ID, bytes, KEY);
    await reached;
    // A 0.7 server looks the scoped key up in the old column only, and no row
    // there means it inserts a session of its own.
    const [pending] = await base.findMany<{ scopedIdempotencyKey: string; idempotencyPayloadHash: string }>({ model: 'uploadSessions', namespace: 'filefn' });
    expect(pending).toMatchObject({ admission: 'pending' });
    const scopedKey = pending.scopedIdempotencyKey;
    const seenByOldServer = () => base.findOne<{ uploadSessionId: string; idempotencyPayloadHash: string }>({
      model: 'uploadSessions',
      where: [{ field: 'idempotencyKey', operator: 'eq', value: scopedKey }],
      namespace: 'filefn',
    });
    expect(await seenByOldServer()).toBeNull();
    open();
    const admitted = await init;
    expect(admitted.status).toBe(200);
    const [row] = await keyedSessions(base) as Array<{ scopedIdempotencyKey: string; idempotencyPayloadHash: string; admission?: string | null }>;
    expect(row.scopedIdempotencyKey).toBe(scopedKey);
    expect(await seenByOldServer()).toBeNull();
    expect(row).toMatchObject({ admission: null });
    expect(pending.idempotencyPayloadHash).toBe(row.idempotencyPayloadHash);
    // So the key has two sessions (documented in the schema reference), and
    // this server keeps answering with its own.
    await base.create({
      model: 'uploadSessions',
      data: { ...row, id: undefined, uploadSessionId: 'test-old-server-session', scopedIdempotencyKey: null, idempotencyKey: scopedKey },
      namespace: 'filefn',
    });
    expect(await base.findMany({ model: 'uploadSessions', namespace: 'filefn' })).toHaveLength(2);
    expect((await app.init('alice', CLIENT_ID, bytes, KEY)).json.data.uploadSessionId).toBe(admitted.json.data.uploadSessionId);
    const other = await app.init('alice', CLIENT_ID, Buffer.from('a different payload'), KEY);
    expect(other.status).toBe(409);
    expect(other.json.error.code).not.toBe('FILEFN_UPLOAD_COMPLETION_IN_PROGRESS');
  });

  it('shares a session an 0.8 server left pending in the old column with a 0.7 server', async () => {
    const base = memoryAdapter();
    const app = createApp({ mode: 'multipart', database: base });
    const { uploadSessionId } = (await app.init('alice', CLIENT_ID, bytes, KEY)).json.data;
    const [{ scopedIdempotencyKey: scopedKey, idempotencyPayloadHash }] = await base.findMany<{ scopedIdempotencyKey: string; idempotencyPayloadHash: string }>({ model: 'uploadSessions', namespace: 'filefn' });
    const patch = (data: Record<string, unknown>) =>
      base.updateMany({ model: 'uploadSessions', where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }], data, namespace: 'filefn' });
    // As an 0.8 server stores a session it has not admitted yet.
    await patch({ scopedIdempotencyKey: null, idempotencyKey: scopedKey, admission: 'pending' });
    // A 0.7 server compares the stored payload hash exactly: a match is replayed.
    expect(await base.findOne({ model: 'uploadSessions', where: [{ field: 'idempotencyKey', operator: 'eq', value: scopedKey }], namespace: 'filefn' }))
      .toMatchObject({ uploadSessionId, idempotencyPayloadHash });
    expect((await app.init('alice', CLIENT_ID, bytes, KEY)).json.error).toMatchObject({ code: 'FILEFN_UPLOAD_COMPLETION_IN_PROGRESS' });
    // Once its init is taken for dead, this server admits the same session.
    await patch({ createdAt: new Date(Date.now() - SERIALIZED_WAIT_TIMEOUT_MS - 1).toISOString() });
    expect((await app.init('alice', CLIENT_ID, bytes, KEY)).json.data.uploadSessionId).toBe(uploadSessionId);
    expect(await base.findMany({ model: 'uploadSessions', namespace: 'filefn' })).toHaveLength(1);
  });

  it('keeps a pending session a 0.7 server gave out and the client began uploading as the key\u2019s session', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const base = memoryAdapter();
      let reach!: () => void;
      const reached = new Promise<void>((resolve) => { reach = resolve; });
      let holding = true;
      // The first init stops at its admission read for good (its process died).
      const database = {
        ...base,
        async findMany(params) {
          const rows = (await base.findMany(params)) as unknown[];
          if (holding && params.model === 'uploadSessions' && params.where?.some((w) => w.field === 'scopedIdempotencyKey') && rows.length > 0) {
            holding = false;
            reach();
            await new Promise(() => {});
          }
          return rows as any;
        },
      } as Adapter;
      const app = createApp({ mode: 'multipart', database });
      void app.init('alice', CLIENT_ID, bytes, KEY);
      await reached;
      const [pending] = await base.findMany<{ uploadSessionId: string }>({ model: 'uploadSessions', namespace: 'filefn' });
      // A 0.7 server replayed it to a retry, whose first part moved it on.
      await base.updateMany({ model: 'uploadSessions', where: [{ field: 'uploadSessionId', operator: 'eq', value: pending.uploadSessionId }], data: { status: 'in_progress' }, namespace: 'filefn' });
      vi.setSystemTime(Date.now() + SERIALIZED_WAIT_TIMEOUT_MS + 1);
      const replay = await app.init('alice', CLIENT_ID, bytes, KEY);
      expect(replay.status).toBe(200);
      expect(replay.json.data.uploadSessionId).toBe(pending.uploadSessionId);
      expect((await keyedSessions(base)).map((row) => row.uploadSessionId)).toEqual([pending.uploadSessionId]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never returns two sessions for one key through two wrappers over a store that claims, but does not enforce, a unique key', async () => {
    const base = memoryAdapter();
    let creates = 0;
    let firstReached!: () => void;
    const firstHeld = new Promise<void>((resolve) => { firstReached = resolve; });
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const wrap = () => ({
      ...base,
      capabilities: { ...base.capabilities, schema: { ...base.capabilities!.schema, constraints: true } },
      async create(params) {
        if (params.model === 'uploadSessions' && ++creates === 1) {
          firstReached();
          await released;
        }
        return base.create(params);
      },
    }) as Adapter;
    const storageFixture = createStorage('multipart');
    const one = createApp({ mode: 'multipart', database: wrap(), storageFixture });
    const two = createApp({ mode: 'multipart', database: wrap(), storageFixture });
    const first = one.init('alice', CLIENT_ID, bytes, KEY);
    await firstHeld;
    const admitted = await two.init('alice', CLIENT_ID, bytes, KEY);
    release();
    const gaveWay = await first;
    expect(admitted.status).toBe(200);
    expect(gaveWay.status).toBe(409);
    expect(gaveWay.json.error).toMatchObject({ code: 'FILEFN_UPLOAD_COMPLETION_IN_PROGRESS' });
    expect((await keyedSessions(base)).map((row) => row.uploadSessionId)).toEqual([admitted.json.data.uploadSessionId]);
    const retried = await one.init('alice', CLIENT_ID, bytes, KEY);
    expect(retried.json.data.uploadSessionId).toBe(admitted.json.data.uploadSessionId);
    // The session that gave way expired at once: the sweep releases its upload.
    expect(storageFixture.uploads.size).toBe(2);
    await one.fileFn.services.uploads.cleanupExpiredSessions();
    expect(storageFixture.uploads.size).toBe(1);
    expect(await base.findMany({ model: 'uploadSessions', namespace: 'filefn' })).toHaveLength(1);
  });

  it('admits a keyed init on an adapter that reselects an updated row with the original condition', async () => {
    const base = memoryAdapter();
    // Like the Prisma adapter (updateMany, then findFirst with the same where).
    const database = {
      ...base,
      async update(params) {
        await base.updateMany(params);
        const row = await base.findOne({ model: params.model, where: params.where, namespace: params.namespace });
        if (!row) throw new Error('test-record-not-found');
        return row;
      },
    } as Adapter;
    const app = createApp({ mode: 'multipart', database });
    const first = await app.init('alice', CLIENT_ID, bytes, KEY);
    expect(first.status).toBe(200);
    const replay = await app.init('alice', CLIENT_ID, bytes, KEY);
    expect(replay.json.data.uploadSessionId).toBe(first.json.data.uploadSessionId);
    expect(await keyedSessions(base)).toHaveLength(1);
  });

  it('retains the sole pending session when its admission write fails', async () => {
    const base = memoryAdapter();
    let failAdmission = true;
    const database = {
      ...base,
      async update(params) {
        if (failAdmission && params.model === 'uploadSessions' && params.data.admission === null) {
          failAdmission = false;
          throw new Error('test-admission-unavailable');
        }
        return base.update(params);
      },
    } as Adapter;
    const app = createApp({ mode: 'multipart', database });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      expect((await app.init('alice', CLIENT_ID, bytes, KEY)).status).toBe(409);
      const [pending] = await keyedSessions(base);
      expect(pending).toMatchObject({ admission: 'pending' });
      vi.setSystemTime(Date.now() + SERIALIZED_WAIT_TIMEOUT_MS + 1);
      const replay = await app.init('alice', CLIENT_ID, bytes, KEY);
      expect(replay).toMatchObject({ status: 200, json: { data: { uploadSessionId: pending.uploadSessionId } } });
      expect(app.fixture.uploads.size).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops an expired session whose multipart upload storage reports gone', async () => {
    const storageFixture = createStorage('multipart');
    storageFixture.storage.abortMultipartUpload = async () => {
      throw Object.assign(new Error('test-no-such-upload'), { name: 'NoSuchUpload', statusCode: 404 });
    };
    const database = memoryAdapter();
    const app = createApp({ mode: 'multipart', database, storageFixture });
    const started = await app.init('alice', CLIENT_ID, bytes);
    const uploadSessionId = started.json.data.uploadSessionId as string;
    await database.update({
      model: 'uploadSessions',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }],
      data: { expiresAt: new Date(Date.now() - 1_000).toISOString() },
      namespace: 'filefn',
    });
    await app.fileFn.services.uploads.cleanupExpiredSessions();
    expect(await rawSession(database, uploadSessionId)).toBeNull();
  });

  // A inserts first; B's insert lands before A's and B reads itself alone,
  // then both hold before admitting. `oldest` picks whose createdAt is older.
  async function interruptedInits(oldest: 'a' | 'b', beforeRecoveryUpdate?: () => Promise<void>) {
    const base = memoryAdapter();
    const gate = () => {
      let open!: () => void;
      const opened = new Promise<void>((resolve) => { open = resolve; });
      let reach!: () => void;
      const reached = new Promise<void>((resolve) => { reach = resolve; });
      return { open, opened, reach, reached };
    };
    const aInsert = gate();
    const aAdmit = gate();
    const bAdmit = gate();
    let creates = 0;
    let admissionReads = 0;
    const wrap = (recovering = false) => ({
      ...base,
      async create(params) {
        if (params.model === 'uploadSessions' && ++creates === 1) {
          aInsert.reach();
          await aInsert.opened;
        }
        return base.create(params);
      },
      async findMany(params) {
        const keyed = params.model === 'uploadSessions' && params.where?.some((w) => w.field === 'scopedIdempotencyKey');
        const rows = (await base.findMany(params)) as Array<{ uploadSessionId: string }>;
        if (keyed && rows.length > 0 && admissionReads < 2) {
          const own = ++admissionReads === 1 ? bAdmit : aAdmit;
          own.reach();
          await own.opened;
        }
        return rows as any;
      },
      async update(params) {
        if (recovering && params.model === 'uploadSessions' && beforeRecoveryUpdate) {
          const hook = beforeRecoveryUpdate;
          beforeRecoveryUpdate = undefined;
          await hook();
        }
        return base.update(params);
      },
    }) as Adapter;
    const storageFixture = createStorage('multipart');
    const [one, two, three] = [wrap(), wrap(), wrap(true)].map((database) => createApp({ mode: 'multipart', database, storageFixture }));
    const start = Date.now();
    const a = one.init('alice', CLIENT_ID, bytes, KEY);
    await aInsert.reached;
    vi.setSystemTime(oldest === 'a' ? start + 1 : start - 1);
    const b = two.init('alice', CLIENT_ID, bytes, KEY);
    await bAdmit.reached;
    aInsert.open();
    await aAdmit.reached;
    return { base, a, b, three, aAdmit, bAdmit };
  }

  it.each(['a', 'b'] as const)('never hands out a session pending admission, and recovers a key whose inits were interrupted before admitting (oldest %s)', async (oldest) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { base, a, b, three, aAdmit, bAdmit } = await interruptedInits(oldest);
      // Both inserted, neither admitted: an init now is refused, never given either.
      expect(await keyedSessions(base)).toHaveLength(2);
      const busy = await three.init('alice', CLIENT_ID, bytes, KEY);
      expect(busy.status).toBe(409);
      // Past the wait bound both are abandoned: the oldest is admitted (a 0.7
      // server may have given either out), the other withdrawn first.
      vi.setSystemTime(Date.now() + SERIALIZED_WAIT_TIMEOUT_MS + 2);
      const admitted = await three.init('alice', CLIENT_ID, bytes, KEY);
      expect(admitted.status).toBe(200);
      // The withdrawn session is aborted, so a completion that read it while
      // pending cannot claim it and publish beside the admitted one.
      const rows = (await base.findMany({ model: 'uploadSessions', namespace: 'filefn' })) as Array<{ uploadSessionId: string; status: string; scopedIdempotencyKey?: string | null }>;
      expect(rows.filter((row) => row.uploadSessionId !== admitted.json.data.uploadSessionId)).toEqual([
        expect.objectContaining({ status: 'aborted', scopedIdempotencyKey: null }),
      ]);
      aAdmit.open();
      bAdmit.open();
      const resumed = { a: await a, b: await b };
      // The oldest init's own session is the admitted one; the other gave way.
      expect(resumed[oldest].status).toBe(200);
      expect(resumed[oldest === 'a' ? 'b' : 'a'].status).toBe(409);
      expect(resumed[oldest].json.data.uploadSessionId).toBe(admitted.json.data.uploadSessionId);
      // A recovered session is given back as a replay (with its state), not as a fresh session.
      if (oldest === 'a') expect(resumed.a.json.data).toMatchObject({ status: 'pending' });
      expect((await keyedSessions(base)).map((row) => row.uploadSessionId)).toEqual([admitted.json.data.uploadSessionId]);
      expect((await three.init('alice', CLIENT_ID, bytes, KEY)).json.data.uploadSessionId).toBe(admitted.json.data.uploadSessionId);
    } finally {
      vi.useRealTimers();
    }
  });

  it('replays from the admitted row when a 0.7 server starts a pending upload during recovery', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const base = memoryAdapter();
    const pendingRead = deferred<void>();
    const releaseInit = deferred<void>();
    let paused = false;
    const original = createApp({
      mode: 'multipart',
      database: {
        ...base,
        async findMany(params: Parameters<Adapter['findMany']>[0]) {
          const rows = await base.findMany(params);
          if (!paused && params.model === 'uploadSessions' && rows.length) {
            paused = true;
            pendingRead.resolve();
            await releaseInit.promise;
          }
          return rows as any;
        },
      },
    });
    const first = original.init('alice', CLIENT_ID, bytes, KEY);
    try {
      await pendingRead.promise;
      vi.setSystemTime(Date.now() + SERIALIZED_WAIT_TIMEOUT_MS + 2);
      const recovery = createApp({
        mode: 'multipart',
        database: {
          ...base,
          async update(params: Parameters<Adapter['update']>[0]) {
            if (params.model === 'uploadSessions' && params.data.admission === null) {
              const [{ uploadSessionId }] = await keyedSessions(base);
              await base.update({
                model: 'uploadSessions',
                where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }],
                data: { status: 'in_progress' },
                namespace: 'filefn',
              });
            }
            return base.update(params) as any;
          },
        },
      });
      const replay = await recovery.init('alice', CLIENT_ID, bytes, KEY);
      const [{ uploadSessionId }] = await keyedSessions(base);
      expect(replay).toMatchObject({ status: 200, json: { data: { uploadSessionId, status: 'in_progress' } } });
    } finally {
      releaseInit.resolve();
      await first;
      vi.useRealTimers();
    }
  });

  it('never admits a recovered session over one its own init admitted after the recovery read', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      let bDone!: Promise<{ status: number; json: any }>;
      let bAdmitGate!: { open: () => void };
      // The recovering init's first write waits until B (sole holder in its
      // own read) has admitted itself and answered.
      const { base, a, b, three, aAdmit, bAdmit } = await interruptedInits('a', async () => {
        bAdmitGate.open();
        await bDone;
      });
      bAdmitGate = bAdmit;
      bDone = b;
      vi.setSystemTime(Date.now() + SERIALIZED_WAIT_TIMEOUT_MS + 2);
      const recovered = await three.init('alice', CLIENT_ID, bytes, KEY);
      const answered = await b;
      expect(answered.status).toBe(200);
      // A is older, but B is admitted: the recovery gives way, never a second session.
      expect(recovered.status).toBe(409);
      aAdmit.open();
      expect((await a).status).toBe(409);
      expect((await keyedSessions(base)).map((row) => row.uploadSessionId)).toEqual([answered.json.data.uploadSessionId]);
      expect((await three.init('alice', CLIENT_ID, bytes, KEY)).json.data.uploadSessionId).toBe(answered.json.data.uploadSessionId);
    } finally {
      vi.useRealTimers();
    }
  });

  it('admits a key in one store while an insert of the same key stalls in an unrelated store', async () => {
    const stalledBase = memoryAdapter();
    let reached!: () => void;
    const stallReached = new Promise<void>((resolve) => { reached = resolve; });
    const stalled = {
      ...stalledBase,
      async create(params) {
        if (params.model === 'uploadSessions') {
          reached();
          await new Promise(() => {});
        }
        return stalledBase.create(params);
      },
    } as Adapter;
    void createApp({ mode: 'multipart', database: stalled }).init('alice', CLIENT_ID, bytes, KEY);
    await stallReached;
    const other = createApp({ mode: 'multipart', database: memoryAdapter() });
    const admitted = await Promise.race([
      other.init('alice', CLIENT_ID, bytes, KEY),
      new Promise<'stalled'>((resolve) => setTimeout(() => resolve('stalled'), 2_000)),
    ]);
    expect(admitted).toMatchObject({ status: 200 });
  });

  it('keeps a stalled insert exclusive on the memory adapter: an identical init past the wait bound gets a retryable refusal', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const base = memoryAdapter();
      let reached!: () => void;
      const insertReached = new Promise<void>((resolve) => { reached = resolve; });
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let holdNext = true;
      const database = {
        ...base,
        async create(params) {
          if (params.model === 'uploadSessions' && holdNext) {
            holdNext = false;
            reached();
            await held;
          }
          return base.create(params);
        },
      } as Adapter;
      const app = createApp({ mode: 'multipart', database });
      const first = app.init('alice', CLIENT_ID, bytes, KEY);
      await insertReached;
      const second = app.init('alice', CLIENT_ID, bytes, KEY);
      await flushPromises();
      await vi.advanceTimersByTimeAsync(SERIALIZED_WAIT_TIMEOUT_MS);
      const busy = await second;
      expect(busy.status).toBe(409);
      expect(busy.json.error).toMatchObject({ code: 'FILEFN_UPLOAD_COMPLETION_IN_PROGRESS' });

      release();
      const admitted = await first;
      expect(admitted.status).toBe(200);
      const retried = await app.init('alice', CLIENT_ID, bytes, KEY);
      expect(retried.json.data.uploadSessionId).toBe(admitted.json.data.uploadSessionId);
      expect(await keyedSessions(base)).toHaveLength(1);
      expect(app.fixture.uploads.size).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts the upload window of a session inserted after waiting for the key when it is inserted', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const base = memoryAdapter();
      let reached!: () => void;
      const insertReached = new Promise<void>((resolve) => { reached = resolve; });
      let fail!: () => void;
      const failed = new Promise<void>((_, reject) => { fail = () => reject(new Error('insert failed')); });
      let holdNext = true;
      const database = {
        ...base,
        async create(params) {
          if (params.model === 'uploadSessions' && holdNext) {
            holdNext = false;
            reached();
            await failed;
          }
          return base.create(params);
        },
      } as Adapter;
      const app = createApp({ mode: 'multipart', database });
      const first = app.init('alice', CLIENT_ID, bytes, KEY);
      await insertReached;
      const second = app.init('alice', CLIENT_ID, bytes, KEY);
      await flushPromises();
      await vi.advanceTimersByTimeAsync(20_000);
      const failedAt = Date.now();
      fail();
      expect(await first.then((response) => response.status, () => 'failed')).not.toBe(200);
      const admitted = await second;
      expect(admitted.status).toBe(200);
      expect(Date.parse(admitted.json.data.expiresAt)).toBeGreaterThanOrEqual(failedAt + 86_400_000);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('expiry cleanup keeps its record until storage confirms removal', () => {
  async function expire(database: Adapter, uploadSessionId: string) {
    await database.update({
      model: 'uploadSessions',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }],
      data: { expiresAt: new Date(Date.now() - 1000).toISOString() },
      namespace: 'filefn',
    });
  }

  /** A multipart completion finalizes storage, then fails and releases its claim; the session then expires. */
  async function releasedFinalizedSession() {
    const database = memoryAdapter();
    const storageFixture = createStorage('multipart');
    const app = createApp({ mode: 'multipart', database, storageFixture });
    const session = await app.stage('user_a', CLIENT_ID, 'finalized bytes need cleanup');
    const key = (await rawSession(database, session.uploadSessionId))!.storageKey;
    const stat = storageFixture.storage.statObject!;
    let failOnce = true;
    storageFixture.storage.statObject = async (input) => {
      if (failOnce && input.key === key && storageFixture.objects.has(key)) {
        failOnce = false;
        throw new Error('test-finalized-object-stat-failed');
      }
      return stat(input);
    };
    expect((await session.complete()).status).toBe(500);
    expect(storageFixture.objects.has(key)).toBe(true);
    expect(await rawSession(database, session.uploadSessionId)).toMatchObject({ status: 'in_progress' });
    await expire(database, session.uploadSessionId);
    return { database, storageFixture, app, session, key };
  }

  it.each([
    { refusedFirst: true },
    { refusedFirst: false },
  ])('deletes the finalized object a released completion left (refused by a late completion first: $refusedFirst)', async ({ refusedFirst }) => {
    const { database, storageFixture, app, session, key } = await releasedFinalizedSession();
    if (refusedFirst) {
      expect((await session.complete()).status).toBe(410);
      expect(await rawSession(database, session.uploadSessionId)).toMatchObject({ status: 'refused', admission: 'expired' });
    }
    expect(await app.fileFn.services.uploads.cleanupExpiredSessions()).toMatchObject({ deletedSessions: 1 });
    expect(await rawSession(database, session.uploadSessionId)).toBeNull();
    expect(storageFixture.objects.has(key)).toBe(false);
    expect(await fileRows(database, CLIENT_ID)).toHaveLength(0);
  });

  it.each([
    { label: 'default key', mode: 'multipart' as const, storagePath: undefined, suffix: '' },
    {
      label: 'custom upload path',
      mode: 'multipart' as const,
      storagePath: (ctx: { versionId: string }) => `custom/${ctx.versionId}.txt`,
      suffix: '',
    },
    { label: 'stitched key', mode: 'proxy' as const, storagePath: undefined, suffix: '.ctest01' },
  ])('refuses an import of an upload\'s own object between the sweep\'s reference lookup and its delete ($label)', async ({ mode, storagePath, suffix }) => {
    const database = memoryAdapter();
    const app = createApp({ mode, database });
    if (storagePath) app.fileFn.definePolicy('doc', { contentTypes: ['text/plain'], visibility: 'private', storagePath });
    const text = 'finalized, never published';
    const { uploadSessionId } = await app.stage('user_a', CLIENT_ID, text);
    const key = `${(await rawSession(database, uploadSessionId))!.storageKey}${suffix}`;
    // A completion wrote its object, then crashed before publishing it.
    app.fixture.objects.set(key, Buffer.from(text));
    await database.update({
      model: 'uploadSessions',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }],
      data: { status: 'completing', completionClaim: '2020-01-01T00:00:00.000Z test01 retake' },
      namespace: 'filefn',
    });
    await expire(database, uploadSessionId);

    const deleteObject = app.fixture.storage.deleteObject.bind(app.fixture.storage);
    let importAttempt: unknown;
    app.fixture.storage.deleteObject = async (input) => {
      if (input.key === key) {
        importAttempt = await app.fileFn.services.files.importObject({
          storageKey: key,
          principalId: 'user_a',
          tenantId: null,
          fileName: 'note.txt',
          mimeType: 'text/plain',
          size: Buffer.byteLength(text),
          policy: 'doc',
        }).catch((error: unknown) => error);
      }
      return deleteObject(input);
    };

    expect(await app.fileFn.services.uploads.cleanupExpiredSessions()).toMatchObject({ deletedSessions: 1 });
    expect(importAttempt).toMatchObject({ code: 'FILEFN_INVALID_REQUEST', details: { field: 'storageKey' } });
    expect(app.fixture.objects.has(key)).toBe(false);
    for (const model of ['files', 'fileVersions']) {
      expect(await database.findMany({ model, where: [], namespace: 'filefn' })).toEqual([]);
    }
  });

  it('refuses an import of a stitched object without a version ID in its key while the sweep deletes it', async () => {
    const database = memoryAdapter();
    const app = createApp({ mode: 'proxy', database });
    const { uploadSessionId } = await app.stage('user_a', CLIENT_ID, STITCHED);
    // A refused session from before per-version keys, whose retake stitched an object.
    const nonce = '0'.repeat(12);
    const storageKey = 'legacy/ver_test0001_test01-note.txt';
    await database.update({
      model: 'uploadSessions',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }],
      data: { storageKey, completionVersionId: null, status: 'refused', completionClaim: `2020-01-01T00:00:00.000Z ${nonce} retake` },
      namespace: 'filefn',
    });
    await expire(database, uploadSessionId);
    const key = stitchKey(storageKey, nonce);
    app.fixture.objects.set(key, Buffer.from(STITCHED));
    const deleteObject = app.fixture.storage.deleteObject.bind(app.fixture.storage);
    let importAttempt: unknown;
    app.fixture.storage.deleteObject = async (input) => {
      if (input.key === key) importAttempt = await app.fileFn.services.files.importObject(importOf(key)).catch((error: unknown) => error);
      return deleteObject(input);
    };

    await app.fileFn.services.uploads.cleanupExpiredSessions();
    expect(importAttempt).toMatchObject({ code: 'FILEFN_INVALID_REQUEST', details: { field: 'storageKey' } });
    expect(app.fixture.objects.has(key)).toBe(false);
    expect(await database.findMany({ model: 'files', where: [], namespace: 'filefn' })).toEqual([]);
  });

  const importOf = (storageKey: string) => ({
    storageKey, principalId: 'user_b', tenantId: null, fileName: 'imported.txt', mimeType: 'text/plain', size: STITCHED.length, policy: 'doc',
  });

  const OLD_KEY = 'legacy/ver_test0001_test01-note.txt';

  /** Gives a session the key of one from before server 0.4.1: without a version ID, so a host can import it. */
  async function useOldKey(database: Adapter, objects: Map<string, Uint8Array>, uploadSessionId: string, data: Record<string, unknown>) {
    const { storageKey: current } = (await rawSession(database, uploadSessionId))!;
    await database.update({
      model: 'uploadSessions',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }],
      data: { storageKey: OLD_KEY, ...data },
      namespace: 'filefn',
    });
    for (const [key, bytes] of [...objects].filter(([name]) => name.startsWith(current))) {
      objects.delete(key);
      objects.set(key.replace(current, OLD_KEY), bytes);
    }
  }

  /** An earlier FileFn's dedup pointed the session's publication at another upload's object; the call then stopped. */
  async function publishDuplicateOf(database: Adapter, uploadSessionId: string, source: { uploadSessionId: string }, unusedKeys: string[]) {
    const { completionVersionId: versionId } = (await rawSession(database, uploadSessionId))!;
    const { storageKey } = (await rawSession(database, source.uploadSessionId))!;
    await database.update({
      model: 'uploadSessions',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }],
      data: {
        status: 'publishing',
        fileId: CLIENT_ID,
        completionClaim: '2020-01-01T00:00:00.000Z testduplicate',
        completionPublication: { versionId, storageKey, storageTarget: 'durable', checksumSha256Base64: null, baseVersionId: null, unusedKeys },
      },
      namespace: 'filefn',
    });
  }

  /** Imports `key` whenever a delete of it starts: after the lookup that found it unused. */
  function importBeforeDelete(app: ReturnType<typeof createApp>, key: string) {
    const { storage } = app.fixture;
    const importKey = () => app.fileFn.services.files.importObject(importOf(key));
    const deleteObject = storage.deleteObject.bind(storage);
    storage.deleteObject = async (input) => {
      if (input.key === key) await importKey();
      return deleteObject(input);
    };
    return importKey;
  }

  it.each([
    ['proxy', 'plain', ''],
    ['multipart', 'plain', ''],
    ['proxy', 'part', '.part1'],
  ] as const)('completion keeps the unused %s object under the %s key of an old session, which an import may use', async (mode, kind, suffix) => {
    const database = memoryAdapter();
    const app = createApp({ mode, database, dedup: true });
    const { objects } = app.fixture;
    const source = await app.stage('user_a', 'file_dedupSource001', STITCHED);
    expect((await source.complete()).status).toBe(200);
    const staged = await app.stage('user_a', CLIENT_ID, STITCHED);
    if (kind === 'plain') await publishDuplicateOf(database, staged.uploadSessionId, source, [OLD_KEY]);
    await useOldKey(database, objects, staged.uploadSessionId, { completionVersionId: null });
    if (kind === 'plain') objects.set(OLD_KEY, Buffer.from(STITCHED));
    const key = `${OLD_KEY}${suffix}`;
    const importKey = importBeforeDelete(app, key);

    expect((await staged.complete()).status).toBe(200);
    const versions = await database.findMany({
      model: 'fileVersions',
      where: [{ field: 'storageKey', operator: 'eq', value: key }],
      namespace: 'filefn',
    });
    expect(versions, 'the completion published the stored duplicate, not this object').toEqual([]);
    expect(objects.has(key)).toBe(true);
    await expect(importKey()).resolves.toMatchObject({ created: true });
  });

  it('the sweep keeps the object of an old session that an abort ended after its completion recorded a version', async () => {
    const database = memoryAdapter();
    const app = createApp({ mode: 'multipart', database });
    const { objects } = app.fixture;
    const staged = await app.stage('user_a', CLIENT_ID, STITCHED);
    await useOldKey(database, objects, staged.uploadSessionId, { status: 'aborted', completionVersionId: 'ver_test0001_test01', storageUploadId: null });
    objects.set(OLD_KEY, Buffer.from(STITCHED));
    await expire(database, staged.uploadSessionId);
    const importKey = importBeforeDelete(app, OLD_KEY);

    await app.fileFn.services.uploads.cleanupExpiredSessions();
    expect(await rawSession(database, staged.uploadSessionId)).toBeNull();
    expect(objects.has(OLD_KEY)).toBe(true);
    await expect(importKey()).resolves.toMatchObject({ created: true });
  });

  /**
   * A multipart session as server 0.4.0 could leave it: a part request racing its
   * completion set it back to in_progress after the completion had recorded a version,
   * and the file has since been replaced. Its plain key now holds another old upload's
   * object, which has a different size and which nothing uses.
   */
  async function reopenedOldSession() {
    const database = memoryAdapter();
    const app = createApp({ mode: 'multipart', database });
    const { objects, storage } = app.fixture;
    const staged = await app.stage('user_a', CLIENT_ID, 'the first content of this file');
    expect((await (await app.stage('user_a', CLIENT_ID, 'its replacement')).complete()).status).toBe(200);
    await useOldKey(database, objects, staged.uploadSessionId, { completionVersionId: 'ver_test0001_test01' });
    objects.set(OLD_KEY, Buffer.from(STITCHED));
    storage.completeMultipartUpload = async () => {
      throw Object.assign(new Error('test-upload-already-completed'), { name: 'NoSuchUpload' });
    };
    const importKey = importBeforeDelete(app, OLD_KEY);
    const expectKept = async () => {
      expect(objects.has(OLD_KEY)).toBe(true);
      await expect(importKey()).resolves.toMatchObject({ created: true });
    };
    return { app, database, staged, expectKept };
  }

  it('a completion refused on its size keeps the object at the key of a reopened old session', async () => {
    const { staged, expectKept } = await reopenedOldSession();
    expect((await staged.complete()).status).toBe(409);
    await expectKept();
  });

  it('the sweep keeps the object at the key of a reopened old session a completion call ended as expired', async () => {
    const { app, database, staged, expectKept } = await reopenedOldSession();
    await expire(database, staged.uploadSessionId);
    expect((await staged.complete()).status).toBe(410);
    expect((await rawSession(database, staged.uploadSessionId))!.status).toBe('refused');
    await app.fileFn.services.uploads.cleanupExpiredSessions();
    expect(await rawSession(database, staged.uploadSessionId)).toBeNull();
    await expectKept();
  });

  it('the sweep deletes the stitched object of a reopened old session and keeps the one at its plain key', async () => {
    const database = memoryAdapter();
    const app = createApp({ mode: 'proxy', database });
    const { objects } = app.fixture;
    const staged = await app.stage('user_a', CLIENT_ID, STITCHED);
    const nonce = '0'.repeat(12);
    await useOldKey(database, objects, staged.uploadSessionId, {
      completionVersionId: 'ver_test0001_test01',
      completionClaim: `${new Date(0).toISOString()} ${nonce} retake`,
    });
    for (const key of [OLD_KEY, stitchKey(OLD_KEY, nonce)]) objects.set(key, Buffer.from(STITCHED));
    await expire(database, staged.uploadSessionId);

    await app.fileFn.services.uploads.cleanupExpiredSessions();
    expect(await rawSession(database, staged.uploadSessionId)).toBeNull();
    expect(objects.has(stitchKey(OLD_KEY, nonce))).toBe(false);
    expect(objects.has(OLD_KEY)).toBe(true);
  });

  /** The `files` row an import of `storageKey` wrote before importObject refused upload keys. */
  async function seedImportFileRow(database: Adapter, storageKey: string, fileId: string, versionId = deriveImportId('ver', storageRef('durable', storageKey))) {
    const now = new Date().toISOString();
    await database.create({
      model: 'files',
      data: {
        fileId,
        currentVersionId: versionId,
        ownerId: 'user_b',
        tenantId: null,
        policy: 'doc',
        visibility: 'private',
        name: 'imported.txt',
        mimeType: 'text/plain',
        size: STITCHED.length,
        metadata: {},
        createdAt: now,
        updatedAt: now,
      },
      namespace: 'filefn',
    });
    return versionId;
  }

  /** The version row that publishes such an import. */
  async function publishSeededImport(database: Adapter, storageKey: string, fileId: string, versionId: string) {
    await database.create({
      model: 'fileVersions',
      data: {
        versionId,
        fileId,
        storageKey,
        mimeType: 'text/plain',
        size: STITCHED.length,
        checksumSha256Base64: null,
        createdAt: new Date().toISOString(),
      },
      namespace: 'filefn',
    });
  }

  const STITCHED = 'stitched bytes';
  const IMPORT_ID = 'file_stitchedImport1';

  /**
   * A proxy session whose two retakes each stitched an object and then
   * crashed. `lookups` records the models read without a condition: the whole
   * tables a reference lookup reads.
   */
  async function sessionWithTwoStitches() {
    const lookups: string[] = [];
    const base = memoryAdapter();
    const database = {
      ...base,
      async findMany(params: Parameters<Adapter['findMany']>[0]) {
        if (!params.where?.length) lookups.push(params.model);
        return base.findMany(params);
      },
    } as Adapter;
    const storageFixture = createStorage('proxy');
    const app = createApp({ mode: 'proxy', database, storageFixture });
    const session = await app.stage('user_a', CLIENT_ID, STITCHED);
    const key = (await rawSession(database, session.uploadSessionId))!.storageKey;
    const usedKey = `${key}.ctestused`;
    const unusedKey = `${key}.ctestunused`;
    for (const stitched of [usedKey, unusedKey]) storageFixture.objects.set(stitched, Buffer.from(STITCHED));
    const setSession = (data: Record<string, unknown>) => database.update({
      model: 'uploadSessions',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }],
      data,
      namespace: 'filefn',
    });
    await setSession({ status: 'in_progress', completionClaim: '2020-01-01T00:00:00.000Z testunused retake testused' });
    return { database, storageFixture, app, session, key, usedKey, unusedKey, setSession, lookups };
  }

  /** The same, with a published import of one of the two objects. */
  async function sessionWithImportedStitch() {
    const staged = await sessionWithTwoStitches();
    const versionId = await seedImportFileRow(staged.database, staged.usedKey, IMPORT_ID);
    await publishSeededImport(staged.database, staged.usedKey, IMPORT_ID, versionId);
    const expectOnlyImportKept = async () => {
      expect(staged.storageFixture.objects.has(staged.unusedKey)).toBe(false);
      expect(await staged.app.readBytes(IMPORT_ID, 'user_b')).toBe(STITCHED);
    };
    return { ...staged, expectOnlyImportKept };
  }

  const ONE_LOOKUP = ['fileArtifacts', 'fileVersions', 'files'];

  it.each(['in_progress', 'refused'])('keeps a stitched object a published import uses when its %s session expires, and deletes the unused one', async (status) => {
    const { database, app, session, setSession, lookups, expectOnlyImportKept } = await sessionWithImportedStitch();
    await setSession({ status });
    await expire(database, session.uploadSessionId);

    lookups.length = 0;
    expect(await app.fileFn.services.uploads.cleanupExpiredSessions()).toMatchObject({ deletedSessions: 1 });
    await expectOnlyImportKept();
    // The import owns the object: nothing is left for the session to record.
    expect(await rawSession(database, session.uploadSessionId)).toBeNull();
    expect(lookups.filter((model) => ONE_LOOKUP.includes(model)).sort()).toEqual(ONE_LOOKUP);
  });

  it('keeps a proxy stitched object referenced by a pre-upgrade import when the original file is deleted and the sweep runs', async () => {
    const { app, usedKey, storageFixture, setSession } = await sessionWithImportedStitch();
    await setSession({ expiresAt: new Date(Date.now() - 1000).toISOString() });
    // The file exists through another, published upload; deleting it ends the replacement.
    expect((await (await app.stage('user_a', CLIENT_ID, 'published')).complete()).status).toBe(200);
    await app.fileFn.services.files.deleteFile(CLIENT_ID, { principalId: 'user_a' });
    await app.fileFn.services.uploads.cleanupExpiredSessions();
    expect(storageFixture.objects.has(usedKey)).toBe(true);
    expect(await app.readBytes(IMPORT_ID, 'user_b')).toBe(STITCHED);
  });

  it.each(['abort', 'completion'] as const)('keeps a stitched object a published import uses on %s, with one lookup for every stitched key', async (end) => {
    const { app, session, lookups, expectOnlyImportKept } = await sessionWithImportedStitch();
    lookups.length = 0;
    if (end === 'abort') {
      await app.fileFn.services.uploads.abortSession(session.uploadSessionId, { principalId: 'user_a' }, session.token);
    } else {
      expect((await session.complete()).status).toBe(200);
      expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe(STITCHED);
    }
    await expectOnlyImportKept();
    expect(lookups.sort()).toEqual(ONE_LOOKUP);
  });

  it('keeps a stitched object a published import uses when a rival\'s file refuses the publication, with one lookup for every key', async () => {
    const { database, app, session, key, unusedKey, usedKey, setSession, lookups, expectOnlyImportKept } = await sessionWithImportedStitch();
    const { completionVersionId } = (await database.findOne<{ completionVersionId: string }>({
      model: 'uploadSessions', where: [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }], namespace: 'filefn',
    }))!;
    // Decided while the file did not exist; another principal created it before the rows were written.
    await setSession({
      status: 'publishing',
      completionPublication: { versionId: completionVersionId, storageKey: unusedKey, checksumSha256Base64: null, baseVersionId: null, unusedKeys: [key, usedKey] },
    });
    await seedImportFileRow(database, 'external/rival.txt', CLIENT_ID);

    lookups.length = 0;
    expect((await session.complete()).status).toBe(403);
    await expectOnlyImportKept();
    expect(await rawSession(database, session.uploadSessionId)).toMatchObject({ status: 'refused' });
    expect(lookups.sort()).toEqual(ONE_LOOKUP);
  });

  it.each([{ imported: false }, { imported: true }])('after a failed completion deletes the object it stitched straight away, unless an import uses it (imported: $imported)', async ({ imported }) => {
    const { database, storageFixture, app, session, key, usedKey, unusedKey } = await sessionWithTwoStitches();
    const stat = storageFixture.storage.statObject!.bind(storageFixture.storage);
    let stitchedKey: string | undefined;
    storageFixture.storage.statObject = async (input) => {
      if (!input.key.startsWith(`${key}.c`)) return stat(input);
      stitchedKey = input.key;
      if (imported) await publishSeededImport(database, stitchedKey, IMPORT_ID, await seedImportFileRow(database, stitchedKey, IMPORT_ID));
      throw new Error('test-stitched-object-stat-failed');
    };

    expect((await session.complete()).status).toBe(500);
    expect(stitchedKey).toBeDefined();
    expect([usedKey, unusedKey]).not.toContain(stitchedKey);
    expect(storageFixture.objects.has(stitchedKey!)).toBe(imported);
    expect(await rawSession(database, session.uploadSessionId)).toMatchObject({ status: 'in_progress' });

    storageFixture.storage.statObject = stat;
    expect((await session.complete()).status).toBe(200);
    expect(storageFixture.objects.has(stitchedKey!)).toBe(imported);
    if (imported) expect(await app.readBytes(IMPORT_ID, 'user_b')).toBe(STITCHED);
  });

  it('refuses a retake whose stitched object has the wrong size after one lookup, and deletes every object but the imported one', async () => {
    const { database, storageFixture, session, key, lookups, expectOnlyImportKept } = await sessionWithImportedStitch();
    storageFixture.objects.set(key, Buffer.from(STITCHED));
    const stat = storageFixture.storage.statObject!.bind(storageFixture.storage);
    storageFixture.storage.statObject = async (input) => ({
      ...(await stat(input)),
      ...(input.key.startsWith(`${key}.c`) ? { size: STITCHED.length + 1 } : {}),
    });

    lookups.length = 0;
    expect((await session.complete()).status).toBe(409);
    expect(lookups.sort()).toEqual(ONE_LOOKUP);
    await expectOnlyImportKept();
    expect([...storageFixture.objects.keys()].filter((stored) => stored.startsWith(key))).toHaveLength(1);
    expect(await rawSession(database, session.uploadSessionId)).toMatchObject({ status: 'refused' });
    expect(await fileRows(database, CLIENT_ID)).toHaveLength(0);
  });

  it('refuses a retake that a rival\'s file overtook while it stitched, after one lookup', async () => {
    const { database, storageFixture, session, key, lookups, expectOnlyImportKept } = await sessionWithImportedStitch();
    const stat = storageFixture.storage.statObject!.bind(storageFixture.storage);
    let rivalCreated = false;
    storageFixture.storage.statObject = async (input) => {
      if (input.key.startsWith(`${key}.c`) && !rivalCreated) {
        rivalCreated = true;
        await seedImportFileRow(database, 'external/rival.txt', CLIENT_ID);
      }
      return stat(input);
    };

    lookups.length = 0;
    expect((await session.complete()).status).toBe(403);
    expect(rivalCreated).toBe(true);
    expect(lookups.sort()).toEqual(ONE_LOOKUP);
    await expectOnlyImportKept();
    expect([...storageFixture.objects.keys()].filter((stored) => stored.startsWith(key))).toHaveLength(1);
    expect(await rawSession(database, session.uploadSessionId)).toMatchObject({ status: 'refused' });
  });

  it.each([
    { refusal: 'the wrong size', retake: false, status: 409 },
    { refusal: 'the wrong size', retake: true, status: 409 },
    { refusal: 'a rival\'s file', retake: false, status: 403 },
    { refusal: 'a rival\'s file', retake: true, status: 403 },
  ])('deletes the object a refused completion stitched where it wrote it, though the policy moved meanwhile ($refusal, retake: $retake)', async ({ refusal, retake, status }) => {
    const { database, storageFixture, app, session, key, setSession, lookups } = await sessionWithTwoStitches();
    if (!retake) await setSession({ completionClaim: null });
    const { statObject, deleteObject } = storageFixture.storage;
    let written: string | undefined;
    storageFixture.storage.statObject = async (input) => {
      const stat = await statObject!.call(storageFixture.storage, input);
      if (input.key.includes('.part')) return stat;
      if (written === undefined) {
        written = input.key;
        app.fileFn.definePolicy('doc', { contentTypes: ['text/plain'], visibility: 'private', storageTarget: 'temporary' });
        if (refusal !== 'the wrong size') await seedImportFileRow(database, 'external/rival.txt', CLIENT_ID);
      }
      return refusal === 'the wrong size' ? { ...stat, size: stat.size + 1 } : stat;
    };
    // The fixture has one bucket, so a delete on another target is dropped here.
    storageFixture.storage.deleteObject = async (input) => {
      if (input.target === 'durable') await deleteObject.call(storageFixture.storage, input);
    };

    lookups.length = 0;
    expect((await session.complete()).status).toBe(status);
    expect(written!.startsWith(`${key}.c`)).toBe(retake);
    expect(storageFixture.objects.has(written!)).toBe(false);
    expect(lookups.sort()).toEqual(ONE_LOOKUP);
    expect(await rawSession(database, session.uploadSessionId)).toMatchObject({ status: 'refused' });
  });

  it('deletes the unused objects of a completed upload where it wrote its own, though the policy moved meanwhile', async () => {
    const { storageFixture, app, session, unusedKey, expectOnlyImportKept } = await sessionWithImportedStitch();
    const stat = storageFixture.storage.statObject!.bind(storageFixture.storage);
    storageFixture.storage.statObject = async (input) => {
      app.fileFn.definePolicy('doc', { contentTypes: ['text/plain'], visibility: 'private', storageTarget: 'temporary' });
      return stat(input);
    };
    const deleted = vi.spyOn(storageFixture.storage, 'deleteObject');
    expect((await session.complete()).status).toBe(200);
    expect(deleted).toHaveBeenCalledWith({ key: unusedKey, target: 'durable' });
    await expectOnlyImportKept();
  });

  it('deletes the object a completion stitched after another call refused the session', async () => {
    const { database, storageFixture, session, key, setSession } = await sessionWithTwoStitches();
    let written: string | undefined;
    const stat = storageFixture.storage.statObject!.bind(storageFixture.storage);
    storageFixture.storage.statObject = async (input) => {
      if (!input.key.startsWith(`${key}.c`)) return stat(input);
      written = input.key;
      // Refused, and cleaned up by the sweep, before this call finished writing.
      await setSession({ status: 'refused', completionClaim: '2020-01-01T00:00:00.000Z testother retake' });
      throw new Error('test-stitched-object-stat-failed');
    };
    expect((await session.complete()).status).toBe(500);
    expect(written).toBeDefined();
    expect(storageFixture.objects.has(written!)).toBe(false);
  });

  it('returns the recorded result when another call completes the upload while this one deletes its stitched object', async () => {
    const { database, storageFixture, session, key, setSession } = await sessionWithTwoStitches();
    const { completionVersionId } = (await database.findOne<{ completionVersionId: string }>({
      model: 'uploadSessions', where: [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }], namespace: 'filefn',
    }))!;
    let written: string | undefined;
    const stat = storageFixture.storage.statObject!.bind(storageFixture.storage);
    storageFixture.storage.statObject = async (input) => {
      if (!input.key.startsWith(`${key}.c`)) return stat(input);
      written = input.key;
      throw new Error('test-stitched-object-stat-failed');
    };
    const { deleteObject } = storageFixture.storage;
    storageFixture.storage.deleteObject = async (input) => {
      if (input.key === written) {
        await setSession({
          status: 'completed',
          completionClaim: '2020-01-01T00:00:00.000Z testwinner retake',
          completionPublication: { versionId: completionVersionId, storageKey: `${key}.ctestwinner`, checksumSha256Base64: null, baseVersionId: null, unusedKeys: [] },
        });
      }
      return deleteObject.call(storageFixture.storage, input);
    };
    expect(await session.complete()).toMatchObject({ status: 200, json: { data: { versionId: completionVersionId } } });
    expect(storageFixture.objects.has(written!)).toBe(false);
  });

  it.each(['before', 'during'])('keeps a stitched object a published import uses when the policy moves to another target %s the lookup', async (when) => {
    const { database, storageFixture, app, session, usedKey, unusedKey } = await sessionWithImportedStitch();
    // The import's file is on a policy of its own; the session's stays put.
    await database.update({
      model: 'files', where: [{ field: 'fileId', operator: 'eq', value: IMPORT_ID }], data: { policy: 'test-import-policy' }, namespace: 'filefn',
    });
    const move = () => app.fileFn.definePolicy('test-import-policy', { storageTarget: 'temporary' });
    app.fileFn.definePolicy('test-import-policy', { storageTarget: 'durable' });
    if (when === 'before') move();
    const findMany = database.findMany.bind(database);
    const spy = vi.spyOn(database, 'findMany').mockImplementation((params) => {
      if (params.model === 'fileVersions') move();
      return findMany(params);
    });
    await app.fileFn.services.uploads.abortSession(session.uploadSessionId, { principalId: 'user_a' }, session.token);
    spy.mockRestore();
    expect(storageFixture.objects.has(usedKey)).toBe(true);
    expect(storageFixture.objects.has(unusedKey)).toBe(false);
  });

  it('keeps the first attempt\'s object when a published import uses it and a retake publishes its own', async () => {
    const { database, storageFixture, app, session, key } = await sessionWithTwoStitches();
    storageFixture.objects.set(key, Buffer.from(STITCHED));
    // The first attempt crashed after it stitched; the retake records no earlier one.
    await database.update({
      model: 'uploadSessions',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }],
      data: { completionClaim: '2020-01-01T00:00:00.000Z testfirst' },
      namespace: 'filefn',
    });
    await publishSeededImport(database, key, IMPORT_ID, await seedImportFileRow(database, key, IMPORT_ID));

    expect((await session.complete()).status).toBe(200);
    expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe(STITCHED);
    expect(await app.readBytes(IMPORT_ID, 'user_b')).toBe(STITCHED);
  });

  it('keeps the first attempt\'s object when a published import uses it and another call finishes the publication', async () => {
    const { database, storageFixture, app, session, key, setSession } = await sessionWithTwoStitches();
    const { completionVersionId } = (await database.findOne<{ completionVersionId: string }>({
      model: 'uploadSessions', where: [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }], namespace: 'filefn',
    }))!;
    for (const stored of [key, 'test/shared-object']) storageFixture.objects.set(stored, Buffer.from(STITCHED));
    // Dedup pointed the first attempt at another upload's object; the call then crashed.
    await setSession({
      status: 'publishing',
      completionClaim: '2020-01-01T00:00:00.000Z testfirst',
      completionPublication: { versionId: completionVersionId, storageKey: 'test/shared-object', checksumSha256Base64: null, baseVersionId: null, unusedKeys: [key] },
    });
    await publishSeededImport(database, key, IMPORT_ID, await seedImportFileRow(database, key, IMPORT_ID));

    expect((await session.complete()).status).toBe(200);
    expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe(STITCHED);
    expect(await app.readBytes(IMPORT_ID, 'user_b')).toBe(STITCHED);
  });

  it.each([{ imported: true }, { imported: false }])('checks the object a failed direct completion finalized before dedup leaves it unused (imported: $imported)', async ({ imported }) => {
    const database = memoryAdapter();
    const storageFixture = createStorage('multipart');
    const app = createApp({ mode: 'multipart', database, storageFixture, dedup: true });
    const source = await app.stage('user_a', 'file_dedupSource001', STITCHED);
    expect((await source.complete()).status).toBe(200);
    const session = await app.stage('user_a', CLIENT_ID, STITCHED);
    const { storageKey: key } = (await rawSession(database, session.uploadSessionId))!;
    const statObject = vi.spyOn(storageFixture.storage, 'statObject').mockRejectedValue(new Error('test-finalized-object-stat-failed'));
    expect((await session.complete()).status).toBe(500);
    statObject.mockRestore();
    expect(storageFixture.objects.has(key)).toBe(true);
    if (imported) await publishSeededImport(database, key, IMPORT_ID, await seedImportFileRow(database, key, IMPORT_ID));
    await publishDuplicateOf(database, session.uploadSessionId, source, [key]);

    expect((await session.complete()).status).toBe(200);
    expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe(STITCHED);
    expect(storageFixture.objects.has(key)).toBe(imported);
    if (imported) expect(await app.readBytes(IMPORT_ID, 'user_b')).toBe(STITCHED);
  });

  it.each(['lookup', 'delete'])('deletes the unused stitched objects of a completed upload in the next sweep when their %s failed', async (failure) => {
    const { database, storageFixture, session, app, usedKey, unusedKey, expectOnlyImportKept } = await sessionWithImportedStitch();
    const findMany = database.findMany.bind(database);
    const spy = vi.spyOn(database, 'findMany').mockImplementation(async (params) => {
      if (failure === 'lookup' && params.model === 'fileVersions' && !params.where?.length) throw new Error('test-lookup-failed');
      return findMany(params);
    });
    if (failure === 'delete') storageFixture.deleteFailures.set(unusedKey, 1);
    expect((await session.complete()).status).toBe(200);
    spy.mockRestore();
    expect(storageFixture.objects.has(usedKey) && storageFixture.objects.has(unusedKey)).toBe(true);

    await app.fileFn.services.uploads.cleanupExpiredSessions();
    await expectOnlyImportKept();
    expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe(STITCHED);
    expect(await database.findMany({ model: 'uploadParts', where: [], namespace: 'filefn' })).toEqual([]);
  });

  it('finishes every expired publication in a sweep with one lookup, and deletes their unused objects', async () => {
    const { database, storageFixture, app, session, key, usedKey, unusedKey, setSession, lookups, expectOnlyImportKept } = await sessionWithImportedStitch();
    const other = await app.stage('user_a', 'file_otherPublishing1', STITCHED);
    const otherKey = (await rawSession(database, other.uploadSessionId))!.storageKey;
    const publish = async (uploadSessionId: string, storageKey: string, unusedKeys: string[]) => {
      storageFixture.objects.set(storageKey, Buffer.from(STITCHED));
      const row = (await database.findOne<{ completionVersionId: string }>({
        model: 'uploadSessions', where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }], namespace: 'filefn',
      }))!;
      await database.update({
        model: 'uploadSessions',
        where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }],
        data: {
          status: 'publishing',
          completionClaim: '2020-01-01T00:00:00.000Z testpublished retake',
          completionPublication: { versionId: row.completionVersionId, storageKey, checksumSha256Base64: null, baseVersionId: null, unusedKeys },
        },
        namespace: 'filefn',
      });
      await expire(database, uploadSessionId);
    };
    storageFixture.objects.set(`${otherKey}.ctestleft`, Buffer.from(STITCHED));
    await publish(session.uploadSessionId, `${key}.ctestpublished`, [key, usedKey, unusedKey]);
    await publish(other.uploadSessionId, `${otherKey}.ctestpublished`, [otherKey, `${otherKey}.ctestleft`]);

    lookups.length = 0;
    await app.fileFn.services.uploads.cleanupExpiredSessions();
    expect(lookups.filter((model) => ONE_LOOKUP.includes(model)).sort()).toEqual(ONE_LOOKUP);
    await expectOnlyImportKept();
    expect(storageFixture.objects.has(`${otherKey}.ctestleft`)).toBe(false);
    for (const fileId of [CLIENT_ID, 'file_otherPublishing1']) expect(await app.readBytes(fileId, 'user_a')).toBe(STITCHED);
  });

  it('deletes the unused object of an expired direct publication the sweep finishes, without part rows to find it by', async () => {
    const { database, storageFixture, app, session, key } = await releasedFinalizedSession();
    const { completionVersionId } = (await database.findOne<{ completionVersionId: string }>({
      model: 'uploadSessions', where: [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }], namespace: 'filefn',
    }))!;
    // Dedup pointed the version at another upload's object.
    storageFixture.objects.set('test/shared-object', storageFixture.objects.get(key)!);
    await database.deleteMany({
      model: 'uploadParts', where: [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }], namespace: 'filefn',
    });
    await database.update({
      model: 'uploadSessions',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }],
      data: {
        status: 'publishing',
        completionPublication: { versionId: completionVersionId, storageKey: 'test/shared-object', checksumSha256Base64: null, baseVersionId: null, unusedKeys: [key] },
      },
      namespace: 'filefn',
    });
    await app.fileFn.services.uploads.cleanupExpiredSessions();
    expect(storageFixture.objects.has(key)).toBe(false);
    expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('finalized bytes need cleanup');
  });

  describe('an unfinished import of an upload object (its files row, without its version)', () => {
    /** An expired session whose object `importedKey` an import has claimed; `status` null keeps the session as it is. */
    async function claimedByImport(kind: 'finalized' | 'stitched', status: 'refused' | null) {
      const staged = kind === 'finalized'
        ? await releasedFinalizedSession().then((released) => ({ ...released, importedKey: released.key }))
        : await sessionWithTwoStitches().then((stitched) => ({ ...stitched, importedKey: stitched.usedKey }));
      await staged.database.update({
        model: 'uploadSessions',
        where: [{ field: 'uploadSessionId', operator: 'eq', value: staged.session.uploadSessionId }],
        data: { ...(status ? { status } : {}), expiresAt: new Date(Date.now() - 1000).toISOString() },
        namespace: 'filefn',
      });
      const versionId = await seedImportFileRow(staged.database, staged.importedKey, IMPORT_ID);
      const sweep = () => staged.app.fileFn.services.uploads.cleanupExpiredSessions();
      expect(await sweep()).toMatchObject({ deletedSessions: 0 });
      expect(staged.storageFixture.objects.has(staged.importedKey)).toBe(true);
      expect(await rawSession(staged.database, staged.session.uploadSessionId)).toMatchObject({ status: status ?? 'aborted' });
      return { ...staged, versionId, sweep };
    }

    it.each([
      { kind: 'finalized', status: null },
      { kind: 'finalized', status: 'refused' },
      { kind: 'stitched', status: null },
      { kind: 'stitched', status: 'refused' },
    ] as const)('keeps a $kind object and its session (refused: $status) until the import is deleted, then removes both', async ({ kind, status }) => {
      const { database, storageFixture, app, session, importedKey, sweep } = await claimedByImport(kind, status);
      await app.fileFn.services.files.deleteFile(IMPORT_ID, { principalId: 'user_b' });
      expect(await sweep()).toMatchObject({ deletedSessions: 1 });
      expect(storageFixture.objects.has(importedKey)).toBe(false);
      expect(await rawSession(database, session.uploadSessionId)).toBeNull();
    });

    it.each(['finalized', 'stitched'] as const)('keeps a %s object and drops its session once the import publishes', async (kind) => {
      const { database, storageFixture, app, session, importedKey, versionId, sweep } = await claimedByImport(kind, null);
      // The same owner resumes the import.
      const size = storageFixture.objects.get(importedKey)!.byteLength;
      expect(await app.fileFn.services.files.importObject({
        storageKey: importedKey, fileId: IMPORT_ID, principalId: 'user_b', tenantId: null, fileName: 'imported.txt', mimeType: 'text/plain', size, policy: 'doc',
      })).toMatchObject({ created: true, version: { versionId, storageKey: importedKey } });
      expect(await sweep()).toMatchObject({ deletedSessions: 1 });
      expect(await rawSession(database, session.uploadSessionId)).toBeNull();
      expect(Buffer.from(await app.readBytes(IMPORT_ID, 'user_b'))).toHaveLength(size);
    });

    it.each(['abort', 'completion'] as const)('keeps the object on %s too', async (end) => {
      const { database, storageFixture, app, session, usedKey, unusedKey } = await sessionWithTwoStitches();
      await seedImportFileRow(database, usedKey, IMPORT_ID);
      if (end === 'abort') await app.fileFn.services.uploads.abortSession(session.uploadSessionId, { principalId: 'user_a' }, session.token);
      else expect((await session.complete()).status).toBe(200);
      expect(storageFixture.objects.has(usedKey)).toBe(true);
      expect(storageFixture.objects.has(unusedKey)).toBe(false);
      expect(await rawSession(database, session.uploadSessionId)).toMatchObject({ status: end === 'abort' ? 'aborted' : 'completed' });
      // Once the import is gone, the next sweep deletes the object.
      await app.fileFn.services.files.deleteFile(IMPORT_ID, { principalId: 'user_b' });
      if (end === 'abort') await expire(database, session.uploadSessionId);
      await app.fileFn.services.uploads.cleanupExpiredSessions();
      expect(storageFixture.objects.has(usedKey)).toBe(false);
    });

    it('keeps an object the import claimed on a target the session\'s policy no longer names', async () => {
      const { database, storageFixture, app, session, usedKey, unusedKey } = await sessionWithTwoStitches();
      await seedImportFileRow(database, usedKey, IMPORT_ID);
      await database.update({
        model: 'files', where: [{ field: 'fileId', operator: 'eq', value: IMPORT_ID }], data: { policy: 'test-import-policy' }, namespace: 'filefn',
      });
      app.fileFn.definePolicy('test-import-policy', { storageTarget: 'durable' });
      app.fileFn.definePolicy('doc', { contentTypes: ['text/plain'], visibility: 'private', storageTarget: 'temporary' });
      await app.fileFn.services.uploads.abortSession(session.uploadSessionId, { principalId: 'user_a' }, session.token);
      expect(storageFixture.objects.has(usedKey)).toBe(true);
      expect(storageFixture.objects.has(unusedKey)).toBe(false);
    });

    it('keeps an object whose import publishes, and whose file moves on to a newer version, during the reference lookup', async () => {
      const { database, storageFixture, session, usedKey, unusedKey, app } = await sessionWithTwoStitches();
      await expire(database, session.uploadSessionId);
      const versionId = await seedImportFileRow(database, usedKey, IMPORT_ID);
      const findMany = database.findMany.bind(database);
      let reads = 0;
      const spy = vi.spyOn(database, 'findMany').mockImplementation(async (params) => {
        const rows = await findMany(params);
        if (!params.where?.length && ['files', 'fileVersions'].includes(params.model) && ++reads === 1) {
          await publishSeededImport(database, usedKey, IMPORT_ID, versionId);
          await publishSeededImport(database, 'external/newer.txt', IMPORT_ID, 'ver_test_newer_version');
          await database.update({
            model: 'files', where: [{ field: 'fileId', operator: 'eq', value: IMPORT_ID }], data: { currentVersionId: 'ver_test_newer_version' }, namespace: 'filefn',
          });
        }
        return rows;
      });
      expect(await app.fileFn.services.uploads.cleanupExpiredSessions()).toMatchObject({ deletedSessions: 1 });
      spy.mockRestore();
      expect(reads).toBe(2);
      expect(storageFixture.objects.has(usedKey)).toBe(true);
      expect(storageFixture.objects.has(unusedKey)).toBe(false);
    });

    it('keeps the session of a claimed object while another file uses the same key, until the claim ends', async () => {
      const { database, storageFixture, session, usedKey, app } = await sessionWithTwoStitches();
      await expire(database, session.uploadSessionId);
      await seedImportFileRow(database, usedKey, IMPORT_ID);
      // A copy of the object under the same key on another target, imported and published.
      app.fileFn.definePolicy('test-copy-policy', { storageTarget: 'temporary' });
      const copyVersionId = await seedImportFileRow(database, usedKey, 'file_importedCopy01', deriveImportId('ver', storageRef('temporary', usedKey)));
      await publishSeededImport(database, usedKey, 'file_importedCopy01', copyVersionId);
      await database.update({
        model: 'files', where: [{ field: 'fileId', operator: 'eq', value: 'file_importedCopy01' }], data: { policy: 'test-copy-policy' }, namespace: 'filefn',
      });
      const sweep = () => app.fileFn.services.uploads.cleanupExpiredSessions();
      expect(await sweep()).toMatchObject({ deletedSessions: 0 });
      expect(storageFixture.objects.has(usedKey)).toBe(true);

      for (const model of ['files', 'fileVersions']) {
        await database.deleteMany({ model, where: [{ field: 'fileId', operator: 'in', value: [IMPORT_ID, 'file_importedCopy01'] }], namespace: 'filefn' });
      }
      expect(await sweep()).toMatchObject({ deletedSessions: 1 });
      expect(storageFixture.objects.has(usedKey)).toBe(false);
    });

    it('reports the claim for the same key on every target a cleanup asks about', async () => {
      const database = memoryAdapter();
      const key = 'uploads/shared-key.txt';
      await seedImportFileRow(database, key, IMPORT_ID);
      const candidates = new Set([storageRef('durable', key), storageRef('temporary', key)]);
      const use = await findStorageRefUse({ db: database, namespace: 'filefn', anyTarget: true }, candidates);
      expect(use).toEqual({ referenced: new Set(), claimed: candidates });
    });

    /** An app that imports objects outside FileFn's upload keys. */
    function importer() {
      const database = memoryAdapter();
      const app = createApp({ mode: 'multipart', database });
      const importAs = (principalId: string, fileId: string, storageKey: string) => app.fileFn.services.files.importObject({
        storageKey, fileId, principalId, tenantId: null, fileName: 'imported.txt', mimeType: 'text/plain', size: STITCHED.length, policy: 'doc',
      });
      return { database, app, objects: app.fixture.objects, importAs };
    }

    it('neither protects nor publishes the bytes when it lost its object to another import', async () => {
      const { database, app, objects, importAs } = importer();
      const key = 'external/shared-race.txt';
      objects.set(key, Buffer.from(STITCHED));
      await importAs('user_a', 'file_importWinner1', key);
      const versionId = await seedImportFileRow(database, key, IMPORT_ID);
      const sharedVersionId = await seedImportFileRow(database, key, 'file_importShared1', 'ver_test_shared_version');
      await publishSeededImport(database, key, 'file_importShared1', sharedVersionId);

      await app.fileFn.services.files.deleteFile('file_importWinner1', { principalId: 'user_a' });
      expect(objects.has(key)).toBe(true);
      await app.fileFn.services.files.deleteFile('file_importShared1', { principalId: 'user_b' });
      expect(objects.has(key)).toBe(false);

      const claim = { ownerId: 'user_b', currentVersionId: versionId };
      expect(await fileRows(database, IMPORT_ID)).toMatchObject([claim]);
      await expect(importAs('user_b', IMPORT_ID, key)).rejects.toMatchObject({ code: 'FILEFN_IMPORT_OBJECT_NOT_FOUND' });
      expect(await versionRows(database, IMPORT_ID)).toEqual([]);
      expect(await fileRows(database, IMPORT_ID)).toMatchObject([claim]);
    });

    it('keeps the live row of another file that points at a deleted file version', async () => {
      const { database, app, objects, importAs } = importer();
      for (const key of ['external/source.txt', 'external/other.txt']) objects.set(key, Buffer.from(STITCHED));
      const deleted = await importAs('user_a', 'file_liveSource1', 'external/source.txt');
      await importAs('user_a', 'file_liveOther01', 'external/other.txt');
      await database.update({
        model: 'files',
        where: [{ field: 'fileId', operator: 'eq', value: 'file_liveOther01' }],
        data: { currentVersionId: deleted.version.versionId },
        namespace: 'filefn',
      });

      await app.fileFn.services.files.deleteFile('file_liveSource1', { principalId: 'user_a' });
      expect(await fileRows(database, 'file_liveOther01')).toMatchObject([{ ownerId: 'user_a' }]);
      expect([...objects.keys()]).toEqual(['external/other.txt']);
    });
  });

  describe('an import of an upload object that cleanup overlaps', () => {
    const NEWER_KEY = 'external/newer.txt';
    const NEWER_VERSION = 'ver_test_newer_version';
    const RESERVED = { code: 'FILEFN_INVALID_REQUEST', details: { field: 'storageKey' } };
    const byFile = [{ field: 'fileId', operator: 'eq' as const, value: IMPORT_ID }];
    const vanish = {
      replaced: async (database: Adapter) => {
        await publishSeededImport(database, NEWER_KEY, IMPORT_ID, NEWER_VERSION);
        await database.update({ model: 'files', where: byFile, data: { currentVersionId: NEWER_VERSION }, namespace: 'filefn' });
      },
      deleted: async (database: Adapter) => {
        await database.deleteMany({ model: 'files', where: byFile, namespace: 'filefn' });
      },
    };
    type Vanish = keyof typeof vanish;

    /** A session with an unfinished import of one of its two stitched objects, and the usage the import is charged. */
    async function resumable() {
      const staged = await sessionWithTwoStitches();
      const { database, storageFixture, usedKey } = staged;
      const versionId = await seedImportFileRow(database, usedKey, IMPORT_ID);
      const usage: number[] = [];
      const quota: QuotaProvider = {
        checkQuota: async () => ({ allowed: true }),
        recordUsage: async ({ bytes }) => { usage.push(bytes); },
      };
      const importer = createApp({ mode: 'proxy', database, storageFixture, quota });
      const importIt = () => importer.fileFn.services.files.importObject({ ...importOf(usedKey), fileId: IMPORT_ID });
      const expectNothingPublished = async () => {
        expect((await versionRows(database, IMPORT_ID)).map((row) => row.versionId)).not.toContain(versionId);
        expect(usage.reduce((sum, bytes) => sum + bytes, 0)).toBe(0);
      };
      /** Runs `action` once, right before the import's version row is inserted. */
      const beforeInsert = (action: () => Promise<unknown>) => {
        const create = database.create.bind(database);
        const spy = vi.spyOn(database, 'create').mockImplementation(async (params) => {
          if (params.model === 'fileVersions' && params.data.versionId === versionId) {
            spy.mockRestore();
            await action();
          }
          return create(params);
        });
      };
      return { ...staged, versionId, usage, importIt, expectNothingPublished, beforeInsert };
    }

    it.each([
      ['sweep', 'replaced'], ['sweep', 'deleted'], ['abort', 'replaced'], ['completion', 'replaced'], ['refusal', 'replaced'],
    ] as const)('fails when cleanup (%s) deletes the object before the version is inserted, its file %s', async (cleanup, move) => {
      const { database, storageFixture, app, session, key, usedKey, importIt, expectNothingPublished, beforeInsert } = await resumable();
      beforeInsert(async () => {
        await vanish[move as Vanish](database);
        if (cleanup === 'sweep') {
          await expire(database, session.uploadSessionId);
          await app.fileFn.services.uploads.cleanupExpiredSessions();
        } else if (cleanup === 'abort') {
          await app.fileFn.services.uploads.abortSession(session.uploadSessionId, { principalId: 'user_a' }, session.token);
        } else {
          const stat = storageFixture.storage.statObject!.bind(storageFixture.storage);
          storageFixture.storage.statObject = async (input) => ({
            ...(await stat(input)),
            ...(cleanup === 'refusal' && input.key.startsWith(`${key}.c`) ? { size: STITCHED.length + 1 } : {}),
          });
          expect((await session.complete()).status).toBe(cleanup === 'refusal' ? 409 : 200);
        }
        expect(storageFixture.objects.has(usedKey)).toBe(false);
      });
      await expect(importIt()).rejects.toMatchObject(RESERVED);
      await expectNothingPublished();
    });

    it.each([
      { move: 'replaced', start: 'inserts its version' }, { move: 'replaced', start: 'is tried again' },
      { move: 'deleted', start: 'inserts its version' }, { move: 'deleted', start: 'is tried again' },
    ] as const)('fails when it $start while a cleanup is stalled before its delete, its file $move', async ({ move, start }) => {
      const { database, storageFixture, app, session, usedKey, importIt, expectNothingPublished, beforeInsert } = await resumable();
      await expire(database, session.uploadSessionId);
      const { storage } = storageFixture;
      const deleteObject = storage.deleteObject.bind(storage);
      let outcome: unknown;
      const sweepAround = async (run: () => Promise<unknown>) => {
        storage.deleteObject = async (input) => {
          if (input.key === usedKey) outcome = await run();
          return deleteObject(input);
        };
        await vanish[move](database);
        await app.fileFn.services.uploads.cleanupExpiredSessions();
      };
      if (start === 'is tried again') {
        await sweepAround(() => importIt().catch((error: unknown) => error));
      } else {
        let insert!: () => void;
        const inserting = new Promise<void>((resolve) => { insert = resolve; });
        let held!: () => void;
        const atInsert = new Promise<void>((resolve) => { held = resolve; });
        beforeInsert(async () => { held(); await inserting; });
        const importing = importIt().catch((error: unknown) => error);
        await atInsert;
        await sweepAround(() => { insert(); return importing; });
      }
      expect(outcome).toMatchObject(RESERVED);
      expect(storageFixture.objects.has(usedKey)).toBe(false);
      await expectNothingPublished();
    });

    it('publishes, and keeps its object, when it finishes while a cleanup is stalled between its lookup and its deletes', async () => {
      const { database, storageFixture, app, session, usedKey, unusedKey, usage, importIt } = await resumable();
      await expire(database, session.uploadSessionId);
      const { storage } = storageFixture;
      const deleteObject = storage.deleteObject.bind(storage);
      let imported: unknown;
      storage.deleteObject = async (input) => {
        if (input.key === unusedKey) imported = await importIt();
        return deleteObject(input);
      };
      await app.fileFn.services.uploads.cleanupExpiredSessions();
      expect(imported).toMatchObject({ created: true });
      expect(storageFixture.objects.has(unusedKey)).toBe(false);
      expect(await app.readBytes(IMPORT_ID, 'user_b')).toBe(STITCHED);
      expect(usage).toEqual([STITCHED.length]);
      expect(storageFixture.objects.has(usedKey)).toBe(true);
    });

    it('leaves the object to the next sweep when the sweep ran before its file was replaced', async () => {
      const { database, storageFixture, app, session, usedKey, importIt, expectNothingPublished, beforeInsert } = await resumable();
      await expire(database, session.uploadSessionId);
      const sweep = () => app.fileFn.services.uploads.cleanupExpiredSessions();
      beforeInsert(async () => {
        await sweep();
        expect(storageFixture.objects.has(usedKey)).toBe(true);
        await vanish.replaced(database);
      });
      await expect(importIt()).rejects.toMatchObject(RESERVED);
      await expectNothingPublished();
      await sweep();
      expect(storageFixture.objects.has(usedKey)).toBe(false);
      expect(await rawSession(database, session.uploadSessionId)).toBeNull();
    });

    it('keeps a version whose insert lost its response, but reports a failure, when its file moved on', async () => {
      const { database, versionId, importIt } = await resumable();
      const create = database.create.bind(database);
      const spy = vi.spyOn(database, 'create').mockImplementation(async (params) => {
        const row = await create(params);
        if (params.model !== 'fileVersions' || params.data.versionId !== versionId) return row;
        spy.mockRestore();
        await vanish.replaced(database);
        throw new Error('test-connection-lost');
      });
      await expect(importIt()).rejects.toMatchObject(RESERVED);
      expect((await versionRows(database, IMPORT_ID)).map((row) => row.versionId)).toContain(versionId);
    });

    it('removes its version when its last check cannot read the file, and a rerun finishes the import', async () => {
      const { database, app, versionId, importIt, expectNothingPublished } = await resumable();
      const findOne = database.findOne.bind(database);
      const create = database.create.bind(database);
      let failing = false;
      vi.spyOn(database, 'create').mockImplementation(async (params) => {
        const row = await create(params);
        failing = params.model === 'fileVersions';
        return row;
      });
      const reads = vi.spyOn(database, 'findOne').mockImplementation(async (params) => {
        if (failing && params.model === 'files') throw new Error('test-connection-lost');
        return findOne(params);
      });
      await expect(importIt()).rejects.toThrow('test-connection-lost');
      reads.mockRestore();
      await expectNothingPublished();
      await expect(importIt()).resolves.toMatchObject({ created: true, version: { versionId } });
      expect(await app.readBytes(IMPORT_ID, 'user_b')).toBe(STITCHED);
    });

    it('takes its usage back once when a delete of the replaced file had already listed its version', async () => {
      const { database, storageFixture, versionId, usage, usedKey, importIt } = await resumable();
      const quota: QuotaProvider = { checkQuota: async () => ({ allowed: true }), recordUsage: async ({ bytes }) => { usage.push(bytes); } };
      const deleter = createApp({ mode: 'proxy', database, storageFixture, quota });
      const create = database.create.bind(database);
      const findMany = database.findMany.bind(database);
      let deleting: Promise<unknown> | undefined;
      let listed!: () => void;
      const atList = new Promise<void>((resolve) => { listed = resolve; });
      let undone!: () => void;
      const afterUndo = new Promise<void>((resolve) => { undone = resolve; });
      const created = vi.spyOn(database, 'create').mockImplementation(async (params) => {
        const row = await create(params);
        if (params.model === 'fileVersions' && params.data.versionId === versionId) {
          created.mockRestore();
          await vanish.replaced(database);
          const lists = vi.spyOn(database, 'findMany').mockImplementation(async (query) => {
            const rows = await findMany(query);
            if (query.model === 'fileVersions' && query.where?.[0]?.field === 'fileId') {
              lists.mockRestore();
              listed();
              await afterUndo;
            }
            return rows;
          });
          deleting = deleter.fileFn.services.files.deleteFile(IMPORT_ID, { principalId: 'user_b' });
          await atList;
        }
        return row;
      });
      await expect(importIt()).rejects.toMatchObject(RESERVED);
      expect(usage).toEqual([STITCHED.length, -STITCHED.length]);
      undone();
      await deleting;
      // The delete refunds the newer version, not the import again.
      expect(usage).toEqual([STITCHED.length, -STITCHED.length, -STITCHED.length]);
      expect(await versionRows(database, IMPORT_ID)).toEqual([]);
      expect(storageFixture.objects.has(usedKey)).toBe(false);
    });

    it.each(['version delete', 'refund'])('a delete of an imported file that fails halfway at the %s can be retried, and refunds at most once', async (failure) => {
      const { database, storageFixture, usage, usedKey, importIt } = await resumable();
      await importIt();
      let failing = true;
      const quota: QuotaProvider = { checkQuota: async () => ({ allowed: true }), recordUsage: async ({ bytes }) => {
        if (failing && failure === 'refund') throw new Error('test-connection-lost');
        usage.push(bytes);
      } };
      const app = createApp({ mode: 'proxy', database, storageFixture, quota });
      // The version was imported before its policy moved to another target.
      app.fileFn.definePolicy('doc', { contentTypes: ['text/plain'], visibility: 'private', storageTarget: 'temporary' });
      const deleteMany = database.deleteMany.bind(database);
      vi.spyOn(database, 'deleteMany').mockImplementation(async (params) => {
        if (failing && failure === 'version delete' && params.model === 'fileVersions' && params.where?.length === 1) throw new Error('test-connection-lost');
        return deleteMany(params);
      });
      const remove = () => app.fileFn.services.files.deleteFile(IMPORT_ID, { principalId: 'user_b' });
      await expect(remove()).rejects.toThrow('test-connection-lost');
      // A failed version delete changes nothing: every version and object is still there.
      expect(storageFixture.objects.has(usedKey)).toBe(failure === 'version delete');
      expect(await versionRows(database, IMPORT_ID)).toHaveLength(failure === 'version delete' ? 1 : 0);
      failing = false;
      await remove();
      expect(storageFixture.objects.has(usedKey)).toBe(false);
      // A refund that failed is not tried again: usage is only ever over-counted.
      expect(usage).toEqual(failure === 'refund' ? [STITCHED.length] : [STITCHED.length, -STITCHED.length]);
    });

    it('keeps an object two versions of a file share until both are gone, and refunds it once', async () => {
      const { database, storageFixture, usage, usedKey, importIt } = await resumable();
      await importIt();
      // Dedup gave a later upload of the file the same object.
      await publishSeededImport(database, usedKey, IMPORT_ID, NEWER_VERSION);
      await database.update({
        model: 'fileVersions', where: [{ field: 'versionId', operator: 'eq', value: NEWER_VERSION }], data: { checksumSha256Base64: 'test-checksum' }, namespace: 'filefn',
      });
      const quota: QuotaProvider = { checkQuota: async () => ({ allowed: true }), recordUsage: async ({ bytes }) => { usage.push(bytes); } };
      const app = createApp({ mode: 'proxy', database, storageFixture, quota });
      const deleteMany = database.deleteMany.bind(database);
      const spy = vi.spyOn(database, 'deleteMany').mockImplementation(async (params) => {
        if (params.model === 'fileVersions' && params.where?.length === 1) throw new Error('test-connection-lost');
        return deleteMany(params);
      });
      const remove = () => app.fileFn.services.files.deleteFile(IMPORT_ID, { principalId: 'user_b' });
      await expect(remove()).rejects.toThrow('test-connection-lost');
      expect(storageFixture.objects.has(usedKey)).toBe(true);
      expect(await versionRows(database, IMPORT_ID)).toHaveLength(2);
      spy.mockRestore();
      await remove();
      expect(storageFixture.objects.has(usedKey)).toBe(false);
      expect(usage).toEqual([STITCHED.length, -STITCHED.length]);
    });

    it('checks the object before it returns an import that stopped before its last check', async () => {
      const { database, storageFixture, usedKey, versionId, importIt } = await resumable();
      await publishSeededImport(database, usedKey, IMPORT_ID, versionId);
      await vanish.replaced(database);
      // An import finished long ago, and a file replaced since, is an ordinary rerun.
      await expect(importIt()).resolves.toMatchObject({ created: false, file: { currentVersionId: NEWER_VERSION }, version: { versionId } });
      storageFixture.objects.delete(usedKey);
      await expect(importIt()).rejects.toMatchObject({ code: 'FILEFN_IMPORT_OBJECT_NOT_FOUND' });
    });

    it.each(['the file moves', 'the version is removed'])('does not return another process\'s import when %s meanwhile', async (change) => {
      const { database, storageFixture, usedKey, versionId, importIt } = await resumable();
      await publishSeededImport(database, usedKey, IMPORT_ID, versionId);
      const stat = storageFixture.storage.statObject!.bind(storageFixture.storage);
      storageFixture.storage.statObject = async (input) => {
        if (change === 'the file moves') await vanish.replaced(database);
        else await database.deleteMany({ model: 'fileVersions', where: byFile, namespace: 'filefn' });
        return stat(input);
      };
      await expect(importIt()).rejects.toMatchObject(RESERVED);
    });
  });

  describe('an import of an upload\'s part object', () => {
    /** A proxy session of user_a, uploaded but not completed, with `versionReads` recording every lookup of its uses. */
    async function stagedPart(session: { fileId?: string } = {}) {
      const base = memoryAdapter();
      const versionReads: string[] = [];
      let failing = false;
      const database = {
        ...base,
        async findMany(params: Parameters<Adapter['findMany']>[0]) {
          const [first] = params.where ?? [];
          if (['files', 'fileVersions', 'fileArtifacts'].includes(params.model) && !first) versionReads.push(`all ${params.model}`);
          if (params.model === 'fileVersions' && first?.field === 'versionId' && first.operator === 'in') {
            if (failing) throw new Error('test-lookup-failed');
            versionReads.push('versionId index');
          }
          return base.findMany(params);
        },
      } as Adapter;
      const app = createApp({ mode: 'proxy', database });
      const staged = await app.stage('user_a', session.fileId ?? CLIENT_ID, STITCHED);
      const partKey = `${(await rawSession(database, staged.uploadSessionId))!.storageKey}.part1`;
      const partRows = () => database.findMany({ model: 'uploadParts', where: [], namespace: 'filefn' });
      const abort = () => app.fileFn.services.uploads.abortSession(staged.uploadSessionId, { principalId: 'user_a' }, staged.token);
      const sweep = async () => {
        await expire(database, staged.uploadSessionId);
        return app.fileFn.services.uploads.cleanupExpiredSessions();
      };
      return { database, app, staged, partKey, partRows, abort, sweep, versionReads, objects: app.fixture.objects, failLookups: (fail: boolean) => { failing = fail; } };
    }

    /** What ends the session and deletes its parts. */
    async function end(how: 'sweep' | 'abort' | 'completion' | 'refusal' | 'file delete', { app, staged, abort, sweep }: Awaited<ReturnType<typeof stagedPart>>) {
      if (how === 'sweep') await sweep();
      else if (how === 'abort') await abort();
      else if (how === 'file delete') await app.fileFn.services.files.deleteFile(CLIENT_ID, { principalId: 'user_a' });
      else {
        const stat = app.fixture.storage.statObject!.bind(app.fixture.storage);
        if (how === 'refusal') app.fixture.storage.statObject = async (input) => ({ ...(await stat(input)), ...(input.key.includes('.part') ? {} : { size: 1 }) });
        expect((await staged.complete()).status).toBe(how === 'refusal' ? 409 : 200);
      }
    }

    /** A published file of user_a, so that a second upload of it is an open session `deleteFile` ends. */
    async function withPublishedFile() {
      const part = await stagedPart();
      await part.app.stage('user_a', CLIENT_ID, 'published').then((session) => session.complete());
      return part;
    }

    const ENDS = ['sweep', 'abort', 'completion', 'refusal', 'file delete'] as const;

    it.each(ENDS)('cleanup (%s) keeps the part a finished import uses', async (how) => {
      const part = how === 'file delete' ? await withPublishedFile() : await stagedPart();
      const { database, app, partKey, objects } = part;
      await publishSeededImport(database, partKey, IMPORT_ID, await seedImportFileRow(database, partKey, IMPORT_ID));
      await end(how, part);
      expect(objects.has(partKey)).toBe(true);
      expect(await app.readBytes(IMPORT_ID, 'user_b')).toBe(STITCHED);
      expect(await part.partRows()).toEqual([]);
    });

    it.each(ENDS)('cleanup (%s) deletes a part no import uses, and one of an unfinished import', async (how) => {
      for (const claimed of [false, true]) {
        const part = how === 'file delete' ? await withPublishedFile() : await stagedPart();
        if (claimed) await seedImportFileRow(part.database, part.partKey, IMPORT_ID);
        await end(how, part);
        expect(part.objects.has(part.partKey)).toBe(false);
      }
    });

    it('a normal completion looks its parts up once, by the version ID index, and reads no whole table', async () => {
      const { staged, versionReads } = await stagedPart();
      versionReads.length = 0;
      expect((await staged.complete()).status).toBe(200);
      expect(versionReads).toEqual(['versionId index']);
    });

    it.each(['sweep', 'abort', 'completion', 'refusal'] as const)('cleanup (%s) whose lookup failed deletes no part, and the next sweep does', async (how) => {
      const part = await stagedPart();
      part.failLookups(true);
      await end(how, part);
      expect(part.objects.has(part.partKey)).toBe(true);
      part.failLookups(false);
      await part.sweep();
      expect(part.objects.has(part.partKey)).toBe(false);
      expect(await part.partRows()).toEqual([]);
    });

    it('a file delete whose lookup failed deletes no part, and can be retried', async () => {
      const part = await withPublishedFile();
      part.failLookups(true);
      await expect(end('file delete', part)).rejects.toThrow('test-lookup-failed');
      expect(part.objects.has(part.partKey)).toBe(true);
      part.failLookups(false);
      await end('file delete', part);
      expect(part.objects.has(part.partKey)).toBe(false);
      expect(await part.partRows()).toEqual([]);
    });

    it.each(['aborted', 'completed'])('a part written after its session was %s stays only while a finished import uses it, or its lookup fails', async (status) => {
      for (const state of ['imported', 'unused', 'lookup failed'] as const) {
        const part = await stagedPart();
        const { database, app, staged, partKey, objects, partRows } = part;
        await database.deleteMany({ model: 'uploadParts', where: [], namespace: 'filefn' });
        if (state === 'imported') await publishSeededImport(database, partKey, IMPORT_ID, await seedImportFileRow(database, partKey, IMPORT_ID));
        const open = app.fixture.storage.openUploadStream!.bind(app.fixture.storage);
        app.fixture.storage.openUploadStream = async (input) => {
          await database.update({
            model: 'uploadSessions', where: [{ field: 'uploadSessionId', operator: 'eq', value: staged.uploadSessionId }], data: { status }, namespace: 'filefn',
          });
          return open(input);
        };
        part.failLookups(state === 'lookup failed');
        const put = await app.call('PUT', `/upload/${staged.uploadSessionId}/parts/1`, { user: 'user_a', raw: Buffer.from(STITCHED), headers: { 'content-type': 'text/plain' } });
        expect(put.status).toBe(status === 'completed' ? 409 : 410);
        expect(objects.has(partKey)).toBe(state !== 'unused');
        // Only a part row leads the sweep to a completed session.
        expect(await partRows()).toHaveLength(state === 'lookup failed' && status === 'completed' ? 1 : 0);
        part.failLookups(false);
        await part.sweep();
        expect(objects.has(partKey)).toBe(state === 'imported');
      }
    });

    it('tries again to delete a part written after its session was removed', async () => {
      const part = await stagedPart();
      const { database, app, staged, partKey, objects } = part;
      await database.deleteMany({ model: 'uploadParts', where: [], namespace: 'filefn' });
      const open = app.fixture.storage.openUploadStream!.bind(app.fixture.storage);
      app.fixture.storage.openUploadStream = async (input) => {
        await database.deleteMany({ model: 'uploadSessions', where: [], namespace: 'filefn' });
        return open(input);
      };
      app.fixture.deleteFailures.set(partKey, 2);
      const put = await app.call('PUT', `/upload/${staged.uploadSessionId}/parts/1`, { user: 'user_a', raw: Buffer.from(STITCHED), headers: { 'content-type': 'text/plain' } });
      expect(put.status).toBe(404);
      expect(objects.has(partKey)).toBe(false);
    });

    it('names a part it could not delete by its version ID and number', async () => {
      const warn = vi.fn();
      const database = memoryAdapter();
      const app = createApp({ mode: 'proxy', database, observability: { logger: { warn } } });
      const { uploadSessionId } = await app.stage('user_a', CLIENT_ID, STITCHED);
      const { storageKey, completionVersionId } = (await rawSession(database, uploadSessionId)) as unknown as { storageKey: string; completionVersionId: string };
      await database.deleteMany({ model: 'uploadParts', where: [], namespace: 'filefn' });
      const open = app.fixture.storage.openUploadStream!.bind(app.fixture.storage);
      app.fixture.storage.openUploadStream = async (input) => {
        await database.deleteMany({ model: 'uploadSessions', where: [], namespace: 'filefn' });
        return open(input);
      };
      app.fixture.deleteFailures.set(`${storageKey}.part1`, 3);
      await app.call('PUT', `/upload/${uploadSessionId}/parts/1`, { user: 'user_a', raw: Buffer.from(STITCHED), headers: { 'content-type': 'text/plain' } });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('was not deleted'), expect.objectContaining({ uploadSessionId, versionId: completionVersionId, partNumber: 1 }));
    });

    it('refuses to start or finish an import of a part, and says to copy it first', async () => {
      const { database, app, partKey } = await stagedPart();
      const importIt = () => app.fileFn.services.files.importObject({ ...importOf(partKey), fileId: IMPORT_ID });
      const refusal = { code: 'FILEFN_INVALID_REQUEST', message: expect.stringMatching(/cleanup can delete at any time; copy the object to a new key before anything else/) };
      await expect(importIt()).rejects.toMatchObject(refusal);
      await seedImportFileRow(database, partKey, IMPORT_ID);
      await expect(importIt()).rejects.toMatchObject(refusal);
      expect(await versionRows(database, IMPORT_ID)).toEqual([]);
    });

    it('refuses to finish an import of a final object whose file name ends like a part, and keeps the object', async () => {
      const { database, storageFixture, app, session, usedKey } = await sessionWithTwoStitches();
      const key = `${usedKey.split('.ctest')[0]}.part1`;
      // The refused session's own final object, under a file name that ends in .part1.
      await database.update({
        model: 'uploadSessions',
        where: [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }],
        data: { storageKey: key, uploadMode: 'multipart-signed-url', completionClaim: null },
        namespace: 'filefn',
      });
      storageFixture.objects.set(key, Buffer.from(STITCHED));
      await seedImportFileRow(database, key, IMPORT_ID);
      await expect(app.fileFn.services.files.importObject({ ...importOf(key), fileId: IMPORT_ID })).rejects.toMatchObject({ code: 'FILEFN_INVALID_REQUEST' });
      await expire(database, session.uploadSessionId);
      await app.fileFn.services.uploads.cleanupExpiredSessions();
      expect(storageFixture.objects.has(key)).toBe(true);
    });

    // The IDs server 0.6.0 to 0.8.4 gave these two imports, written out: rows of those releases hold them.
    const PART_1 = 'uploads/ver_00000000000000000000-note.txt.part1';
    const PART_2 = 'uploads/ver_00000000000000000000-note.txt.part2';
    const PUBLISHED = [['durable', PART_1, 'ver_7na30egqfdyec3s5d3ct'], ['temporary', PART_2, 'ver_9xrbvv8mhpp1jcbn62rh']] as const;

    it('finds the versions earlier releases published, on any policy\'s target', async () => {
      const database = memoryAdapter();
      for (const [target, key, versionId] of PUBLISHED) {
        expect(deriveImportId('ver', storageRef(target, key))).toBe(versionId);
        await publishSeededImport(database, key, IMPORT_ID, versionId);
      }
      const policies = { get: () => undefined, list: () => [{ name: 'test-copy-policy', storageTarget: 'temporary' }] };
      const lookup = { db: database, namespace: 'filefn' };
      const keys = [PART_1, PART_2, PART_1.replace('.part1', '.part3')];
      expect(await findImportedKeys({ ...lookup, policies }, keys)).toEqual(new Set([PART_1, PART_2]));
      expect(await findImportedKeys(lookup, keys)).toEqual(new Set([PART_1]));
      expect(await findImportedKeys(lookup, keys, 'temporary')).toEqual(new Set([PART_1, PART_2]));
    });

    it('gives one object one version ID, whatever the file ID or namespace, and looks only in its own namespace', async () => {
      // Each namespace has its own tables, as in the SQL adapters.
      const stores: Record<string, Adapter> = { filefn: memoryAdapter(), test_other: memoryAdapter() };
      const inNamespace = (method: 'findOne' | 'findMany' | 'create' | 'deleteMany') =>
        (params: any) => (stores[params.namespace][method] as (params: any) => Promise<any>)(params);
      const database = {
        ...stores.filefn,
        findOne: inNamespace('findOne'), findMany: inNamespace('findMany'), create: inNamespace('create'), deleteMany: inNamespace('deleteMany'),
      } as Adapter;
      const { storage, objects } = createStorage('proxy');
      const key = 'external/one-object.txt';
      objects.set(key, Buffer.from(STITCHED));
      const importIn = (namespace: string, fileId: string) => createFileFn({ database, storage, policies: [{ name: 'doc' }], namespace })
        .services.files.importObject({ ...importOf(key), fileId });
      const { version: { versionId } } = await importIn('filefn', IMPORT_ID);
      expect(await importIn('filefn', 'file_importedCopy01')).toMatchObject({ created: false, file: { fileId: IMPORT_ID }, version: { versionId } });
      expect(await importIn('test_other', 'file_importedCopy01')).toMatchObject({ created: true, version: { versionId } });

      await publishSeededImport(stores.test_other, PART_1, IMPORT_ID, PUBLISHED[0][2]);
      expect(await findImportedKeys({ db: database, namespace: 'test_other' }, [PART_1])).toEqual(new Set([PART_1]));
      expect(await findImportedKeys({ db: database, namespace: 'filefn' }, [PART_1])).toEqual(new Set());
    });

    it('looks many parts up in queries of at most 90 IDs', async () => {
      const database = memoryAdapter();
      const spy = vi.spyOn(database, 'findMany');
      await findImportedKeys({ db: database, namespace: 'filefn' }, Array.from({ length: 200 }, (_, n) => PART_1.replace(/1$/, String(n + 1))));
      expect(spy.mock.calls.map(([{ where }]) => (where![0].value as string[]).length)).toEqual([90, 90, 20]);
    });
  });

  describe('a session whose storage target the sweep cannot confirm', () => {
    const POLICY = 'test-session-policy';
    const OTHER_POLICY = 'test-other-policy';

    /** An expired session on POLICY with an unused object `key`, and an app per set of policies. */
    async function expiredOnPolicy(kind: 'finalized' | 'stitched') {
      const staged = kind === 'finalized'
        ? await releasedFinalizedSession().then((released) => ({ ...released, key: released.key }))
        : await sessionWithTwoStitches().then((stitched) => ({ ...stitched, key: stitched.usedKey }));
      const { database, storageFixture, session, key } = staged;
      const setSession = (data: Record<string, unknown>) => database.update({
        model: 'uploadSessions', where: [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }], data, namespace: 'filefn',
      });
      await setSession({ policy: POLICY, ...(kind === 'finalized' ? { uploadtarget: null } : {}) });
      await expire(database, session.uploadSessionId);
      const deleted: Array<{ key: string; target?: string }> = [];
      const deleteObject = storageFixture.storage.deleteObject.bind(storageFixture.storage);
      storageFixture.storage.deleteObject = async (input) => {
        deleted.push(input);
        return deleteObject(input);
      };
      const start = (targets: Record<string, string>) => {
        const warn = vi.fn();
        const fileFn = createFileFn({
          database,
          storage: storageFixture.storage,
          policies: Object.entries(targets).map(([name, storageTarget]) => ({ name, storageTarget })),
          observability: { logger: { warn } },
        });
        return { fileFn, warn, sweep: () => fileFn.cleanupExpiredSessions(), kept: () => warn.mock.calls.filter(([message]) => message.includes('storage target could not be confirmed')) };
      };
      const expectKept = async (kept: unknown[][]) => {
        expect(storageFixture.objects.has(key)).toBe(true);
        expect(await rawSession(database, session.uploadSessionId)).toMatchObject({ status: 'aborted' });
        expect(kept).toEqual([[expect.any(String), { uploadSessionId: session.uploadSessionId, policy: POLICY }]]);
      };
      const expectRemoved = async (target: string) => {
        expect(deleted).toContainEqual({ key, target });
        expect(storageFixture.objects.has(key)).toBe(false);
        expect(await rawSession(database, session.uploadSessionId)).toBeNull();
      };
      return { database, storageFixture, app: staged.app, session, key, setSession, deleted, start, expectKept, expectRemoved };
    }

    it.each(['finalized', 'stitched'] as const)('keeps a %s object, its session and its part rows while the policy is missing, and removes them once it is back', async (kind) => {
      const { database, deleted, start, expectKept, expectRemoved } = await expiredOnPolicy(kind);
      const parts = () => database.findMany({ model: 'uploadParts', where: [], namespace: 'filefn' });
      const without = start({});
      expect(await without.sweep()).toMatchObject({ deletedSessions: 0 });
      expect(deleted).toEqual([]);
      expect(await parts()).toHaveLength(1);
      await expectKept(without.kept());

      expect(await start({ [POLICY]: 'temporary' }).sweep()).toMatchObject({ deletedSessions: 1 });
      await expectRemoved('temporary');
      expect(deleted.every(({ target }) => target === 'temporary')).toBe(true);
      expect(await parts()).toEqual([]);
    });

    it.each((['finalized', 'stitched'] as const).flatMap((kind) => [
      { kind, moved: 'its policy moves', name: POLICY, from: 'temporary', to: 'durable' },
      { kind, moved: 'another policy moves onto its target', name: OTHER_POLICY, from: 'durable', to: 'temporary' },
      { kind, moved: 'another policy moves off its target', name: OTHER_POLICY, from: 'temporary', to: 'durable' },
    ]).flatMap((move) => [
      { ...move, during: 'the first read', model: 'uploadSessions' },
      { ...move, during: 'the reference lookup', model: 'fileVersions' },
    ]))('deletes nothing of a $kind session when $moved during $during', async ({ kind, name, from, to, model }) => {
      const { database, deleted, start, expectKept, expectRemoved } = await expiredOnPolicy(kind);
      const { fileFn, sweep, kept } = start({ [POLICY]: 'temporary', [name]: from });
      const findMany = database.findMany.bind(database);
      const spy = vi.spyOn(database, 'findMany').mockImplementation((params) => {
        if (params.model === model) fileFn.definePolicy(name, { storageTarget: to });
        return findMany(params);
      });
      expect(await sweep()).toMatchObject({ deletedSessions: 0 });
      spy.mockRestore();
      expect(deleted).toEqual([]);
      await expectKept(kept());

      expect(await sweep()).toMatchObject({ deletedSessions: 1 });
      await expectRemoved(name === POLICY ? to : 'temporary');
    });

    it.each(['finalized', 'stitched'] as const)('deletes nothing of a %s session whose missing policy is registered during the first read', async (kind) => {
      const { database, deleted, start, expectKept, expectRemoved } = await expiredOnPolicy(kind);
      const { fileFn, sweep, kept } = start({});
      const findMany = database.findMany.bind(database);
      const spy = vi.spyOn(database, 'findMany').mockImplementation((params) => {
        if (params.model === 'uploadSessions') fileFn.definePolicy(POLICY, { storageTarget: 'temporary' });
        return findMany(params);
      });
      expect(await sweep()).toMatchObject({ deletedSessions: 0 });
      spy.mockRestore();
      expect(deleted).toEqual([]);
      await expectKept(kept());

      expect(await sweep()).toMatchObject({ deletedSessions: 1 });
      await expectRemoved('temporary');
    });

    it.each(['finalized', 'stitched'] as const)('keeps a %s object when the policy moves between ending the session and the delete', async (kind) => {
      const { database, key, deleted, start, expectKept, expectRemoved } = await expiredOnPolicy(kind);
      const { fileFn, sweep, kept } = start({ [POLICY]: 'temporary' });
      const update = database.update.bind(database);
      const spy = vi.spyOn(database, 'update').mockImplementation(async (params) => {
        const result = await update(params);
        if ((params.data as { status?: string }).status === 'aborted') fileFn.definePolicy(POLICY, { storageTarget: 'durable' });
        return result;
      });
      expect(await sweep()).toMatchObject({ deletedSessions: 0 });
      spy.mockRestore();
      expect(deleted.map((input) => input.key)).not.toContain(key);
      await expectKept(kept());

      expect(await sweep()).toMatchObject({ deletedSessions: 1 });
      await expectRemoved('durable');
    });

    it('deletes nothing more of a session in this sweep once its policy moved, also when it moves back', async () => {
      const { database, deleted, start, expectKept, expectRemoved } = await expiredOnPolicy('stitched');
      const { fileFn, sweep, kept } = start({ [POLICY]: 'temporary' });
      const { update, findOne } = { update: database.update.bind(database), findOne: database.findOne.bind(database) };
      const targets = ['durable', 'temporary'];
      let deletedBefore: number | undefined;
      const spies = [
        vi.spyOn(database, 'update').mockImplementation(async (params) => {
          if ((params.data as { status?: string }).status === 'aborted') deletedBefore = deleted.length;
          return update(params);
        }),
        // Read right before the delete of each stitched object: the policy moves, then moves back.
        vi.spyOn(database, 'findOne').mockImplementation(async (params) => {
          if (deletedBefore !== undefined && params.model === 'fileVersions' && targets.length) fileFn.definePolicy(POLICY, { storageTarget: targets.shift()! });
          return findOne(params);
        }),
      ];
      expect(await sweep()).toMatchObject({ deletedSessions: 0 });
      spies.forEach((spy) => spy.mockRestore());
      expect(targets).toEqual([]);
      expect(deleted.slice(deletedBefore).filter((input) => input.key.includes('.ctest'))).toEqual([]);
      await expectKept(kept());

      expect(await sweep()).toMatchObject({ deletedSessions: 1 });
      await expectRemoved('temporary');
    });

    it('keeps every session of a policy that moved during this sweep, also when it moves back before the next session', async () => {
      const { database, app, session, deleted, start } = await expiredOnPolicy('stitched');
      const second = await app.stage('user_a', 'file_secondSession01', 'second session');
      await database.update({
        model: 'uploadSessions', where: [{ field: 'uploadSessionId', operator: 'eq', value: second.uploadSessionId }], data: { policy: POLICY }, namespace: 'filefn',
      });
      await expire(database, second.uploadSessionId);
      const { fileFn, warn, sweep, kept } = start({ [POLICY]: 'temporary' });
      const findMany = database.findMany.bind(database);
      const spy = vi.spyOn(database, 'findMany').mockImplementation((params) => {
        if (params.model === 'fileVersions') fileFn.definePolicy(POLICY, { storageTarget: 'durable' });
        return findMany(params);
      });
      warn.mockImplementation(() => fileFn.definePolicy(POLICY, { storageTarget: 'temporary' }));
      expect(await sweep()).toMatchObject({ deletedSessions: 0 });
      spy.mockRestore();
      expect(deleted).toEqual([]);
      expect(kept()).toHaveLength(2);
      for (const { uploadSessionId } of [session, second]) expect(await rawSession(database, uploadSessionId)).toMatchObject({ status: 'aborted' });

      expect(await sweep()).toMatchObject({ deletedSessions: 2 });
    });

    it('removes a session when another policy was defined from a copy of its policy on another target', async () => {
      const { start, expectRemoved } = await expiredOnPolicy('stitched');
      const { fileFn, sweep, kept } = start({ [POLICY]: 'temporary' });
      const copied = { name: POLICY, storageTarget: 'durable' };
      fileFn.definePolicy(OTHER_POLICY, copied);
      expect(await sweep()).toMatchObject({ deletedSessions: 1 });
      await expectRemoved('temporary');
      expect(kept()).toEqual([]);
    });

    it('leaves the target of the part objects to the storage when a completion call finishes a publication without its policy', async () => {
      const { database, storageFixture, session, key, deleted, setSession } = await expiredOnPolicy('stitched');
      const row = (await database.findOne<{ completionVersionId: string }>({
        model: 'uploadSessions', where: [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }], namespace: 'filefn',
      }))!;
      await setSession({
        status: 'publishing',
        completionPublication: { versionId: row.completionVersionId, storageKey: key, checksumSha256Base64: null, baseVersionId: null, unusedKeys: [] },
      });
      expect((await session.complete()).status).toBe(200);
      expect(storageFixture.objects.has(key)).toBe(true);
      // A storage router has its own default target, which need not be FileFn's.
      expect(deleted.length).toBeGreaterThan(0);
      expect(deleted.every(({ target }) => target === undefined)).toBe(true);
    });

    it('logs a completed session whose policy moves while a delete of its part objects fails', async () => {
      const { app, database, storageFixture, session, setSession, start } = await expiredOnPolicy('stitched');
      const published = await app.stage('user_a', CLIENT_ID, 'published');
      expect((await published.complete()).status).toBe(200);
      const row = (await database.findOne<{ completionPublication: unknown }>({
        model: 'uploadSessions', where: [{ field: 'uploadSessionId', operator: 'eq', value: published.uploadSessionId }], namespace: 'filefn',
      }))!;
      await setSession({ status: 'completed', completionPublication: row.completionPublication });
      const { fileFn, sweep, kept } = start({ [POLICY]: 'temporary' });
      storageFixture.storage.deleteObject = async () => {
        fileFn.definePolicy(POLICY, { storageTarget: 'durable' });
        throw new Error('test-delete-failed');
      };
      await sweep();
      expect(kept()).toEqual([[expect.any(String), { uploadSessionId: session.uploadSessionId, policy: POLICY }]]);
      expect(await database.findMany({ model: 'uploadParts', where: [], namespace: 'filefn' })).toHaveLength(1);
    });

    it('ends a stale completing proxy session without its policy, so its file can be deleted', async () => {
      const { database, app, session, deleted, setSession, start } = await expiredOnPolicy('stitched');
      expect((await (await app.stage('user_a', CLIENT_ID, 'published')).complete()).status).toBe(200);
      await setSession({ status: 'completing' });
      deleted.length = 0;
      await start({ doc: 'durable' }).sweep();
      expect(deleted).toEqual([]);
      expect(await rawSession(database, session.uploadSessionId)).toMatchObject({ status: 'aborted' });
      await app.fileFn.services.files.deleteFile(CLIENT_ID, { principalId: 'user_a' });
      expect(await fileRows(database, CLIENT_ID)).toEqual([]);
    });

    it.each([
      { mode: 'multipart' as const, kept: 0 },
      { mode: 'proxy' as const, kept: 1 },
    ])('leaves $kept part rows of a completed $mode session without its policy', async ({ mode, kept }) => {
      const database = memoryAdapter();
      const app = createApp({ mode, database });
      const session = await app.stage('user_a', CLIENT_ID, 'completed bytes');
      const [part] = await database.findMany<Record<string, unknown>>({ model: 'uploadParts', where: [], namespace: 'filefn' });
      expect((await session.complete()).status).toBe(200);
      // Left by a cleanup that failed.
      await database.create({ model: 'uploadParts', data: part, namespace: 'filefn' });
      await database.update({
        model: 'uploadSessions', where: [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }], data: { policy: POLICY }, namespace: 'filefn',
      });
      const parts = () => database.findMany({ model: 'uploadParts', where: [], namespace: 'filefn' });
      await app.fileFn.cleanupExpiredSessions();
      expect(await parts()).toHaveLength(kept);
      app.fileFn.definePolicy(POLICY, { storageTarget: 'durable' });
      await app.fileFn.cleanupExpiredSessions();
      expect(await parts()).toEqual([]);
      expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe('completed bytes');
    });

    it('finishes an expired publication without its policy, and deletes its unused objects once the policy is back', async () => {
      const { database, storageFixture, app, session, key, deleted, setSession, start } = await expiredOnPolicy('stitched');
      const published = `${key}-published`;
      storageFixture.objects.set(published, Buffer.from(STITCHED));
      const row = (await database.findOne<{ completionVersionId: string }>({
        model: 'uploadSessions', where: [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }], namespace: 'filefn',
      }))!;
      await setSession({
        status: 'publishing',
        completionPublication: { versionId: row.completionVersionId, storageKey: published, checksumSha256Base64: null, baseVersionId: null, unusedKeys: [key] },
      });
      const without = start({});
      await without.sweep();
      expect(await rawSession(database, session.uploadSessionId)).toMatchObject({ status: 'completed' });
      expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe(STITCHED);
      expect(deleted).toEqual([]);
      expect(without.kept()).toHaveLength(1);

      await start({ [POLICY]: 'temporary' }).sweep();
      expect(deleted).toContainEqual({ key, target: 'temporary' });
      expect(await app.readBytes(CLIENT_ID, 'user_a')).toBe(STITCHED);
    });
  });

  it('keeps the stitched objects of an aborted session when the reference lookup fails, for the sweep to delete', async () => {
    const { database, storageFixture, app, session, usedKey, unusedKey } = await sessionWithTwoStitches();
    const findMany = vi.spyOn(database, 'findMany').mockImplementation(async (params) => {
      if (params.model === 'fileVersions') throw new Error('test-lookup-failed');
      return [];
    });
    await app.fileFn.services.uploads.abortSession(session.uploadSessionId, { principalId: 'user_a' }, session.token);
    findMany.mockRestore();
    expect(storageFixture.objects.has(usedKey) && storageFixture.objects.has(unusedKey)).toBe(true);
    expect(await rawSession(database, session.uploadSessionId)).toMatchObject({ status: 'aborted' });

    await expire(database, session.uploadSessionId);
    expect(await app.fileFn.services.uploads.cleanupExpiredSessions()).toMatchObject({ deletedSessions: 1 });
    expect(storageFixture.objects.has(usedKey) || storageFixture.objects.has(unusedKey)).toBe(false);
  });

  it('keeps the record of an unpublished object while its policy, and so its storage target, is unknown', async () => {
    const { database, storageFixture, app, session, key } = await releasedFinalizedSession();
    const setPolicy = (policy: string) => database.update({
      model: 'uploadSessions',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }],
      data: { policy, uploadtarget: null },
      namespace: 'filefn',
    });
    await setPolicy('test-removed-policy');
    expect(await app.fileFn.services.uploads.cleanupExpiredSessions()).toMatchObject({ deletedSessions: 0 });
    expect(await rawSession(database, session.uploadSessionId)).toMatchObject({ storageKey: key });
    expect(storageFixture.objects.has(key)).toBe(true);
    await setPolicy('doc');
    expect(await app.fileFn.services.uploads.cleanupExpiredSessions()).toMatchObject({ deletedSessions: 1 });
    expect(storageFixture.objects.has(key)).toBe(false);
  });

  it.each([
    { label: 'generic HTTP 404', error: () => Object.assign(new Error('test-404'), { statusCode: 404 }), absent: false },
    { label: 'SDK empty or HTML 404', error: () => Object.assign(new Error('UnknownError'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } }), absent: false },
    { label: 'NoSuchKey for another key', error: () => Object.assign(new Error('test-no-such-key'), { name: 'NoSuchKey', Key: 'test-other-key' }), absent: false },
    { label: 'NoSuchKey for this key', error: (key: string) => Object.assign(new Error('test-no-such-key'), { name: 'NoSuchKey', Key: key }), absent: true },
    { label: 'storage not-found code', error: () => createNotFoundError('test-object-not-found'), absent: true },
  ])('keeps the cleanup record after a failed delete unless storage names this object gone ($label)', async ({ error, absent }) => {
    const { database, storageFixture, app, session, key } = await releasedFinalizedSession();
    const deleteObject = storageFixture.storage.deleteObject.bind(storageFixture.storage);
    let failOnce = true;
    storageFixture.storage.deleteObject = async (input) => {
      if (failOnce && input.key === key) {
        failOnce = false;
        if (absent) storageFixture.objects.delete(key);
        throw error(key);
      }
      return deleteObject(input);
    };
    const first = await app.fileFn.services.uploads.cleanupExpiredSessions();
    if (absent) {
      expect(first).toMatchObject({ deletedSessions: 1 });
      expect(await rawSession(database, session.uploadSessionId)).toBeNull();
      return;
    }
    expect(first).toMatchObject({ deletedSessions: 0 });
    expect(storageFixture.objects.has(key)).toBe(true);
    expect(await rawSession(database, session.uploadSessionId)).toMatchObject({ storageKey: key });
    expect(await app.fileFn.services.uploads.cleanupExpiredSessions()).toMatchObject({ deletedSessions: 1 });
    expect(await rawSession(database, session.uploadSessionId)).toBeNull();
    expect(storageFixture.objects.has(key)).toBe(false);
  });

  it.each([
    { label: 'abort fails', policy: 'doc', error: () => new Error('test-abort-unavailable') },
    { label: 'policy removed', policy: 'test-removed-policy', error: () => Object.assign(new Error('test-no-such-upload'), { name: 'NoSuchUpload' }) },
    { label: 'NoSuchUpload for another upload', policy: 'doc', error: () => Object.assign(new Error('test-no-such-upload'), { name: 'NoSuchUpload', UploadId: 'test-other-upload' }) },
  ])('keeps the session row and upload ID until an abort is confirmed ($label)', async ({ policy, error }) => {
    const database = memoryAdapter();
    const storageFixture = createStorage('multipart');
    const app = createApp({ mode: 'multipart', database, storageFixture });
    const started = await app.init('alice', CLIENT_ID, Buffer.from('abort me'));
    const uploadSessionId = started.json.data.uploadSessionId as string;
    const { storageUploadId } = (await database.findOne<{ storageUploadId: string }>({
      model: 'uploadSessions', where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }], namespace: 'filefn',
    }))!;
    await database.update({
      model: 'uploadSessions',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }],
      data: { policy, expiresAt: new Date(Date.now() - 1000).toISOString(), ...(policy === 'test-removed-policy' ? { uploadtarget: null } : {}) },
      namespace: 'filefn',
    });
    const abort = storageFixture.storage.abortMultipartUpload!;
    storageFixture.storage.abortMultipartUpload = async () => { throw error(); };
    expect(await app.fileFn.services.uploads.cleanupExpiredSessions()).toMatchObject({ deletedSessions: 0 });
    expect(await rawSession(database, uploadSessionId)).toMatchObject({ storageUploadId });
    expect(storageFixture.uploads.has(storageUploadId)).toBe(true);

    storageFixture.storage.abortMultipartUpload = abort;
    if (policy !== 'doc') {
      // Without the policy no abort counts: the row keeps the upload ID until the policy is back.
      expect(await app.fileFn.services.uploads.cleanupExpiredSessions()).toMatchObject({ deletedSessions: 0, abortedMultipart: 0 });
      expect(await rawSession(database, uploadSessionId)).toMatchObject({ storageUploadId, status: 'aborted' });
      await database.update({
        model: 'uploadSessions',
        where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }],
        data: { policy: 'doc' },
        namespace: 'filefn',
      });
    }
    expect(await app.fileFn.services.uploads.cleanupExpiredSessions()).toMatchObject({ deletedSessions: 1, abortedMultipart: 1 });
    expect(await rawSession(database, uploadSessionId)).toBeNull();
    expect(storageFixture.uploads.has(storageUploadId)).toBe(false);
  });

  it('ends a stale completion whose abort storage has not confirmed, so deleting its file is not held up', async () => {
    const database = memoryAdapter();
    const storageFixture = createStorage('multipart');
    const app = createApp({ mode: 'multipart', database, storageFixture, completionTimeoutSeconds: 0.05 });
    expect((await (await app.stage('user_a', CLIENT_ID, 'published')).complete()).status).toBe(200);
    const replacement = await app.stage('user_a', CLIENT_ID, 'replacement');
    const { storageUploadId } = (await database.findOne<{ storageUploadId: string }>({
      model: 'uploadSessions', where: [{ field: 'uploadSessionId', operator: 'eq', value: replacement.uploadSessionId }], namespace: 'filefn',
    }))!;
    // A completion claimed it and crashed: the claim goes stale.
    await database.update({
      model: 'uploadSessions',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: replacement.uploadSessionId }],
      data: { status: 'completing', completionClaim: `${new Date(Date.now() - 60_000).toISOString()} 000000000002`, expiresAt: new Date(Date.now() - 1000).toISOString() },
      namespace: 'filefn',
    });
    storageFixture.storage.abortMultipartUpload = async () => { throw Object.assign(new Error('test-access-denied'), { name: 'AccessDenied', statusCode: 403 }); };
    expect(await app.fileFn.services.uploads.cleanupExpiredSessions()).toMatchObject({ deletedSessions: 0 });
    expect(await rawSession(database, replacement.uploadSessionId)).toMatchObject({ status: 'aborted', storageUploadId });
    await app.fileFn.services.files.deleteFile(CLIENT_ID, { principalId: 'user_a' });
    expect(await fileRows(database, CLIENT_ID)).toHaveLength(0);
    expect(await rawSession(database, replacement.uploadSessionId)).toMatchObject({ status: 'aborted', storageUploadId, fileId: null });
  });

  it('keeps the upload ID of a session without its policy when its file is deleted, aborting nothing', async () => {
    const database = memoryAdapter();
    const storageFixture = createStorage('multipart');
    const app = createApp({ mode: 'multipart', database, storageFixture });
    expect((await (await app.stage('user_a', CLIENT_ID, 'published')).complete()).status).toBe(200);
    const replacement = await app.init('user_a', CLIENT_ID, Buffer.from('replacement'));
    const uploadSessionId = replacement.json.data.uploadSessionId as string;
    const { storageUploadId } = (await database.findOne<{ storageUploadId: string }>({
      model: 'uploadSessions', where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }], namespace: 'filefn',
    }))!;
    await database.update({
      model: 'uploadSessions',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }],
      data: { policy: 'test-removed-policy', uploadtarget: null },
      namespace: 'filefn',
    });
    // An abort on the default target would succeed and prove nothing.
    let aborts = 0;
    const abort = storageFixture.storage.abortMultipartUpload!;
    storageFixture.storage.abortMultipartUpload = async (input) => { aborts++; return abort(input); };
    await app.fileFn.services.files.deleteFile(CLIENT_ID, { principalId: 'user_a' });
    expect(aborts).toBe(0);
    expect(await rawSession(database, uploadSessionId)).toMatchObject({ status: 'aborted', storageUploadId, fileId: null });
    expect(storageFixture.uploads.has(storageUploadId)).toBe(true);
  });

  it('keeps a replacement whose failed completion finalized its object when its file is deleted, for the sweep to delete', async () => {
    const { database, storageFixture, app, session, key } = await releasedFinalizedSession();
    await database.update({
      model: 'uploadSessions',
      where: [{ field: 'uploadSessionId', operator: 'eq', value: session.uploadSessionId }],
      data: { expiresAt: new Date(Date.now() + 60_000).toISOString() },
      namespace: 'filefn',
    });
    // The file exists through another, published upload; deleting it ends the replacement.
    const published = await app.stage('user_a', CLIENT_ID, 'published');
    expect((await published.complete()).status).toBe(200);
    await app.fileFn.services.files.deleteFile(CLIENT_ID, { principalId: 'user_a' });
    expect(await rawSession(database, session.uploadSessionId)).toMatchObject({ status: 'aborted', fileId: null, storageUploadId: null });
    expect(storageFixture.objects.has(key)).toBe(true);

    await expire(database, session.uploadSessionId);
    expect(await app.fileFn.services.uploads.cleanupExpiredSessions()).toMatchObject({ deletedSessions: 1 });
    expect(await rawSession(database, session.uploadSessionId)).toBeNull();
    expect(storageFixture.objects.has(key)).toBe(false);
  });

  it('stops recording a multipart upload an owner abort released', async () => {
    const database = memoryAdapter();
    const app = createApp({ mode: 'multipart', database });
    const started = await app.init('alice', CLIENT_ID, Buffer.from('abort me'));
    const { uploadSessionId, uploadSessionToken } = started.json.data;
    await app.fileFn.services.uploads.abortSession(uploadSessionId, { principalId: 'alice' }, uploadSessionToken);
    expect(await rawSession(database, uploadSessionId)).toMatchObject({ status: 'aborted', storageUploadId: null });
    expect(app.fixture.uploads.size).toBe(0);
  });

  it('keeps a replacement session whose abort failed when its file is deleted, for the sweep to retry', async () => {
    const database = memoryAdapter();
    const storageFixture = createStorage('multipart');
    const app = createApp({ mode: 'multipart', database, storageFixture });
    expect((await (await app.stage('user_a', CLIENT_ID, 'published')).complete()).status).toBe(200);
    const replacement = await app.init('user_a', CLIENT_ID, Buffer.from('replacement'));
    const uploadSessionId = replacement.json.data.uploadSessionId as string;
    const { storageUploadId } = (await database.findOne<{ storageUploadId: string }>({
      model: 'uploadSessions', where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }], namespace: 'filefn',
    }))!;
    const abort = storageFixture.storage.abortMultipartUpload!;
    storageFixture.storage.abortMultipartUpload = async () => { throw new Error('test-abort-unavailable'); };
    await app.fileFn.services.files.deleteFile(CLIENT_ID, { principalId: 'user_a' });
    expect(await fileRows(database, CLIENT_ID)).toHaveLength(0);
    expect(await rawSession(database, uploadSessionId)).toMatchObject({ status: 'aborted', storageUploadId, fileId: null });
    expect(storageFixture.uploads.has(storageUploadId)).toBe(true);

    storageFixture.storage.abortMultipartUpload = abort;
    await expire(database, uploadSessionId);
    expect(await app.fileFn.services.uploads.cleanupExpiredSessions()).toMatchObject({ deletedSessions: 1 });
    expect(await rawSession(database, uploadSessionId)).toBeNull();
    expect(storageFixture.uploads.has(storageUploadId)).toBe(false);
  });
});
