import type { DeleteQueryBuilder, DeleteQueryNode, Kysely, KyselyPlugin, OperationNode, RawNode as RawQueryNode } from 'kysely';
import type { DeleteReturningScope } from '../../adapter/delete-returning-scope.js';
import { exactTextSql } from '../exact-text-sql.js';
import { escapedLikeSql } from '../icontains-sql.js';
import { isOrdinaryPostgresIdentifier, isPostgresSystemColumn } from '../postgres-identifiers.js';

const exactTextFragments = exactTextSql((strings) => strings, 'postgres', undefined, '');
const likeFragments = escapedLikeSql((strings) => strings, undefined, '');
const comparisons = new Set(['=', '!=', '>', '>=', '<', '<=', 'is', 'is not', 'in', 'not in', 'like']);
const deleteKeys = new Set(['kind', 'from', 'where', 'returning']);

type Row = Record<string, unknown>;
type KyselyModule = typeof import('kysely');
type Target = { table: string; schema?: string };

let stockModules: Promise<KyselyModule[]> | undefined;

// Applications can load Kysely's CommonJS build while this package imports its ESM build.
function loadStockModules(): Promise<KyselyModule[]> {
  stockModules ??= (async () => {
    const modules = [await import('kysely')];
    try {
      const { createRequire } = await import('node:module');
      const commonJs = createRequire(import.meta.url)('kysely') as KyselyModule;
      if (!modules.includes(commonJs)) modules.push(commonJs);
    } catch {
      // Runtimes without CommonJS loading only use the ESM build.
    }
    return modules;
  })();
  return stockModules;
}

/** Whether a plugin on this connection can change the values in result rows. Unknown plugins count. */
export async function canDecodeStoredText(db: Kysely<any>): Promise<boolean> {
  const { plugins } = db.getExecutor();
  if (plugins.length === 0) return false;
  // These stock plugins rename keys or rewrite queries, and never change a stored string.
  const stock = (await loadStockModules()).flatMap((kysely) => [
    kysely.CamelCasePlugin, kysely.WithSchemaPlugin, kysely.DeduplicateJoinsPlugin, kysely.HandleEmptyInListsPlugin,
  ]).filter(Boolean);
  return plugins.some((plugin) => Object.hasOwn(plugin, 'transformResult')
    || !stock.some(({ prototype }) => Object.getPrototypeOf(plugin) === prototype));
}

/** Parse a configured table the way Kysely does, accepting only `table` or `schema.table`. */
function parseTarget(table: unknown): Target {
  const parts = typeof table === 'string' ? table.split('.') : [];
  if (parts.length < 1 || parts.length > 2 || !parts.every(isOrdinaryPostgresIdentifier)) {
    throw new Error('Kysely DELETE RETURNING requires one plain table without aliases or extra clauses');
  }
  return parts.length === 2 ? { schema: parts[0], table: parts[1] } : { table: parts[0] };
}

type QueryArgs = Parameters<KyselyPlugin['transformQuery']>[0];
interface TrustedQueryStep {
  transform(args: QueryArgs): ReturnType<KyselyPlugin['transformQuery']>;
  mapColumn?(name: string, queryId: QueryArgs['queryId']): string;
}

