import { entityKind } from 'drizzle-orm';
import type { NodePgClient, NodePgTransaction } from 'drizzle-orm/node-postgres';
import { TransactionError } from '../../adapter/errors.js';
import type { Adapter, TransactionAdapter } from '../../adapter/types.js';
import { runPooledTransaction, type PostgresClient } from '../postgres-transaction.js';

export interface BoundPostgres {
  readonly drizzle: NodePgTransaction<any, any>;
  query<R = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<{
    rows: R[];
    rowCount: number | null;
  }>;
}

export class PostgresTransactionUnavailableError extends TransactionError {
  override readonly name = 'PostgresTransactionUnavailableError';

  constructor() {
    super('Expected an active Drizzle node-postgres pool transaction', { retryable: false });
  }
}

// The schema and namespace wrappers preserve the transaction's internal CRUD object.
const handles = new WeakMap<TransactionAdapter['internal'], BoundPostgres>();

export function postgresTransaction(tx: TransactionAdapter): BoundPostgres {
  const handle = handles.get(tx.internal);
  if (!handle) throw new PostgresTransactionUnavailableError();
  return handle;
}

export function hasNodePgPool(db: any): boolean {
  const pool = db.$client;
  return !db.$primary && db.session?.constructor?.[entityKind] === 'NodePgSession'
    && !!pool && pool === db.session.client && typeof pool.connect === 'function'
    && typeof pool.query === 'function' && typeof pool.end === 'function'
    && typeof pool.totalCount === 'number' && typeof pool.release !== 'function';
}

export async function withNodePgTransaction<R>(
  db: any,
  createAdapter: (trx: BoundPostgres['drizzle']) => TransactionAdapter,
  callback: (tx: TransactionAdapter) => Promise<R>,
  options: Parameters<Adapter['transaction']>[1],
): Promise<R> {
  const controls = options && { ...options };
  // Keep the optional pg driver outside the shared adapter's bundle graph.
  // Only a caller that already supplied a node-postgres pool reaches here.
  const nodePostgres = ['drizzle-orm', 'node-postgres'].join('/');
  const { NodePgSession, NodePgTransaction } =
    await import(nodePostgres) as typeof import('drizzle-orm/node-postgres');
  return runPooledTransaction(db.$client, async (client) => {
    let active = true;
    let pending = 0;
    function assertActive() {
      if (!active) throw new PostgresTransactionUnavailableError();
    }

    // Guard the driver's query path as well as the accessor. A retained
    // transaction, prepared query or savepoint must never reach a new checkout.
    const send: PostgresClient['query'] = async (query, params) => {
      assertActive();
      pending++;
      try {
        return await client.query(query, params);
      } finally {
        pending--;
      }
    };
    const scoped = { query: send };
    const { dialect, schema, options: sessionOptions } = db.session;
    // NodePgSession only uses query on a single connection. Do not expose
    // release, end, or the underlying pool client through the session.
    // A cached SELECT could otherwise return without going through the scoped query guard.
    const session = new NodePgSession<any, any>(scoped as unknown as NodePgClient, dialect, schema, {
      ...sessionOptions,
      cache: undefined,
    });
    const drizzle = new NodePgTransaction<any, any>(dialect, session, schema);
    const tx = createAdapter(drizzle);
    const identity = tx.internal;
    handles.set(identity, {
      get drizzle() {
        assertActive();
        return drizzle;
      },
      async query<T>(sql: string, params?: readonly unknown[]) {
        assertActive();
        const { rows, rowCount } = await scoped.query(sql, params);
        return { rows: rows as T[], rowCount };
      },
    });
    try {
      const value = await callback(tx);
      // A transactional producer may temporarily hold queries while it
      // writes under a savepoint. Never commit across an unfinished call.
      if (pending || scoped.query !== send) {
        throw new TransactionError('Await all transaction queries before returning');
      }
      return value;
    } finally {
      active = false;
      handles.delete(identity);
    }
  }, controls);
}
