import { describe, expect, it, vi } from 'vitest';
import {
  type Adapter,
  type AdapterContext,
  type FindManyParams,
  OperationNotSupportedError,
  WhereGroupLimitError,
  type WhereClause,
  type WhereGroup,
  type WhereNode,
  wrapWithRowLevelNamespace,
  wrapWithSchema,
} from '../index.js';
import { wrapDeleteManyReturning } from '../adapter/factory.js';
import { drizzleAdapter } from '../adapters/drizzle/index.js';
import { kyselyAdapter } from '../adapters/kysely/index.js';
import { memoryAdapter } from '../adapters/memory/index.js';
import { prismaAdapter } from '../adapters/prisma/index.js';

const model = 'items';
const eq = (field: string, value: unknown): WhereClause => ({ field, operator: 'eq', value });
const and = (...clauses: WhereNode[]): WhereGroup => ({ group: 'and', clauses });
const or = (...clauses: WhereNode[]): WhereGroup => ({ group: 'or', clauses });
const not = (...clauses: WhereNode[]): WhereGroup => ({ group: 'not', clauses });
const repeat = (length: number) => Array.from({ length }, () => eq('a', 1));
const nest = (depth: number): WhereNode => depth === 0 ? eq('a', 1) : and(nest(depth - 1));

const rows = [
  { id: 'r1', a: 1, b: 1, c: 0 },
  { id: 'r2', a: 1, b: 0, c: 1 },
  { id: 'r3', a: 1, b: 0, c: 0 },
  { id: 'r4', a: 0, b: 1, c: 1 },
];
const all = rows.map(({ id }) => id);

async function seeded(): Promise<Adapter> {
  const db = memoryAdapter();
  await db.createMany({ model, data: rows });
  return db;
}
async function ids(db: Adapter, where: WhereNode[], params: Partial<FindManyParams> = {}): Promise<string[]> {
  return (await db.findMany<{ id: string }>({ model, where, ...params })).map(({ id }) => id).sort();
}

describe('where groups on the memory adapter', () => {
  it.each<[string, WhereNode[], string[]]>([
    ['a AND (b OR c)', [eq('a', 1), or(eq('b', 1), eq('c', 1))], ['r1', 'r2']],
    ['NOT (b OR c)', [not(or(eq('b', 1), eq('c', 1)))], ['r3']],
    ['NOT (b AND c)', [not(eq('b', 1), eq('c', 1))], ['r1', 'r2', 'r3']],
    ['(a AND b) OR (b AND c)', [or(and(eq('a', 1), eq('b', 1)), and(eq('b', 1), eq('c', 1)))], ['r1', 'r4']],
    ['keyset (a > 0) OR (a = 0 AND id > r3)', [or({ field: 'a', operator: 'gt', value: 0 },
      and(eq('a', 0), { field: 'id', operator: 'gt', value: 'r3' }))], all],
    ['keyset (b > 0) OR (b = 0 AND id > r2)', [or({ field: 'b', operator: 'gt', value: 0 },
      and(eq('b', 0), { field: 'id', operator: 'gt', value: 'r2' }))], ['r1', 'r3', 'r4']],
    ['empty and', [and()], all],
    ['empty or', [or()], []],
    ['empty not', [not()], []],
    ['flat fold (a OR b) AND c', [eq('a', 1), { ...eq('b', 1), connector: 'OR' }, eq('c', 1)], ['r2', 'r4']],
    ['a group joins the preceding list with AND',
      [eq('a', 1), { ...eq('b', 1), connector: 'OR' }, or(eq('c', 1))], ['r2', 'r4']],
    ['a clause after a group keeps its connector', [and(eq('a', 1), eq('b', 1)), { ...eq('c', 1), connector: 'OR' }],
      ['r1', 'r2', 'r4']],
    ['connectors inside a group are ignored', [and(eq('a', 1), { ...eq('b', 1), connector: 'OR' })], ['r1']],
  ])('%s', async (_name, where, expected) => {
    const db = await seeded();
    expect(db.capabilities.operations.whereGroups).toBe(true);
    expect(await ids(db, where)).toEqual(expected);
    expect(await db.count({ model, where })).toBe(expected.length);
  });

  it('applies groups to updates, deletes and transactions', async () => {
    const db = await seeded();
    const where = [eq('a', 1), or(eq('b', 1), eq('c', 1))];
    expect(await db.updateMany({ model, where, data: { a: 2 } })).toBe(2);
    expect(await ids(db, [eq('a', 2)])).toEqual(['r1', 'r2']);
    await db.transaction((trx) => trx.delete({ model, where: [not(eq('a', 2), eq('a', 2)), eq('b', 1)] }));
    expect(await db.deleteMany({ model, where: [not(eq('a', 2))] })).toBe(1);
    expect(await ids(db, [])).toEqual(['r1', 'r2']);
  });

  it.each([['plain', (db: Adapter) => db], ['namespaced', (db: Adapter) => wrapWithRowLevelNamespace(db, { enabled: true })]])(
    'refuses an unfiltered tree for a single %s update or delete', async (_name, wrap) => {
      const db = wrap(memoryAdapter());
      const namespace = 'tenant-a';
      await db.create({ model, data: rows[0], namespace });
      for (const where of [[and()], [and(and())], [not(or())]]) {
        await expect(db.update({ model, where, data: { a: 9 }, namespace })).rejects.toThrow('non-empty where');
        await expect(db.delete({ model, where, namespace })).rejects.toThrow('non-empty where');
      }
      await db.delete({ model, where: [or()], namespace });
      expect(await db.findMany({ model, where: [], namespace })).toEqual([rows[0]]);
    });

  it('encodes and validates clauses inside groups', async () => {
    const schema = { [model]: { modelName: model, fields: {
      id: { type: 'string' as const }, at: { type: 'date' as const, dateStorageType: 'epoch-ms-integer' as const },
    } } };
    const at = new Date('2026-01-01T00:00:00.000Z');
    const base = memoryAdapter();
    for (const db of [wrapWithSchema(base, schema), memoryAdapter({ adapterSchema: schema })]) {
      await db.create({ model, data: { id: 'dated', at } });
      expect(await ids(db, [or(not(eq('at', at)), eq('at', at))])).toEqual(['dated']);
      expect(await ids(db, [not(eq('at', at))])).toEqual([]);
      const invalid: WhereClause = { field: 'id', operator: 'eq_exact', value: 1 };
      await expect(db.findMany({ model, where: [or(invalid)] })).rejects.toThrow('well-formed string');
    }
    expect(await base.findOne({ model, where: [] })).toEqual({ id: 'dated', at: at.getTime() });
  });
});

