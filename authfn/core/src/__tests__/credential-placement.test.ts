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
    // The lingering expired record still blocks a different identity from claiming the hash.
    await expect(index.put({ credentialHash: ADA_HASH, identityKey: 'person:mallory', expiresAt: '2027-01-30T00:00:00.000Z' }))
      .rejects.toBeInstanceOf(AuthFnConflictError);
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
  it('uses its own keyspace, stores only the hash, and gives entries a TTL to their expiry', async () => {
    const kv = createLaggingKv();
    const index = createStoreBackedAuthFnCredentialPlacementIndex(kv, { now: () => new Date(T0) });
    await index.put({ credentialHash: ADA_HASH, identityKey: 'person:ada', expiresAt: LATER });
    const key = `authfn:credential-placement:${ADA_HASH}`;
    expect([...kv.values.keys()]).toEqual([key]);
    expect(kv.values.get(key)).not.toContain('test-bearer-ada');
    expect(kv.ttls.get(key)).toBe(30 * 24 * 60 * 60);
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
