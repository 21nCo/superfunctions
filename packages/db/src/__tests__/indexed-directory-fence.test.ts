import { describe, expect, it } from 'vitest';
import type { FencedIndexedDirectoryMutation } from '../adapter/types.js';
import { cloudflareDurableObjectIndexedDirectoryStore } from '../adapters/cloudflare-do/index.js';
import { createMemoryIndexedDirectoryStore } from '../adapters/memory/stores.js';
import {
  dynamoDirectoryFixture,
  durableObjectDirectoryFixture,
  memoryDirectoryFixture,
  redisDirectoryFixture,
  type DirectoryFixture,
} from '../../test-support/indexed-directory-fence.js';

function write(generation: number, order: number, value: string | null, scope = 'test-scope-a'): FencedIndexedDirectoryMutation {
  const key = `${scope}:shared-logical-id`;
  return {
    key,
    scope,
    stamp: { generation, order },
    record: value === null ? null : { key, value, indexes: { status: value } },
  };
}

/** Redefine properties so that only their first reading returns the current value. */
function changeAfterFirstRead(target: object, later: Record<string, unknown>) {
  for (const [name, value] of Object.entries(later)) {
    let next = Reflect.get(target, name) as unknown;
    Object.defineProperty(target, name, {
      enumerable: true,
      get() {
        const current = next;
        next = value;
        return current;
      },
    });
  }
}

function pauseOnce() {
  let announce!: () => void;
  let resume!: () => void;
  const started = new Promise<void>((resolve) => { announce = resolve; });
  const ready = new Promise<void>((resolve) => { resume = resolve; });
  let paused = false;
  return {
    started,
    resume,
    async send(send: () => Promise<unknown>) {
      if (!paused) {
        paused = true;
        announce();
        await ready;
      }
      return send();
    },
  };
}

