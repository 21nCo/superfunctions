import { createMemoryAtomicKVStore } from '@superfunctions/db/adapters';
import { describe, expect, it, vi } from 'vitest';
import { createRateLimiter, RateLimitCostUnsupportedError, type RateLimitConfig } from './rate-limit.js';

function setup(options: Partial<RateLimitConfig> = {}) {
  const clock = { now: 119_999 };
  const store = createMemoryAtomicKVStore(() => clock.now);
  const get = vi.fn(store.get);
  const set = vi.fn(store.set);
  const incr = vi.fn(store.incr);
  const persistence = { get, set, delete: store.delete };
  const config: RateLimitConfig = {
    windowMs: 60_000,
    maxRequests: 3,
    keyPrefix: 'ratelimit:',
    fixedWindowAlignment: 'epoch',
    epochCounterFormat: 'compact',
    now: () => clock.now,
    ...options,
  };
  return {
    clock, store, get, set, incr, config,
    cache: () => createRateLimiter({ ...config, persistence }),
    atomic: () => createRateLimiter({ ...config, atomicStore: { ...store, incr } }),
  };
}

describe('compact epoch counters', () => {
  it.each(['cache', 'atomic'] as const)('continues a stored number and starts at 1 in the next window (%s)', async (kind) => {
    const context = setup();
    const { clock, store } = context;
    await store.set({ key: 'ratelimit:account:1', value: '2', ttlSeconds: 60 });
    const limiter = context[kind]();

    expect(await limiter.check({ key: 'account' })).toEqual({
      allowed: true, remaining: 0, resetAt: new Date(120_000).toISOString(), total: 3,
    });
    expect((await limiter.check({ key: 'account' })).allowed).toBe(false);
    expect(await store.get('ratelimit:account:1')).toBe('4');

    clock.now = 120_000;
    expect(await limiter.check({ key: 'account' })).toMatchObject({ allowed: true, remaining: 2 });
    expect(await store.get('ratelimit:account:2')).toBe('1');
  });

  it('gives the stored number the lifetime of one window at every hit', async () => {
    const { cache, atomic, set, incr } = setup();
    await cache().check({ key: 'account', windowSeconds: 30 });
    expect(set).toHaveBeenCalledWith({ key: 'ratelimit:account:3', value: '1', ttlSeconds: 30 });
    await atomic().check({ key: 'account', windowSeconds: 30 });
    expect(incr).toHaveBeenCalledWith({ key: 'ratelimit:account:3', by: 1, ttlSeconds: 30 });
  });

  it('counts parallel checks and checkMany calls of one cache limiter exactly', async () => {
    const { cache, store } = setup({ maxRequests: 5 });
    const limiter = cache();
    const results = await Promise.all(Array.from({ length: 12 }, (_, index) =>
      index % 2 ? limiter.check({ key: 'account' }) : limiter.checkMany({ keys: ['account'] })));

    expect(results.filter(({ allowed }) => allowed)).toHaveLength(5);
    await limiter.reset('account');
    expect(await store.get('ratelimit:account:1')).toBeNull();
  });

  it('allows a hit within the limit when the store answers long after the window', async () => {
    const { cache, clock, get } = setup();
    get.mockImplementationOnce(async () => {
      clock.now = 600_000;
      return null;
    });
    expect(await cache().check({ key: 'account' })).toMatchObject({ allowed: true, remaining: 2 });
  });

  it('rejects a stored value that is not a count and leaves it in place', async () => {
    const { cache, store } = setup();
    await store.set({ key: 'ratelimit:account:1', value: 'broken' });
    await expect(cache().check({ key: 'account' })).rejects.toThrow('RATE_LIMIT_ATOMIC_COUNTER_INVALID');
    expect(await store.get('ratelimit:account:1')).toBe('broken');
  });

  it('refuses a higher cost on persistence and configurations it cannot count', async () => {
    const { cache, config, get } = setup();
    await expect(cache().check({ key: 'account', cost: 2 })).rejects.toEqual(new RateLimitCostUnsupportedError('persisted-epoch'));
    expect(get).not.toHaveBeenCalled();
    expect(() => createRateLimiter(config)).toThrow('RATE_LIMIT_ATOMIC_INCR_REQUIRED');
    expect(() => createRateLimiter({ ...config, fixedWindowAlignment: 'first-hit' })).toThrow('RATE_LIMIT_COMPACT_REQUIRES_EPOCH');
  });
});
