import { OperationNotSupportedError } from './errors.js';
import type { Adapter, FieldSchema, OrderBy, TableSchema, TableSchemaMap } from './types.js';

type Key = string | number;
type Value = Key | boolean | null;

export interface RelatedPagePredicate {
  field: string;
  operator: 'eq' | 'gt' | 'gte' | 'lt' | 'lte';
  value: Value;
}

/** Each inner list is an AND group. The lists are OR alternatives. */
export type RelatedPageFilter = readonly (readonly RelatedPagePredicate[])[];

export interface FindRelatedPageParams {
  model: string;
  namespace?: string;
  primary?: RelatedPageFilter;
  related?: {
    model: string;
    field: string;
    foreignField: string;
    where?: RelatedPageFilter;
  };
  orderBy: readonly OrderBy[];
  after?: readonly Key[];
  limit: number;
}

export interface RelatedPage<T> {
  rows: T[];
  /** Pass back unchanged. May represent a rejected row, including when rows is empty. */
  next?: readonly Key[];
}

/** Store indexes available for this operation, in physical order. */
export interface RelatedPageIndex {
  fields: readonly OrderBy[];
  unique?: boolean;
}

export interface RelatedPageScope {
  field: string;
  value: string;
}

export function relatedPageMethods(
  read: <T>(params: FindRelatedPageParams, scope?: RelatedPageScope) => RelatedPage<T> | Promise<RelatedPage<T>>,
): Pick<Adapter, 'findRelatedPage' | 'findRelatedPageInNamespace'> {
  return {
    async findRelatedPage<T>(params: FindRelatedPageParams) {
      return read<T>(params);
    },
    async findRelatedPageInNamespace<T>(params: FindRelatedPageParams, scope: RelatedPageScope) {
      if (!scope?.value) fail('namespace is required');
      return read<T>(params, scope);
    },
  };
}

export function unsupportedRelatedPage(adapter: string): Pick<Adapter, 'findRelatedPage' | 'findRelatedPageInNamespace'> {
  async function unsupported(): Promise<never> {
    throw new OperationNotSupportedError('findRelatedPage', adapter);
  }
  return { findRelatedPage: unsupported, findRelatedPageInNamespace: unsupported };
}

export type Plan = ReturnType<typeof prepareRelatedPage>;
export const maxPageBinds = 100;
const maxReadLimit = 100;
const maxOrderFields = 4;
const maxGroups = 8;
const maxPredicates = 8;

export function hasRelatedPageIndexes(schema: TableSchemaMap): boolean {
  return Object.values(schema).some(table => Boolean(table.relatedPageIndexes?.length));
}

function fail(message: string): never {
  throw new TypeError(`findRelatedPage: ${message}`);
}

function fieldOf(table: TableSchema, field: string): FieldSchema {
  if (typeof field !== 'string' || !Object.prototype.hasOwnProperty.call(table.fields, field)) {
    fail(`unknown field in ${table.modelName}`);
  }
  return table.fields[field];
}

function tableOf(schema: TableSchemaMap, model: string): TableSchema {
  if (typeof model !== 'string' || !Object.prototype.hasOwnProperty.call(schema, model)) {
    fail('unknown model');
  }
  return schema[model];
}

function validKey(field: FieldSchema, value: unknown): value is Key {
  return field.type === 'string' && typeof value === 'string' && !/[\u0000\uD800-\uDFFF]/u.test(value)
    || field.type === 'number' && typeof value === 'number' && Number.isSafeInteger(value);
}

function predicates(table: TableSchema, groups: RelatedPageFilter | undefined): RelatedPageFilter {
  if (groups === undefined) return [];
  if (!Array.isArray(groups) || groups.length > maxGroups) fail('invalid predicate groups');
  return Array.from(groups, (group: readonly RelatedPagePredicate[]) => {
    if (!Array.isArray(group) || group.length === 0 || group.length > maxPredicates) fail('invalid predicate group');
    return Array.from(group, (predicate) => {
      if (!predicate || !['eq', 'gt', 'gte', 'lt', 'lte'].includes(predicate.operator)) fail('invalid predicate');
      const { field, operator, value } = predicate;
      const column = fieldOf(table, field);
      const scalar = validKey(column, value)
        || operator === 'eq' && (value === null || column.type === 'boolean' && typeof value === 'boolean');
      if (!scalar || !['string', 'number', 'boolean'].includes(column.type)) fail(`invalid predicate value for ${field}`);
      return { field, operator, value };
    });
  });
}

function findPrimaryIndex(table: TableSchema, order: readonly OrderBy[], scope?: RelatedPagePredicate) {
  const fields = scope ? [{ field: scope.field, direction: 'asc' }, ...order] : order;
  return table.relatedPageIndexes?.find(index => index.unique && index.fields.length === fields.length
    && fields.every((field, i) => index.fields[i].field === field.field && index.fields[i].direction === field.direction));
}