function contract(name: string, create: () => DirectoryFixture) {
  describe(name, () => {
    it('keeps a delayed write retired and an overlapping logical ID intact', async () => {
      const fixture = create();
      const live = fixture.open();
      const gate = pauseOnce();
      const delayed = fixture.open(gate.send);
      const old = write(1, 0, 'test-original');
      const neighbor = write(1, 0, 'test-original', 'test-scope-b');
      await expect(live.mutateFenced(old)).resolves.toBe('applied');
      await expect(live.mutateFenced(neighbor)).resolves.toBe('applied');
      const late = write(1, 99, 'test-delayed');
      const pending = delayed.mutateFenced(late);
      try {
        await gate.started;
        await expect(live.mutateFenced(write(2, 0, null))).resolves.toBe('applied');
      } finally {
        gate.resume();
      }
      await expect(pending).resolves.toBe('stale');
      expect(await live.get(old.key)).toBeNull();
      if (fixture.indexMembers) {
        expect(fixture.indexMembers('status', 'test-original')).toEqual([neighbor.key]);
        expect(fixture.indexMembers('status', 'test-delayed')).toEqual([]);
      }
      await expect(live.query({ index: 'status', value: 'test-original' })).resolves.toMatchObject({ records: [neighbor.record] });
      await expect(live.query({ index: 'status', value: 'test-delayed' })).resolves.toEqual({ records: [] });
    });

    it('keeps a newer record and all its index edges after a delayed delete', async () => {
      const fixture = create();
      const live = fixture.open();
      const gate = pauseOnce();
      const old = write(3, 900, 'test-old');
      await live.mutateFenced(old);
      const pending = fixture.open(gate.send).mutateFenced(write(3, 901, null));
      const latest = write(4, 0, 'test-new');
      latest.record!.indexes = { status: ['test-new', 'test-active', 'test-active'] };
      try {
        await gate.started;
        await expect(live.mutateFenced(latest)).resolves.toBe('applied');
      } finally {
        gate.resume();
      }
      await expect(pending).resolves.toBe('stale');
      await expect(live.get(old.key)).resolves.toMatchObject(latest.record!);
      for (const value of ['test-new', 'test-active']) {
        if (fixture.indexMembers) expect(fixture.indexMembers('status', value)).toEqual([old.key]);
        await expect(live.query({ index: 'status', value })).resolves.toMatchObject({ records: [latest.record] });
      }
      if (fixture.indexMembers) expect(fixture.indexMembers('status', 'test-old')).toEqual([]);
      await expect(live.query({ index: 'status', value: 'test-old' })).resolves.toEqual({ records: [] });
      await expect(live.mutateFenced({ ...write(5, 0, null), scope: 'test-scope-b' })).resolves.toBe('stale');
    });

    it('replays a committed delete after a lost response and reopening', async () => {
      const fixture = create();
      const live = fixture.open();
      const old = write(8, 4, 'test-removed');
      await live.mutateFenced(old);
      const deleteRequest = write(8, 5, null);
      const responseLost = fixture.open(async (send) => {
        await send();
        throw new Error('test response lost');
      });
      await expect(responseLost.mutateFenced(deleteRequest)).rejects.toThrow('test response lost');
      const reopened = fixture.reopen();
      await expect(reopened.mutateFenced(deleteRequest)).resolves.toBe('replayed');
      await expect(reopened.mutateFenced(old)).resolves.toBe('stale');
      await expect(reopened.get(old.key)).resolves.toBeNull();
      if (fixture.indexMembers) expect(fixture.indexMembers('status', 'test-removed')).toEqual([]);
      await expect(reopened.query({ index: 'status', value: 'test-removed' })).resolves.toEqual({ records: [] });
      await expect(reopened.mutateFenced(write(9, 0, 'test-recreated'))).resolves.toBe('applied');
    });

    it('adopts an unfenced record and can retry a failure before the atomic write', async () => {
      const fixture = create();
      const live = fixture.open();
      const legacy = write(0, 0, 'test-legacy');
      await live.put(legacy.record!);
      await expect(live.get(legacy.key)).resolves.toMatchObject(legacy.record!);
      await expect(live.query({ index: 'status', value: 'test-legacy' })).resolves.toMatchObject({ records: [legacy.record] });
      const draft = write(1, 0, 'test-fenced');
      const failed = fixture.open(async () => { throw new Error('test operation unsent'); });
      await expect(failed.mutateFenced(draft)).rejects.toThrow('test operation unsent');
      await expect(live.get(legacy.key)).resolves.toMatchObject(legacy.record!);
      await expect(live.mutateFenced(draft)).resolves.toBe('applied');
      await expect(live.mutateFenced(draft)).resolves.toBe('replayed');
      if (fixture.indexMembers) expect(fixture.indexMembers('status', 'test-legacy')).toEqual([]);
      await expect(live.get(draft.key)).resolves.toMatchObject(draft.record!);
    });

    it('stores the mutation as it was when called, whatever the caller changes later', async () => {
      const directory = create().open();
      const other = write(5, 0, 'test-other', 'test-scope-b');
      await directory.mutateFenced(other);
      const supplied = write(1, 0, 'test-supplied');
      const values = ['test-supplied'];
      supplied.record!.indexes = { status: values };
      const expected = structuredClone(supplied);

      const pending = directory.mutateFenced(supplied);
      values.push('test-late');
      Object.assign(supplied.record!, { key: other.key, value: 'test-late' });
      Object.assign(supplied.stamp, { generation: 9 });
      Object.assign(supplied, { key: other.key, scope: other.scope });

      await expect(pending).resolves.toBe('applied');
      await expect(directory.get(expected.key)).resolves.toMatchObject(expected.record!);
      await expect(directory.get(other.key)).resolves.toMatchObject(other.record!);
      await expect(directory.query({ index: 'status', value: 'test-supplied' })).resolves.toMatchObject({ records: [expected.record] });
      await expect(directory.query({ index: 'status', value: 'test-late' })).resolves.toEqual({ records: [] });
      await expect(directory.mutateFenced(expected)).resolves.toBe('replayed');
    });

    it('checks and stores the same single reading of every property', async () => {
      const directory = create().open();
      const supplied = write(1, 0, 'test-supplied');
      const expected = structuredClone(supplied);
      changeAfterFirstRead(supplied.stamp, { generation: Infinity, order: Infinity });
      changeAfterFirstRead(supplied.record!.indexes!, { status: 'test-late' });
      changeAfterFirstRead(supplied.record!, { key: 'test-late', value: 'test-late', indexes: {} });
      changeAfterFirstRead(supplied, { key: 'test-late', scope: 'test-late', stamp: null, record: null });

      await expect(directory.mutateFenced(supplied)).resolves.toBe('applied');
      await expect(directory.get(expected.key)).resolves.toMatchObject(expected.record!);
      await expect(directory.query({ index: 'status', value: 'test-supplied' })).resolves.toMatchObject({ records: [expected.record] });
      await expect(directory.mutateFenced(expected)).resolves.toBe('replayed');
      await expect(directory.mutateFenced(write(1, 1, 'test-next'))).resolves.toBe('applied');
    });

    it.each([
      ['key', { key: '' }],
      ['scope', { scope: '' }],
      ['missing stamp', { stamp: undefined }],
      ['generation', { stamp: { generation: Infinity, order: 0 } }],
      ['order', { stamp: { generation: 1, order: -1 } }],
      ['newKey', { newKey: 'yes' }],
      ['missing record', { record: undefined }],
      ['record key', { record: { key: 'test-other', value: 'test-value' } }],
      ['TTL', { ttlSeconds: '30' }],
      ['index value', { indexes: { status: 1 } }],
      ['index list entry', { indexes: { status: ['test-value', null] } }],
    ])('rejects an invalid %s before writing', async (_name, { ttlSeconds, indexes, ...change }: Record<string, unknown>) => {
      const directory = create().open();
      const mutation = write(1, 0, 'test-invalid');
      Object.assign(mutation.record!, ttlSeconds === undefined ? {} : { ttlSeconds }, indexes === undefined ? {} : { indexes });
      const { key } = mutation;
      await expect(directory.mutateFenced(Object.assign(mutation, change))).rejects.toThrow(TypeError);
      await expect(directory.get(key)).resolves.toBeNull();
    });
  });
}

