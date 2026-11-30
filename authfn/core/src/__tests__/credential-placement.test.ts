import { describe, expect, it } from 'vitest';
import type { ConditionalKVStoreAdapter } from '@superfunctions/db';
import {
  createAuthFnBearerIdentityResolver,
  createInMemoryAuthFnCredentialPlacementIndex,
  createStoreBackedAuthFnCredentialPlacementIndex,
  hashAuthFnCredential,
  type AuthFnCredentialPlacementIndex
} from '../core/credential-placement.js';
import { AuthFnConflictError } from '../core/errors.js';
import { createMemoryAtomicKVStore } from '../../../../packages/db/src/adapters/memory/index.js';

const T0 = Date.parse('2026-11-30T00:00:00.000Z');
const LATER = '2026-12-30T00:00:00.000Z';
const ADA_HASH = hashAuthFnCredential('test-bearer-ada');

interface Fixture {
  index: AuthFnCredentialPlacementIndex;
  clock: { now: number };
}

/** Conditional KV fixture that records TTLs but never expires keys, like an adapter whose cleanup lags. */
function createLaggingKv(): ConditionalKVStoreAdapter & { values: Map<string, string>; ttls: Map<string, number | undefined> } {
  const values = new Map<string, string>();
  const ttls = new Map<string, number | undefined>();
  return {
    values,
    ttls,
    async get(key) { return values.get(key) ?? null; },
    async set(input) { values.set(input.key, input.value); ttls.set(input.key, input.ttlSeconds); },
    async setIfAbsent(input) {
      // Yield first so concurrent claims interleave before the atomic step.
      await Promise.resolve();
      const existing = values.get(input.key);
      if (existing !== undefined) return { inserted: false, existing };
      values.set(input.key, input.value);
      ttls.set(input.key, input.ttlSeconds);
      return { inserted: true };
    },
    async compareAndSet(input) {
      const existing = values.get(input.key) ?? null;
      if (existing !== input.expected) return { updated: false, existing: existing ?? undefined };
      values.set(input.key, input.value);
      ttls.set(input.key, input.ttlSeconds);
      return { updated: true };
    },
    async delete(key) { values.delete(key); }
  };
}

const fixtures: Array<[string, () => Fixture]> = [
  ['in-memory', () => {
    const clock = { now: T0 };
    return { clock, index: createInMemoryAuthFnCredentialPlacementIndex({ now: () => new Date(clock.now) }) };
  }],
  ['conditional KV', () => {
    const clock = { now: T0 };
    return {
      clock,
      index: createStoreBackedAuthFnCredentialPlacementIndex(createLaggingKv(), { now: () => new Date(clock.now) })
    };
  }],
  // Evicts keys as soon as their TTL passes, like Cloudflare DO, DynamoDB and memory stores.
  ['TTL-honoring conditional KV', () => {
    const clock = { now: T0 };
    return {
      clock,
      index: createStoreBackedAuthFnCredentialPlacementIndex(
        createMemoryAtomicKVStore(() => clock.now),
        { now: () => new Date(clock.now) }
      )
    };
  }]
];

