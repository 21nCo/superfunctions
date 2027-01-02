import { createMemoryAtomicKVStore } from '@superfunctions/db/adapters';
import { describe, expect, it, vi } from 'vitest';
import {
  createInMemoryKVStore,
  createRateLimiter,
  type RateLimitConfig,
  type RateLimitNearEvent,
} from './rate-limit.js';

/** Use the memory store's CAS to support a conditional charge. */
function atomicStore(now: () => number) {
  const memory = createMemoryAtomicKVStore(now);
  const compareAndSet = memory.compareAndSet!;
  return {
    ...memory,
    compareAndSet,
    async incrIfAtMost(input: { key: string; by: number; max: number; ttlSeconds?: number }) {
      const { key, by, max, ttlSeconds } = input;
      for (;;) {
        const expected = await memory.get(key);
        const count = Number(expected);
        const value = count + by;
        if (value > max) return { applied: false, value: count };
        const { updated } = await compareAndSet({ key, expected, value: String(value), ttlSeconds });
        if (updated) return { applied: true, value };
      }
    },
  };
}

function setup(overrides: Partial<RateLimitConfig> = {}) {
  const clock = { now: 0 };
  const now = () => clock.now;
  const events: RateLimitNearEvent[] = [];
  const config: RateLimitConfig = {
    windowMs: 60_000,
    maxRequests: 10,
    nearLimit: {},
    observability: { events: (event) => { events.push(event as RateLimitNearEvent); } },
    now,
    ...overrides,
  };
  return { clock, events, config, limiter: createRateLimiter(config), counts: () => events.map(({ metadata }) => metadata.count) };
}

const epoch = { fixedWindowAlignment: 'epoch' } as const;
const PATHS: Array<[string, () => Partial<RateLimitConfig>]> = [
  ['first-hit windows in memory', () => ({})],
  ['first-hit windows in an atomic store', () => ({ atomicStore: atomicStore(() => 0) })],
  ['epoch windows', () => ({ ...epoch, atomicStore: atomicStore(() => 0) })],
  ['compact epoch windows', () => ({ ...epoch, epochCounterFormat: 'compact', atomicStore: atomicStore(() => 0) })],
];

describe.each(PATHS)('near-limit event with %s', (_name, options) => {
  it('is sent by request 8 of 10 and by no other', async () => {
    const { limiter, events } = setup({ ...options(), component: 'test.api' });
    const sentAfter: number[] = [];
    for (let request = 1; request <= 12; request += 1) {
      const { allowed } = await limiter.check({ key: 'user', action: 'query', requestId: 'request-1' });
      expect(allowed).toBe(request <= 10);
      sentAfter.push(events.length);
    }
    expect(sentAfter).toEqual([0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1]);
    expect(events).toEqual([{
      domain: 'rate-limit',
      type: 'rate_limit.near',
      severity: 'warn',
      component: 'test.api',
      outcome: 'allowed',
      requestId: 'request-1',
      metadata: { action: 'query', limit: 10, count: 8, windowMs: 60_000 },
    }]);
  });

  it('is sent once by a weighted request that jumps over the mark or takes the whole limit', async () => {
    const { limiter, counts } = setup(options());
    await limiter.check({ key: 'jump', cost: 5 });
    expect(counts()).toEqual([]);
    await limiter.check({ key: 'jump', cost: 4 });
    await limiter.check({ key: 'jump' });
    expect(counts()).toEqual([9]);
    await limiter.check({ key: 'whole', cost: 10 });
    await limiter.check({ key: 'whole', cost: 10 });
    expect(counts()).toEqual([9, 10]);
  });

  it('is not sent by a weighted request that is refused and charges nothing', async () => {
    const { limiter, counts } = setup(options());
    await limiter.check({ key: 'user', cost: 5 });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect((await limiter.check({ key: 'user', cost: 15 })).allowed).toBe(false);
    }
    expect(counts()).toEqual([]);
    await limiter.check({ key: 'user', cost: 3 });
    expect(counts()).toEqual([8]);
  });

  it('is sent for each key of checkMany by its own limit', async () => {
    const { limiter, events } = setup(options());
    const input = { keys: ['one', 'two'], limitsByKey: { two: 5 }, action: 'batch' };
    for (let request = 1; request <= 5; request += 1) await limiter.checkMany(input);
    expect(events.map(({ metadata }) => metadata)).toEqual([{ action: 'batch', limit: 5, count: 4, windowMs: 60_000 }]);
    for (let request = 6; request <= 8; request += 1) await limiter.checkMany({ ...input, keys: ['one'] });
    expect(events.map(({ metadata }) => [metadata.limit, metadata.count])).toEqual([[5, 4], [10, 8]]);
  });

  it.each([
    [1, undefined, 1],
    [3, undefined, 3],
    [2.5, undefined, 2],
    [2.5, 1, 3],
    [100, 0.55, 55],
    [10, 0.8000000000000002, 9],
    [10, 5e-324, 1],
    [10, 0.01, 1],
  ])('puts the mark for limit %s and ratio %s at %s', async (limit, ratio, mark) => {
    const { limiter, counts } = setup({ ...options(), maxRequests: limit, nearLimit: { ratio } });
    for (let request = 0; request <= limit + 1; request += 1) await limiter.check({ key: 'user' });
    expect(counts()).toEqual([mark]);
  });

  it('is never sent for a limit of 0', async () => {
    const { limiter, counts } = setup({ ...options(), maxRequests: 0 });
    expect((await limiter.check({ key: 'user' })).allowed).toBe(false);
    expect(counts()).toEqual([]);
  });

  it('uses the stored count even when remaining rounds back to the limit', async () => {
    const { limiter, counts } = setup({ ...options(), maxRequests: 1e20, nearLimit: { ratio: 1e-20 } });
    expect((await limiter.check({ key: 'single' })).remaining).toBe(1e20);
    expect((await limiter.checkMany({ keys: ['batch'] })).remainingByKey.get('batch')).toBe(1e20);
    expect(counts()).toEqual([1, 1]);
  });

  it('holds no key, namespace or address', async () => {
    const { limiter, events } = setup({ ...options(), maxRequests: 1, keyPrefix: 'marked-prefix:' });
    await limiter.check({ key: 'marked-user@example.test|192.0.2.7', namespace: 'marked-tenant' });
    await limiter.checkMany({ keys: ['marked-other@example.test|192.0.2.8'], namespace: 'marked-tenant' });
    expect(events).toHaveLength(2);
    expect(JSON.stringify(events)).not.toMatch(/marked|192\.0\.2|example\.test/);
  });
});

