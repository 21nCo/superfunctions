import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConstraintViolationError, SerializationFailureError } from '../adapter/errors.js';
import type { Adapter, TransactionAdapter, WhereClause } from '../adapter/types.js';
import { postgresTransaction, PostgresTransactionUnavailableError } from '../adapters/drizzle/postgres.js';

export interface TransactionConformanceModels {
  records: string;
  reservations: string;
}

type Revision = { id: string; revision: number };

export async function expectDeleteManyReturningCapability(adapter: Adapter, supported: boolean): Promise<void> {
  expect('deleteManyReturning' in adapter).toBe(false);
  const exposed = await adapter.transaction(async (trx) => 'deleteManyReturning' in trx);
  expect(exposed).toBe(supported);
}

function eq(field: string, value: string | number): WhereClause {
  return { field, operator: 'eq', value };
}

/**
 * Register Vitest cases for an adapter backed by an empty test database.
 * Map the supplied model names to same-named tables. The suite creates and
 * drops its own PostgreSQL tables, and calls adapter.close() after each case.
 * Pass serializable: false for memory adapters, which run the first three cases.
 * Pass postgresTransaction: true to require the native Drizzle node-postgres cases.
 */
export function runTransactionConformance(
  createAdapter: (models: TransactionConformanceModels) => Adapter | Promise<Adapter>,
  { serializable = true, postgresTransaction: native = false }: {
    serializable?: boolean;
    postgresTransaction?: boolean;
  } = {},
): void {
  describe.sequential('transaction conformance', () => {
    let adapter: Adapter | undefined;
    let models: TransactionConformanceModels;
    let createdTables: string[];

    beforeEach(async () => {
      const prefix = `sf_tx_${randomUUID().replaceAll('-', '')}`;
      models = { records: `${prefix}_records`, reservations: `${prefix}_reservations` };
      createdTables = [];
      adapter = await createAdapter(models);

      if (adapter.rawSql?.dialect === 'postgres') {
        const sql = adapter.rawSql;
        await sql.execute(`CREATE TABLE ${models.records} (id text PRIMARY KEY, revision integer NOT NULL)`);
        createdTables.push(models.records);
        await sql.execute(
          `CREATE TABLE ${models.reservations} (id text PRIMARY KEY DEFERRABLE, owner text NOT NULL)`,
        );
        createdTables.push(models.reservations);
      }
    });

    afterEach(async () => {
      try {
        if (createdTables.length) {
          await adapter?.rawSql?.execute(`DROP TABLE ${createdTables.join(', ')}`);
        }
      } finally {
        const current = adapter;
        adapter = undefined;
        await current?.close();
      }
    });

    const id = 'test-record';
    const byId = [eq('id', id)];
    const seedRevision = () => adapter!.create({
      model: models.records, data: { id, revision: 1 },
    });
    const readRevision = (db: Pick<Adapter, 'findOne'>) => db.findOne<Revision>({
      model: models.records, where: byId,
    });
    const advance = (trx: TransactionAdapter, expected: number) => trx.updateMany({
      model: models.records,
      where: [...byId, eq('revision', expected)],
      data: { revision: expected + 1 },
    });

    it('returns zero affected rows for a stale revision', async () => {
      await seedRevision();
      await adapter!.transaction(async (trx) => {
        expect(await advance(trx, 1)).toBe(1);
        expect(await advance(trx, 1)).toBe(0);
      });
      expect(await readRevision(adapter!)).toEqual({ id, revision: 2 });
    });

    it('reports the constraint for a duplicate reservation', async () => {
      const reserve = (trx: TransactionAdapter, owner: string) => trx.create({
        model: models.reservations, data: { id: 'test-reservation', owner },
      });
      await adapter!.transaction((trx) => reserve(trx, 'first-owner'));
      const collision = adapter!.transaction((trx) => reserve(trx, 'second-owner'));
      await expect(collision).rejects.toBeInstanceOf(ConstraintViolationError);
      await expect(collision).rejects.toMatchObject({
        constraint: `${models.reservations}_pkey`,
      });

      let callbackError: Error | undefined;
      const wrapped = adapter!.transaction(async (trx) => {
        try {
          await reserve(trx, 'second-owner');
        } catch (cause) {
          callbackError = Object.defineProperty(new Error('Reservation is already taken'), 'cause', {
            value: cause, writable: true, configurable: true,
          });
          throw callbackError;
        }
      });
      await expect(wrapped).rejects.toThrow('Reservation is already taken');
      await expect(wrapped).rejects.toBe(callbackError);

      if (adapter!.rawSql?.dialect === 'postgres') {
        let insertSucceeded = false;
        const deferred = adapter!.transaction(async (trx) => {
          await trx.rawSql!.execute(`SET CONSTRAINTS ${models.reservations}_pkey DEFERRED`);
          await reserve(trx, 'second-owner');
          insertSucceeded = true;
        });
        await expect(deferred).rejects.toBeInstanceOf(ConstraintViolationError);
        expect(insertSucceeded).toBe(true);
      }

      expect(await adapter!.findMany({ model: models.reservations, where: [] })).toEqual([
        { id: 'test-reservation', owner: 'first-owner' },
      ]);
    });

    it('rolls back writes across models when the callback throws', async () => {
      await seedRevision();
      const failure = new Error('abort transaction');
      await expect(adapter!.transaction(async (trx) => {
        expect(await advance(trx, 1)).toBe(1);
        await trx.create({
          model: models.reservations,
          data: { id: 'test-reservation', owner: 'first-owner' },
        });
        throw failure;
      })).rejects.toBe(failure);

      expect(await readRevision(adapter!)).toEqual({ id, revision: 1 });
      expect(await adapter!.count({ model: models.reservations })).toBe(0);
    });

    if (native) {
      it('shares uncommitted adapter writes with native SQL and revokes the handle on commit', async () => {
        expect(adapter!.capabilities.transactions.postgresTransaction).toBe(true);
        const handle = await adapter!.transaction(async (trx) => {
          await trx.create({ model: models.records, data: { id, revision: 1 } });
          const pg = postgresTransaction(trx);
          const updated = await pg.query<Revision>(
            `UPDATE ${models.records} SET revision = revision + 1
             WHERE id = ANY($1::text[]) AND $2::text IS NULL AND cardinality($1) = 1 RETURNING id, revision`,
            [[id], null],
            { tables: [models.records] },
          );
          expect(updated).toEqual({ rows: [{ id, revision: 2 }], rowCount: 1 });
          expect(await advance(trx, 2)).toBe(1);
          return pg;
        }, { isolationLevel: 'read_committed', commitDeadlineMs: Date.now() + 5_000 });
        expect(await readRevision(adapter!)).toEqual({ id, revision: 3 });
        await expect(handle.query('SELECT 1')).rejects.toBeInstanceOf(PostgresTransactionUnavailableError);
      });

      it('rolls back native writes on abort before COMMIT', async () => {
        const controller = new AbortController();
        const reason = new Error('cancel write');
        await expect(adapter!.transaction(async (trx) => {
          await postgresTransaction(trx).query(
            `INSERT INTO ${models.records} (id, revision) VALUES ($1, 1)`, [id], { tables: [models.records] },
          );
          expect(await readRevision(trx)).toEqual({ id, revision: 1 });
          controller.abort(reason);
        }, { isolationLevel: 'read_committed', signal: controller.signal })).rejects.toBe(reason);
        expect(await readRevision(adapter!)).toBeNull();
      });
    }

    if (serializable) {
      it('allows a failed serializable transaction to retry against a fresh snapshot', async () => {
        await seedRevision();
        const options = { isolationLevel: 'serializable' } as const;
        let readers = 0;
        let release!: () => void;
        let timer!: ReturnType<typeof setTimeout>;
        const bothRead = new Promise<void>((resolve, reject) => {
          release = resolve;
          timer = setTimeout(() => reject(new Error('Two concurrent snapshots did not open')), 5_000);
        });
        // The first transaction might fail before either callback reaches the barrier.
        void bothRead.catch(() => {});

        const write = (beforeWrite: () => void | Promise<void>) =>
          adapter!.transaction(async (trx) => {
            expect(await trx.rawSql?.query('SHOW transaction_isolation')).toEqual([
              { transaction_isolation: 'serializable' },
            ]);
            const row = await readRevision(trx);
            expect(row).not.toBeNull();
            await beforeWrite();
            return advance(trx, row!.revision);
          }, options);
        const concurrentWrite = () => write(() => {
          readers += 1;
          if (readers === 2) release();
          return bothRead;
        });

        const results = await Promise.allSettled([concurrentWrite(), concurrentWrite()])
          .finally(() => clearTimeout(timer));
        expect(results.filter((result) => result.status === 'fulfilled')).toEqual([
          { status: 'fulfilled', value: 1 },
        ]);
        const [failed] = results.filter((result) => result.status === 'rejected');
        expect(failed.reason).toBeInstanceOf(SerializationFailureError);
        expect(failed.reason.isRetryable()).toBe(true);
        expect(await readRevision(adapter!)).toEqual({ id, revision: 2 });
        expect(await write(() => {})).toBe(1);
        expect(await readRevision(adapter!)).toEqual({ id, revision: 3 });
      }, 15_000);
    }
  });
}
