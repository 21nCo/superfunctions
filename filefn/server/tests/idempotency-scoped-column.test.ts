import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Adapter } from '@superfunctions/db';
import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { createLocalStorageAdapter } from '@superfunctions/storage-local';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFileFn, getSchema, getSchemaMap } from '../src/index.js';
import { uploadText } from './local-storage-harness.js';

type Caller = { principalId: string; tenantId?: string };
type Row = Record<string, any>;
type Request = { policy: string; fileName: string; size: number; mimeType: string; fileId?: string };

const ALICE: Caller = { principalId: 'alice', tenantId: 'test-tenant' };
const BOB: Caller = { principalId: 'bob', tenantId: 'test-tenant' };
const FILE = 'file_test_scoped_column';
const BODY = Buffer.from('hello');
const REQUEST: Request = { policy: 'doc', fileName: 'a.txt', size: BODY.length, mimeType: 'text/plain', fileId: FILE };
const KEY = 'test-scoped-column-key';
const RAW_SCOPED_SHAPE = `idem_${'a'.repeat(64)}`;
const IN_FLIGHT = { code: 'FILEFN_UPLOAD_COMPLETION_IN_PROGRESS' };
const CONFLICT = { code: 'FILEFN_IDEMPOTENCY_CONFLICT' };

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
// Written out rather than imported: stored values must not change between releases.
const scoped = (caller: Caller, key: string) => `idem_${sha256(JSON.stringify([caller.principalId, caller.tenantId ?? null, key]))}`;
const past = () => new Date(Date.now() - 1000).toISOString();