// Classify plugins by the exact stock method objects and keep those captured functions.
// Private-field brand checks in them reject foreign receivers, so a lookalike with copied
// source cannot pass, and later getter changes on the plugin cannot swap the method.
function trustedQueryStep(plugin: KyselyPlugin, modules: readonly KyselyModule[]): TrustedQueryStep | undefined {
  const naming = plugin as KyselyPlugin & { snakeCase?: unknown };
  for (const { CamelCasePlugin, ColumnNode, WithSchemaPlugin, ParseJSONResultsPlugin } of modules) {
    const camel = CamelCasePlugin.prototype as unknown as { transformQuery: KyselyPlugin['transformQuery']; snakeCase: unknown };
    const stockCamel = camel.transformQuery;
    if (plugin instanceof CamelCasePlugin && plugin.transformQuery === stockCamel && naming.snakeCase === camel.snakeCase) {
      // Map names with the query's own transformer and require it to agree with the stock mapper
      // captured at construction, which a subclass cannot replace.
      const stockSnake = camel.snakeCase as (name: string) => string;
      return {
        transform: (args) => stockCamel.call(plugin, args),
        mapColumn(name, queryId) {
          const mapped = stockCamel.call(plugin, { node: ColumnNode.create(name) as never, queryId }) as unknown;
          const physical = ColumnNode.is(mapped as never) ? (mapped as { column: { name: string } }).column.name : undefined;
          if (physical === undefined || physical !== stockSnake.call(plugin, name)) {
            throw new Error('Kysely DELETE RETURNING cannot verify a custom query plugin');
          }
          return physical;
        },
      };
    }
    const stockSchema = WithSchemaPlugin.prototype.transformQuery;
    if (plugin instanceof WithSchemaPlugin && plugin.transformQuery === stockSchema) {
      return { transform: (args) => stockSchema.call(plugin, args) };
    }
    // The stock no-op ignores its receiver, so result-only plugins may reuse it and are skipped.
    if (plugin.transformQuery === ParseJSONResultsPlugin.prototype.transformQuery) return undefined;
  }
  throw new Error('Kysely DELETE RETURNING cannot verify a custom query plugin');
}

function validateDelete(
  query: DeleteQueryNode,
  target: Target | undefined,
  { AndNode, OrNode, ParensNode, BinaryOperationNode, OperatorNode, ReferenceNode, ColumnNode, ValueNode,
    TableNode, RawNode, PrimitiveValueListNode, ValueListNode, SelectAllNode }: typeof import('kysely'),
) {
  const table = query.from.froms[0];
  if (query.from.froms.length !== 1 || !table || !TableNode.is(table)
    || Object.keys(query).some((key) => !deleteKeys.has(key) && query[key as keyof DeleteQueryNode] !== undefined)) {
    throw new Error('Kysely DELETE RETURNING requires one plain table without aliases or extra clauses');
  }
  const { identifier, schema } = table.table;
  if (!isOrdinaryPostgresIdentifier(identifier.name) || (schema && !isOrdinaryPostgresIdentifier(schema.name))) {
    throw new Error('Kysely DELETE RETURNING requires ordinary PostgreSQL identifiers');
  }
  if (target && (identifier.name !== target.table || schema?.name !== target.schema)) {
    throw new Error('Kysely DELETE RETURNING requires one plain table without aliases or extra clauses');
  }
  const selections = query.returning?.selections;
  if (selections?.length !== 1 || !SelectAllNode.is(selections[0].selection)) {
    throw new Error('Kysely DELETE requires an unchanged RETURNING * projection');
  }

  function column(node: OperationNode): string | undefined {
    if (!ReferenceNode.is(node) || !ColumnNode.is(node.column)) return undefined;
    const name = node.column.column.name;
    if (!isOrdinaryPostgresIdentifier(name)) return undefined;
    const qualifier = node.table?.table;
    if (!qualifier) return name === identifier.name ? undefined : name; // Could resolve to a whole row.
    if (qualifier.identifier.name !== identifier.name
      || (qualifier.schema && qualifier.schema.name !== schema?.name)) return undefined;
    return name;
  }

  const isBound = (node: OperationNode) => ValueNode.is(node) && !node.immediate;
  const hasFragments = (node: RawQueryNode, fragments: readonly string[]) => node.sqlFragments.length === fragments.length
    && node.parameters.length === fragments.length - 1
    && fragments.every((fragment, index) => fragment === node.sqlFragments[index]);
  const required = new Set<string>();
  function visit(node: OperationNode, conjunctive: boolean, grouped = false): boolean {
    if (ParensNode.is(node)) return visit(node.node, conjunctive, true);
    if (AndNode.is(node)) return visit(node.left, conjunctive) && visit(node.right, conjunctive);
    // Kysely emits AND and OR without inserting parentheses around their operands.
    if (OrNode.is(node)) return grouped && visit(node.left, false, true) && visit(node.right, false, true);
    if (RawNode.is(node)) {
      // The adapter's text search: one plain column and its bound pattern.
      if (hasFragments(node, likeFragments)) {
        return column(node.parameters[0]) !== undefined && isBound(node.parameters[1]);
      }
      // Match the adapter's exact-text fragment, including both references and its bound hex string.
      if (!hasFragments(node, exactTextFragments)) return false;
      const [typeRef, textRef, value] = node.parameters;
      const name = column(typeRef);
      if (name === undefined || column(textRef) !== name || !ValueNode.is(value) || value.immediate
        || typeof value.value !== 'string' || !/^(?:[0-9a-f]{2})*$/.test(value.value)) return false;
      if (conjunctive) required.add(name);
      return true;
    }
    if (!BinaryOperationNode.is(node) || !OperatorNode.is(node.operator)) return false;
    const name = column(node.leftOperand);
    const operator = node.operator.operator;
    if (name === undefined || !comparisons.has(operator)) return false;
    const right = node.rightOperand;
    if (operator === 'is' || operator === 'is not') {
      return ValueNode.is(right) && right.immediate === true && right.value === null;
    }
    if (operator === 'in' || operator === 'not in') {
      // PostgreSQL rejects an empty list, which would abort the caller's transaction.
      if ((PrimitiveValueListNode.is(right) || ValueListNode.is(right)) && right.values.length === 0) {
        throw new Error('Kysely DELETE RETURNING requires a non-empty value list for IN and NOT IN');
      }
      return PrimitiveValueListNode.is(right) || (ValueListNode.is(right) && right.values.every(isBound));
    }
    if (!isBound(right)) return false;
    if (conjunctive && operator === '=') required.add(name);
    return true;
  }

  if (query.where && !visit(query.where.where, true)) {
    throw new Error('Kysely DELETE RETURNING cannot verify the predicate uses plain columns and bound values');
  }
  return required;
}

