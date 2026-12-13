import type { DeleteQueryBuilder, DeleteQueryNode, Kysely, KyselyPlugin, OperationNode } from 'kysely';
import type { DeleteReturningScope } from '../../adapter/delete-returning-scope.js';
import { exactTextSql } from '../exact-text-sql.js';
import { isOrdinaryPostgresIdentifier } from '../postgres-identifiers.js';

const exactTextFragments = exactTextSql((strings) => strings, 'postgres', undefined, '');
const comparisons = new Set(['=', '!=', '>', '>=', '<', '<=', 'is', 'is not', 'in', 'not in', 'like']);
const deleteKeys = new Set(['kind', 'from', 'where', 'returning']);

type Row = Record<string, unknown>;
type ResultArgs = Parameters<KyselyPlugin['transformResult']>[0];

export interface KyselyDeleteReturningNamespacePlugin extends KyselyPlugin {
  /** @deprecated Returned rows are stripped of namespace fields before result transforms. */
  mapDeleteReturningNamespaceColumn?(name: string): string;
  /** @deprecated Custom query rewrites are unsupported for returning deletes. */
  resolveDeleteReturningNamespaceColumn?(name: string, query: DeleteQueryNode): string | undefined;
  transformDeleteReturningResult?(
    args: ResultArgs,
    associate: (projected: Row, source: Row) => Row,
  ): ReturnType<KyselyPlugin['transformResult']>;
}

// The Kysely ESM and CommonJS builds share method bodies.
function sameMethod(method: Function | undefined, stock: Function | undefined): boolean {
  return !!method && !!stock && (method === stock
    || Function.prototype.toString.call(method) === Function.prototype.toString.call(stock));
}

function validateDelete(
  query: DeleteQueryNode,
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
  const required = new Set<string>();
  function visit(node: OperationNode, conjunctive: boolean, grouped = false): boolean {
    if (ParensNode.is(node)) return visit(node.node, conjunctive, true);
    if (AndNode.is(node)) return visit(node.left, conjunctive) && visit(node.right, conjunctive);
    // Kysely emits AND and OR without inserting parentheses around their operands.
    if (OrNode.is(node)) return grouped && visit(node.left, false, true) && visit(node.right, false, true);
    if (RawNode.is(node)) {
      // Match the adapter's exact-text fragment, including both references and its bound hex string.
      if (node.sqlFragments.length !== exactTextFragments.length || node.parameters.length !== 3
        || !exactTextFragments.every((fragment, index) => fragment === node.sqlFragments[index])) return false;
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

export async function executeDeleteReturning(
  db: Kysely<any>,
  returning: DeleteQueryBuilder<any, any, Row>,
  scopes: readonly DeleteReturningScope[],
): Promise<Row[]> {
  const nodes = await import('kysely');
  const plugins: readonly KyselyDeleteReturningNamespacePlugin[] = db.getExecutor().plugins;
  let columns: string[];
  return returning.withPlugin({
    transformQuery({ node, queryId }) {
      if (!nodes.DeleteQueryNode.is(node)) throw new Error('Expected a Kysely DELETE query');
      const originalRequired = validateDelete(node, nodes);
      if (scopes.some(({ columnName, hasPredicate }) => !isOrdinaryPostgresIdentifier(columnName)
        || (hasPredicate && !originalRequired.has(columnName)))) {
        throw new Error('Kysely DELETE RETURNING cannot verify the namespace column or predicate');
      }

      let query = node;
      columns = scopes.map(({ columnName }) => columnName);
      for (const plugin of plugins) {
        const naming = plugin as KyselyPlugin & { snakeCase?: (name: string) => string };
        const camel = nodes.CamelCasePlugin.prototype as unknown as typeof naming;
        const stockNaming = sameMethod(plugin.transformQuery, camel.transformQuery)
          && sameMethod(naming.snakeCase, camel.snakeCase);
        const stockSchema = sameMethod(plugin.transformQuery, nodes.WithSchemaPlugin.prototype.transformQuery);
        const resultOnly = sameMethod(plugin.transformQuery, nodes.ParseJSONResultsPlugin.prototype.transformQuery);
        if (!stockNaming && !stockSchema && !resultOnly) {
          throw new Error('Kysely DELETE RETURNING cannot verify a custom query plugin');
        }
        const transformed = plugin.transformQuery({ node: query, queryId });
        if (!nodes.DeleteQueryNode.is(transformed)) throw new Error('Expected a Kysely DELETE query');
        if (stockNaming) columns = columns.map((name) => naming.snakeCase!(name));
        query = transformed;
      }

      const required = validateDelete(query, nodes);
      if (columns.some((name, index) => !isOrdinaryPostgresIdentifier(name)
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
      for (const plugin of plugins) {
        const inputs = result.rows;
        const current = { ...args, result };
        const transform = scopes.length && plugin.transformDeleteReturningResult;
        result = transform
          ? await transform.call(plugin, current, (projected, source) => {
            if (!inputs.includes(source)) throw new Error('Kysely DELETE result projection must associate a current input row');
            return projected;
          })
          : await plugin.transformResult(current);
      }
      return result;
    },
  }).execute();
}