describe.each(fixtures)('AuthFn credential placement index (%s)', (_name, create) => {
  it('treats an identical repeated write as idempotent', async () => {
    const { index } = create();
    const write = { credentialHash: ADA_HASH, identityKey: 'person:ada', expiresAt: LATER };
    await expect(index.put(write)).resolves.toMatchObject({ status: 'inserted' });
    await expect(index.put({ ...write, expiresAt: new Date(LATER) })).resolves.toMatchObject({ status: 'unchanged' });
    await expect(index.resolve(ADA_HASH)).resolves.toEqual(write);
  });

  it('fails closed on a conflicting write and keeps the first identity', async () => {
    const { index } = create();
    await index.put({ credentialHash: ADA_HASH, identityKey: 'person:ada', expiresAt: LATER });
    await expect(index.put({ credentialHash: ADA_HASH, identityKey: 'person:mallory', expiresAt: LATER }))
      .rejects.toBeInstanceOf(AuthFnConflictError);
    await expect(index.put({ credentialHash: ADA_HASH, identityKey: 'person:ada', expiresAt: '2027-01-30T00:00:00.000Z' }))
      .rejects.toBeInstanceOf(AuthFnConflictError);
    await expect(index.resolve(ADA_HASH)).resolves.toMatchObject({ identityKey: 'person:ada', expiresAt: LATER });
  });

  it('lets exactly one of two concurrent conflicting claims win', async () => {
    const { index } = create();
    const results = await Promise.allSettled([
      index.put({ credentialHash: ADA_HASH, identityKey: 'person:ada', expiresAt: LATER }),
      index.put({ credentialHash: ADA_HASH, identityKey: 'person:mallory', expiresAt: LATER })
    ]);
    const winners = results.filter((result) => result.status === 'fulfilled');
    expect(winners).toHaveLength(1);
    const loser = results.find((result) => result.status === 'rejected') as PromiseRejectedResult;
    expect(loser.reason).toBeInstanceOf(AuthFnConflictError);
    const winner = (winners[0] as PromiseFulfilledResult<{ entry: { identityKey: string } }>).value.entry.identityKey;
    await expect(index.resolve(ADA_HASH)).resolves.toMatchObject({ identityKey: winner });
  });

  it('stops routing at expiry even though the stored entry remains', async () => {
    const { index, clock } = create();
    await index.put({ credentialHash: ADA_HASH, identityKey: 'person:ada', expiresAt: LATER });
    clock.now = Date.parse(LATER);
    await expect(index.resolve(ADA_HASH)).resolves.toBeNull();
    // The expired record still blocks a different identity from claiming the hash, long after expiry.
    await expect(index.put({ credentialHash: ADA_HASH, identityKey: 'person:mallory', expiresAt: '2027-01-30T00:00:00.000Z' }))
      .rejects.toBeInstanceOf(AuthFnConflictError);
    clock.now = Date.parse('2027-06-01T00:00:00.000Z');
    await expect(index.put({ credentialHash: ADA_HASH, identityKey: 'person:mallory', expiresAt: '2027-07-01T00:00:00.000Z' }))
      .rejects.toBeInstanceOf(AuthFnConflictError);
    await expect(index.resolve(ADA_HASH)).resolves.toBeNull();
  });

  it('retires idempotently, never for another identity, and never re-indexes a retired credential', async () => {
    const { index } = create();
    const write = { credentialHash: ADA_HASH, identityKey: 'person:ada', expiresAt: LATER };
    await expect(index.retire({ credentialHash: ADA_HASH, identityKey: 'person:ada' })).resolves.toEqual({ status: 'absent' });
    await index.put(write);
    await expect(index.retire({ credentialHash: ADA_HASH, identityKey: 'person:mallory' }))
      .rejects.toBeInstanceOf(AuthFnConflictError);
    await expect(index.resolve(ADA_HASH)).resolves.not.toBeNull();
    await expect(index.retire({ credentialHash: ADA_HASH, identityKey: 'person:ada' })).resolves.toEqual({ status: 'retired' });
    await expect(index.retire({ credentialHash: ADA_HASH, identityKey: 'person:ada' })).resolves.toEqual({ status: 'unchanged' });
    await expect(index.resolve(ADA_HASH)).resolves.toBeNull();
    await expect(index.put(write)).rejects.toBeInstanceOf(AuthFnConflictError);
    await expect(index.resolve(ADA_HASH)).resolves.toBeNull();
  });

  it('keeps a retired credential retired and owned after its expiry', async () => {
    const { index, clock } = create();
    await index.put({ credentialHash: ADA_HASH, identityKey: 'person:ada', expiresAt: LATER });
    await index.retire({ credentialHash: ADA_HASH, identityKey: 'person:ada' });
    clock.now = Date.parse('2027-06-01T00:00:00.000Z');
    const reindex = { credentialHash: ADA_HASH, expiresAt: '2027-07-01T00:00:00.000Z' };
    await expect(index.put({ ...reindex, identityKey: 'person:ada' })).rejects.toBeInstanceOf(AuthFnConflictError);
    await expect(index.put({ ...reindex, identityKey: 'person:mallory' })).rejects.toBeInstanceOf(AuthFnConflictError);
    await expect(index.retire({ credentialHash: ADA_HASH, identityKey: 'person:mallory' }))
      .rejects.toBeInstanceOf(AuthFnConflictError);
    await expect(index.retire({ credentialHash: ADA_HASH, identityKey: 'person:ada' })).resolves.toEqual({ status: 'unchanged' });
    await expect(index.resolve(ADA_HASH)).resolves.toBeNull();
  });

  it('confirms an identical retry after expiry without making the entry routable again', async () => {
    const { index, clock } = create();
    const write = { credentialHash: ADA_HASH, identityKey: 'person:ada', expiresAt: LATER };
    await index.put(write);
    clock.now = Date.parse('2027-06-01T00:00:00.000Z');
    await expect(index.put(write)).resolves.toEqual({ status: 'unchanged', entry: write });
    await expect(index.resolve(ADA_HASH)).resolves.toBeNull();
    // Only the identical accepted write is confirmed: conflicts and retired entries are still refused.
    await expect(index.put({ ...write, identityKey: 'person:mallory' })).rejects.toBeInstanceOf(AuthFnConflictError);
    await index.retire({ credentialHash: ADA_HASH, identityKey: 'person:ada' });
    await expect(index.put(write)).rejects.toBeInstanceOf(AuthFnConflictError);
    // A first write with an elapsed expiry never inserts.
    const graceHash = hashAuthFnCredential('test-bearer-grace');
    await expect(index.put({ credentialHash: graceHash, identityKey: 'person:grace', expiresAt: LATER }))
      .rejects.toMatchObject({ code: 'AUTHFN_VALIDATION_ERROR' });
    await expect(index.retire({ credentialHash: graceHash, identityKey: 'person:grace' })).resolves.toEqual({ status: 'absent' });
  });

  it.each([
    ['a raw credential instead of its hash', { credentialHash: 'test-bearer-ada', identityKey: 'person:ada', expiresAt: LATER }],
    ['an untrimmed identity key', { credentialHash: ADA_HASH, identityKey: ' person:ada', expiresAt: LATER }],
    ['an invalid expiry', { credentialHash: ADA_HASH, identityKey: 'person:ada', expiresAt: 'not-a-date' }],
    ['an expiry in the past', { credentialHash: ADA_HASH, identityKey: 'person:ada', expiresAt: '2026-11-29T00:00:00.000Z' }]
  ])('rejects %s', async (_label, write) => {
    const { index } = create();
    await expect(index.put(write)).rejects.toMatchObject({ code: 'AUTHFN_VALIDATION_ERROR' });
    await expect(index.resolve(ADA_HASH)).resolves.toBeNull();
  });
});

