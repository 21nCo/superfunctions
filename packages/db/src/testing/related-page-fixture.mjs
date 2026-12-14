import assert from 'node:assert/strict';

const asc = field => ({ field, direction: 'asc' });
export const orderBy = [{ field: 'revision', direction: 'desc' }, asc('sortKey')];
const text = { type: 'string' };
export const schema = {
  records: {
    modelName: 'records',
    fields: {
      id: { ...text, required: true },
      scopeId: { ...text, required: true },
      revision: { type: 'number', required: true },
      sortKey: { ...text, required: true },
      lookupKey: text,
      audience: text,
    },
    relatedPageIndexes: [{ fields: [asc('scopeId'), ...orderBy], unique: true }],
  },
  permissions: {
    modelName: 'permissions',
    fields: {
      id: { ...text, required: true },
      scopeId: { ...text, required: true },
      target: { ...text, references: { model: 'records', field: 'lookupKey' } },
      agent: text,
      visible: { type: 'boolean' },
      untilAt: { type: 'number' },
    },
    relatedPageIndexes: [{ fields: ['scopeId', 'target', 'agent', 'visible', 'untilAt'].map(asc), unique: true }],
  },
};

const eq = (field, value) => ({ field, operator: 'eq', value });
export const scope = {
  enabled: true, columnName: 'scopeId',
};
export const request = {
  model: 'records',
  namespace: 'test-scope',
  orderBy,
  limit: 20,
  primary: [[eq('audience', 'visible')]],
  related: {
    model: 'permissions',
    field: 'lookupKey',
    foreignField: 'target',
    where: [
      [eq('agent', 'test-reader'), eq('visible', true), eq('untilAt', null)],
      [eq('agent', 'test-reader'), eq('visible', true), { field: 'untilAt', operator: 'gt', value: 10 }],
    ],
  },
};

function record(id, revision, audience = 'hidden', lookupKey = id, scopeId = request.namespace, sortKey = id) {
  return { id, scopeId, revision, sortKey, lookupKey, audience };
}

function grant(id, target, untilAt = null, agent = 'test-reader', scopeId = request.namespace, visible = true) {
  return { id, scopeId, target, agent, visible, untilAt };
}

export function fixture(extra = 0) {
  const records = [
    record('z', 7, 'visible'),
    record('A', 7),
    record('a', 7, 'visible'),
    record('B', 7, 'visible', null),
    record('deleted', 8),
    record('expired', 8),
    record('no-link', 8, 'hidden', null),
    { ...record('missing-link', 8), lookupKey: undefined },
    record('wrong-permission-scope', 8),
    record('wrong-record-scope', 1000, 'visible', 'a', 'another-scope'),
    record('no-grant', 8),
    record('wrong-case-grant-scope', 8),
    record('wrong-case-record-scope', 1000, 'visible', 'a', 'TEST-SCOPE'),
    record('last', 6),
  ];
  const permissions = [
    grant('g1', 'A'),
    grant('g2', 'A', 11),
    grant('g3', 'a'),
    grant('g4', 'expired', 10),
    grant('g5', null),
    grant('g6', 'wrong-permission-scope', null, 'test-reader', 'another-scope'),
    grant('g7', 'last'),
    grant('g8', 'no-grant', null, 'test-reader', request.namespace, false),
    grant('g9', 'wrong-case-grant-scope', null, 'test-reader', 'TEST-SCOPE'),
  ];
  for (let i = 0; i < 100; i++) {
    const id = `tied-${String(i).padStart(3, '0')}`;
    records.push(record(id, 7, i % 2 === 0 ? 'visible' : 'hidden'));
    permissions.push(grant(`grant-${id}`, id));
  }
  for (let i = 0; i < extra; i++) {
    records.push(record(`unrelated-${i}`, 5));
    permissions.push(grant(`matching-${i}`, 'A'));
    permissions.push(grant(`nonmatching-${i}`, 'no-grant', null, 'different-reader'));
  }
  if (extra) {
    records.push(record('tail', 4));
    permissions.push(grant('tail-grant', 'tail'));
  }
  return { records, permissions };
}

const compareText = (a, b) => a < b ? -1 : a > b ? 1 : 0;
export const compareKeys = ([revisionA, idA], [revisionB, idB]) => revisionB - revisionA || compareText(idA, idB);
export const key = row => [row.revision, row.sortKey];

export function reference(records, permissions, after) {
  const granted = new Set(permissions.filter(
    p => p.scopeId === request.namespace && p.agent === 'test-reader' && p.visible && (p.untilAt == null || p.untilAt > 10),
  ).map(p => p.target));
  return records.filter(row => row.scopeId === request.namespace
    && (row.audience === 'visible' || row.lookupKey != null && granted.has(row.lookupKey))
    && (!after || compareKeys(key(row), after) > 0),
  ).sort((a, b) => compareKeys(key(a), key(b)));
}

export async function verifyRelatedPages(adapter, data, checkWork = () => {}, limits = [1, 20, 100]) {
  const expected = reference(data.records, data.permissions).map(row => row.id);
  for (const limit of limits) {
    let after;
    const ids = [];
    do {
      const page = await adapter.findRelatedPage({ ...request, limit, after });
      checkWork(limit);
      assert.ok(page.rows.length <= limit);
      assert.deepEqual(page.rows.map(row => row.id), expected.slice(ids.length, ids.length + page.rows.length));
      assert.ok(page.rows.every(row => !Object.hasOwn(row, 'scopeId')));
      ids.push(...page.rows.map(row => row.id));
      if (page.next && after) assert.ok(compareKeys(page.next, after) > 0, 'continuation must strictly advance');
      after = page.next;
    } while (after);
    assert.deepEqual(ids, expected);
  }
  const anyRelated = await adapter.findRelatedPage({
    ...request, primary: undefined, related: { ...request.related, where: undefined },
  });
  checkWork(request.limit);
  assert.equal(anyRelated.rows[0].id, 'expired');
  const upperBound = await adapter.findRelatedPage({
    ...request,
    primary: undefined,
    related: { ...request.related, where: [[eq('agent', 'test-reader'), eq('visible', true),
      { field: 'untilAt', operator: 'lt', value: 11 }]] },
  });
  checkWork(request.limit);
  assert.deepEqual(upperBound.rows.map(row => row.id), ['expired']);
  const empty = await adapter.findRelatedPage({ ...request, after: [0, 'past-end'] });
  assert.deepEqual(empty, { rows: [] });
}

export const malformedPageError = /^(?:findRelatedPage: |findRelatedPage would exceed |Operation 'findRelatedPage without |Row-level namespace is enabled but no namespace was provided)/;

export const malformed = [
  { limit: 0 },
  { limit: 101 },
  { limit: 0.5 },
  { after: [7] },
  { after: [7, null] },
  { after: [Infinity, 'a'] },
  { orderBy: [asc('sortKey'), asc('sortKey')] },
  { orderBy: [asc('audience')] },
  { primary: [[eq('records.audience', 'visible')]] },
  { related: { ...request.related, foreignField: 'agent' } },
  { related: { ...request.related, where: [[{ field: 'untilAt', operator: 'gt', value: 10 }]] } },
  { namespace: undefined },
  {
    primary: Array.from({ length: 8 }, () => Array.from({ length: 8 }, () => eq('audience', 'visible'))),
    related: {
      ...request.related,
      where: Array.from({ length: 8 }, () => [
        ...Array.from({ length: 6 }, () => eq('agent', 'test-reader')),
        eq('visible', true), eq('untilAt', 11),
      ]),
    },
  },
];
