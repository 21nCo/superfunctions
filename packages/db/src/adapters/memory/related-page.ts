import { pageFromCandidates, pageKey, prepareRelatedPage } from '../../adapter/related-page.js';
import type { FindRelatedPageParams, RelatedPageIndex, RelatedPagePredicate, RelatedPageScope } from '../../adapter/related-page.js';
import { ConstraintViolationError } from '../../adapter/errors.js';
import type { AdapterContext, OrderBy } from '../../adapter/types.js';

type Row = Record<string, any>;
type Scalar = RelatedPagePredicate['value'];
type Work = { probes: number; comparisons: number; candidates: number };

function compare(a: Scalar | undefined, b: Scalar | undefined): number {
  if (a === b || a == null && b == null) return 0;
  if (a == null) return -1;
  if (b == null) return 1;
  return a < b ? -1 : 1;
}

function compareKeys(order: readonly OrderBy[], row: Row, tuple: readonly Scalar[]): number {
  for (let i = 0; i < tuple.length; i++) {
    const difference = compare(row[order[i].field], tuple[i]);
    if (difference) return order[i].direction === 'asc' ? difference : -difference;
  }
  return 0;
}

function bound(rows: readonly Row[], compareRow: (row: Row) => number, upper = false): number {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const difference = compareRow(rows[mid]);
    if (difference < 0 || upper && difference === 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function matches(row: Row, p: RelatedPagePredicate): boolean {
  const value = row[p.field];
  if (p.operator === 'eq') return p.value === null ? value == null : value === p.value;
  if (value == null) return false;
  const result = compare(value, p.value);
  switch (p.operator) {
    case 'gt': return result > 0;
    case 'gte': return result >= 0;
    case 'lt': return result < 0;
    case 'lte': return result <= 0;
  }
}

export function createMemoryRelatedPages(
  context: AdapterContext,
  observe?: (work: Readonly<Work>) => void,
) {
  const models = new Map<string, { index: RelatedPageIndex; rows: Row[] }[]>();
  for (const [model, table] of Object.entries(context.schema)) {
    if (!table.relatedPageIndexes?.length) continue;
    models.set(context.getModelName(model), table.relatedPageIndexes.map(index => ({
      index,
      rows: [],
    })));
  }

  function change(table: string, previous?: Row, next?: Row): void {
    const indexes = models.get(table);
    if (!indexes) return;
    for (const { index, rows } of indexes) {
      if (!next || !index.unique) continue;
      const tuple = index.fields.map(({ field }) => next[field]);
      // SQL unique indexes allow multiple entries with null components.
      if (tuple.some(value => value == null)) continue;
      const at = bound(rows, row => compareKeys(index.fields, row, tuple));
      const duplicate = rows[at];
      if (duplicate && duplicate !== previous && compareKeys(index.fields, duplicate, tuple) === 0) {
        throw new ConstraintViolationError('Duplicate findRelatedPage unique index key', table);
      }
    }
    for (const { rows, index: { fields: order } } of indexes) {
      if (previous) rows.splice(rows.indexOf(previous), 1);
      if (next) {
        const tuple = order.map(({ field }) => next[field]);
        rows.splice(bound(rows, row => compareKeys(order, row, tuple)), 0, next);
      }
    }
  }

  function rowsFor(model: string, index: RelatedPageIndex): Row[] {
    return models.get(context.getModelName(model))!.find(entry => entry.index === index)!.rows;
  }

  function read<T>(params: FindRelatedPageParams, namespace?: RelatedPageScope) {
    const plan = prepareRelatedPage(context.schema, params, namespace);
    const { scope, related } = plan;
    const storagePredicates = (model: string, predicates: readonly RelatedPagePredicate[]) =>
      predicates.map(p => typeof p.value === 'boolean' && context.schema[model].fields[p.field].booleanStorageType === 'integer'
        ? { ...p, value: Number(p.value) }
        : p);
    const primary = plan.primary.map(group => storagePredicates(plan.model, group));
    const rows = rowsFor(plan.model, plan.primaryIndex);
    const work: Work = { probes: 0, comparisons: 0, candidates: 0 };

    function seek(rows: Row[], order: readonly OrderBy[], tuple: readonly Scalar[], upper = false) {
      return bound(rows, (row) => {
        work.comparisons++;
        return compareKeys(order, row, tuple);
      }, upper);
    }

    function hasRelated(row: Row): boolean {
      if (!related || row[related.field] == null) return false;
      return related.groups.some(({ predicates, index }) => {
        work.probes++;
        const join: RelatedPagePredicate = { field: related.foreignField, operator: 'eq', value: row[related.field] };
        const filters = [join, ...storagePredicates(related.model, predicates), ...(scope ? [scope] : [])];
        const equals = new Map(filters.filter(p => p.operator === 'eq').map(p => [p.field, p.value]));
        const tuple: Scalar[] = index.fields.slice(0, equals.size).map(({ field }) => equals.get(field) ?? null);
        const lower = filters.filter(p => p.operator === 'gt' || p.operator === 'gte');
        // Pick the strongest lower bound. Every other condition is checked
        // on the first entry, so an upper bound never needs a forward scan.
        const start = lower.reduce<RelatedPagePredicate | undefined>((best, p) => {
          if (!best || compare(p.value, best.value) > 0 || p.value === best.value && p.operator === 'gt') return p;
          return best;
        }, undefined);
        if (start) tuple.push(start.value);
        const lookup = rowsFor(related.model, index);
        const found = lookup[seek(lookup, index.fields, tuple, start?.operator === 'gt')];
        // With only an upper bound, null sorts before every valid value.
        const candidate = found && !start && filters.some(p => p.operator === 'lt' || p.operator === 'lte')
          ? lookup[seek(lookup, index.fields, [...tuple, null], true)]
          : found;
        return candidate !== undefined && filters.every(p => matches(candidate, p));
      });
    }

    const prefix = scope ? [scope.value] : [];
    const start = seek(rows, plan.primaryIndex.fields, [...prefix, ...(plan.after ?? [])], plan.after !== undefined);
    function* candidates() {
      for (let i = start; i < rows.length; i++) {
        const row = rows[i];
        if (scope && !matches(row, scope)) break;
        work.candidates++;
        yield {
          row: () => ({ ...row } as T),
          key: () => pageKey(plan, row),
          eligible: () => primary.some(group => group.every(p => matches(row, p))) || hasRelated(row),
        };
      }
    }
    const page = pageFromCandidates(plan, candidates());
    observe?.(work);
    return page;
  }

  return {
    read,
    change,
    indexed: (table: string) => models.has(table),
    clear() {
      for (const indexes of models.values()) for (const index of indexes) index.rows.length = 0;
    },
  };
}