describe('AuthFn store-backed credential placement index', () => {
  it('uses its own keyspace, stores only the hash, and writes no adapter TTL that could drop the ownership fence', async () => {
    const kv = createLaggingKv();
    const index = createStoreBackedAuthFnCredentialPlacementIndex(kv, { now: () => new Date(T0) });
    await index.put({ credentialHash: ADA_HASH, identityKey: 'person:ada', expiresAt: LATER });
    const key = `authfn:credential-placement:${ADA_HASH}`;
    expect([...kv.values.keys()]).toEqual([key]);
    expect(kv.values.get(key)).not.toContain('test-bearer-ada');
    expect(kv.ttls.has(key)).toBe(true);
    expect(kv.ttls.get(key)).toBeUndefined();
    await index.retire({ credentialHash: ADA_HASH, identityKey: 'person:ada' });
    expect(kv.values.get(key)).toContain('retiredAt');
    expect(kv.ttls.get(key)).toBeUndefined();
  });

  it.each([
    ['an untrimmed', ' person:ada'],
    ['an overlong', `person:${'a'.repeat(600)}`],
    ['an empty', '']
  ])('does not route a stored record with %s identity key', async (_label, identityKey) => {
    const kv = createLaggingKv();
    const key = `authfn:credential-placement:${ADA_HASH}`;
    kv.values.set(key, JSON.stringify({ credentialHash: ADA_HASH, identityKey, expiresAt: LATER }));
    const index = createStoreBackedAuthFnCredentialPlacementIndex(kv, { now: () => new Date(T0) });
    await expect(index.resolve(ADA_HASH)).resolves.toBeNull();
    const resolveBearer = createAuthFnBearerIdentityResolver({ index });
    await expect(resolveBearer(new Request('https://account.example.com/mcp/demo', {
      headers: { authorization: 'Bearer test-bearer-ada' }
    }))).resolves.toBeNull();
    await expect(index.put({ credentialHash: ADA_HASH, identityKey: 'person:ada', expiresAt: LATER }))
      .rejects.toBeInstanceOf(AuthFnConflictError);
  });

  it('fails closed on an unreadable stored record', async () => {
    const kv = createLaggingKv();
    const key = `authfn:credential-placement:${ADA_HASH}`;
    kv.values.set(key, '{"identityKey":"person:mallory"}');
    const index = createStoreBackedAuthFnCredentialPlacementIndex(kv, { now: () => new Date(T0) });
    await expect(index.resolve(ADA_HASH)).resolves.toBeNull();
    await expect(index.put({ credentialHash: ADA_HASH, identityKey: 'person:ada', expiresAt: LATER }))
      .rejects.toBeInstanceOf(AuthFnConflictError);
    expect(kv.values.get(key)).toBe('{"identityKey":"person:mallory"}');
  });

  it('does not route a record stored under another credential hash', async () => {
    const kv = createLaggingKv();
    const other = hashAuthFnCredential('test-bearer-other');
    kv.values.set(`authfn:credential-placement:${ADA_HASH}`, JSON.stringify({
      credentialHash: other,
      identityKey: 'person:mallory',
      expiresAt: LATER
    }));
    const index = createStoreBackedAuthFnCredentialPlacementIndex(kv, { now: () => new Date(T0) });
    await expect(index.resolve(ADA_HASH)).resolves.toBeNull();
  });

  it('requires compare-and-set support', () => {
    const { compareAndSet: _omitted, ...store } = createLaggingKv();
    expect(() => createStoreBackedAuthFnCredentialPlacementIndex(store)).toThrow(/compareAndSet/);
  });
});