it.each([
  [0.25, 1],
  [500.5, 501],
])('reports the effective epoch duration for a %s ms window', async (windowMs, duration) => {
  const { limiter, events } = setup({ ...epoch, windowMs, maxRequests: 1, atomicStore: atomicStore(() => 0) });
  await limiter.check({ key: 'single' });
  await limiter.checkMany({ keys: ['batch'] });
  expect(events.map(({ metadata }) => metadata.windowMs)).toEqual([duration, duration]);
});

it.each([
  ['epoch windows', epoch],
  ['first-hit windows', {}],
])('is sent once for 20 parallel requests over two limiters that share an atomic store (%s)', async (_name, alignment) => {
  const { config, events } = setup({ ...alignment, atomicStore: atomicStore(() => 0) });
  const limiters = [createRateLimiter(config), createRateLimiter(config)];
  const results = await Promise.all(Array.from({ length: 20 }, (_, index) => limiters[index % 2].check({ key: 'user' })));
  expect(results.filter(({ allowed }) => allowed)).toHaveLength(10);
  expect(events).toHaveLength(1);
});

it.each([
  ['epoch windows', epoch],
  ['first-hit windows', {}],
])('is sent again in a new window, and once for each user (%s)', async (_name, alignment) => {
  const clock = { now: 0 };
  const now = () => clock.now;
  const { limiter, events } = setup({ ...alignment, now, atomicStore: atomicStore(now) });
  const fill = async (key: string) => {
    for (let request = 0; request < 12; request += 1) await limiter.check({ key });
  };
  await fill('first');
  await fill('second');
  expect(events).toHaveLength(2);
  clock.now = 60_000;
  await fill('first');
  expect(events).toHaveLength(3);
});

it('is still sent for a key that checkMany charged before a later key failed', async () => {
  const store = atomicStore(() => 0);
  const { limiter, counts } = setup({
    ...epoch,
    maxRequests: 1,
    atomicStore: {
      ...store,
      incr: async (input) => {
        if (input.key.includes('broken')) throw new Error('store offline');
        return store.incr(input);
      },
    },
  });
  await expect(limiter.checkMany({ keys: ['good', 'broken'] })).rejects.toThrow('store offline');
  expect(counts()).toEqual([1]);
});

it.each([
  ['throws', () => { throw new Error('receiver offline'); }],
  ['rejects', async () => { throw new Error('receiver offline'); }],
])('leaves the answer as it is when the receiver %s', async (_name, receive) => {
  const events = vi.fn(receive);
  const { limiter } = setup({ maxRequests: 1, observability: { events } });
  const answer = { allowed: true, remaining: 0, resetAt: new Date(60_000).toISOString(), total: 1 };
  expect(await limiter.check({ key: 'one' })).toEqual(answer);
  expect((await limiter.checkMany({ keys: ['two'] })).allowed).toBe(true);
  expect(events).toHaveBeenCalledTimes(2);
});

it('does not hold up any request for the key while the receiver works', async () => {
  let release!: () => void;
  const received = new Promise<void>((resolve) => { release = resolve; });
  const events = vi.fn(() => received);
  const { limiter } = setup({ maxRequests: 2, observability: { events } });
  await limiter.check({ key: 'user' });
  const reporting = limiter.check({ key: 'user' });
  expect((await limiter.check({ key: 'user' })).allowed).toBe(false);
  expect((await reporting).allowed).toBe(true);
  expect(events).toHaveBeenCalledTimes(1);
  release();
});

it.each([undefined, false] as const)('sends nothing with nearLimit %s', async (nearLimit) => {
  const { limiter, events } = setup({ nearLimit });
  for (let request = 0; request < 12; request += 1) await limiter.check({ key: 'user' });
  expect(events).toEqual([]);
});

it('refuses a ratio outside 0 to 1 and an algorithm without a fixed window', () => {
  for (const ratio of [0, -1, 1.01, Number.NaN]) {
    expect(() => setup({ nearLimit: { ratio } })).toThrow('RATE_LIMIT_NEAR_LIMIT_INVALID');
  }
  for (const algorithm of ['sliding-window', 'token-bucket'] as const) {
    expect(() => setup({ algorithm })).toThrow('RATE_LIMIT_NEAR_LIMIT_REQUIRES_FIXED_WINDOW');
    expect(() => setup({ algorithm, nearLimit: false })).not.toThrow();
  }
});

it.each([true, '0.8', null])('refuses a nonnumeric ratio (%j) at creation', (ratio: unknown) => {
  expect(() => setup({ nearLimit: { ratio: ratio as number } })).toThrow('RATE_LIMIT_NEAR_LIMIT_INVALID');
});

it('works with a persistence store', async () => {
  const { limiter, counts } = setup({ persistence: createInMemoryKVStore(() => 0) });
  for (let request = 0; request < 12; request += 1) await limiter.check({ key: 'user' });
  expect(counts()).toEqual([8]);
});
