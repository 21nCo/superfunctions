import { describe, expect, it, vi } from 'vitest';
import { createMemoryAtomicKVStore } from '@superfunctions/db/adapters';
import {
  createInMemoryKVStore,
  createRateLimiter,
  RateLimitStoreError,
  type RateLimitConfig,
} from './rate-limit.js';

const WINDOW_END = '1970-01-01T00:01:00.000Z';
const ALIGNMENTS = ['first-hit', 'epoch'] as const;
const METHODS = ['get', 'set', 'delete', 'incr', 'compareAndSet', 'incrIfAtMost'] as const;

/** The memory store with a one-step conditional charge, and every call recorded. */
function weightedStore(now: () => number = () => 0) {
  const memory = createMemoryAtomicKVStore(now);
  const store = {
    ...memory,
    compareAndSet: memory.compareAndSet!,
    async incrIfAtMost({ key, by, max, ttlSeconds }: { key: string; by: number; max: number; ttlSeconds?: number }) {
      const count = Number(await memory.get(key) ?? '0');
      if (count + by > max) return { applied: false, value: count };
      return { applied: true, ...await memory.incr({ key, by, ttlSeconds }) };
    },
  };
  const calls: string[] = [];
  for (const method of METHODS) {
    const original = store[method] as (input: unknown) => Promise<unknown>;
    vi.spyOn(store, method).mockImplementation((async (input: unknown) => {
      calls.push(method);
      return original(input);
    }) as never);
  }
  return { store, calls };
}

function setup(overrides: Partial<RateLimitConfig> = {}, now: () => number = () => 0) {
  const { store, calls } = weightedStore(now);
  const limiter = createRateLimiter({ windowMs: 60_000, maxRequests: 10, atomicStore: store, now, ...overrides });
  return { limiter, store, calls };
}

describe.each(ALIGNMENTS)('cost with an atomic store and %s windows', (fixedWindowAlignment) => {
  it('charges a cost that fits, and nothing for one that does not', async () => {
    const { limiter } = setup({ fixedWindowAlignment });
    expect(await limiter.check({ key: 'user', cost: 7 })).toEqual({
      allowed: true, remaining: 3, resetAt: WINDOW_END, total: 10,
    });
    expect(await limiter.check({ key: 'user', cost: 4 })).toEqual({
      allowed: false, remaining: 3, resetAt: WINDOW_END, total: 10,
    });
    expect(await limiter.check({ key: 'user', cost: 11 })).toMatchObject({ allowed: false, remaining: 3 });
    expect(await limiter.check({ key: 'user' })).toMatchObject({ allowed: true, remaining: 2 });
    expect(await limiter.check({ key: 'user', cost: 2 })).toMatchObject({ allowed: true, remaining: 0 });
    expect(await limiter.check({ key: 'user', cost: 2 })).toMatchObject({ allowed: false, remaining: 0 });
  });

  it('starts empty in the next window and keeps namespaces apart', async () => {
    let time = 0;
    const { limiter } = setup({ fixedWindowAlignment }, () => time);
    const input = { key: 'user', cost: 10 };
    expect((await limiter.check(input)).allowed).toBe(true);
    expect((await limiter.check({ ...input, namespace: 'tenant' })).allowed).toBe(true);
    expect((await limiter.check({ ...input, namespace: 'tenant' })).allowed).toBe(false);
    time = 60_000;
    expect((await limiter.check(input)).allowed).toBe(true);
    await limiter.reset('user');
    expect((await limiter.check(input)).allowed).toBe(true);
  });

  it('needs room for the full cost under a fractional limit and refuses one too large to count', async () => {
    const { limiter } = setup({ fixedWindowAlignment, maxRequests: 2.5 });
    expect((await limiter.check({ key: 'user', cost: 3 })).allowed).toBe(false);
    expect(await limiter.check({ key: 'user', cost: 2 })).toMatchObject({ allowed: true, remaining: 0.5 });
    await expect(limiter.check({ key: 'user', cost: 2, limit: 2 ** 53 })).rejects.toThrow('RATE_LIMIT_LIMIT_INVALID');
    expect((await limiter.check({ key: 'zero', cost: 2, limit: 0 })).allowed).toBe(false);
  });

  it.each([undefined, 1])('makes the same store calls as before with cost %s', async (cost) => {
    const { limiter, calls } = setup({ fixedWindowAlignment, maxRequests: 1 });
    const input = cost === undefined ? { key: 'user' } : { key: 'user', cost };
    expect(await limiter.check(input)).toMatchObject({ allowed: true, remaining: 0 });
    expect(await limiter.check(input)).toMatchObject({ allowed: false, remaining: 0 });
    const check = fixedWindowAlignment === 'epoch' ? ['incr'] : ['get', 'compareAndSet'];
    expect(calls).toEqual([...check, ...check]);
  });

  it('charges in one store write', async () => {
    const { limiter, calls } = setup({ fixedWindowAlignment });
    await limiter.check({ key: 'user', cost: 2 });
    await limiter.check({ key: 'user', cost: 9 });
    expect(calls).toEqual(fixedWindowAlignment === 'epoch'
      ? ['incrIfAtMost', 'incrIfAtMost']
      : ['get', 'compareAndSet', 'get']);
  });
});

