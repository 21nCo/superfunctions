import { readFile } from 'node:fs/promises';
import { PGlite, types, type Transaction } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite/vector';
import { drizzle } from 'drizzle-orm/postgres-js';
import type postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryFn, memoryfn, PostgresAdapter, type StorageAdapter } from '../src/index';
import { MAX_SOURCE_CHUNKS } from '../src/storage/adapter';
import * as schema from '../src/storage/pg/schema';
import { migrations } from './database-contract';
import { describeSourceContract } from './source-contract';

/** What `postgres(url)` does in the source under test. */
const driver = vi.hoisted(() => ({ open: (_url: string): unknown => { throw new Error('not set'); } }));
vi.mock('postgres', () => ({ default: (url: string) => driver.open(url) }));

const url = 'postgres://localhost/test';
const scope = { tenantId: 'a', containerTags: ['docs'] };
const source = { ...scope, sourceKey: 'guide.md' };
const embedding = (index: number) => Array.from({ length: 1536 }, (_, i) => i === index ? 1 : 0);
const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const storageOf = (memory: MemoryFn) => (memory as unknown as { storage: Required<StorageAdapter> }).storage;
const urlStorage = () => storageOf(memoryfn({ storage: { kind: 'pg', url } }));

type Sql = Pick<PGlite | Transaction, 'query'>;
const text = (value: string) => value;
const parsers = { [types.TIMESTAMPTZ]: text, [types.TIMESTAMP]: text };

/** A stand-in for a postgres.js client that records every statement and runs it on PGlite. */
function standIn(server: PGlite) {
  const statements: Array<{ query: string; params: unknown[] }> = [];
  let ended = false;
  const checkOpen = () => {
    if (ended) throw new Error('The postgres client has ended');
  };
  const connect = (on: Sql, depth = 0): Record<string, unknown> => ({
    options: { parsers: {}, serializers: {} },
    unsafe(query: string, params: unknown[] = []) {
      const run = async (rowMode: 'array' | 'object') => {
        // postgres.js yields before handing a query to its connection pool.
        await Promise.resolve();
        checkOpen();
        statements.push({ query, params });
        return on.query<any>(query, params, { rowMode, parsers }).then(result => result.rows);
      };
      return { then: (...handlers: [any, any]) => run('object').then(...handlers), values: () => run('array') };
    },
    begin: (operation: (tx: unknown) => Promise<unknown>) => {
      checkOpen();
      return server.transaction(tx => operation(connect(tx, 1)));
    },
    async savepoint(operation: (tx: unknown) => Promise<unknown>) {
      checkOpen();
      await on.query(`SAVEPOINT s${depth}`);
      try { return await operation(connect(on, depth + 1)); } catch (error) { await on.query(`ROLLBACK TO SAVEPOINT s${depth}`); throw error; }
    },
  });
  return { statements, client: { ...connect(server), end: vi.fn(async () => { ended = true; }) } };
}

