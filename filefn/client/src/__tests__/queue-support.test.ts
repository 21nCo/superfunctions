import { describe, expect, it } from 'vitest';
import {
  absentAt,
  decodeJournal,
  decodePartitionMeta,
  isBefore,
  isPlainEnvelope,
  isPublicationCheck,
  JOURNAL_VERSION,
  normalizeOfflineQueuePartition,
  NOT_JSON,
  partitionIdentity,
  positionOf,
  publicationResult,
  snapshot,
  verificationOutcome,
  type JournalRecord,
} from '../offline/queue-support.js';

const partition = { serviceId: 'test-file-service', principal: { kind: 'user', principalId: 'alice', tenantId: 'red' } } as const;
const partitionId = 'test-partition';
const identity = partitionIdentity(partition);
const timestamp = '2026-01-01T00:00:00.000Z';

const journal = {
  journalVersion: JOURNAL_VERSION,
  binding: { ...partition, partitionId },
  entryId: 'test-entry', revision: 4, createdAt: timestamp, updatedAt: timestamp,
  current: {
    generation: 7, operationId: 'test-operation', dataFile: 'g7.bin', fileId: 'test-file', policy: 'default',
    fileName: 'test.txt', mimeType: 'text/plain', size: 3, attempts: 0, phase: 'staged',
    localSource: {
      mode: 'local-object-url', opfsDataFile: 'g7.bin', kind: 'binary', previewBehavior: 'download-only',
      fileName: 'test.txt', mimeType: 'text/plain', size: 3,
    },
    replay: { idempotencyKey: 'test-replay-key', retiredKeys: [] },
    requires: { verify: false, publish: true },
  },
  holds: [{ holdId: 'test-hold', generation: 7, operationId: 'test-operation', admission: true }],
} satisfies JournalRecord;

const publishedJournal: JournalRecord = {
  ...journal,
  current: {
    ...journal.current,
    phase: 'published',
    upload: { fileId: journal.current.fileId, versionId: 'test-version' },
    verification: { verified: true, byHook: true },
    publication: {},
  },
};

function journalAt(generation: number): JournalRecord {
  const operationId = `test-operation-${generation}`;
  const dataFile = `g${generation}.bin`;
  return {
    ...publishedJournal,
    entryId: `test-entry-${generation}`,
    current: {
      ...publishedJournal.current, generation, operationId, dataFile,
      localSource: { ...publishedJournal.current.localSource, opfsDataFile: dataFile },
    },
    holds: [{ holdId: `test-hold-${generation}`, generation, operationId }],
  };
}

function tombstoneAt(generation: number) {
  const entry = snapshot(journalAt(generation));
  return { entryId: entry.entryId, generation, removedAt: timestamp, entry };
}