contract('Memory indexed directory', memoryDirectoryFixture);
contract('Redis indexed directory', redisDirectoryFixture);
contract('DynamoDB indexed directory', dynamoDirectoryFixture);
contract('Cloudflare Durable Object indexed directory', durableObjectDirectoryFixture);

describe.each([
  ['Redis', redisDirectoryFixture],
  ['DynamoDB', dynamoDirectoryFixture],
  ['Cloudflare Durable Object', durableObjectDirectoryFixture],
] as const)('%s index entries from before the fence', (_name, create) => {
  it('never searches the store for a key declared new', async () => {
    const fixture = create();
    const directory = fixture.open();
    const created = write(1, 0, 'test-created');
    await expect(directory.mutateFenced({ ...created, newKey: true })).resolves.toBe('applied');
    await expect(directory.mutateFenced(write(1, 1, 'test-changed'))).resolves.toBe('applied');
    await expect(directory.mutateFenced(write(1, 2, null))).resolves.toBe('applied');
    expect(fixture.searches()).toBe(0);
    expect(fixture.indexMembers('status', 'test-created')).toEqual([]);
    expect(fixture.indexMembers('status', 'test-changed')).toEqual([]);
  });

  it.each([false, true])('defers the search from upserts to one delete (newKey: %s)', async (newKey) => {
    const fixture = create();
    const directory = fixture.open();
    const legacy = write(0, 0, 'test-orphan');
    await directory.put(legacy.record!);
    fixture.expireRecord(legacy.key);
    await directory.put(write(0, 0, 'test-legacy').record!);
    await expect(directory.mutateFenced({ ...write(1, 0, 'test-first'), newKey })).resolves.toBe('applied');
    await expect(directory.mutateFenced(write(1, 1, 'test-second'))).resolves.toBe('applied');
    expect(fixture.searches()).toBe(0);
    expect(fixture.indexMembers('status', 'test-legacy')).toEqual([]);
    expect(fixture.indexMembers('status', 'test-orphan')).toEqual([legacy.key]);

    await expect(fixture.reopen().mutateFenced(write(1, 2, null))).resolves.toBe('applied');
    expect(fixture.indexMembers('status', 'test-orphan')).toEqual([]);
    expect(fixture.indexMembers('status', 'test-second')).toEqual([]);
    await directory.mutateFenced(write(2, 0, 'test-again'));
    await directory.mutateFenced(write(2, 1, null));
    expect(fixture.searches()).toBe(1);
  });
});

it.each([
  ['Redis', redisDirectoryFixture],
  ['DynamoDB', dynamoDirectoryFixture],
  ['Cloudflare Durable Object', durableObjectDirectoryFixture],
] as const)('%s removes a legacy record’s remaining index entries after payload expiry', async (_name, create) => {
  const fixture = create();
  const directory = fixture.open();
  const legacy = write(0, 0, 'test-expired');
  const neighbor = write(0, 0, 'test-expired', 'test-scope-b');
  await directory.put(legacy.record!);
  await directory.put(neighbor.record!);
  fixture.expireRecord(legacy.key);
  expect(fixture.indexMembers('status', 'test-expired')).toEqual([legacy.key, neighbor.key]);

  const deletion = write(1, 0, null);
  await expect(directory.mutateFenced(deletion)).resolves.toBe('applied');
  await expect(fixture.reopen().mutateFenced(deletion)).resolves.toBe('replayed');
  expect(fixture.indexMembers('status', 'test-expired')).toEqual([neighbor.key]);
});

