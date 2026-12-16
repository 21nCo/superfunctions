import { SchemaValidationError } from './errors.js';

/** Operator name for JSON-array membership filters. */
export const JSON_ARRAY_CONTAINS_ANY = 'json_array_contains_any';

/**
 * Check a `json_array_contains_any` value before any query runs.
 * The value must be an array whose elements are all strings.
 */
export function assertJsonArrayMembershipValue(field: string, value: unknown): asserts value is string[] {
  if (!Array.isArray(value) || !value.every((element) => typeof element === 'string')) {
    const problem = `${JSON_ARRAY_CONTAINS_ANY} on ${field} requires an array of strings`;
    throw new SchemaValidationError(problem, [problem]);
  }
}

/** Memory semantics: the stored value is an array with a string element equal to one of `values`. */
export function jsonArrayContainsAny(stored: unknown, values: readonly string[]): boolean {
  return Array.isArray(stored) && stored.some((element) => typeof element === 'string' && values.includes(element));
}
