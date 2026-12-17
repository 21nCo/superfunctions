import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createObservability, readObservationGroup } from '@superfunctions/observability';
import { createMemoryAtomicKVStore } from '@superfunctions/db/adapters';
import { createRateLimiter, createInMemoryKVStore, type KVStoreAdapter } from './rate-limit.js';

interface KVSetInput {
  key: string;
  value: string;
  ttlSeconds?: number;
}

describe('rate-limit', () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  describe('createRateLimiter', () => {
    it('allows requests within fixed-window limit', async () => {
      const limiter = createRateLimiter({
        windowMs: 60000,
        maxRequests: 3,
        algorithm: 'fixed-window',
      });

      const r1 = await limiter.check({ key: 'user1' });
      expect(r1.allowed).toBe(true);
      expect(r1.remaining).toBe(2);

      const r2 = await limiter.check({ key: 'user1' });
      expect(r2.allowed).toBe(true);
      expect(r2.remaining).toBe(1);

      const r3 = await limiter.check({ key: 'user1' });
      expect(r3.allowed).toBe(true);
      expect(r3.remaining).toBe(0);

      const r4 = await limiter.check({ key: 'user1' });
      expect(r4.allowed).toBe(false);
    });

    it('enforces sliding-window behavior based on timestamp eviction (TV-REUSE-011-P)', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-03-12T00:00:00.000Z'));

      const limiter = createRateLimiter({
        windowMs: 1000,
        maxRequests: 5,
        algorithm: 'sliding-window',
      });

      for (let i = 0; i < 5; i += 1) {
        const result = await limiter.check({ key: 'sliding-user' });
        expect(result.allowed).toBe(true);
        vi.setSystemTime(Date.now() + 100);
      }

      const blockedAt500 = await limiter.check({ key: 'sliding-user' });
      expect(blockedAt500.allowed).toBe(false);

      vi.setSystemTime(Date.now() + 500);
      const allowedAt1000 = await limiter.check({ key: 'sliding-user' });
      expect(allowedAt1000.allowed).toBe(true);
    });

    it('enforces token-bucket behavior distinctly from fixed-window (TV-REUSE-011-N)', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-03-12T00:00:00.000Z'));

      const tokenBucket = createRateLimiter({
        windowMs: 1000,
        maxRequests: 2,
        algorithm: 'token-bucket',
      });

      expect((await tokenBucket.check({ key: 'tb-user' })).allowed).toBe(true);
      expect((await tokenBucket.check({ key: 'tb-user' })).allowed).toBe(true);
      expect((await tokenBucket.check({ key: 'tb-user' })).allowed).toBe(false);

      // Token bucket refills continuously; fixed-window would still block at +500ms.
      vi.setSystemTime(Date.now() + 500);
      const tokenBucketAtHalfWindow = await tokenBucket.check({ key: 'tb-user' });
      expect(tokenBucketAtHalfWindow.allowed).toBe(true);

      const fixedWindow = createRateLimiter({
        windowMs: 1000,
        maxRequests: 2,
        algorithm: 'fixed-window',
      });

      expect((await fixedWindow.check({ key: 'fw-user' })).allowed).toBe(true);
      expect((await fixedWindow.check({ key: 'fw-user' })).allowed).toBe(true);
      expect((await fixedWindow.check({ key: 'fw-user' })).allowed).toBe(false);

      vi.setSystemTime(Date.now() + 500);
      const fixedAtHalfWindow = await fixedWindow.check({ key: 'fw-user' });
      expect(fixedAtHalfWindow.allowed).toBe(false);
    });

    it('returns a clean denial for zero-limit token buckets instead of crashing', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-03-12T00:00:00.000Z'));

      const limiter = createRateLimiter({
        windowMs: 1000,
        maxRequests: 0,
        algorithm: 'token-bucket',
      });

      await expect(limiter.check({ key: 'tb-zero' })).resolves.toMatchObject({
        allowed: false,
        remaining: 0,
        total: 0,
      });
    });

    it('rejects non-positive effective windows before computing bucket math', async () => {
      const limiter = createRateLimiter({
        windowMs: 1000,
        maxRequests: 1,
        algorithm: 'token-bucket',
      });

      await expect(limiter.check({ key: 'tb-invalid-window', windowSeconds: 0 })).rejects.toThrow(
        'RATE_LIMIT_WINDOW_INVALID'
      );
    });

    it('rejects non-finite or negative effective limits before rate-limit calculations', async () => {
      const limiter = createRateLimiter({
        windowMs: 1000,
        maxRequests: 1,
        algorithm: 'token-bucket',
      });

      await expect(
        limiter.check({ key: 'tb-invalid-limit', limit: Number.NaN as number })
      ).rejects.toThrow('RATE_LIMIT_LIMIT_INVALID');
      await expect(limiter.check({ key: 'tb-negative-limit', limit: -1 })).rejects.toThrow(
        'RATE_LIMIT_LIMIT_INVALID'
      );
    });

    it('tracks different keys separately', async () => {
      const limiter = createRateLimiter({
        windowMs: 60000,
        maxRequests: 1,
      });

      expect((await limiter.check({ key: 'user1' })).allowed).toBe(true);
      expect((await limiter.check({ key: 'user2' })).allowed).toBe(true);
      expect((await limiter.check({ key: 'user1' })).allowed).toBe(false);
    });

    it('checks multiple keys without consuming partial capacity when one key is blocked', async () => {
      const limiter = createRateLimiter({
        windowMs: 60000,
        maxRequests: 1,
        algorithm: 'token-bucket',
      });

      expect((await limiter.check({ key: 'provider' })).allowed).toBe(true);

      const multi = await limiter.checkMany({ keys: ['provider', 'tenant'] });
      expect(multi.allowed).toBe(false);
      expect(multi.remainingByKey.get('provider')).toBe(0);
      expect(multi.remainingByKey.get('tenant')).toBe(1);

      expect((await limiter.check({ key: 'tenant' })).allowed).toBe(true);
    });

    it('uses the latest blocked reset time for multi-key denials', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-03-12T00:00:00.000Z'));
      const limiter = createRateLimiter({
        windowMs: 1000,
        maxRequests: 1,
        algorithm: 'token-bucket',
      });

      await limiter.check({ key: 'provider' });
      vi.setSystemTime(new Date('2026-03-12T00:00:00.500Z'));
      await limiter.check({ key: 'tenant' });
      vi.setSystemTime(new Date('2026-03-12T00:00:00.600Z'));

      const multi = await limiter.checkMany({ keys: ['provider', 'tenant'] });

      expect(multi.allowed).toBe(false);
      expect(multi.resetAt).toBe('2026-03-12T00:00:01.500Z');
      expect(multi.resetAtByKey.get('provider')).toBe('2026-03-12T00:00:01.000Z');
      expect(multi.resetAtByKey.get('tenant')).toBe('2026-03-12T00:00:01.500Z');
    });

    it('fails closed without overwriting concurrent quota when a later write fails', async () => {
      const internalStore = new Map<string, string>();
      let failTenantWrite = true;
      const customStore: KVStoreAdapter = {
        async get(key: string) {
          return internalStore.get(key) ?? null;
        },
        async set(input: KVSetInput) {
          if (input.key === 'ratelimit:tenant' && failTenantWrite) {
            failTenantWrite = false;
            internalStore.set(
              'ratelimit:provider',
              JSON.stringify({ count: 2, windowStart: 0, expiresAt: 60000 })
            );
            throw new Error('write failed');
          }
          internalStore.set(input.key, input.value);
        },
        async delete(key: string) {
          internalStore.delete(key);
        },
      };
      const limiter = createRateLimiter({
        windowMs: 60000,
        maxRequests: 1,
        algorithm: 'fixed-window',
        persistence: customStore,
        now: () => 0,
      });

      await expect(limiter.checkMany({ keys: ['provider', 'tenant'] })).rejects.toThrow(
        'write failed'
      );

      expect(JSON.parse(internalStore.get('ratelimit:provider') ?? '{}')).toMatchObject({
        count: 2,
      });
      expect((await limiter.check({ key: 'provider' })).allowed).toBe(false);
    });

    it('retains prior quota charges after a partial commit failure', async () => {
      const internalStore = new Map<string, string>();
      const ttlByKey = new Map<string, number | undefined>();
      let currentTime = 0;
      const customStore: KVStoreAdapter = {
        async get(key: string) {
          return internalStore.get(key) ?? null;
        },
        async set(input: KVSetInput) {
          if (input.key === 'ratelimit:tenant') {
            throw new Error('write failed');
          }
          internalStore.set(input.key, input.value);
          ttlByKey.set(input.key, input.ttlSeconds);
        },
        async delete(key: string) {
          internalStore.delete(key);
          ttlByKey.delete(key);
        },
      };
      const limiter = createRateLimiter({
        windowMs: 60000,
        maxRequests: 2,
        algorithm: 'fixed-window',
        persistence: customStore,
        now: () => currentTime,
      });

      await limiter.check({ key: 'provider' });
      currentTime = 30000;

      await expect(
        limiter.checkMany({ keys: ['provider', 'tenant'], windowSeconds: 10 })
      ).rejects.toThrow('write failed');

      expect(ttlByKey.get('ratelimit:provider')).toBe(10);
      expect(JSON.parse(internalStore.get('ratelimit:provider') ?? '{}')).toMatchObject({
        count: 1,
        windowStart: 30000,
        expiresAt: 40000,
      });
    });

    it('resets key state', async () => {
      const limiter = createRateLimiter({
        windowMs: 60000,
        maxRequests: 1,
      });

      await limiter.check({ key: 'user1' });
      expect((await limiter.check({ key: 'user1' })).allowed).toBe(false);

      await limiter.reset('user1');
      expect((await limiter.check({ key: 'user1' })).allowed).toBe(true);
    });

    it('includes reset time in result', async () => {
      const now = Date.now();
      const windowMs = 60000;
      const limiter = createRateLimiter({
        windowMs,
        maxRequests: 10,
      });

      const result = await limiter.check({ key: 'user1' });
      const resetAtTs = new Date(result.resetAt).getTime();
      expect(resetAtTs).toBeGreaterThanOrEqual(now);
      expect(resetAtTs).toBeLessThanOrEqual(now + windowMs + 100);
    });

    it('respects check overrides', async () => {
      const limiter = createRateLimiter({
        windowMs: 60000,
        maxRequests: 10,
      });

      expect((await limiter.check({ key: 'user_override', limit: 1 })).allowed).toBe(true);
      expect((await limiter.check({ key: 'user_override', limit: 1 })).allowed).toBe(false);
    });

    it('uses custom key prefix', async () => {
      const store = createInMemoryKVStore();
      const limiter = createRateLimiter({
        windowMs: 60000,
        maxRequests: 5,
        keyPrefix: 'custom:',
        persistence: store,
      });

      await limiter.check({ key: 'test' });
      const value = await store.get('custom:test');
      expect(value).not.toBeNull();
    });

    it('accepts external persistence', async () => {
      const internalStore = new Map<string, string>();
      const customStore: KVStoreAdapter = {
        async get(key: string) {
          return internalStore.get(key) ?? null;
        },
        async set(input: KVSetInput) {
          internalStore.set(input.key, input.value);
        },
        async delete(key: string) {
          internalStore.delete(key);
        },
      };

      const limiter = createRateLimiter({
        windowMs: 60000,
        maxRequests: 2,
        persistence: customStore,
      });

      await limiter.check({ key: 'user1' });
      expect(internalStore.size).toBe(1);
    });

    it('uses atomic compare-and-set across limiter instances', async () => {
      const atomicStore = createMemoryAtomicKVStore();
      const first = createRateLimiter({
        windowMs: 60000,
        maxRequests: 1,
        atomicStore,
      });
      const second = createRateLimiter({
        windowMs: 60000,
        maxRequests: 1,
        atomicStore,
      });

      const results = await Promise.all([
        first.check({ key: 'shared-user' }),
        second.check({ key: 'shared-user' }),
      ]);

      expect(results.filter((result) => result.allowed)).toHaveLength(1);
      expect(results.filter((result) => !result.allowed)).toHaveLength(1);
    });

    it('rejects atomic stores that cannot perform compare-and-set', () => {
      expect(() => createRateLimiter({
        windowMs: 60000,
        maxRequests: 1,
        atomicStore: {
          async get() { return null; },
          async set() {},
          async setIfAbsent() { return { inserted: true }; },
          async delete() {},
          async incr() { return { value: 1 }; },
        },
      })).toThrow('RATE_LIMIT_ATOMIC_CAS_REQUIRED');
    });

    it('records persistence latency through configured observability', async () => {
      const observability = createObservability({ service: 'middleware-test' });
      const request = observability.startRequest({ requestId: 'req_rate_limit' });
      const limiter = createRateLimiter({
        windowMs: 60000,
        maxRequests: 2,
        persistence: createInMemoryKVStore(),
        observability,
        component: 'test.rate-limit',
      });

      await observability.runWithRequest(request, () => limiter.check({ key: 'observed' }));
      const snapshot = request.finish({ status: 200 });
      const cache = readObservationGroup(snapshot, 'cache');

      expect(cache.count).toBeGreaterThan(0);
      expect(snapshot.metrics[0]?.component).toBe('test.rate-limit.cache');
    });
  });

  describe('epoch-aligned fixed windows', () => {
    const config = {
      fixedWindowAlignment: 'epoch' as const,
      windowMs: 60_000,
      maxRequests: 1,
      now: () => 45_000,
    };

    it('uses exactly one increment per single-key check without CAS', async () => {
      const atomicStore = { ...createMemoryAtomicKVStore(), compareAndSet: undefined };
      const incr = vi.spyOn(atomicStore, 'incr');
      const get = vi.spyOn(atomicStore, 'get');
      const limiter = createRateLimiter({ ...config, atomicStore });

      await expect(limiter.check({ key: 'shared' })).resolves.toEqual({
        allowed: true, remaining: 0, total: 1, resetAt: new Date(60_000).toISOString(),
      });
      await expect(limiter.check({ key: 'shared' })).resolves.toMatchObject({ allowed: false });
      expect(incr).toHaveBeenCalledTimes(2);
      expect(get).not.toHaveBeenCalled();
      const failure = new Error('store unavailable');
      incr.mockRejectedValueOnce(failure);
      await expect(limiter.check({ key: 'shared' })).rejects.toBe(failure);
      incr.mockResolvedValueOnce({ value: 0 });
      await expect(limiter.check({ key: 'shared', limit: 0 })).rejects.toThrow('RATE_LIMIT_ATOMIC_COUNTER_INVALID');
    });

    it('requires an increment-capable store and the fixed-window algorithm', () => {
      expect(() => createRateLimiter(config)).toThrow('RATE_LIMIT_ATOMIC_INCR_REQUIRED');
      expect(() => createRateLimiter({ ...config, algorithm: 'sliding-window' }))
        .toThrow('RATE_LIMIT_EPOCH_REQUIRES_FIXED_WINDOW');
    });

    it('uses separate default namespaces for first-hit and epoch counters', async () => {
      const atomicStore = createMemoryAtomicKVStore();
      const firstHit = createRateLimiter({ ...config, atomicStore, fixedWindowAlignment: 'first-hit' });
      const epoch = createRateLimiter({ ...config, atomicStore });
      const key = 'account:epoch:60000:0';
      expect((await firstHit.check({ key })).allowed).toBe(true);
      expect((await epoch.check({ key: 'account' })).allowed).toBe(true);
      expect((await firstHit.check({ key })).allowed).toBe(false);
    });

    it.each([
      { completionTime: 1001, count: 2 },
      { completionTime: 3001, count: 1 },
    ])('keeps a short-window denial when the store completes at $completionTime', async ({ completionTime, count }) => {
      let time = 999;
      const atomicStore = createMemoryAtomicKVStore(() => Math.floor(time / 1000) * 1000);
      const limiter = createRateLimiter({ ...config, atomicStore, windowMs: 100, now: () => time });
      const input = { key: 'short-window' };
      expect((await limiter.check(input)).allowed).toBe(true);

      const increment = atomicStore.incr;
      const incr = vi.spyOn(atomicStore, 'incr').mockImplementationOnce((operation) => {
        time = completionTime;
        return increment(operation);
      });
      await expect(limiter.check(input)).resolves.toMatchObject({
        allowed: false, remaining: 0, resetAt: new Date(1000).toISOString(),
      });
      await expect(incr.mock.results[0].value).resolves.toEqual({ value: count });
    });

    it('uses the arrival window for checks waiting on another local check', async () => {
      let time = 999;
      const atomicStore = createMemoryAtomicKVStore(() => time);
      const limiter = createRateLimiter({ ...config, atomicStore, windowMs: 1000, now: () => time });
      const increment = atomicStore.incr;
      vi.spyOn(atomicStore, 'incr').mockImplementationOnce((operation) => {
        time = 1000;
        return increment(operation);
      });
      const input = { key: 'queued' };
      const results = await Promise.all([limiter.check(input), limiter.check(input)]);
      expect(results.map(({ allowed }) => allowed)).toEqual([true, false]);
      expect((await limiter.check(input)).allowed).toBe(true);
    });

    it('uses the arrival window before resolving multi-key overrides', async () => {
      let time = 999;
      const atomicStore = createMemoryAtomicKVStore(() => time);
      const limiter = createRateLimiter({ ...config, atomicStore, windowMs: 1000, now: () => time });
      const input = { keys: ['tenant'] };
      expect((await limiter.checkMany(input)).allowed).toBe(true);

      const rollover = await limiter.checkMany({
        ...input,
        limitsByKey: {
          get tenant() {
            time = 1000;
            return 1;
          },
        },
      });
      expect(rollover.blockedKeys).toEqual(['tenant']);
      expect((await limiter.checkMany(input)).allowed).toBe(true);
    });

    it('uses separate counters for duration overrides and can reset each counter', async () => {
      const limiter = createRateLimiter({ ...config, atomicStore: createMemoryAtomicKVStore() });
      const normal = { key: 'tenant' };
      const override = { ...normal, windowSeconds: 90 };
      expect((await limiter.check(normal)).allowed).toBe(true);
      expect((await limiter.check(override)).allowed).toBe(true);
      expect((await limiter.check(override)).allowed).toBe(false);

      await limiter.reset(override.key, override.windowSeconds);
      expect((await limiter.check(normal)).allowed).toBe(false);
      expect((await limiter.check(override)).allowed).toBe(true);
      await limiter.reset(normal.key);
      expect((await limiter.check(normal)).allowed).toBe(true);
    });

    it.each([
      { windowMs: 1001, windowSeconds: 1.001, end: 1001 },
      { windowMs: 500.5, windowSeconds: 0.5005, end: 501 },
      { windowMs: 0.0005, windowSeconds: 5e-7, end: 1 },
    ])('shares a counter across equivalent durations of $windowMs ms and $windowSeconds s', async ({ windowMs, windowSeconds, end }) => {
      const limiter = createRateLimiter({
        ...config, windowMs, now: () => 0, atomicStore: createMemoryAtomicKVStore(),
      });
      const input = { key: 'equivalent-window' };
      const resetAt = new Date(end).toISOString();
      await expect(limiter.check(input)).resolves.toMatchObject({
        allowed: true, resetAt,
      });
      const override = { ...input, windowSeconds };
      await expect(limiter.check(override)).resolves.toMatchObject({
        allowed: false, resetAt,
      });
      await limiter.reset(input.key, override.windowSeconds);
      expect((await limiter.check(input)).allowed).toBe(true);
    });

    it('checks each distinct key once and skips commits when preflight blocks', async () => {
      const atomicStore = createMemoryAtomicKVStore();
      const incr = vi.spyOn(atomicStore, 'incr');
      const limiter = createRateLimiter({ ...config, atomicStore });

      const first = await limiter.checkMany({ keys: ['provider', 'tenant', 'provider'] });
      expect(first.allowed).toBe(true);
      expect(first.remainingByKey).toEqual(new Map([['provider', 0], ['tenant', 0]]));
      const blocked = await limiter.checkMany({ keys: ['provider', 'other'] });
      expect(blocked.blockedKeys).toEqual(['provider']);
      expect(blocked.remainingByKey.get('other')).toBe(1);

      vi.spyOn(atomicStore, 'get').mockResolvedValueOnce('1e0');
      await expect(limiter.checkMany({ keys: ['other'] })).rejects.toThrow('RATE_LIMIT_ATOMIC_COUNTER_INVALID');
      expect(incr).toHaveBeenCalledTimes(2);
    });
  });

  describe('createInMemoryKVStore', () => {
    let store: KVStoreAdapter;

    beforeEach(() => {
      store = createInMemoryKVStore();
    });

    it('gets and sets values', async () => {
      await store.set({ key: 'key1', value: 'value1' });
      expect(await store.get('key1')).toBe('value1');
    });

    it('returns null for missing keys', async () => {
      expect(await store.get('missing')).toBeNull();
    });

    it('deletes keys', async () => {
      await store.set({ key: 'key1', value: 'value1' });
      await store.delete('key1');
      expect(await store.get('key1')).toBeNull();
    });

    it('expires keys after TTL', async () => {
      await store.set({ key: 'key1', value: 'value1', ttlSeconds: 0.01 });
      expect(await store.get('key1')).toBe('value1');

      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(await store.get('key1')).toBeNull();
    });
  });
});

it('uses only own limit overrides, including inherited property names', async () => {
  const limiter = createRateLimiter({windowMs:60000,maxRequests:2,algorithm:'fixed-window'});
  const keys = ['constructor','toString','__proto__'];
  const limitsByKey = Object.create({constructor:0});
  limitsByKey.toString = 1;
  const first = await limiter.checkMany({keys,limitsByKey});
  expect(first.allowed).toBe(true);
  expect(first.remainingByKey.get('constructor')).toBe(1);
  expect(first.remainingByKey.get('toString')).toBe(0);
  expect(first.remainingByKey.get('__proto__')).toBe(1);
  expect((await limiter.checkMany({keys,limitsByKey})).blockedKeys).toEqual(['toString']);
});
