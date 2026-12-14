import { describe, expect, it } from 'vitest';
import {
  absentAt,
  decodeJournal,
  decodePartitionMeta,
  frameRecord,
  isBefore,
  isPlainEnvelope,
  isPublicationCheck,
  JOURNAL_VERSION,
  normalizeOfflineQueuePartition,
  NOT_JSON,
  partitionIdentity,
  positionOf,
  publicationResult,
  sha256Hex,
  snapshot,
  verificationOutcome,
  type JournalRead,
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

const frameText = async (payload: string) => `${await sha256Hex(payload)}\n${payload}`;
const readJournal = async (value: unknown) => decodeJournal(await frameRecord(value), partitionId, identity);
const readMeta = async (value: unknown, journals: Record<string, JournalRead> = {}, established = false) =>
  decodePartitionMeta(await frameRecord(value), partitionId, journals, established);
const createAction = { kind: 'create', key: 'test-entry-key', entryId: 'test-entry', operationId: 'test-operation', generation: 7 } as const;

describe('record framing', () => {
  it('round-trips the exact payload behind its checksum line', async () => {
    const text = await frameRecord(journal);
    expect(text.split('\n')[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(text.slice(65)).toBe(JSON.stringify(journal));
    expect(await decodeJournal(text, partitionId, identity)).toEqual({ state: 'ok', record: journal });
  });

  it('checksums the same serialization it stores', async () => {
    let reads = 0;
    const text = await frameRecord({ toJSON: () => ({ partitionId, lastGeneration: (reads += 1) }) });
    expect(text.slice(0, 64)).toBe(await sha256Hex(text.slice(65)));
    expect(reads).toBe(1);
  });

  it('rejects a damaged frame before reading its JSON', async () => {
    const text = await frameRecord(journal);
    const tampered = text.replace('"test-operation"', '"test-operation-2"');
    const damaged = [tampered, `${text} `, text.slice(1), text.replace('\n', ' '), JSON.stringify(journal), `${'0'.repeat(64)}\n{}`, await frameText('{')];
    for (const stored of damaged) expect(await decodeJournal(stored, partitionId, identity)).toEqual({ state: 'corrupt' });
    for (const stored of damaged) expect(await decodePartitionMeta(stored, partitionId, {})).toEqual({ state: 'corrupt' });
  });

  it('reads an absent or empty record as missing', async () => {
    for (const stored of [null, '']) {
      expect(await decodeJournal(stored, partitionId, identity)).toEqual({ state: 'missing' });
      expect(await decodePartitionMeta(stored, partitionId, {})).toEqual({ state: 'missing' });
    }
  });
});

describe('durable queue state', () => {
  it('reads a known journal and defaults older journals to both hooks', async () => {
    expect(await readJournal(journal)).toEqual({ state: 'ok', record: journal });
    const legacy = { ...journal, current: { ...journal.current, requires: undefined } };
    expect(await readJournal(legacy)).toMatchObject({
      state: 'ok', record: { current: { requires: { verify: true, publish: true } } },
    });
  });

  it.each(['', 'a'.repeat(513)])('accepts a policy name carried over from a legacy upload (%#)', async (policy) => {
    const record = { ...journal, current: { ...journal.current, policy } };
    expect(await readJournal(record)).toEqual({ state: 'ok', record });
  });

  it.each([
    [undefined, 'ok'], ['test-replay-scope', 'ok'], [null, 'invalid'], [42, 'invalid'],
    [{ account: 'test-account' }, 'invalid'], ['scope with spaces', 'invalid'],
  ])('validates a stored replay scope with the transport contract (%#)', async (scope, state) => {
    const current = { ...journal.current, replay: { ...journal.current.replay, scope } };
    expect((await readJournal({ ...journal, current })).state).toBe(state);
  });

  it('recognizes a published generation and rejects conflicting verification states', async () => {
    expect(await readJournal(publishedJournal)).toEqual({ state: 'ok', record: publishedJournal });
    const rejected = { ...publishedJournal.current, phase: 'verified', verification: { verified: false, byHook: true } };
    expect(await readJournal({ ...journal, current: rejected })).toEqual({ state: 'invalid' });
  });

  it.each([undefined, '', 'test-publication-attempt'])('requires an attempt identity for publishing (%#)', async (publicationAttempt) => {
    const current = { ...publishedJournal.current, phase: 'publishing', publication: undefined, publicationAttempt };
    expect((await readJournal({ ...journal, current })).state).toBe(publicationAttempt ? 'ok' : 'invalid');
  });

  it.each([
    [{ admission: undefined }, 'ok'],
    [{ admission: true }, 'ok'],
    [{ admission: false }, 'invalid'],
    [{ admission: 'false' }, 'invalid'],
    [{ generation: 8 }, 'invalid'],
    [{ operationId: 'other-operation' }, 'invalid'],
  ])('binds each journal hold to its generation and admission contract (%#)', async (override, state) => {
    const record = { ...journal, holds: [{ ...journal.holds[0], ...override }] };
    expect((await readJournal(record)).state).toBe(state);
  });

  it.each([
    [{ ...journal, holds: [null] }, 'invalid'],
    [{ ...journal, current: { ...journal.current, dispatched: 'false' } }, 'invalid'],
    [{ ...journal, current: { ...journal.current, dispatched: false } }, 'invalid'],
    [{ ...journal, current: { ...journal.current, dataRemoved: 'false' } }, 'invalid'],
    [{ ...journal, current: { ...journal.current, upload: null } }, 'invalid'],
    [{ ...journal, current: { ...journal.current, phase: 'failed', upload: { fileId: 'other-file', versionId: '' } } }, 'invalid'],
    [{ ...journal, current: { ...journal.current, publicationAttempt: '' } }, 'invalid'],
    [{ ...journal, current: { ...journal.current, phase: 'rejected', publicationAttempt: 5 } }, 'invalid'],
    [{ ...journal, current: { ...journal.current, replay: { idempotencyKey: 'test-replay-key', retiredKeys: ['test-replay-key'] } } }, 'invalid'],
    [{ ...publishedJournal, current: { ...publishedJournal.current, verification: { verified: true, byHook: 'false' } } }, 'invalid'],
    [{ ...publishedJournal, current: { ...publishedJournal.current, verification: { verified: true, reason: 0 } } }, 'invalid'],
    [{ ...journal, current: { ...journal.current, verification: { verified: 'false' } } }, 'invalid'],
    [{ ...publishedJournal, current: { ...publishedJournal.current, publication: { published: false } } }, 'invalid'],
    [{ ...publishedJournal, current: { ...publishedJournal.current, publication: false } }, 'invalid'],
    [{ ...journal, current: { ...journal.current, dataFile: 'g8.bin' } }, 'invalid'],
    [{ ...journal, current: { ...journal.current, phase: 'unknown' } }, 'invalid'],
    [{ ...journal, current: { ...journal.current, policy: undefined } }, 'invalid'],
    [{ ...journal, journalVersion: 2 }, 'foreign'],
    [{ ...journal, binding: { ...journal.binding, principal: null } }, 'foreign'],
    [{ ...journal, binding: { ...journal.binding, principal: { ...partition.principal, tenantId: 'blue' } } }, 'foreign'],
    [{ ...journal, binding: { ...journal.binding, partitionId: 'other-partition' } }, 'foreign'],
    [null, 'corrupt'],
    [42, 'corrupt'],
  ])('classifies journal input %#', async (value, state) => {
    expect(await readJournal(value)).toEqual({ state });
  });

  it('keeps revision epochs, a pending action and normalizes older partition metadata', async () => {
    const meta = { journalVersion: JOURNAL_VERSION, partitionId, lastGeneration: 7, revision: 14, epoch: 'test-epoch' };
    const defaults = { migrated: [], migratedKeys: [], tombstones: [] };
    expect(await readMeta(meta)).toEqual({ state: 'ok', meta: { ...meta, ...defaults } });
    expect(await readMeta({ partitionId, lastGeneration: 7 })).toEqual({
      state: 'ok', meta: { ...meta, ...defaults, revision: 0, epoch: '' },
    });
    expect(await readMeta({ ...meta, action: createAction }, { [createAction.key]: { state: 'missing' } })).toEqual({
      state: 'ok', meta: { ...meta, ...defaults, action: createAction },
    });
  });

  it('keeps committed metadata and valid tombstones when some snapshots are malformed', async () => {
    const entry = snapshot(publishedJournal);
    const tombstone = { entryId: entry.entryId, generation: entry.generation, removedAt: timestamp, entry };
    const incomplete = { ...tombstone, entry: { entryId: entry.entryId, generation: entry.generation, phase: 'published', state: 'published' } };
    const brokenHold = { ...tombstone, entry: { ...entry, holds: [null] } };
    const staleHold = { holdId: 'test-hold', generation: entry.generation - 1 };
    const staleTombstone = { ...tombstone, entry: { ...entry, holds: [staleHold] } };
    const unstamped = { ...tombstone, removedAt: null };
    const unpublished = { ...tombstone, entry: { ...entry, publication: false } };
    const badReason = { ...tombstone, entry: { ...entry, verification: { verified: true, reason: 0 } } };
    const meta = {
      journalVersion: JOURNAL_VERSION, partitionId, lastGeneration: entry.generation + 10,
      migrated: ['test-legacy-id'], migratedKeys: ['test-legacy-key'], revision: 14, epoch: 'test-epoch',
      tombstones: [incomplete, tombstone, brokenHold, staleTombstone, unstamped, unpublished, badReason],
    };
    expect(await readMeta(meta)).toEqual({ state: 'ok', meta: { ...meta, tombstones: [tombstone] } });
  });

  it.each([
    [{ tombstones: {} }, 'Partition tombstones are unreadable'],
    [{ tombstones: null }, 'Partition tombstones are unreadable'],
    [{ tombstones: [null] }, 'from a tombstone'],
    [{ tombstones: [{ entryId: 'test-entry' }] }, 'from a tombstone'],
    [{ tombstones: [{ generation: 0, entry: { generation: Number.MAX_SAFE_INTEGER + 1 } }] }, 'from a tombstone'],
  ])('refuses tombstone history it cannot account for (%#)', async (override, reason) => {
    expect(await readMeta({ partitionId, lastGeneration: 9, ...override }))
      .toEqual({ state: 'unrecoverable', reason: expect.stringContaining(reason) });
  });

  it.each([
    [JSON.stringify({ partitionId, lastGeneration: -1 }), 'invalid'],
    [JSON.stringify({ partitionId, lastGeneration: 7, migratedKeys: [null] }), 'invalid'],
    [JSON.stringify({ partitionId, lastGeneration: 7, action: null }), 'invalid'],
    [JSON.stringify({ partitionId, lastGeneration: 7, action: { ...createAction, kind: 'publish' } }), 'invalid'],
    [JSON.stringify({ partitionId, lastGeneration: 7, action: { ...createAction, generation: 0 } }), 'invalid'],
    [JSON.stringify({ partitionId, lastGeneration: 7, action: { ...createAction, key: '' } }), 'invalid'],
    [JSON.stringify({ partitionId, lastGeneration: 7, journalVersion: 2 }), 'foreign'],
    [JSON.stringify({ partitionId: 'other-partition', lastGeneration: 7 }), 'foreign'],
    ['[]', 'corrupt'],
  ])('classifies partition metadata input %#', async (payload, state) => {
    expect(await decodePartitionMeta(await frameText(payload), partitionId, {})).toEqual({ state });
  });

  it('refuses missing metadata once the partition has any queue evidence', async () => {
    const live = await readJournal(journalAt(7));
    const reason = 'Partition metadata is missing with existing queue evidence';
    for (const stored of [null, '']) {
      expect(await decodePartitionMeta(stored, partitionId, {}, true)).toEqual({ state: 'unrecoverable', reason });
      expect(await decodePartitionMeta(stored, partitionId, { 'test-entry-key': live })).toEqual({ state: 'unrecoverable', reason });
      expect(await decodePartitionMeta(stored, partitionId, { 'test-entry-key': { state: 'missing' } }))
        .toEqual({ state: 'unrecoverable', reason });
    }
  });

  it('keeps generation evidence from an unpublishable tombstone so its number is never reused', async () => {
    const tombstone = tombstoneAt(7);
    const outerOnly = { ...tombstone, entry: { ...tombstone.entry, generation: 'g7' } };
    const entryOnly = { ...tombstone, generation: -1 };
    for (const row of [{ ...tombstone, removedAt: null, entry: { ...tombstone.entry, holds: [] } }, outerOnly, entryOnly]) {
      expect(await readMeta({ partitionId, lastGeneration: 6, tombstones: [row] }))
        .toMatchObject({ state: 'ok', meta: { lastGeneration: 7, tombstones: [] } });
    }
    expect(await readMeta({ partitionId, lastGeneration: 6, tombstones: [tombstone] }))
      .toMatchObject({ state: 'ok', meta: { lastGeneration: 7, tombstones: [tombstone] } });
  });

  it('accepts matching journal and tombstone evidence during removal and rejects generation exhaustion', async () => {
    const tombstone = tombstoneAt(7);
    const journalRead = await readJournal(journalAt(7));
    const remove = { kind: 'remove', key: 'test-entry-key', entryId: 'test-entry-7', operationId: 'test-operation-7', generation: 7 };
    expect(await readMeta({ partitionId, lastGeneration: 6, tombstones: [tombstone], action: remove }, { 'test-entry-key': journalRead }))
      .toMatchObject({ state: 'ok', meta: { lastGeneration: 7, tombstones: [tombstone] } });
    for (const action of [undefined, { ...remove, kind: 'create' }, { ...remove, key: 'other-entry-key' }]) {
      expect(await readMeta({ partitionId, lastGeneration: 6, tombstones: [tombstone], action }, { 'test-entry-key': journalRead }))
        .toMatchObject({ state: 'unrecoverable' });
    }
    expect(await readMeta({ partitionId, lastGeneration: Number.MAX_SAFE_INTEGER }))
      .toEqual({ state: 'unrecoverable', reason: 'Queue generation counter is exhausted' });
  });

  it('lets a pending action account for an abandoned or partly deleted journal at its own key only', async () => {
    const meta = { partitionId, lastGeneration: 6, action: createAction };
    for (const kind of ['create', 'abort', 'remove']) {
      const action = { ...createAction, kind };
      expect(await readMeta({ ...meta, action }, { [action.key]: { state: 'missing' } }))
        .toMatchObject({ state: 'ok', meta: { lastGeneration: 7, action } });
    }
    const matching = await readJournal({ ...journal, current: { ...journal.current } });
    expect(await readMeta(meta, { [createAction.key]: matching })).toMatchObject({ state: 'ok', meta: { lastGeneration: 7 } });
    const unverified = 'Cannot establish generation history from an unverified journal';
    const other = await readJournal({ ...journal, holds: [], current: { ...journal.current, operationId: 'other-operation' } });
    for (const journals of <Array<Record<string, JournalRead>>>[
      { [createAction.key]: other },
      { [createAction.key]: { state: 'corrupt' } as const },
      { 'other-entry-key': { state: 'missing' } as const },
      { [createAction.key]: { state: 'missing' } as const, 'other-entry-key': { state: 'missing' } as const },
    ]) expect(await readMeta(meta, journals)).toEqual({ state: 'unrecoverable', reason: unverified });
    expect(await readMeta(meta, { [createAction.key]: { state: 'missing' }, 'other-entry-key': matching }))
      .toEqual({ state: 'unrecoverable', reason: unverified });
    const cleanup = { ...createAction, kind: 'cleanup', key: 'test-retired-path' };
    expect(await readMeta({ ...meta, action: cleanup }, { [cleanup.key]: { state: 'missing' } }))
      .toEqual({ state: 'unrecoverable', reason: unverified });
    expect(await readMeta({ ...meta, lastGeneration: 9, tombstones: [tombstoneAt(7)] }))
      .toEqual({ state: 'unrecoverable', reason: 'Conflicting identities for generation 7' });
  });

  it('keeps the live generation a pending replacement would supersede at the same key', async () => {
    const live = await readJournal(journal);
    for (const kind of ['create', 'abort']) {
      const action = { ...createAction, kind, operationId: 'test-replacement-operation', generation: 9 };
      expect(await readMeta({ partitionId, lastGeneration: 9, action }, { [action.key]: live }))
        .toMatchObject({ state: 'ok', meta: { lastGeneration: 9, action } });
    }
    for (const action of [
      { ...createAction, kind: 'remove', operationId: 'test-replacement-operation', generation: 9 },
      { ...createAction, entryId: 'other-entry', operationId: 'test-replacement-operation', generation: 9 },
      { ...createAction, operationId: 'test-replacement-operation', generation: 7 },
      { ...createAction, operationId: 'test-replacement-operation', generation: 6 },
    ]) {
      expect(await readMeta({ partitionId, lastGeneration: 9, action }, { [action.key]: live })).toMatchObject({ state: 'unrecoverable' });
    }
  });

  it('lets only a complete snapshot claim a generation another record owns', async () => {
    const tombstone = tombstoneAt(7);
    const live = await readJournal({ ...journalAt(7), entryId: 'other-entry' });
    const brokenHold = { ...tombstone, entry: { ...tombstone.entry, holds: [null] } };
    expect(await readMeta({ partitionId, lastGeneration: 6, tombstones: [brokenHold] }, { 'test-entry-key': live }))
      .toMatchObject({ state: 'ok', meta: { lastGeneration: 7, tombstones: [] } });
    expect(await readMeta({ partitionId, lastGeneration: 6, tombstones: [tombstone] }, { 'test-entry-key': live }))
      .toMatchObject({ state: 'unrecoverable' });
  });

  it('refuses retired, duplicated or still-referenced generations around a pending action', async () => {
    const tombstone = tombstoneAt(7);
    const retiredCreate = { ...createAction, entryId: 'test-entry-7', operationId: 'test-operation-7' };
    for (const kind of ['create', 'abort']) {
      expect(await readMeta({ partitionId, lastGeneration: 7, tombstones: [tombstone], action: { ...retiredCreate, kind } },
        { [createAction.key]: { state: 'missing' } })).toEqual({ state: 'unrecoverable', reason: 'A pending action names a retired generation' });
    }
    const brokenRetirement = { ...tombstone, entry: { ...tombstone.entry, publication: false } };
    expect(await readMeta({ partitionId, lastGeneration: 7, tombstones: [brokenRetirement] }, { 'test-entry-key': await readJournal(journalAt(7)) }))
      .toMatchObject({ state: 'unrecoverable' });
    const live = await readJournal(journal);
    const cleanup = { ...createAction, kind: 'cleanup' };
    for (const key of [createAction.key, 'test-retired-path']) {
      expect(await readMeta({ partitionId, lastGeneration: 7, action: { ...cleanup, key } }, { [createAction.key]: live }))
        .toMatchObject({ state: 'unrecoverable' });
    }
    expect(await readMeta({ partitionId, lastGeneration: 8, action: { ...cleanup, key: 'test-retired-path', generation: 6 } },
      { [createAction.key]: live })).toMatchObject({ state: 'ok', meta: { lastGeneration: 8 } });
    const sameEntry = await readJournal({ ...journalAt(8), entryId: journal.entryId });
    expect(await readMeta({ partitionId, lastGeneration: 8 }, { 'test-entry-key': live, 'other-entry-key': sameEntry }))
      .toMatchObject({ state: 'unrecoverable' });
  });

  it('accepts retired keys distinct from the active one and an explicit hook flag', async () => {
    const replay = { idempotencyKey: 'test-replay-key', retiredKeys: ['test-retired-key'] };
    const verification = { verified: true, byHook: false, reason: 'test-reason' };
    expect((await readJournal({ ...publishedJournal, current: { ...publishedJournal.current, replay, verification } })).state).toBe('ok');
  });

  it('tells a retired operation from a live generation of the same entry', async () => {
    const tombstone = tombstoneAt(7);
    const damaged = { ...tombstone, entry: { ...tombstone.entry, generation: 9 } };
    const live = await readJournal({ ...journalAt(9), entryId: tombstone.entryId });
    expect(await readMeta({ partitionId, lastGeneration: 6, tombstones: [damaged] }, { 'test-entry-key': live }))
      .toMatchObject({ state: 'ok', meta: { lastGeneration: 9, tombstones: [] } });
    const reappeared = await readJournal(journalAt(7));
    expect(await readMeta({ partitionId, lastGeneration: 6, tombstones: [damaged] }, { 'test-entry-key': reappeared }))
      .toMatchObject({ state: 'unrecoverable' });
  });

  it('refuses a deeply nested publication result without exhausting the stack', async () => {
    let result: unknown = 'test-result';
    for (let depth = 0; depth < 4000; depth += 1) result = [result];
    const tombstone = tombstoneAt(7);
    const deep = { ...tombstone, entry: { ...tombstone.entry, publication: { result } } };
    const sibling = tombstoneAt(8);
    expect(await readMeta({ partitionId, lastGeneration: 6, tombstones: [deep, sibling] }))
      .toMatchObject({ state: 'ok', meta: { lastGeneration: 8, tombstones: [sibling] } });
    expect(await readJournal({ ...publishedJournal, current: { ...publishedJournal.current, publication: { result } } }))
      .toEqual({ state: 'invalid' });
    expect(publicationResult({ result })).toBe(NOT_JSON);
  });

  it('retires a generation whose tombstone lost its operation identity', async () => {
    const tombstone = tombstoneAt(7);
    const anonymous = { ...tombstone, entry: { ...tombstone.entry, operationId: undefined } };
    const create = { ...createAction, entryId: tombstone.entryId, operationId: 'test-new-operation' };
    expect(await readMeta({ partitionId, lastGeneration: 7, tombstones: [anonymous], action: create }, { [create.key]: { state: 'missing' } }))
      .toEqual({ state: 'unrecoverable', reason: 'A pending action names a retired generation' });
    expect(await readMeta({ partitionId, lastGeneration: 7, tombstones: [anonymous] }, { 'test-entry-key': await readJournal(journalAt(7)) }))
      .toMatchObject({ state: 'unrecoverable' });
  });

  it('does not let a tombstone with disagreeing generations and no operation retire a newer generation', async () => {
    const tombstone = tombstoneAt(7);
    const damaged = { ...tombstone, entry: { ...tombstone.entry, generation: 9, operationId: undefined } };
    const live = await readJournal({ ...journalAt(9), entryId: tombstone.entryId });
    expect(await readMeta({ partitionId, lastGeneration: 7, tombstones: [damaged] }, { 'test-entry-key': live }))
      .toMatchObject({ state: 'ok', meta: { lastGeneration: 9, tombstones: [] } });
  });

  it('refuses a cleanup beside a live journal of the same entry that the cleanup has not superseded', async () => {
    const cleanup = { ...createAction, kind: 'cleanup', key: 'test-retired-path', operationId: 'test-retired-operation', generation: 8 };
    expect(await readMeta({ partitionId, lastGeneration: 8, action: cleanup }, { 'test-entry-key': await readJournal(journal) }))
      .toMatchObject({ state: 'unrecoverable' });
    const newer = await readJournal({ ...journalAt(9), entryId: journal.entryId });
    expect(await readMeta({ partitionId, lastGeneration: 9, action: cleanup }, { 'test-entry-key': newer }))
      .toMatchObject({ state: 'ok', meta: { lastGeneration: 9, action: cleanup } });
  });

  it('refuses a cleanup action keyed where a live journal is stored', async () => {
    const cleanup = { ...createAction, kind: 'cleanup', operationId: 'test-retired-operation', generation: 6 };
    expect(await readMeta({ partitionId, lastGeneration: 7, action: cleanup }, { [cleanup.key]: await readJournal(journal) }))
      .toMatchObject({ state: 'unrecoverable' });
  });

  it('keeps the tombstone of a verified generation that recorded a reason', async () => {
    const verified = { ...publishedJournal, current: { ...publishedJournal.current, verification: { verified: true, byHook: false, reason: 'test-reason' } } };
    const read = await readJournal(verified);
    expect(read.state).toBe('ok');
    const entry = snapshot(verified);
    const tombstone = { entryId: entry.entryId, generation: entry.generation, removedAt: timestamp, entry };
    expect(await readMeta({ partitionId, lastGeneration: 7, tombstones: [tombstone] }))
      .toMatchObject({ state: 'ok', meta: { tombstones: [tombstone] } });
  });

  it('refuses a journal of the pending entry stored away from the action key', async () => {
    const elsewhere = await readJournal({ ...journal, current: { ...journal.current } });
    for (const kind of ['create', 'abort', 'remove']) {
      const action = { ...createAction, kind, operationId: 'test-replacement-operation', generation: 9 };
      for (const journals of <Array<Record<string, JournalRead>>>[
        { [action.key]: { state: 'missing' }, 'other-entry-key': elsewhere },
        { 'other-entry-key': elsewhere },
      ]) expect(await readMeta({ partitionId, lastGeneration: 9, action }, journals)).toMatchObject({ state: 'unrecoverable' });
    }
  });

  it('reads a large hold list without exhausting the call stack', async () => {
    const tombstone = tombstoneAt(7);
    const holds = Array.from({ length: 150_000 }, (_, index) => ({ holdId: `test-hold-${index}`, generation: 7 }));
    expect(await readMeta({ partitionId, lastGeneration: 6, tombstones: [{ ...tombstone, entry: { ...tombstone.entry, holds } }] }))
      .toMatchObject({ state: 'ok', meta: { lastGeneration: 7 } });
  });

  it('never lowers the next generation below any surviving evidence across seeded corruptions', async () => {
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
      const damagedGeneration = base + 30 + next(20);
      const damaged = tombstoneAt(damagedGeneration);
      const damage = [
        { ...damaged, removedAt: null }, { ...damaged, generation: -1 }, { ...damaged, entry: { ...damaged.entry, generation: null } },
        { ...damaged, entry: { ...damaged.entry, holds: [{ holdId: 'test-stale-hold', generation: damagedGeneration - 1 }] } },
        { ...damaged, entry: { ...damaged.entry, upload: undefined } },
      ][next(5)];
      const withMalformedHolds = { ...candidate, removedAt: null, entry: { ...candidate.entry, holds: [null,
        { holdId: 'test-retired-hold', generation: holdGeneration },
        { holdId: 'test-out-of-range-hold', generation: Number.MAX_SAFE_INTEGER + 1 },
      ] } };
      const storedCounter = next(base * 2);
      const journalGeneration = base + 60 + next(20);
      const active = journalAt(journalGeneration);
      const live = await readJournal(active);
      const before = next(2) === 0 ? [first, second] : [second, first];
      const actionGeneration = base + 90 + next(20);
      const action = next(2) === 0 ? undefined : { ...createAction, key: 'test-pending-key', generation: actionGeneration };
      const meta = {
        journalVersion: JOURNAL_VERSION, partitionId, lastGeneration: storedCounter,
        migrated: [`test-migrated-${sample}`], migratedKeys: [`test-migrated-key-${sample}`],
        revision: next(100), epoch: 'test-recovery-epoch', tombstones: [before[0], withMalformedHolds, damage, before[1]],
        ...(action && { action }),
      };
      const journals: Record<string, JournalRead> = next(3) === 0 ? {} : { 'test-live-key': live };
      if (action) journals[action.key] = { state: 'missing' };
      const evidence = [storedCounter, holdGeneration, damagedGeneration, journals['test-live-key'] ? journalGeneration : 0,
        action ? actionGeneration : 0];
      const read = await readMeta(meta, journals);
      expect(read, `seeded sample ${sample}`).toEqual({
        state: 'ok', meta: { ...meta, tombstones: before, lastGeneration: Math.max(...evidence) },
      });
      const broken = [
        frameText('{'),
        frameRecord({ ...active, current: { ...active.current, generation: Number.MAX_SAFE_INTEGER + 1 } }),
        frameRecord({ ...active, holds: [{ ...active.holds[0], generation: journalGeneration + 1 }] }),
        Promise.resolve(''),
      ][next(4)];
      const brokenRead = await decodeJournal(await broken!, partitionId, identity);
      expect(await readMeta(meta, { ...journals, 'test-broken-key': brokenRead }))
        .toMatchObject({ state: 'unrecoverable', reason: expect.stringContaining('generation history') });
      const conflicting = await readJournal({ ...active, entryId: 'other-entry' });
      expect(await readMeta(meta, { 'test-live-key': live, 'test-other-key': conflicting }))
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
