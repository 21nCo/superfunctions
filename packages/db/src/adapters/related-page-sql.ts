import { OperationNotSupportedError } from '../adapter/errors.js';
import { maxPageBinds, pageFromCandidates, pageKey, prepareRelatedPage, relatedPageMethods } from '../adapter/related-page.js';
import type { FindRelatedPageParams, Plan, RelatedPagePredicate, RelatedPageScope } from '../adapter/related-page.js';
import type { RawSqlValue, TableSchema, TableSchemaMap } from '../adapter/types.js';

interface Binding {
  column: string;
  integerStorage?: boolean;
  integerDriverText?: boolean;
  encode?(value: Exclude<RelatedPagePredicate['value'], null>): unknown;
  decode?(value: unknown): unknown;
}

export interface RelatedPageSqlModel {
  table: string;
  schema?: string;
  fields: Record<string, Binding>;
}

type Resolver = (model: string, fields: readonly string[]) => RelatedPageSqlModel;

const operators = {
  eq: '=',
  gt: '>',
  gte: '>=',
  lt: '<',
  lte: '<=',
} as const;

function compileRelatedPage(plan: Plan, resolve: Resolver) {
  const params: RawSqlValue[] = [];
  const quote = (name: string) => {
    if (typeof name !== 'string' || !name || !validStorageText(name)) {
      throw new TypeError('Invalid mapped identifier for findRelatedPage');
    }
    if (name.includes('?')) {
      // Keep literal question marks out of the raw executor's bind syntax.
      const escaped = name.replaceAll('"', '""').replaceAll('!', '!!').replaceAll('?', '!003f');
      return `U&"${escaped}" UESCAPE '!'`;
    }
    return '"' + name.replaceAll('"', '""') + '"';
  };
  const qualified = (name: string, schema?: string) =>
    schema ? `${quote(schema)}.${quote(name)}` : quote(name);
  const primaryFields = Object.keys(plan.table.fields);
  const primary = resolve(plan.model, primaryFields);
  const aliases = new Map(primaryFields.map((field, i) => [field, `sfr${i}`]));
  const col = (table: RelatedPageSqlModel, field: string, source: string) =>
    `${source}.${quote(table.fields[field].column)}`;
  const alias = (field: string) => aliases.get(field)!;
  const bind = (field: string, encoded: unknown, integerStorage = false) => {
    if (typeof encoded === 'boolean') return encoded ? 'TRUE' : 'FALSE';
    if (typeof encoded !== 'number' && typeof encoded !== 'string') {
      throw new TypeError(`findRelatedPage cannot bind the storage value for ${field}`);
    }
    if (typeof encoded === 'string' && !validStorageText(encoded)) {
      throw new TypeError(`findRelatedPage cannot bind malformed storage text for ${field}`);
    }
    params.push(encoded);
    // PostgreSQL's integer operator family can seek with a bigint parameter.
    // A narrow inferred parameter would throw for a valid wider bound.
    return integerStorage ? 'CAST(? AS bigint)' : '?';
  };
  const compare = (table: RelatedPageSqlModel, field: string, source: string, operator: keyof typeof operators, value: RelatedPagePredicate['value'], projected = false) => {
    const column = projected ? `w.${alias(field)}` : col(table, field, source);
    if (value === null) return `${column} IS NULL`;
    const encoding = table.fields[field];
    const encoded = encoding.encode ? encoding.encode(value) : value;
    return `${column} ${operators[operator]} ${bind(field, encoded, encoding.integerStorage)}`;
  };
  const scoped = (table: RelatedPageSqlModel, source: string, scope: RelatedPageScope) => {
    const column = col(table, scope.field, source);
    const encoding = table.fields[scope.field];
    const encoded = encoding.encode ? encoding.encode(scope.value) : scope.value;
    if (typeof encoded !== 'string' || !validStorageText(encoded) ||
        (encoding.decode ? encoding.decode(encoded) : encoded) !== scope.value) {
      throw new OperationNotSupportedError('findRelatedPage with a non-reversible namespace codec', 'postgres');
    }
    const indexed = `${column} = ${bind(scope.field, encoded)}`;
    params.push(encoded);
    const value = '?';
    // Preserve the indexable comparison and also enforce exact namespace
    // identity when a store uses a broader collation.
    const exact = `${column}::text COLLATE "C" = ${value}::text COLLATE "C"`;
    return `${indexed} AND ${exact}`;
  };
  const projection = primaryFields.map(field => `${col(primary, field, 'p')} AS ${alias(field)}`).join(', ');
  const order = plan.order.map(({ field, direction }) => `${alias(field)} ${direction}`).join(', ');
  const budget = plan.scan + 1;

  function interval(firstDifference: number | undefined): string {
    const where = [];
    if (plan.scope) where.push(scoped(primary, 'p', plan.scope));
    if (firstDifference !== undefined) {
      for (let i = 0; i <= firstDifference; i++) {
        const { field, direction } = plan.order[i];
        const op = i < firstDifference ? 'eq' : direction === 'asc' ? 'gt' : 'lt';
        where.push(compare(primary, field, 'p', op, plan.after![i]));
      }
    }
    const condition = where.length ? ` WHERE ${where.join(' AND ')}` : '';
    return `SELECT ${projection} FROM ${qualified(primary.table, primary.schema)} AS p${condition} ORDER BY ${order} LIMIT ${budget}`;
  }

  // Each disjoint interval gives the index an equality prefix and one range.
  // An OR across the intervals can cause a scan or an unbounded sort.
  const intervals = plan.after
    ? plan.order.map((_key, i) => interval(i))
    : [interval(undefined)];
  const window = intervals.length === 1 ? intervals[0]
    : `SELECT * FROM (${intervals.map((select, i) => `SELECT * FROM (${select}) AS i${i}`).join(' UNION ALL ')}) AS merged ORDER BY ${order} LIMIT ${budget}`;

  const windowParams = params.splice(0);
  const conditions = plan.primary.map(group => group.map(
    p => compare(primary, p.field, 'w', p.operator, p.value, true),
  ).join(' AND '));

  if (plan.related) {
    const { field, foreignField, model, groups, table } = plan.related;
    const related = resolve(model, relatedFields(table, foreignField, groups.flatMap(group => group.predicates), plan.scope));
    for (const group of groups) {
      const where = [`${col(related, foreignField, 'r')} = w.${alias(field)}`];
      if (plan.scope) where.push(scoped(related, 'r', plan.scope));
      for (const p of group.predicates) where.push(compare(related, p.field, 'r', p.operator, p.value));
      // OFFSET inhibits EXISTS pull-up into an uncorrelated hashed subplan.
      const probe = `SELECT 1 FROM ${qualified(related.table, related.schema)} AS r WHERE ${where.join(' AND ')} LIMIT 1 OFFSET 0`;
      conditions.push(`EXISTS (${probe})`);
    }
  }

  const eligibility = conditions.map(condition => `(${condition})`).join(' OR ');
  const statement = `SELECT w.*, CASE WHEN ${eligibility} THEN 1 ELSE 0 END AS sfeligible FROM (${window}) AS w ORDER BY ${order}`;
  params.push(...windowParams);
  if (params.length > maxPageBinds) throw new RangeError('findRelatedPage would exceed the 100-parameter limit');

  return { statement, params, primaryFields, primary };
}

