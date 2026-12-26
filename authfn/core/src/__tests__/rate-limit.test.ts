import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AtomicKVStoreAdapter } from '../../../../packages/db/src/adapter/types.js';
import { createMemoryAtomicKVStore } from '../../../../packages/db/src/adapters/memory/index.js';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import type { AuthFnRuntimeConfig } from '../index.js';
import type { AuthFnRateLimitConfig, AuthFnRateLimitMode } from '../types.js';
import { createAuthFnRateLimitMiddleware, warnAboutRateLimitConfig } from '../core/rate-limit.js';
import { createTestServer } from './test-server.js';

const middlewareByConfig = new WeakMap<AuthFnRuntimeConfig, ReturnType<typeof createAuthFnRateLimitMiddleware>>();

function createConfig(namespace: string): AuthFnRuntimeConfig {
  return {
    database: memoryAdapter({ debug: false }),
    namespace,
    plugins: [],
    rateLimit: {
      enabled: true,
      mode: 'local',
      policies: {
        password: { ipLimit: 1, windowSeconds: 60 },
        'password-reset': { ipLimit: 1, windowSeconds: 60 },
        'social-start': { ipLimit: 1, windowSeconds: 60 }
      }
    }
  };
}

async function callRateLimitedRoute(
  config: AuthFnRuntimeConfig,
  path: string,
  headers: Record<string, string> = { 'cf-connecting-ip': '203.0.113.10' }
): Promise<Response> {
  let middleware = middlewareByConfig.get(config);
  if (middleware === undefined) {
    middleware = createAuthFnRateLimitMiddleware(config);
    middlewareByConfig.set(config, middleware);
  }
  if (!middleware) {
    throw new Error('Expected rate-limit middleware');
  }
  return middleware(
    new Request(`https://account.example.com${path}`, {
      headers
    }),
    {} as never,
    async () => new Response('ok')
  );
}

// A minute boundary: every window length used below divides it.
const WINDOW_START = Date.UTC(2026, 0, 1, 0, 0, 0);

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function freezeClock(at: number): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(at);
}

interface ModeFixture {
  config: AuthFnRuntimeConfig;
  /** Store writes observed in modes backed by a store; local mode has none. */
  storeWrites: () => number;
}

function createModeConfig(
  mode: AuthFnRateLimitMode,
  namespace: string,
  policies: AuthFnRateLimitConfig['policies']
): ModeFixture {
  const store = createMemoryAtomicKVStore();
  let writes = 0;
  const counted: AtomicKVStoreAdapter = {
    ...store,
    async set(input) {
      writes += 1;
      return store.set(input);
    },
    async incr(input) {
      writes += 1;
      return store.incr(input);
    }
  };
  const config: AuthFnRuntimeConfig = {
    database: memoryAdapter({ debug: false }),
    namespace,
    plugins: [],
    ...(mode === 'strict' ? { stores: { atomicKv: counted } } : {}),
    ...(mode === 'best-effort' ? { stores: { kv: counted } } : {}),
    rateLimit: {
      enabled: true,
      mode,
      resolveClientIp: (request) => request.headers.get('x-test-client-ip') ?? undefined,
      policies
    }
  };
  return { config, storeWrites: () => writes };
}

