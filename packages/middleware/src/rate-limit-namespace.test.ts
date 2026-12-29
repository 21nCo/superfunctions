import { describe, expect, it, vi } from 'vitest';
import type { AtomicKVStoreAdapter, KVStoreAdapter } from '@superfunctions/db';
import { createMemoryAtomicKVStore, memoryAdapter } from '@superfunctions/db/adapters';
import { createInMemoryKVStore, createRateLimiter, type RateLimitConfig } from './rate-limit.js';

const base = { windowMs: 60_000, maxRequests: 2, now: () => 0 };

/** Records the key of every store call, in order. */
function recordKeys<T extends KVStoreAdapter>(store: T): { store: T; keys: string[] } {
  const keys: string[] = [];
  for (const method of ['get', 'set', 'delete', 'incr', 'compareAndSet'] as const) {
    const target = store as unknown as Record<string, (input: string | { key: string }) => unknown>;
    const original = target[method];
    if (!original) continue;
    vi.spyOn(target, method).mockImplementation((input) => {
      keys.push(typeof input === 'string' ? input : input.key);
      return original.call(store, input);
    });
  }
  return { store, keys };
}

type Path = [name: string, setup: () => { config: RateLimitConfig; keys: string[] }, prefix: string, suffix: string];

const viaPersistence = (overrides: Partial<RateLimitConfig> = {}) => () => {
  const { store, keys } = recordKeys(createInMemoryKVStore(() => 0));
  return { config: { ...base, persistence: store, ...overrides }, keys };
};
const viaAtomic = (overrides: Partial<RateLimitConfig> = {}) => () => {
  const { store, keys } = recordKeys(createMemoryAtomicKVStore(() => 0));
  return { config: { ...base, atomicStore: store, ...overrides }, keys };
};

const paths: Path[] = [
  ['fixed window, persistence', viaPersistence(), 'ratelimit:', ''],
  ['sliding window, persistence', viaPersistence({ algorithm: 'sliding-window' }), 'ratelimit:', ''],
  ['token bucket, persistence', viaPersistence({ algorithm: 'token-bucket' }), 'ratelimit:', ''],
  ['fixed window, atomic', viaAtomic(), 'ratelimit:', ''],
  ['sliding window, atomic', viaAtomic({ algorithm: 'sliding-window' }), 'ratelimit:', ''],
  ['token bucket, atomic', viaAtomic({ algorithm: 'token-bucket' }), 'ratelimit:', ''],
  ['epoch, atomic', viaAtomic({ fixedWindowAlignment: 'epoch' }), 'ratelimit-epoch:', ':epoch:60000:0'],
  ['custom prefix', viaPersistence({ keyPrefix: 'custom:' }), 'custom:', ''],
];
const inMemory: Path = ['fixed window, in memory', () => ({ config: base, keys: [] }), 'ratelimit:', ''];

