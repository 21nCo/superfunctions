import type { AdapterCapabilities } from './capabilities.js';
import { OperationNotSupportedError, SchemaValidationError } from './errors.js';

/** Operator name for case-insensitive substring filters. */
export const ICONTAINS = 'icontains';

const LIKE_OPERATORS = ['like', 'ilike', 'not_like', 'not_ilike'] as const;
export type LikeOperator = (typeof LIKE_OPERATORS)[number];

/** Operators that match a whole text against a pattern of `%` and `_`. */
export function isLikeOperator(operator: string): operator is LikeOperator {
  return (LIKE_OPERATORS as readonly string[]).includes(operator);
}

/** Operators that search the text of a field, so the same rules apply to their fields and values. */
export function isTextSearch(operator: string): operator is typeof ICONTAINS | LikeOperator {
  return operator === ICONTAINS || isLikeOperator(operator);
}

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
export function storedFormError(field: string, cause: string, operator: string = ICONTAINS): TypeError {
  return new TypeError(`${operator} cannot search ${field}: ${cause}, so the stored text can differ from the value read`);
}

/**
 * Check a search value before any query runs.
 *
 * A NUL character or an unpaired surrogate is rejected because SQL drivers
 * truncate, replace or refuse them, which could match different rows per database.
 */
function assertSearchValue(operator: string, field: string, value: unknown): void {
  if (value === MATCHES_NOTHING) return;
  if (typeof value !== 'string' || value.includes('\0') || /[\uD800-\uDFFF]/u.test(value)) {
    const problem = `${operator} on ${field} requires a well-formed string without NUL characters`;
    throw new SchemaValidationError(problem, [problem]);
  }
}

/** Reject a text search clause that the adapter or operation does not support, then check its value. */
export function assertTextSearchClause(
  { field, operator, value }: { field: string; operator: string; value: unknown },
  adapter: { id: string; capabilities?: { operations?: Partial<AdapterCapabilities['operations']> } },
  upsert: boolean,
): void {
  const operations = adapter.capabilities?.operations;
  const supported = isLikeOperator(operator) ? operations?.likePatterns : operations?.caseInsensitiveContains;
  // Conflict updates in SQL ignore the filter, so upsert never accepts it.
  if (upsert || !supported) {
    throw new OperationNotSupportedError(upsert ? `upsert with ${operator}` : operator, adapter.id);
  }
  assertSearchValue(operator, field, value);
}

/** `deleteManyReturning` checks its predicate's shape and does not accept these operators. */
export function rejectTextSearchInDeleteReturning(where: ReadonlyArray<{ operator: string }> | undefined): void {
  const search = where?.find((clause) => isTextSearch(clause.operator));
  if (search) throw new OperationNotSupportedError(search.operator, 'deleteManyReturning');
}

/** Memory semantics: the stored value is a string that contains `value`, ignoring case. */
export function icontains(stored: unknown, value: string | symbol): boolean {
  return typeof stored === 'string' && typeof value === 'string' && stored.toLowerCase().includes(value.toLowerCase());
}