describe('where groups in the row-level namespace wrapper', () => {
  const shared = or(eq('a', 1), eq('b', 1), not(eq('id', 'none')));
  const tenants = ['tenant-a', 'tenant-b'];

  async function twoTenants() {
    const base = memoryAdapter();
    const db = wrapWithRowLevelNamespace(base, { enabled: true });
    for (const namespace of tenants) {
      await db.createMany({ model, data: rows.map((row) => ({ ...row, id: `${namespace}-${row.id}` })), namespace });
    }
    const stored = (namespace: string) => base.findMany({ model, where: [eq('__ns', namespace)] });
    return { base, db, stored };
  }

  it.each<[string, WhereNode[]]>([
    ['one or group', [shared]],
    ['a group after an OR clause', [eq('a', 1), { ...eq('b', 1), connector: 'OR' }, shared]],
    ['an OR clause after a group', [shared, { ...eq('a', 1), connector: 'OR' }]],
    ['a negated impossible clause', [not(eq('id', 'none'))]],
  ])('keeps every operation inside the namespace: %s', async (_name, where) => {
    const { base, db, stored } = await twoTenants();
    const other = await stored('tenant-b');
    const found = await Promise.all(tenants.map((namespace) => ids(db, where, { namespace })));
    for (const [index, namespace] of tenants.entries()) {
      expect(found[index].length).toBeGreaterThan(0);
      expect(found[index].every((id) => id.startsWith(namespace))).toBe(true);
      expect(await db.count({ model, where, namespace })).toBe(found[index].length);
    }
    const namespace = 'tenant-a';
    expect(await db.findOne({ model, where: [eq('id', 'tenant-b-r1'), ...where.slice(0, 1)], namespace })).toBeNull();
    expect((await db.update<{ id: string }>({ model, where, data: { c: 7 }, namespace })).id).toMatch(/^tenant-a/);
    await db.upsert({ model, where, create: { id: 'unused' }, update: { c: 7 }, namespace });
    expect(await db.updateMany({ model, where, data: { c: 8 }, namespace })).toBe(found[0].length);
    await db.delete({ model, where, namespace });
    await db.transaction((trx) => trx.deleteMany({ model, where, namespace }));
    expect(await stored('tenant-b')).toEqual(other);
    expect(await base.count({ model, where: [eq('__ns', namespace)] })).toBe(rows.length - found[0].length);
  });

  it('compares the namespace exactly when a group holds an exact text clause', async () => {
    const base = memoryAdapter();
    const findMany = vi.spyOn(base, 'findMany');
    const db = wrapWithRowLevelNamespace(base, { enabled: true });
    const group = or({ field: 'id', operator: 'eq_exact', value: 'x' });
    await db.findMany({ model, where: [group], namespace: 'tenant-a' });
    expect(findMany.mock.calls[0][0].where).toEqual([group, { field: '__ns', operator: 'eq_exact', value: 'tenant-a' }]);
    await expect(db.upsert({ model, where: [group], create: { id: 'x' }, update: {}, namespace: 'tenant-a' }))
      .rejects.toBeInstanceOf(OperationNotSupportedError);
  });

  it('skips holes in a flat list, which an adapter alone rejects', async () => {
    const { base, db } = await twoTenants();
    const where: WhereNode[] = [];
    where[1] = eq('a', 1);
    expect(await db.count({ model, where, namespace: 'tenant-a' })).toBe(3);
    await expect(db.count({ model, where: [{ group: 'and', clauses: where }], namespace: 'tenant-a' }))
      .rejects.toThrow(TypeError);
    const deleteMany = vi.fn();
    const prisma = prismaAdapter({ provider: 'postgresql', prisma: { items: { deleteMany } }, modelMap: { items: 'items' } });
    for (const adapter of [base, prisma]) {
      for (const sparse of [where, new Array<WhereNode>(1)]) {
        await expect(adapter.delete({ model, where: sparse })).rejects.toThrow(TypeError);
        await expect(adapter.deleteMany({ model, where: sparse })).rejects.toThrow(TypeError);
      }
    }
    expect(deleteMany).not.toHaveBeenCalled();
    expect(await base.count({ model })).toBe(rows.length * 2);
  });

  it('rejects a namespace column inside a group', async () => {
    const { base, db } = await twoTenants();
    for (const group of [and, or, not]) {
      const where = [or(group(eq('__ns', 'tenant-b')))];
      await expect(db.findMany({ model, where, namespace: 'tenant-a' })).rejects.toThrow(TypeError);
      await expect(db.deleteMany({ model, where, namespace: 'tenant-a' })).rejects.toThrow(TypeError);
      await expect(db.update({ model, where, data: { a: 5 }, namespace: 'tenant-a' })).rejects.toThrow(TypeError);
    }
    expect(await base.count({ model })).toBe(rows.length * 2);
  });

  it('never hands a group to an adapter that does not claim support', async () => {
    const base = memoryAdapter();
    const deleteMany = vi.fn();
    const custom = { ...base, id: 'custom', deleteMany,
      capabilities: { ...base.capabilities, operations: { ...base.capabilities.operations, whereGroups: undefined } } } as Adapter;
    for (const db of [wrapWithRowLevelNamespace(custom, { enabled: true }), wrapWithSchema(custom, {})]) {
      await expect(db.deleteMany({ model, where: [shared], namespace: 'tenant-a' }))
        .rejects.toBeInstanceOf(OperationNotSupportedError);
    }
    expect(deleteMany).not.toHaveBeenCalled();
  });
});

