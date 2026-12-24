import { inspect } from 'node:util';
import { describe, it, expect, vi } from 'vitest';
import {
  createDownloadDescriptorCache,
  DownloadDescriptorCacheError,
  type DownloadDescriptor,
  type DownloadDescriptorCacheScope,
  type DownloadDescriptorResolveContext,
  type PolledDownloadDescriptorCacheScope,
  type ResolvedDownloadDescriptor,
} from '../index.js';
import { deferred as createDeferred } from './helpers/queue-tabs.js';

/** Long enough for a load that has its answer to be validated, verified, stored and delivered. */
const settleLoads = () => new Promise<void>((resolve) => { setTimeout(resolve, 0); });

function createClock(initialMs = 1_700_000_000_000) {
  let current = initialMs;
  return {
    now: () => current,
    advance(ms: number) {
      current += ms;
      return current;
    },
    set(ms: number) {
      current = ms;
    },
  };
}

function makeDescriptor(tag: string, headerToken = 'test-token'): DownloadDescriptor {
  return {
    url: `https://storage.example.test/downloads/${tag}`,
    headers: { 'x-download-token': `${headerToken}-${tag}` },
  };
}

function makeBoundResult(
  tag: string,
  authenticatedScope: DownloadDescriptorCacheScope,
  extra?: Pick<ResolvedDownloadDescriptor, 'expiresAt' | 'ttlMs'>,
): ResolvedDownloadDescriptor {
  return {
    descriptor: makeDescriptor(tag),
    authenticatedScope,
    ...extra,
  };
}

const SCOPE_A: DownloadDescriptorCacheScope = {
  authority: 'https://files-a.example.test',
  principalId: 'user_alice',
  tenantId: 'tenant_1',
};

const SCOPE_B_PRINCIPAL: DownloadDescriptorCacheScope = {
  authority: 'https://files-a.example.test',
  principalId: 'user_bob',
  tenantId: 'tenant_1',
};

const SCOPE_B_TENANT: DownloadDescriptorCacheScope = {
  authority: 'https://files-a.example.test',
  principalId: 'user_alice',
  tenantId: 'tenant_2',
};

const SCOPE_B_AUTHORITY: DownloadDescriptorCacheScope = {
  authority: 'https://files-b.example.test',
  principalId: 'user_alice',
  tenantId: 'tenant_1',
};

function testAuthHeaders(scope: { principalId: string; tenantId?: string | null }) {
  return { authorization: `Bearer test-${scope.principalId}-${scope.tenantId ?? 'none'}` };
}