it('never overspends across limiters that share an atomic first-hit store', async () => {
  const { store } = weightedStore();
  const limiters = Array.from({ length: 5 }, () => createRateLimiter({
    windowMs: 60_000, maxRequests: 25, atomicStore: store, now: () => 0,
  }));
  const costs = Array.from({ length: 30 }, (_, index) => (index % 4) + 1);
  const results = await Promise.all(costs.map((cost, index) => limiters[index % 5].check({ key: 'user', cost })));
  expect(costs.reduce((sum, cost, index) => sum + (results[index].allowed ? cost : 0), 0)).toBe(25);
  expect(JSON.parse((await store.get('ratelimit:user'))!)).toMatchObject({ count: 25 });
});

it.each([
  { applied: true, value: 11 },
  { applied: true, value: 1 },
  { applied: true, value: Number.NaN },
  { applied: false, value: -1 },
])('refuses the unusable charge result $applied, $value', async (result) => {
  const { limiter, store } = setup({ fixedWindowAlignment: 'epoch' });
  vi.spyOn(store, 'incrIfAtMost').mockResolvedValueOnce(result);
  await expect(limiter.check({ key: 'user', cost: 2 })).rejects.toThrow('RATE_LIMIT_ATOMIC_COUNTER_INVALID');
});

describe('store failures', () => {
  const failure = new Error('store unavailable');
  const failing = (method: (typeof METHODS)[number]) => {
    const { store } = weightedStore();
    vi.spyOn(store, method).mockImplementation(() => { throw failure; });
    return store;
  };
  const cases: Array<[string, () => Partial<RateLimitConfig>, number]> = [
    ['persistence read', () => ({ persistence: failing('get') }), 1],
    ['persistence write', () => ({ persistence: failing('set') }), 2],
    ['sliding window', () => ({ persistence: failing('get'), algorithm: 'sliding-window' }), 1],
    ['token bucket', () => ({ persistence: failing('set'), algorithm: 'token-bucket' }), 1],
    ['first-hit read', () => ({ atomicStore: failing('get') }), 2],
    ['first-hit write', () => ({ atomicStore: failing('compareAndSet') }), 2],
    ['epoch increment', () => ({ atomicStore: failing('incr'), fixedWindowAlignment: 'epoch' }), 1],
    ['epoch charge', () => ({ atomicStore: failing('incrIfAtMost'), fixedWindowAlignment: 'epoch' }), 2],
  ];
  const create = (config: Partial<RateLimitConfig>) =>
    createRateLimiter({ windowMs: 60_000, maxRequests: 10, now: () => 0, ...config });

  it.each(cases)('rejects with the typed error in strict mode: %s', async (_name, config, cost) => {
    const error = await create({ ...config(), strict: true }).check({ key: 'user', cost }).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(RateLimitStoreError);
    expect(error).toMatchObject({
      name: 'RateLimitStoreError', code: 'RATE_LIMIT_STORE_FAILED', message: 'RATE_LIMIT_STORE_FAILED', cause: failure,
    });
  });

  it.each(cases)('rejects with the store\'s own error by default: %s', async (_name, config, cost) => {
    await expect(create(config()).check({ key: 'user', cost })).rejects.toBe(failure);
  });

  it('covers checkMany and reset in strict mode', async () => {
    const epoch = { fixedWindowAlignment: 'epoch', strict: true } as const;
    await expect(create({ ...epoch, atomicStore: failing('get') }).checkMany({ keys: ['a'] })).rejects.toBeInstanceOf(RateLimitStoreError);
    await expect(create({ ...epoch, atomicStore: failing('incr') }).checkMany({ keys: ['a'] })).rejects.toBeInstanceOf(RateLimitStoreError);
    await expect(create({ persistence: failing('delete'), strict: true }).reset('a')).rejects.toBeInstanceOf(RateLimitStoreError);
  });

  it('covers an unusable counter and lasting contention in strict mode', async () => {
    const counter = weightedStore().store;
    vi.spyOn(counter, 'incr').mockResolvedValue({ value: 0 });
    await expect(create({ atomicStore: counter, fixedWindowAlignment: 'epoch', strict: true }).check({ key: 'a' }))
      .rejects.toMatchObject({ code: 'RATE_LIMIT_STORE_FAILED', cause: { message: 'RATE_LIMIT_ATOMIC_COUNTER_INVALID' } });

    const contended = weightedStore().store;
    vi.spyOn(contended, 'compareAndSet').mockResolvedValue({ updated: false });
    await expect(create({ atomicStore: contended, strict: true }).check({ key: 'a', cost: 2 }))
      .rejects.toMatchObject({ code: 'RATE_LIMIT_STORE_FAILED', cause: { message: 'RATE_LIMIT_ATOMIC_CONTENTION' } });
    await expect(create({ atomicStore: contended }).check({ key: 'a' })).rejects.toThrow('RATE_LIMIT_ATOMIC_CONTENTION');
  });

  it.each(['', '{', 'null', '7'])('refuses the unreadable state %j only in strict mode', async (value) => {
    const persistence = createInMemoryKVStore(() => 0);
    await persistence.set({ key: 'ratelimit:user', value });
    await expect(create({ persistence, strict: true }).check({ key: 'user' })).rejects.toBeInstanceOf(RateLimitStoreError);
    if (value !== '7') expect((await create({ persistence }).check({ key: 'user' })).allowed).toBe(true);
  });

  it.each<[RateLimitConfig['algorithm'], string]>([
    ['fixed-window', '{}'],
    ['fixed-window', '[]'],
    ['fixed-window', '{"count":null,"windowStart":0}'],
    ['fixed-window', '{"count":"5","windowStart":0}'],
    ['fixed-window', '{"count":-1,"windowStart":0}'],
    ['fixed-window', '{"count":1}'],
    ['sliding-window', '{"count":1,"windowStart":0}'],
    ['fixed-window', '{"count":0,"windowStart":1e20}'],
    ['sliding-window', '{"timestamps":[null]}'],
    ['sliding-window', '{"timestamps":[1e20]}'],
    ['token-bucket', '{"tokens":null,"lastRefill":0}'],
    ['token-bucket', '{"tokens":5}'],
  ])('refuses state that does not fit a %s in strict mode: %s', async (algorithm, value) => {
    for (const store of ['persistence', 'atomicStore'] as const) {
      const memory = weightedStore().store;
      for (const prefix of ['ratelimit:', '@ns:4:acme:ratelimit:']) await memory.set({ key: `${prefix}user`, value });
      const limiter = create({ algorithm, [store]: memory, strict: true });
      for (const namespace of [undefined, 'acme']) {
        await expect(limiter.check({ key: 'user', namespace })).rejects.toMatchObject({
          code: 'RATE_LIMIT_STORE_FAILED', cause: { message: 'RATE_LIMIT_STATE_INVALID' },
        });
      }
      await limiter.reset('user');
      expect((await limiter.check({ key: 'user' })).allowed).toBe(true);
    }
  });

  it.each(['fixed-window', 'sliding-window', 'token-bucket'] as const)('reads its own %s state in strict mode', async (algorithm) => {
    const limiter = create({ algorithm, strict: true, maxRequests: 2 });
    const allowed = [];
    for (let index = 0; index < 3; index += 1) allowed.push((await limiter.check({ key: 'user' })).allowed);
    expect(allowed).toEqual([true, true, false]);
  });

  it('keeps results and errors about the call itself in strict mode', async () => {
    const limiter = create({ strict: true, maxRequests: 1 });
    expect((await limiter.check({ key: 'user' })).allowed).toBe(true);
    expect((await limiter.check({ key: 'user' })).allowed).toBe(false);
    await expect(limiter.check({ key: 'user', cost: 0 })).rejects.toThrow('RATE_LIMIT_COST_INVALID');
    await expect(limiter.check({ key: 'user', limit: -1 })).rejects.toThrow('RATE_LIMIT_LIMIT_INVALID');
  });
});