describe('rate-limit namespaces', () => {
  it.each(paths)('keeps the storage key without a namespace: %s', async (_name, setup, prefix, suffix) => {
    const { config, keys } = setup();
    const limiter = createRateLimiter(config);
    for (const run of [
      () => limiter.check({ key: 'user' }),
      () => limiter.check({ key: 'user', namespace: undefined }),
      () => limiter.checkMany({ keys: ['user'] }),
      () => limiter.reset('user'),
      () => limiter.reset({ key: 'user' }),
    ]) {
      keys.length = 0;
      await run();
      expect([...new Set(keys)]).toEqual([`${prefix}user${suffix}`]);
    }
  });

  it('keeps counting a counter stored before namespaces existed', async () => {
    const persistence = createInMemoryKVStore(() => 0);
    await persistence.set({ key: 'ratelimit:user', value: '{"count":2,"windowStart":0,"expiresAt":60000}' });
    const limiter = createRateLimiter({ ...base, persistence });
    expect((await limiter.check({ key: 'user' })).allowed).toBe(false);
    expect((await limiter.check({ key: 'user', namespace: 'acme' })).allowed).toBe(true);
  });

  it.each(paths)('puts the namespace in front of the prefix: %s', async (_name, setup, prefix, suffix) => {
    const { config, keys } = setup();
    const limiter = createRateLimiter(config);
    await limiter.check({ key: 'user', namespace: 'acme' });
    await limiter.checkMany({ keys: ['user'], namespace: 'acme' });
    await limiter.reset({ key: 'user', namespace: 'acme' });
    expect([...new Set(keys)]).toEqual([`@ns:4:acme:${prefix}user${suffix}`]);
  });

  it.each([inMemory, ...paths])('counts and resets one bucket only: %s', async (_name, setup) => {
    const limiter = createRateLimiter(setup().config);
    const buckets = [{ key: 'user' }, { key: 'user', namespace: 'a' }, { key: 'user', namespace: 'b' }];
    const exhaust = async (bucket: { key: string; namespace?: string }) => {
      expect((await limiter.check(bucket)).allowed).toBe(true);
      expect((await limiter.check(bucket)).allowed).toBe(true);
      expect((await limiter.check(bucket)).allowed).toBe(false);
    };
    for (const bucket of buckets) await exhaust(bucket);

    for (const cleared of buckets) {
      for (let repeat = 0; repeat < 2; repeat += 1) {
        await expect(limiter.reset(cleared)).resolves.toBeUndefined();
      }
      for (const other of buckets.filter((bucket) => bucket !== cleared)) {
        expect((await limiter.check(other)).allowed).toBe(false);
      }
      await exhaust(cleared);
    }
  });

  it('counts and resets namespaces apart through a database adapter', async () => {
    const limiter = createRateLimiter({ ...base, maxRequests: 1, persistence: memoryAdapter() });
    for (const namespace of ['a', 'b']) expect((await limiter.check({ key: 'user', namespace })).allowed).toBe(true);
    await limiter.reset({ key: 'user', namespace: 'a' });
    await limiter.reset({ key: 'user', namespace: 'a' });
    expect((await limiter.check({ key: 'user', namespace: 'b' })).allowed).toBe(false);
    expect((await limiter.check({ key: 'user', namespace: 'a' })).allowed).toBe(true);
  });

  it.each([inMemory, ...paths])('keeps forged keys apart: %s', async (_name, setup, prefix, suffix) => {
    const limiter = createRateLimiter({ ...setup().config, maxRequests: 1 });
    const buckets = [
      { key: 'user', namespace: 'acme' },
      { key: `@ns:4:acme:${prefix}user` },
      ...(suffix ? [{ key: `@ns:4:acme:${prefix}user${suffix}` }] : []),
      { key: `4:acme:${prefix}user` },
      { key: 'acme:user' },
      { key: `@ns:4:acme:${prefix}user`, namespace: 'acme' },
      { key: 'user', namespace: `acme:${prefix}` },
      { key: `${prefix}user`, namespace: 'acme' },
      { key: 'user', namespace: '4:acme' },
      { key: 'user', namespace: 'ACME' },
      { key: 'user', namespace: '^acme' },
      { key: 'user', namespace: '^a^c^m^e' },
      { key: 'b:c', namespace: 'a' },
      { key: 'c', namespace: 'a:b' },
      { key: `x:${prefix}user`, namespace: 'a' },
      { key: 'user', namespace: `a:${prefix}x` },
    ];
    for (const bucket of buckets) expect((await limiter.check(bucket)).allowed, JSON.stringify(bucket)).toBe(true);
    for (const bucket of buckets) expect((await limiter.check(bucket)).allowed, JSON.stringify(bucket)).toBe(false);
  });

  it('refuses an invalid namespace before any store call', async () => {
    const { config, keys } = viaPersistence()();
    const limiter = createRateLimiter(config);
    for (const invalid of ['', ' ', 'a b', 'a\n', '\0', 'é', 'x'.repeat(129), null, 4, {}, ['a']]) {
      const namespace = invalid as string;
      await expect(limiter.check({ key: 'user', namespace })).rejects.toThrow('RATE_LIMIT_NAMESPACE_INVALID');
      await expect(limiter.checkMany({ keys: [], namespace })).rejects.toThrow('RATE_LIMIT_NAMESPACE_INVALID');
      await expect(limiter.reset({ key: 'user', namespace })).rejects.toThrow('RATE_LIMIT_NAMESPACE_INVALID');
    }
    expect(keys).toEqual([]);
    expect((await limiter.check({ key: 'user', namespace: '~'.repeat(128) })).allowed).toBe(true);
  });

  it('keeps namespaces that differ only in case apart in a store that ignores case', async () => {
    const inner = createInMemoryKVStore(() => 0);
    const persistence: KVStoreAdapter = {
      get: (key) => inner.get(key.toLowerCase()),
      set: (input) => inner.set({ ...input, key: input.key.toLowerCase() }),
      delete: (key) => inner.delete(key.toLowerCase()),
    };
    const limiter = createRateLimiter({ ...base, maxRequests: 1, persistence });
    const buckets = ['a', 'A', '^a', '^A', '^^a'].map((namespace) => ({ key: 'user', namespace }));
    for (const bucket of buckets) expect((await limiter.check(bucket)).allowed, bucket.namespace).toBe(true);
    await limiter.reset(buckets[1]);
    for (const bucket of buckets) {
      expect((await limiter.check(bucket)).allowed, bucket.namespace).toBe(bucket === buckets[1]);
    }
  });

  it('writes a capital letter as ^ and the small letter in the storage key', async () => {
    const { config, keys } = viaPersistence()();
    await createRateLimiter(config).check({ key: 'User', namespace: 'Org^1' });
    expect([...new Set(keys)]).toEqual(['@ns:7:^org^^1:ratelimit:User']);
  });

  it.each(['', '@', '@ns:', '@NS:', '@n\u017f:', '@other:', '@ns:4:acme:'])('refuses a namespace with key prefix "%s", where a plain key could forge it', async (keyPrefix) => {
    const { config, keys } = viaPersistence({ keyPrefix })();
    const limiter = createRateLimiter(config);
    const input = { key: 'user', namespace: 'acme' };
    const error = 'RATE_LIMIT_NAMESPACE_PREFIX_CONFLICT';
    await expect(limiter.check(input)).rejects.toThrow(error);
    await expect(limiter.checkMany({ keys: ['user'], namespace: 'acme' })).rejects.toThrow(error);
    await expect(limiter.reset(input)).rejects.toThrow(error);
    expect(keys).toEqual([]);

    await limiter.check({ key: 'user' });
    expect([...new Set(keys)]).toEqual([`${keyPrefix}user`]);
  });

  it('charges a cost to one namespace', async () => {
    const limiter = createRateLimiter({ ...base, maxRequests: 10 });
    expect(await limiter.check({ key: 'user', namespace: 'a', cost: 8 })).toMatchObject({ allowed: true, remaining: 2 });
    expect(await limiter.check({ key: 'user', namespace: 'a', cost: 3 })).toMatchObject({ allowed: false, remaining: 2 });
    expect(await limiter.check({ key: 'user', namespace: 'b', cost: 3 })).toMatchObject({ allowed: true, remaining: 7 });
    expect(await limiter.check({ key: 'user' })).toMatchObject({ allowed: true, remaining: 9 });
  });

  it('applies one namespace to every key of checkMany and reports the keys as given', async () => {
    const limiter = createRateLimiter({ ...base, maxRequests: 1 });
    await limiter.check({ key: 'one', namespace: 'a' });
    const input = { keys: ['one', 'two', 'one'], limitsByKey: { two: 5 } };
    expect(await limiter.checkMany({ ...input, namespace: 'a' })).toMatchObject({
      allowed: false, blockedKeys: ['one'], remainingByKey: new Map([['one', 0], ['two', 5]]),
    });
    expect((await limiter.checkMany({ ...input, namespace: 'b' })).allowed).toBe(true);
    expect((await limiter.checkMany(input)).allowed).toBe(true);
  });

  it('does not make a namespace wait for another one', async () => {
    const persistence = createInMemoryKVStore(() => 0);
    const { get } = persistence;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    persistence.get = async (key) => {
      if (key.startsWith('@ns:4:slow:')) await held;
      return get(key);
    };
    const limiter = createRateLimiter({ ...base, persistence });
    const slow = limiter.check({ key: 'user', namespace: 'slow' });
    expect((await limiter.check({ key: 'user', namespace: 'fast' })).allowed).toBe(true);
    expect((await limiter.check({ key: 'user' })).allowed).toBe(true);
    release();
    expect((await slow).allowed).toBe(true);
  });

  it('resets only the given duration of an epoch window', async () => {
    const { config } = viaAtomic({ fixedWindowAlignment: 'epoch', maxRequests: 1 })();
    const limiter = createRateLimiter(config);
    const bucket = { key: 'user', namespace: 'a' };
    const override = { ...bucket, windowSeconds: 90 };
    await limiter.check(bucket);
    await limiter.check(override);
    await limiter.reset(override);
    expect((await limiter.check(bucket)).allowed).toBe(false);
    expect((await limiter.check(override)).allowed).toBe(true);
  });

  it('refuses a reset by name when the atomic store cannot delete', async () => {
    const { incr } = createMemoryAtomicKVStore(() => 0);
    const limiter = createRateLimiter({
      ...base, fixedWindowAlignment: 'epoch', atomicStore: { incr } as AtomicKVStoreAdapter,
    });
    await expect(limiter.reset({ key: 'user', namespace: 'a' })).rejects.toThrow('RATE_LIMIT_RESET_UNSUPPORTED');
    await expect(limiter.reset('user')).rejects.toThrow('RATE_LIMIT_RESET_UNSUPPORTED');
  });
});