describe('durable queue state', () => {
  it('reads a known journal and defaults older journals to both hooks', () => {
    expect(decodeJournal(JSON.stringify(journal), partitionId, identity)).toEqual({ state: 'ok', record: journal });
    const legacy = { ...journal, current: { ...journal.current, requires: undefined } };
    expect(decodeJournal(JSON.stringify(legacy), partitionId, identity)).toMatchObject({
      state: 'ok', record: { current: { requires: { verify: true, publish: true } } },
    });
  });

  it.each(['', 'a'.repeat(513)])('accepts a policy name carried over from a legacy upload (%#)', (policy) => {
    const record = { ...journal, current: { ...journal.current, policy } };
    expect(decodeJournal(JSON.stringify(record), partitionId, identity)).toEqual({ state: 'ok', record });
  });

  it.each([
    [undefined, 'ok'], ['test-replay-scope', 'ok'], [null, 'invalid'], [42, 'invalid'],
    [{ account: 'test-account' }, 'invalid'], ['scope with spaces', 'invalid'],
  ])('validates a stored replay scope with the transport contract (%#)', (scope, state) => {
    const current = { ...journal.current, replay: { ...journal.current.replay, scope } };
    expect(decodeJournal(JSON.stringify({ ...journal, current }), partitionId, identity).state).toBe(state);
  });

  it('recognizes a published generation and rejects conflicting verification states', () => {
    expect(decodeJournal(JSON.stringify(publishedJournal), partitionId, identity)).toEqual({
      state: 'ok', record: publishedJournal,
    });
    const rejected = { ...publishedJournal.current, phase: 'verified', verification: { verified: false, byHook: true } };
    expect(decodeJournal(JSON.stringify({ ...journal, current: rejected }), partitionId, identity)).toEqual({ state: 'invalid' });
  });

  it.each([undefined, '', 'test-publication-attempt'])('requires an attempt identity for publishing (%#)', (publicationAttempt) => {
    const current = { ...publishedJournal.current, phase: 'publishing', publication: undefined, publicationAttempt };
    const record = { ...journal, current };
    expect(decodeJournal(JSON.stringify(record), partitionId, identity).state).toBe(publicationAttempt ? 'ok' : 'invalid');
  });

  it.each([
    [{ admission: undefined }, 'ok'],
    [{ admission: true }, 'ok'],
    [{ admission: false }, 'invalid'],
    [{ admission: 'false' }, 'invalid'],
    [{ generation: 8 }, 'invalid'],
    [{ operationId: 'other-operation' }, 'invalid'],
  ])('binds each journal hold to its generation and admission contract (%#)', (override, state) => {
    const record = { ...journal, holds: [{ ...journal.holds[0], ...override }] };
    expect(decodeJournal(JSON.stringify(record), partitionId, identity).state).toBe(state);
  });

  it.each([
    [null, 'missing'],
    ['{', 'corrupt'],
    [JSON.stringify({ ...journal, holds: [null] }), 'invalid'],
    [JSON.stringify({ ...journal, current: { ...journal.current, dataFile: 'g8.bin' } }), 'invalid'],
    [JSON.stringify({ ...journal, current: { ...journal.current, phase: 'unknown' } }), 'invalid'],
    [JSON.stringify({ ...journal, current: { ...journal.current, policy: undefined } }), 'invalid'],
    [JSON.stringify({ ...journal, journalVersion: 2 }), 'foreign'],
    [JSON.stringify({ ...journal, binding: { ...journal.binding, principal: null } }), 'foreign'],
    [JSON.stringify({ ...journal, binding: { ...journal.binding, principal: { ...partition.principal, tenantId: 'blue' } } }), 'foreign'],
  ])('classifies journal input %#', (text, state) => {
    expect(decodeJournal(text, partitionId, identity)).toEqual({ state });
  });

  it('keeps revision epochs and normalizes older partition metadata', () => {
    const meta = { journalVersion: JOURNAL_VERSION, partitionId, lastGeneration: 7, revision: 14, epoch: 'test-epoch' };
    const defaults = { migrated: [], migratedKeys: [], tombstones: [] };
    expect(decodePartitionMeta(JSON.stringify(meta), partitionId, [])).toEqual({ state: 'ok', meta: { ...meta, ...defaults } });
    expect(decodePartitionMeta(JSON.stringify({ partitionId, lastGeneration: 7 }), partitionId, [])).toEqual({
      state: 'ok', meta: { ...meta, ...defaults, revision: 0, epoch: '' },
    });
  });

  it('keeps committed metadata and valid tombstones when some snapshots are malformed', () => {
    const entry = snapshot(publishedJournal);
    const tombstone = { entryId: entry.entryId, generation: entry.generation, removedAt: timestamp, entry };
    const incomplete = { ...tombstone, entry: { entryId: entry.entryId, generation: entry.generation, phase: 'published', state: 'published' } };
    const brokenHold = { ...tombstone, entry: { ...entry, holds: [null] } };
    const staleHold = { holdId: 'test-hold', generation: entry.generation - 1 };
    const staleTombstone = { ...tombstone, entry: { ...entry, holds: [staleHold] } };
    const meta = {
      journalVersion: JOURNAL_VERSION, partitionId, lastGeneration: entry.generation + 10,
      migrated: ['test-legacy-id'], migratedKeys: ['test-legacy-key'], revision: 14, epoch: 'test-epoch',
      tombstones: [incomplete, null, tombstone, brokenHold, staleTombstone],
    };
    expect(decodePartitionMeta(JSON.stringify(meta), partitionId, [])).toEqual({
      state: 'ok', meta: { ...meta, tombstones: [tombstone] },
    });
    expect(decodePartitionMeta(JSON.stringify({ ...meta, tombstones: {} }), partitionId, [])).toEqual({
      state: 'ok', meta: { ...meta, tombstones: [] },
    });
  });

  it.each([
    [null, 'missing'],
    ['{', 'corrupt'],
    [JSON.stringify({ partitionId, lastGeneration: -1 }), 'invalid'],
    [JSON.stringify({ partitionId, lastGeneration: 7, migratedKeys: [null] }), 'invalid'],
    [JSON.stringify({ partitionId, lastGeneration: 7, journalVersion: 2 }), 'foreign'],
    [JSON.stringify({ partitionId: 'other-partition', lastGeneration: 7 }), 'foreign'],
  ])('classifies partition metadata input %#', (text, state) => {
    expect(decodePartitionMeta(text, partitionId, [])).toEqual({ state });
  });

  it('retains a published tombstone above the stored counter and reserves its generation', () => {
    const tombstone = tombstoneAt(7);
    expect(decodePartitionMeta(JSON.stringify({ partitionId, lastGeneration: 6, tombstones: [tombstone] }), partitionId, []))
      .toMatchObject({ state: 'ok', meta: { lastGeneration: 7, tombstones: [tombstone] } });
  });

  it('accepts matching journal and tombstone evidence during removal and rejects generation exhaustion', () => {
    const tombstone = tombstoneAt(7);
    const journalRead = decodeJournal(JSON.stringify(journalAt(7)), partitionId, identity);
    expect(decodePartitionMeta(JSON.stringify({ partitionId, lastGeneration: 6, tombstones: [tombstone] }), partitionId, [journalRead]))
      .toMatchObject({ state: 'ok', meta: { lastGeneration: 7, tombstones: [tombstone] } });
    expect(decodePartitionMeta(null, partitionId, [journalRead]))
      .toEqual({ state: 'unrecoverable', reason: 'Partition generation counter is missing with existing journal evidence' });
    expect(decodePartitionMeta(JSON.stringify({ partitionId, lastGeneration: Number.MAX_SAFE_INTEGER }), partitionId, []))
      .toEqual({ state: 'unrecoverable', reason: 'Queue generation counter is exhausted' });
  });

  it('preserves sound recovery evidence or fails closed across seeded corruptions', () => {
    let seed = 0x81c613;
    const next = (limit: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % limit;
    };
    for (let sample = 0; sample < 200; sample += 1) {
      const base = next(200) + 1;
      const first = tombstoneAt(base);
      const second = tombstoneAt(base + 1);
      const holdGeneration = base + 3 + next(20);
      const candidate = tombstoneAt(base + 2);
      const withMalformedHolds = { ...candidate, removedAt: null, entry: { ...candidate.entry, holds: [null,
        { holdId: 'test-retired-hold', generation: holdGeneration },
        { holdId: 'test-out-of-range-hold', generation: Number.MAX_SAFE_INTEGER + 1 },
      ] } };
      const storedCounter = next(base * 2);
      const journalGeneration = base + 30 + next(20);
      const active = journalAt(journalGeneration);
      const live = decodeJournal(JSON.stringify(active), partitionId, identity);
      const malformed = [null, { entryId: first.entryId }, { ...second, generation: -1 },
        { ...second, generation: Number.MAX_SAFE_INTEGER + 1 }];
      const before = next(2) === 0 ? [first, second] : [second, first];
      const tombstones = [...malformed.slice(next(malformed.length)), before[0], withMalformedHolds, before[1]];
      const meta = {
        journalVersion: JOURNAL_VERSION, partitionId, lastGeneration: storedCounter,
        migrated: [`test-migrated-${sample}`], migratedKeys: [`test-migrated-key-${sample}`],
        revision: next(100), epoch: 'test-recovery-epoch', tombstones,
      };
      const journals = next(3) === 0 ? [] : [live];
      const text = JSON.stringify(meta);
      expect(decodePartitionMeta(text, partitionId, journals), `seeded sample ${sample}`).toEqual({
        state: 'ok',
        meta: { ...meta, tombstones: before, lastGeneration: Math.max(storedCounter, holdGeneration,
          journals.length ? journalGeneration : 0) },
      });
      const broken = [
        '{',
        JSON.stringify({ ...active, current: { ...active.current, generation: Number.MAX_SAFE_INTEGER + 1 } }),
        JSON.stringify({ ...active, holds: [{ ...active.holds[0], generation: journalGeneration + 1 }] }),
      ][next(3)];
      expect(decodePartitionMeta(text, partitionId, [...journals, decodeJournal(broken!, partitionId, identity)]))
        .toMatchObject({ state: 'unrecoverable', reason: expect.stringContaining('generation history') });
      const conflicting = decodeJournal(JSON.stringify({ ...active, entryId: 'other-entry' }), partitionId, identity);
      expect(decodePartitionMeta(text, partitionId, [live, conflicting]))
        .toMatchObject({ state: 'unrecoverable', reason: expect.stringContaining('Conflicting identities') });
    }
  });

  it('orders generation before revision and absence after the last generation', () => {
    const staged = positionOf(journal);
    expect(isBefore(staged, { ...staged, revision: staged.revision + 1 })).toBe(true);
    expect(isBefore(staged, absentAt(staged.generation))).toBe(true);
    expect(isBefore(absentAt(staged.generation), { generation: staged.generation + 1, revision: 0 })).toBe(true);
    expect(isBefore(staged, staged)).toBe(false);
  });

  it('binds identity to service and principal and freezes a detached snapshot', () => {
    const input = { ...partition, principal: { ...partition.principal, tenantId: 'red' as string } };
    const binding = normalizeOfflineQueuePartition(input);
    input.principal.tenantId = 'blue';
    expect(Object.isFrozen(binding.principal)).toBe(true);
    expect(partitionIdentity(binding)).toBe(identity);
    expect(partitionIdentity(input)).not.toBe(identity);
    expect(partitionIdentity({ ...partition, serviceId: 'other-service' })).not.toBe(identity);
    expect(partitionIdentity({ ...partition, principal: { kind: 'guest', namespace: 'alice' } })).not.toBe(identity);
  });
});