let server: PGlite;
beforeAll(async () => {
  server = await PGlite.create({ extensions: { vector } });
  for (const name of migrations) await server.exec(await readFile(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
}, 60_000);
afterAll(async () => { await server?.close(); });

let current: ReturnType<typeof standIn>;
const open = vi.fn((_url: string): unknown => current.client);
beforeEach(async () => {
  await server.exec('TRUNCATE memory_relationships, memories');
  current = standIn(server);
  open.mockClear();
  driver.open = open;
});

describe('loading the postgres driver', () => {
  let loaded: string[] = [];
  /** The entry in a fresh module graph, which records each load of a driver module, or refuses it. */
  const fresh = async (refused = false): Promise<typeof import('../src/index')> => {
    loaded = [];
    const load = (name: string) => { if (refused) throw new Error(`REFUSED: ${name}`); loaded.push(name); };
    vi.resetModules();
    vi.doMock('postgres', () => { load('postgres'); return { default: (url: string) => driver.open(url) }; });
    vi.doMock('drizzle-orm/postgres-js', () => { load('drizzle-orm/postgres-js'); return { drizzle }; });
    return import('../src/index');
  };
  afterAll(() => { vi.doUnmock('drizzle-orm/postgres-js'); vi.resetModules(); });

  it('is not part of importing an entry or of creating and closing a memory', async () => {
    const entry = await fresh(true);
    const pg = await import('../src/storage/pg/index');
    expect(pg).toHaveProperty('PostgresAdapter');
    expect(pg).not.toHaveProperty('openForSourceWrite');
    expect(pg).not.toHaveProperty('sourceOpeners');
    expect(pg).not.toHaveProperty('capturePostgresJson');
    const unused = entry.memoryfn({ storage: { kind: 'pg', url } });
    await unused.close();
    await expect(unused.forget({ ...scope, id: id(1) })).rejects.toThrow('MEMORY_STORAGE_CLOSED');
    // The refusal works: a call does ask for the driver, and close() has nothing to close then.
    const memory = entry.memoryfn({ storage: { kind: 'pg', url } });
    await expect(memory.forget({ ...scope, id: id(1) })).rejects.toMatchObject({ cause: { message: expect.stringContaining('REFUSED') } });
    await memory.close();
    expect(open).not.toHaveBeenCalled();
  });

  it('happens once, with the first calls, which share one connection that close() ends', async () => {
    const { memoryfn } = await fresh();
    const memory = memoryfn({ storage: { kind: 'pg', url } });
    expect(loaded).toEqual([]);
    const added = await Promise.all(['one', 'two'].map(content => memory.add({ ...scope, content })));
    await memory.add({ ...scope, content: 'three' });
    expect(added.map(({ memories }) => memories[0].content)).toEqual(['one', 'two']);
    expect(loaded.sort()).toEqual(['drizzle-orm/postgres-js', 'postgres']);
    expect(open.mock.calls).toEqual([[url]]);
    expect(current.client.end).not.toHaveBeenCalled();
    await memory.close();
    expect(current.client.end).toHaveBeenCalledTimes(1);
  });
});

describe('storage.url', () => {
  it('refuses wrong settings at once', () => {
    expect(() => memoryfn({ storage: { kind: 'pg' } })).toThrow('Postgres connection URL is required');
    expect(() => memoryfn({ storage: { kind: 'pg', url, connection: {} } })).toThrow('connections are caller-owned');
    expect(() => memoryfn({ storage: { kind: 'pg', url }, embedder: { provider: 'openai', model: 'test', apiKey: 'test', dims: 768 } })).toThrow('MEMORY_EMBEDDING_DIMENSION_MISMATCH');
  });

  it('fails the calls, not the setup, when the URL cannot be read, and tries again with the next call', async () => {
    const storage = urlStorage();
    open.mockImplementationOnce(() => { throw new TypeError('Invalid URL'); });
    const results = await Promise.allSettled([storage.getMemory({ ...scope, id: id(1) }), storage.deleteSource(source)]);
    expect(results).toMatchObject([{ reason: { message: 'Invalid URL' } }, { reason: { message: 'Invalid URL' } }]);
    expect(open).toHaveBeenCalledTimes(1);
    expect(await storage.getMemory({ ...scope, id: id(1) })).toBeNull();
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('ends a connection that is still opening', async () => {
    const storage = urlStorage();
    const first = storage.getMemory({ ...scope, id: id(1) });
    const second = storage.getSourceState(source);
    const closing = storage.close();
    const late = expect(storage.getMemory({ ...scope, id: id(2) })).rejects.toThrow('MEMORY_STORAGE_CLOSED');
    const [result, sourceState] = await Promise.all([first, second, closing, late]);
    expect(current.client.end).toHaveBeenCalledTimes(1);
    expect(result).toBeNull();
    expect(sourceState).toBeNull();
  });

  it('rejects a blank tenant on the first forget before reading tag entries', async () => {
    const containerTags = ['docs'];
    Object.defineProperty(containerTags, 0, { get() { throw new Error('tag read'); } });
    const memory = memoryfn({ storage: { kind: 'pg', url } });

    await expect(memory.forget({ tenantId: ' ', containerTags, id: id(1) })).rejects.toThrow('MEMORY_SCOPE_REQUIRED');
    expect(open).not.toHaveBeenCalled();
  });

  it('works on the input as it was when the first call was made', async () => {
    await new PostgresAdapter(drizzle(current.client as unknown as postgres.Sql, { schema })).insertMemories([1, 2].map(n => ({ ...scope, id: id(n), content: `memory ${n}` })));
    const input = { ...scope, id: id(1), containerTags: ['docs'] };
    const deleted = urlStorage().deleteMemory(input);
    input.id = id(2);
    input.containerTags.push('other');
    await deleted;
    expect((await server.query('SELECT content FROM memories WHERE deleted_at IS NULL')).rows).toEqual([{ content: 'memory 2' }]);
  });

  it('binds the indexed tags for the first scoped forget', async () => {
    const direct = new PostgresAdapter(drizzle(current.client as unknown as postgres.Sql, { schema }));
    await direct.insertMemories([{ ...scope, id: id(1) }]);
    current.statements.length = 0;
    const containerTags = [...scope.containerTags];
    const noTags: string[] = [];
    containerTags[Symbol.iterator] = noTags.values.bind(noTags);
    const memory = memoryfn({ storage: { kind: 'pg', url } });

    try {
      await memory.forget({ ...scope, id: id(1), containerTags });
      const lock = current.statements.find(({ query }) => query.includes('for update'));
      expect(lock?.query).toContain('@>');
      expect(lock?.params).toEqual(expect.arrayContaining([expect.stringMatching(/^\{"?docs"?\}$/)]));
    } finally { await memory.close(); }
  });

  it('preserves a non-enumerable revision guard on the first forget', async () => {
    const direct = new PostgresAdapter(drizzle(current.client as unknown as postgres.Sql, { schema }));
    await direct.insertMemories([1, 2].map(n => ({ ...scope, id: id(n), content: `memory ${n}` })));
    await direct.insertRelationships([{ ...scope, id: id(9), fromId: id(1), toId: id(2) }]);

    const memory = memoryfn({ storage: { kind: 'pg', url } });
    const input = Object.defineProperty({ ...scope, id: id(1) }, 'expectedRevision', { value: 0 });
    try {
      await expect(memory.forget(input)).rejects.toThrow('MEMORY_REVISION_CONFLICT');
      expect(await direct.getMemory(input)).toMatchObject({ content: 'memory 1', revision: 1 });
      expect((await server.query('SELECT id FROM memory_relationships')).rows).toEqual([{ id: id(9) }]);
    } finally { await memory.close(); }
  });

  it('captures scope, ID and revision from class instances before opening', async () => {
    const direct = new PostgresAdapter(drizzle(current.client as unknown as postgres.Sql, { schema }));
    await direct.insertMemories([1, 2].map(n => ({ ...scope, id: id(n) })));
    class DeleteInput {
      id = id(1);
      expectedRevision = 1;
      get tenantId() { return scope.tenantId; }
      get containerTags() { return scope.containerTags; }
    }

    const storage = urlStorage();
    const input = new DeleteInput();
    const deleting = storage.deleteMemory(input);
    input.id = id(2);
    input.expectedRevision = 0;
    try {
      await deleting;
      expect(await direct.getMemory({ ...scope, id: id(1) })).toBeNull();
      expect(await direct.getMemory({ ...scope, id: id(2) })).toMatchObject({ revision: 1 });
    } finally { await storage.close(); }
  });

  it('captures the first write’s JSON metadata before opening', async () => {
    class Metadata {
      label = 'first';
      toJSON() { return { label: this.label }; }
    }
    const metadata = new Metadata();
    const storage = urlStorage();
    const inserted = storage.insertMemories([{ ...scope, id: id(1), metadata }]);
    metadata.label = 'later';
    try {
      await expect(inserted).resolves.toMatchObject([{ metadata: { label: 'first' } }]);
    } finally { await storage.close(); }
  });

  const { rawJSON } = JSON as typeof JSON & { rawJSON?: (text: string) => unknown };
  it.skipIf(!rawJSON)('binds exact JSON numbers on first inserts, updates and searches', async () => {
    const exact = '9007199254740993';
    const metadata = { nested: { n: rawJSON!(exact) } };
    const storage = Array.from({ length: 3 }, urlStorage);
    const [insert, update, search] = storage;
    const storedNumber = async () => (await server.query("SELECT metadata #>> '{nested,n}' AS exact FROM memories")).rows;

    try {
      await insert.insertMemories([{ ...scope, id: id(1), embedding: embedding(0), metadata }]);
      expect(await storedNumber()).toEqual([{ exact }]);
      await insert.updateMemory({ ...scope, id: id(1), expectedRevision: 1, changes: { metadata: { n: 0 } } });
      await update.updateMemory({ ...scope, id: id(1), expectedRevision: 2, changes: { metadata } });
      expect(await storedNumber()).toEqual([{ exact }]);
      await expect(search.searchVectors({ ...scope, embedding: embedding(0), topK: 1, filters: metadata }))
        .resolves.toMatchObject([{ id: id(1) }]);
    } finally { await Promise.all(storage.map(adapter => adapter.close())); }
  });

  it('does not open if metadata serialization closes storage first', async () => {
    const storage = urlStorage();
    let closing: Promise<void> | undefined;
    const metadata = { toJSON() { closing = storage.close(); return { label: 'test' }; } };

    await expect(storage.insertMemories([{ ...scope, id: id(1), metadata }])).rejects.toThrow('MEMORY_STORAGE_CLOSED');
    await closing;
    expect(open).not.toHaveBeenCalled();
    expect(current.statements).toHaveLength(0);
  });

  it.each(['replaceSource', 'replaceSourceIfChanged'] as const)('checks the first %s chunk limit before reading entries', async method => {
    const chunks = new Array(MAX_SOURCE_CHUNKS + 1);
    Object.defineProperty(chunks, 0, { get() { throw new Error('chunk read'); } });
    const storage = urlStorage();
    await expect(storage[method]({ ...source, contentHash: 'hash-1', chunks }))
      .rejects.toMatchObject({ code: 'MEMORY_SOURCE_LIMIT_EXCEEDED' });
    expect(open).not.toHaveBeenCalled();
  });

  it('rejects both empty writes and transactions after closing an opened connection', async () => {
    const storage = urlStorage();
    await storage.getMemory({ ...scope, id: id(1) });
    await storage.close();
    const statementsBefore = current.statements.length;
    const transaction = vi.fn(async () => {});

    await expect(storage.insertMemories([])).rejects.toThrow('MEMORY_STORAGE_CLOSED');
    await expect(storage.transaction(transaction)).rejects.toThrow('MEMORY_STORAGE_CLOSED');
    expect(transaction).not.toHaveBeenCalled();
    expect(current.statements).toHaveLength(statementsBefore);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('declares what PostgresAdapter declares when the memory is created', () => {
    expect(urlStorage()).toMatchObject({ embeddingDimensions: 1536, excludesSources: true });
    const search = vi.spyOn(PostgresAdapter.prototype, 'searchVectors');
    try { expect(urlStorage().excludesSources).toBe(false); } finally { search.mockRestore(); }
  });

  it('sends the statements that PostgresAdapter sends on a Drizzle database', async () => {
    const embedder = { embed: async () => embedding(0), embedBatch: async (texts: string[]) => texts.map((_, index) => embedding(index)) };
    const memories = [1, 2, 3].map(n => ({ ...scope, id: id(n), content: `memory ${n}`, embedding: embedding(n), metadata: { n } }));
    const chunks = [{ ...scope, content: 'chunk', embedding: embedding(4) }];
    const steps: Array<[string, (storage: Required<StorageAdapter>) => Promise<unknown>]> = [
      ['insertMemories', storage => storage.insertMemories(memories)],
      ['insertRelationships', storage => storage.insertRelationships([{ ...scope, id: id(9), fromId: id(1), toId: id(2) }])],
      ['searchVectors', storage => storage.searchVectors({ ...scope, embedding: embedding(1), topK: 2, threshold: 0.5, filters: { n: 1 }, excludeSources: true })],
      ['getMemory', storage => storage.getMemory({ ...scope, id: id(1) })],
      ['updateMemory', storage => storage.updateMemory({ ...scope, id: id(1), expectedRevision: 1, changes: { content: 'new', embedding: embedding(5) } })],
      ['deleteMemory', storage => storage.deleteMemory({ ...scope, id: id(2) })],
      ['replaceSource', storage => storage.replaceSource({ ...source, contentHash: 'hash-1', chunks })],
      ['getSourceState', storage => storage.getSourceState(source)],
      ['replaceSourceIfChanged', storage => storage.replaceSourceIfChanged({ ...source, contentHash: 'hash-1', chunks })],
      ['deleteSource', storage => storage.deleteSource(source)],
      ['transaction', storage => storage.transaction(async tx => {
        await tx.updateMemory({ ...scope, id: id(3), expectedRevision: 1, changes: { content: 'outer', embedding: embedding(6) } });
        const abort = new Error('abort');
        await expect(tx.transaction!(async inner => {
          await inner.replaceSource({ ...source, contentHash: 'hash-2', chunks });
          throw abort;
        })).rejects.toBe(abort);
        return tx.getMemory({ ...scope, id: id(3) });
      })],
      ['documents', async storage => {
        const memory = new MemoryFn({ storage: { kind: 'adapter', adapter: storage } }, storage, embedder);
        const { unchanged, chunks: count } = await memory.upsertDocument({ ...source, content: '# One\n\nText.\n\n# Two\n\nText.' });
        return [unchanged, count, await memory.forgetBySource(source)];
      }],
    ];
    const record = async (create: () => StorageAdapter) => {
      await server.exec('TRUNCATE memory_relationships, memories');
      current = standIn(server);
      const storage = create() as Required<StorageAdapter>;
      const calls: Array<{ name: string; result: unknown; statements: typeof current.statements }> = [];
      for (const [name, step] of steps) {
        const result = await step(storage);
        // The server chooses the ids of source chunks.
        calls.push({ name, result: name.startsWith('replaceSource') ? undefined : result, statements: current.statements.splice(0) });
      }
      return calls;
    };
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 0, 2) });
    try {
      const direct = await record(() => new PostgresAdapter(drizzle(current.client as unknown as postgres.Sql, { schema })));
      expect(direct.filter(({ statements }) => !statements.length)).toEqual([]);
      expect(direct.at(-1)?.result).toEqual([false, 2, { sourceKey: source.sourceKey, deleted: 2 }]);
      expect(open).not.toHaveBeenCalled();
      expect(await record(urlStorage)).toEqual(direct);
      expect(open).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  describe('on PGlite', () => {
    let storage: StorageAdapter;
    beforeEach(({ skip, task }) => {
      skip(/^accepts (chunks totalling the byte limit|a replacement at the chunk limit)/.test(task.name), 'more than PGlite can take in one statement; postgres.test.ts runs these cases');
      storage = urlStorage();
    });
    describeSourceContract('storage.url', () => storage, async () => (await server.query('SELECT id FROM memory_relationships')).rows.length);
  });
});
