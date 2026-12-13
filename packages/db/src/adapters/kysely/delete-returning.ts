import type { DeleteQueryBuilder, DeleteQueryNode, Kysely, KyselyPlugin, OperationNode, ValueNode } from 'kysely';
import type { DeleteReturningScope } from '../../adapter/delete-returning-scope.js';
import { exactTextSql } from '../exact-text-sql.js';

const exactTextFragments = exactTextSql((strings) => strings, 'postgres', undefined, '');

type Row = Record<string, unknown>;
type ResultArgs = Parameters<KyselyPlugin['transformResult']>[0];

/** Optional hooks for custom plugins on namespace-wrapped Kysely deletes. */
export interface KyselyDeleteReturningNamespacePlugin extends KyselyPlugin {
  mapDeleteReturningNamespaceColumn?(name: string): string;
  resolveDeleteReturningNamespaceColumn?(name: string, query: DeleteQueryNode): string | undefined;
  transformDeleteReturningResult?(
    args: ResultArgs,
    /** Associate a projected row with its input before returning it. */
    associate: (projected: Row, source: Row) => Row,
  ): ReturnType<KyselyPlugin['transformResult']>;
}

type NamespacePlugin = KyselyDeleteReturningNamespacePlugin & {
  camelCase?(name: string): string;
  snakeCase?(name: string): string;
  mapRow?(row: Row): Row;
};

// The Kysely ESM and CommonJS builds share method bodies.
function sameMethod(method: Function | undefined, stock: Function | undefined): boolean {
  return !!method && !!stock && (method === stock
    || Function.prototype.toString.call(method) === Function.prototype.toString.call(stock));
}

