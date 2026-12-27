import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite/vector';
import { drizzleAdapter } from '@superfunctions/db/adapters/drizzle';
import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryfn, PostgresAdapter, type MemoryDatabase, type MemoryFnConfig } from '../src/index';
import { describeDatabaseContract, migrations, storageFor, type DatabaseSetup } from './database-contract';

/** `database` with `wrap` around the `rawSql` that it gives out, also inside a transaction. */
const withRawSql = (database: MemoryDatabase, wrap: (rawSql: NonNullable<MemoryDatabase['rawSql']>) => MemoryDatabase['rawSql']): MemoryDatabase => ({
  rawSql: wrap(database.rawSql!),
  transaction: (operation, options) => database.transaction(trx => operation({ ...trx, rawSql: wrap(trx.rawSql!) }), options),
});

describe('storage.database', () => {
  let client: PGlite;
  let setup: DatabaseSetup;

  beforeAll(async () => {
    client = await PGlite.create({ extensions: { vector } });
    for (const name of migrations) await client.exec(await readFile(new URL(`../migrations/${name}`, import.meta.url), 'utf8'));
    setup = {
      database: drizzleAdapter({ db: drizzle(client), dialect: 'postgres' }),
      query: async sql => (await client.query<Record<string, any>>(sql)).rows,
    };
  }, 60_000);
  afterAll(async () => { await client?.close(); });
  beforeEach(({ skip, task }) => {
    skip(task.name.startsWith('accepts chunks totalling the byte limit'), 'PGlite is a 32-bit build and runs out of memory; postgres.test.ts runs this case');
  });

  describeDatabaseContract('storage.database on PGlite', () => setup);

  it('is also accepted by PostgresAdapter, and stays open after close', async () => {
    const adapter = new PostgresAdapter(setup.database);
    await adapter.insertMemories([{ tenantId: 'a', containerTags: [], content: 'kept' }]);
    await adapter.close();
    await memoryfn({ storage: { kind: 'pg', database: setup.database } }).close();
    expect(await setup.query('SELECT content FROM memories')).toEqual([{ content: 'kept' }]);
  });

  it('opens a source write at read committed and gives rawSql only text, numbers and null', async () => {
    const statements: Array<{ sql: string; params: readonly unknown[] }> = [];
    const database = withRawSql(setup.database, rawSql => ({
      ...rawSql, query: (sql, params = []) => { statements.push({ sql, params }); return rawSql.query(sql, params); },
    }));
    const transaction = vi.spyOn(database, 'transaction');
    const storage = storageFor(database);
    const scope = { tenantId: 'a', containerTags: ['docs'] };
    await storage.insertMemories([{ ...scope, content: 'plain', metadata: { kind: 'note' }, isLatest: true }]);
    await storage.replaceSource({ ...scope, sourceKey: 'guide.md', contentHash: 'hash-1', chunks: [{ ...scope, content: 'chunk' }] });
    expect(transaction.mock.calls.map(([, options]) => options)).toEqual([undefined, { isolationLevel: 'read_committed' }]);
    expect(statements.flatMap(({ params }) => params).filter(param => param !== null && !['string', 'number'].includes(typeof param))).toEqual([]);
    // Drivers that encode JSON themselves would store a string if the text were bound as jsonb.
    expect(statements[0].sql).toContain('?::text::jsonb');
  });

  describe('with a driver that returns vectors', () => {
    const scope = { tenantId: 'a', containerTags: ['docs'] };
    const first = Array.from({ length: 1536 }, (_, index) => index % 2 ? 0.5 : -0.25);
    const second = first.map(value => value / 2);
    /** The storage on a database whose driver has parsed the text of each `column` with `parse`. */
    const parsing = (parse: (text: string) => unknown, column = 'embedding') => storageFor(withRawSql(setup.database, rawSql => ({
      ...rawSql, query: async <Row>(sql: string, params?: Parameters<typeof rawSql.query>[1]) => (await rawSql.query<Record<string, unknown>>(sql, params))
        .map(row => typeof row[column] === 'string' ? { ...row, [column]: parse(row[column]) } : row) as Row[],
    })));

    it.each<[string, (text: string) => unknown]>([['as text', text => text], ['as numbers', text => JSON.parse(text)]])('%s, reads and writes them alike', async (_form, parse) => {
      const storage = parsing(parse);
      const [row] = await storage.insertMemories([{ ...scope, content: 'one', embedding: first, metadata: { list: [1, 2] } }]);
      expect(row).toMatchObject({ content: 'one', embedding: first, containerTags: ['docs'], metadata: { list: [1, 2] } });
      expect(await storage.getMemory({ ...scope, id: row.id })).toEqual(row);
      expect((await storage.searchVectors({ ...scope, embedding: first, topK: 1 })).map(found => found.embedding)).toEqual([first]);
      expect(await storage.updateMemory({ ...scope, id: row.id, expectedRevision: 1, changes: { content: 'two', embedding: second } })).toMatchObject({ embedding: second, revision: 2 });
      expect(await storage.replaceSource({ ...scope, sourceKey: 'guide.md', contentHash: 'hash-1', chunks: [{ ...scope, content: 'chunk', embedding: first }] })).toMatchObject([{ embedding: first }]);
      expect(await setup.query('SELECT count(*)::int AS count FROM memories')).toEqual([{ count: 2 }]);
    });

    it.each<[string, string, (text: string) => unknown]>([
      ['vectors', 'embedding', text => ({ text })], ['times', 'created_at', text => Date.parse(text)],
    ])('and %s in a form that cannot be read, stores nothing', async (_form, column, parse) => {
      const [row] = await storageFor(setup.database).insertMemories([{ ...scope, content: 'kept', embedding: first }]);
      const storage = parsing(parse, column);
      await expect(storage.insertMemories([{ ...scope, content: 'lost', embedding: first }])).rejects.toThrow();
      await expect(storage.updateMemory({ ...scope, id: row.id, expectedRevision: 1, changes: { content: 'lost', embedding: second } })).rejects.toThrow();
      await expect(storage.replaceSource({ ...scope, sourceKey: 'guide.md', contentHash: 'hash-1', chunks: [{ ...scope, content: 'lost', embedding: first }] })).rejects.toThrow();
      await expect(storage.insertRelationships([{ ...scope, fromId: row.id, toId: row.id }])).rejects.toThrow();
      expect(await setup.query('SELECT content, revision FROM memories')).toEqual([{ content: 'kept', revision: 1 }]);
      expect(await setup.query('SELECT id FROM memory_relationships')).toEqual([]);
    });
  });

  it.each<[string, (open: () => any) => ProxyHandler<any>]>([
    ['get', open => ({ get: (_, key) => Reflect.get(open(), key) })],
    ['get and has', open => ({ get: (_, key) => Reflect.get(open(), key), has: (_, key) => Reflect.has(open(), key) })],
  ])('opens a Drizzle database behind a lazy proxy that forwards %s at the first query, not before', async (_forwarded, handler) => {
    const open = vi.fn(() => drizzle(client));
    let opened: ReturnType<typeof open> | undefined;
    const lazy = () => new PostgresAdapter(new Proxy({} as any, handler(() => opened ??= open())));
    const storage = lazy();
    await lazy().close();
    expect(open).not.toHaveBeenCalled();
    await storage.insertMemories([{ tenantId: 'a', containerTags: [], content: 'lazy' }]);
    expect(open).toHaveBeenCalledTimes(1);
    expect(await setup.query('SELECT content FROM memories')).toEqual([{ content: 'lazy' }]);
  });

  it('constructs a PostgresAdapter without a database, as an app does at build time', () => {
    for (const database of [{}, null, undefined]) expect(() => new PostgresAdapter(database as any)).not.toThrow();
  });

  it('refuses a database it cannot run on', async () => {
    const sqlite = { ...setup.database, rawSql: { ...setup.database.rawSql!, dialect: 'sqlite' as const } };
    const refused = (found: string) => new RegExp(`MEMORY_DATABASE_UNSUPPORTED: database must .*found ${found}`);
    const create = (database: unknown) => () => memoryfn({ storage: { kind: 'pg', database: database as MemoryDatabase } });
    for (const database of [memoryAdapter(), drizzle(client), { select() {}, transaction() {}, dialect: 'sqlite' }, {}, null]) expect(create(database)).toThrow(refused('no rawSql'));
    expect(create(sqlite)).toThrow(refused('sqlite'));
    // PostgresAdapter itself refuses at the first query, before it sends anything.
    for (const [database, found] of [[memoryAdapter(), 'no rawSql'], [sqlite, 'sqlite']] as Array<[MemoryDatabase, string]>) {
      const transaction = vi.spyOn(database, 'transaction');
      const query = database.rawSql && vi.spyOn(database.rawSql, 'query');
      const storage = new PostgresAdapter(database);
      const scope = { tenantId: 'a', containerTags: [] };
      await expect(storage.insertMemories([{ ...scope, content: 'refused' }])).rejects.toThrow(refused(found));
      await expect(storage.getMemory({ ...scope, id: '00000000-0000-4000-8000-000000000001' })).rejects.toThrow(refused(found));
      expect(transaction).not.toHaveBeenCalled();
      if (query) expect(query).not.toHaveBeenCalled();
    }
  });

  it('refuses a database beside another storage setting', () => {
    const { database } = setup;
    const settings: Array<MemoryFnConfig['storage']> = [
      { kind: 'pg', database, url: 'postgres://localhost/test' },
      { kind: 'pg', database, url: '' },
      { kind: 'pg', database, connection: {} },
      { kind: 'pg', database, adapter: new PostgresAdapter(database) },
      { kind: 'memory', database },
    ];
    for (const storage of settings) expect(() => memoryfn({ storage })).toThrow(/MEMORY_DATABASE_CONFLICT: storage\.database/);
  });
});
