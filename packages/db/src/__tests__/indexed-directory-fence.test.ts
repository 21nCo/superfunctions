import { describe, expect, it } from 'vitest';
import type { FencedIndexedDirectoryMutation } from '../adapter/types.js';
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
  });
}

contract('Memory indexed directory', memoryDirectoryFixture);
contract('Redis indexed directory', redisDirectoryFixture);
contract('DynamoDB indexed directory', dynamoDirectoryFixture);
contract('Cloudflare Durable Object indexed directory', durableObjectDirectoryFixture);

it.each([
  ['Redis', redisDirectoryFixture],
  ['DynamoDB', dynamoDirectoryFixture],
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

it.each(['CROSSSLOT', 'NOPERM'])('returns Redis query results when pruning fails with %s', async (error) => {
  const fixture = redisDirectoryFixture();
  const directory = fixture.open();
  const expired = write(0, 0, 'test-shared');
  const live = write(0, 0, 'test-shared', 'test-scope-b');
  await directory.put(expired.record!);
  await directory.put(live.record!);
  fixture.expireRecord(expired.key);
  const withoutPruning = fixture.open(undefined, async () => { throw new Error(error); });

  await expect(withoutPruning.query({ index: 'status', value: 'test-shared' })).resolves.toEqual({
    records: [live.record],
  });
  expect(fixture.indexMembers('status', 'test-shared')).toEqual([expired.key, live.key]);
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