function resolveColumns(
  source: DeleteQueryNode,
  query: DeleteQueryNode,
  scopes: readonly DeleteReturningScope[],
  plugins: readonly NamespacePlugin[],
  { AndNode, OrNode, ParensNode, BinaryOperationNode, OperatorNode, ReferenceNode, ColumnNode, ValueNode,
    TableNode, AliasNode, IdentifierNode, CamelCasePlugin, ParseJSONResultsPlugin, CastNode,
    WithSchemaPlugin, RawNode, PrimitiveValueListNode, ValueListNode, DataTypeNode, isColumnDataType,
    isComparisonOperator }: typeof import('kysely'),
) {
  const unwrap = (node: OperationNode): OperationNode => ParensNode.is(node) ? unwrap(node.node) : node;
  function predicates(statement: DeleteQueryNode, required: boolean) {
    const leaves: { column: string; value?: ValueNode; hasCast: boolean; exact: boolean }[] = [];
    if (!required || !statement.where) return leaves;

    function column(node: OperationNode): string | undefined {
      if (!ReferenceNode.is(node) || !ColumnNode.is(node.column)) return undefined;
      const qualifier = node.table?.table;
      if (qualifier && !statement.from.froms.some((target) => AliasNode.is(target)
        ? !qualifier.schema && IdentifierNode.is(target.alias) && target.alias.name === qualifier.identifier.name
        : TableNode.is(target) && target.table.identifier.name === qualifier.identifier.name
          && (!qualifier.schema || target.table.schema?.name === qualifier.schema.name))) return undefined;
      return node.column.column.name;
    }

    function isBoundValue(node: OperationNode): node is ValueNode {
      return ValueNode.is(node) && !node.immediate;
    }

    function safeOperand(node: OperationNode): boolean {
      node = unwrap(node);
      if (ValueNode.is(node) || PrimitiveValueListNode.is(node) || column(node) !== undefined) return true;
      if (ValueListNode.is(node)) return node.values.every(isBoundValue);
      return CastNode.is(node) && DataTypeNode.is(node.dataType) && isColumnDataType(node.dataType.dataType)
        && safeOperand(node.expression);
    }

    function exactText(node: OperationNode) {
      if (!RawNode.is(node) || node.sqlFragments.length !== exactTextFragments.length
        || !exactTextFragments.every((fragment, index) => fragment === node.sqlFragments[index])
        || node.parameters.length !== 3) return undefined;
      const [typeRef, textRef, value] = node.parameters;
      const name = column(typeRef);
      if (name === undefined || column(textRef) !== name || !isBoundValue(value)
        || typeof value.value !== 'string' || !/^(?:[0-9a-f]{2})*$/.test(value.value)) return undefined;
      return { column: name, value, hasCast: false, exact: true };
    }

    function visit(node: OperationNode, conjunctive: boolean, grouped = false): boolean {
      if (ParensNode.is(node)) return visit(node.node, conjunctive, true);
      if (AndNode.is(node)) return visit(node.left, conjunctive) && visit(node.right, conjunctive);
      // Kysely emits AND and OR without inserting parentheses around either operand.
      if (OrNode.is(node)) return grouped && visit(node.left, false, true) && visit(node.right, false, true);
      const exact = exactText(node);
      if (exact) {
        if (conjunctive) leaves.push(exact);
        return true;
      }
      if (!BinaryOperationNode.is(node) || !OperatorNode.is(node.operator)
        || !isComparisonOperator(node.operator.operator)) return false;
      const [left, right] = [node.leftOperand, node.rightOperand].map(unwrap);
      if (!safeOperand(left) || !safeOperand(right)) return false;
      if (!conjunctive || !['=', 'is not distinct from'].includes(node.operator.operator)) return true;
      const uncast = (operand: OperationNode): OperationNode =>
        CastNode.is(operand) ? uncast(unwrap(operand.expression)) : operand;
      const leftColumn = column(uncast(left));
      const name = leftColumn ?? column(uncast(right));
      const operand = leftColumn === undefined ? left : right;
      const hasCast = CastNode.is(left) || CastNode.is(right);
      const value = !hasCast && isBoundValue(operand) ? operand : undefined;
      if (name !== undefined) leaves.push({ column: name, value, hasCast, exact: false });
      return true;
    }

    if (!visit(statement.where.where, true)) {
      throw new Error('Kysely DELETE cannot verify the required namespace predicate structure');
    }
    return leaves;
  }

  const required = scopes.some((scope) => scope.hasPredicate);
  const original = predicates(source, required);
  const actual = predicates(query, required);
  const isNaming = (plugin: NamespacePlugin) => sameMethod(plugin.transformQuery, CamelCasePlugin.prototype.transformQuery);
  return new Set(scopes.map(({ columnName, hasPredicate }) => {
    const name = columnName.split('.').at(-1)!.trim();
    const declarations = new Set(plugins.map((plugin) => plugin.resolveDeleteReturningNamespaceColumn?.(name, query)).filter(Boolean));
    if (declarations.size > 1) throw new Error('Kysely DELETE plugins disagree on the physical namespace column');
    const [resolved] = declarations;
    const mapped = resolved ?? plugins.reduce((column, plugin) => isNaming(plugin) ? plugin.snakeCase!(column) : column, name);
    if (!hasPredicate) {
      if (resolved === undefined && plugins.some((plugin) => !isNaming(plugin)
        && ![ParseJSONResultsPlugin, WithSchemaPlugin].some((builtIn) => sameMethod(plugin.transformQuery, builtIn.prototype.transformQuery)))) {
        throw new Error('Kysely optional DELETE scope requires an explicit physical namespace column for custom query plugins');
      }
      return mapped;
    }
    const before = original.filter((leaf) => leaf.column === name).at(-1);
    // An explicit cast can select a different PostgreSQL equality operator.
    if (actual.some((leaf) => leaf.column === mapped && leaf.hasCast)) {
      throw new Error('Kysely DELETE cannot verify a cast in a namespace comparison');
    }
    const sameValue = (leaf: typeof actual[number]) =>
      before?.value && leaf.value && leaf.exact === before.exact && Object.is(leaf.value.value, before.value.value);
    const matches = actual.filter((leaf) => leaf.column === mapped && sameValue(leaf));
    const ambiguous = resolved === undefined && (original.some((leaf) => leaf.column !== name && sameValue(leaf))
      || actual.some((leaf) => leaf.column !== mapped && sameValue(leaf)));
    if (!matches.length || (ambiguous && !matches.some((leaf) => leaf.value === before?.value))) {
      throw new Error('Kysely query plugin changed a required DELETE namespace predicate');
    }
    return mapped;
  }));
}

function namespaceAliases(
  query: DeleteQueryNode,
  columns: ReadonlySet<string>,
  { AliasNode, ColumnNode, IdentifierNode, ReferenceNode, SelectAllNode, TableNode }: typeof import('kysely'),
): ReadonlySet<string> {
  const aliases = new Set<string>();
  const targets = query.from.froms.map((target) => {
    if (TableNode.is(target)) return target.table.identifier.name;
    if (AliasNode.is(target) && TableNode.is(target.node) && IdentifierNode.is(target.alias)) return target.alias.name;
    throw new Error('Kysely DELETE cannot verify the namespace safety of the RETURNING target');
  });
  for (const { selection } of query.returning?.selections ?? []) {
    const alias = AliasNode.is(selection) ? selection.alias : undefined;
    const expression = AliasNode.is(selection) ? selection.node : selection;
    const column = ReferenceNode.is(expression) ? expression.column : expression;
    if (!alias && SelectAllNode.is(column)) continue;
    // An unqualified table name in a projection can return a composite row.
    if (!ColumnNode.is(column) || (alias && !IdentifierNode.is(alias))
      || ((!ReferenceNode.is(expression) || !expression.table) && targets.includes(column.column.name))) {
      throw new Error('Kysely DELETE cannot verify the namespace safety of the RETURNING projection');
    }
    if (alias && IdentifierNode.is(alias) && columns.has(column.column.name)) aliases.add(alias.name);
  }
  return aliases;
}

