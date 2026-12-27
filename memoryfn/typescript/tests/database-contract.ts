import { beforeEach, expect, it } from 'vitest';
import type { MemoryDatabase } from '../src/storage/pg/database';
import type { StorageAdapter } from '../src/storage/adapter';
import { memoryfn } from '../src/index';
import { describeSourceContract } from './source-contract';

export const migrations = ['0001-initial.sql', '0002-memory-lifecycle.sql', '0003-document-sources.sql'];

export interface DatabaseSetup {
  database: MemoryDatabase;
  /** Runs SQL on the same server, beside the database under test. */
  query(sql: string): Promise<Array<Record<string, any>>>;
  /** postgres.js rolls a transaction back once a statement in it has failed, whatever the savepoints. */
  failedStatementEndsTransaction?: boolean;
}

/** The storage that `memoryfn` builds for `storage.database`. */
export const storageFor = (database: MemoryDatabase): StorageAdapter =>
  (memoryfn({ storage: { kind: 'pg', database } }) as unknown as { storage: StorageAdapter }).storage;

/** PostgresAdapter behaviour through `storage.database`. Call it inside a suite whose `beforeAll` prepares `setup`. */
export function describeDatabaseContract(name: string, setup: () => DatabaseSetup): void {
  let storage: Required<Pick<StorageAdapter, 'transaction'>> & StorageAdapter;
  const scope = { tenantId: 'a', containerTags: ['docs'] };
  const vector = (index: number) => Array.from({ length: 1536 }, (_, i) => i === index ? 1 : 0);
  const insert = async (on: StorageAdapter, ...contents: string[]) =>
    on.insertMemories(contents.map((content, index) => ({ ...scope, content, embedding: vector(index) })));
  const contents = async () => (await setup().query('SELECT content FROM memories WHERE deleted_at IS NULL ORDER BY content')).map(row => row.content);
  const busy = { cause: { message: expect.stringContaining('MEMORY_TRANSACTION_BUSY') } };
  const relationships = () => setup().query('SELECT id FROM memory_relationships');

  beforeEach(async () => {
    storage = storageFor(setup().database) as typeof storage;
    await setup().query('TRUNCATE memory_relationships, memories');
  });

  describeSourceContract(name, () => storage, async () => (await relationships()).length);

  it('stores and returns every field of a memory', async () => {
    const createdAt = Date.UTC(2026, 0, 2, 3, 4, 5, 678);
    const metadata = { mark: 'what? $1', nested: { list: [1, 'two', null, true] } };
    const [row] = await storage.insertMemories([{ ...scope, content: 'why? $2', embedding: vector(3), metadata, isLatest: false, createdAt }]);
    expect(row).toMatchObject({ ...scope, content: 'why? $2', embedding: vector(3), metadata, isLatest: false, createdAt, revision: 1, deletedAt: null });
    expect(await storage.getMemory({ ...scope, id: row.id })).toEqual(row);
    expect(await setup().query('SELECT jsonb_typeof(metadata) AS type FROM memories')).toEqual([{ type: 'object' }]);
  });

  it('searches by vector, threshold, tags, metadata and tenant', async () => {
    await insert(storage, 'near', 'far');
    await storage.insertMemories([
      { ...scope, content: 'marked', embedding: vector(5), metadata: { kind: 'note', done: true } },
      { ...scope, tenantId: 'b', content: 'other tenant', embedding: vector(0) },
      { ...scope, content: 'superseded', embedding: vector(0), isLatest: false },
    ]);
    const search = async (params: object) => (await storage.searchVectors({ ...scope, embedding: vector(0), topK: 10, ...params })).map(row => row.content);
    expect(await search({ topK: 1 })).toEqual(['near']);
    expect(await search({ threshold: 0.9 })).toEqual(['near']);
    expect(await search({ filters: { kind: 'note', done: true } })).toEqual(['marked']);
    expect(await search({ filters: { kind: 'none' } })).toEqual([]);
    expect(await search({ containerTags: ['docs', 'missing'] })).toEqual([]);
  });

  it('updates one revision and rejects a stale one', async () => {
    const [row] = await insert(storage, 'old');
    const update = { ...scope, id: row.id, expectedRevision: 1, changes: { content: 'new', embedding: vector(1), metadata: { edited: true } } };
    expect(await storage.updateMemory(update)).toMatchObject({ content: 'new', revision: 2, metadata: { edited: true } });
    await expect(storage.updateMemory(update)).rejects.toThrow('MEMORY_REVISION_CONFLICT');
  });

  it('deletes a memory with its relationships', async () => {
    const [from, to] = await insert(storage, 'from', 'to');
    expect(await storage.insertRelationships([{ ...scope, fromId: from.id, toId: to.id, confidence: 0, reasoning: 'because' }]))
      .toMatchObject([{ fromId: from.id, toId: to.id, type: 'extends', confidence: 0, reasoning: 'because' }]);
    await storage.deleteMemory({ ...scope, id: from.id, expectedRevision: 1 });
    expect(await storage.getMemory({ ...scope, id: from.id })).toBeNull();
    expect(await relationships()).toEqual([]);
    await expect(storage.insertRelationships([{ ...scope, fromId: from.id, toId: to.id }])).rejects.toThrow('MEMORY_RELATION_SCOPE_INVALID');
  });

  it('names a second relationship with the same ID, alone and inside a transaction', async () => {
    const [from, to] = await insert(storage, 'from', 'to');
    const relationship = { ...scope, id: '00000000-0000-4000-8000-000000000001', fromId: from.id, toId: to.id };
    await storage.insertRelationships([relationship]);
    await expect(storage.insertRelationships([relationship])).rejects.toThrow('MEMORY_RELATION_EXISTS');
    const outer = storage.transaction(async tx => {
      await expect(tx.insertRelationships([relationship])).rejects.toThrow('MEMORY_RELATION_EXISTS');
      await insert(tx, 'after the conflict');
    });
    if (setup().failedStatementEndsTransaction) await expect(outer).rejects.toThrow();
    else await outer;
    expect(await contents()).toEqual([...setup().failedStatementEndsTransaction ? [] : ['after the conflict'], 'from', 'to']);
    expect(await relationships()).toHaveLength(1);
  });

  it('writes many rows in one call, or none of them', async () => {
    const many = Array.from({ length: 1_201 }, (_, index) => ({ ...scope, content: `memory ${index}` }));
    const rows = await storage.insertMemories(many);
    expect(rows.map(row => row.content)).toEqual(many.map(memory => memory.content));
    const links = rows.slice(1).map((row, index) => ({ ...scope, fromId: rows[index].id, toId: row.id }));
    expect((await storage.insertRelationships(links)).map(link => link.toId)).toEqual(links.map(link => link.toId));

    const id = '00000000-0000-4000-8000-000000000002';
    await expect(storage.insertMemories(many.map((memory, index) => index === 0 || index === 1_200 ? { ...memory, id } : memory))).rejects.toThrow();
    await expect(storage.insertRelationships([...links, { ...links[0], toId: id }])).rejects.toThrow('MEMORY_RELATION_SCOPE_INVALID');
    expect([(await contents()).length, (await relationships()).length]).toEqual([1_201, 1_200]);
  }, 60_000);

  it('stores the text of a source with many chunks exactly', async () => {
    const chunks = Array.from({ length: 120 }, (_, index) => ({
      ...scope, type: `type "${index}"` as 'document', content: `{${index}}, "quoted" \\ back\n?$1 😀 NULL`, metadata: { index, note: '"\\,{}' }, embedding: vector(index),
    }));
    chunks[7].content = ''; chunks[8].content = 'NULL';
    const stored = await storage.replaceSource({ ...scope, sourceKey: 'guide.md', contentHash: 'hash-1', chunks });
    expect(stored.map(row => ({ type: row.type, content: row.content, metadata: row.metadata, embedding: row.embedding })))
      .toEqual(chunks.map(({ type, content, metadata, embedding }) => ({ type, content, metadata, embedding })));
  });

  it('rolls a failed transaction back', async () => {
    await expect(storage.transaction(async tx => { await insert(tx, 'lost'); throw new Error('abort'); })).rejects.toThrow('abort');
    expect(await contents()).toEqual([]);
  });

  it('undoes only the inner writes when an inner transaction fails', async () => {
    await storage.transaction(async tx => {
      await insert(tx, '1 outer');
      await tx.transaction!(async inner => {
        await insert(inner, '2 inner');
        await expect(inner.transaction!(async innermost => { await insert(innermost, 'lost'); throw new Error('abort'); })).rejects.toThrow('abort');
        await insert(inner, '3 inner');
      });
      await expect(tx.transaction!(async inner => {
        await insert(inner, 'lost');
        // This failure must not take the place of the outer one's savepoint.
        await inner.transaction!(async innermost => { await insert(innermost, 'lost'); throw new Error('abort'); }).catch(() => {});
        throw new Error('abort');
      })).rejects.toThrow('abort');
      await insert(tx, '4 outer');
    });
    expect(await contents()).toEqual(['1 outer', '2 inner', '3 inner', '4 outer']);
  });

  it('refuses a statement beside a large insert, whose failure would undo it', async () => {
    const id = '00000000-0000-4000-8000-000000000003';
    const large = Array.from({ length: 51 }, (_, index) => ({ ...scope, content: `memory ${index}`, ...index === 0 || index === 50 ? { id } : {} }));
    const outer = storage.transaction(async tx => {
      const results = await Promise.allSettled([tx.insertMemories(large), insert(tx, 'beside')]);
      expect(results).toMatchObject([{ status: 'rejected' }, { status: 'rejected', reason: busy }]);
      await insert(tx, 'after');
    });
    if (setup().failedStatementEndsTransaction) await expect(outer).rejects.toThrow();
    else await outer;
    expect(await contents()).toEqual(setup().failedStatementEndsTransaction ? [] : ['after']);
  });

  it('refuses statements on an outer handle only while an inner transaction is open', async () => {
    await storage.transaction(async tx => {
      await tx.transaction!(async inner => {
        await insert(inner, '1 inner');
        await expect(insert(tx, 'lost')).rejects.toMatchObject(busy);
        await inner.transaction!(async innermost => {
          await insert(innermost, '2 innermost');
          for (const outer of [tx, inner]) await expect(insert(outer, 'lost')).rejects.toMatchObject(busy);
          await insert(innermost, '3 innermost');
        });
        await insert(inner, '4 inner');
      });
      await insert(tx, '5 outer');
      await expect(tx.transaction!(async inner => { await insert(inner, 'lost'); throw new Error('abort'); })).rejects.toThrow('abort');
      await insert(tx, '6 outer');
    });
    expect(await contents()).toEqual(['1 inner', '2 innermost', '3 innermost', '4 inner', '5 outer', '6 outer']);
  });

  it('keeps the writes of inner transactions started beside one that fails', async () => {
    const steps: string[] = [];
    const results = await storage.transaction(tx => Promise.allSettled(['1', 'fails', '2'].map(content => tx.transaction!(async inner => {
      steps.push(`${content} starts`);
      await insert(inner, content);
      steps.push(`${content} ends`);
      if (content === 'fails') throw new Error('abort');
    }))));
    expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
    expect(steps).toEqual(['1 starts', '1 ends', 'fails starts', 'fails ends', '2 starts', '2 ends']);
    expect(await contents()).toEqual(['1', '2']);
  });

  it('refuses statements on a transaction that has ended', async () => {
    let ended!: StorageAdapter;
    await storage.transaction(async tx => {
      await tx.transaction!(async inner => { ended = inner; });
      await expect(insert(ended, 'late')).rejects.toMatchObject({ cause: { message: 'MEMORY_TRANSACTION_CLOSED' } });
      ended = tx;
    });
    await expect(insert(ended, 'late')).rejects.toMatchObject({ cause: { message: 'MEMORY_TRANSACTION_CLOSED' } });
    expect(await contents()).toEqual([]);
  });
}