describe('createDownloadDescriptorCache', () => {
  describe('scope and key isolation', () => {
    it('isolates entries across authority, principal, tenant, file, version, variant, and intent', async () => {
      const clock = createClock();
      const cache = createDownloadDescriptorCache({
        scope: SCOPE_A,
        now: clock.now,
        defaultTtlMs: 60_000,
        expirySkewMs: 5_000,
      });
      let calls = 0;
      const loader = vi.fn(async (ctx: DownloadDescriptorResolveContext) => {
        calls += 1;
        return makeBoundResult(
          `${calls}-${ctx.scope.principalId}-${ctx.fileId}-${ctx.versionId ?? 'latest'}-${ctx.variant ?? 'orig'}-${ctx.intent}`,
          ctx.scope,
        );
      });

      const base = { fileId: 'file_1', versionId: 'ver_1', variant: 'thumb', intent: 'preview' as const };
      const first = await cache.resolve(base, loader);
      expect(await cache.resolve(base, loader)).toEqual(first);
      expect(loader).toHaveBeenCalledTimes(1);

      const distinctSameScope = [
        { ...base, fileId: 'file_2' },
        { ...base, versionId: 'ver_2' },
        { ...base, versionId: undefined },
        { ...base, variant: 'full' },
        { ...base, variant: undefined },
        { ...base, intent: 'download' as const },
      ];

      const seenUrls = new Set<string>([first.url]);
      for (const req of distinctSameScope) {
        const result = await cache.resolve(req, loader);
        expect(seenUrls.has(result.url)).toBe(false);
        seenUrls.add(result.url);
      }
      expect(cache.size).toBe(1 + distinctSameScope.length);

      const distinctScopes: DownloadDescriptorCacheScope[] = [
        SCOPE_B_AUTHORITY,
        { ...SCOPE_A, authority: 'http://files-a.example.test' },
        { ...SCOPE_A, authority: 'https://files-a.example.test/mount-2' },
        SCOPE_B_PRINCIPAL,
        SCOPE_B_TENANT,
        { authority: SCOPE_A.authority, principalId: SCOPE_A.principalId },
      ];
      for (const nextScope of distinctScopes) {
        cache.setScope(nextScope);
        expect(cache.size).toBe(0);
        const result = await cache.resolve(base, loader);
        expect(seenUrls.has(result.url)).toBe(false);
        seenUrls.add(result.url);
      }
      expect(loader).toHaveBeenCalledTimes(1 + distinctSameScope.length + distinctScopes.length);
    });

    it('normalizes equivalent HTTP(S) authorities and prevents delimiter collisions', async () => {
      const clock = createClock();
      const cache = createDownloadDescriptorCache({
        scope: { authority: 'https://FILES-A.example.test:443/api/', principalId: 'user_alice' },
        now: clock.now,
        defaultTtlMs: 60_000,
        expirySkewMs: 0,
      });
      const loader = vi.fn(async (ctx: DownloadDescriptorResolveContext) =>
        makeBoundResult(`${ctx.fileId}_${ctx.variant ?? 'none'}`, ctx.scope),
      );

      const first = await cache.resolve({ fileId: 'a:b', variant: 'c', intent: 'preview' }, loader);
      // Equivalent authority form passes consistency check and hits cache.
      const hit = await cache.resolve(
        { scope: { authority: 'https://files-a.example.test/api', principalId: 'user_alice' }, fileId: 'a:b', variant: 'c', intent: 'preview' },
        loader,
      );
      expect(hit).toEqual(first);
      expect(loader).toHaveBeenCalledTimes(1);

      const collisionAttempt = await cache.resolve({ fileId: 'a', variant: 'b:c', intent: 'preview' }, loader);
      expect(collisionAttempt.url).not.toBe(first.url);
      expect(loader).toHaveBeenCalledTimes(2);
    });

    it('returns defensive clones so caller mutations cannot poison cached descriptors', async () => {
      const clock = createClock();
      const cache = createDownloadDescriptorCache({ scope: SCOPE_A, now: clock.now, defaultTtlMs: 60_000 });
      const req = { fileId: 'file_1', versionId: 'ver_1', intent: 'download' as const };

      const first = await cache.resolve(req, async () => makeBoundResult('immutable', SCOPE_A));
      first.url = 'https://mutated.example.test/poison';
      first.headers!['x-download-token'] = 'mutated-token';

      const second = await cache.resolve(req, async () => makeBoundResult('should-not-run', SCOPE_A));
      expect(second).toEqual(makeDescriptor('immutable'));
      expect(cache.peek(req)).toEqual(makeDescriptor('immutable'));
    });
  });

  describe('expiry, skew, lifetime ceiling, and controlled clock', () => {
    it('does not reuse descriptors without authoritative expiry or host-supplied lifetime ceiling', async () => {
      const clock = createClock(100_000);
      const cache = createDownloadDescriptorCache({ scope: SCOPE_A, now: clock.now });
      let count = 0;
      const loader = vi.fn(async () => makeBoundResult(`unbounded-${++count}`, SCOPE_A));
      const req = { fileId: 'file_signed', versionId: 'ver_1', intent: 'preview' as const };

      const first = await cache.resolve(req, loader);
      expect(first.url).toContain('unbounded-1');
      expect(cache.size).toBe(0);
      expect(cache.peek(req)).toBeUndefined();

      const second = await cache.resolve(req, loader);
      expect(second.url).toContain('unbounded-2');
      expect(loader).toHaveBeenCalledTimes(2);

      // With authoritative expiresAt, the same cache reuses until expiresAt - skew.
      const bounded = await cache.resolve(req, async () =>
        makeBoundResult('bounded', SCOPE_A, { expiresAt: clock.now() + 30_000 }),
      );
      expect(bounded.url).toContain('bounded');
      expect(cache.peek(req)).toEqual(bounded);
      clock.advance(20_000);
      expect(cache.peek(req)).toBeUndefined();
    });

    it('serves hits before expiry skew and refreshes at and after the skew boundary', async () => {
      const clock = createClock(100_000);
      const cache = createDownloadDescriptorCache({
        scope: SCOPE_A,
        now: clock.now,
        defaultTtlMs: 30_000,
        expirySkewMs: 5_000,
      });
      let count = 0;
      const loader = vi.fn(async () => makeBoundResult(`v${++count}`, SCOPE_A));
      const req = { fileId: 'file_1', versionId: 'ver_1', intent: 'preview' as const };

      const r1 = await cache.resolve(req, loader);
      expect(r1.url).toContain('/v1');
      expect(loader).toHaveBeenCalledTimes(1);

      clock.advance(24_999);
      expect(await cache.resolve(req, loader)).toEqual(r1);
      expect(cache.peek(req)).toEqual(r1);
      expect(loader).toHaveBeenCalledTimes(1);

      // Exact skew boundary (100_000 + 30_000 - 5_000 = 125_000) triggers refresh.
      clock.advance(1);
      expect(cache.peek(req)).toBeUndefined();
      const r2 = await cache.resolve(req, loader);
      expect(r2.url).toContain('/v2');
      expect(loader).toHaveBeenCalledTimes(2);
    });

    it('supports explicit expiresAt (ms, ISO, Date), start-anchored ttlMs, and maxTtlMs ceiling', async () => {
      const clock = createClock(200_000);
      const cache = createDownloadDescriptorCache({
        scope: SCOPE_A,
        now: clock.now,
        maxTtlMs: 30_000,
        expirySkewMs: 5_000,
      });

      // Explicit ISO expiresAt capped by maxTtlMs (200_000 + 30_000 = 230_000; freshUntil = 225_000).
      let n = 0;
      const isoReq = { fileId: 'file_iso', versionId: 'ver_1', intent: 'preview' as const };
      await cache.resolve(isoReq, async () =>
        makeBoundResult(`iso-${++n}`, SCOPE_A, { expiresAt: new Date(clock.now() + 120_000).toISOString() }),
      );
      clock.advance(24_999);
      expect(cache.peek(isoReq)?.url).toContain('iso-1');
      clock.advance(1);
      expect(cache.peek(isoReq)).toBeUndefined();

      // Relative ttlMs is anchored to request start, not completion time.
      const deferred = createDeferred<ResolvedDownloadDescriptor>();
      const slowReq = { fileId: 'file_slow', versionId: 'ver_1', intent: 'download' as const };
      const pending = cache.resolve(slowReq, () => deferred.promise);
      clock.advance(10_000);
      deferred.resolve(makeBoundResult('slow', SCOPE_A, { ttlMs: 20_000 }));
      await pending;

      clock.advance(4_999);
      expect(cache.peek(slowReq)?.url).toContain('slow');
      clock.advance(1);
      expect(cache.peek(slowReq)).toBeUndefined();

      // Descriptor valid at delivery but inside skew window is returned once and never cached.
      const shortReq = { fileId: 'file_short', versionId: 'ver_1', intent: 'preview' as const };
      const shortRes = await cache.resolve(shortReq, async () =>
        makeBoundResult('short', SCOPE_A, { expiresAt: new Date(clock.now() + 4_000) }),
      );
      expect(shortRes.url).toContain('short');
      expect(cache.peek(shortReq)).toBeUndefined();
      expect(cache.size).toBe(0);
    });

    it('rejects descriptors that have reached hard expiry before delivery', async () => {
      const clock = createClock(300_000);
      const cache = createDownloadDescriptorCache({
        scope: SCOPE_A,
        now: clock.now,
        expirySkewMs: 5_000,
      });
      const req = { fileId: 'file_expired', versionId: 'ver_1', intent: 'download' as const };

      // In-flight load finishes right at hard expiresAt: all coalesced waiters fail with EXPIRED.
      const slow = createDeferred<ResolvedDownloadDescriptor>();
      const p1 = cache.resolve(req, () => slow.promise);
      const p2 = cache.resolve(req, () => slow.promise);
      clock.advance(15_000);
      slow.resolve(makeBoundResult('too-late', SCOPE_A, { expiresAt: 315_000 }));
      await expect(p1).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_EXPIRED' });
      await expect(p2).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_EXPIRED' });
      expect(cache.size).toBe(0);

      // Already-expired ttlMs = 0 is also rejected and never delivered.
      await expect(
        cache.resolve(req, async () => makeBoundResult('zero-ttl', SCOPE_A, { ttlMs: 0 })),
      ).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_EXPIRED' });

      // Authoritative expiresAt still valid past maxTtlMs cache ceiling delivers once without caching.
      const capped = createDownloadDescriptorCache({
        scope: SCOPE_A,
        now: clock.now,
        maxTtlMs: 10_000,
        expirySkewMs: 2_000,
      });
      const longValid = createDeferred<ResolvedDownloadDescriptor>();
      const pendingLong = capped.resolve(req, () => longValid.promise);
      clock.advance(12_000); // past maxTtlMs (10s), but before authoritative expiresAt (60s)
      longValid.resolve(makeBoundResult('still-valid', SCOPE_A, { expiresAt: clock.now() + 48_000 }));
      expect((await pendingLong).url).toContain('still-valid');
      expect(capped.size).toBe(0);
    });
  });

  describe('bounded memory and LRU eviction', () => {
    it('bounds entry count and evicts the least-recently-used entry while purging expired entries first', async () => {
      const clock = createClock(10_000);
      const cache = createDownloadDescriptorCache({
        scope: SCOPE_A,
        now: clock.now,
        maxEntries: 2,
        defaultTtlMs: 30_000,
        expirySkewMs: 0,
      });
      const loader = vi.fn(async (ctx: DownloadDescriptorResolveContext) => makeBoundResult(ctx.fileId, ctx.scope));

      await cache.resolve({ fileId: 'file_1', versionId: 'ver_1', intent: 'preview' }, loader);
      await cache.resolve({ fileId: 'file_2', versionId: 'ver_1', intent: 'preview' }, loader);
      expect(cache.size).toBe(2);

      await cache.resolve({ fileId: 'file_1', versionId: 'ver_1', intent: 'preview' }, loader);
      expect(loader).toHaveBeenCalledTimes(2);

      await cache.resolve({ fileId: 'file_3', versionId: 'ver_1', intent: 'preview' }, loader);
      expect(cache.size).toBe(2);
      expect(cache.peek({ fileId: 'file_1', versionId: 'ver_1', intent: 'preview' })).toBeDefined();
      expect(cache.peek({ fileId: 'file_2', versionId: 'ver_1', intent: 'preview' })).toBeUndefined();
      expect(cache.peek({ fileId: 'file_3', versionId: 'ver_1', intent: 'preview' })).toBeDefined();

      const cache2 = createDownloadDescriptorCache({
        scope: SCOPE_A,
        now: clock.now,
        maxEntries: 2,
        expirySkewMs: 0,
      });
      await cache2.resolve({ fileId: 'file_long', versionId: 'ver_1', intent: 'preview' }, async () =>
        makeBoundResult('long', SCOPE_A, { ttlMs: 60_000 }),
      );
      await cache2.resolve({ fileId: 'file_short', versionId: 'ver_1', intent: 'preview' }, async () =>
        makeBoundResult('short', SCOPE_A, { ttlMs: 5_000 }),
      );
      clock.advance(5_000);
      await cache2.resolve({ fileId: 'file_new', versionId: 'ver_1', intent: 'preview' }, async () =>
        makeBoundResult('new', SCOPE_A, { ttlMs: 60_000 }),
      );
      expect(cache2.size).toBe(2);
      expect(cache2.peek({ fileId: 'file_long', versionId: 'ver_1', intent: 'preview' })).toBeDefined();
      expect(cache2.peek({ fileId: 'file_new', versionId: 'ver_1', intent: 'preview' })).toBeDefined();
      expect(cache2.peek({ fileId: 'file_short', versionId: 'ver_1', intent: 'preview' })).toBeUndefined();
    });
  });

  describe('coalescing, cancellation, forceRefresh, and callback reentrancy', () => {
    it('coalesces concurrent initial loads and expiry refreshes into one resolver call', async () => {
      const clock = createClock(50_000);
      const cache = createDownloadDescriptorCache({
        scope: SCOPE_A,
        now: clock.now,
        defaultTtlMs: 20_000,
        expirySkewMs: 5_000,
      });
      const req = { fileId: 'file_1', versionId: 'ver_1', intent: 'preview' as const };

      const firstLoad = createDeferred<ResolvedDownloadDescriptor>();
      const loader1 = vi.fn(() => firstLoad.promise);
      const p1 = cache.resolve(req, loader1);
      const p2 = cache.resolve(req, loader1);
      expect(loader1).toHaveBeenCalledTimes(1);

      firstLoad.resolve(makeBoundResult('round-1', SCOPE_A));
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).toEqual(makeDescriptor('round-1'));
      expect(r2).toEqual(makeDescriptor('round-1'));
      expect(r1).not.toBe(r2);

      clock.advance(15_000);
      const refreshLoad = createDeferred<ResolvedDownloadDescriptor>();
      const loader2 = vi.fn(() => refreshLoad.promise);
      const p3 = cache.resolve(req, loader2);
      const p4 = cache.resolve(req, loader2);
      expect(loader2).toHaveBeenCalledTimes(1);

      refreshLoad.resolve(makeBoundResult('round-2', SCOPE_A));
      const [r3, r4] = await Promise.all([p3, p4]);
      expect(r3.url).toContain('round-2');
      expect(r4.url).toContain('round-2');
    });

    it('keeps shared load alive when one waiter aborts, and aborts once all waiters abort or signal aborts during callbacks', async () => {
      const clock = createClock();
      const cache = createDownloadDescriptorCache({ scope: SCOPE_A, now: clock.now, defaultTtlMs: 60_000 });
      const req = { fileId: 'file_1', versionId: 'ver_1', intent: 'preview' as const };

      const firstLoad = createDeferred<ResolvedDownloadDescriptor>();
      let capturedSignal: AbortSignal | undefined;
      const loader = vi.fn((ctx: DownloadDescriptorResolveContext) => {
        capturedSignal = ctx.signal;
        return firstLoad.promise;
      });

      const c1 = new AbortController();
      const c2 = new AbortController();
      const p1 = cache.resolve({ ...req, signal: c1.signal }, loader);
      const p2 = cache.resolve({ ...req, signal: c2.signal }, loader);

      c1.abort();
      await expect(p1).rejects.toMatchObject({ name: 'AbortError' });
      expect(capturedSignal?.aborted).toBe(false);

      firstLoad.resolve(makeBoundResult('survived', SCOPE_A));
      expect(await p2).toEqual(makeDescriptor('survived'));

      const secondLoad = createDeferred<ResolvedDownloadDescriptor>();
      let abandonedSignal: AbortSignal | undefined;
      const c3 = new AbortController();
      const p3 = cache.resolve({ fileId: 'file_2', versionId: 'ver_1', intent: 'download', signal: c3.signal }, (ctx) => {
        abandonedSignal = ctx.signal;
        return secondLoad.promise;
      });
      c3.abort();
      await expect(p3).rejects.toMatchObject({ name: 'AbortError' });
      expect(abandonedSignal?.aborted).toBe(true);

      secondLoad.resolve(makeBoundResult('late-abandoned', SCOPE_A));
      await settleLoads();
      expect(cache.peek({ fileId: 'file_2', versionId: 'ver_1', intent: 'download' })).toBeUndefined();

      // Signal aborted inside host clock callback before attachWaiter never starts the loader.
      const c4 = new AbortController();
      const orphanLoader = vi.fn(async () => makeBoundResult('never', SCOPE_A));
      const abortingClockCache = createDownloadDescriptorCache({
        scope: SCOPE_A,
        now: () => {
          c4.abort();
          return clock.now();
        },
        defaultTtlMs: 60_000,
      });
      await expect(
        abortingClockCache.resolve({ fileId: 'file_abort_now', versionId: 'ver_1', intent: 'preview', signal: c4.signal }, orphanLoader),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(orphanLoader).not.toHaveBeenCalled();
    });

    it('does not cache failures and handles forceRefresh without stale overwrite', async () => {
      const clock = createClock();
      const cache = createDownloadDescriptorCache({ scope: SCOPE_A, now: clock.now, defaultTtlMs: 60_000 });
      const req = { fileId: 'file_1', versionId: 'ver_1', intent: 'download' as const };

      await expect(
        cache.resolve(req, async () => {
          throw new Error('transient network failure');
        }),
      ).rejects.toThrow('transient network failure');
      expect(cache.size).toBe(0);

      const slowInitial = createDeferred<ResolvedDownloadDescriptor>();
      const fastRefresh = createDeferred<ResolvedDownloadDescriptor>();
      const pInitial = cache.resolve(req, () => slowInitial.promise);
      const pRefresh1 = cache.resolve({ ...req, forceRefresh: true }, () => fastRefresh.promise);
      const pRefresh2 = cache.resolve({ ...req, forceRefresh: true }, () => {
        throw new Error('concurrent forceRefresh should coalesce');
      });

      fastRefresh.resolve(makeBoundResult('fresh-after-rotate', SCOPE_A));
      expect(await pRefresh1).toEqual(makeDescriptor('fresh-after-rotate'));
      expect(await pRefresh2).toEqual(makeDescriptor('fresh-after-rotate'));

      slowInitial.resolve(makeBoundResult('old-before-rotate', SCOPE_A));
      expect(await pInitial).toEqual(makeDescriptor('old-before-rotate'));
      expect(cache.peek(req)).toEqual(makeDescriptor('fresh-after-rotate'));

      const displaced = createDeferred<ResolvedDownloadDescriptor>();
      const replacing = createDeferred<ResolvedDownloadDescriptor>();
      let displacedSignal: AbortSignal | undefined;
      const pDisplaced = cache.resolve({ fileId: 'file_displaced', versionId: 'ver_1', intent: 'preview' }, (ctx) => {
        displacedSignal = ctx.signal;
        return displaced.promise;
      });
      const pReplacing = cache.resolve({ fileId: 'file_displaced', versionId: 'ver_1', intent: 'preview', forceRefresh: true }, () => replacing.promise);
      cache.invalidate({ fileId: 'file_displaced' });
      expect(displacedSignal?.aborted).toBe(true);
      await expect(pDisplaced).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE' });
      await expect(pReplacing).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE' });
    });

    it('settles all coalesced waiters when cloning fails on uncached or cached delivery', async () => {
      interface CustomDescriptor {
        url: string;
        fn: () => void;
      }
      const clock = createClock();
      const cache = createDownloadDescriptorCache<CustomDescriptor>({
        scope: SCOPE_A,
        now: clock.now,
        validate: (value) => value as CustomDescriptor,
        shouldCache: () => false,
      });

      const deferred = createDeferred<ResolvedDownloadDescriptor<CustomDescriptor>>();
      const p1 = cache.resolve({ fileId: 'file_uncloneable', versionId: 'ver_1', intent: 'preview' }, () => deferred.promise);
      const p2 = cache.resolve({ fileId: 'file_uncloneable', versionId: 'ver_1', intent: 'preview' }, () => deferred.promise);

      deferred.resolve({
        descriptor: { url: 'https://storage.example.test/fn', fn: () => {} },
        authenticatedScope: SCOPE_A,
      });

      await expect(p1).rejects.toThrow();
      await expect(p2).rejects.toThrow();
      expect(cache.size).toBe(0);

      // A delivery copy that is refused rejects every waiter without storing.
      const refusedCopyCache = createDownloadDescriptorCache<DownloadDescriptor & { then?: string }>({
        scope: SCOPE_A,
        now: clock.now,
        defaultTtlMs: 60_000,
        validate: (value) => ({ ...(value as DownloadDescriptor), then: 'refused on delivery' }),
      });
      const d2 = createDeferred<ResolvedDownloadDescriptor>();
      const q1 = refusedCopyCache.resolve({ fileId: 'file_refused_copy', versionId: 'ver_1', intent: 'preview' }, () => d2.promise);
      const q2 = refusedCopyCache.resolve({ fileId: 'file_refused_copy', versionId: 'ver_1', intent: 'preview' }, () => d2.promise);
      d2.resolve(makeBoundResult('refused', SCOPE_A));
      await expect(q1).rejects.toThrow('must not have a then property');
      await expect(q2).rejects.toThrow('must not have a then property');
      expect(refusedCopyCache.size).toBe(0);
    });

    it('keeps invalidation effective when shouldCache or a field read while copying synchronously invalidates the entry', async () => {
      const clock = createClock();
      let cacheRef!: ReturnType<typeof createDownloadDescriptorCache>;
      cacheRef = createDownloadDescriptorCache({
        scope: SCOPE_A,
        now: clock.now,
        defaultTtlMs: 60_000,
        shouldCache: () => {
          cacheRef.invalidate({ fileId: 'file_reentrant_1' });
          return true;
        },
      });

      await expect(
        cacheRef.resolve({ fileId: 'file_reentrant_1', versionId: 'ver_1', intent: 'preview' }, async () => makeBoundResult('r1', SCOPE_A)),
      ).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE' });
      expect(cacheRef.size).toBe(0);
      expect(cacheRef.peek({ fileId: 'file_reentrant_1', versionId: 'ver_1', intent: 'preview' })).toBeUndefined();

      let copyCacheRef!: ReturnType<typeof createDownloadDescriptorCache<DownloadDescriptor>>;
      copyCacheRef = createDownloadDescriptorCache<DownloadDescriptor>({
        scope: SCOPE_A,
        now: clock.now,
        defaultTtlMs: 60_000,
        validate: (value) => ({
          get url() {
            copyCacheRef.invalidate({ fileId: 'file_reentrant_2' });
            return (value as DownloadDescriptor).url;
          },
        }),
      });

      await expect(
        copyCacheRef.resolve({ fileId: 'file_reentrant_2', versionId: 'ver_1', intent: 'preview' }, async () => makeBoundResult('r2', SCOPE_A)),
      ).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE' });
      expect(copyCacheRef.size).toBe(0);
      expect(copyCacheRef.peek({ fileId: 'file_reentrant_2', versionId: 'ver_1', intent: 'preview' })).toBeUndefined();
    });

    it.each([
      ['invalidate', (c: ReturnType<typeof createDownloadDescriptorCache>) => c.invalidate({ fileId: 'file_hit' }), 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE'],
      ['clear', (c: ReturnType<typeof createDownloadDescriptorCache>) => c.clear(), 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE'],
      ['scope switch', (c: ReturnType<typeof createDownloadDescriptorCache>) => c.setScope(SCOPE_B_PRINCIPAL), 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE'],
      ['sign-out', (c: ReturnType<typeof createDownloadDescriptorCache>) => c.setScope(null), 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE'],
      ['dispose', (c: ReturnType<typeof createDownloadDescriptorCache>) => c.dispose(), 'FILEFN_DESCRIPTOR_CACHE_DISPOSED'],
    ] as const)('rejects warm hit and suppresses peek when the clock read after copying synchronously triggers %s', async (_label, mutate, expectedCode) => {
      const clock = createClock();
      // A lookup reads the clock once before it copies the entry, then again after.
      let readsUntilMutation = 0;
      let cache!: ReturnType<typeof createDownloadDescriptorCache>;
      cache = createDownloadDescriptorCache({
        scope: SCOPE_A,
        now: () => {
          if (readsUntilMutation > 0 && --readsUntilMutation === 0) mutate(cache);
          return clock.now();
        },
        defaultTtlMs: 60_000,
      });
      const req = { fileId: 'file_hit', versionId: 'ver_1', intent: 'preview' as const };
      await cache.resolve(req, async () => makeBoundResult('warm', SCOPE_A));
      expect(cache.size).toBe(1);

      readsUntilMutation = 2;
      await expect(cache.resolve(req, async () => makeBoundResult('unused', SCOPE_A))).rejects.toMatchObject({
        code: expectedCode,
      });
      expect(readsUntilMutation).toBe(0);
      expect(cache.size).toBe(0);

      // Same check on peek(): never returns a descriptor invalidated/disposed/switched while it runs.
      let peekReadsUntilMutation = 0;
      let peekCache!: ReturnType<typeof createDownloadDescriptorCache>;
      peekCache = createDownloadDescriptorCache({
        scope: SCOPE_A,
        now: () => {
          if (peekReadsUntilMutation > 0 && --peekReadsUntilMutation === 0) mutate(peekCache);
          return clock.now();
        },
        defaultTtlMs: 60_000,
      });
      await peekCache.resolve(req, async () => makeBoundResult('warm-peek', SCOPE_A));
      peekReadsUntilMutation = 2;
      expect(peekCache.peek(req)).toBeUndefined();
      expect(peekReadsUntilMutation).toBe(0);
      expect(peekCache.size).toBe(0);
    });

    it('reloads instead of serving stale entry if the clock passes expiry while the entry is copied', async () => {
      const clock = createClock(100_000);
      let readsUntilAdvance = 0;
      const cache = createDownloadDescriptorCache({
        scope: SCOPE_A,
        // The first read of a lookup comes before the copy, the second after it.
        now: () => {
          if (readsUntilAdvance > 0 && --readsUntilAdvance === 0) clock.advance(16_000);
          return clock.now();
        },
        defaultTtlMs: 20_000,
        expirySkewMs: 5_000,
      });
      const req = { fileId: 'file_clock_copy', versionId: 'ver_1', intent: 'preview' as const };
      let calls = 0;
      const loader = vi.fn(async () => makeBoundResult(`v${++calls}`, SCOPE_A));

      expect((await cache.resolve(req, loader)).url).toContain('/v1');
      readsUntilAdvance = 2;
      expect((await cache.resolve(req, loader)).url).toContain('/v2');
      expect(loader).toHaveBeenCalledTimes(2);
    });
  });

  describe('stale response fencing across scope switches, session transitions, invalidation, and disposal', () => {
    it.each([
      ['principal switch', SCOPE_B_PRINCIPAL],
      ['tenant switch', SCOPE_B_TENANT],
      ['authority switch', SCOPE_B_AUTHORITY],
      ['sessionGeneration reauthentication', { ...SCOPE_A, sessionGeneration: 2 }],
      ['sign-out (null scope)', null],
    ] as const)('fences in-flight responses and clears entries on %s via setScope', async (_label, nextScope) => {
      const clock = createClock();
      const cache = createDownloadDescriptorCache({ scope: SCOPE_A, now: clock.now, defaultTtlMs: 60_000 });

      await cache.resolve({ fileId: 'file_cached', versionId: 'ver_1', intent: 'preview' }, async () => makeBoundResult('cached-a', SCOPE_A));
      expect(cache.size).toBe(1);

      const inflight = createDeferred<ResolvedDownloadDescriptor>();
      let loaderSignal: AbortSignal | undefined;
      const pending = cache.resolve({ fileId: 'file_inflight', versionId: 'ver_1', intent: 'download' }, (ctx) => {
        loaderSignal = ctx.signal;
        return inflight.promise;
      });
      const beforeGen = cache.generation;

      cache.setScope(nextScope);

      expect(cache.generation).toBe(beforeGen + 1);
      expect(cache.size).toBe(0);
      expect(loaderSignal?.aborted).toBe(true);
      await expect(pending).rejects.toMatchObject({
        name: 'DownloadDescriptorCacheError',
        code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE',
      });

      inflight.resolve(makeBoundResult('stale-leaked', SCOPE_A));
      await settleLoads();
      expect(cache.size).toBe(0);
      if (nextScope) {
        expect(cache.peek({ fileId: 'file_inflight', versionId: 'ver_1', intent: 'download' })).toBeUndefined();
      }
    });

    it('fences an in-flight response on A -> B -> A via setScope', async () => {
      const clock = createClock();
      const cache = createDownloadDescriptorCache({ scope: SCOPE_A, now: clock.now, defaultTtlMs: 60_000 });
      const inflight = createDeferred<ResolvedDownloadDescriptor>();

      const pending = cache.resolve({ fileId: 'file_1', versionId: 'ver_1', intent: 'preview' }, () => inflight.promise);
      cache.setScope(SCOPE_B_PRINCIPAL);
      cache.setScope(SCOPE_A);

      await expect(pending).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE' });
      inflight.resolve(makeBoundResult('stale-a', SCOPE_A));
      await settleLoads();
      expect(cache.peek({ fileId: 'file_1', versionId: 'ver_1', intent: 'preview' })).toBeUndefined();
    });

    it('requires sessionGeneration for getScope and fences A -> B -> A and sign-out round trips between polls', async () => {
      const clock = createClock();
      let currentScope: PolledDownloadDescriptorCacheScope | null = { ...SCOPE_A, sessionGeneration: 1 };
      const cache = createDownloadDescriptorCache({
        getScope: () => currentScope,
        now: clock.now,
        defaultTtlMs: 60_000,
      });

      expect(() => cache.setScope(SCOPE_B_PRINCIPAL)).toThrow(TypeError);

      await cache.resolve({ fileId: 'file_cached', versionId: 'ver_1', intent: 'preview' }, async (ctx) => makeBoundResult('a-gen1', ctx.scope));
      expect(cache.size).toBe(1);

      // Host leaves Alice (gen 1) -> Bob (gen 2) -> Alice (gen 3) while request is in flight with zero cache calls in between.
      const inflight = createDeferred<ResolvedDownloadDescriptor>();
      const pending = cache.resolve({ fileId: 'file_aba', versionId: 'ver_1', intent: 'preview' }, () => inflight.promise);
      currentScope = { ...SCOPE_B_PRINCIPAL, sessionGeneration: 2 };
      currentScope = { ...SCOPE_A, sessionGeneration: 3 };
      inflight.resolve(makeBoundResult('stale-gen1', { ...SCOPE_A, sessionGeneration: 1 }));

      await expect(pending).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE' });
      expect(cache.size).toBe(0);
      expect(cache.peek({ fileId: 'file_cached', versionId: 'ver_1', intent: 'preview' })).toBeUndefined();
      expect(cache.peek({ fileId: 'file_aba', versionId: 'ver_1', intent: 'preview' })).toBeUndefined();

      // New session generation resolves cleanly.
      const gen3 = await cache.resolve({ fileId: 'file_aba', versionId: 'ver_1', intent: 'preview' }, async (ctx) => makeBoundResult('gen3', ctx.scope));
      expect(gen3.url).toContain('gen3');
      expect(cache.getActiveScope()).toEqual({ ...SCOPE_A, sessionGeneration: 3 });

      // Missing sessionGeneration from getScope fails closed and clears cache.
      currentScope = SCOPE_A as unknown as PolledDownloadDescriptorCacheScope;
      await expect(
        cache.resolve({ fileId: 'file_bad', versionId: 'ver_1', intent: 'preview' }, async () => makeBoundResult('x', SCOPE_A)),
      ).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_INVALID_SCOPE' });
      expect(cache.size).toBe(0);
    });

    it('fences sign-out and same-principal re-sign-in that occur entirely between getScope polls', async () => {
      const clock = createClock();
      let currentScope: PolledDownloadDescriptorCacheScope | null = { ...SCOPE_A, sessionGeneration: 'auth-1' };
      const cache = createDownloadDescriptorCache({
        getScope: () => currentScope,
        now: clock.now,
        defaultTtlMs: 60_000,
      });

      await cache.resolve({ fileId: 'file_cached', versionId: 'ver_1', intent: 'download' }, async (ctx) => makeBoundResult('s1-cached', ctx.scope));
      const inflight = createDeferred<ResolvedDownloadDescriptor>();
      const pending = cache.resolve({ fileId: 'file_reauth', versionId: 'ver_1', intent: 'download' }, () => inflight.promise);

      // Sign out and re-sign-in as the exact same principal with a new sessionGeneration between polls.
      currentScope = null;
      currentScope = { ...SCOPE_A, sessionGeneration: 'auth-2' };

      inflight.resolve(makeBoundResult('s1-inflight', { ...SCOPE_A, sessionGeneration: 'auth-1' }));
      await expect(pending).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE' });
      expect(cache.size).toBe(0);
      expect(cache.peek({ fileId: 'file_cached', versionId: 'ver_1', intent: 'download' })).toBeUndefined();
      expect(cache.getActiveScope()).toEqual({ ...SCOPE_A, sessionGeneration: 'auth-2' });
    });

    it('keeps scope transitions atomic when an abort listener re-entrantly signs out, switches scope, or disposes', async () => {
      const clock = createClock();

      // Re-entrant sign-out during setScope(SCOPE_B) wins over the outer switch.
      const c1 = createDownloadDescriptorCache({ scope: SCOPE_A, now: clock.now, defaultTtlMs: 60_000 });
      const d1 = createDeferred<ResolvedDownloadDescriptor>();
      const p1 = c1.resolve({ fileId: 'file_reentrant_signout', versionId: 'ver_1', intent: 'download' }, (ctx) => {
        ctx.signal.addEventListener('abort', () => c1.setScope(null), { once: true });
        return d1.promise;
      });
      c1.setScope(SCOPE_B_PRINCIPAL);
      await expect(p1).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE' });
      expect(c1.getActiveScope()).toBeNull();
      await expect(
        c1.resolve({ fileId: 'file_after_signout', versionId: 'ver_1', intent: 'download' }, async () => makeBoundResult('nope', SCOPE_B_PRINCIPAL)),
      ).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_SCOPE_REQUIRED' });

      // Re-entrant switch to SCOPE_B_TENANT during setScope(SCOPE_B_PRINCIPAL) wins.
      const c2 = createDownloadDescriptorCache({ scope: SCOPE_A, now: clock.now, defaultTtlMs: 60_000 });
      const d2 = createDeferred<ResolvedDownloadDescriptor>();
      const p2 = c2.resolve({ fileId: 'file_reentrant_switch', versionId: 'ver_1', intent: 'download' }, (ctx) => {
        ctx.signal.addEventListener('abort', () => c2.setScope(SCOPE_B_TENANT), { once: true });
        return d2.promise;
      });
      c2.setScope(SCOPE_B_PRINCIPAL);
      await expect(p2).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE' });
      expect(c2.getActiveScope()).toEqual({ ...SCOPE_B_TENANT, sessionGeneration: null });

      // Re-entrant dispose() during setScope(SCOPE_B_PRINCIPAL) wins.
      const c3 = createDownloadDescriptorCache({ scope: SCOPE_A, now: clock.now, defaultTtlMs: 60_000 });
      const d3 = createDeferred<ResolvedDownloadDescriptor>();
      const p3 = c3.resolve({ fileId: 'file_reentrant_dispose', versionId: 'ver_1', intent: 'download' }, (ctx) => {
        ctx.signal.addEventListener('abort', () => c3.dispose(), { once: true });
        return d3.promise;
      });
      c3.setScope(SCOPE_B_PRINCIPAL);
      await expect(p3).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE' });
      expect(c3.disposed).toBe(true);
      expect(c3.getActiveScope()).toBeNull();
    });

    it('supports subscribeScope with getScope for eager mid-flight abort and cleans up on dispose', async () => {
      const clock = createClock();
      let currentScope: PolledDownloadDescriptorCacheScope | null = { ...SCOPE_A, sessionGeneration: 'sess-1' };
      const listeners = new Set<() => void>();
      const unsubscribe = vi.fn(() => listeners.clear());
      const cache = createDownloadDescriptorCache({
        getScope: () => currentScope,
        subscribeScope: (listener) => {
          listeners.add(listener);
          return unsubscribe;
        },
        now: clock.now,
        defaultTtlMs: 60_000,
      });

      const inflight = createDeferred<ResolvedDownloadDescriptor>();
      let loaderSignal: AbortSignal | undefined;
      const pending = cache.resolve({ fileId: 'file_sub', versionId: 'ver_1', intent: 'preview' }, (ctx) => {
        loaderSignal = ctx.signal;
        return inflight.promise;
      });

      currentScope = { ...SCOPE_B_PRINCIPAL, sessionGeneration: 'sess-2' };
      for (const listener of listeners) listener();

      expect(loaderSignal?.aborted).toBe(true);
      await expect(pending).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE' });

      cache.dispose();
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    });

    it('stores a live load within the wait the late-response checks use', async () => {
      const cache = createDownloadDescriptorCache({ scope: SCOPE_A, now: createClock().now, defaultTtlMs: 60_000 });
      const custom = createDeferred<ResolvedDownloadDescriptor>();
      void cache.resolve({ fileId: 'file_live', versionId: 'ver_1', intent: 'preview' }, () => custom.promise);
      custom.resolve(makeBoundResult('live', SCOPE_A));
      await settleLoads();
      expect(cache.size).toBe(1);

      const answer = createDeferred<Response>();
      const fetchEntered = createDeferred<void>();
      const builtIn = createDownloadDescriptorCache({
        scope: SCOPE_A,
        now: createClock().now,
        defaultTtlMs: 60_000,
        getAuthHeaders: (scope) => testAuthHeaders(scope),
        fetch: () => { fetchEntered.resolve(); return answer.promise; },
      });
      void builtIn.resolve({ fileId: 'file_live', versionId: 'ver_1', intent: 'preview' });
      await fetchEntered.promise;
      answer.resolve(new Response(JSON.stringify({ ok: true, data: makeDescriptor('live') }), { status: 200 }));
      await settleLoads();
      expect(builtIn.size).toBe(1);
    });

    it.each([
      ['sign-out', (c: ReturnType<typeof createDownloadDescriptorCache>) => c.setScope(null), null],
      ['switch', (c: ReturnType<typeof createDownloadDescriptorCache>) => c.setScope(SCOPE_B_TENANT), SCOPE_B_TENANT],
      ['disposal', (c: ReturnType<typeof createDownloadDescriptorCache>) => c.dispose(), null],
    ] as const)('keeps a %s made while setScope reads its argument', (_label, change, expected) => {
      const cache = createDownloadDescriptorCache({ scope: SCOPE_A, now: createClock().now });
      cache.setScope({
        ...SCOPE_B_PRINCIPAL,
        get principalId() { change(cache); return SCOPE_B_PRINCIPAL.principalId; },
      });
      if (expected === null) expect(cache.getActiveScope()).toBeNull();
      else expect(cache.getActiveScope()).toMatchObject(expected);
    });

    it.each([
      ['throws', (): string => { throw new Error('unreadable scope'); }, 'unreadable scope'],
      ['is invalid', (): string => '', 'principalId'],
    ] as const)('keeps a switch made while setScope reads an argument that then %s', (_label, read, message) => {
      const cache = createDownloadDescriptorCache({ scope: SCOPE_A, now: createClock().now });
      expect(() => cache.setScope({
        ...SCOPE_B_PRINCIPAL,
        get principalId() { cache.setScope(SCOPE_B_TENANT); return read(); },
      })).toThrow(message);
      expect(cache.getActiveScope()).toMatchObject(SCOPE_B_TENANT);
    });

    describe('when a scope is published while getScope is being read', () => {
      const older: PolledDownloadDescriptorCacheScope = { ...SCOPE_A, sessionGeneration: 1 };
      const newer: PolledDownloadDescriptorCacheScope = { ...SCOPE_B_PRINCIPAL, sessionGeneration: 2 };

      /** Runs `during` inside the next `getScope` call only, with the listener the cache subscribed. */
      function publishingCache(during: (host: { current: PolledDownloadDescriptorCacheScope; publish: () => void }) => PolledDownloadDescriptorCacheScope) {
        const host = { current: older, publish: () => {} };
        let armed = false;
        const cache = createDownloadDescriptorCache({
          getScope: () => {
            if (!armed) return host.current;
            armed = false;
            return during(host);
          },
          subscribeScope: (listener) => { host.publish = listener; },
          now: createClock().now,
          defaultTtlMs: 60_000,
        });
        return { cache, arm: () => { armed = true; } };
      }

      it.each([
        ['a field getter publishes it', (host) => ({
          ...older,
          get principalId() { host.current = newer; host.publish(); return older.principalId; },
        })],
        ['a field getter publishes it and throws', (host) => ({
          ...older,
          get principalId(): string { host.current = newer; host.publish(); throw new Error('unreadable scope'); },
        })],
        ['the listener runs before getScope moves on to it', (host) => { host.publish(); host.current = newer; return newer; }],
      ] satisfies [string, Parameters<typeof publishingCache>[0]][])('ends on the newer scope when %s', async (_label, during) => {
        const { cache, arm } = publishingCache(during);
        expect(cache.getActiveScope()).toMatchObject(older);
        arm();
        expect(cache.getActiveScope()).toMatchObject(newer);

        const loading = createDeferred<ResolvedDownloadDescriptor>();
        const pending = cache.resolve({ fileId: 'file_newer', versionId: 'ver_1', intent: 'preview' }, () => loading.promise);
        loading.resolve(makeBoundResult('newer', newer));
        expect(await pending).toEqual(makeDescriptor('newer'));
      });

      it('never serves the older scope when disturbed reads repeat it', async () => {
        let current = older;
        let disturbedReads = 0;
        let publish = () => {};
        const cache = createDownloadDescriptorCache({
          getScope: () => {
            const snapshot = current;
            if (disturbedReads > 0) {
              disturbedReads -= 1;
              if (disturbedReads === 0) current = newer;
              publish();
            }
            return snapshot;
          },
          subscribeScope: (listener) => { publish = listener; },
          now: createClock().now,
          defaultTtlMs: 60_000,
        });
        const req = { fileId: 'file_repeated', versionId: 'ver_1', intent: 'preview' as const };
        await cache.resolve(req, async () => makeBoundResult('older', older));
        disturbedReads = 2;
        expect(await cache.resolve(req, async () => makeBoundResult('newer', newer))).toEqual(makeDescriptor('newer'));
        expect(cache.getActiveScope()).toMatchObject(newer);
      });

      it('signs out when getScope announces a change on every read, after three reads', async () => {
        let publish = () => {};
        let announcing = false;
        const getScope = vi.fn(() => {
          if (announcing) publish();
          return older;
        });
        const cache = createDownloadDescriptorCache({
          getScope,
          subscribeScope: (listener) => { publish = listener; },
          now: createClock().now,
          defaultTtlMs: 60_000,
        });
        const req = { fileId: 'file_announcing', versionId: 'ver_1', intent: 'preview' as const };
        const loader = vi.fn(async () => makeBoundResult('older', older));
        await cache.resolve(req, loader);
        expect(cache.size).toBe(1);
        getScope.mockClear();
        announcing = true;
        await expect(cache.resolve(req, loader)).rejects.toThrow('kept changing');
        expect(getScope).toHaveBeenCalledTimes(3);
        expect(cache.size).toBe(0);
        expect(loader).toHaveBeenCalledTimes(1);
      });

      it('signs out when the scope never settles', () => {
        let reads = 0;
        let publish = () => {};
        const cache = createDownloadDescriptorCache({
          getScope: () => {
            reads += 1;
            const scope = { ...older, sessionGeneration: reads };
            if (reads > 1) publish();
            return scope;
          },
          subscribeScope: (listener) => { publish = listener; },
          now: createClock().now,
        });
        expect(cache.getActiveScope()).toMatchObject({ sessionGeneration: 1 });
        const { generation } = cache;
        expect(() => cache.getActiveScope()).toThrow('kept changing');
        expect(reads).toBe(4);
        expect(cache.generation).toBeGreaterThan(generation);
      });
    });

    it('supports targeted invalidation and prevents superseded loads from overwriting fresh loads', async () => {
      const clock = createClock();
      const cache = createDownloadDescriptorCache({ scope: SCOPE_A, now: clock.now, defaultTtlMs: 60_000 });

      await cache.resolve({ fileId: 'file_1', versionId: 'ver_1', intent: 'preview' }, async () => makeBoundResult('f1-v1-p', SCOPE_A));
      await cache.resolve({ fileId: 'file_1', versionId: 'ver_1', intent: 'download' }, async () => makeBoundResult('f1-v1-d', SCOPE_A));
      await cache.resolve({ fileId: 'file_2', versionId: 'ver_1', intent: 'preview' }, async () => makeBoundResult('f2-v1-p', SCOPE_A));

      const oldLoad = createDeferred<ResolvedDownloadDescriptor>();
      const oldPending = cache.resolve({ fileId: 'file_1', versionId: 'ver_2', intent: 'preview' }, () => oldLoad.promise);

      cache.invalidate({ fileId: 'file_1' });

      await expect(oldPending).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE' });
      expect(cache.peek({ fileId: 'file_1', versionId: 'ver_1', intent: 'preview' })).toBeUndefined();
      expect(cache.peek({ fileId: 'file_1', versionId: 'ver_1', intent: 'download' })).toBeUndefined();
      expect(cache.peek({ fileId: 'file_2', versionId: 'ver_1', intent: 'preview' })).toBeDefined();

      const fresh = await cache.resolve({ fileId: 'file_1', versionId: 'ver_2', intent: 'preview' }, async () =>
        makeBoundResult('f1-v2-fresh', SCOPE_A),
      );
      oldLoad.resolve(makeBoundResult('f1-v2-stale', SCOPE_A));
      await settleLoads();
      expect(cache.peek({ fileId: 'file_1', versionId: 'ver_2', intent: 'preview' })).toEqual(fresh);
    });

    it('fences in-flight loads and refuses new resolves after dispose()', async () => {
      const clock = createClock();
      const cache = createDownloadDescriptorCache({ scope: SCOPE_A, now: clock.now, defaultTtlMs: 60_000 });
      const inflight = createDeferred<ResolvedDownloadDescriptor>();
      const pending = cache.resolve({ fileId: 'file_1', versionId: 'ver_1', intent: 'preview' }, () => inflight.promise);

      cache.dispose();
      expect(cache.disposed).toBe(true);
      expect(cache.size).toBe(0);
      await expect(pending).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_DISPOSED' });

      inflight.resolve(makeBoundResult('after-dispose', SCOPE_A));
      await settleLoads();
      expect(cache.size).toBe(0);
      expect(cache.peek({ fileId: 'file_1', versionId: 'ver_1', intent: 'preview' })).toBeUndefined();
      await expect(
        cache.resolve({ fileId: 'file_1', versionId: 'ver_1', intent: 'preview' }, async () => makeBoundResult('nope', SCOPE_A)),
      ).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_DISPOSED' });
    });
  });

  describe('trust boundary, credential binding, and untrusted input validation', () => {
    it('never trusts request.scope without host-selected active scope and rejects spoofed scopes', async () => {
      const clock = createClock();

      // Zero-config cache starts signed-out and refuses untrusted request.scope on both resolve and peek.
      const unconfigured = createDownloadDescriptorCache({ now: clock.now, defaultTtlMs: 60_000 });
      await expect(
        unconfigured.resolve({ scope: SCOPE_A, fileId: 'file_1', versionId: 'ver_1', intent: 'preview' }, async () => makeBoundResult('x', SCOPE_A)),
      ).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_SCOPE_REQUIRED' });
      expect(unconfigured.peek({ scope: SCOPE_A, fileId: 'file_1', versionId: 'ver_1', intent: 'preview' })).toBeUndefined();

      // Once host selects SCOPE_A, mutating caller's object does not alter bound scope,
      // and mismatched request.scope is refused on resolve and hidden on peek.
      const mutableScope: DownloadDescriptorCacheScope = { ...SCOPE_A };
      const cache = createDownloadDescriptorCache({ scope: mutableScope, now: clock.now, defaultTtlMs: 60_000 });
      mutableScope.principalId = 'user_attacker';
      expect(cache.getActiveScope()?.principalId).toBe('user_alice');

      await cache.resolve({ fileId: 'file_1', versionId: 'ver_1', intent: 'preview' }, async () => makeBoundResult('alice-secret', SCOPE_A));
      await expect(
        cache.resolve({ scope: SCOPE_B_PRINCIPAL, fileId: 'file_1', versionId: 'ver_1', intent: 'preview' }, async () => makeBoundResult('x', SCOPE_B_PRINCIPAL)),
      ).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_SCOPE_MISMATCH' });
      expect(cache.peek({ scope: SCOPE_B_PRINCIPAL, fileId: 'file_1', versionId: 'ver_1', intent: 'preview' })).toBeUndefined();

      // When signed out, an untrusted request.scope cannot bypass signed-out state.
      cache.setScope(null);
      await expect(
        cache.resolve({ scope: SCOPE_A, fileId: 'file_1', versionId: 'ver_1', intent: 'preview' }, async () => makeBoundResult('x', SCOPE_A)),
      ).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_SCOPE_REQUIRED' });
      expect(cache.peek({ scope: SCOPE_A, fileId: 'file_1', versionId: 'ver_1', intent: 'preview' })).toBeUndefined();
    });

    it('refuses unbound or scope-mismatched resolver responses and supports getAuthHeaders and verifyBinding', async () => {
      const clock = createClock();
      const cache = createDownloadDescriptorCache({ scope: SCOPE_A, now: clock.now, defaultTtlMs: 60_000 });

      // Descriptor without authenticatedScope, getAuthHeaders, or verifyBinding is refused.
      await expect(
        cache.resolve({ fileId: 'file_unbound', intent: 'preview' }, async () => ({ descriptor: makeDescriptor('ambient-cookie-leak') })),
      ).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_BINDING_REQUIRED' });
      expect(cache.size).toBe(0);

      // Resolver reports descriptor was actually authorized for Bob while cache scope is Alice.
      await expect(
        cache.resolve({ fileId: 'file_wrong_principal', intent: 'preview' }, async () => makeBoundResult('bob-doc', SCOPE_B_PRINCIPAL)),
      ).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_SCOPE_MISMATCH' });
      expect(cache.size).toBe(0);

      // Even when getAuthHeaders is configured, a custom loader returning a
      // descriptor without authenticatedScope or verifyBinding fails closed.
      let seenContext: DownloadDescriptorResolveContext | undefined;
      const boundCache = createDownloadDescriptorCache({
        scope: SCOPE_A,
        now: clock.now,
        defaultTtlMs: 60_000,
        getAuthHeaders: (scope) => testAuthHeaders(scope),
      });
      await expect(
        boundCache.resolve({ fileId: 'file_unbound_custom', intent: 'download' }, async (ctx) => {
          seenContext = ctx;
          return { descriptor: makeDescriptor('ignored-headers') };
        }),
      ).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_BINDING_REQUIRED' });
      expect(seenContext?.credentials).toBe('omit');
      expect(seenContext?.authHeaders).toEqual({ authorization: 'Bearer test-user_alice-tenant_1' });
      expect(Object.isFrozen(seenContext?.authHeaders)).toBe(true);
      expect(boundCache.size).toBe(0);

      // A custom loader with getAuthHeaders succeeds once it returns matching authenticatedScope.
      const customBound = await boundCache.resolve({ fileId: 'file_bound_custom', intent: 'download' }, async (ctx) =>
        makeBoundResult('bound-ok', ctx.scope),
      );
      expect(customBound).toEqual(makeDescriptor('bound-ok'));

      // Even with getAuthHeaders, a mismatched authenticatedScope is still refused.
      await expect(
        boundCache.resolve({ fileId: 'file_bound_mismatch', intent: 'download' }, async () => makeBoundResult('wrong', SCOPE_B_PRINCIPAL)),
      ).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_SCOPE_MISMATCH' });

      // Missing credentials from getAuthHeaders fail closed before invoking the resolver.
      const loaderNeverCalled = vi.fn(async () => makeBoundResult('never', SCOPE_A));
      const noCredsCache = createDownloadDescriptorCache({
        scope: SCOPE_A,
        now: clock.now,
        defaultTtlMs: 60_000,
        getAuthHeaders: () => null,
      });
      await expect(noCredsCache.resolve({ fileId: 'file_no_creds', intent: 'preview' }, loaderNeverCalled)).rejects.toMatchObject({
        code: 'FILEFN_DESCRIPTOR_CACHE_BINDING_REQUIRED',
      });
      expect(loaderNeverCalled).not.toHaveBeenCalled();

      // Scope switch while async getAuthHeaders is pending fences before calling loader.
      const pendingHeaders = createDeferred<Record<string, string>>();
      const asyncCredsCache = createDownloadDescriptorCache({
        scope: SCOPE_A,
        now: clock.now,
        defaultTtlMs: 60_000,
        getAuthHeaders: () => pendingHeaders.promise,
      });
      const pAuthSwitch = asyncCredsCache.resolve({ fileId: 'file_auth_race', intent: 'preview' }, loaderNeverCalled);
      asyncCredsCache.setScope(SCOPE_B_PRINCIPAL);
      pendingHeaders.resolve(testAuthHeaders(SCOPE_A));
      await expect(pAuthSwitch).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE' });
      expect(loaderNeverCalled).not.toHaveBeenCalled();

      // verifyBinding rejects mismatched scope or false, and accepts matching scope.
      let verifiedScope: DownloadDescriptorCacheScope | boolean = SCOPE_B_TENANT;
      const verifiedCache = createDownloadDescriptorCache({
        scope: SCOPE_A,
        now: clock.now,
        defaultTtlMs: 60_000,
        verifyBinding: () => verifiedScope,
      });
      await expect(
        verifiedCache.resolve({ fileId: 'file_verify', intent: 'preview' }, async () => ({ descriptor: makeDescriptor('tenant-mismatch') })),
      ).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_SCOPE_MISMATCH' });

      verifiedScope = false;
      await expect(
        verifiedCache.resolve({ fileId: 'file_verify', intent: 'preview' }, async () => ({ descriptor: makeDescriptor('false-check') })),
      ).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_SCOPE_MISMATCH' });

      verifiedScope = SCOPE_A;
      expect(
        await verifiedCache.resolve({ fileId: 'file_verify', intent: 'preview' }, async () => ({ descriptor: makeDescriptor('verified-ok') })),
      ).toEqual(makeDescriptor('verified-ok'));
    });

    it('binds authority, auth headers, credentials omit, and pre-send fencing through built-in downloadDescriptor transport', async () => {
      const clock = createClock(400_000);
      const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
      const fakeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = String(input);
        calls.push({ url, init });
        const auth = (init?.headers as Record<string, string> | undefined)?.authorization ?? 'none';
        return new Response(
          JSON.stringify({
            ok: true,
            data: { url: `https://storage.example.test/signed?for=${encodeURIComponent(auth)}` },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      });

      const cache = createDownloadDescriptorCache({
        scope: SCOPE_A,
        now: clock.now,
        defaultTtlMs: 30_000,
        expirySkewMs: 5_000,
        getAuthHeaders: (scope) => testAuthHeaders(scope),
        fetch: fakeFetch as unknown as typeof fetch,
      });

      const req = { fileId: 'file_http', versionId: 'ver_1', intent: 'download' as const };
      const first = await cache.resolve(req);
      expect(first.url).toBe('https://storage.example.test/signed?for=Bearer%20test-user_alice-tenant_1');
      expect(calls).toHaveLength(1);
      expect(calls[0]!.url).toBe('https://files-a.example.test/file_http/versions/ver_1/download');
      expect(calls[0]!.init?.credentials).toBe('omit');
      expect(calls[0]!.init?.redirect).toBe('error');
      expect(calls[0]!.init?.headers).toEqual({ authorization: 'Bearer test-user_alice-tenant_1' });

      // Warm hit reuses cached descriptor without hitting fetch again.
      expect(await cache.resolve(req)).toEqual(first);
      expect(calls).toHaveLength(1);

      // Switching authority/principal clears cache and sends the new scope's URL and headers.
      cache.setScope(SCOPE_B_AUTHORITY);
      const second = await cache.resolve(req);
      expect(second.url).toBe('https://storage.example.test/signed?for=Bearer%20test-user_alice-tenant_1');
      expect(calls).toHaveLength(2);
      expect(calls[1]!.url).toBe('https://files-b.example.test/file_http/versions/ver_1/download');

      // Built-in transport refuses non-HTTP authority and variant keys.
      await expect(cache.resolve({ fileId: 'file_http', variant: 'thumb', intent: 'preview' })).rejects.toMatchObject({
        code: 'FILEFN_DESCRIPTOR_CACHE_INVALID_KEY',
      });
      cache.setScope({ authority: 'filefn-logical-id', principalId: 'user_alice' });
      await expect(cache.resolve({ fileId: 'file_http', intent: 'download' })).rejects.toMatchObject({
        code: 'FILEFN_DESCRIPTOR_CACHE_INVALID_SCOPE',
      });

      // Built-in transport fences mid-flight fetch on scope switch.
      const deferredResp = createDeferred<Response>();
      const fetchEntered = createDeferred<void>();
      let fetchSignal: AbortSignal | undefined;
      const slowCache = createDownloadDescriptorCache({
        scope: SCOPE_A,
        now: clock.now,
        defaultTtlMs: 30_000,
        getAuthHeaders: (scope) => testAuthHeaders(scope),
        fetch: ((_input: RequestInfo | URL, init?: RequestInit) => {
          fetchSignal = init?.signal ?? undefined;
          fetchEntered.resolve();
          return deferredResp.promise;
        }) as unknown as typeof fetch,
      });
      const pending = slowCache.resolve({ fileId: 'file_slow_http', versionId: 'ver_1', intent: 'download' });
      await fetchEntered.promise;
      slowCache.setScope(SCOPE_B_PRINCIPAL);
      expect(fetchSignal?.aborted).toBe(true);
      await expect(pending).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE' });
      deferredResp.resolve(new Response(JSON.stringify({ ok: true, data: { url: 'https://storage.example.test/late' } }), { status: 200 }));
      await settleLoads();
      expect(slowCache.size).toBe(0);
    });

    it.each([
      { authority: '', principalId: 'user_alice' },
      { authority: ['https://', 'test-user', ':', 'test-password', '@files.example.test'].join(''), principalId: 'user_alice' },
      { authority: ['https://', '@files.example.test'].join(''), principalId: 'user_alice' },
      { authority: 'https://files.example.test?token=1', principalId: 'user_alice' },
      { authority: 'https://files.example.test?', principalId: 'user_alice' },
      { authority: 'https://files.example.test#frag', principalId: 'user_alice' },
      { authority: 'https://files.example.test/a/../b', principalId: 'user_alice' },
      { authority: 'javascript:alert(1)', principalId: 'user_alice' },
      { authority: 'blob:https://files.example.test/id', principalId: 'user_alice' },
      { authority: 'ftp://files.example.test', principalId: 'user_alice' },
      { authority: 'https://files.example.test', principalId: '' },
      { authority: 'https://files.example.test', principalId: 'anonymous' },
      { authority: 'https://files.example.test', principalId: 'Anonymous' },
      { authority: 'https://files.example.test', principalId: 'user_alice', tenantId: '' },
      { authority: 'https://files.example.test', principalId: 'user_alice', sessionGeneration: -1 },
      { authority: 'https://files.example.test', principalId: 'user_alice', sessionGeneration: '' },
    ])('rejects invalid or unauthenticated scope %j', (badScope) => {
      expect(() => createDownloadDescriptorCache({ scope: badScope })).toThrow(DownloadDescriptorCacheError);
      const cache = createDownloadDescriptorCache();
      expect(() => cache.setScope(badScope)).toThrow(DownloadDescriptorCacheError);
    });

    it('rejects untrusted keys, invalid descriptors (including blob/javascript URLs), and invalid expiry metadata', async () => {
      const clock = createClock();
      const cache = createDownloadDescriptorCache({ scope: SCOPE_A, now: clock.now, defaultTtlMs: 60_000 });

      await expect(
        cache.resolve({ fileId: '../escape', versionId: 'ver_1', intent: 'preview' }, async () => makeBoundResult('x', SCOPE_A)),
      ).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_INVALID_KEY' });

      await expect(
        cache.resolve({ fileId: 'file_1', versionId: 'ver_1', intent: 'inline' as 'preview' }, async () => makeBoundResult('x', SCOPE_A)),
      ).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_INVALID_KEY' });

      for (const badUrl of ['blob:https://app.example.test/local-1', 'javascript:alert(1)', '//evil.example.test/a', 'relative.bin']) {
        await expect(
          cache.resolve({ fileId: 'file_1', versionId: 'ver_1', intent: 'preview' }, async () => ({
            descriptor: { url: badUrl },
            authenticatedScope: SCOPE_A,
          })),
        ).rejects.toThrow('Invalid download descriptor URL');
      }

      await expect(
        cache.resolve({ fileId: 'file_1', versionId: 'ver_1', intent: 'preview' }, async () => ({
          descriptor: { url: 'https://storage.example.test/ok', headers: { 'x-bad': 'a\r\nb' } },
          authenticatedScope: SCOPE_A,
        })),
      ).rejects.toThrow('Invalid download descriptor headers');

      for (const badWrapper of [
        { descriptor: makeDescriptor('ok'), authenticatedScope: SCOPE_A, expiresAt: '2026-12-21T12:00:00' },
        { descriptor: makeDescriptor('ok'), authenticatedScope: SCOPE_A, expiresAt: '+002026-12-21T12:00:00' },
        { descriptor: makeDescriptor('ok'), authenticatedScope: SCOPE_A, expiresAt: '-002026-12-21T12:00:00' },
        { descriptor: makeDescriptor('ok'), authenticatedScope: SCOPE_A, expiresAt: '2026-12-21' },
        { descriptor: makeDescriptor('ok'), authenticatedScope: SCOPE_A, expiresAt: 'Dec 21, 2026 12:00:00' },
        { descriptor: makeDescriptor('ok'), authenticatedScope: SCOPE_A, expiresAt: '2026-12-21T12:00:00+25:00' },
        { descriptor: makeDescriptor('ok'), authenticatedScope: SCOPE_A, expiresAt: 'not-a-date' },
        { descriptor: makeDescriptor('ok'), authenticatedScope: SCOPE_A, ttlMs: -1 },
        { descriptor: makeDescriptor('ok'), authenticatedScope: SCOPE_A, ttlMs: Number.NaN },
      ]) {
        await expect(
          cache.resolve({ fileId: 'file_1', versionId: 'ver_1', intent: 'preview' }, async () => badWrapper),
        ).rejects.toBeInstanceOf(DownloadDescriptorCacheError);
      }
      expect(cache.size).toBe(0);

      // Explicit-timezone ISO (including expanded year and numeric offset) and HTTP GMT dates parse deterministically.
      const tzCache = createDownloadDescriptorCache({ scope: SCOPE_A, now: () => Date.parse('2026-12-21T11:00:00Z'), expirySkewMs: 0 });
      for (const [id, expiresAt] of [
        ['tz_offset', '2026-12-21T17:30:00+05:30'],
        ['tz_expanded', '+002026-12-21T12:00:00Z'],
        ['tz_http', 'Mon, 21 Dec 2026 12:00:00 GMT'],
      ] as const) {
        await tzCache.resolve({ fileId: id, versionId: 'ver_1', intent: 'preview' }, async () => makeBoundResult(id, SCOPE_A, { expiresAt }));
        expect(tzCache.peek({ fileId: id, versionId: 'ver_1', intent: 'preview' })).toBeDefined();
      }
    });

    it('allows custom descriptor types with shouldCache to keep local/queued descriptors outside the shared cache', async () => {
      interface FakeRenderDescriptor {
        state: 'ready' | 'pending-local';
        url: string;
      }
      const clock = createClock();
      const cache = createDownloadDescriptorCache<FakeRenderDescriptor>({
        scope: SCOPE_A,
        now: clock.now,
        defaultTtlMs: 60_000,
        validate: (value) => value as FakeRenderDescriptor,
        shouldCache: (descriptor) => descriptor.state === 'ready' && !descriptor.url.startsWith('blob:'),
      });

      const localLoader = vi.fn(async (): Promise<ResolvedDownloadDescriptor<FakeRenderDescriptor>> => ({
        descriptor: { state: 'pending-local', url: 'blob:https://app.example.test/queued-object' },
        authenticatedScope: SCOPE_A,
      }));

      const first = await cache.resolve({ fileId: 'file_queued', versionId: 'ver_1', intent: 'preview' }, localLoader);
      expect(first.state).toBe('pending-local');
      expect(cache.size).toBe(0);
      expect(cache.peek({ fileId: 'file_queued', versionId: 'ver_1', intent: 'preview' })).toBeUndefined();

      await cache.resolve({ fileId: 'file_queued', versionId: 'ver_1', intent: 'preview' }, localLoader);
      expect(localLoader).toHaveBeenCalledTimes(2);
    });

    it('bypasses HTTP cache reads and writes with cache: no-store on built-in descriptor fetches', async () => {
      const clock = createClock(500_000);
      const makeOkResponse = (tag: string) =>
        new Response(JSON.stringify({ ok: true, data: { url: `https://storage.example.test/${tag}` } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      const seenInits: Array<RequestInit | undefined> = [];
      const cache = createDownloadDescriptorCache({
        scope: SCOPE_A,
        now: clock.now,
        defaultTtlMs: 30_000,
        getAuthHeaders: (scope) => testAuthHeaders(scope),
        fetch: vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
          seenInits.push(init);
          return makeOkResponse(`injected-${seenInits.length}`);
        }) as unknown as typeof fetch,
      });

      await cache.resolve({ fileId: 'file_nostore', intent: 'download' });
      cache.setScope(SCOPE_B_PRINCIPAL);
      await cache.resolve({ fileId: 'file_nostore', intent: 'download' });
      expect(seenInits).toHaveLength(2);
      for (const init of seenInits) {
        expect(init).toMatchObject({ cache: 'no-store', credentials: 'omit', redirect: 'error' });
      }

      const globalInits: Array<RequestInit | undefined> = [];
      const originalFetch = globalThis.fetch;
      globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        globalInits.push(init);
        return makeOkResponse('global');
      }) as unknown as typeof fetch;
      try {
        const globalCache = createDownloadDescriptorCache({
          scope: SCOPE_A, now: clock.now, defaultTtlMs: 30_000, getAuthHeaders: (scope) => testAuthHeaders(scope),
        });
        await globalCache.resolve({ fileId: 'file_global_nostore', intent: 'download' });
        expect(globalInits).toHaveLength(1);
        expect(globalInits[0]).toMatchObject({ cache: 'no-store', credentials: 'omit' });
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it('enforces built-in timeoutMs across getAuthHeaders and transport without starting late requests', async () => {
      vi.useFakeTimers();
      try {
        const clock = createClock(600_000);
        const authDeferred = createDeferred<Record<string, string>>();
        let authSignal: AbortSignal | undefined;
        const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ ok: true, data: { url: 'https://storage.example.test/late' } }), { status: 200 }));
        const cache = createDownloadDescriptorCache({
          scope: SCOPE_A, now: clock.now, defaultTtlMs: 30_000, timeoutMs: 50,
          getAuthHeaders: (_scope, signal) => { authSignal = signal; return authDeferred.promise; },
          fetch: fetchSpy as unknown as typeof fetch,
        });

        const req = { fileId: 'file_auth_timeout', intent: 'download' as const };
        const s1 = cache.resolve(req).then(() => null, (err) => err);
        const s2 = cache.resolve(req).then(() => null, (err) => err);
        await vi.advanceTimersByTimeAsync(50);
        expect(await Promise.all([s1, s2])).toMatchObject([{ name: 'TimeoutError' }, { name: 'TimeoutError' }]);
        expect(authSignal?.aborted).toBe(true);

        authDeferred.resolve(testAuthHeaders(SCOPE_A));
        await Promise.resolve();
        await Promise.resolve();
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(cache.size).toBe(0);

        let fetchSignal: AbortSignal | undefined;
        const sharedCache = createDownloadDescriptorCache({
          scope: SCOPE_A, now: clock.now, defaultTtlMs: 30_000, timeoutMs: 50,
          getAuthHeaders: async (scope) => { await new Promise((r) => setTimeout(r, 30)); return testAuthHeaders(scope); },
          fetch: ((_input: RequestInfo | URL, init?: RequestInit) => {
            fetchSignal = init?.signal ?? undefined;
            return new Promise<Response>(() => {});
          }) as unknown as typeof fetch,
        });
        const settledShared = sharedCache.resolve({ fileId: 'file_shared_deadline', intent: 'download' }).then(() => null, (err) => err);
        await vi.advanceTimersByTimeAsync(49);
        expect(fetchSignal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(await settledShared).toMatchObject({ name: 'TimeoutError' });
        expect(fetchSignal?.aborted).toBe(true);

        const nullAuthCache = createDownloadDescriptorCache({
          scope: SCOPE_A, now: clock.now, defaultTtlMs: 30_000, timeoutMs: 50,
          getAuthHeaders: () => null, fetch: fetchSpy as unknown as typeof fetch,
        });
        await expect(nullAuthCache.resolve({ fileId: 'file_null_auth', intent: 'download' })).rejects.toMatchObject({
          code: 'FILEFN_DESCRIPTOR_CACHE_BINDING_REQUIRED',
        });
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('checks waiter original signals before fulfillment when AbortSignal.any is absent and abort propagation is stopped', async () => {
      const clock = createClock(700_000);
      const originalAny = (AbortSignal as { any?: unknown }).any;
      Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true, writable: true });
      try {
        const cache = createDownloadDescriptorCache({ scope: SCOPE_A, now: clock.now, defaultTtlMs: 60_000 });
        const stopOnAbort = (c: AbortController) => c.signal.addEventListener('abort', (e) => e.stopImmediatePropagation());

        const c1 = new AbortController();
        stopOnAbort(c1);
        const d1 = createDeferred<ResolvedDownloadDescriptor>();
        const p1 = cache.resolve({ fileId: 'file_silent_abort', versionId: 'ver_1', intent: 'preview', signal: c1.signal }, () => d1.promise);
        c1.abort();
        d1.resolve(makeBoundResult('should-discard', SCOPE_A));
        await expect(p1).rejects.toMatchObject({ name: 'AbortError' });
        expect(cache.size).toBe(0);
        expect(cache.peek({ fileId: 'file_silent_abort', versionId: 'ver_1', intent: 'preview' })).toBeUndefined();

        const c2 = new AbortController();
        stopOnAbort(c2);
        const cLive = new AbortController();
        const d2 = createDeferred<ResolvedDownloadDescriptor>();
        const req2 = { fileId: 'file_partial_silent_abort', versionId: 'ver_1', intent: 'download' as const };
        const pAborted = cache.resolve({ ...req2, signal: c2.signal }, () => d2.promise);
        const pLive = cache.resolve({ ...req2, signal: cLive.signal }, () => d2.promise);
        c2.abort();
        d2.resolve(makeBoundResult('kept-for-live', SCOPE_A));
        await expect(pAborted).rejects.toMatchObject({ name: 'AbortError' });
        expect(await pLive).toEqual(makeDescriptor('kept-for-live'));
        expect(cache.peek(req2)).toEqual(makeDescriptor('kept-for-live'));
      } finally {
        Object.defineProperty(AbortSignal, 'any', { value: originalAny, configurable: true, writable: true });
      }
    });

    it.each([
      '2026-02-30T12:00:00Z', '2026-02-29T12:00:00Z', '2100-02-29T12:00:00Z',
      '2026-04-31T12:00:00Z', '2026-13-01T12:00:00Z', '2026-00-10T12:00:00Z',
      '2026-12-00T12:00:00Z', '2026-12-21T24:00:00Z', '2026-12-21T12:60:00Z',
      '2026-12-21T12:00:60Z', '+002026-02-30T12:00:00Z', '-000000-01-01T00:00:00Z',
      'Mon, 30 Feb 2026 12:00:00 GMT', 'Mon, 31 Apr 2026 12:00:00 GMT', 'Tue, 21 Dec 2026 12:00:00 GMT',
    ])('rejects impossible calendar or clock date %s as expiresAt', async (impossibleDate) => {
      const cache = createDownloadDescriptorCache({ scope: SCOPE_A, now: () => Date.parse('2026-01-01T00:00:00Z'), expirySkewMs: 0 });
      await expect(
        cache.resolve({ fileId: 'file_bad_date', versionId: 'ver_1', intent: 'preview' }, async () => makeBoundResult('bad-date', SCOPE_A, { expiresAt: impossibleDate })),
      ).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_INVALID_EXPIRY' });
      expect(cache.size).toBe(0);
    });

    it('accepts valid leap-day dates and parses exact UTC timestamps', async () => {
      const clock = createClock(Date.parse('2024-02-29T11:59:59.000Z'));
      const cache = createDownloadDescriptorCache({ scope: SCOPE_A, now: clock.now, expirySkewMs: 0 });
      const req = { fileId: 'file_leap', versionId: 'ver_1', intent: 'preview' as const };
      await cache.resolve(req, async () => makeBoundResult('leap', SCOPE_A, { expiresAt: '2024-02-29T12:00:00.5Z' }));
      clock.advance(1_499);
      expect(cache.peek(req)).toEqual(makeDescriptor('leap'));
      clock.advance(1);
      expect(cache.peek(req)).toBeUndefined();
    });

    it('never joins a built-in lookup to a custom load that does not enforce the built-in deadline', async () => {
      vi.useFakeTimers();
      try {
        const clock = createClock(800_000);
        const fetchSpy = vi.fn(async () =>
          new Response(JSON.stringify({ ok: true, data: { url: 'https://storage.example.test/built-in' } }), { status: 200 }),
        );
        const cache = createDownloadDescriptorCache({
          scope: SCOPE_A, now: clock.now, defaultTtlMs: 30_000, timeoutMs: 50,
          getAuthHeaders: (scope) => testAuthHeaders(scope),
          fetch: fetchSpy as unknown as typeof fetch,
        });
        const req = { fileId: 'file_mixed_join', versionId: 'ver_1', intent: 'download' as const };
        const stalledCustom = cache.resolve(req, () => new Promise<ResolvedDownloadDescriptor>(() => {}));
        void stalledCustom.catch(() => {});

        await expect(cache.resolve(req)).resolves.toEqual({ url: 'https://storage.example.test/built-in' });
        expect(fetchSpy).toHaveBeenCalledTimes(1);

        // A built-in load that stalls still rejects at its own deadline while a custom load is pending.
        const stallingCache = createDownloadDescriptorCache({
          scope: SCOPE_A, now: clock.now, defaultTtlMs: 30_000, timeoutMs: 50,
          getAuthHeaders: (scope) => testAuthHeaders(scope),
          fetch: (() => new Promise<Response>(() => {})) as unknown as typeof fetch,
        });
        void stallingCache.resolve(req, () => new Promise<ResolvedDownloadDescriptor>(() => {})).catch(() => {});
        const builtIn = stallingCache.resolve(req).then(() => null, (err) => err);
        await vi.advanceTimersByTimeAsync(50);
        expect(await builtIn).toMatchObject({ name: 'TimeoutError' });

        // Custom lookups may still join a built-in load, which is bounded.
        const joinFetch = createDeferred<Response>();
        const joinCache = createDownloadDescriptorCache({
          scope: SCOPE_A, now: clock.now, defaultTtlMs: 30_000, timeoutMs: 50,
          getAuthHeaders: (scope) => testAuthHeaders(scope),
          fetch: (() => joinFetch.promise) as unknown as typeof fetch,
        });
        const customLoader = vi.fn(async () => makeBoundResult('custom-joiner', SCOPE_A));
        const first = joinCache.resolve(req);
        const joined = joinCache.resolve(req, customLoader);
        joinFetch.resolve(new Response(JSON.stringify({ ok: true, data: { url: 'https://storage.example.test/shared' } }), { status: 200 }));
        expect(await Promise.all([first, joined])).toEqual([
          { url: 'https://storage.example.test/shared' },
          { url: 'https://storage.example.test/shared' },
        ]);
        expect(customLoader).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not forward built-in credential provider errors to cache callers', async () => {
      const clock = createClock(900_000);
      const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
      for (const getAuthHeaders of [
        async () => { throw new Error('provider failed for fake-bearer-token-value'); },
        () => { throw new Error('provider failed for fake-bearer-token-value'); },
        async () => Promise.reject({ status: 401, body: 'fake-bearer-token-value' }),
      ]) {
        const cache = createDownloadDescriptorCache({
          scope: SCOPE_A, now: clock.now, defaultTtlMs: 30_000, timeoutMs: 50,
          getAuthHeaders, fetch: fetchSpy as unknown as typeof fetch,
        });
        const req = { fileId: 'file_auth_error', intent: 'download' as const };
        const [e1, e2] = await Promise.all([
          cache.resolve(req).then(() => null, (err: unknown) => err),
          cache.resolve(req).then(() => null, (err: unknown) => err),
        ]);
        for (const error of [e1, e2]) {
          expect(error).toBeInstanceOf(Error);
          expect((error as Error).message).toBe('Download descriptor request failed');
          expect(JSON.stringify(error)).not.toContain('fake-bearer-token-value');
          expect(String((error as Error).stack ?? '')).not.toContain('fake-bearer-token-value');
          expect((error as { cause?: unknown }).cause).toBeUndefined();
        }
      }
      expect(fetchSpy).not.toHaveBeenCalled();

      // Cancellation from the caller still surfaces as an AbortError, not the generic failure.
      const pending = createDeferred<Record<string, string>>();
      const abortCache = createDownloadDescriptorCache({
        scope: SCOPE_A, now: clock.now, defaultTtlMs: 30_000, timeoutMs: 5_000,
        getAuthHeaders: () => pending.promise, fetch: fetchSpy as unknown as typeof fetch,
      });
      const controller = new AbortController();
      const aborted = abortCache.resolve({ fileId: 'file_auth_abort', intent: 'download', signal: controller.signal });
      controller.abort();
      pending.reject(new Error('fake-bearer-token-value'));
      await expect(aborted).rejects.toMatchObject({ name: 'AbortError' });
    });

    it('bounds reuse by elapsed monotonic time so a backward wall-clock adjustment cannot extend expiry', async () => {
      const wall = createClock(Date.parse('2026-12-21T12:00:00Z'));
      const mono = createClock(1_000);
      const cache = createDownloadDescriptorCache({
        scope: SCOPE_A, now: wall.now, monotonicNow: mono.now, defaultTtlMs: 60_000, expirySkewMs: 0,
      });
      const relReq = { fileId: 'file_rollback_ttl', versionId: 'ver_1', intent: 'preview' as const };
      const absReq = { fileId: 'file_rollback_abs', versionId: 'ver_1', intent: 'preview' as const };
      const capReq = { fileId: 'file_rollback_cap', versionId: 'ver_1', intent: 'preview' as const };
      await cache.resolve(relReq, async () => makeBoundResult('rel', SCOPE_A, { ttlMs: 30_000 }));
      await cache.resolve(absReq, async () => makeBoundResult('abs', SCOPE_A, { expiresAt: '2026-12-21T12:00:40Z' }));
      await cache.resolve(capReq, async () => makeBoundResult('cap', SCOPE_A));

      // Wall clock jumps back an hour while 29s really elapse: everything is still fresh.
      wall.advance(-3_600_000);
      mono.advance(29_999);
      expect(cache.peek(relReq)).toEqual(makeDescriptor('rel'));
      mono.advance(1);
      expect(cache.peek(relReq)).toBeUndefined();
      const reload = vi.fn(async () => makeBoundResult('rel-reloaded', SCOPE_A, { ttlMs: 30_000 }));
      expect(await cache.resolve(relReq, reload)).toEqual(makeDescriptor('rel-reloaded'));
      expect(reload).toHaveBeenCalledTimes(1);

      mono.advance(9_999);
      expect(cache.peek(absReq)).toEqual(makeDescriptor('abs'));
      mono.advance(1);
      expect(cache.peek(absReq)).toBeUndefined();

      mono.advance(19_999);
      expect(cache.peek(capReq)).toEqual(makeDescriptor('cap'));
      mono.advance(1);
      expect(cache.peek(capReq)).toBeUndefined();
      const capReload = vi.fn(async () => makeBoundResult('cap-reloaded', SCOPE_A));
      await cache.resolve(capReq, capReload);
      expect(capReload).toHaveBeenCalledTimes(1);

      // A forward wall-clock jump still expires authoritative absolute deadlines.
      const forward = createDownloadDescriptorCache({
        scope: SCOPE_A, now: wall.now, monotonicNow: mono.now, defaultTtlMs: 60_000, expirySkewMs: 0,
      });
      wall.set(Date.parse('2026-12-21T12:00:00Z'));
      await forward.resolve(absReq, async () => makeBoundResult('abs2', SCOPE_A, { expiresAt: '2026-12-21T12:00:40Z' }));
      wall.advance(40_000);
      expect(forward.peek(absReq)).toBeUndefined();

      expect(() => createDownloadDescriptorCache({ monotonicNow: 5 as unknown as () => number })).toThrow(TypeError);
      const badMono = createDownloadDescriptorCache({ scope: SCOPE_A, now: wall.now, monotonicNow: () => Number.NaN, defaultTtlMs: 60_000 });
      await expect(
        badMono.resolve({ fileId: 'file_bad_mono', versionId: 'ver_1', intent: 'preview' }, async () => makeBoundResult('bad-mono', SCOPE_A)),
      ).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_INVALID_EXPIRY' });
    });

    it('disables reuse when performance.now is unavailable and invalidates deadlines on wall-clock rollback', async () => {
      const originalPerf = globalThis.performance;
      let wallMs = Date.parse('2026-12-21T12:00:00Z');
      const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => wallMs);
      Object.defineProperty(globalThis, 'performance', { value: undefined, configurable: true, writable: true });
      try {
        const cache = createDownloadDescriptorCache({ scope: SCOPE_A, defaultTtlMs: 30_000, expirySkewMs: 0 });
        const req = { fileId: 'file_no_perf', versionId: 'ver_1', intent: 'preview' as const };
        let calls = 0;
        const loader = vi.fn(async () => makeBoundResult(`no-perf-${++calls}`, SCOPE_A, { ttlMs: 30_000 }));

        expect((await cache.resolve(req, loader)).url).toContain('no-perf-1');
        expect(cache.size).toBe(0);
        expect(cache.peek(req)).toBeUndefined();

        wallMs -= 3_600_000;
        expect((await cache.resolve(req, loader)).url).toContain('no-perf-2');
        expect(loader).toHaveBeenCalledTimes(2);
        expect(cache.size).toBe(0);

        // A wall-clock rollback during an in-flight load fails closed when no monotonic clock exists.
        const deferred = createDeferred<ResolvedDownloadDescriptor>();
        const pending = cache.resolve({ fileId: 'file_no_perf_inflight', versionId: 'ver_1', intent: 'download' }, () => deferred.promise);
        wallMs -= 5_000;
        deferred.resolve(makeBoundResult('rolled-back', SCOPE_A, { expiresAt: wallMs + 60_000 }));
        await expect(pending).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_EXPIRED' });
      } finally {
        dateSpy.mockRestore();
        Object.defineProperty(globalThis, 'performance', { value: originalPerf, configurable: true, writable: true });
      }

      // Single controlled `now` clock without `monotonicNow` also invalidates entries if stepped backward.
      const single = createClock(500_000);
      const singleCache = createDownloadDescriptorCache({ scope: SCOPE_A, now: single.now, defaultTtlMs: 30_000, expirySkewMs: 0 });
      const singleReq = { fileId: 'file_single_rollback', versionId: 'ver_1', intent: 'preview' as const };
      await singleCache.resolve(singleReq, async () => makeBoundResult('before-back', SCOPE_A));
      expect(singleCache.peek(singleReq)).toEqual(makeDescriptor('before-back'));
      single.advance(-1_000);
      expect(singleCache.peek(singleReq)).toBeUndefined();
    });

    it('evaluates relative TTLs and reuse caps on elapsed time so forward wall-clock jumps do not expire them early', async () => {
      const wall = createClock(Date.parse('2026-12-21T12:00:00Z'));
      const mono = createClock(10_000);
      const cache = createDownloadDescriptorCache({
        scope: SCOPE_A,
        now: wall.now,
        monotonicNow: mono.now,
        defaultTtlMs: 30_000,
        maxTtlMs: 15_000,
        expirySkewMs: 2_000,
      });

      // Forward wall jump past ttlMs during load does not reject a still-valid response.
      const relDeferred = createDeferred<ResolvedDownloadDescriptor>();
      const relReq = { fileId: 'file_rel_forward', versionId: 'ver_1', intent: 'download' as const };
      const relPending = cache.resolve(relReq, () => relDeferred.promise);
      wall.advance(3_600_000);
      mono.advance(500);
      relDeferred.resolve(makeBoundResult('rel-ok', SCOPE_A, { ttlMs: 10_000 }));
      expect(await relPending).toEqual(makeDescriptor('rel-ok'));
      expect(cache.peek(relReq)).toEqual(makeDescriptor('rel-ok'));
      mono.advance(7_499);
      expect(cache.peek(relReq)).toEqual(makeDescriptor('rel-ok'));
      mono.advance(1);
      expect(cache.peek(relReq)).toBeUndefined();

      // Forward wall jump past relative maxTtlMs cap does not evict an entry whose absolute expiresAt is still distant.
      const capReq = { fileId: 'file_cap_forward', versionId: 'ver_1', intent: 'preview' as const };
      const absTarget = wall.now() + 60_000;
      await cache.resolve(capReq, async () => makeBoundResult('cap-ok', SCOPE_A, { expiresAt: absTarget }));
      wall.advance(25_000); // past maxTtlMs (15s), well before absTarget - skew (58s)
      mono.advance(1_000);
      expect(cache.peek(capReq)).toEqual(makeDescriptor('cap-ok'));
      // Reaching elapsed maxTtlMs - skew (13s total) evicts it.
      mono.advance(12_000);
      expect(cache.peek(capReq)).toBeUndefined();

      // Forward wall jump does not evict a host defaultTtlMs entry either.
      const hostReq = { fileId: 'file_host_forward', versionId: 'ver_1', intent: 'preview' as const };
      await cache.resolve(hostReq, async () => makeBoundResult('host-ok', SCOPE_A));
      wall.advance(3_600_000);
      mono.advance(12_999);
      expect(cache.peek(hostReq)).toEqual(makeDescriptor('host-ok'));
      mono.advance(1);
      expect(cache.peek(hostReq)).toBeUndefined();
    });

    it('bounds async verifyBinding within the built-in deadline for initial and coalesced callers', async () => {
      vi.useFakeTimers();
      try {
        const clock = createClock(950_000);
        const verifyEntered = createDeferred<void>();
        const verifyResult = createDeferred<boolean>();
        let verifySignal: AbortSignal | undefined;
        const okFetch = vi.fn(async () =>
          new Response(JSON.stringify({ ok: true, data: { url: 'https://storage.example.test/verify-slow' } }), { status: 200 }),
        );
        const cache = createDownloadDescriptorCache({
          scope: SCOPE_A,
          now: clock.now,
          defaultTtlMs: 30_000,
          timeoutMs: 50,
          getAuthHeaders: (scope) => testAuthHeaders(scope),
          fetch: okFetch as unknown as typeof fetch,
          verifyBinding: (_descriptor, ctx) => {
            verifySignal = ctx.signal;
            verifyEntered.resolve();
            return verifyResult.promise;
          },
        });

        const req = { fileId: 'file_verify_timeout', versionId: 'ver_1', intent: 'download' as const };
        const p1 = cache.resolve(req).then(() => null, (err: unknown) => err);
        await verifyEntered.promise;
        const p2 = cache.resolve(req).then(() => null, (err: unknown) => err);

        await vi.advanceTimersByTimeAsync(50);
        expect(await Promise.all([p1, p2])).toMatchObject([{ name: 'TimeoutError' }, { name: 'TimeoutError' }]);
        expect(verifySignal?.aborted).toBe(true);
        expect(okFetch).toHaveBeenCalledTimes(1);

        verifyResult.resolve(true);
        await Promise.resolve();
        expect(cache.size).toBe(0);

        // Non-stalling verification failure still surfaces FILEFN_DESCRIPTOR_CACHE_SCOPE_MISMATCH.
        const rejectCache = createDownloadDescriptorCache({
          scope: SCOPE_A,
          now: clock.now,
          defaultTtlMs: 30_000,
          timeoutMs: 50,
          getAuthHeaders: (scope) => testAuthHeaders(scope),
          fetch: okFetch as unknown as typeof fetch,
          verifyBinding: async () => false,
        });
        await expect(rejectCache.resolve(req)).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_SCOPE_MISMATCH' });
      } finally {
        vi.useRealTimers();
      }
    });

    it('sanitizes throwing getters and proxy traps while materializing built-in auth headers', async () => {
      const clock = createClock(980_000);
      const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
      const { proxy: revokedProxy, revoke } = Proxy.revocable<Record<string, string>>({}, {});
      revoke();
      const throwingProviders = [
        () => ({ get authorization(): string { throw new Error('getter failed for fake-header-secret'); } }),
        () => new Proxy<Record<string, string>>({}, { ownKeys() { throw new Error('proxy failed for fake-header-secret'); } }),
        () => revokedProxy,
        () => ({ get authorization(): string { throw new DownloadDescriptorCacheError('FILEFN_DESCRIPTOR_CACHE_BINDING_REQUIRED', 'fake-header-secret'); } }),
      ];

      for (const getAuthHeaders of throwingProviders) {
        const cache = createDownloadDescriptorCache({
          scope: SCOPE_A, now: clock.now, defaultTtlMs: 30_000, timeoutMs: 50,
          getAuthHeaders, fetch: fetchSpy as unknown as typeof fetch,
        });
        const req = { fileId: 'file_lazy_auth_err', intent: 'download' as const };
        const errors = await Promise.all([
          cache.resolve(req).catch((e: unknown) => e),
          cache.resolve(req).catch((e: unknown) => e),
        ]);
        for (const err of errors) {
          expect(err).toBeInstanceOf(Error);
          expect((err as Error).message).toBe('Download descriptor request failed');
          expect((err as { cause?: unknown }).cause).toBeUndefined();
          expect(`${String((err as Error).stack ?? '')} ${JSON.stringify(err)}`).not.toContain('fake-header-secret');
        }
      }
      expect(fetchSpy).not.toHaveBeenCalled();

      const invalidHeaderCache = createDownloadDescriptorCache({
        scope: SCOPE_A, now: clock.now, defaultTtlMs: 30_000,
        getAuthHeaders: () => ({ authorization: 'bad\r\nvalue' }), fetch: fetchSpy as unknown as typeof fetch,
      });
      await expect(
        invalidHeaderCache.resolve({ fileId: 'file_bad_header_val', intent: 'download' }),
      ).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_BINDING_REQUIRED' });
    });

    it('rejects a cache hit when the final getScope poll synchronously aborts the caller signal', async () => {
      const clock = createClock(990_000);
      const polledScope: PolledDownloadDescriptorCacheScope = { ...SCOPE_A, sessionGeneration: 'gen-1' };
      let pollCount = 0;
      let abortTarget: AbortController | undefined;
      const cache = createDownloadDescriptorCache({
        getScope: () => {
          pollCount += 1;
          if (abortTarget && pollCount === 4) abortTarget.abort();
          return polledScope;
        },
        now: clock.now,
        defaultTtlMs: 60_000,
      });

      const req = { fileId: 'file_hit_final_abort', versionId: 'ver_1', intent: 'preview' as const };
      await cache.resolve(req, async () => makeBoundResult('warm-hit', polledScope));
      expect(cache.size).toBe(1);

      // On warm hit resolve(): poll 1 = resolveTarget, poll 2 = pre-lookup, poll 3 = after the copy, poll 4 = final poll after readNow.
      pollCount = 0;
      abortTarget = new AbortController();
      await expect(
        cache.resolve({ ...req, signal: abortTarget.signal }, async () => makeBoundResult('unused', polledScope)),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(pollCount).toBe(4);
    });

    it('does not judge relative lifetimes on the wall clock when no elapsed clock exists', async () => {
      const originalPerf = globalThis.performance;
      let wallMs = Date.parse('2026-12-21T12:00:00Z');
      const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => wallMs);
      Object.defineProperty(globalThis, 'performance', { value: undefined, configurable: true, writable: true });
      try {
        const cache = createDownloadDescriptorCache({ scope: SCOPE_A, defaultTtlMs: 30_000, expirySkewMs: 0 });
        const loadAcrossJump = (fileId: string, extra: Pick<ResolvedDownloadDescriptor, 'expiresAt' | 'ttlMs'>) =>
          cache.resolve({ fileId, versionId: 'ver_1', intent: 'download' }, async () => {
            wallMs += 3_600_000;
            return makeBoundResult(fileId, SCOPE_A, extra);
          });

        expect(await loadAcrossJump('file_no_clock_ttl', { ttlMs: 5_000 })).toEqual(makeDescriptor('file_no_clock_ttl'));
        expect(await loadAcrossJump('file_no_clock_host', {})).toEqual(makeDescriptor('file_no_clock_host'));
        expect(cache.size).toBe(0);
        const expired = { code: 'FILEFN_DESCRIPTOR_CACHE_EXPIRED' };
        await expect(loadAcrossJump('file_no_clock_abs', { expiresAt: wallMs + 5_000 })).rejects.toMatchObject(expired);
        await expect(loadAcrossJump('file_no_clock_zero', { ttlMs: 0 })).rejects.toMatchObject(expired);
      } finally {
        dateSpy.mockRestore();
        Object.defineProperty(globalThis, 'performance', { value: originalPerf, configurable: true, writable: true });
      }
    });

    it('ends relative reuse windows when performance.now pauses during system suspend', async () => {
      let wallMs = Date.parse('2026-12-21T12:00:00Z');
      let perfMs = 1_000;
      const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => wallMs);
      const perfSpy = vi.spyOn(performance, 'now').mockImplementation(() => perfMs);
      try {
        const cache = createDownloadDescriptorCache({ scope: SCOPE_A, maxTtlMs: 300_000, expirySkewMs: 10_000 });
        const cases = [
          ['file_suspend_ttl', { ttlMs: 300_000 }],
          ['file_suspend_host', {}],
          ['file_suspend_cap', { expiresAt: wallMs + 86_400_000 }],
        ] as const;
        for (const [fileId, extra] of cases) {
          await cache.resolve({ fileId, versionId: 'ver_1', intent: 'preview' }, async () => makeBoundResult(fileId, SCOPE_A, extra));
        }

        wallMs += 289_999;
        perfMs += 5;
        for (const [fileId] of cases) expect(cache.peek({ fileId, versionId: 'ver_1', intent: 'preview' })).toEqual(makeDescriptor(fileId));
        wallMs += 1;
        expect(cache.peek({ fileId: 'file_suspend_ttl', versionId: 'ver_1', intent: 'preview' })).toBeUndefined();
        for (const [fileId] of cases) {
          const reload = vi.fn(async () => makeBoundResult(`${fileId}-new`, SCOPE_A));
          expect(await cache.resolve({ fileId, versionId: 'ver_1', intent: 'preview' }, reload)).toEqual(makeDescriptor(`${fileId}-new`));
          expect(reload).toHaveBeenCalledTimes(1);
        }

        // Wall time passing during a load costs reuse only; the response is still delivered.
        const inFlightReq = { fileId: 'file_suspend_in_flight', versionId: 'ver_1', intent: 'preview' as const };
        const delivered = await cache.resolve(inFlightReq, async () => {
          wallMs += 3_600_000;
          return makeBoundResult('in-flight', SCOPE_A, { ttlMs: 30_000 });
        });
        expect(delivered).toEqual(makeDescriptor('in-flight'));
        expect(cache.peek(inFlightReq)).toBeUndefined();
      } finally {
        perfSpy.mockRestore();
        dateSpy.mockRestore();
      }
    });

    it('evaluates expiry after the final scope poll on warm hits, peek, and delivery', async () => {
      const clock = createClock(1_000_000);
      const polledScope: PolledDownloadDescriptorCacheScope = { ...SCOPE_A, sessionGeneration: 'gen-1' };
      let polls = 0;
      let slowPoll = 0;
      const cache = createDownloadDescriptorCache({
        getScope: () => {
          polls += 1;
          if (polls === slowPoll) clock.advance(30_000);
          return polledScope;
        },
        now: clock.now,
        expirySkewMs: 0,
      });
      const req = { fileId: 'file_slow_poll', versionId: 'ver_1', intent: 'preview' as const };
      let calls = 0;
      const loader = vi.fn(async () => makeBoundResult(`slow-poll-${++calls}`, polledScope, { ttlMs: 30_000 }));
      const pollsDuring = async (run: () => unknown) => {
        polls = 0;
        slowPoll = 0;
        await run();
        return polls;
      };

      const deliveryPolls = await pollsDuring(() => cache.resolve(req, loader));
      const hitPolls = await pollsDuring(() => cache.resolve(req, loader));
      const peekPolls = await pollsDuring(() => cache.peek(req));
      expect(loader).toHaveBeenCalledTimes(1);

      polls = 0;
      slowPoll = peekPolls;
      expect(cache.peek(req)).toBeUndefined();
      expect(polls).toBe(peekPolls);
      expect(cache.size).toBe(0);

      await pollsDuring(() => cache.resolve(req, loader));
      polls = 0;
      slowPoll = hitPolls;
      expect(await cache.resolve(req, loader)).toEqual(makeDescriptor('slow-poll-3'));

      cache.clear();
      polls = 0;
      slowPoll = deliveryPolls;
      await expect(cache.resolve(req, loader)).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_EXPIRED' });
      expect(polls).toBe(deliveryPolls);
      expect(cache.size).toBe(0);
    });

    it.each([
      ['switches scope', (cache: ReturnType<typeof createDownloadDescriptorCache>) => cache.setScope(SCOPE_B_PRINCIPAL), { code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE' }],
      ['signs out', (cache: ReturnType<typeof createDownloadDescriptorCache>) => cache.setScope(null), { code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE' }],
      ['aborts the caller', (_cache: ReturnType<typeof createDownloadDescriptorCache>, caller: AbortController) => caller.abort(), { name: 'AbortError' }],
    ] as const)('never calls a custom resolver when a lazy auth header getter %s', async (_label, mutate, expected) => {
      const caller = new AbortController();
      const cache: ReturnType<typeof createDownloadDescriptorCache> = createDownloadDescriptorCache({
        scope: SCOPE_A,
        now: createClock().now,
        defaultTtlMs: 60_000,
        getAuthHeaders: (scope) => ({
          get authorization() {
            mutate(cache, caller);
            return testAuthHeaders(scope).authorization;
          },
        }),
      });
      const loader = vi.fn(async () => makeBoundResult('must-not-load', SCOPE_A));
      await expect(
        cache.resolve({ fileId: 'file_lazy_header_scope', intent: 'download', signal: caller.signal }, loader),
      ).rejects.toMatchObject(expected);
      expect(loader).not.toHaveBeenCalled();
      expect(cache.size).toBe(0);
    });

    it('requires validate for a custom descriptor type, which the default would cut down to url and headers', () => {
      interface RenderDescriptor { url: string; state: 'ready' | 'queued' }
      // @ts-expect-error A custom descriptor type needs its own validate.
      createDownloadDescriptorCache<RenderDescriptor>({ scope: SCOPE_A });
      createDownloadDescriptorCache<RenderDescriptor>({ scope: SCOPE_A, validate: (value) => value as RenderDescriptor });
      createDownloadDescriptorCache<DownloadDescriptor>({ scope: SCOPE_A });
      createDownloadDescriptorCache<DownloadDescriptor>();
      // @ts-expect-error A custom type cannot leave the options out either.
      createDownloadDescriptorCache<DownloadDescriptor & { state: string }>();
    });

    it.each([
      ['a bare descriptor', makeDescriptor('bare')],
      ['a bare descriptor that has a descriptor field too', { ...makeDescriptor('outer'), descriptor: makeDescriptor('inner') }],
      ['an unknown field', { ...makeBoundResult('traced', SCOPE_A), traceId: 'test-trace' }],
      ['nothing', undefined],
    ])('refuses a resolver answer with %s', async (_label, answer) => {
      const validate = vi.fn((value: unknown) => value as DownloadDescriptor);
      const cache = createDownloadDescriptorCache({ scope: SCOPE_A, now: createClock().now, defaultTtlMs: 60_000, validate, verifyBinding: () => true });
      await expect(
        cache.resolve({ fileId: 'file_answer', versionId: 'ver_1', intent: 'preview' }, async () => answer as ResolvedDownloadDescriptor),
      ).rejects.toThrow('must return { descriptor } with no fields but');
      expect(validate).not.toHaveBeenCalled();
      expect(cache.size).toBe(0);
    });

    it('ignores a binding and expiry that a resolver answer only inherits', async () => {
      const cache = createDownloadDescriptorCache({ scope: SCOPE_A, now: createClock().now });
      const inherited = { authenticatedScope: SCOPE_A, expiresAt: 0, ttlMs: 60_000 };
      const answer = (own: Partial<ResolvedDownloadDescriptor>): ResolvedDownloadDescriptor =>
        Object.assign(Object.create(inherited), { descriptor: makeDescriptor('inherited'), ...own });
      const req = { fileId: 'file_inherited', versionId: 'ver_1', intent: 'preview' as const };
      await expect(cache.resolve(req, () => answer({}))).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_BINDING_REQUIRED' });
      // Bound by its own scope: neither expired by the inherited `expiresAt` nor stored for the inherited `ttlMs`.
      expect(await cache.resolve(req, () => answer({ authenticatedScope: SCOPE_A }))).toEqual(makeDescriptor('inherited'));
      expect(cache.size).toBe(0);
    });

    it('refuses a bare descriptor from a resolver by type', () => {
      const cache = createDownloadDescriptorCache({ scope: SCOPE_A });
      const typed: DownloadDescriptor = { ...makeDescriptor('outer'), descriptor: makeDescriptor('inner') } as DownloadDescriptor;
      // @ts-expect-error A resolver must wrap its descriptor.
      const mistaken: Parameters<typeof cache.resolve>[1] = () => typed;
      expect(mistaken).toBeTypeOf('function');
    });

    it('keeps a dictionary without a prototype free of inherited names', async () => {
      interface Dictionary { url: string; names: Record<string, string> }
      const cache = createDownloadDescriptorCache<Dictionary>({
        scope: SCOPE_A,
        now: createClock().now,
        validate: (value) => value as Dictionary,
        verifyBinding: ({ names }) => !('toString' in names),
      });
      const names = Object.assign(Object.create(null) as Record<string, string>, { kept: 'yes' });
      const delivered = await cache.resolve({ fileId: 'file_dictionary', versionId: 'ver_1', intent: 'preview' }, () => ({
        descriptor: { url: 'https://storage.example.test/dictionary', names },
      }));
      expect('toString' in delivered.names).toBe(false);
      expect({ ...delivered.names }).toEqual({ kept: 'yes' });
      expect(delivered.names).not.toBe(names);
    });

    it('deep-clones custom descriptors with nested header values by default', async () => {
      interface NestedDescriptor { url: string; headers: Record<string, { values: string[] }> }
      const cache = createDownloadDescriptorCache<NestedDescriptor>({
        scope: SCOPE_A,
        now: createClock().now,
        defaultTtlMs: 60_000,
        validate: (value) => value as NestedDescriptor,
      });
      const req = { fileId: 'file_nested_headers', versionId: 'ver_1', intent: 'preview' as const };
      const expected = { url: 'https://storage.example.test/nested', headers: { range: { values: ['bytes=0-1'] } } };
      const first = await cache.resolve(req, async () => ({ descriptor: structuredClone(expected), authenticatedScope: SCOPE_A }));
      first.headers.range.values.push('mutated');
      const second = cache.peek(req)!;
      expect(second).toEqual(expected);
      second.headers.range.values.push('mutated');
      expect(cache.peek(req)).toEqual(expected);
    });

    it('never starts the built-in fetch when the final scope poll blocks past the deadline', async () => {
      let perfMs = 1_000;
      const perfSpy = vi.spyOn(performance, 'now').mockImplementation(() => perfMs);
      try {
        const polledScope: PolledDownloadDescriptorCacheScope = { ...SCOPE_A, sessionGeneration: 'gen-1' };
        let polls = 0;
        let slowPoll = 0;
        let pollsAtFetch = 0;
        const fetchSpy = vi.fn(async () => {
          pollsAtFetch = polls;
          return new Response(JSON.stringify({ ok: true, result: makeDescriptor('deadline') }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        });
        const cache = createDownloadDescriptorCache({
          getScope: () => {
            polls += 1;
            if (polls === slowPoll) perfMs += 60;
            return polledScope;
          },
          timeoutMs: 50,
          getAuthHeaders: (scope) => testAuthHeaders(scope),
          fetch: fetchSpy as unknown as typeof fetch,
        });
        const req = { fileId: 'file_slow_final_poll', intent: 'download' as const };
        await cache.resolve(req).catch(() => undefined);
        expect(fetchSpy).toHaveBeenCalledTimes(1);

        fetchSpy.mockClear();
        polls = 0;
        slowPoll = pollsAtFetch;
        await expect(cache.resolve(req)).rejects.toMatchObject({ name: 'TimeoutError' });
        expect(polls).toBeGreaterThanOrEqual(slowPoll);
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        perfSpy.mockRestore();
      }
    });

    it.each(['forceRefresh', 'signal', 'variant', 'scope'] as const)(
      'never starts a custom resolver when the request %s accessor signs out',
      async (field) => {
        const cache = createDownloadDescriptorCache({ scope: SCOPE_A, now: createClock().now, defaultTtlMs: 60_000 });
        const request = { fileId: 'file_request_accessor', versionId: 'ver_1', intent: 'download' as const };
        Object.defineProperty(request, field, {
          enumerable: true,
          get() { cache.setScope(null); return undefined; },
        });
        const loader = vi.fn(async () => makeBoundResult('must-not-load', SCOPE_A));
        await expect(cache.resolve(request, loader)).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_SCOPE_REQUIRED' });
        expect(loader).not.toHaveBeenCalled();
        expect(cache.size).toBe(0);
      },
    );

    it.each(['resolver', 'auth header provider'] as const)('never starts a custom %s when attaching to the caller signal signs out', async (kind) => {
      const cache = createDownloadDescriptorCache({
        scope: SCOPE_A,
        now: createClock().now,
        defaultTtlMs: 60_000,
        ...(kind === 'resolver' ? {} : { getAuthHeaders: () => { started(); return { authorization: 'Bearer test-token' }; } }),
      });
      const started = vi.fn();
      const { signal } = new AbortController();
      const addEventListener = signal.addEventListener.bind(signal);
      vi.spyOn(signal, 'addEventListener').mockImplementation((...args: Parameters<typeof addEventListener>) => {
        cache.setScope(null);
        addEventListener(...args);
      });
      await expect(
        cache.resolve({ fileId: 'file_signal_signout', intent: 'download', signal }, async () => {
          started();
          return makeBoundResult('must-not-load', SCOPE_A);
        }),
      ).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE' });
      expect(started).not.toHaveBeenCalled();
    });

    it('never starts or stores a load whose file is invalidated while attaching to the caller signal', async () => {
      const cache = createDownloadDescriptorCache({ scope: SCOPE_A, now: createClock().now, defaultTtlMs: 60_000 });
      const { signal } = new AbortController();
      const addEventListener = signal.addEventListener.bind(signal);
      const added: unknown[] = [];
      vi.spyOn(signal, 'addEventListener').mockImplementation((...args: Parameters<typeof addEventListener>) => {
        cache.invalidate({ fileId: 'file_attach_invalidate' });
        added.push(args[1]);
        addEventListener(...args);
      });
      const removed = vi.spyOn(signal, 'removeEventListener');
      const loader = vi.fn(async () => makeBoundResult('must-not-load', SCOPE_A));
      await expect(
        cache.resolve({ fileId: 'file_attach_invalidate', versionId: 'ver_1', intent: 'download', signal }, loader),
      ).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE' });
      expect(loader).not.toHaveBeenCalled();
      expect(cache.size).toBe(0);
      // The listener added after the invalidation is removed again.
      expect(removed).toHaveBeenLastCalledWith('abort', added[0]);
    });

    it('forgets a caller whose signal refuses a listener, so the load ends with its other callers', async () => {
      const cache = createDownloadDescriptorCache({ scope: SCOPE_A, now: createClock().now, defaultTtlMs: 60_000 });
      const req = { fileId: 'file_attach_throws', versionId: 'ver_1', intent: 'download' as const };
      const refusing = () => {
        const { signal } = new AbortController();
        vi.spyOn(signal, 'addEventListener').mockImplementation(() => { throw new Error('listener refused'); });
        return signal;
      };
      const loader = vi.fn(async () => makeBoundResult('must-not-load', SCOPE_A));
      await expect(cache.resolve({ ...req, signal: refusing() }, loader)).rejects.toThrow('listener refused');
      expect(loader).not.toHaveBeenCalled();

      const load = createDeferred<ResolvedDownloadDescriptor>();
      let loaderSignal: AbortSignal | undefined;
      const first = new AbortController();
      const joined = cache.resolve({ ...req, signal: first.signal }, (context) => {
        loaderSignal = context.signal;
        return load.promise;
      });
      await expect(cache.resolve({ ...req, signal: refusing() }, loader)).rejects.toThrow('listener refused');
      expect(loaderSignal?.aborted).toBe(false);
      first.abort();
      await expect(joined).rejects.toMatchObject({ name: 'AbortError' });
      expect(loaderSignal?.aborted).toBe(true);
      load.resolve(makeBoundResult('abandoned', SCOPE_A));
      await settleLoads();
      expect(cache.size).toBe(0);
    });

    it('never starts a resolver when detaching a caller the scope poll cancelled signs out', async () => {
      // Without `AbortSignal.any`, a stopped abort event is only noticed by the check after the poll.
      const any = Object.getOwnPropertyDescriptor(AbortSignal, 'any')!;
      Object.defineProperty(AbortSignal, 'any', { ...any, value: undefined });
      try {
        const headers = createDeferred<Record<string, string>>();
        let polled: PolledDownloadDescriptorCacheScope | null = { ...SCOPE_A, sessionGeneration: 1 };
        const cancelled = new AbortController();
        cancelled.signal.addEventListener('abort', (event) => event.stopImmediatePropagation());
        vi.spyOn(cancelled.signal, 'removeEventListener').mockImplementation(() => { polled = null; });
        let pollsUntilCancel = 0;
        const cache = createDownloadDescriptorCache({
          getScope: () => {
            if (pollsUntilCancel > 0 && --pollsUntilCancel === 0) cancelled.abort();
            return polled;
          },
          now: createClock().now,
          defaultTtlMs: 60_000,
          getAuthHeaders: () => headers.promise,
        });
        const req = { fileId: 'file_poll_cancel', versionId: 'ver_1', intent: 'download' as const };
        const loader = vi.fn(async () => makeBoundResult('must-not-load', SCOPE_A));
        const results = Promise.allSettled([cache.resolve({ ...req, signal: cancelled.signal }, loader), cache.resolve(req, loader)]);
        // Polled once when the headers arrive and once more, last before the resolver, after they are read.
        pollsUntilCancel = 2;
        headers.resolve({ authorization: 'Bearer test-token' });
        expect(await results).toMatchObject([
          { status: 'rejected', reason: { name: 'AbortError' } },
          { status: 'rejected', reason: { code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE' } },
        ]);
        expect(pollsUntilCancel).toBe(0);
        expect(loader).not.toHaveBeenCalled();
      } finally {
        Object.defineProperty(AbortSignal, 'any', any);
      }
    });

    it('settles a caller that aborts with an unreadable reason during the last clock reads', async () => {
      const cancelled = new AbortController();
      // Without a working removal the cache still sees the abort only at its final check.
      let detached = false;
      vi.spyOn(cancelled.signal, 'removeEventListener').mockImplementation(() => { detached = true; });
      cancelled.signal.addEventListener('abort', (event) => event.stopImmediatePropagation());
      const clock = createClock();
      let readsAfterDetach = 0;
      const cache = createDownloadDescriptorCache({
        scope: SCOPE_A,
        now: () => {
          // The second read after detaching is the last host code before the callers settle.
          if (detached && ++readsAfterDetach === 2) {
            const { proxy, revoke } = Proxy.revocable({}, {});
            revoke();
            cancelled.abort(proxy);
          }
          return clock.now();
        },
        defaultTtlMs: 60_000,
      });
      const load = createDeferred<ResolvedDownloadDescriptor>();
      const req = { fileId: 'file_revoked_reason', versionId: 'ver_1', intent: 'download' as const };
      const settled = vi.fn();
      const aborted = cache.resolve({ ...req, signal: cancelled.signal }, () => load.promise);
      aborted.then(settled, settled);
      const live = cache.resolve(req, () => load.promise);
      load.resolve(makeBoundResult('live', SCOPE_A));
      expect(await live).toEqual(makeDescriptor('live'));
      await settleLoads();
      expect(readsAfterDetach).toBe(2);
      expect(settled).toHaveBeenCalledWith(expect.objectContaining({ name: 'AbortError' }));
    });

    it('stores and delivers the verified contents when the resolver result changes during verification', async () => {
      const verdict = createDeferred<boolean>();
      const seen: DownloadDescriptor[] = [];
      const clock = createClock();
      const cache = createDownloadDescriptorCache({
        scope: SCOPE_A,
        now: clock.now,
        expirySkewMs: 0,
        validate: (value) => value as DownloadDescriptor,
        verifyBinding: (descriptor) => {
          seen.push(descriptor);
          return verdict.promise;
        },
        shouldCache: (descriptor) => {
          descriptor.url = 'https://storage.example.test/changed-by-predicate';
          return true;
        },
      });
      const expiresAt = new Date(clock.now() + 60_000);
      const shared = { descriptor: makeDescriptor('verified'), expiresAt, ttlMs: 60_000 };
      const req = { fileId: 'file_shared_result', versionId: 'ver_1', intent: 'download' as const };
      const pending = cache.resolve(req, async () => shared);
      await vi.waitFor(() => expect(seen).toEqual([makeDescriptor('verified')]));

      shared.descriptor.url = 'https://storage.example.test/changed-by-resolver';
      shared.descriptor.headers!['x-download-token'] = 'test-changed';
      seen[0].url = 'https://storage.example.test/changed-by-verifier';
      expiresAt.setTime(clock.now() + 3_600_000);
      shared.ttlMs = 3_600_000;
      verdict.resolve(true);

      expect(await pending).toEqual(makeDescriptor('verified'));
      expect(cache.peek(req)).toEqual(makeDescriptor('verified'));
      clock.advance(60_000);
      expect(cache.peek(req)).toBeUndefined();
    });

    it('does not share a header value that a getter changes between reads', async () => {
      interface GetterDescriptor { url: string; headers: Record<string, unknown> }
      const nested = { values: ['bytes=0-1'] };
      const cache = createDownloadDescriptorCache<GetterDescriptor>({
        scope: SCOPE_A,
        now: createClock().now,
        defaultTtlMs: 60_000,
        validate: (value) => value as GetterDescriptor,
      });
      const req = { fileId: 'file_getter_headers', versionId: 'ver_1', intent: 'preview' as const };
      let reads = 0;
      const first = await cache.resolve(req, async () => ({
        descriptor: {
          url: 'https://storage.example.test/getter',
          headers: { get range() { reads += 1; return reads === 1 ? 'bytes=0-1' : nested; } },
        },
        authenticatedScope: SCOPE_A,
      }));
      nested.values.push('mutated');
      expect(first.headers).toEqual({ range: 'bytes=0-1' });
      expect(cache.peek(req)!.headers).toEqual({ range: 'bytes=0-1' });
    });

    it('applies maxTtlMs to reuse only when defaultTtlMs states the lifetime', async () => {
      const clock = createClock();
      const cache = createDownloadDescriptorCache({
        scope: SCOPE_A, now: clock.now, defaultTtlMs: 300_000, maxTtlMs: 5_000, expirySkewMs: 0,
      });
      const req = { fileId: 'file_slow_host_ttl', versionId: 'ver_1', intent: 'preview' as const };
      const load = (elapsedMs: number) => cache.resolve(req, async () => {
        clock.advance(elapsedMs);
        return makeBoundResult('slow-host-ttl', SCOPE_A);
      });
      expect(await load(6_000)).toEqual(makeDescriptor('slow-host-ttl'));
      expect(cache.size).toBe(0);
      await expect(load(300_000)).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_EXPIRED' });
    });

    it.each(['setScope', 'getScope'] as const)('delivers nothing when detaching from a caller signal signs out through %s', async (mode) => {
      let polled: PolledDownloadDescriptorCacheScope | null = { ...SCOPE_A, sessionGeneration: 1 };
      const cache = createDownloadDescriptorCache({
        ...(mode === 'getScope' ? { getScope: () => polled } : { scope: SCOPE_A }),
        now: createClock().now,
        defaultTtlMs: 60_000,
      });
      const { signal } = new AbortController();
      const removeEventListener = signal.removeEventListener.bind(signal);
      const detach = vi.spyOn(signal, 'removeEventListener').mockImplementation((...args: Parameters<typeof removeEventListener>) => {
        if (mode === 'getScope') polled = null;
        else cache.setScope(null);
        removeEventListener(...args);
      });
      const loaded = createDeferred<ResolvedDownloadDescriptor>();
      const req = { fileId: 'file_detach_signout', versionId: 'ver_1', intent: 'download' as const };
      const results = Promise.allSettled([
        cache.resolve(req, () => loaded.promise),
        cache.resolve({ ...req, signal }, () => loaded.promise),
      ]);
      loaded.resolve(makeBoundResult('must-not-deliver', SCOPE_A));
      const stale = { status: 'rejected', reason: { code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE' } };
      expect(await results).toMatchObject([stale, stale]);
      expect(detach).toHaveBeenCalledTimes(1);
      expect(cache.size).toBe(0);
    });

    it.each([
      ['a SharedArrayBuffer', () => new SharedArrayBuffer(4)],
      ['a view on a SharedArrayBuffer', () => new Uint8Array(new SharedArrayBuffer(4))],
      ['a class instance', () => new (class Custom { value = 1; })()],
      ['an array subclass instance', () => (class Custom extends Array<number> { first() { return this[0]; } }).from([1])],
      ['a date subclass instance', () => new (class Custom extends Date { override getHours() { return 25; } })(0)],
      ['an object inheriting a field', () => Object.create(Object.assign(Object.create(null), { inherited: 1 }))],
      ['a non-enumerable field', () => Object.defineProperty({ kept: 1 }, 'hidden', { value: 2 })],
      ['a non-enumerable array item', () => Object.defineProperty(['kept'], 1, { value: 'hidden' })],
      ['a symbol-named field', () => ({ kept: 1, [Symbol('hidden')]: 2 })],
      ['a date with a non-enumerable field', () => Object.defineProperty(new Date(0), 'hidden', { value: 2 })],
    ] as const)('refuses a descriptor holding %s before binding verification', async (_label, makeContent) => {
      interface BinaryDescriptor { url: string; nested: { content: unknown }[] }
      const verifyBinding = vi.fn(() => true);
      const cache = createDownloadDescriptorCache<BinaryDescriptor>({
        scope: SCOPE_A,
        now: createClock().now,
        defaultTtlMs: 60_000,
        validate: (value) => value as BinaryDescriptor,
        verifyBinding,
      });
      await expect(
        cache.resolve({ fileId: 'file_shared_memory', versionId: 'ver_1', intent: 'preview' }, async () => ({
          descriptor: { url: 'https://storage.example.test/shared-memory', nested: [{ content: makeContent() }] },
        })),
      ).rejects.toThrow('Unable to clone non-plain download descriptor');
      expect(verifyBinding).not.toHaveBeenCalled();
      expect(cache.size).toBe(0);
    });

    it('never reuses, stores or joins a lookup for the current version', async () => {
      const cache = createDownloadDescriptorCache({ scope: SCOPE_A, now: createClock().now, defaultTtlMs: 60_000 });
      const req = { fileId: 'file_current', intent: 'download' as const };
      let current = 'rev-1';
      const firstLoad = createDeferred<ResolvedDownloadDescriptor>();
      const loader = vi.fn(async () => makeBoundResult(current, SCOPE_A));

      const before = cache.resolve(req, () => firstLoad.promise);
      current = 'rev-2';
      // A lookup made after the revision changed must not wait for the older load.
      expect(await cache.resolve(req, loader)).toEqual(makeDescriptor('rev-2'));
      firstLoad.resolve(makeBoundResult('rev-1', SCOPE_A));
      expect(await before).toEqual(makeDescriptor('rev-1'));
      expect(cache.size).toBe(0);
      expect(cache.peek(req)).toBeUndefined();

      current = 'rev-3';
      expect(await cache.resolve(req, loader)).toEqual(makeDescriptor('rev-3'));

      const signedOut = cache.resolve(req, loader);
      cache.setScope(null);
      await expect(signedOut).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE' });
    });

    it.each(['setScope', 'getScope'] as const)('rejects every caller still pending at sign-out through %s, whichever turn it runs in', async (mode) => {
      // Signs out a growing number of microtasks after the load settles, to cover every turn of delivery.
      const delivered: boolean[] = [];
      for (let turns = 0; turns < 20; turns += 1) {
        let polled: PolledDownloadDescriptorCacheScope | null = { ...SCOPE_A, sessionGeneration: 1 };
        const cache = createDownloadDescriptorCache({
          ...(mode === 'getScope' ? { getScope: () => polled } : { scope: SCOPE_A }),
          now: createClock().now,
          defaultTtlMs: 60_000,
        });
        const req = { fileId: 'file_fulfil', versionId: 'ver_1', intent: 'download' as const };
        const loaded = createDeferred<ResolvedDownloadDescriptor>();
        const callers = [cache.resolve(req, () => loaded.promise), cache.resolve(req, () => loaded.promise)];
        const results = Promise.allSettled(callers);
        loaded.resolve(makeBoundResult('fulfil', SCOPE_A));
        for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
        // `inspect` reads the promise state without waiting a turn.
        const pending = callers.map((caller) => inspect(caller).includes('<pending>'));
        if (mode === 'getScope') polled = null;
        else cache.setScope(null);
        expect((await results).map(({ status }) => status), `sign-out after ${turns} turns`)
          .toEqual(pending.map((isPending) => (isPending ? 'rejected' : 'fulfilled')));
        delivered.push(!pending[0]);
      }
      expect(new Set(delivered)).toEqual(new Set([false, true]));
    });

    it('refuses a validated descriptor with a non-enumerable then without reading it', async () => {
      const then = vi.fn();
      const cache = createDownloadDescriptorCache<DownloadDescriptor>({
        scope: SCOPE_A,
        now: createClock().now,
        validate: (value) => Object.defineProperty({ ...(value as DownloadDescriptor) }, 'then', { get: then }),
      });
      await expect(
        cache.resolve({ fileId: 'file_then', versionId: 'ver_1', intent: 'download' }, async () => makeBoundResult('then', SCOPE_A)),
      ).rejects.toThrow('every field must be enumerable');
      expect(then).not.toHaveBeenCalled();
    });

    /** Makes every object inherit a `then` that only records the descriptors it is read from. */
    function inheritThen(): { reads: unknown[]; restore: () => void } {
      const reads: unknown[] = [];
      Object.defineProperty(Object.prototype, 'then', {
        configurable: true,
        get(this: unknown) {
          if (typeof this === 'object' && this !== null && Object.hasOwn(this, 'url')) reads.push(this);
          return undefined;
        },
      });
      return { reads, restore: () => { delete (Object.prototype as { then?: unknown }).then; } };
    }

    it('refuses an inherited then on a cache hit too, without reading it', async () => {
      const cache = createDownloadDescriptorCache({ scope: SCOPE_A, now: createClock().now, defaultTtlMs: 60_000 });
      const req = { fileId: 'file_then_hit', versionId: 'ver_1', intent: 'download' as const };
      const loader = vi.fn(async () => makeBoundResult('then-hit', SCOPE_A));
      await cache.resolve(req, loader);
      const inherited = inheritThen();
      let hit: Promise<DownloadDescriptor>;
      // A hit settles in this same turn.
      try { hit = cache.resolve(req, loader); }
      finally { inherited.restore(); }
      await expect(hit).rejects.toThrow('must not have a then property');
      expect(loader).toHaveBeenCalledTimes(1);
      expect(inherited.reads).toEqual([]);
    });

    it('never runs a proxy put behind Array.prototype by the last clock read of a cache hit', async () => {
      const clock = createClock();
      const trapped = vi.fn();
      let readsUntilChange = 0;
      const cache = createDownloadDescriptorCache<string[]>({
        scope: SCOPE_A,
        now: () => {
          if (readsUntilChange > 0 && --readsUntilChange === 0) {
            const trap = (_target: object, key: PropertyKey) => { if (key === 'then') trapped(); return undefined; };
            Object.setPrototypeOf(Array.prototype, new Proxy(Object.prototype, {
              has: (target, key) => { trap(target, key); return key in target; },
              get: (target, key, receiver) => { trap(target, key); return Reflect.get(target, key, receiver); },
            }));
          }
          return clock.now();
        },
        defaultTtlMs: 60_000,
        validate: (value) => value as string[],
      });
      const req = { fileId: 'file_array_proxy', versionId: 'ver_1', intent: 'preview' as const };
      const loader = async () => ({ descriptor: ['https://storage.example.test/array'], authenticatedScope: SCOPE_A });
      await cache.resolve(req, loader);
      readsUntilChange = 3;
      let hit: Promise<string[]>;
      // A hit settles in this same turn.
      try { hit = cache.resolve(req, loader); }
      finally { Object.setPrototypeOf(Array.prototype, Object.prototype); }
      await expect(hit).rejects.toThrow('must not have a then property');
      expect(readsUntilChange).toBe(0);
      expect(trapped).not.toHaveBeenCalled();
    });

    it('refuses an inherited then that detaching from a caller signal adds, without reading it', async () => {
      const cache = createDownloadDescriptorCache({ scope: SCOPE_A, now: createClock().now, defaultTtlMs: 60_000 });
      const { signal } = new AbortController();
      let inherited: ReturnType<typeof inheritThen> | undefined;
      vi.spyOn(signal, 'removeEventListener').mockImplementation(() => { inherited ??= inheritThen(); });
      let failure: unknown;
      try {
        await cache.resolve({ fileId: 'file_detach_then', versionId: 'ver_1', intent: 'download', signal }, async () => makeBoundResult('detach-then', SCOPE_A));
      } catch (error) { failure = error; }
      finally { inherited?.restore(); }
      expect(failure).toMatchObject({ message: 'Download descriptor copies must not have a then property' });
      expect(inherited?.reads).toEqual([]);
      expect(cache.size).toBe(0);
    });

    it('never reads an inherited then from a descriptor the built-in transport loaded', async () => {
      let inherited: ReturnType<typeof inheritThen> | undefined;
      const cache = createDownloadDescriptorCache<DownloadDescriptor>({
        scope: SCOPE_A,
        now: createClock().now,
        getAuthHeaders: (scope) => testAuthHeaders(scope),
        fetch: async () => new Response(JSON.stringify({ ok: true, data: makeDescriptor('built-in-then') }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
        validate: (value) => {
          inherited = inheritThen();
          return value as DownloadDescriptor;
        },
      });
      let failure: unknown;
      try { await cache.resolve({ fileId: 'file_built_in_then', versionId: 'ver_1', intent: 'download' }); }
      catch (error) { failure = error; }
      finally { inherited?.restore(); }
      expect(failure).toMatchObject({ message: 'Download descriptor copies must not have a then property' });
      expect(inherited?.reads).toEqual([]);
    });

    it.each(['a load', 'a cache hit'] as const)('never runs a then read hidden by a proxy from validate when delivering %s', async (delivery) => {
      const thenRead = vi.fn();
      const cache = createDownloadDescriptorCache<DownloadDescriptor>({
        scope: SCOPE_A,
        now: createClock().now,
        defaultTtlMs: 60_000,
        validate: (value) => new Proxy({ ...(value as DownloadDescriptor) }, {
          get(target, key, receiver) {
            if (key === 'then') {
              thenRead();
              cache.setScope(null);
            }
            return Reflect.get(target, key, receiver);
          },
        }),
      });
      const req = { fileId: 'file_proxy_then', versionId: 'ver_1', intent: 'download' as const };
      const loader = vi.fn(async () => makeBoundResult('proxy-then', SCOPE_A));
      if (delivery === 'a cache hit') await cache.resolve(req, loader);
      // Counted before the test reads the result, so only the cache's own reads are seen.
      const delivered = await cache.resolve(req, loader);
      expect(thenRead).not.toHaveBeenCalled();
      expect(cache.getActiveScope()).toMatchObject(SCOPE_A);
      expect(delivered).toEqual(makeDescriptor('proxy-then'));
      expect(loader).toHaveBeenCalledTimes(1);
    });

    it('refuses a then property that a proxy from validate only reveals when it is copied', async () => {
      const cache = createDownloadDescriptorCache<DownloadDescriptor>({
        scope: SCOPE_A,
        now: createClock().now,
        validate: (value) => new Proxy(
          { ...(value as DownloadDescriptor), then: 'hidden' },
          { has: (target, key) => key !== 'then' && key in target },
        ),
      });
      await expect(
        cache.resolve({ fileId: 'file_proxy_reveal', versionId: 'ver_1', intent: 'download' }, async () => makeBoundResult('reveal', SCOPE_A)),
      ).rejects.toThrow('must not have a then property');
    });
  });
});