async function transformRows(
  initial: ResultArgs, plugins: readonly NamespacePlugin[], columns: ReadonlySet<string>,
  aliases: ReadonlySet<string>,
  { CamelCasePlugin, ParseJSONResultsPlugin }: typeof import('kysely'),
): Promise<Row[]> {
  const views = new WeakMap<Row, { row: Row; values: Map<PropertyKey, unknown> }>();
  const fields = (row: Row) => [...(views.get(row)?.values ?? [])] as [string, unknown][];
  function view(row: Row, entries: readonly (readonly [string, unknown])[]): Row {
    row = views.get(row)?.row ?? row;
    const values = new Map<PropertyKey, unknown>(entries.filter(([key]) => !Object.hasOwn(row, key)));
    if (!values.size) return row;
    const proxy = new Proxy(row, {
      get(target, key, receiver) {
        return values.has(key) && !Object.hasOwn(target, key) ? values.get(key) : Reflect.get(target, key, receiver);
      },
      defineProperty(target, key, descriptor) {
        if (values.has(key) && descriptor.enumerable === undefined) descriptor.enumerable = true;
        const written = Reflect.defineProperty(target, key, descriptor);
        if (written) values.delete(key);
        return written;
      },
    });
    views.set(proxy, { row, values });
    return proxy;
  }

  function hideColumns(row: Row) {
    const visible = { ...row };
    for (const alias of aliases) delete visible[alias];
    const values = [...columns].filter((key) => Object.hasOwn(row, key)).map((key) => {
      delete visible[key];
      return [key, row[key]] as const;
    });
    return view(visible, values);
  }
  let result = { ...initial.result, rows: initial.result.rows.map(hideColumns) };
  const camel = CamelCasePlugin.prototype as unknown as NamespacePlugin;
  for (const plugin of plugins) {
    const inputs = result.rows;
    const custom = plugin.transformDeleteReturningResult;
    const camelResult = sameMethod(plugin.transformResult, camel.transformResult);
    const parse = sameMethod(plugin.transformResult, ParseJSONResultsPlugin.prototype.transformResult);
    const remap = plugin.mapDeleteReturningNamespaceColumn ?? (camelResult ? plugin.camelCase : undefined);
    if (!custom && (parse || (camelResult && sameMethod(plugin.mapRow, camel.mapRow)))) {
      // Built-ins transform each row in place or by index. Separate private
      // fields before transformation so a mapped public key cannot be lost.
      const rows = [...inputs, ...inputs.flatMap((row) => fields(row).map(([key, value]) => ({ [key]: value })))];
      const transformed = await plugin.transformResult({ ...initial, result: { ...result, rows } });
      let privateIndex = inputs.length;
      result = { ...transformed, rows: transformed.rows.slice(0, inputs.length)
        .map((row, index) => view(row, fields(inputs[index]).map(([key]) => [
          remap?.call(plugin, key) ?? key, transformed.rows[privateIndex++][camelResult ? plugin.camelCase!(key) : key],
        ]))) };
      continue;
    }

    const scopes = new Map(inputs.map((row) =>
      [row, fields(row).map(([key, value]) => [remap?.call(plugin, key) ?? key, value] as const)]));
    const args = { ...initial, result };
    result = custom
      ? await custom.call(plugin, args, (projected, source) => {
        if (!scopes.has(source)) throw new Error('Kysely DELETE result projection must associate a current input row');
        return view(projected, scopes.get(source)!);
      })
      : await plugin.transformResult(args);
    if (remap) result = { ...result, rows: result.rows.map((row) => scopes.has(row) ? view(row, scopes.get(row)!) : row) };
  }
  return result.rows.map((row) => views.get(row)?.row ?? row);
}

export async function executeScopedDeleteReturning(
  db: Kysely<any>,
  returning: DeleteQueryBuilder<any, any, Row>,
  scopes: readonly DeleteReturningScope[],
): Promise<Row[]> {
  const nodes = await import('kysely');
  const executor = db.getExecutor();
  let columns: ReadonlySet<string>;
  let aliases: ReadonlySet<string>;
  return returning.withPlugin({
    transformQuery({ node, queryId }) {
      if (!nodes.DeleteQueryNode.is(node)) throw new Error('Expected a Kysely DELETE query');
      const query = executor.transformQuery(node, queryId);
      columns = resolveColumns(node, query, scopes, executor.plugins, nodes);
      aliases = namespaceAliases(query, columns, nodes);
      return query;
    },
    async transformResult(args) {
      return { ...args.result, rows: await transformRows(args, executor.plugins, columns, aliases, nodes) };
    },
  }).execute();
}