function findRelatedIndex(table: TableSchema, join: string, where: readonly RelatedPagePredicate[], scope?: RelatedPagePredicate) {
  // One exact prefix, optionally followed by one range. All predicates in
  // this group can then be evaluated inside a single index interval.
  const eq = new Set([join, ...(scope ? [scope.field] : []), ...where.filter(p => p.operator === 'eq').map(p => p.field)]);
  const ranges = new Set(where.filter(p => p.operator !== 'eq').map(p => p.field));
  if (ranges.size > 1 || [...ranges].some(field => eq.has(field))) return;
  const range = [...ranges][0];
  return table.relatedPageIndexes?.find(index =>
    index.fields.length >= eq.size + Number(range !== undefined)
    && eq.size === new Set(index.fields.slice(0, eq.size).map(({ field }) => field)).size
    && index.fields.slice(0, eq.size).every(({ field, direction }) => eq.has(field) && direction === 'asc')
    && (!range || index.fields[eq.size].field === range && index.fields[eq.size].direction === 'asc'));
}

export function prepareRelatedPage(
  schema: TableSchemaMap,
  params: FindRelatedPageParams,
  namespace?: RelatedPageScope,
) {
  if (!params || !Number.isInteger(params.limit) || params.limit < 1 || params.limit > maxReadLimit) {
    fail('limit must be an integer from 1 to 100');
  }
  const { model, limit } = params;
  const table = tableOf(schema, model);
  const scope = namespace && { ...namespace, operator: 'eq' as const };
  if (scope && (fieldOf(table, scope.field).type !== 'string' || !validKey({ type: 'string' }, scope.value))) {
    fail('invalid namespace');
  }
  if (!Array.isArray(params.orderBy) || !params.orderBy.length || params.orderBy.length > maxOrderFields) fail('invalid order');
  const order = Array.from(params.orderBy, (key: OrderBy) => {
    if (!key || !['asc', 'desc'].includes(key.direction) || key.field === scope?.field) fail('invalid order field');
    const field = fieldOf(table, key.field);
    if (!field.required || !['string', 'number'].includes(field.type)) fail('order fields must be required strings or safe integers');
    return { field: key.field, direction: key.direction };
  });
  if (new Set(order.map(key => key.field)).size !== order.length) fail('duplicate order field');
  const after = params.after;
  if (after !== undefined && (!Array.isArray(after) || after.length !== order.length
    || order.some(({ field }, i) => !validKey(fieldOf(table, field), after[i])))) fail('invalid exclusive cursor');

  const primary = predicates(table, params.primary);
  const primaryIndex = findPrimaryIndex(table, order, scope);
  if (!primaryIndex) throw new OperationNotSupportedError('findRelatedPage without a unique ordered index', model);

  let related;
  if (params.related !== undefined) {
    const relation = params.related;
    if (!relation) fail('invalid related model');
    const other = tableOf(schema, relation.model);
    if (scope && fieldOf(other, scope.field).type !== 'string') fail('invalid related namespace');
    const primaryField = fieldOf(table, relation.field);
    const foreignField = fieldOf(other, relation.foreignField);
    if (!['string', 'number'].includes(primaryField.type) || primaryField.type !== foreignField.type
      || foreignField.references?.model !== model || foreignField.references.field !== relation.field) fail('undeclared relation');
    const where = relation.where === undefined ? [[]] : predicates(other, relation.where);
    if (!where.length) fail('related filter needs at least one group');
    const groups = where.map(group => {
      const index = findRelatedIndex(other, relation.foreignField, group, scope);
      if (!index) throw new OperationNotSupportedError('findRelatedPage without a related lookup index', relation.model);
      return { predicates: group, index };
    });
    related = { ...relation, table: other, groups };
  }
  if (!primary.length && !related) fail('at least one primary or related filter is required');
  const primaryBinds = primary.flat().length + (after ? order.length * (order.length + 1) / 2 : 0)
    + (scope ? 2 * (after ? order.length : 1) : 0);
  const relatedBinds = related?.groups.reduce((sum, group) =>
    sum + group.predicates.length + (scope ? 2 : 0), 0) ?? 0;
  if (primaryBinds + relatedBinds > maxPageBinds) {
    throw new RangeError('findRelatedPage would exceed the 100-parameter limit');
  }
  return {
    model, table, primary, primaryIndex, scope, order, after: after && [...after], limit, related,
    // The extra candidate is a lookahead and is never used as a continuation.
    scan: Math.min(1000, limit * 10),
  };
}

export function pageKey(plan: Plan, row: Record<string, unknown>): readonly Key[] {
  return plan.order.map(({ field }) => {
    const value = row[field];
    if (!validKey(fieldOf(plan.table, field), value)) fail(`invalid stored key for ${field}`);
    return value;
  });
}

export function pageFromCandidates<T>(plan: Plan, candidates: Iterable<{ row: () => T; key: () => readonly Key[]; eligible: () => boolean }>): RelatedPage<T> {
  const rows: T[] = [];
  let last: (() => readonly Key[]) | undefined;
  let examined = 0;
  for (const candidate of candidates) {
    if (rows.length === plan.limit || examined === plan.scan) return { rows, next: last!() };
    examined++;
    if (candidate.eligible()) rows.push(candidate.row());
    last = candidate.key;
  }
  return { rows };
}
