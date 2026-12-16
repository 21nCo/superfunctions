import { OperationNotSupportedError, SchemaValidationError } from './errors.js';

/** Operator name for JSON-array membership filters. */
export const JSON_ARRAY_CONTAINS_ANY = 'json_array_contains_any';

/**
 * Check a `json_array_contains_any` value before any query runs.
 *
 * The value must be a dense array of strings. A string with a NUL character
 * or an unpaired surrogate is rejected too: PostgreSQL `jsonb` cannot store
 * either, and UTF-8 drivers would replace a lone surrogate with U+FFFD, which
 * could match a different stored string.
 */
export function assertJsonArrayMembershipValue(field: string, value: unknown): asserts value is string[] {
  let valid = Array.isArray(value);
  for (let index = 0; valid && index < (value as unknown[]).length; index += 1) {
    const element = (value as unknown[])[index];
    valid = index in (value as unknown[])
      && typeof element === 'string'
      && !element.includes('\0')
      && !/[\uD800-\uDFFF]/u.test(element);
  }
  if (!valid) {
    const problem = `${JSON_ARRAY_CONTAINS_ANY} on ${field} requires an array of well-formed strings without NUL characters`;
    throw new SchemaValidationError(problem, [problem]);
  }
}

/** `deleteManyReturning` checks its predicate's shape and does not accept this operator. */
export function rejectJsonArrayMembershipInDeleteReturning(where: ReadonlyArray<{ operator: string }> | undefined): void {
  if (where?.some((clause) => clause.operator === JSON_ARRAY_CONTAINS_ANY)) {
    throw new OperationNotSupportedError(JSON_ARRAY_CONTAINS_ANY, 'deleteManyReturning');
  }
}

/** Memory semantics: the stored value is an array with a string element equal to one of `values`. */
export function jsonArrayContainsAny(stored: unknown, values: readonly string[]): boolean {
  return Array.isArray(stored) && stored.some((element) => typeof element === 'string' && values.includes(element));
}

/**
 * Encode strings as PostgreSQL array input text, bound as one parameter and
 * cast to `text[]`. Encoding it here means no driver needs its own array
 * serializer (Postgres.js without fetched types has none).
 */
export function postgresTextArrayLiteral(values: readonly string[]): string {
  return `{${values.map((value) => `"${value.replace(/[\\"]/g, '\\$&')}"`).join(',')}}`;
}