describe('createAuthFnBearerIdentityResolver', () => {
  async function seededResolver() {
    const clock = { now: T0 };
    const index = createInMemoryAuthFnCredentialPlacementIndex({ now: () => new Date(clock.now) });
    await index.put({ credentialHash: ADA_HASH, identityKey: 'person:ada', expiresAt: LATER });
    return createAuthFnBearerIdentityResolver({ index });
  }
  const request = (authorization?: string) => new Request('https://account.example.com/mcp/demo', {
    headers: authorization === undefined ? {} : { authorization }
  });

  it('returns a routing identity that can never claim initial placement', async () => {
    const resolve = await seededResolver();
    await expect(resolve(request('Bearer test-bearer-ada'))).resolves.toEqual({
      identityKey: 'person:ada',
      allowInitialPlacement: false
    });
    await expect(resolve(request('bearer test-bearer-ada'))).resolves.toMatchObject({ identityKey: 'person:ada' });
  });

  it.each([
    ['missing', undefined],
    ['another scheme', 'Basic test-bearer-ada'],
    ['an empty credential', 'Bearer '],
    ['two credentials', 'Bearer test-bearer-ada, Bearer test-bearer-ada'],
    ['illegal characters', 'Bearer test-bearer-ada!'],
    ['an oversized credential', `Bearer ${'a'.repeat(4097)}`],
    ['an unknown credential', 'Bearer test-bearer-unknown']
  ])('returns null for %s', async (_label, authorization) => {
    const resolve = await seededResolver();
    await expect(resolve(request(authorization))).resolves.toBeNull();
  });

  it('reports an unavailable index as retryable instead of as an unknown credential', async () => {
    const resolve = createAuthFnBearerIdentityResolver({
      index: {
        resolve: () => Promise.reject(new Error('store offline')),
        put: () => Promise.reject(new Error('unused')),
        retire: () => Promise.reject(new Error('unused'))
      }
    });
    await expect(resolve(request('Bearer test-bearer-ada'))).rejects.toMatchObject({
      code: 'AUTHFN_PLACEMENT_DIRECTORY_UNAVAILABLE',
      status: 503
    });
  });
});
