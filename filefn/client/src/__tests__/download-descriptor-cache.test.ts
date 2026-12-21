import { describe, it, expect, vi } from 'vitest';
import {
  createDownloadDescriptorCache,
  DownloadDescriptorCacheError,
  type DownloadDescriptor,
  type DownloadDescriptorCacheScope,
  type DownloadDescriptorResolveContext,
  type ResolvedDownloadDescriptor,
} from '../index.js';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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

describe('createDownloadDescriptorCache', () => {
  describe('scope and key isolation', () => {
    it('isolates entries across authority, principal, tenant, file, version, variant, and intent', async () => {
      const clock = createClock();
      const cache = createDownloadDescriptorCache({ now: clock.now, defaultTtlMs: 60_000, expirySkewMs: 5_000 });
      let calls = 0;
      const loader = vi.fn(async (ctx: DownloadDescriptorResolveContext) => {
        calls += 1;
        return makeDescriptor(
          `${calls}-${ctx.scope.principalId}-${ctx.fileId}-${ctx.versionId ?? 'latest'}-${ctx.variant ?? 'orig'}-${ctx.intent}`,
        );
      });

      const base = { scope: SCOPE_A, fileId: 'file_1', versionId: 'ver_1', variant: 'thumb', intent: 'preview' as const };
      const first = await cache.resolve(base, loader);
      expect(await cache.resolve(base, loader)).toEqual(first);
      expect(loader).toHaveBeenCalledTimes(1);

      const distinctRequests = [
        { ...base, scope: SCOPE_B_AUTHORITY },
        { ...base, scope: { ...SCOPE_A, authority: 'http://files-a.example.test' } },
        { ...base, scope: { ...SCOPE_A, authority: 'https://files-a.example.test/mount-2' } },
        { ...base, scope: SCOPE_B_PRINCIPAL },
        { ...base, scope: SCOPE_B_TENANT },
        { ...base, scope: { authority: SCOPE_A.authority, principalId: SCOPE_A.principalId } },
        { ...base, fileId: 'file_2' },
        { ...base, versionId: 'ver_2' },
        { ...base, versionId: undefined },
        { ...base, variant: 'full' },
        { ...base, variant: undefined },
        { ...base, intent: 'download' as const },
      ];

      const seenUrls = new Set<string>([first.url]);
      for (const req of distinctRequests) {
        const result = await cache.resolve(req, loader);
        expect(seenUrls.has(result.url)).toBe(false);
        seenUrls.add(result.url);
      }

      expect(loader).toHaveBeenCalledTimes(1 + distinctRequests.length);
      expect(cache.size).toBe(1 + distinctRequests.length);
    });

    it('normalizes equivalent HTTP(S) authorities and prevents delimiter collisions', async () => {
      const clock = createClock();
      const cache = createDownloadDescriptorCache({ now: clock.now, defaultTtlMs: 60_000, expirySkewMs: 0 });
      const loader = vi.fn(async (ctx: DownloadDescriptorResolveContext) =>
        makeDescriptor(`${ctx.fileId}_${ctx.variant ?? 'none'}`),
      );

      const first = await cache.resolve(
        { scope: { authority: 'https://FILES-A.example.test:443/api/', principalId: 'user_alice' }, fileId: 'a:b', variant: 'c', intent: 'preview' },
        loader,
      );
      const hit = await cache.resolve(
        { scope: { authority: 'https://files-a.example.test/api', principalId: 'user_alice' }, fileId: 'a:b', variant: 'c', intent: 'preview' },
        loader,
      );
      expect(hit).toEqual(first);
      expect(loader).toHaveBeenCalledTimes(1);

      const collisionAttempt = await cache.resolve(
        { scope: { authority: 'https://files-a.example.test/api', principalId: 'user_alice' }, fileId: 'a', variant: 'b:c', intent: 'preview' },
        loader,
      );
      expect(collisionAttempt.url).not.toBe(first.url);
      expect(loader).toHaveBeenCalledTimes(2);
    });

    it('returns defensive clones so caller mutations cannot poison cached descriptors', async () => {
      const clock = createClock();
      const cache = createDownloadDescriptorCache({ scope: SCOPE_A, now: clock.now });
      const req = { fileId: 'file_1', versionId: 'ver_1', intent: 'download' as const };

      const first = await cache.resolve(req, async () => makeDescriptor('immutable'));
      first.url = 'https://mutated.example.test/poison';
      first.headers!['x-download-token'] = 'mutated-token';

      const second = await cache.resolve(req, async () => makeDescriptor('should-not-run'));
      expect(second).toEqual(makeDescriptor('immutable'));
      expect(cache.peek(req)).toEqual(makeDescriptor('immutable'));
    });
  });

  describe('expiry, skew, and controlled clock', () => {
    it('serves hits before expiry skew and refreshes at and after the skew boundary', async () => {
      const clock = createClock(100_000);
      const cache = createDownloadDescriptorCache({
        scope: SCOPE_A,
        now: clock.now,
        defaultTtlMs: 60_000,
        expirySkewMs: 10_000,
      });
      let count = 0;
      const loader = vi.fn(async () => makeDescriptor(`v${++count}`));
      const req = { fileId: 'file_1', versionId: 'ver_1', intent: 'preview' as const };

      const r1 = await cache.resolve(req, loader);
      expect(r1.url).toContain('/v1');
      expect(loader).toHaveBeenCalledTimes(1);

      clock.advance(49_999);
      expect(await cache.resolve(req, loader)).toEqual(r1);
      expect(cache.peek(req)).toEqual(r1);
      expect(loader).toHaveBeenCalledTimes(1);

      // Exact skew boundary (100_000 + 60_000 - 10_000 = 150_000) triggers refresh.
      clock.advance(1);
      expect(cache.peek(req)).toBeUndefined();
      const r2 = await cache.resolve(req, loader);
      expect(r2.url).toContain('/v2');
      expect(loader).toHaveBeenCalledTimes(2);
    });

    it('supports explicit expiresAt (ms, ISO, Date), start-anchored ttlMs, and maxTtlMs cap', async () => {
      const clock = createClock(200_000);
      const cache = createDownloadDescriptorCache({
        scope: SCOPE_A,
        now: clock.now,
        defaultTtlMs: 60_000,
        maxTtlMs: 30_000,
        expirySkewMs: 5_000,
      });

      // Explicit ISO expiresAt capped by maxTtlMs (200_000 + 30_000 = 230_000; freshUntil = 225_000).
      let n = 0;
      const isoReq = { fileId: 'file_iso', intent: 'preview' as const };
      await cache.resolve(isoReq, async () => ({
        descriptor: makeDescriptor(`iso-${++n}`),
        expiresAt: new Date(clock.now() + 120_000).toISOString(),
      }));
      clock.advance(24_999);
      expect(cache.peek(isoReq)?.url).toContain('iso-1');
      clock.advance(1);
      expect(cache.peek(isoReq)).toBeUndefined();

      // Relative ttlMs is anchored to request start, not completion time.
      const deferred = createDeferred<ResolvedDownloadDescriptor>();
      const slowReq = { fileId: 'file_slow', intent: 'download' as const };
      const pending = cache.resolve(slowReq, () => deferred.promise);
      clock.advance(10_000); // 10s elapsed while in flight
      deferred.resolve({ descriptor: makeDescriptor('slow'), ttlMs: 20_000 }); // expiresAt = start + 20s, freshUntil = start + 15s
      await pending;

      clock.advance(4_999); // start + 14_999 -> still fresh
      expect(cache.peek(slowReq)?.url).toContain('slow');
      clock.advance(1); // start + 15_000 -> expired
      expect(cache.peek(slowReq)).toBeUndefined();

      // Entry already within skew window is returned once but never cached.
      const shortReq = { fileId: 'file_short', intent: 'preview' as const };
      const shortRes = await cache.resolve(shortReq, async () => ({
        descriptor: makeDescriptor('short'),
        expiresAt: new Date(clock.now() + 4_000),
      }));
      expect(shortRes.url).toContain('short');
      expect(cache.peek(shortReq)).toBeUndefined();
      expect(cache.size).toBe(0);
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
      const loader = vi.fn(async (ctx: DownloadDescriptorResolveContext) => makeDescriptor(ctx.fileId));

      await cache.resolve({ fileId: 'file_1', intent: 'preview' }, loader);
      await cache.resolve({ fileId: 'file_2', intent: 'preview' }, loader);
      expect(cache.size).toBe(2);

      // Touch file_1 so file_2 becomes the LRU entry.
      await cache.resolve({ fileId: 'file_1', intent: 'preview' }, loader);
      expect(loader).toHaveBeenCalledTimes(2);

      // Inserting file_3 evicts file_2, keeping file_1 and file_3.
      await cache.resolve({ fileId: 'file_3', intent: 'preview' }, loader);
      expect(cache.size).toBe(2);
      expect(cache.peek({ fileId: 'file_1', intent: 'preview' })).toBeDefined();
      expect(cache.peek({ fileId: 'file_2', intent: 'preview' })).toBeUndefined();
      expect(cache.peek({ fileId: 'file_3', intent: 'preview' })).toBeDefined();

      // Add a short-lived entry and verify expired entries are purged before live entries on capacity pressure.
      const cache2 = createDownloadDescriptorCache({
        scope: SCOPE_A,
        now: clock.now,
        maxEntries: 2,
        expirySkewMs: 0,
      });
      await cache2.resolve({ fileId: 'file_long', intent: 'preview' }, async () => ({
        descriptor: makeDescriptor('long'),
        ttlMs: 60_000,
      }));
      await cache2.resolve({ fileId: 'file_short', intent: 'preview' }, async () => ({
        descriptor: makeDescriptor('short'),
        ttlMs: 5_000,
      }));
      clock.advance(5_000); // file_short expired, file_long still fresh (even though older)
      await cache2.resolve({ fileId: 'file_new', intent: 'preview' }, async () => ({
        descriptor: makeDescriptor('new'),
        ttlMs: 60_000,
      }));
      expect(cache2.size).toBe(2);
      expect(cache2.peek({ fileId: 'file_long', intent: 'preview' })).toBeDefined();
      expect(cache2.peek({ fileId: 'file_new', intent: 'preview' })).toBeDefined();
      expect(cache2.peek({ fileId: 'file_short', intent: 'preview' })).toBeUndefined();
    });
  });

  describe('coalescing, cancellation, and forceRefresh', () => {
    it('coalesces concurrent initial loads and expiry refreshes into one resolver call', async () => {
      const clock = createClock(50_000);
      const cache = createDownloadDescriptorCache({
        scope: SCOPE_A,
        now: clock.now,
        defaultTtlMs: 20_000,
        expirySkewMs: 5_000,
      });
      const req = { fileId: 'file_1', versionId: 'ver_1', intent: 'preview' as const };

      const firstLoad = createDeferred<DownloadDescriptor>();
      const loader1 = vi.fn(() => firstLoad.promise);
      const p1 = cache.resolve(req, loader1);
      const p2 = cache.resolve(req, loader1);
      expect(loader1).toHaveBeenCalledTimes(1);

      firstLoad.resolve(makeDescriptor('round-1'));
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).toEqual(makeDescriptor('round-1'));
      expect(r2).toEqual(makeDescriptor('round-1'));
      expect(r1).not.toBe(r2);

      // Advance past skew boundary and coalesce refresh.
      clock.advance(15_000);
      const refreshLoad = createDeferred<DownloadDescriptor>();
      const loader2 = vi.fn(() => refreshLoad.promise);
      const p3 = cache.resolve(req, loader2);
      const p4 = cache.resolve(req, loader2);
      expect(loader2).toHaveBeenCalledTimes(1);

      refreshLoad.resolve(makeDescriptor('round-2'));
      const [r3, r4] = await Promise.all([p3, p4]);
      expect(r3.url).toContain('round-2');
      expect(r4.url).toContain('round-2');
    });

    it('keeps shared load alive when one waiter aborts, and aborts shared load once all waiters abort', async () => {
      const clock = createClock();
      const cache = createDownloadDescriptorCache({ scope: SCOPE_A, now: clock.now });
      const req = { fileId: 'file_1', intent: 'preview' as const };

      const firstLoad = createDeferred<DownloadDescriptor>();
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

      firstLoad.resolve(makeDescriptor('survived'));
      expect(await p2).toEqual(makeDescriptor('survived'));

      // Now abort the sole waiter and verify the loader signal aborts and a late result is not cached.
      const secondLoad = createDeferred<DownloadDescriptor>();
      let abandonedSignal: AbortSignal | undefined;
      const c3 = new AbortController();
      const p3 = cache.resolve(
        { fileId: 'file_2', intent: 'download', signal: c3.signal },
        (ctx) => {
          abandonedSignal = ctx.signal;
          return secondLoad.promise;
        },
      );
      c3.abort();
      await expect(p3).rejects.toMatchObject({ name: 'AbortError' });
      expect(abandonedSignal?.aborted).toBe(true);

      secondLoad.resolve(makeDescriptor('late-abandoned'));
      await Promise.resolve();
      expect(cache.peek({ fileId: 'file_2', intent: 'download' })).toBeUndefined();
    });

    it('does not cache failures and handles forceRefresh without stale overwrite', async () => {
      const clock = createClock();
      const cache = createDownloadDescriptorCache({ scope: SCOPE_A, now: clock.now });
      const req = { fileId: 'file_1', intent: 'download' as const };

      await expect(
        cache.resolve(req, async () => {
          throw new Error('transient network failure');
        }),
      ).rejects.toThrow('transient network failure');
      expect(cache.size).toBe(0);

      // Start an initial load, then trigger forceRefresh while it is still pending.
      const slowInitial = createDeferred<DownloadDescriptor>();
      const fastRefresh = createDeferred<DownloadDescriptor>();
      const pInitial = cache.resolve(req, () => slowInitial.promise);
      const pRefresh1 = cache.resolve({ ...req, forceRefresh: true }, () => fastRefresh.promise);
      const pRefresh2 = cache.resolve({ ...req, forceRefresh: true }, () => {
        throw new Error('concurrent forceRefresh should coalesce');
      });

      fastRefresh.resolve(makeDescriptor('fresh-after-rotate'));
      expect(await pRefresh1).toEqual(makeDescriptor('fresh-after-rotate'));
      expect(await pRefresh2).toEqual(makeDescriptor('fresh-after-rotate'));

      // Earlier load finishes after forceRefresh: must not overwrite the fresher cached entry.
      slowInitial.resolve(makeDescriptor('old-before-rotate'));
      expect(await pInitial).toEqual(makeDescriptor('old-before-rotate'));
      expect(cache.peek(req)).toEqual(makeDescriptor('fresh-after-rotate'));

      // A displaced non-refresh load is still immediately fenced and aborted on targeted invalidate.
      const displaced = createDeferred<DownloadDescriptor>();
      const replacing = createDeferred<DownloadDescriptor>();
      let displacedSignal: AbortSignal | undefined;
      const pDisplaced = cache.resolve({ fileId: 'file_displaced', intent: 'preview' }, (ctx) => {
        displacedSignal = ctx.signal;
        return displaced.promise;
      });
      const pReplacing = cache.resolve({ fileId: 'file_displaced', intent: 'preview', forceRefresh: true }, () => replacing.promise);
      cache.invalidate({ fileId: 'file_displaced' });
      expect(displacedSignal?.aborted).toBe(true);
      await expect(pDisplaced).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE' });
      await expect(pReplacing).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE' });
    });
  });

  describe('stale response fencing across scope switches, invalidation, and disposal', () => {
    it.each([
      ['principal switch', SCOPE_B_PRINCIPAL],
      ['tenant switch', SCOPE_B_TENANT],
      ['authority switch', SCOPE_B_AUTHORITY],
      ['sign-out (null scope)', null],
    ] as const)('fences in-flight responses and clears entries on %s via setScope', async (_label, nextScope) => {
      const clock = createClock();
      const cache = createDownloadDescriptorCache({ scope: SCOPE_A, now: clock.now });

      await cache.resolve({ fileId: 'file_cached', intent: 'preview' }, async () => makeDescriptor('cached-a'));
      expect(cache.size).toBe(1);

      const inflight = createDeferred<DownloadDescriptor>();
      let loaderSignal: AbortSignal | undefined;
      const pending = cache.resolve({ fileId: 'file_inflight', intent: 'download' }, (ctx) => {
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

      // Late resolution from an uncooperative loader must never enter the cache.
      inflight.resolve(makeDescriptor('stale-leaked'));
      await Promise.resolve();
      expect(cache.size).toBe(0);
      if (nextScope) {
        expect(cache.peek({ fileId: 'file_inflight', intent: 'download' })).toBeUndefined();
      }
    });

    it('fences an in-flight response even when scope switches A -> B -> A before completion', async () => {
      const clock = createClock();
      const cache = createDownloadDescriptorCache({ scope: SCOPE_A, now: clock.now });
      const inflight = createDeferred<DownloadDescriptor>();

      const pending = cache.resolve({ fileId: 'file_1', intent: 'preview' }, () => inflight.promise);
      cache.setScope(SCOPE_B_PRINCIPAL);
      cache.setScope(SCOPE_A);

      await expect(pending).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE' });
      inflight.resolve(makeDescriptor('stale-a'));
      await Promise.resolve();
      expect(cache.peek({ fileId: 'file_1', intent: 'preview' })).toBeUndefined();
    });

    it('fences stale responses when host-provided getScope changes mid-flight', async () => {
      const clock = createClock();
      let currentScope: DownloadDescriptorCacheScope | null = SCOPE_A;
      const cache = createDownloadDescriptorCache({
        getScope: () => currentScope,
        now: clock.now,
      });

      expect(() => cache.setScope(SCOPE_B_PRINCIPAL)).toThrow(TypeError);

      await cache.resolve({ fileId: 'file_cached', intent: 'preview' }, async () => makeDescriptor('a-cached'));
      expect(cache.size).toBe(1);

      const inflight = createDeferred<DownloadDescriptor>();
      const pending = cache.resolve({ fileId: 'file_race', intent: 'preview' }, () => inflight.promise);

      // Host auth store switches principal without calling setScope directly.
      currentScope = SCOPE_B_PRINCIPAL;
      inflight.resolve(makeDescriptor('stale-from-alice'));

      await expect(pending).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE' });
      expect(cache.size).toBe(0);
      expect(cache.peek({ fileId: 'file_cached', intent: 'preview' })).toBeUndefined();
      expect(cache.peek({ fileId: 'file_race', intent: 'preview' })).toBeUndefined();

      // New principal resolves cleanly into its own scope.
      const bobResult = await cache.resolve({ fileId: 'file_race', intent: 'preview' }, async () => makeDescriptor('bob'));
      expect(bobResult.url).toContain('bob');
      expect(cache.getActiveScope()).toEqual({ ...SCOPE_B_PRINCIPAL });
    });

    it('supports targeted invalidation and prevents superseded loads from overwriting fresh loads', async () => {
      const clock = createClock();
      const cache = createDownloadDescriptorCache({ scope: SCOPE_A, now: clock.now });

      await cache.resolve({ fileId: 'file_1', versionId: 'ver_1', intent: 'preview' }, async () => makeDescriptor('f1-v1-p'));
      await cache.resolve({ fileId: 'file_1', versionId: 'ver_1', intent: 'download' }, async () => makeDescriptor('f1-v1-d'));
      await cache.resolve({ fileId: 'file_2', versionId: 'ver_1', intent: 'preview' }, async () => makeDescriptor('f2-v1-p'));

      const oldLoad = createDeferred<DownloadDescriptor>();
      const oldPending = cache.resolve({ fileId: 'file_1', versionId: 'ver_2', intent: 'preview' }, () => oldLoad.promise);

      cache.invalidate({ fileId: 'file_1' });

      await expect(oldPending).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_STALE_RESPONSE' });
      expect(cache.peek({ fileId: 'file_1', versionId: 'ver_1', intent: 'preview' })).toBeUndefined();
      expect(cache.peek({ fileId: 'file_1', versionId: 'ver_1', intent: 'download' })).toBeUndefined();
      expect(cache.peek({ fileId: 'file_2', versionId: 'ver_1', intent: 'preview' })).toBeDefined();

      // Start a fresh load for file_1/ver_2, then resolve the old load late.
      const fresh = await cache.resolve({ fileId: 'file_1', versionId: 'ver_2', intent: 'preview' }, async () => makeDescriptor('f1-v2-fresh'));
      oldLoad.resolve(makeDescriptor('f1-v2-stale'));
      await Promise.resolve();
      expect(cache.peek({ fileId: 'file_1', versionId: 'ver_2', intent: 'preview' })).toEqual(fresh);
    });

    it('fences in-flight loads and refuses new resolves after dispose()', async () => {
      const clock = createClock();
      const cache = createDownloadDescriptorCache({ scope: SCOPE_A, now: clock.now });
      const inflight = createDeferred<DownloadDescriptor>();
      const pending = cache.resolve({ fileId: 'file_1', intent: 'preview' }, () => inflight.promise);

      cache.dispose();
      expect(cache.disposed).toBe(true);
      expect(cache.size).toBe(0);
      await expect(pending).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_DISPOSED' });

      inflight.resolve(makeDescriptor('after-dispose'));
      await Promise.resolve();
      expect(cache.size).toBe(0);
      expect(cache.peek({ fileId: 'file_1', intent: 'preview' })).toBeUndefined();
      await expect(
        cache.resolve({ fileId: 'file_1', intent: 'preview' }, async () => makeDescriptor('nope')),
      ).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_DISPOSED' });
    });
  });

  describe('trust boundary and untrusted input validation', () => {
    it('enforces host-selected active scope and rejects spoofed or unauthenticated scopes', async () => {
      const clock = createClock();
      const mutableScope: DownloadDescriptorCacheScope = { ...SCOPE_A };
      const cache = createDownloadDescriptorCache({ scope: mutableScope, now: clock.now });

      // Mutating caller's scope object after creation does not alter bound scope.
      mutableScope.principalId = 'user_attacker';
      expect(cache.getActiveScope()?.principalId).toBe('user_alice');

      // Passing a mismatched request.scope against active scope is refused.
      await expect(
        cache.resolve({ scope: SCOPE_B_PRINCIPAL, fileId: 'file_1', intent: 'preview' }, async () => makeDescriptor('x')),
      ).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_SCOPE_MISMATCH' });

      // When signed out, an untrusted request.scope cannot bypass the signed-out state.
      cache.setScope(null);
      await expect(
        cache.resolve({ scope: SCOPE_A, fileId: 'file_1', intent: 'preview' }, async () => makeDescriptor('x')),
      ).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_SCOPE_REQUIRED' });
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
    ])('rejects invalid or unauthenticated scope %j', async (badScope) => {
      const cache = createDownloadDescriptorCache();
      await expect(
        cache.resolve({ scope: badScope, fileId: 'file_1', intent: 'preview' }, async () => makeDescriptor('x')),
      ).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_INVALID_SCOPE' });
    });

    it('rejects untrusted keys, invalid descriptors (including blob/javascript URLs), and invalid expiry metadata', async () => {
      const clock = createClock();
      const cache = createDownloadDescriptorCache({ scope: SCOPE_A, now: clock.now });

      await expect(
        cache.resolve({ fileId: '../escape', intent: 'preview' }, async () => makeDescriptor('x')),
      ).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_INVALID_KEY' });

      await expect(
        cache.resolve({ fileId: 'file_1', intent: 'inline' as 'preview' }, async () => makeDescriptor('x')),
      ).rejects.toMatchObject({ code: 'FILEFN_DESCRIPTOR_CACHE_INVALID_KEY' });

      for (const badUrl of ['blob:https://app.example.test/local-1', 'javascript:alert(1)', '//evil.example.test/a', 'relative.bin']) {
        await expect(
          cache.resolve({ fileId: 'file_1', intent: 'preview' }, async () => ({ url: badUrl })),
        ).rejects.toThrow('Invalid download descriptor URL');
      }

      await expect(
        cache.resolve({ fileId: 'file_1', intent: 'preview' }, async () => ({
          url: 'https://storage.example.test/ok',
          headers: { 'x-bad': 'a\r\nb' },
        })),
      ).rejects.toThrow('Invalid download descriptor headers');

      for (const badWrapper of [
        { descriptor: makeDescriptor('ok'), expiresAt: '2026-12-21T12:00:00' },
        { descriptor: makeDescriptor('ok'), expiresAt: 'not-a-date' },
        { descriptor: makeDescriptor('ok'), ttlMs: -1 },
        { descriptor: makeDescriptor('ok'), ttlMs: Number.NaN },
      ]) {
        await expect(
          cache.resolve({ fileId: 'file_1', intent: 'preview' }, async () => badWrapper),
        ).rejects.toBeInstanceOf(DownloadDescriptorCacheError);
      }
      expect(cache.size).toBe(0);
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
        validate: (value) => value as FakeRenderDescriptor,
        shouldCache: (descriptor) => descriptor.state === 'ready' && !descriptor.url.startsWith('blob:'),
      });

      const localLoader = vi.fn(async (): Promise<FakeRenderDescriptor> => ({
        state: 'pending-local',
        url: 'blob:https://app.example.test/queued-object',
      }));

      const first = await cache.resolve({ fileId: 'file_queued', intent: 'preview' }, localLoader);
      expect(first.state).toBe('pending-local');
      expect(cache.size).toBe(0);
      expect(cache.peek({ fileId: 'file_queued', intent: 'preview' })).toBeUndefined();

      await cache.resolve({ fileId: 'file_queued', intent: 'preview' }, localLoader);
      expect(localLoader).toHaveBeenCalledTimes(2);
    });
  });
});
