import { AdapterError, AdapterErrorCode, OperationNotSupportedError } from './errors.js';
import type { Adapter, WhereClause, WhereGroup, WhereNode } from './types.js';

/** Deepest allowed nesting: a group in the top-level list has depth 1. */
export const MAX_WHERE_GROUP_DEPTH = 8;
/** Most clauses allowed in a statement that uses groups. An empty group counts as one. */
export const MAX_WHERE_GROUP_CLAUSES = 256;

/** A where tree is nested too deeply or holds too many clauses. Thrown before any read or write. */
export class WhereGroupLimitError extends AdapterError {
  public override readonly name = 'WhereGroupLimitError';

  constructor(public readonly limit: 'depth' | 'clauses', public readonly maximum: number) {
    super(
      AdapterErrorCode.INVALID_QUERY,
      limit === 'depth'
        ? `Where groups can be nested at most ${maximum} levels deep`
        : `A statement with where groups can hold at most ${maximum} clauses`,
      { context: { limit, maximum }, retryable: false },
    );
  }
}

export function isWhereGroup(node: WhereNode): node is WhereGroup {
  // A clause that carries an unrelated `group` property is still a clause.
  return 'group' in node && node.field === undefined;
}

// Clauses a wrapper adds itself, so that a caller's full allowance still fits.
const scopeClauses = new WeakSet<WhereClause>();

/** Exclude a wrapper's own scope clause from the caller's clause limit. */
export function markScopeClause(clause: WhereClause): WhereClause {
  scopeClauses.add(clause);
  return clause;
}

/** Identify a clause added by a wrapper to enforce its scope. */
export function isScopeClause(node: WhereNode): node is WhereClause {
  return !isWhereGroup(node) && scopeClauses.has(node);
}

/** List every clause in the tree. Checks group shapes and limits; a flat list has no limit. */
export function listWhereClauses(where: readonly WhereNode[] | undefined): WhereClause[] {
  const clauses: WhereClause[] = [];
  let count = 0;
  let grouped = false;

  function visit(nodes: readonly WhereNode[], depth: number): void {
    // for...of visits the holes of a sparse list, so they throw instead of dropping a filter.
    for (const node of nodes) {
      if (!isWhereGroup(node)) {
        clauses.push(node);
        if (!scopeClauses.has(node)) count += 1;
      } else {
        grouped = true;
        if (depth === MAX_WHERE_GROUP_DEPTH) throw new WhereGroupLimitError('depth', MAX_WHERE_GROUP_DEPTH);
        if (!['and', 'or', 'not'].includes(node.group) || !Array.isArray(node.clauses)) {
          throw new TypeError("A where group requires group 'and', 'or' or 'not' and a clauses array");
        }
        if (node.clauses.length === 0) count += 1;
        visit(node.clauses, depth + 1);
      }
      if (grouped && count > MAX_WHERE_GROUP_CLAUSES) {
        throw new WhereGroupLimitError('clauses', MAX_WHERE_GROUP_CLAUSES);
      }
    }
  }

  visit(where ?? [], 0);
  return clauses;
}

/** Reject groups for an adapter that does not claim `operations.whereGroups`. */
export function assertNoWhereGroups(
  where: WhereNode[] | undefined,
  adapterId: string,
): asserts where is WhereClause[] | undefined {
  if (where?.some(isWhereGroup)) throw new OperationNotSupportedError('where groups', adapterId);
}

/** List every clause after checking that the adapter can evaluate the tree. */
export function listSupportedWhereClauses(
  where: WhereNode[] | undefined,
  adapter: Pick<Adapter, 'id' | 'capabilities'>,
): WhereClause[] {
  if (!adapter.capabilities?.operations?.whereGroups) assertNoWhereGroups(where, adapter.id);
  return listWhereClauses(where);
}

/** Replace each clause and keep the tree's structure. */
export function mapWhereClauses(where: readonly WhereNode[], map: (clause: WhereClause) => WhereClause): WhereNode[] {
  return where.map((node) => {
    if (isWhereGroup(node)) return { ...node, clauses: mapWhereClauses(node.clauses, map) };
    const mapped = map(node);
    return scopeClauses.has(node) ? markScopeClause(mapped) : mapped;
  });
}

/**
 * Evaluate a tree with `test` deciding each clause.
 *
 * In the top-level list a clause's connector joins it to everything before it,
 * the same left-associative order the SQL and Prisma adapters use, so
 * `A, OR B, AND C` means `(A OR B) AND C`. A group is always joined with AND.
 */
export function evaluateWhere(where: readonly WhereNode[] | undefined, test: (clause: WhereClause) => boolean): boolean {
  const evaluate = (node: WhereNode): boolean => {
    if (!isWhereGroup(node)) return test(node);
    if (node.group === 'or') return node.clauses.some(evaluate);
    const all = node.clauses.every(evaluate);
    return node.group === 'not' ? !all : all;
  };

  if (!where?.length) return true;
  let matched = evaluate(where[0]);
  for (const node of where.slice(1)) {
    const nodeMatched = evaluate(node);
    matched = !isWhereGroup(node) && node.connector === 'OR' ? matched || nodeMatched : matched && nodeMatched;
  }
  return matched;
}

/** True when the tree holds no clause and still selects every row, such as `[]` or an empty `and` group. */
export function isUnfilteredWhere(where: readonly WhereNode[] | undefined): boolean {
  return listWhereClauses(where).length === 0 && evaluateWhere(where, () => false);
}