it('keeps Memory index values isolated from both the writer and readers', async () => {
  const directory = memoryDirectoryFixture().open();
  const mutation = write(1, 0, 'test-value');
  const supplied = ['test-original'];
  mutation.record!.indexes = { status: supplied };
  await expect(directory.mutateFenced(mutation)).resolves.toBe('applied');
  supplied.push('test-uncommitted');
  const record = await directory.get(mutation.key);
  (record!.indexes!.status as string[]).splice(0);
  await expect(directory.query({ index: 'status', value: 'test-original' })).resolves.toMatchObject({
    records: [{ indexes: { status: ['test-original'] } }],
  });
  await expect(directory.query({ index: 'status', value: 'test-uncommitted' })).resolves.toEqual({ records: [] });
});

it('keeps a newer Memory delete that starts while the clock is read for a TTL', async () => {
  const deletion = write(2, 0, null);
  let nested: Promise<unknown> | undefined;
  const directory = createMemoryIndexedDirectoryStore(() => {
    nested ??= directory.mutateFenced(deletion);
    return 0;
  });
  const older = write(1, 0, 'test-older');
  older.record!.ttlSeconds = 30;

  await expect(directory.mutateFenced(older)).resolves.toBe('stale');
  await expect(nested).resolves.toBe('applied');
  await expect(directory.get(older.key)).resolves.toBeNull();
  await expect(directory.mutateFenced(deletion)).resolves.toBe('replayed');
});

it.each([
  ['Redis', redisDirectoryFixture],
  ['Cloudflare Durable Object', durableObjectDirectoryFixture],
] as const)('%s preserves live memberships when logical index pairs share a key', async (_name, create) => {
  const fixture = create();
  const directory = fixture.open();
  const first = write(1, 0, 'region:eu');
  const second = write(1, 0, 'test-other', 'test-scope-b');
  second.record!.indexes = { 'status:region': ['eu'] };
  await expect(directory.mutateFenced(first)).resolves.toBe('applied');
  await expect(directory.mutateFenced(second)).resolves.toBe('applied');

  const firstQuery = { index: 'status', value: 'region:eu' };
  const secondQuery = { index: 'status:region', value: 'eu' };
  await expect(directory.query(firstQuery)).resolves.toEqual({ records: [first.record] });
  await expect(directory.query(secondQuery)).resolves.toEqual({ records: [second.record] });
  await expect(directory.query(firstQuery)).resolves.toEqual({ records: [first.record] });
  expect(fixture.indexMembers(firstQuery.index, firstQuery.value)).toEqual([first.key, second.key]);
});

it('keeps the index entries of a Redis directory with a nested prefix', async () => {
  const fixture = redisDirectoryFixture();
  const outer = fixture.open();
  const nestedPrefix = 'dir:index:nested:';
  const nested = fixture.open(undefined, undefined, nestedPrefix);
  const legacy = write(0, 0, 'test-shared');
  await outer.put(legacy.record!);
  await nested.put(legacy.record!);

  await expect(outer.mutateFenced(write(1, 0, null))).resolves.toBe('applied');
  expect(fixture.indexMembers('status', 'test-shared')).toEqual([]);
  await expect(nested.query({ index: 'status', value: 'test-shared' })).resolves.toEqual({ records: [legacy.record] });

  await expect(nested.mutateFenced(write(1, 0, null))).rejects.toThrow('cannot attribute legacy directory indexes');
  await expect(nested.get(legacy.key)).resolves.toEqual(legacy.record);
});

it.each(['outer', 'nested'] as const)('rejects ambiguous fenced index writes from the %s Redis directory', async (side) => {
  const fixture = redisDirectoryFixture();
  const outer = fixture.open();
  const nested = fixture.open(undefined, undefined, 'dir:index:status:');
  const regularValue = 'test-active';
  const outerValue = `dir:index:status:${regularValue}`;
  const [writer, value, neighbor, neighborValue] = side === 'outer'
    ? [outer, outerValue, nested, regularValue] as const
    : [nested, regularValue, outer, outerValue] as const;
  const previous = write(0, 0, neighborValue);
  await neighbor.put(previous.record!);

  // Querying the other prefix must also leave the legacy membership in place.
  await expect(writer.query({ index: 'status', value })).resolves.toEqual({ records: [] });
  const mutation = write(2, 0, value);
  await expect(writer.mutateFenced({ ...mutation, newKey: true })).rejects.toThrow('overlapping prefixes');
  await expect(writer.get(mutation.key)).resolves.toBeNull();
  await expect(writer.mutateFenced({ ...write(1, 0, null), newKey: true })).resolves.toBe('applied');
  await expect(neighbor.query({ index: 'status', value: neighborValue })).resolves.toEqual({ records: [previous.record] });
  expect(fixture.searches()).toBe(0);
});

