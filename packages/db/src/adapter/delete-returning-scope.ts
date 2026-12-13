import type { DeleteManyParams } from './types.js';

export interface DeleteReturningScope {
  columnName: string;
  hasPredicate: boolean;
  outputHandled: boolean;
}

// Carry namespace ownership through the codecs without adding public parameters.
const scopesByParams = new WeakMap<DeleteManyParams, readonly DeleteReturningScope[]>();

export function getDeleteReturningScopes(params: DeleteManyParams): readonly DeleteReturningScope[] {
  return scopesByParams.get(params) ?? [];
}
export function carryDeleteReturningScopes(
  source: DeleteManyParams,
  target: DeleteManyParams,
  scope?: DeleteReturningScope,
): DeleteManyParams {
  const scopes = getDeleteReturningScopes(source);
  if (scope || scopes.length) scopesByParams.set(target, scope ? [...scopes, scope] : scopes);
  return target;
}
