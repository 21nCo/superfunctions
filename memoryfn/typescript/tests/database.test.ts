import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite/vector';
import { drizzleAdapter } from '@superfunctions/db/adapters/drizzle';
import { memoryAdapter } from '@superfunctions/db/adapters/memory';
import { drizzle } from 'drizzle-orm/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryfn, PostgresAdapter, type MemoryDatabase, type MemoryFnConfig } from '../src/index';
import { describeDatabaseContract, migrations, storageFor, type DatabaseSetup } from './database-contract';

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
    const record = (rawSql: MemoryDatabase['rawSql']): MemoryDatabase['rawSql'] => ({
      ...rawSql!, query: (sql, params = []) => { statements.push({ sql, params }); return rawSql!.query(sql, params); },
    });
    const transaction = vi.fn<MemoryDatabase['transaction']>((operation, options) =>
      setup.database.transaction(trx => operation({ ...trx, rawSql: record(trx.rawSql) }), options));
    const storage = storageFor({ rawSql: record(setup.database.rawSql), transaction });
    const scope = { tenantId: 'a', containerTags: ['docs'] };
    await storage.insertMemories([{ ...scope, content: 'plain', metadata: { kind: 'note' }, isLatest: true }]);
    await storage.replaceSource({ ...scope, sourceKey: 'guide.md', contentHash: 'hash-1', chunks: [{ ...scope, content: 'chunk' }] });
    expect(transaction.mock.calls.map(([, options]) => options)).toEqual([{ isolationLevel: 'read_committed' }]);
    expect(statements.flatMap(({ params }) => params).filter(param => param !== null && !['string', 'number'].includes(typeof param))).toEqual([]);
    // Drivers that encode JSON themselves would store a string if the text were bound as jsonb.
    expect(statements[0].sql).toContain('?::text::jsonb');
  });

  it('refuses a database it cannot run on', () => {
    const sqlite = { ...setup.database, rawSql: { ...setup.database.rawSql!, dialect: 'sqlite' as const } };
    for (const [database, found] of [[memoryAdapter(), 'no rawSql'], [sqlite, 'sqlite'], [null, 'no rawSql']] as Array<[MemoryDatabase, string]>) {
      const message = new RegExp(`MEMORY_DATABASE_UNSUPPORTED: database must .*found ${found}`);
      expect(() => memoryfn({ storage: { kind: 'pg', database } })).toThrow(message);
      expect(() => new PostgresAdapter(database)).toThrow(message);
    }
  });

  it('refuses a database beside another storage setting', () => {
    const { database } = setup;
    const settings: Array<MemoryFnConfig['storage']> = [
      { kind: 'pg', database, url: 'postgres://localhost/test' },
      { kind: 'pg', database, connection: {} },
      { kind: 'pg', database, adapter: new PostgresAdapter(database) },
      { kind: 'memory', database },
    ];
    for (const storage of settings) expect(() => memoryfn({ storage })).toThrow(/MEMORY_DATABASE_CONFLICT: storage\.database/);
  });
});
