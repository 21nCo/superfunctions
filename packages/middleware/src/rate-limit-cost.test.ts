import { describe, expect, it, vi } from 'vitest';
import { createMemoryAtomicKVStore } from '@superfunctions/db/adapters';
import {
  createInMemoryKVStore,
  createRateLimiter,
  RateLimitCostUnsupportedError,
  type RateLimitConfig,
} from './rate-limit.js';

const WINDOW_END = '1970-01-01T00:01:00.000Z';

function setup(overrides: Partial<RateLimitConfig> = {}) {
  const persistence = createInMemoryKVStore(() => 0);
  const calls: unknown[][] = [];
  for (const method of ['get', 'set', 'delete'] as const) {
    const original = persistence[method] as (input: unknown) => Promise<unknown>;
    vi.spyOn(persistence, method).mockImplementation((async (input: unknown) => {
      calls.push([method, input]);
      return original(input);
    }) as never);
  }
  const config: RateLimitConfig = { windowMs: 60_000, maxRequests: 10, persistence, now: () => 0, ...overrides };
  return { limiter: createRateLimiter(config), config, persistence, calls };
}

describe('rate-limit cost', () => {
  // `undefined` runs today's vectors; an explicit 1 must match them.
  it.each([undefined, 1])('keeps results, store calls and stored values with cost %s', async (cost) => {
    const { limiter, calls } = setup({ maxRequests: 2 });
    const input = cost === undefined ? { key: 'user' } : { key: 'user', cost };
    const results = [];
    for (let index = 0; index < 3; index += 1) results.push(await limiter.check(input));

    expect(results).toEqual([
      { allowed: true, remaining: 1, resetAt: WINDOW_END, total: 2 },
      { allowed: true, remaining: 0, resetAt: WINDOW_END, total: 2 },
      { allowed: false, remaining: 0, resetAt: WINDOW_END, total: 2 },
    ]);
    const set = (count: number) => ['set', {
      key: 'ratelimit:user',
      value: JSON.stringify({ count, windowStart: 0, expiresAt: 60_000 }),
      ttlSeconds: 60,
    }];
    const get = ['get', 'ratelimit:user'];
    expect(calls).toEqual([get, set(1), get, set(2), get, set(2)]);
  });

  it('keeps how a fractional limit and an unusual stored count behave without a cost', async () => {
    const { limiter, persistence } = setup({ maxRequests: 2.5 });
    const allowed = [];
    for (let index = 0; index < 4; index += 1) allowed.push((await limiter.check({ key: 'user' })).allowed);
    expect(allowed).toEqual([true, true, true, false]);

    await persistence.set({ key: 'ratelimit:text', value: '{"count":"2","windowStart":0}' });
    expect((await limiter.check({ key: 'text' })).allowed).toBe(true);
  });

  it.each(['in memory', 'persistence'])('allows a cost that fits exactly and denies one unit more (%s)', async (store) => {
    const { limiter } = setup(store === 'in memory' ? { persistence: undefined } : {});

    expect(await limiter.check({ key: 'exact', cost: 10 })).toMatchObject({ allowed: true, remaining: 0 });
    expect(await limiter.check({ key: 'exact' })).toMatchObject({ allowed: false, remaining: 0 });

    expect(await limiter.check({ key: 'user', cost: 7 })).toMatchObject({ allowed: true, remaining: 3 });
    expect(await limiter.check({ key: 'user', cost: 4 })).toEqual({
      allowed: false, remaining: 3, resetAt: WINDOW_END, total: 10,
    });
    expect(await limiter.check({ key: 'user' })).toMatchObject({ allowed: true, remaining: 2 });
    expect(await limiter.check({ key: 'user', cost: 2 })).toMatchObject({ allowed: true, remaining: 0 });
  });

  it('does not write the count back for a denied cost, and denies a cost above the limit in every window', async () => {
    let time = 0;
    const { limiter, calls } = setup({ now: () => time });
    for (const now of [0, 60_000]) {
      time = now;
      expect(await limiter.check({ key: 'user', cost: 11 })).toMatchObject({
        allowed: false, remaining: 10, total: 10,
      });
    }
    expect(calls.map(([method]) => method)).toEqual(['get', 'get']);
  });

  it('needs room for the full cost under a fractional limit', async () => {
    const { limiter } = setup({ maxRequests: 2.5 });
    expect((await limiter.check({ key: 'user', cost: 3 })).allowed).toBe(false);
    expect(await limiter.check({ key: 'user', cost: 2 })).toMatchObject({ allowed: true, remaining: 0.5 });
    expect((await limiter.check({ key: 'user', cost: 2 })).allowed).toBe(false);
  });

  it('refuses a cost above 1 under a limit too large to count exactly', async () => {
    const { limiter, calls } = setup({ maxRequests: 2 ** 53 });
    await expect(limiter.check({ key: 'user', cost: 2 })).rejects.toThrow('RATE_LIMIT_LIMIT_INVALID');
    expect(calls.map(([method]) => method)).toEqual(['get']);
    expect((await limiter.check({ key: 'user' })).allowed).toBe(true);
    expect((await limiter.check({ key: 'other', cost: 2, limit: Number.MAX_SAFE_INTEGER })).allowed).toBe(true);
  });

  it('charges the full cost again in the next window and honours per-call limits', async () => {
    let time = 0;
    const { limiter } = setup({ now: () => time });
    expect((await limiter.check({ key: 'user', cost: 6 })).allowed).toBe(true);
    expect((await limiter.check({ key: 'user', cost: 6 })).allowed).toBe(false);
    expect(await limiter.check({ key: 'user', cost: 6, limit: 12 })).toMatchObject({ allowed: true, remaining: 0 });
    time = 60_000;
    expect(await limiter.check({ key: 'user', cost: 6 })).toMatchObject({ allowed: true, remaining: 4 });
  });

  it.each(['in memory', 'slow persistence'])('never overspends with concurrent costs in one limiter (%s)', async (store) => {
    const { limiter, persistence } = setup(store === 'in memory' ? { persistence: undefined } : {});
    if (store !== 'in memory') {
      const { get } = persistence;
      persistence.get = async (key) => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return get(key);
      };
    }
    const costs = Array.from({ length: 30 }, (_, index) => (index % 4) + 1);
    const results = await Promise.all(costs.map((cost) => limiter.check({ key: 'user', cost, limit: 25 })));
    const spent = costs.reduce((sum, cost, index) => sum + (results[index].allowed ? cost : 0), 0);
    expect(spent).toBe(25);
    expect((await limiter.check({ key: 'user', limit: 25 })).allowed).toBe(false);
  });

  it('does not coordinate limiters that share a persistence store, as documented', async () => {
    const { limiter, config, persistence } = setup();
    const other = createRateLimiter(config);
    const results = await Promise.all([
      limiter.check({ key: 'user', cost: 6 }),
      other.check({ key: 'user', cost: 6 }),
    ]);
    expect(results.map((result) => result.allowed)).toEqual([true, true]);
    expect(JSON.parse((await persistence.get('ratelimit:user'))!)).toMatchObject({ count: 6 });
  });

  const invalidCosts = [0, -1, 1.5, Number.NaN, Infinity, -Infinity, 2 ** 53, 6, '2', null, true, {}, 2n];

  it('refuses an invalid cost or one above maxCost before any store call', async () => {
    const { limiter, calls } = setup({ maxCost: 5 });
    for (const cost of invalidCosts) {
      await expect(limiter.check({ key: 'user', cost: cost as number })).rejects.toThrow('RATE_LIMIT_COST_INVALID');
      await expect(limiter.checkMany({ keys: ['user'], cost: cost as 1 })).rejects.toThrow('RATE_LIMIT_COST_INVALID');
    }
    expect(calls).toEqual([]);
    expect((await limiter.check({ key: 'user', cost: 5 })).allowed).toBe(true);
  });

  it('bounds the cost at 1000 by default', async () => {
    const { limiter } = setup({ maxRequests: 5000 });
    expect((await limiter.check({ key: 'user', cost: 1000 })).allowed).toBe(true);
    await expect(limiter.check({ key: 'user', cost: 1001 })).rejects.toThrow('RATE_LIMIT_COST_INVALID');
  });

  it.each([0, -1, 1.5, Number.NaN, Infinity, '5', 1_000_001, Number.MAX_SAFE_INTEGER])('refuses maxCost %s when the limiter is created', (maxCost) => {
    expect(() => setup({ maxCost: maxCost as number })).toThrow('RATE_LIMIT_MAX_COST_INVALID');
  });

  it('accepts a maxCost up to 1,000,000', async () => {
    const { limiter } = setup({ maxCost: 1_000_000, maxRequests: 1_000_000 });
    expect((await limiter.check({ key: 'user', cost: 1_000_000 })).allowed).toBe(true);
  });

  it.each<[string, Partial<RateLimitConfig>, boolean]>([
    ['sliding-window', { algorithm: 'sliding-window' }, false],
    ['token-bucket', { algorithm: 'token-bucket' }, false],
    ['sliding-window', { algorithm: 'sliding-window' }, true],
    ['token-bucket', { algorithm: 'token-bucket' }, true],
    ['atomic-first-hit', {}, true],
    ['atomic-first-hit', { algorithm: '' as 'fixed-window' }, true],
    ['atomic-epoch', { fixedWindowAlignment: 'epoch' }, true],
  ])('refuses a cost above 1 on %s before any store call', async (path, overrides, atomic) => {
    const atomicStore = atomic ? createMemoryAtomicKVStore(() => 0) : undefined;
    const spies = atomicStore
      ? (['get', 'set', 'incr', 'compareAndSet'] as const).map((method) => vi.spyOn(atomicStore, method))
      : [];
    const { limiter, calls } = setup({ ...overrides, atomicStore });

    const error = await limiter.check({ key: 'user', cost: 2 }).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(RateLimitCostUnsupportedError);
    expect(error).toMatchObject({ code: 'RATE_LIMIT_COST_UNSUPPORTED', path });
    expect(calls).toEqual([]);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();

    expect(await limiter.check({ key: 'user', cost: 1 })).toMatchObject({ allowed: true, remaining: 9 });
  });

  it('refuses a cost above 1 in checkMany before any store call', async () => {
    const { limiter, calls } = setup();
    await expect(limiter.checkMany({ keys: ['a', 'b'], cost: 2 as 1 })).rejects.toMatchObject({ path: 'check-many' });
    expect(calls).toEqual([]);
    expect((await limiter.checkMany({ keys: ['a', 'b'], cost: 1 })).remainingByKey).toEqual(new Map([['a', 9], ['b', 9]]));
  });
});