it('uses the legacy Redis command set for ordinary directory writes', async () => {
  const fixture = redisDirectoryFixture();
  const allowed = new Set(['GET', 'SET', 'EXPIRE', 'DEL', 'SADD', 'SREM']);
  const directory = fixture.open(undefined, undefined, '', (args, send) => {
    if (!allowed.has(args[0]!) || (args[0] === 'SET' && args.slice(3).some((option) => option !== 'NX'))) {
      throw new Error('Redis command unavailable');
    }
    return send();
  });
  const initial = write(0, 0, 'test-previous').record!;
  const next = { ...write(0, 0, 'test-current').record!, ttlSeconds: 30 };

  await directory.put(initial);
  await expect(directory.update(next)).resolves.toEqual(next);
  expect(fixture.indexMembers('status', initial.value)).toEqual([]);
  await directory.delete(next.key);
  expect(fixture.indexMembers('status', next.value)).toEqual([]);
  await expect(directory.putIfAbsent(next)).resolves.toEqual({ inserted: true });
  await expect(directory.get(next.key)).resolves.toEqual(next);
  // Scripts are refused too, so none of the writes above can have used one.
  await expect(directory.mutateFenced(write(1, 0, 'test-fenced'))).rejects.toThrow('Redis command unavailable');
  await expect(directory.get(next.key)).resolves.toEqual(next);
});

it('claims a fresh Redis key with insert-only permissions', async () => {
  const fixture = redisDirectoryFixture();
  const allowed = new Set(['SET', 'EXPIRE', 'SADD']);
  const directory = fixture.open(undefined, undefined, '', (args, send) => {
    if (!allowed.has(args[0]!)) throw new Error('Redis command unavailable');
    return send();
  });
  const record = { ...write(0, 0, 'test-claimed').record!, ttlSeconds: 30 };

  await expect(directory.putIfAbsent(record)).resolves.toEqual({ inserted: true });
  await expect(fixture.open().get(record.key)).resolves.toEqual(record);
  expect(fixture.indexMembers('status', record.value)).toEqual([record.key]);
});

it.each(['delete', 'update'] as const)('keeps the membership of a write after a Redis %s commits', async (operation) => {
  const fixture = redisDirectoryFixture();
  const live = fixture.open();
  const gate = pauseOnce();
  const delayed = fixture.open(undefined, undefined, '', async (args, send) => {
    const result = send();
    if (['DEL', 'GETDEL', 'SET'].includes(args[0]!)) await gate.send(async () => result);
    return result;
  });
  const original = write(0, 0, 'test-indexed').record!;
  await live.put(original);
  const pending = operation === 'delete'
    ? delayed.delete(original.key)
    : delayed.update(write(0, 0, 'test-replaced').record!);
  const latest = { ...original, value: 'test-latest' };
  try {
    await gate.started;
    if (operation === 'delete') {
      await expect(live.putIfAbsent(latest)).resolves.toEqual({ inserted: true });
    } else {
      await live.put(latest);
    }
  } finally {
    gate.resume();
    await pending;
  }
  await expect(live.query({ index: 'status', value: original.value })).resolves.toEqual({ records: [latest] });
});

it('preserves a Redis fence through ordinary writes, ordinary deletes and payload expiry', async () => {
  const fixture = redisDirectoryFixture();
  const directory = fixture.open();
  const old = write(1, 0, 'test-old');
  const deletion = write(2, 0, null);
  await expect(directory.mutateFenced(deletion)).resolves.toBe('applied');
  await expect(directory.putIfAbsent(old.record!)).resolves.toEqual({ inserted: true });
  await expect(directory.putIfAbsent(old.record!)).resolves.toEqual({ inserted: false, existing: old.record });
  await directory.update(write(2, 1, 'test-update').record!);
  await directory.delete(old.key);
  await expect(directory.get(old.key)).resolves.toBeNull();
  await directory.put(old.record!);
  fixture.expireRecord(old.key);
  const reopened = fixture.reopen();
  await expect(reopened.get(old.key)).resolves.toBeNull();
  await expect(reopened.mutateFenced(old)).resolves.toBe('stale');
  await expect(reopened.mutateFenced(deletion)).resolves.toBe('replayed');
  await expect(reopened.mutateFenced(write(3, 0, null))).resolves.toBe('applied');
  expect(fixture.indexMembers('status', 'test-old')).toEqual([]);
});

