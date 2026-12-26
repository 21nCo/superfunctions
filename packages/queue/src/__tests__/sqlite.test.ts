import { drizzleAdapter } from '@superfunctions/db/adapters/drizzle';
import { kyselyAdapter } from '@superfunctions/db/adapters';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { build } from 'esbuild';
import { CamelCasePlugin, Kysely, SqliteDialect } from 'kysely';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  DatabaseQueueAdapter,
  createSqliteQueueClient,
  queueDeliveryIdMigrationSql,
  queueJobsMigrationSql,
  type QueueSqlClient,
} from '../index.js';
import { DELIVERY_ID, describeDeliveryIdUpgrade, describeQueueContract, shippedMigration } from './contract.js';

const packageRoot = fileURLToPath(new URL('../..', import.meta.url));
const tempDirs: string[] = [];

function tempFile(name = 'queue.db'): string {
  const dir = mkdtempSync(join(tmpdir(), 'sf-queue-sqlite-'));
  tempDirs.push(dir);
  return join(dir, name);
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function openQueue(file: string, now?: () => number) {
  const db = new Database(file);
  const queue = new DatabaseQueueAdapter<unknown>({ client: createSqliteQueueClient(db), now });
  await queue.migrate();
  return { db, queue };
}

describeQueueContract('sqlite (better-sqlite3 file)', async (now) => {
  const { db, queue } = await openQueue(tempFile(), now);
  return { queue, cleanup: async () => void db.close() };
});

describeQueueContract('sqlite (@superfunctions/db drizzleAdapter)', async (now) => {
  const db = new Database(tempFile());
  const queue = new DatabaseQueueAdapter<unknown>({ db: drizzleAdapter({ db: drizzle(db), dialect: 'sqlite' }), now });
  await queue.migrate();
  return { queue, cleanup: async () => void db.close() };
});

describeQueueContract('sqlite (@superfunctions/db kyselyAdapter)', async (now) => {
  const kysely = new Kysely<any>({ dialect: new SqliteDialect({ database: new Database(tempFile()) }) });
  const queue = new DatabaseQueueAdapter<unknown>({
    db: kyselyAdapter({ db: kysely, dialect: 'sqlite', schema: {} }),
    now,
  });
  await queue.migrate();
  return { queue, cleanup: () => kysely.destroy() };
});

describeDeliveryIdUpgrade('sqlite', 'queue_jobs', () => createSqliteQueueClient(new Database(':memory:')));

describe('DatabaseQueueAdapter on SQLite', () => {
  const open: Database.Database[] = [];
  afterEach(() => {
    for (const db of open.splice(0)) {
      if (db.open) db.close();
    }
  });
  const reopen = async (file: string, now?: () => number) => {
    const handle = await openQueue(file, now);
    open.push(handle.db);
    return handle;
  };

  it('keeps pending and leased jobs across a restart', async () => {
    const file = tempFile();
    let time = 1_000;
    const now = () => time;

    const first = await reopen(file, now);
    const { id, deliveryId } = await first.queue.enqueue('jobs', { durable: true }, { dedupeKey: 'once' });
    first.db.close();

    const second = await reopen(file, now);
    expect(await second.queue.enqueue('jobs', { durable: false }, { dedupeKey: 'once' })).toEqual({
      id,
      deliveryId,
      deduplicated: true,
    });
    expect(await second.queue.claim('jobs', { leaseMs: 5_000 })).toEqual({
      id,
      deliveryId,
      payload: { durable: true },
      attempt: 1,
    });
    second.db.close();

    const third = await reopen(file, now);
    expect(await third.queue.claim('jobs', { leaseMs: 5_000 })).toBeNull();
    time += 5_000;
    expect(await third.queue.claim('jobs', { leaseMs: 5_000 })).toMatchObject({ id, attempt: 2 });
  });

  it('keeps a dead-lettered job with its reason', async () => {
    const { db, queue } = await reopen(tempFile());
    const { id } = await queue.enqueue('jobs', 'poison');
    await queue.claim('jobs', { leaseMs: 1_000 });
    await queue.fail(id, { deadLetter: true, reason: 'cannot parse' });

    expect(db.prepare('SELECT id, state, attempt, lease_until, last_error FROM queue_jobs').all()).toEqual([
      { id: Number(id), state: 'dead', attempt: 1, lease_until: null, last_error: 'cannot parse' },
    ]);
  });

  it('never reuses the id of an acked job', async () => {
    const { queue } = await reopen(tempFile());
    const first = await queue.enqueue('jobs', 'a');
    await queue.claim('jobs', { leaseMs: 1_000 });
    await queue.ack(first.id);

    const second = await queue.enqueue('jobs', 'b');
    expect(Number(second.id)).toBeGreaterThan(Number(first.id));
    await queue.claim('jobs', { leaseMs: 1_000 });
    await expect(queue.ack(first.id)).rejects.toThrow('FLOWFN_QUEUE_JOB_NOT_LEASED');
  });

  it('claims with one atomic UPDATE … RETURNING statement', async () => {
    const db = new Database(':memory:');
    open.push(db);
    const inner = createSqliteQueueClient(db);
    const statements: string[] = [];
    const client: QueueSqlClient = {
      dialect: 'sqlite',
      query: (sql, params) => {
        statements.push(sql);
        return inner.query(sql, params);
      },
      execute: (sql, params) => inner.execute(sql, params),
    };
    const queue = new DatabaseQueueAdapter<string>({ client });
    await queue.migrate();
    await queue.enqueue('jobs', 'x');
    statements.length = 0;

    expect(await queue.claim('jobs', { leaseMs: 1_000 })).toMatchObject({ payload: 'x', attempt: 1 });
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(/^UPDATE "queue_jobs" SET .* WHERE id = \(SELECT id FROM "queue_jobs" .* LIMIT 1\) RETURNING /);
  });

  it.each([
    ['accepts a column another process added after the check', true],
    ['reports an upgrade that failed', false],
  ])('migrate() %s', async (_name, addedElsewhere) => {
    const db = new Database(':memory:');
    open.push(db);
    for (const statement of shippedMigration('sqlite', '0001_queue_jobs.sql')) db.exec(statement);
    const inner = createSqliteQueueClient(db);
    const client: QueueSqlClient = {
      ...inner,
      execute: async (sql, params) => {
        if (sql.startsWith('ALTER TABLE')) {
          if (addedElsewhere) await inner.execute(sql, params);
          throw new Error('alter failed');
        }
        await inner.execute(sql, params);
      },
    };
    const migrated = new DatabaseQueueAdapter({ client }).migrate();
    if (addedElsewhere) {
      await expect(migrated).resolves.toBeUndefined();
    } else {
      await expect(migrated).rejects.toThrow('alter failed');
    }
  });

  it.each(['sqlite', 'postgres'] as const)('ships a %s upgrade file matching the generated one', (dialect) => {
    const sql = readFileSync(join(packageRoot, `migrations/${dialect}/0002_queue_delivery_id.sql`), 'utf8');
    expect(sql).toBe(queueDeliveryIdMigrationSql(dialect));
  });

  it('claims and deduplicates through a Kysely instance that renames result columns', async () => {
    const database = new Database(':memory:');
    open.push(database);
    const kysely = new Kysely<any>({ dialect: new SqliteDialect({ database }), plugins: [new CamelCasePlugin()] });
    const queue = new DatabaseQueueAdapter<string>({ db: kyselyAdapter({ db: kysely, dialect: 'sqlite', schema: {} }) });
    await queue.migrate();
    await queue.migrate();
    const { id, deliveryId } = await queue.enqueue('jobs', 'x', { dedupeKey: 'k' });
    expect(await queue.enqueue('jobs', 'y', { dedupeKey: 'k' })).toEqual({ id, deliveryId, deduplicated: true });
    expect(await queue.claim('jobs', { leaseMs: 1_000 })).toEqual({ id, deliveryId, payload: 'x', attempt: 1 });

    database.exec("UPDATE queue_jobs SET delivery_id = NULL, state = 'pending'");
    const legacy = await queue.enqueue('jobs', 'y', { dedupeKey: 'k' });
    expect(legacy).toEqual({ id, deliveryId: expect.stringMatching(DELIVERY_ID), deduplicated: true });
    expect(await queue.claim('jobs', { leaseMs: 1_000 })).toMatchObject({ id, deliveryId: legacy.deliveryId });
  });

  describe('when other processes change the table while 0.2 jobs get their deliveryId', () => {
    let db: Database.Database;
    let plain: DatabaseQueueAdapter<string>;
    let queue: DatabaseQueueAdapter<string>;
    /** Runs once, between the lookup and the statement that stores the id. */
    let interfere: (() => Promise<unknown>) | undefined;

    beforeEach(async () => {
      db = new Database(':memory:');
      open.push(db);
      const inner = createSqliteQueueClient(db);
      plain = new DatabaseQueueAdapter<string>({ client: inner });
      queue = new DatabaseQueueAdapter<string>({
        client: {
          ...inner,
          query: async (sql, params) => {
            if (sql.startsWith('UPDATE')) {
              const run = interfere;
              interfere = undefined;
              await run?.();
            }
            return inner.query(sql, params);
          },
        },
      });
      await plain.migrate();
    });
    const addLegacyJob = async (payload: string, dedupeKey?: string) => {
      const { id } = await plain.enqueue('jobs', payload, { dedupeKey });
      db.prepare('UPDATE queue_jobs SET delivery_id = NULL WHERE id = ?').run(id);
    };
    const recreateTable = async () => {
      db.exec('DROP TABLE queue_jobs');
      await plain.migrate();
    };

    it('peek returns the job stored with the deliveryId after the table is recreated', async () => {
      await addLegacyJob('old');
      let replacement: { deliveryId: string } | undefined;
      interfere = async () => {
        await recreateTable();
        replacement = await plain.enqueue('jobs', 'new');
      };
      const [job] = await queue.peek('jobs', 1);
      expect(job).toMatchObject({ id: '1', payload: 'new', deliveryId: replacement!.deliveryId });
    });

    it('peek skips a finished job and is not disturbed by new 0.2 jobs', async () => {
      await addLegacyJob('finished');
      await addLegacyJob('waiting');
      interfere = async () => {
        db.exec("DELETE FROM queue_jobs WHERE payload = '\"finished\"'");
        await addLegacyJob('later');
      };
      expect((await queue.peek('jobs', 2)).map((job) => job.payload)).toEqual(['waiting']);
    });

    it('peek keeps claim order when a 0.2 job is retried meanwhile', async () => {
      await addLegacyJob('retried');
      await plain.enqueue('jobs', 'next');
      interfere = async () => db.exec("UPDATE queue_jobs SET available_at = available_at + 60000 WHERE id = 1");
      expect((await queue.peek('jobs', 2)).map((job) => job.payload)).toEqual(['next', 'retried']);
    });

    it('a dedupeKey enqueue returns the job that holds the key now, or adds one', async () => {
      await addLegacyJob('old', 'k');
      interfere = async () => {
        db.exec('DELETE FROM queue_jobs');
        await addLegacyJob('successor', 'k');
      };
      const duplicate = await queue.enqueue('jobs', 'again', { dedupeKey: 'k' });
      const [holder] = await plain.peek('jobs', 1);
      expect(holder.payload).toBe('successor');
      expect(duplicate).toEqual({ id: holder.id, deliveryId: holder.deliveryId, deduplicated: true });

      await recreateTable();
      await addLegacyJob('old', 'k');
      interfere = async () => {
        await recreateTable();
        await plain.enqueue('jobs', 'unrelated');
      };
      expect(await queue.enqueue('jobs', 'again', { dedupeKey: 'k' })).toMatchObject({ id: '2', deduplicated: false });
    });
  });

  it('works on a custom table created from the generated script', async () => {
    const db = new Database(':memory:');
    open.push(db);
    const script = queueJobsMigrationSql('sqlite', 'app_jobs');
    db.exec(script);
    db.exec(script);
    const queue = new DatabaseQueueAdapter<string>({ client: createSqliteQueueClient(db), tableName: 'app_jobs' });
    const { id, deliveryId } = await queue.enqueue('jobs', 'x');
    expect(await queue.claim('jobs', { leaseMs: 1_000 })).toEqual({ id, deliveryId, payload: 'x', attempt: 1 });
  });

  it('rejects payloads that are not JSON-serializable', async () => {
    const { queue } = await reopen(tempFile());
    await expect(queue.enqueue('jobs', undefined)).rejects.toThrow('FLOWFN_QUEUE_PAYLOAD_INVALID');
    await expect(queue.enqueue('jobs', { n: 1n })).rejects.toThrow('FLOWFN_QUEUE_PAYLOAD_INVALID');
    expect(await queue.size('jobs')).toBe(0);
  });

  it('uses a custom table name and rejects unsafe ones', async () => {
    const db = new Database(':memory:');
    open.push(db);
    const client = createSqliteQueueClient(db);
    const queue = new DatabaseQueueAdapter<string>({ client, tableName: 'app_jobs' });
    await queue.migrate();
    await queue.migrate();
    await queue.enqueue('jobs', 'x');
    expect(db.prepare('SELECT COUNT(*) AS n FROM app_jobs').get()).toEqual({ n: 1 });
    expect(() => new DatabaseQueueAdapter({ client, tableName: 'jobs; DROP TABLE x' })).toThrow(
      'FLOWFN_QUEUE_TABLE_NAME_INVALID'
    );
  });

  it('works on a table created from the shipped migration files', async () => {
    const sql = readFileSync(join(packageRoot, 'migrations/sqlite/0001_queue_jobs.sql'), 'utf8');
    const db = new Database(':memory:');
    open.push(db);
    db.exec(sql);
    db.exec(sql);
    for (const statement of shippedMigration('sqlite', '0002_queue_delivery_id.sql')) db.exec(statement);
    const queue = new DatabaseQueueAdapter<string>({ client: createSqliteQueueClient(db) });
    await queue.enqueue('jobs', 'x', { dedupeKey: 'k' });
    expect(await queue.enqueue('jobs', 'y', { dedupeKey: 'k' })).toMatchObject({ deduplicated: true });
  });

  it('requires a @superfunctions/db adapter with SQLite or Postgres rawSql', () => {
    const rawSql = { query: async () => [], execute: async () => {} };
    expect(() => new DatabaseQueueAdapter({ db: {} })).toThrow('FLOWFN_QUEUE_RAW_SQL_UNAVAILABLE');
    expect(() => new DatabaseQueueAdapter({ db: { rawSql: { ...rawSql, dialect: 'mysql' } } })).toThrow(
      'FLOWFN_QUEUE_DIALECT_INVALID'
    );
    expect(() => new DatabaseQueueAdapter({ client: { ...rawSql, dialect: 'mysql' } as never })).toThrow(
      'FLOWFN_QUEUE_DIALECT_INVALID'
    );
  });
});

describe('SQLite concurrency', () => {
  let modulePath: string;

  beforeAll(async () => {
    // Worker threads cannot load the TypeScript sources directly, so bundle them.
    const result = await build({
      entryPoints: [join(packageRoot, 'src/index.ts')],
      bundle: true,
      format: 'esm',
      platform: 'node',
      write: false,
    });
    const file = tempFile('queue-bundle.mjs');
    writeFileSync(file, result.outputFiles[0].text);
    modulePath = pathToFileURL(file).href;
  });

  it.each(['client', 'drizzle'] as const)('acks each of 500 jobs exactly once across 8 claimer threads (%s)', async (via) => {
    const file = tempFile();
    const { db, queue } = await openQueue(file);
    db.pragma('journal_mode = WAL');
    for (let n = 0; n < 500; n += 1) {
      await queue.enqueue('jobs', { n });
    }

    const workers = Array.from(
      { length: 8 },
      () =>
        new Worker(new URL('./fixtures/sqlite-claimer.mjs', import.meta.url), {
          workerData: { modulePath, file, queueName: 'jobs', via },
        })
    );
    try {
      const results = workers.map(
        (worker) =>
          new Promise<string[]>((resolve, reject) => {
            worker.on('error', reject);
            worker.on('message', (message: { ready?: true; acked?: string[]; error?: string }) => {
              if (message.error) reject(new Error(message.error));
              if (message.acked) resolve(message.acked);
            });
          })
      );
      await Promise.all(
        workers.map((worker) => new Promise((resolve) => worker.once('message', resolve)))
      );
      for (const worker of workers) worker.postMessage('go');

      const perWorker = await Promise.all(results);
      const acked = perWorker.flat();
      expect(acked).toHaveLength(500);
      expect(new Set(acked).size).toBe(500);
      expect(perWorker.filter((ids) => ids.length > 0).length).toBeGreaterThan(1);
      expect(await queue.size('jobs')).toBe(0);
      expect(db.prepare('SELECT COUNT(*) AS n FROM queue_jobs').get()).toEqual({ n: 0 });
    } finally {
      await Promise.all(workers.map((worker) => worker.terminate()));
      db.close();
    }
  }, 60_000);
});
