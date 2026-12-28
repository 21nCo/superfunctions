import assert from 'node:assert/strict';
import test from 'node:test';

import { failure, migrateToVersion } from '../src/migrations';
import type { DesignResult } from '../src/types';

interface TestDocument {
  formatVersion: number;
  log: string[];
}

function testVersions(breakAt?: 'throw' | 'validation' | 'version') {
  const events: string[] = [];
  const validate = (version: number, last?: string) => (input: unknown): DesignResult<TestDocument> => {
    events.push(`validate ${version}`);
    const document = input as TestDocument;
    if (document.formatVersion !== version || !Array.isArray(document.log) || (last && document.log.at(-1) !== last)) {
      return failure('/log', 'Unexpected migration data.');
    }
    return { ok: true, design: document };
  };
  const upgrade = (from: number, label: string) => (input: unknown): TestDocument => {
    events.push(`upgrade ${from}`);
    const document = input as TestDocument;
    document.log.push(label);
    if (from === 3 && breakAt === 'throw') throw new Error('test migration error');
    document.formatVersion = from === 3 && breakAt === 'version' ? 5 : from + 1;
    return document;
  };
  const versions = new Map([
    [2, { validate: validate(2), upgrade: upgrade(2, breakAt === 'validation' ? 'wrong' : 'first') }],
    [3, { validate: validate(3, 'first'), upgrade: upgrade(3, 'second') }],
    [4, { validate: validate(4, 'second') }],
  ]);
  return { events, versions };
}

test('migrations run in order and validate the source and every result', () => {
  const input = { formatVersion: 2, log: ['original'] };
  const { events, versions } = testVersions();
  assert.deepEqual(migrateToVersion(input, 4, versions), {
    ok: true, design: { formatVersion: 4, log: ['original', 'first', 'second'] },
  });
  assert.deepEqual(events, ['validate 2', 'upgrade 2', 'validate 3', 'upgrade 3', 'validate 4']);
  assert.deepEqual(input, { formatVersion: 2, log: ['original'] });
});

const failures = [
  { kind: 'validation', path: '/log', event: 'validate 3' },
  { kind: 'throw', path: '', event: 'upgrade 3' },
  { kind: 'version', path: '/formatVersion', event: 'upgrade 3' },
] as const;

for (const { kind, path, event } of failures) {
  test(`a ${kind} migration failure leaves the caller's document intact`, () => {
    const input = { formatVersion: 2, log: ['original'] };
    const { events, versions } = testVersions(kind);
    const result = migrateToVersion(input, 4, versions);
    assert.equal(result.ok, false);
    assert.equal(result.diagnostics[0].path, path);
    assert.equal(events.at(-1), event);
    assert.deepEqual(input, { formatVersion: 2, log: ['original'] });
  });
}