const verifiableNamespace = (name: string) => isOrdinaryPostgresIdentifier(name) && !isPostgresSystemColumn(name);

export async function executeDeleteReturning(
  db: Kysely<any>,
  table: unknown,
  returning: DeleteQueryBuilder<any, any, Row>,
  scopes: readonly DeleteReturningScope[],
): Promise<Row[]> {
  const target = parseTarget(table);
  const nodes = await import('kysely');
  const modules = await loadStockModules();
  const plugins = db.getExecutor().plugins;
  const steps = plugins.flatMap((plugin) => trustedQueryStep(plugin, modules) ?? []);
  let columns: string[];
  return returning.withPlugin({
    transformQuery({ node, queryId }) {
      if (!nodes.DeleteQueryNode.is(node)) throw new Error('Expected a Kysely DELETE query');
      const originalRequired = validateDelete(node, target, nodes);
      if (scopes.some(({ columnName, hasPredicate }) => !verifiableNamespace(columnName)
        || (hasPredicate && !originalRequired.has(columnName)))) {
        throw new Error('Kysely DELETE RETURNING cannot verify the namespace column or predicate');
      }

      let query = node;
      columns = scopes.map(({ columnName }) => columnName);
      for (const step of steps) {
        for (const name of [target.table, target.schema]) if (name !== undefined) step.mapColumn?.(name, queryId);
      }
      for (const step of steps) {
        const transformed = step.transform({ node: query, queryId });
        if (!nodes.DeleteQueryNode.is(transformed)) throw new Error('Expected a Kysely DELETE query');
        if (step.mapColumn) columns = columns.map((name) => step.mapColumn!(name, queryId));
        query = transformed;
      }

      const required = validateDelete(query, undefined, nodes);
      if (columns.some((name, index) => !verifiableNamespace(name)
        || (scopes[index].hasPredicate && !required.has(name)))) {
        throw new Error('Kysely DELETE RETURNING cannot verify the namespace column or predicate');
      }
      return query;
    },
    async transformResult(args) {
      let result = args.result;
      if (columns.length) {
        result = { ...result, rows: result.rows.map((row) => {
          const visible = { ...row };
          for (const name of columns) delete visible[name];
          return visible;
        }) };
      }
      for (const plugin of plugins) result = await plugin.transformResult({ ...args, result });
      return result;
    },
  }).execute();
}