it.each([
  ['test-dir:index:', ''],
  ['test-dir:index:status:active', 'cannot attribute legacy directory indexes'],
])('handles an expired Redis membership at %s according to its ownership', async (value, error) => {
  const fixture = redisDirectoryFixture();
  const directory = fixture.open();
  const legacy = write(0, 0, value);
  await directory.put(legacy.record!);
  fixture.expireRecord(legacy.key);
  const deletion = write(2, 0, null);
  const result = directory.mutateFenced(deletion);
  if (error) {
    await expect(result).rejects.toThrow(error);
    expect(fixture.indexMembers('status', value)).toEqual([legacy.key]);
    await expect(directory.mutateFenced(write(1, 0, 'test-retry'))).resolves.toBe('applied');
  } else {
    await expect(result).resolves.toBe('applied');
    expect(fixture.indexMembers('status', value)).toEqual([]);
  }
});

it('removes legacy Durable Object index entries beyond the first page', async () => {
  const fixture = durableObjectDirectoryFixture();
  const directory = fixture.open();
  const legacy = write(0, 0, 'test-wide');
  const values = Array.from({ length: 300 }, (_, index) => `test-index-${index}`);
  legacy.record!.indexes = { status: values };
  await directory.put(legacy.record!);
  fixture.expireRecord(legacy.key);
  await expect(directory.mutateFenced(write(1, 0, null))).resolves.toBe('applied');
  expect(values.flatMap((value) => fixture.indexMembers('status', value))).toEqual([]);
});

it.each(['CROSSSLOT', 'NOPERM'])('returns only live Redis records and keeps memberships when pruning fails with %s', async (error) => {
  const fixture = redisDirectoryFixture();
  const directory = fixture.open();
  const expired = write(0, 0, 'test-shared');
  const live = write(0, 0, 'test-shared', 'test-scope-b');
  await directory.put(expired.record!);
  await directory.put(live.record!);
  fixture.expireRecord(expired.key);
  const withoutPruning = fixture.open(undefined, async () => { throw new Error(error); });

  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(withoutPruning.query({ index: 'status', value: 'test-shared' })).resolves.toEqual({
      records: [live.record],
    });
    expect(fixture.indexMembers('status', 'test-shared')).toEqual([expired.key, live.key]);
  }
});

it('keeps a Redis record visible when an ordinary write recreates it during a cross-slot cleanup', async () => {
  const fixture = redisDirectoryFixture();
  const live = fixture.open();
  const record = write(0, 0, 'test-shared').record!;
  await live.put(record);
  fixture.expireRecord(record.key);
  const crossSlot = fixture.open(undefined, async () => {
    await live.put(record);
    throw new Error('CROSSSLOT');
  });

  const query = { index: 'status', value: 'test-shared' };
  await expect(crossSlot.query(query)).resolves.toEqual({ records: [] });
  await expect(live.query(query)).resolves.toEqual({ records: [record] });
});

it('checks Redis entries at the same time after a cross-slot batch and removes those that share the index slot', async () => {
  const fixture = redisDirectoryFixture();
  const directory = fixture.open();
  const scopes = ['test-same-slot-a', 'test-other-slot', 'test-same-slot-b'];
  const records = scopes.map((scope) => write(0, 0, 'test-shared', scope).record!);
  for (const record of records) {
    await directory.put(record);
    fixture.expireRecord(record.key);
  }
  let running = 0;
  let mostRunning = 0;
  const clustered = fixture.open(undefined, undefined, '', async (args, send) => {
    if (args[0] !== 'EVAL') return send();
    mostRunning = Math.max(mostRunning, ++running);
    await new Promise((resolve) => { setTimeout(resolve, 5); });
    running -= 1;
    if (args.some((arg) => arg.startsWith('dir:record:test-other-slot'))) throw new Error('CROSSSLOT');
    return send();
  });

  await expect(clustered.query({ index: 'status', value: 'test-shared' })).resolves.toEqual({ records: [] });
  expect(fixture.indexMembers('status', 'test-shared')).toEqual([records[1]!.key]);
  expect(mostRunning).toBe(records.length);
});

