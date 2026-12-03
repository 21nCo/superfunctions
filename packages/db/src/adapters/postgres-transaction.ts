import {
  AdapterError,
  ConstraintViolationError,
  SerializationFailureError,
} from '../adapter/errors.js';
import type { TransactionIsolation } from '../adapter/types.js';

export const postgresIsolationLevels: TransactionIsolation[] = [
  'read_uncommitted', 'read_committed', 'repeatable_read', 'serializable',
];

/** Normalize errors from the callback or COMMIT after the ORM rolls back. */
export async function runPostgresTransaction<T>(execute: () => Promise<T>): Promise<T> {
  try {
    return await execute();
  } catch (error) {
    const seen = new Set<object>();
    let cause: unknown = error;
    // Drizzle can wrap the driver error. Preserve application AdapterErrors.
    while (typeof cause === 'object' && cause !== null && !seen.has(cause)) {
      if (cause instanceof AdapterError) break;
      seen.add(cause);
      const failure = cause as { code?: unknown; severity?: unknown; constraint?: unknown; cause?: unknown };
      if (typeof failure.severity === 'string') {
        if (failure.code === '23505' && typeof failure.constraint === 'string') {
          throw new ConstraintViolationError(
            `Unique constraint "${failure.constraint}" violated`,
            failure.constraint,
            error,
          );
        }
        if (failure.code === '40001') throw new SerializationFailureError(error);
      }
      cause = failure.cause;
    }
    throw error;
  }
}
