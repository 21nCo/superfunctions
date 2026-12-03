import { ConstraintViolationError, SerializationFailureError } from '../adapter/errors.js';
import type { TransactionIsolation } from '../adapter/types.js';

export const postgresIsolationLevels: TransactionIsolation[] = [
  'read_uncommitted', 'read_committed', 'repeatable_read', 'serializable',
];

/** Normalize driver failures after the ORM rolls back. Preserve other callback errors. */
export async function runPostgresTransaction<T>(
  execute: () => Promise<T>,
  queryErrorClass?: unknown,
): Promise<T> {
  try {
    return await execute();
  } catch (error) {
    // Newer Drizzle releases wrap driver failures in DrizzleQueryError.
    const driverError = typeof queryErrorClass === 'function'
      && error instanceof queryErrorClass
      && error instanceof Error
      ? error.cause
      : error;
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