function validStorageText(value: string): boolean {
  return !/[\u0000\uD800-\uDFFF]/u.test(value);
}

function decodeField(binding: Binding, value: unknown) {
  return value != null && binding.decode ? binding.decode(value) : value;
}

function cursorKey(plan: Plan, storedKey: unknown[], primary: RelatedPageSqlModel) {
  const fields = plan.order.map(({ field }, index) => [field, decodeField(primary.fields[field], storedKey[index])]);
  const tuple = pageKey(plan, Object.fromEntries(fields));
  for (const [index, { field }] of plan.order.entries()) {
    const { encode, integerDriverText } = primary.fields[field];
    const stored = storedKey[index];
    const encoded = encode ? encode(tuple[index]) : tuple[index];
    // Some BIGINT drivers return numbers as text or bigint. Only normalize
    // canonical safe-integer encodings for bindings that identify that type.
    const sameInteger = typeof encoded === 'number' && Number.isSafeInteger(encoded) &&
      (typeof stored === 'bigint' && BigInt(encoded) === stored ||
       integerDriverText && typeof stored === 'string' && String(encoded) === stored);
    const sameStorage = encoded === stored || sameInteger;
    if (sameStorage && (typeof encoded !== 'string' || validStorageText(encoded))) continue;
    throw new OperationNotSupportedError(`findRelatedPage with a lossy order codec on ${field}`, plan.model);
  }
  return tuple;
}

function relatedFields(table: TableSchema, joinField: string, predicates: readonly RelatedPagePredicate[], scope?: RelatedPagePredicate) {
  return Object.keys(table.fields).filter(field => field === joinField || field === scope?.field
    || predicates.some(predicate => predicate.field === field));
}

export function createPostgresRelatedPage(
  query: (sql: string, params: readonly RawSqlValue[]) => Promise<unknown[][]>,
  schema: TableSchemaMap,
  resolve: Resolver,
) {
  return relatedPageMethods(async function read<T>(input: FindRelatedPageParams, scope?: RelatedPageScope) {
    const plan = prepareRelatedPage(schema, input, scope);
    const { statement, params, primaryFields, primary } = compileRelatedPage(plan, resolve);
    const orderPositions = plan.order.map(({ field }) => primaryFields.indexOf(field));
    const result = await query(statement, params);
    function* candidates() {
      for (const record of result) {
        if (!Array.isArray(record) || record.length !== primaryFields.length + 1) {
          throw new OperationNotSupportedError('findRelatedPage requires positional PostgreSQL rows', plan.model);
        }
        const flag = record[primaryFields.length];
        const eligible = flag === 1 || flag === 1n || flag === '1' || flag === true;
        if (!eligible && flag !== 0 && flag !== 0n && flag !== '0' && flag !== false) {
          throw new OperationNotSupportedError('findRelatedPage received an invalid PostgreSQL eligibility flag', plan.model);
        }
        yield {
          row: () => Object.fromEntries(primaryFields.map((field, position) =>
            [field, decodeField(primary.fields[field], record[position])])) as T,
          key: () => cursorKey(plan, orderPositions.map(position => record[position]), primary),
          eligible: () => eligible,
        };
      }
    }
    return pageFromCandidates(plan, candidates());
  });
}