it.each([
  ['fenced upsert', 'test-proto-index'],
  ['put', ['test-proto-index', 'test-second-index']],
  ['putIfAbsent', 'test-proto-index'],
] as const)('preserves an own __proto__ index through DynamoDB %s and fenced deletion', async (operation, value) => {
  const fixture = dynamoDirectoryFixture();
  const directory = fixture.open();
  const mutation = { ...write(1, 0, 'test-record'), newKey: true };
  const record = mutation.record!;
  record.indexes = { ...record.indexes, ['__proto__']: value };
  const query = { index: '__proto__', value: 'test-proto-index' };

  if (operation === 'fenced upsert') {
    await expect(directory.mutateFenced(mutation)).resolves.toBe('applied');
  } else {
    await directory[operation](record);
  }

  const reopened = fixture.reopen();
  const stored = await reopened.get(record.key);
  expect(Object.getOwnPropertyDescriptor(stored!.indexes, query.index)?.value).toEqual(value);
  await expect(reopened.query(query)).resolves.toEqual({ records: [record] });
  if (operation === 'fenced upsert') {
    await expect(reopened.mutateFenced(mutation)).resolves.toBe('replayed');
    await expect(reopened.query(query)).resolves.toEqual({ records: [record] });
    await expect(reopened.mutateFenced({ ...mutation, stamp: { generation: 1, order: 1 } })).resolves.toBe('applied');
    await expect(reopened.query(query)).resolves.toEqual({ records: [record] });
  }

  await expect(reopened.mutateFenced(write(2, 0, null))).resolves.toBe('applied');
  await expect(reopened.get(record.key)).resolves.toBeNull();
  expect(fixture.indexMembers(query.index, query.value)).toEqual([]);
  expect(fixture.indexMembers(query.index, 'test-second-index')).toEqual([]);
});

it('retries a DynamoDB transaction conflict and observes the winner’s stamp', async () => {
  const fixture = dynamoDirectoryFixture();
  const winner = write(2, 0, 'test-winner');
  const directory = fixture.open(async () => {
    await fixture.open().mutateFenced(winner);
    throw Object.assign(new Error('test transaction conflict'), {
      name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'TransactionConflict' }],
    });
  });

  await expect(directory.mutateFenced(write(1, 0, null))).resolves.toBe('stale');
  await expect(directory.get(winner.key)).resolves.toMatchObject(winner.record!);
});

it('reads the winner’s stamp after a DynamoDB transaction is cancelled by the fence condition', async () => {
  const fixture = dynamoDirectoryFixture();
  const winner = write(2, 0, 'test-winner');
  let cancelled: unknown;
  const directory = fixture.open(async (send) => {
    await fixture.open().mutateFenced(winner);
    return send().catch((error: unknown) => {
      cancelled = error;
      throw error;
    });
  });

  await expect(directory.mutateFenced(write(1, 0, null))).resolves.toBe('stale');
  expect(cancelled).toMatchObject({
    name: 'TransactionCanceledException',
    CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }],
  });
});

it('counts only the DynamoDB index edges that change', async () => {
  const fixture = dynamoDirectoryFixture();
  const directory = fixture.open();
  const values = Array.from({ length: 197 }, (_, index) => `test-index-${index}`);
  const upsert = (order: number, status: string[]) => {
    const mutation = write(1, order, 'test-wide');
    mutation.record!.indexes = { status };
    return directory.mutateFenced(mutation);
  };
  const { key } = write(1, 0, null);

  await expect(upsert(0, values.slice(0, 98))).resolves.toBe('applied');
  await expect(upsert(1, values.slice(0, 99))).resolves.toBe('applied');
  await expect(upsert(2, values.slice(1, 100))).resolves.toBe('applied');
  expect(values.filter((value) => fixture.indexMembers('status', value).includes(key))).toEqual(values.slice(1, 100));
  await expect(upsert(3, values.slice(1, 197))).resolves.toBe('applied');
  await expect(upsert(4, [])).rejects.toThrow('98 distinct changed index edges');
  await expect(upsert(5, values.slice(0, 98))).rejects.toThrow('98 distinct changed index edges');
  await expect(upsert(6, values.slice(99, 197))).resolves.toBe('applied');
  await expect(directory.mutateFenced(write(1, 7, null))).resolves.toBe('applied');
  expect(values.flatMap((value) => fixture.indexMembers('status', value))).toEqual([]);
});

