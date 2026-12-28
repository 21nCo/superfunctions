import { ConstraintViolationError, SerializationFailureError, TransactionError } from '../adapter/errors.js';
import type { Adapter, TransactionIsolation } from '../adapter/types.js';

export const postgresIsolationLevels: TransactionIsolation[] = [
  'read_uncommitted', 'read_committed', 'repeatable_read', 'serializable',
];

/** The server may already have committed the writes. Never retry blindly. */
export class CommitOutcomeUnknownError extends TransactionError {
  override readonly name = 'CommitOutcomeUnknownError';

  constructor(cause: unknown) {
    super('PostgreSQL COMMIT outcome is unknown', { cause, retryable: false });
  }
}

type TransactionOptions = Parameters<Adapter['transaction']>[1];

export interface PostgresClient {
  query(sql: string | { text: string; values?: readonly unknown[] }, params?: readonly unknown[]): Promise<{
    command: string;
    rows: unknown[];
    rowCount: number | null;
  }>;
  on(event: 'error', listener: (error: Error) => void): void;
  removeListener(event: 'error', listener: (error: Error) => void): void;
  release(destroy?: boolean): void;
}

function confirmedRejection(error: unknown): boolean {
  // An ERROR response rejects the statement. FATAL, connection exceptions
  // and statement_completion_unknown do not establish a rollback.
  const failure = error as { severity?: unknown; code?: unknown } | null;
  return failure?.severity === 'ERROR' && typeof failure.code === 'string'
    && /^[0-9A-Z]{5}$/.test(failure.code) && !failure.code.startsWith('08') && failure.code !== '40003';
}

async function commit(
  client: PostgresClient,
  deadline: number | undefined,
  signal: AbortSignal | undefined,
  dispatched: () => void,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let interrupt!: (cause: unknown) => void;
  const interrupted = new Promise<never>((_, reject) => {
    interrupt = (cause) => reject(new CommitOutcomeUnknownError(cause));
  });
  const abort = () => interrupt(signal!.reason);
  function armDeadline(remaining: number) {
    timer = setTimeout(() => {
      const next = deadline! - Date.now();
      if (next > 0) armDeadline(next);
      else interrupt(new Error('COMMIT acknowledgement deadline exceeded'));
    }, Math.min(remaining, 2_147_483_647));
  }

  signal?.addEventListener('abort', abort, { once: true });
  client.on('error', interrupt);
  try {
    signal?.throwIfAborted();
    if (deadline !== undefined) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new TransactionError('COMMIT deadline expired before dispatch');
      armDeadline(remaining);
    }
    // pg has no public socket-write notification. Treat handoff to query()
    // as dispatch, even if it throws synchronously.
    dispatched();
    const reply = new Promise<{ command: string }>((resolve) => resolve(client.query('COMMIT')));
    const result = await Promise.race([interrupted, reply]).catch((error: unknown) => {
      if (error instanceof CommitOutcomeUnknownError || confirmedRejection(error)) throw error;
      throw new CommitOutcomeUnknownError(error);
    });
    // COMMIT in an already-aborted transaction succeeds with a ROLLBACK tag.
    if (result?.command === 'ROLLBACK') throw new TransactionError('PostgreSQL rolled back at COMMIT');
    if (result?.command !== 'COMMIT') throw new CommitOutcomeUnknownError(new Error('Missing COMMIT tag'));
  } finally {
    clearTimeout(timer);
    client.removeListener('error', interrupt);
    signal?.removeEventListener('abort', abort);
  }
}

/** Own the checkout so an ambiguous COMMIT never queues ROLLBACK or returns a reusable client. */
export async function runPooledTransaction<T>(
  pool: { connect(): Promise<PostgresClient> },
  work: (client: PostgresClient) => Promise<T>,
  options: TransactionOptions,
): Promise<T> {
  const { isolationLevel, signal, commitDeadlineMs } = options ?? {};
  if (commitDeadlineMs !== undefined && !Number.isSafeInteger(commitDeadlineMs)) {
    throw new RangeError('commitDeadlineMs must be a Unix timestamp in milliseconds');
  }
  if (isolationLevel !== undefined && !postgresIsolationLevels.includes(isolationLevel)) {
    throw new RangeError('Unsupported PostgreSQL transaction isolation');
  }
  signal?.throwIfAborted();
  const client = await pool.connect();
  let lost: Error | undefined;
  const onError = (error: Error) => { lost = error; };
  client.on('error', onError);
  let destroy = true;
  let begun = false;
  try {
    await client.query(isolationLevel ? `BEGIN ISOLATION LEVEL ${isolationLevel.replaceAll('_', ' ')}` : 'BEGIN');
    begun = true;
    signal?.throwIfAborted();
    const value = await work(client);
    if (lost) throw lost;
    await commit(client, commitDeadlineMs, signal, () => { begun = false; });
    destroy = false;
    return value;
  } catch (error) {
    if (begun && !lost) {
      try {
        const result = await client.query('ROLLBACK');
        destroy = result?.command !== 'ROLLBACK';
      } catch {
        // Preserve the callback failure and discard the broken connection.
      }
    }
    throw error;
  } finally {
    client.removeListener('error', onError);
    client.release(destroy || !!lost);
  }
}

/** Normalize driver failures after the ORM rolls back. Preserve other callback errors. */
export async function runPostgresTransaction<T>(
  execute: () => Promise<T>,
  unwrapError?: (error: unknown) => unknown,
): Promise<T> {
  try {
    return await execute();
  } catch (error) {
    const driverError = unwrapError ? unwrapError(error) : error;
    if (typeof driverError === 'object' && driverError !== null) {
      const failure = driverError as {
        code?: unknown;
        severity?: unknown;
        constraint?: unknown;
        constraint_name?: unknown;
      };
      if (typeof failure.severity === 'string') {
        if (failure.code === '40001') throw new SerializationFailureError(error);
        const constraint = failure.constraint ?? failure.constraint_name;
        if (failure.code === '23505' && typeof constraint === 'string') {
          throw new ConstraintViolationError(`Unique constraint "${constraint}" violated`, constraint, error);
        }
      }
    }
    throw error;
  }
}