describe('where group limits', () => {
  it('accepts 8 levels and 256 clauses, also under a namespace', async () => {
    const base = await seeded();
    const db = wrapWithSchema(wrapWithRowLevelNamespace(base, { enabled: true }), {});
    for (const where of [[nest(8)], [or(...repeat(256))], [...repeat(100), or(...repeat(156))]]) {
      expect(await base.count({ model, where })).toBe(3);
      expect(await db.count({ model, where, namespace: 'tenant-a' })).toBe(0);
    }
    expect(await base.count({ model, where: repeat(300) })).toBe(3);
  });

  it('keeps the namespace outside the limit when a codec encodes the namespace column', async () => {
    const schema = { [model]: { modelName: model, fields: { __ns: { type: 'json' as const, jsonStorageType: 'json-text' as const } } } };
    const db = wrapWithRowLevelNamespace(wrapWithSchema(memoryAdapter(), schema), { enabled: true });
    await db.create({ model, data: { id: 'r1', a: 1 }, namespace: 'tenant-a' });
    expect(await db.count({ model, where: [or(...repeat(256))], namespace: 'tenant-a' })).toBe(1);
    expect(await db.count({ model, where: [or(...repeat(256))], namespace: 'tenant-b' })).toBe(0);
  });

  it('treats a flat clause with an unrelated group property as a clause', async () => {
    const clause = { ...eq('a', 1), group: 'ui-filter' };
    expect(await (await seeded()).count({ model, where: [clause as WhereClause] })).toBe(3);
  });

  it.each<[string, () => WhereNode[], object]>([
    ['depth 9', () => [nest(9)], { limit: 'depth', maximum: 8 }],
    ['257 clauses', () => [or(...repeat(257))], { limit: 'clauses', maximum: 256 }],
    ['257 clauses across the statement', () => [...repeat(100), or(...repeat(157))], { limit: 'clauses' }],
    ['257 empty groups', () => Array.from({ length: 257 }, () => and()), { limit: 'clauses' }],
    ['a cycle', () => { const group = and(); group.clauses.push(group); return [group]; }, { limit: 'depth' }],
  ])('throws before any read or write: %s', async (_name, build, expected) => {
    const base = await seeded();
    const where = build();
    for (const db of [base, wrapWithRowLevelNamespace(base, { enabled: true }), wrapWithSchema(base, {})]) {
      const params = { model, where, namespace: 'tenant-a' };
      for (const run of [
        () => db.findOne(params), () => db.findMany(params), () => db.count(params), () => db.delete(params),
        () => db.deleteMany(params), () => db.update({ ...params, data: { a: 5 } }),
        () => db.updateMany({ ...params, data: { a: 5 } }), () => db.upsert({ ...params, create: { id: 'new' }, update: {} }),
      ]) {
        const error = await run().then(() => undefined, (reason: unknown) => reason);
        expect(error).toBeInstanceOf(WhereGroupLimitError);
        expect(error).toMatchObject(expected);
      }
    }
    expect(await base.findMany({ model, where: [] })).toEqual(rows);
  });

  it('rejects malformed groups', async () => {
    const db = await seeded();
    for (const malformed of [{ group: 'xor', clauses: [] }, { group: 'and' }]) {
      await expect(db.deleteMany({ model, where: [malformed as unknown as WhereGroup] })).rejects.toThrow(TypeError);
    }
    expect(await db.count({ model })).toBe(rows.length);
  });
});