async function postRateLimitedRoute(
  config: AuthFnRuntimeConfig,
  path: string,
  input: { ip: string; email: string }
): Promise<Response> {
  let middleware = middlewareByConfig.get(config);
  if (middleware === undefined) {
    middleware = createAuthFnRateLimitMiddleware(config);
    middlewareByConfig.set(config, middleware);
  }
  if (!middleware) {
    throw new Error('Expected rate-limit middleware');
  }
  return middleware(
    new Request(`https://account.example.com${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-client-ip': input.ip },
      body: JSON.stringify({ email: input.email })
    }),
    {} as never,
    async () => new Response('ok')
  );
}

const modes: AuthFnRateLimitMode[] = ['strict', 'best-effort', 'local'];

describe('authfn rate limiting', () => {
  describe.each(modes)('%s mode', (mode) => {
    it.each([
      // Same IP, a new email per request: only the IP counter accumulates.
      { dimension: 'ip', client: (i: number) => ({ ip: '203.0.113.7', email: `user${i}@example.com` }) },
      // Same email, a new IP per request: only the identifier counter accumulates.
      { dimension: 'identifier', client: (i: number) => ({ ip: `198.51.100.${i}`, email: 'Victim@Example.com' }) }
    ])('counts otp-verify and otp-send separately by $dimension', async ({ dimension, client }) => {
      freezeClock(WINDOW_START + 5_000);
      const { config, storeWrites } = createModeConfig(mode, `rate-limit-${mode}-${dimension}-scope`, {
        'otp-send': { ipLimit: 2, identifierLimit: 2, windowSeconds: 300 },
        'otp-verify': { ipLimit: 4, identifierLimit: 4, windowSeconds: 300 }
      });
      let request = 0;

      // Four mistyped codes use up otp-verify's budget but none of otp-send's.
      for (let i = 0; i < 4; i += 1) {
        await expect(postRateLimitedRoute(config, '/auth/otp/verify', client(request++)))
          .resolves.toHaveProperty('status', 200);
      }
      for (let i = 0; i < 2; i += 1) {
        await expect(postRateLimitedRoute(config, '/auth/otp/send', client(request++)))
          .resolves.toHaveProperty('status', 200);
      }
      await expect(postRateLimitedRoute(config, '/auth/otp/send', client(request++))).rejects.toMatchObject({
        name: 'AuthFnRateLimitedError',
        details: { scope: 'otp-send', dimension }
      });
      await expect(postRateLimitedRoute(config, '/auth/otp/verify', client(request++))).rejects.toMatchObject({
        name: 'AuthFnRateLimitedError',
        details: { scope: 'otp-verify', dimension }
      });
      expect(storeWrites() > 0).toBe(mode !== 'local');
    });

    it('does not let refused requests move the end of a fixed window', async () => {
      const windowEndsAt = WINDOW_START + 60_000;
      const client = { ip: '203.0.113.9', email: 'retry@example.com' };
      const { config, storeWrites } = createModeConfig(mode, `rate-limit-${mode}-fixed-window`, {
        'otp-send': { ipLimit: 2, identifierLimit: 2, windowSeconds: 60 }
      });

      freezeClock(WINDOW_START + 10_000);
      await expect(postRateLimitedRoute(config, '/auth/otp/send', client)).resolves.toHaveProperty('status', 200);
      await expect(postRateLimitedRoute(config, '/auth/otp/send', client)).resolves.toHaveProperty('status', 200);
      const writesBeforeRefusals = storeWrites();

      // Refused retries throughout the window, the last one just before it ends,
      // all report the same reset time: the window's original end.
      for (const at of [WINDOW_START + 20_000, WINDOW_START + 45_000, windowEndsAt - 1]) {
        vi.setSystemTime(at);
        await expect(postRateLimitedRoute(config, '/auth/otp/send', client)).rejects.toMatchObject({
          name: 'AuthFnRateLimitedError',
          details: { scope: 'otp-send', resetAt: new Date(windowEndsAt).toISOString() }
        });
      }
      // Refusals still write their counters (and refresh store TTLs).
      expect(storeWrites() > writesBeforeRefusals).toBe(mode !== 'local');

      vi.setSystemTime(windowEndsAt);
      await expect(postRateLimitedRoute(config, '/auth/otp/send', client)).resolves.toHaveProperty('status', 200);
      await expect(postRateLimitedRoute(config, '/auth/otp/send', client)).resolves.toHaveProperty('status', 200);
      await expect(postRateLimitedRoute(config, '/auth/otp/send', client)).rejects.toMatchObject({
        details: { scope: 'otp-send', resetAt: new Date(windowEndsAt + 60_000).toISOString() }
      });
    });

    it.each([
      // Same IP, a new email per request: only the IP counter is exhausted.
      { dimension: 'ip', client: (i: number) => ({ ip: '203.0.113.21', email: `slow${i}@example.com` }) },
      // Same email, a new IP per request: only the identifier counter is exhausted.
      { dimension: 'identifier', client: (i: number) => ({ ip: `198.51.100.${100 + i}`, email: 'slow@example.com' }) }
    ])('counts a request whose hashing crosses the window end in the next window by $dimension', async ({
      dimension,
      client
    }) => {
      const windowEndsAt = WINDOW_START + 60_000;
      freezeClock(windowEndsAt - 20);
      const { config } = createModeConfig(mode, `rate-limit-${mode}-${dimension}-suspended-hash`, {
        'otp-send': { ipLimit: 2, identifierLimit: 2, windowSeconds: 60 }
      });
      let request = 0;

      for (let i = 0; i < 2; i += 1) {
        await expect(postRateLimitedRoute(config, '/auth/otp/send', client(request++)))
          .resolves.toHaveProperty('status', 200);
      }
      await expect(postRateLimitedRoute(config, '/auth/otp/send', client(request++))).rejects.toMatchObject({
        name: 'AuthFnRateLimitedError',
        details: { scope: 'otp-send', dimension, resetAt: new Date(windowEndsAt).toISOString() }
      });

      // The next request starts just before the window ends and is suspended
      // while its identifier is hashed.
      vi.setSystemTime(windowEndsAt - 1);
      const digest = crypto.subtle.digest.bind(crypto.subtle);
      let hashStarted!: () => void;
      const started = new Promise<void>((resolve) => { hashStarted = resolve; });
      let releaseHash!: () => void;
      const released = new Promise<void>((resolve) => { releaseHash = resolve; });
      vi.spyOn(crypto.subtle, 'digest').mockImplementationOnce(async (algorithm, data) => {
        hashStarted();
        await released;
        return digest(algorithm, data);
      });
      const suspended = postRateLimitedRoute(config, '/auth/otp/send', client(request++));
      await started;

      // After the window ends, other clients' requests run the local sweep
      // (every 128 counter increments), which drops the exhausted counters.
      vi.setSystemTime(windowEndsAt + 1_000);
      for (let i = 0; i < 128; i += 1) {
        await expect(postRateLimitedRoute(config, '/auth/otp/send', { ip: `192.0.2.${i}`, email: `other${i}@example.com` }))
          .resolves.toHaveProperty('status', 200);
      }
      releaseHash();

      // The suspended request is counted in the window its checks run in, the
      // next one, so it uses one of that window's two requests: it does not
      // recreate the exhausted window's counter.
      await expect(suspended).resolves.toHaveProperty('status', 200);
      await expect(postRateLimitedRoute(config, '/auth/otp/send', client(request++)))
        .resolves.toHaveProperty('status', 200);
      await expect(postRateLimitedRoute(config, '/auth/otp/send', client(request++))).rejects.toMatchObject({
        name: 'AuthFnRateLimitedError',
        details: { scope: 'otp-send', dimension, resetAt: new Date(windowEndsAt + 60_000).toISOString() }
      });
    });

    it.each([0, -60, Number.NaN, Number.POSITIVE_INFINITY, 0.0005, 0.001, 0.0015, 0.5, 1.5, 5e12])(
      'rejects windowSeconds %s when the middleware is created',
      (windowSeconds) => {
        const { config } = createModeConfig(mode, `rate-limit-${mode}-invalid-window`, {
          'otp-verify': { ipLimit: 1, windowSeconds }
        });

        expect(() => createAuthFnRateLimitMiddleware(config)).toThrow(expect.objectContaining({
          name: 'AuthFnConfigError',
          code: 'AUTHFN_CONFIG_INVALID',
          details: { scope: 'otp-verify', windowSeconds: String(windowSeconds) }
        }));
      }
    );

    it('refuses with a valid reset time at the shortest allowed window', async () => {
      freezeClock(WINDOW_START + 10_250);
      const client = { ip: '203.0.113.11', email: 'short@example.com' };
      const { config } = createModeConfig(mode, `rate-limit-${mode}-shortest-window`, {
        'otp-send': { ipLimit: 1, windowSeconds: 1 }
      });

      await expect(postRateLimitedRoute(config, '/auth/otp/send', client)).resolves.toHaveProperty('status', 200);
      await expect(postRateLimitedRoute(config, '/auth/otp/send', client)).rejects.toMatchObject({
        name: 'AuthFnRateLimitedError',
        details: { scope: 'otp-send', resetAt: new Date(WINDOW_START + 11_000).toISOString() }
      });
      vi.setSystemTime(WINDOW_START + 11_000);
      await expect(postRateLimitedRoute(config, '/auth/otp/send', client)).resolves.toHaveProperty('status', 200);
    });
  });

  it('keeps counters isolated by route scope', async () => {
    const config = createConfig('rate-limit-scope-test');

    await expect(callRateLimitedRoute(config, '/auth/sign-in/password')).resolves.toHaveProperty('status', 200);
    await expect(callRateLimitedRoute(config, '/auth/social/start')).resolves.toHaveProperty('status', 200);
    await expect(callRateLimitedRoute(config, '/auth/sign-in/password')).rejects.toMatchObject({
      name: 'AuthFnRateLimitedError',
      details: {
        scope: 'password'
      }
    });
    await expect(callRateLimitedRoute(config, '/auth/social/start')).rejects.toMatchObject({
      name: 'AuthFnRateLimitedError',
      details: {
        scope: 'social-start'
      }
    });
  });

  it('applies the password policy to password sign-up', async () => {
    const config = createConfig('rate-limit-sign-up-test');

    await expect(callRateLimitedRoute(config, '/auth/sign-up/password')).resolves.toHaveProperty('status', 200);
    await expect(callRateLimitedRoute(config, '/auth/sign-up/password')).rejects.toMatchObject({
      name: 'AuthFnRateLimitedError',
      details: {
        scope: 'password'
      }
    });
  });

  it('applies the password-reset policy to reset completion', async () => {
    const config = createConfig('rate-limit-reset-complete-test');

    await expect(callRateLimitedRoute(config, '/auth/password/reset/start')).resolves.toHaveProperty('status', 200);
    await expect(callRateLimitedRoute(config, '/auth/password/reset/complete')).rejects.toMatchObject({
      name: 'AuthFnRateLimitedError',
      details: {
        scope: 'password-reset'
      }
    });
  });

  it('does not trust forwarding headers without an explicit resolver', async () => {
    const config = createConfig('rate-limit-untrusted-forwarding-test');

    await expect(callRateLimitedRoute(config, '/auth/social/start', {
      'x-forwarded-for': '203.0.113.1'
    })).resolves.toHaveProperty('status', 200);
    await expect(callRateLimitedRoute(config, '/auth/social/start', {
      'x-forwarded-for': '203.0.113.2'
    })).rejects.toMatchObject({
      name: 'AuthFnRateLimitedError',
      details: { scope: 'social-start', dimension: 'ip' }
    });
  });

  it('uses a configured trusted client-IP resolver', async () => {
    const config = createConfig('rate-limit-trusted-resolver-test');
    config.rateLimit!.resolveClientIp = (request) => request.headers.get('x-test-client-ip') ?? undefined;

    await expect(callRateLimitedRoute(config, '/auth/social/start', {
      'x-test-client-ip': '203.0.113.1'
    })).resolves.toHaveProperty('status', 200);
    await expect(callRateLimitedRoute(config, '/auth/social/start', {
      'x-test-client-ip': '203.0.113.2'
    })).resolves.toHaveProperty('status', 200);
  });

  it('fails closed at capacity without evicting active windows', async () => {
    // A frozen clock keeps every window open, so the run cannot cross a window
    // boundary and see its counters expire.
    freezeClock(WINDOW_START + 1_000);
    const config = createConfig('rate-limit-capacity-test');
    config.rateLimit!.policies!.account = { ipLimit: 1, windowSeconds: 60 };
    config.rateLimit!.resolveClientIp = (request) => request.headers.get('x-test-client-ip') ?? undefined;

    // Must fill exactly MAX_LOCAL_RATE_LIMIT_WINDOWS (10_000) distinct windows
    // in core/rate-limit.ts; one more would trip fail-closed mid-loop.
    for (let i = 0; i < 10_000; i += 1) {
      await expect(callRateLimitedRoute(config, '/auth/account', {
        'x-test-client-ip': `198.51.${Math.floor(i / 256)}.${i % 256}`
      })).resolves.toHaveProperty('status', 200);
    }

    await expect(callRateLimitedRoute(config, '/auth/account', {
      'x-test-client-ip': '192.0.2.250'
    })).rejects.toMatchObject({ name: 'AuthFnRateLimitedError' });
    await expect(callRateLimitedRoute(config, '/auth/account', {
      'x-test-client-ip': '198.51.0.0'
    })).rejects.toMatchObject({ name: 'AuthFnRateLimitedError' });
  }, 30_000);
});

describe('rate limit counting on the shared limiter', () => {
  const path = '/auth/otp/send';

  /** Status per request: 200 when admitted, the refusal's dimension otherwise. */
  async function outcomes(requests: Promise<Response>[]): Promise<Array<number | string>> {
    return Promise.all(requests.map((request) => request.then(
      (response) => response.status,
      (error: { name: string; details: { dimension: string } }) => {
        expect(error.name).toBe('AuthFnRateLimitedError');
        return error.details.dimension;
      }
    )));
  }

  it.each([
    { dimension: 'ip', client: (i: number) => ({ ip: '203.0.113.30', email: `parallel${i}@example.com` }) },
    { dimension: 'identifier', client: (i: number) => ({ ip: `198.51.100.${i}`, email: 'parallel@example.com' }) }
  ])('strict mode admits exactly the limit by $dimension across two instances in parallel', async ({ dimension, client }) => {
    freezeClock(WINDOW_START + 5_000);
    const { config } = createModeConfig('strict', `rate-limit-parallel-${dimension}`, {
      'otp-send': { ipLimit: 7, identifierLimit: 7, windowSeconds: 60 }
    });
    const store = config.stores!.atomicKv!;
    // Every store call takes a macrotask, so the requests really interleave.
    const pause = () => new Promise<void>((resolve) => { setTimeout(resolve, 0); });
    config.stores = {
      atomicKv: {
        ...store,
        async get(key) { await pause(); const value = await store.get(key); await pause(); return value; },
        async set(input) { await pause(); await store.set(input); },
        async incr(input) { await pause(); const result = await store.incr(input); await pause(); return result; }
      }
    };
    // Each config object gets its own middleware; both share the one store.
    const instances = [config, { ...config }];

    const results = await outcomes(Array.from({ length: 40 }, (_, i) =>
      postRateLimitedRoute(instances[i % 2], path, client(i))));

    expect(results.filter((result) => result === 200)).toHaveLength(7);
    expect(results.filter((result) => result === dimension)).toHaveLength(33);

    // A restarted instance keeps refusing for the rest of the window.
    await expect(outcomes([postRateLimitedRoute({ ...config }, path, client(41))])).resolves.toEqual([dimension]);
  });

  it('best-effort mode needs only get and set, and can over-admit parallel requests', async () => {
    freezeClock(WINDOW_START + 5_000);
    const { config } = createModeConfig('best-effort', 'rate-limit-best-effort', {
      'otp-send': { ipLimit: 2, windowSeconds: 60 }
    });
    const { get, set, delete: remove } = config.stores!.kv!;
    config.stores = { kv: { get, set, delete: remove } };
    const client = { ip: '203.0.113.31', email: 'best-effort@example.com' };

    const parallel = await outcomes(Array.from({ length: 5 }, () => postRateLimitedRoute(config, path, client)));
    expect(parallel.filter((result) => result === 200).length).toBeGreaterThan(2);

    const sequential = { ...client, ip: '203.0.113.32' };
    const results: Array<number | string> = [];
    for (let i = 0; i < 3; i += 1) {
      results.push(...await outcomes([postRateLimitedRoute(config, path, sequential)]));
    }
    expect(results).toEqual([200, 200, 'ip']);
  });

  it.each(modes)('%s mode charges the IP for requests refused by identifier', async (mode) => {
    freezeClock(WINDOW_START + 5_000);
    const { config } = createModeConfig(mode, `rate-limit-${mode}-charge-ip`, {
      'otp-send': { ipLimit: 3, identifierLimit: 1, windowSeconds: 60 }
    });
    const results: Array<number | string> = [];
    for (const email of ['a@example.com', 'a@example.com', 'a@example.com', 'b@example.com']) {
      results.push(...await outcomes([postRateLimitedRoute(config, path, { ip: '203.0.113.33', email })]));
    }
    expect(results).toEqual([200, 'identifier', 'identifier', 'ip']);
  });

  it.each([
    { ipLimit: 2.5, admitted: 2 },
    { ipLimit: 0, admitted: 0 },
    { ipLimit: -1, admitted: 0 },
    { ipLimit: Number.POSITIVE_INFINITY, admitted: 5 },
    // Untyped configuration, for example from an environment variable.
    { ipLimit: '2' as unknown as number, admitted: 2 },
    { ipLimit: null as unknown as number, admitted: 0 }
  ])('admits $admitted of 5 requests at ipLimit $ipLimit', async ({ ipLimit, admitted }) => {
    freezeClock(WINDOW_START + 5_000);
    const { config } = createModeConfig('strict', `rate-limit-limit-${ipLimit}`, {
      'otp-send': { ipLimit, windowSeconds: 60 }
    });
    const client = { ip: '203.0.113.34', email: 'limit@example.com' };
    const results = await outcomes(Array.from({ length: 5 }, () => postRateLimitedRoute(config, path, client)));
    expect(results.filter((result) => result === 200)).toHaveLength(admitted);
  });

  it('gives local capacity back as soon as a window ends', async () => {
    freezeClock(WINDOW_START + 1_000);
    const { config } = createModeConfig('local', 'rate-limit-capacity-release', {
      account: { ipLimit: 1, windowSeconds: 60 }
    });
    const send = (client: number) => postRateLimitedRoute(config, '/auth/account', {
      ip: `client-${client}`,
      email: 'capacity@example.com'
    });
    for (let i = 0; i < 10_000; i += 1) {
      await send(i);
    }
    await expect(outcomes([send(10_000)])).resolves.toEqual(['ip']);

    vi.setSystemTime(WINDOW_START + 60_000);
    await expect(outcomes([send(10_000)])).resolves.toEqual([200]);
  }, 30_000);

  it.each([
    { mode: 'strict', windowStart: WINDOW_START },
    { mode: 'best-effort', windowStart: WINDOW_START },
    { mode: 'strict', windowStart: -60_000 }
  ] as const)('$mode mode shares counters with versions before the shared limiter (window at $windowStart)', async ({ mode, windowStart }) => {
    freezeClock(windowStart + 5_000);
    const namespace = `rate-limit-upgrade-${mode}`;
    const { config } = createModeConfig(mode, namespace, { 'otp-send': { ipLimit: 3, windowSeconds: 60 } });
    const store = (config.stores!.atomicKv ?? config.stores!.kv)!;
    // The key earlier versions write: the window index follows the value directly.
    const key = `authfn:${namespace}:ratelimit:otp-send:ip:203.0.113.35:${windowStart / 60_000}`;
    await store.set({ key, value: '2', ttlSeconds: 60 });
    const send = () => outcomes([postRateLimitedRoute(config, path, { ip: '203.0.113.35', email: 'upgrade@example.com' })]);

    await expect(send()).resolves.toEqual([200]);
    await expect(store.get(key)).resolves.toBe('3');
    await expect(send()).resolves.toEqual(['ip']);
  });

  /** A strict config whose store call for the IP counter moves the clock to `at()`. */
  function createSlowIpConfig(
    namespace: string,
    policy: { ipLimit: number; identifierLimit?: number },
    at: () => number | undefined
  ): AuthFnRuntimeConfig {
    const { config } = createModeConfig('strict', namespace, { 'otp-send': { ...policy, windowSeconds: 60 } });
    const store = config.stores!.atomicKv!;
    config.stores = {
      atomicKv: {
        ...store,
        async incr(input) {
          const result = await store.incr(input);
          const time = at();
          if (time !== undefined && input.key.includes(':ip:')) vi.setSystemTime(time);
          return result;
        }
      }
    };
    return config;
  }

  it('counts both dimensions in one window when a store call crosses the window end', async () => {
    freezeClock(WINDOW_START + 59_000);
    let moveTo: number | undefined;
    const config = createSlowIpConfig('rate-limit-window-split', { ipLimit: 10, identifierLimit: 1 }, () => moveTo);
    const client = { ip: '203.0.113.36', email: 'split@example.com' };
    await expect(outcomes([postRateLimitedRoute(config, path, client)])).resolves.toEqual([200]);

    moveTo = WINDOW_START + 60_000;
    await expect(postRateLimitedRoute(config, path, client)).rejects.toMatchObject({
      details: { dimension: 'identifier', resetAt: new Date(WINDOW_START + 60_000).toISOString() }
    });
  });

  it('best-effort mode keeps counters no longer than one window after a write', async () => {
    freezeClock(WINDOW_START + 5_000);
    const { config } = createModeConfig('best-effort', 'rate-limit-best-effort-ttl', {
      'otp-send': { ipLimit: 2, identifierLimit: 2, windowSeconds: 60 }
    });
    const set = vi.spyOn(config.stores!.kv!, 'set');
    await postRateLimitedRoute(config, path, { ip: '203.0.113.39', email: 'ttl@example.com' });
    expect(set.mock.calls.map(([input]) => input.ttlSeconds)).toEqual([60, 60]);
  });

  it.each([
    { client: 'seen', expected: 'ip' },
    { client: 'unseen', expected: 200 }
  ])('local mode answers $expected to a $client client when a sweep runs as its window ends', async ({ client, expected }) => {
    freezeClock(WINDOW_START);
    const { config } = createModeConfig('local', `rate-limit-sweep-${client}`, { account: { ipLimit: 1, windowSeconds: 60 } });
    const send = (ip: string) => postRateLimitedRoute(config, '/auth/account', { ip, email: 'sweep@example.com' });
    await send('seen');
    // The next increment is the 128th, which sweeps ended windows.
    for (let i = 1; i < 127; i += 1) {
      await send(`other-${i}`);
    }
    // The request reads the clock in the window's last millisecond; every later reading is past its end.
    vi.spyOn(Date, 'now').mockReturnValue(WINDOW_START + 60_000).mockReturnValueOnce(WINDOW_START + 59_999);
    await expect(outcomes([send(client)])).resolves.toEqual([expected]);
  });

  it('refuses a request whose count arrives after its counter may have expired', async () => {
    freezeClock(WINDOW_START + 59_000);
    const config = createSlowIpConfig('rate-limit-late-count', { ipLimit: 10 }, () => WINDOW_START + 120_000);
    await expect(outcomes([
      postRateLimitedRoute(config, path, { ip: '203.0.113.37', email: 'late@example.com' })
    ])).resolves.toEqual(['ip']);
  });

  it.each([
    { ipLimit: Number.MAX_SAFE_INTEGER, outcome: 'ip' },
    { ipLimit: Number.MAX_VALUE, outcome: 'ip' },
    { ipLimit: Number.POSITIVE_INFINITY, outcome: 200 }
  ])('answers $outcome to an untracked client at local capacity with ipLimit $ipLimit', async ({ ipLimit, outcome }) => {
    freezeClock(WINDOW_START + 1_000);
    const { config } = createModeConfig('local', `rate-limit-capacity-${ipLimit}`, {
      account: { ipLimit, windowSeconds: 60 }
    });
    const send = (client: number) => postRateLimitedRoute(config, '/auth/account', {
      ip: `client-${client}`,
      email: 'capacity@example.com'
    });
    for (let i = 0; i < 10_000; i += 1) {
      await send(i);
    }
    await expect(outcomes([send(10_000)])).resolves.toEqual([outcome]);
  }, 30_000);

  it.each(modes)('%s mode enforces the longest allowed window with valid dates', async (mode) => {
    const windowSeconds = 4_320_000_000_000;
    freezeClock(WINDOW_START);
    const { config } = createModeConfig(mode, `rate-limit-${mode}-longest`, {
      'otp-send': { ipLimit: 1, windowSeconds }
    });
    const ttls: number[] = [];
    const store = config.stores?.atomicKv;
    if (store) {
      config.stores = {
        atomicKv: { ...store, async incr(input) { ttls.push(input.ttlSeconds!); return store.incr(input); } }
      };
    }
    const client = { ip: '203.0.113.38', email: 'longest@example.com' };
    await expect(outcomes([postRateLimitedRoute(config, path, client)])).resolves.toEqual([200]);
    await expect(postRateLimitedRoute(config, path, client)).rejects.toMatchObject({
      details: { dimension: 'ip', resetAt: new Date(windowSeconds * 1000).toISOString() }
    });
    for (const ttl of ttls) {
      expect(Number.isNaN(new Date(WINDOW_START + ttl * 1000).getTime())).toBe(false);
    }
  });
});

describe('rate limit startup warnings (AF-12)', () => {
  it('warns when rate limiting is off, which is the default', () => {
    const warned: string[] = [];
    warnAboutRateLimitConfig({}, (message) => warned.push(message), new Set());
    warnAboutRateLimitConfig({ rateLimit: { enabled: false } }, (message) => warned.push(message), new Set());
    expect(warned).toHaveLength(2);
    expect(warned[0]).toMatch(/rate limiting is OFF/);
    expect(warned[0]).toMatch(/resolveClientIp/);
  });

  it("warns that every client counts as 'unknown' when it is on without resolveClientIp", () => {
    const warned: string[] = [];
    warnAboutRateLimitConfig({ rateLimit: { enabled: true } }, (message) => warned.push(message), new Set());
    expect(warned).toEqual([expect.stringMatching(/'unknown'/)]);
  });

  it('is quiet when it is on with resolveClientIp, and warns only once per realm', () => {
    const warned: string[] = [];
    const seen = new Set<string>();
    warnAboutRateLimitConfig({ rateLimit: { enabled: true, resolveClientIp: () => '203.0.113.1' } }, (message) => warned.push(message), seen);
    expect(warned).toEqual([]);
    warnAboutRateLimitConfig({}, (message) => warned.push(message), seen);
    warnAboutRateLimitConfig({}, (message) => warned.push(message), seen);
    expect(warned).toHaveLength(1);
  });

  it('warns once across servers and module copies, and only once a server is set up', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const key = Symbol.for('authfn.rateLimitWarnings');
    const saved = (globalThis as Record<symbol, unknown>)[key];
    try {
      // A fresh module copy and an empty shared set, so earlier servers in this run do not count.
      delete (globalThis as Record<symbol, unknown>)[key];
      vi.resetModules();
      const first = await import('../core/rate-limit.js');
      // Importing creates no shared state; setting up a server does.
      expect((globalThis as Record<symbol, unknown>)[key]).toBeUndefined();
      const config = { database: memoryAdapter({ debug: false }), namespace: 'authfn', plugins: [] };
      createTestServer(config);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/rate limiting is OFF/));
      createTestServer(config);
      // A second copy of the module (as two bundles of AuthFn would load) shares the set.
      vi.resetModules();
      const second = await import('../core/rate-limit.js');
      expect(second).not.toBe(first);
      second.createAuthFnRateLimitMiddleware(config);
      expect(warn.mock.calls.map((call) => String(call[0]))).toEqual([expect.stringMatching(/rate limiting is OFF/)]);
    } finally {
      (globalThis as Record<symbol, unknown>)[key] = saved;
      warn.mockRestore();
    }
  });
});
