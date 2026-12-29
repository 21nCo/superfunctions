import { entityKind } from 'drizzle-orm';
import type { NodePgClient, NodePgSession, NodePgTransaction } from 'drizzle-orm/node-postgres';
import { TransactionError } from '../../adapter/errors.js';
import type { Adapter, TransactionAdapter } from '../../adapter/types.js';
import { CommitOutcomeUnknownError, runPooledTransaction, type PostgresClient } from '../postgres-transaction.js';

export interface BoundPostgres {
  readonly drizzle: NodePgTransaction<any, any>;
  /**
   * On a cached connection, declare every table the statement may change using
   * Drizzle cache names (schema-qualified for tables declared with a schema).
   * For pgTableCreator, use the name before the creator transforms it.
   * Pass an empty list for statements without writes.
   */
  query<R = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
    options?: { tables: readonly string[] },
  ): Promise<{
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

interface CacheInvalidation {
  tables?: string | string[];
  tags?: string | string[];
}

interface SessionCache {
  onMutate(invalidation: CacheInvalidation): Promise<void> | void;
}

export async function withNodePgTransaction<R>(
  db: any,
  createAdapter: (trx: BoundPostgres['drizzle']) => TransactionAdapter,
  callback: (tx: TransactionAdapter) => Promise<R>,
  options: Parameters<Adapter['transaction']>[1],
): Promise<R> {
  const controls = options && { ...options };
  const { dialect, schema, options: sessionOptions } = db.session;
  const Session: typeof NodePgSession = db.session.constructor;
  const cache: SessionCache | undefined = sessionOptions?.cache;
  const invalidations: CacheInvalidation[] = [];
  async function invalidate() {
    const settled = await Promise.allSettled(invalidations.map(async (entry) => cache!.onMutate(entry)));
    if (settled.some((result) => result.status === 'rejected')) {
      console.warn('PostgreSQL transaction cache invalidation failed');
    }
  }

  async function work(client: PostgresClient): Promise<R> {
    let phase: 'begin' | 'work' | 'end' = 'begin';
    let pending = 0;
    function assertActive() {
      if (phase !== 'work') throw new PostgresTransactionUnavailableError();
    }

    // Guard the driver's query path as well as the accessor. A retained
    // transaction, prepared query or savepoint must never reach a new checkout.
    const send: PostgresClient['query'] = async (query, params) => {
      const text = typeof query === 'string' ? query : query.text;
      // The pool runner owns the outer BEGIN, COMMIT and ROLLBACK. The
      // supplied session still constructs the driver-specific transaction.
      if ((phase === 'begin' && text === 'begin') ||
          (phase === 'end' && (text === 'commit' || text === 'rollback'))) {
        return { command: text.toUpperCase(), rows: [], rowCount: null };
      }
      assertActive();
      pending++;
      try {
        return await client.query(query, params);
      } finally {
        pending--;
      }
    };
    const scoped = { query: send };
    // NodePgSession only uses query on a single connection. Do not expose
    // release, end, or the underlying pool client through the session.
    const scopedOptions = {
      ...sessionOptions,
      cache: cache && {
        strategy: () => 'explicit',
        get: async () => undefined,
        put: async () => {},
        async onMutate(entry: CacheInvalidation) {
          assertActive();
          invalidations.push(entry);
        },
      },
    };
    const session = new Session<any, any>(scoped as unknown as NodePgClient, dialect, schema, scopedOptions);
    return session.transaction(async (drizzle) => {
      const tx = createAdapter(drizzle);
      const identity = tx.internal;
      phase = 'work';
      handles.set(identity, {
        get drizzle() {
          assertActive();
          return drizzle;
        },
        async query<T>(sql: string, params?: readonly unknown[], options?: { tables: readonly string[] }) {
          assertActive();
          if (cache) {
            const tables = Array.isArray(options?.tables) ? [...options.tables] : undefined;
            if (!tables || tables.some((table) => typeof table !== 'string' || table.length === 0)) {
              throw new TransactionError('Declare the tables affected by raw SQL when Drizzle caching is enabled', {
                retryable: false,
              });
            }
            if (tables.length) invalidations.push({ tables });
          }
          const { rows, rowCount } = await scoped.query(sql, params);
          return { rows: rows as T[], rowCount };
        },
      });
      try {
        const value = await callback(tx);
        // A producer may temporarily hold queries while it writes under a
        // savepoint. Never commit across an unfinished call.
        if (pending || scoped.query !== send) {
          throw new TransactionError('Await all transaction queries before returning');
        }
        return value;
      } finally {
        phase = 'end';
        handles.delete(identity);
        scoped.query = send;
      }
    });
  }

  let result: R;
  try {
    result = await runPooledTransaction(db.$client, work, controls);
  } catch (error) {
    if (error instanceof CommitOutcomeUnknownError) void invalidate();
    throw error;
  }
  await invalidate();
  return result;
}
