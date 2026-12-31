import { inspect } from 'node:util';
import { PGlite } from '@electric-sql/pglite';
import { drizzleAdapter } from '@superfunctions/db/adapters/drizzle';
import Database from 'better-sqlite3';
import { drizzle as drizzleSqlite } from 'drizzle-orm/better-sqlite3';
import { drizzle as drizzlePostgres } from 'drizzle-orm/pglite';
import { expect, it } from 'vitest';
import { DatabaseQueueAdapter, QueueError, type QueueRawSqlSource } from '../index.js';

it.each([
  ['SQLite', () => {
    const db = new Database(':memory:');
    return { db: drizzleAdapter({ db: drizzleSqlite(db), dialect: 'sqlite' }), close: () => db.close() };
  }],
  ['PostgreSQL', () => {
    const db = new PGlite();
    return { db: drizzleAdapter({ db: drizzlePostgres(db), dialect: 'postgres' }), close: () => db.close() };
  }],
] satisfies [string, () => { db: QueueRawSqlSource; close: () => unknown }][])(
  'explains how to create the queue table after a wrapped %s error',
  async (_, open) => {
    const { db, close } = open();
    const tableName = 'test_jobs';
    const payload = 'test-job-payload';
    try {
      const queue = new DatabaseQueueAdapter<string>({ db, tableName });
      const error = await queue.enqueue('jobs', payload).catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(QueueError);
      expect(error).toMatchObject({
        code: 'FLOWFN_QUEUE_TABLE_MISSING',
        message: 'Queue table "test_jobs" is missing. Run queue.migrate() or apply the shipped SQL.',
      });
      expect(error).not.toHaveProperty('cause');
      expect(inspect(error, { depth: 20, showHidden: true })).not.toContain(payload);
      await queue.migrate();
      await expect(queue.enqueue('jobs', payload)).resolves.toMatchObject({ deduplicated: false });
    } finally {
      await close();
    }
  },
);

it.each([
  ['postgres', new Error('connection closed')],
  ['postgres', Object.assign(new Error('relation "test_job_audit" does not exist'), { code: '42P01' })],
  ['sqlite', new Error('no such table: main.queue_jobs-archive')],
] as const)('passes unrelated %s driver errors through unchanged (%s)', async (dialect, failure) => {
  const queue = new DatabaseQueueAdapter({
    client: {
      dialect,
      async query() { throw failure; },
      async execute() { throw failure; },
    },
  });

  await expect(queue.size('jobs')).rejects.toBe(failure);
});