describe('callback outcomes', () => {
  it.each([undefined, null, { verified: 'true' }, { verified: true, reason: 'no' }, { verified: false, reason: 0 }])(
    'refuses invalid verification outcome %#', (value) => expect(verificationOutcome(value)).toBeNull(),
  );

  it('accepts only an explicit verification decision', () => {
    expect(verificationOutcome({ verified: true })).toEqual({ verified: true });
    expect(verificationOutcome({ verified: false })).toEqual({ verified: false, reason: '' });
    expect(verificationOutcome({ verified: false, reason: 'policy' })).toEqual({ verified: false, reason: 'policy' });
  });

  it.each([
    null, [], { published: false }, { result: { count: Infinity } }, { result: [undefined] },
    { result: new Date(timestamp) }, { result: { get value() { throw new Error('getter must not run'); } } },
  ])('refuses a publication outcome that cannot be committed as exact JSON (%#)', (value) => {
    expect(publicationResult(value)).toBe(NOT_JSON);
  });

  it('copies publication data and rejects a result on a negative check', () => {
    const value = { published: true, result: { tags: ['test-tag'] } };
    const stored = publicationResult(value);
    expect(stored).toEqual({ result: value.result });
    expect(stored).not.toBe(value);
    value.result.tags.push('new-tag');
    expect(stored).toEqual({ result: { tags: ['test-tag'] } });
    expect(publicationResult(undefined)).toEqual({});
    expect(isPublicationCheck({ published: false })).toBe(true);
    expect(isPublicationCheck({ published: false, result: undefined })).toBe(false);
    expect(isPlainEnvelope({ get published() { throw new Error('getter must not run'); } })).toBe(false);
  });
});