describe('adapters without where group support', () => {
  it('deleteManyReturning rejects groups before checking their contents', async () => {
    const execute = vi.fn();
    const remove = wrapDeleteManyReturning({ schema: {}, log: { debug: () => {} } } as unknown as AdapterContext, execute);
    for (const group of [or(...repeat(257)), or({ field: 'a', operator: 'in', value: [] })]) {
      await expect(remove({ model, where: [group] })).rejects.toBeInstanceOf(OperationNotSupportedError);
    }
    expect(execute).not.toHaveBeenCalled();
  });

  const connection = new Proxy({}, { get: () => { throw new Error('The adapter used its connection'); } });

  it.each<[string, Adapter]>([
    ['prisma', prismaAdapter({ provider: 'postgresql', prisma: { items: connection }, modelMap: { items: 'items' } })],
    ['kysely', kyselyAdapter({ db: { selectFrom: () => connection, updateTable: () => ({ set: () => connection }),
      deleteFrom: () => connection } as never, dialect: 'postgres', schema: { items: 'items' } })],
    ['drizzle', drizzleAdapter({ db: { _: { fullSchema: { items: {} } } }, dialect: 'postgres' })],
  ])('%s rejects groups in every operation', async (id, db) => {
    expect(db.capabilities.operations.whereGroups).toBeFalsy();
    const params = { model, where: [eq('a', 1), or(eq('b', 1))] };
    for (const run of [
      () => db.findOne(params), () => db.findMany(params), () => db.count(params), () => db.delete(params),
      () => db.deleteMany(params), () => db.update({ ...params, data: { a: 5 } }),
      () => db.updateMany({ ...params, data: { a: 5 } }), () => db.upsert({ ...params, create: { id: 'new' }, update: {} }),
    ]) {
      await expect(run()).rejects.toMatchObject({ name: 'OperationNotSupportedError', message: expect.stringContaining(id) });
    }
  });
});
