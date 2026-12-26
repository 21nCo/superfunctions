import { OperationNotSupportedError, SchemaValidationError } from './errors.js';

/** Operator name for case-insensitive substring filters. */
export const ICONTAINS = 'icontains';

/**
 * Replaces the search text for a field the schema declares as something other
 * than a string. Its stored form can be text (an ISO date, serialized JSON),
 * which must not match, so adapters compile this value to a false predicate.
 * It is a registered symbol so that separately bundled entry points share it.
 */
export const MATCHES_NOTHING = Symbol.for('@superfunctions/db/icontains-matches-nothing');

/**
 * Refuse a search where SQL would see the stored form instead of the value the caller reads.
 * A schema that declares the field as a string does not help: it says nothing about the stored form.
 */
export function storedFormError(field: string, cause: string): TypeError {
  return new TypeError(`${ICONTAINS} cannot search ${field}: ${cause}, so the stored text can differ from the value read`);
}

/**
 * Check an `icontains` value before any query runs.
 *
 * A NUL character or an unpaired surrogate is rejected because SQL drivers
 * truncate, replace or refuse them, which could match different rows per database.
 */
function assertIcontainsValue(field: string, value: unknown): void {
  if (value === MATCHES_NOTHING) return;
  if (typeof value !== 'string' || value.includes('\0') || /[\uD800-\uDFFF]/u.test(value)) {
    const problem = `${ICONTAINS} on ${field} requires a well-formed string without NUL characters`;
    throw new SchemaValidationError(problem, [problem]);
  }
}

/** Reject an `icontains` clause that the adapter or operation does not support, then check its value. */
export function assertIcontainsClause(
  clause: { field: string; value: unknown },
  adapter: { id: string; supported: boolean | undefined },
  upsert: boolean,
): void {
  // Conflict updates in SQL ignore the filter, so upsert never accepts it.
  if (upsert || !adapter.supported) {
    throw new OperationNotSupportedError(upsert ? `upsert with ${ICONTAINS}` : ICONTAINS, adapter.id);
  }
  assertIcontainsValue(clause.field, clause.value);
}

/** `deleteManyReturning` checks its predicate's shape and does not accept this operator. */
export function rejectIcontainsInDeleteReturning(where: ReadonlyArray<{ operator: string }> | undefined): void {
  if (where?.some((clause) => clause.operator === ICONTAINS)) {
    throw new OperationNotSupportedError(ICONTAINS, 'deleteManyReturning');
  }
}

/** Memory semantics: the stored value is a string that contains `value`, ignoring case. */
export function icontains(stored: unknown, value: string | symbol): boolean {
  return typeof stored === 'string' && typeof value === 'string' && stored.toLowerCase().includes(value.toLowerCase());
}