it.each([
  [60, undefined],
  [undefined, 60],
  [60, 6000],
])('moves the expiration of a kept DynamoDB index edge from a TTL of %s to %s', async (before, after) => {
  const fixture = dynamoDirectoryFixture();
  const directory = fixture.open();
  const withTtl = (order: number, ttlSeconds?: number) => {
    const mutation = write(1, order, 'test-kept');
    return { ...mutation, record: { ...mutation.record!, ttlSeconds } };
  };
  const { key } = write(1, 0, null);
  await directory.mutateFenced(withTtl(0, before));
  const previous = fixture.edgeExpiry('status', 'test-kept', key);
  await expect(directory.mutateFenced(withTtl(1, after))).resolves.toBe('applied');
  const current = fixture.edgeExpiry('status', 'test-kept', key);
  if (after === undefined) expect(current).toBeUndefined();
  else expect(current).toBeGreaterThan(Number(previous ?? 0));
});

it('restores a DynamoDB index edge that an ordinary write removes during a fenced upsert', async () => {
  const fixture = dynamoDirectoryFixture();
  const live = fixture.open();
  await live.mutateFenced(write(1, 0, 'test-kept'));
  let interrupted = false;
  const directory = fixture.open(async (send) => {
    if (!interrupted) {
      interrupted = true;
      await live.put(write(0, 0, 'test-moved').record!);
    }
    return send();
  });
  const latest = write(1, 1, 'test-kept');

  await expect(directory.mutateFenced(latest)).resolves.toBe('applied');
  await expect(live.query({ index: 'status', value: 'test-kept' })).resolves.toEqual({ records: [latest.record] });
  expect(fixture.indexMembers('status', 'test-moved')).toEqual([]);
});

it('refuses a DynamoDB fenced delete that exceeds the transaction action limit before changing state', async () => {
  const fixture = dynamoDirectoryFixture();
  const directory = fixture.open();
  const legacy = write(0, 0, 'test-wide');
  const indexes = Array.from({ length: 99 }, (_, index) => `test-index-${index}`);
  legacy.record!.indexes = { status: indexes };
  await directory.put(legacy.record!);
  const deletion = write(1, 0, null);
  await expect(directory.mutateFenced(deletion)).rejects.toThrow('98 distinct changed index edges');
  await expect(directory.get(legacy.key)).resolves.toMatchObject(legacy.record!);
  expect(fixture.indexMembers('status', indexes[0]!)).toEqual([legacy.key]);
  await directory.update({ ...legacy.record!, indexes: { status: indexes.slice(1) } });
  await expect(directory.mutateFenced(deletion)).resolves.toBe('applied');
});

it.each([
  ['no result, as an older version does', { ok: true }],
  ['an empty result', { ok: true, data: null }],
  ['an unknown result', { ok: true, data: 'test-unknown' }],
])('rejects a fenced mutation when the Durable Object answers success with %s', async (_name, response) => {
  const directory = cloudflareDurableObjectIndexedDirectoryStore({
    idFromName: (name) => name,
    get: () => ({ fetch: async () => Response.json(response) }),
  });
  await expect(directory.mutateFenced(write(1, 0, null))).rejects.toThrow('did not confirm the fenced directory mutation');
});

it('rolls back the Durable Object payload and index changes when the guard write fails', async () => {
  const fixture = durableObjectDirectoryFixture();
  const live = fixture.open();
  const old = write(1, 0, 'test-restored');
  const deletion = write(2, 0, null);
  await live.mutateFenced(old);
  fixture.rejectFenceWrite(old.key);
  await expect(live.mutateFenced(deletion)).rejects.toThrow('test storage write rejected');
  expect(fixture.indexMembers('status', 'test-restored')).toEqual([old.key]);
  await expect(live.get(old.key)).resolves.toEqual(old.record);
  await expect(live.mutateFenced(deletion)).resolves.toBe('applied');
});

it('keeps a Redis index edge recreated after a query read a stale record', async () => {
  const fixture = redisDirectoryFixture();
  const live = fixture.open();
  const old = write(1, 1, 'test-index');
  await live.mutateFenced(old);
  fixture.expireRecord(old.key);
  const gate = pauseOnce();
  const query = { index: 'status', value: 'test-index' };
  const pending = fixture.open(undefined, gate.send).query(query);
  const recreated = write(2, 0, 'test-index');
  try {
    await gate.started;
    await expect(live.mutateFenced(recreated)).resolves.toBe('applied');
  } finally {
    gate.resume();
  }
  await expect(pending).resolves.toEqual({ records: [] });
  await expect(live.query(query)).resolves.toEqual({ records: [recreated.record] });
});