describe('upload idempotency keys in their own column (FILE-44)', () => {
  let rootDir: string;

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'filefn-scoped-key-'));
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
  });

  /** `afterWrite` can hold a call behind a row it wrote; `base` shares another server's rows. */
  function makeServer(options: { afterWrite?: (model: string, data: Row) => Promise<void>; base?: Adapter; createFileFn?: typeof createFileFn } = {}) {
    const base = options.base ?? memoryAdapter();
    // Enforces both unique key columns, as the declared indexes do.
    const database = {
      ...base,
      async create(params: any) {
        for (const field of params.model === 'uploadSessions' ? ['scopedIdempotencyKey', 'idempotencyKey'] : []) {
          const value = params.data[field];
          if (value != null && (await base.findOne({ model: 'uploadSessions', where: [{ field, operator: 'eq', value }], namespace: 'filefn' }))) {
            throw new Error(`test-unique-violation ${field}`);
          }
        }
        const created = await base.create(params);
        await options.afterWrite?.(params.model, params.data);
        return created;
      },
      async update(params: any) {
        const updated = await base.update(params);
        await options.afterWrite?.(params.model, params.data);
        return updated;
      },
    } as Adapter;
    const fileFn = (options.createFileFn ?? createFileFn)({
      database,
      storage: createLocalStorageAdapter({ rootDir }),
      namespace: 'filefn',
      policies: [{ name: 'doc', contentTypes: ['text/plain'], visibility: 'private' }],
    });
    const at = (uploadSessionId: string) => [{ field: 'uploadSessionId', operator: 'eq' as const, value: uploadSessionId }];
    const server = {
      fileFn,
      base,
      init: (caller: Caller, key: string, request: Partial<Request> = {}) =>
        fileFn.createUploadSession({ ...REQUEST, ...request, idempotencyKey: key }, caller),
      session: (id: string) => base.findOne<Row>({ model: 'uploadSessions', where: at(id), namespace: 'filefn' }),
      sessions: () => base.findMany<Row>({ model: 'uploadSessions', namespace: 'filefn' }),
      versions: () => base.findMany<Row>({ model: 'fileVersions', namespace: 'filefn' }),
      patch: (id: string, data: Row) => base.update({ model: 'uploadSessions', where: at(id), data, namespace: 'filefn' }),
      /** Rewrites a session's key as an earlier server stored it. */
      storeAsLegacy: (id: string, idempotencyKey: string, data: Row = {}) =>
        server.patch(id, { scopedIdempotencyKey: null, idempotencyKey, ...data }),
      upload: (caller: Caller, key: string, request: Partial<Request> = {}) =>
        uploadText(fileFn, caller, REQUEST.fileName, BODY.toString(), REQUEST.policy, { fileId: FILE, ...request, idempotencyKey: key }),
    };
    return server;
  }

  it('declares the unique column in schema version 3', () => {
    const { uploadSessions } = getSchemaMap();
    expect(getSchema().version).toBe(3);
    expect(uploadSessions.fields.scopedIdempotencyKey).toMatchObject({ type: 'string', required: false, unique: true });
    expect(uploadSessions.indexes).toContainEqual({ name: 'filefn_sessions_scoped_idem_idx', fields: ['scopedIdempotencyKey'], unique: true });
  });

  it('stores a new session\'s scoped key only in the new column, and replays or refuses it by payload', async () => {
    const server = makeServer();
    const first = await server.init(ALICE, KEY);
    expect(await server.session(first.uploadSessionId)).toMatchObject({ scopedIdempotencyKey: scoped(ALICE, KEY), idempotencyKey: null, admission: null });
    expect((await server.init(ALICE, KEY)).uploadSessionId).toBe(first.uploadSessionId);
    await expect(server.init(ALICE, KEY, { fileName: 'b.txt' })).rejects.toMatchObject(CONFLICT);
    expect(await server.sessions()).toHaveLength(1);
  });

  /** Holds the first write `matches` accepts, once it is stored, until `release`. */
  function holdWrite(matches: (model: string, data: Row) => boolean) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    let reach!: () => void;
    const reached = new Promise<void>((resolve) => { reach = resolve; });
    let held = false;
    const afterWrite = async (model: string, data: Row) => {
      if (held || !matches(model, data)) return;
      held = true;
      reach();
      await released;
    };
    return { afterWrite, reached, release };
  }

  it('admits one session for concurrent inits of one caller, and one each for callers sharing a raw key', async () => {
    const server = makeServer();
    const [one, two, bob, otherTenant] = await Promise.all([
      server.init(ALICE, KEY),
      server.init(ALICE, KEY),
      server.init(BOB, KEY, { fileId: undefined }),
      server.init({ ...ALICE, tenantId: 'other-tenant' }, KEY, { fileId: undefined }),
    ]);
    expect(two.uploadSessionId).toBe(one.uploadSessionId);
    expect(new Set([one, bob, otherTenant].map((session) => session.uploadSessionId)).size).toBe(3);
    expect(await server.sessions()).toHaveLength(3);
  });

  it('gives a caller their key when another caller\'s legacy raw key equals its scoped value', async () => {
    const server = makeServer();
    const legacy = await server.init(BOB, 'test-bob-key');
    const raw = scoped(ALICE, KEY);
    await server.storeAsLegacy(legacy.uploadSessionId, raw);

    const alice = await server.init(ALICE, KEY);
    expect(alice.uploadSessionId).not.toBe(legacy.uploadSessionId);
    expect((await server.init(ALICE, KEY)).uploadSessionId).toBe(alice.uploadSessionId);
    // The legacy row still answers its own caller, by its raw key.
    expect((await server.init(BOB, raw)).uploadSessionId).toBe(legacy.uploadSessionId);
  });

  it('keeps a key apart from the caller\'s own raw key equal to its scoped value', async () => {
    const server = makeServer();
    const raw = scoped(ALICE, KEY);
    const current = await server.init(ALICE, KEY);
    // The raw key names no legacy row, so it gets a session of its own.
    const other = await server.init(ALICE, raw);
    expect(other.uploadSessionId).not.toBe(current.uploadSessionId);
    // With that session stored as 0.6 did, each key still finds its own.
    await server.storeAsLegacy(other.uploadSessionId, raw);
    expect((await server.init(ALICE, KEY)).uploadSessionId).toBe(current.uploadSessionId);
    expect((await server.init(ALICE, raw)).uploadSessionId).toBe(other.uploadSessionId);
  });

  it('replays an owned, completed 0.6 upload whose raw key looks scoped, without a second version (TIDY-800)', async () => {
    const server = makeServer();
    const done = await server.upload(ALICE, RAW_SCOPED_SHAPE);
    await server.storeAsLegacy(done.uploadSessionId, RAW_SCOPED_SHAPE);

    expect(await server.init(ALICE, RAW_SCOPED_SHAPE)).toMatchObject({ ...done, status: 'completed', versionConfirmed: true });
    expect(await server.fileFn.completeUploadSession({ uploadSessionId: done.uploadSessionId }, ALICE)).toMatchObject(done);
    await expect(server.init(ALICE, RAW_SCOPED_SHAPE, { fileName: 'b.txt' })).rejects.toMatchObject(CONFLICT);
    expect((await server.init(BOB, RAW_SCOPED_SHAPE, { fileId: undefined })).uploadSessionId).not.toBe(done.uploadSessionId);
    expect((await server.versions()).map((row) => row.versionId)).toEqual([done.versionId]);
  });

  it('replays a 0.7 or 0.8 row to its own caller only', async () => {
    const server = makeServer();
    const done = await server.upload(ALICE, KEY);
    await server.storeAsLegacy(done.uploadSessionId, scoped(ALICE, KEY));

    expect(await server.init(ALICE, KEY)).toMatchObject({ ...done, status: 'completed' });
    await expect(server.init(ALICE, KEY, { fileName: 'b.txt' })).rejects.toMatchObject(CONFLICT);
    const others = [
      await server.init(BOB, KEY, { fileId: undefined }),
      await server.init(BOB, scoped(ALICE, KEY), { fileId: undefined }),
      await server.init({ principalId: 'alice' }, KEY, { fileId: undefined }),
    ];
    expect(others.map((session) => session.uploadSessionId)).not.toContain(done.uploadSessionId);
    expect(await server.versions()).toHaveLength(1);
  });

  it('refuses a key an 0.8 server is still admitting, then recovers it once abandoned', async () => {
    const server = makeServer();
    const pending = await server.init(ALICE, KEY);
    await server.storeAsLegacy(pending.uploadSessionId, scoped(ALICE, KEY), { admission: 'pending' });
    await expect(server.init(ALICE, KEY)).rejects.toMatchObject(IN_FLIGHT);
    // Sent as a raw key, its scoped value never reaches the pending session.
    expect((await server.init(ALICE, scoped(ALICE, KEY))).uploadSessionId).not.toBe(pending.uploadSessionId);

    await server.patch(pending.uploadSessionId, { createdAt: '2026-12-01T00:00:00.000Z' });
    expect((await server.init(ALICE, KEY)).uploadSessionId).toBe(pending.uploadSessionId);
    expect(await server.session(pending.uploadSessionId)).toMatchObject({ admission: null });
  });

  it('gives way to a session an 0.8 server stored for the key during the init', async () => {
    let race = true;
    const server = makeServer({
      async afterWrite(model, row) {
        if (!race || model !== 'uploadSessions') return;
        race = false;
        await server.base.create({
          model: 'uploadSessions',
          data: { ...row, uploadSessionId: 'test-old-server-session', scopedIdempotencyKey: null, idempotencyKey: row.scopedIdempotencyKey, admission: null },
          namespace: 'filefn',
        });
      },
    });
    await expect(server.init(ALICE, KEY)).rejects.toMatchObject(IN_FLIGHT);
    expect((await server.init(ALICE, KEY)).uploadSessionId).toBe('test-old-server-session');
    expect((await server.sessions()).filter((row) => row.status === 'pending')).toHaveLength(1);
  });

  it('clears the expired key of completed legacy sessions, and keeps every completed row', async () => {
    const server = makeServer();
    const upload = (key: string) => server.upload(ALICE, key, { fileId: undefined });
    const raw = await upload('test-raw');
    const scopedLegacy = await upload('test-scoped');
    const live = await upload('test-live');
    const current = await upload('test-current');
    await server.storeAsLegacy(raw.uploadSessionId, 'test-raw', { expiresAt: past() });
    await server.storeAsLegacy(scopedLegacy.uploadSessionId, scoped(ALICE, 'test-scoped'), { expiresAt: past() });
    await server.storeAsLegacy(live.uploadSessionId, 'test-live');
    await server.patch(current.uploadSessionId, { expiresAt: past() });

    expect(await server.fileFn.cleanupExpiredSessions()).toMatchObject({ deletedSessions: 0 });
    for (const { uploadSessionId } of [raw, scopedLegacy]) {
      expect(await server.session(uploadSessionId)).toMatchObject({ status: 'completed', idempotencyKey: null, idempotencyPayloadHash: null });
    }
    expect(await server.session(live.uploadSessionId)).toMatchObject({ idempotencyKey: 'test-live', idempotencyPayloadHash: expect.any(String) });
    expect(await server.session(current.uploadSessionId)).toMatchObject({ scopedIdempotencyKey: scoped(ALICE, 'test-current'), idempotencyPayloadHash: expect.any(String) });
    expect(await server.versions()).toHaveLength(4);
    for (const [key, old] of [['test-raw', raw], ['test-scoped', scopedLegacy]] as const) {
      expect((await server.init(ALICE, key, { fileId: undefined })).uploadSessionId).not.toBe(old.uploadSessionId);
    }
  });

  it('clears expired legacy keys in bounded batches, so a later sweep goes on where one stopped', async () => {
    const base = memoryAdapter();
    // Before makeServer, which copies the adapter's methods.
    const queries = vi.spyOn(base, 'updateMany');
    const server = makeServer({ base });
    const { uploadSessionId } = await server.upload(ALICE, KEY);
    const stored = (await server.session(uploadSessionId))!;
    for (let i = 0; i < 1000; i++) {
      const { id: _id, ...row } = stored;
      await server.base.create({
        model: 'uploadSessions',
        data: { ...row, uploadSessionId: `test-old-${i}`, scopedIdempotencyKey: null, idempotencyKey: `test-old-key-${i}`, expiresAt: past() },
        namespace: 'filefn',
      });
    }
    const keyed = async () => (await server.sessions()).filter((row) => row.idempotencyKey != null).length;
    queries.mockClear();
    await server.fileFn.cleanupExpiredSessions();
    expect(await keyed()).toBe(100);
    // D1 binds at most 100 values in one query.
    expect(queries.mock.calls.map(([{ where }]) => (where![0].value as string[]).length)).toEqual(Array(10).fill(90));
    await server.fileFn.cleanupExpiredSessions();
    expect(await keyed()).toBe(0);
    expect(await server.sessions()).toHaveLength(1001);
  });

  it('keeps the record of a deleted file when its legacy session expires, without its key', async () => {
    const server = makeServer();
    const done = await server.upload(ALICE, KEY);
    await server.storeAsLegacy(done.uploadSessionId, KEY, { expiresAt: past() });
    await server.fileFn.services.files.deleteFile(done.fileId, ALICE);
    expect(await server.session(done.uploadSessionId)).toMatchObject({ completionClaim: 'file-deleted', idempotencyKey: KEY });

    expect(await server.fileFn.cleanupExpiredSessions()).toMatchObject({ deletedSessions: 0 });
    expect(await server.session(done.uploadSessionId)).toMatchObject({ status: 'completed', completionClaim: 'file-deleted', idempotencyKey: null });
    expect((await server.init(ALICE, KEY)).uploadSessionId).not.toBe(done.uploadSessionId);
  });

  it('clears an expired legacy key although the sweep cannot confirm its storage target', async () => {
    const server = makeServer();
    const { uploadSessionId } = await server.upload(ALICE, KEY);
    await server.storeAsLegacy(uploadSessionId, KEY, { expiresAt: past(), policy: 'test-unregistered-policy' });
    // A part row its cleanup left, which only a confirmed target may delete.
    await server.base.create({
      model: 'uploadParts',
      data: { uploadSessionId, partNumber: 1, etag: 'test-etag', size: BODY.length, createdAt: past() },
      namespace: 'filefn',
    });

    await server.fileFn.cleanupExpiredSessions();
    expect(await server.session(uploadSessionId)).toMatchObject({ status: 'completed', idempotencyKey: null });
    expect(await server.base.findMany({ model: 'uploadParts', namespace: 'filefn' })).toHaveLength(1);
    expect((await server.init(ALICE, KEY)).uploadSessionId).not.toBe(uploadSessionId);
  });

  it('keeps the published file when a completion stalls after its create while a sweep finishes its expired legacy session', async () => {
    const hold = holdWrite((model) => model === 'files');
    const server = makeServer({ afterWrite: hold.afterWrite });
    const completion = server.upload(ALICE, KEY);
    await hold.reached;
    const [{ uploadSessionId }] = await server.sessions();
    await server.storeAsLegacy(uploadSessionId, KEY, { expiresAt: past() });

    // Another process, whose sweep is not serialized behind the stalled call.
    vi.resetModules();
    const other = makeServer({ base: server.base, createFileFn: (await import('../src/index.js')).createFileFn });
    await other.fileFn.cleanupExpiredSessions();
    hold.release();

    const { fileId, versionId } = await completion;
    expect(await server.base.findMany({ model: 'files', namespace: 'filefn' })).toMatchObject([{ fileId, currentVersionId: versionId }]);
    expect((await server.versions()).map((row) => row.versionId)).toEqual([versionId]);
    expect(await server.session(uploadSessionId)).toMatchObject({ status: 'completed', idempotencyKey: null });
  });

  it('lets a file delete finish when a sweep runs between its first mark and its claim', async () => {
    const hold = holdWrite((model, data) => model === 'uploadSessions' && data.completionPublication?.fileDeleted && !data.completionClaim);
    const server = makeServer({ afterWrite: hold.afterWrite });
    const done = await server.upload(ALICE, KEY);
    await server.storeAsLegacy(done.uploadSessionId, KEY, { expiresAt: past() });
    const deletion = server.fileFn.services.files.deleteFile(done.fileId, ALICE);
    await hold.reached;
    await server.fileFn.cleanupExpiredSessions();
    hold.release();

    await deletion;
    expect(await server.base.findMany({ model: 'files', namespace: 'filefn' })).toEqual([]);
    expect(await server.versions()).toEqual([]);
    expect(await server.session(done.uploadSessionId)).toMatchObject({ status: 'completed', completionClaim: 'file-deleted', idempotencyKey: null });
  });

  describe('shared rows fixture', () => {
    const { cases } = JSON.parse(
      readFileSync(new URL('../../python/tests/fixtures/upload_idempotency_rows.json', import.meta.url), 'utf8'),
    ) as { cases: Array<{ name: string; caller: Caller; key: string; request: Request; scopedKeyOf: string; payloadOf: string; row: Row }> };

    it.each(cases)('replays: $name', async ({ caller, key, request, scopedKeyOf, payloadOf, row }) => {
      const server = makeServer();
      const values: Record<string, string> = { '<scoped>': `idem_${sha256(scopedKeyOf)}`, '<payload>': sha256(payloadOf) };
      const stored: Row = Object.fromEntries(Object.entries(row).map(([field, value]) => [field, values[value] ?? value]));
      const { fileId, completionVersionId: versionId, storageKey, mimeType, size, ownerId, tenantId, createdAt } = stored;
      const create = (model: string, data: Row) => server.base.create({ model, data, namespace: 'filefn' });
      await create('uploadSessions', stored);
      await create('fileVersions', { versionId, fileId, storageKey, mimeType, size, tenantId, createdAt });
      await create('files', {
        fileId, currentVersionId: versionId, originVersionId: versionId, ownerId, tenantId, visibility: 'private',
        policy: stored.policy, mimeType, size, name: stored.fileName, metadata: {}, createdAt, updatedAt: createdAt,
      });

      const replay = await server.init(caller, key, request);
      expect(replay).toMatchObject({ uploadSessionId: stored.uploadSessionId, fileId, versionId, status: 'completed', versionConfirmed: true });
      await expect(server.init(caller, key, { ...request, size: size + 1 })).rejects.toMatchObject(CONFLICT);
      expect(await server.sessions()).toHaveLength(1);
      expect(await server.versions()).toHaveLength(1);
    });
  });
});
