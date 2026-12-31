import type { Adapter, WhereClause } from '@superfunctions/db';

const fold = (value: unknown) => String(value).normalize('NFD').replace(/\p{M}/gu, '').trimEnd().toLowerCase();

/**
 * A database whose text comparison ignores case, accents and trailing spaces in these fields. An
 * `eq` finds every stored spelling; rows come back as stored. `create` compares exactly, so a second
 * spelling that BillFn writes stays visible instead of being refused by a unique index.
 */
export function looseStore(base: Adapter, fields = ['id', 'billingAccountId']): Adapter {
  const loosely = <P extends { model: string; namespace?: string; where?: WhereClause[] }, R>(call: (params: P) => Promise<R>) =>
    async (params: P) => {
      if (!params.where?.some(({ field }) => fields.includes(field))) return call(params);
      const rows = await base.findMany<Record<string, unknown>>({ model: params.model, where: [], namespace: params.namespace });
      const where = params.where.map((clause) => {
        const { field, operator, value } = clause;
        if (!fields.includes(field) || operator !== 'eq') return clause;
        return { field, operator: 'in' as const, value: rows.map((row) => row[field]).filter((stored) => fold(stored) === fold(value)) };
      });
      return call({ ...params, where });
    };
  return {
    ...base,
    findOne: loosely(base.findOne.bind(base)),
    findMany: loosely(base.findMany.bind(base)),
    update: loosely(base.update.bind(base)),
    updateMany: loosely(base.updateMany.bind(base)),
    transaction: ((run: Parameters<Adapter['transaction']>[0]) =>
      base.transaction((tx) => run(looseStore(tx as unknown as Adapter, fields)))) as Adapter['transaction']
  } as Adapter;
}
