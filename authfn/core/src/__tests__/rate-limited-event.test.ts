import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryAtomicKVStore } from '../../../../packages/db/src/adapters/memory/index.js';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import { createAuthFnRateLimitMiddleware } from '../core/rate-limit.js';
import type { AuthFnEvent, AuthFnRateLimitMode, AuthFnRuntimeConfig, AuthFnServer } from '../types.js';
import { createTestServer } from './test-server.js';

const IP = '203.0.113.10';
const EMAIL = 'flooded@example.com';
const SESSION_TOKEN = 'test-session-token';
const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

type Sink = (event: AuthFnEvent) => void | Promise<void>;

function createServer(mode: AuthFnRateLimitMode, limits: { ip: number; identifier: number }, sink?: Sink) {
  const events: AuthFnEvent[] = [];
  const store = createMemoryAtomicKVStore();
  // The longest window, so no test run crosses a window's end.
  const policy = { ipLimit: limits.ip, identifierLimit: limits.identifier, windowSeconds: 4_320_000_000_000 };
  const config: AuthFnRuntimeConfig = {
    database: memoryAdapter({ debug: false }),
    namespace: `rate-limited-event-${mode}`,
    plugins: [],
    ...(mode === 'strict' ? { stores: { atomicKv: store } } : {}),
    ...(mode === 'best-effort' ? { stores: { kv: store } } : {}),
    observability: {
      events: {
        emit(event: AuthFnEvent) {
          if (event.type !== 'authfn.rate_limited') return;
          events.push(event);
          return sink?.(event);
        }
      }
    } as never,
    rateLimit: {
      enabled: true,
      mode,
      resolveClientIp: () => IP,
      policies: { account: policy, 'two-factor': policy }
    }
  };
  return { config, server: createTestServer(config), events };
}

/** A route every server has; it is counted in the `account` category. */
function signOut(server: AuthFnServer): Promise<Response> {
  return server.router.handle(new Request('https://account.example.com/auth/sign-out', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-request-id': 'req-test'
    },
    body: JSON.stringify({ email: EMAIL })
  }));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('authfn.rate_limited event', () => {
  it.each((['strict', 'best-effort', 'local'] as const).flatMap((mode) => [
    { mode, dimension: 'ip', limits: { ip: 2, identifier: 50 }, value: IP },
    { mode, dimension: 'identifier', limits: { ip: 50, identifier: 2 }, value: EMAIL }
  ]))('emits once per request refused by $dimension in $mode mode', async ({ mode, dimension, limits, value }) => {
    const { server, events } = createServer(mode, limits);

    for (let request = 0; request < 2; request += 1) {
      expect((await signOut(server)).status).not.toBe(429);
    }
    expect(events).toEqual([]);

    for (let refused = 1; refused <= 3; refused += 1) {
      expect((await signOut(server)).status).toBe(429);
      expect(events).toHaveLength(refused);
    }
    for (const event of events) {
      expect(event).toEqual({
        domain: 'authfn',
        component: 'authfn',
        type: 'authfn.rate_limited',
        requestId: 'req-test',
        outcome: 'rejected',
        metadata: { scope: 'account', dimension, key: sha256(value) }
      });
    }
    const serialised = JSON.stringify(events);
    for (const raw of [IP, EMAIL]) {
      expect(serialised).not.toContain(raw);
    }
  });

  it('hashes the session token a two-factor route is counted by', async () => {
    const { config, events } = createServer('local', { ip: 50, identifier: 1 });
    const middleware = createAuthFnRateLimitMiddleware(config)!;
    const confirm = () => middleware(new Request('https://account.example.com/auth/2fa/confirm', {
      method: 'POST',
      headers: { cookie: `__Secure-authfn.session=${SESSION_TOKEN}` }
    }), {} as never, async () => new Response('ok'));

    await confirm();
    await expect(confirm()).rejects.toMatchObject({ code: 'AUTHFN_RATE_LIMITED' });

    expect(events.map((event) => event.metadata)).toEqual([
      { scope: 'two-factor', dimension: 'identifier', key: sha256(`two-factor-session:${SESSION_TOKEN}`) }
    ]);
    expect(JSON.stringify(events)).not.toContain(SESSION_TOKEN);
  });

  it('still answers 429 on a runtime without the global crypto', async () => {
    vi.stubGlobal('crypto', undefined);
    const { config, events } = createServer('local', { ip: 0, identifier: 50 });

    await expect(createAuthFnRateLimitMiddleware(config)!(
      new Request('https://account.example.com/auth/session'), {} as never, async () => new Response('ok')
    )).rejects.toMatchObject({ code: 'AUTHFN_RATE_LIMITED' });
    expect(events).toHaveLength(1);
  });

  // The sink misbehaves for this event only: the router awaits the separate
  // authfn.request.failed event of every failed request.
  it.each<[string, Sink]>([
    ['throws', () => { throw new Error('sink failed'); }],
    ['rejects', () => Promise.reject(new Error('sink failed'))],
    ['never settles', () => new Promise<void>(() => {})]
  ])('still answers 429 when the event sink %s', async (_case, sink) => {
    const spy = vi.fn(sink);
    const { server } = createServer('local', { ip: 0, identifier: 50 }, spy);

    const response = await signOut(server);

    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ error: { code: 'AUTHFN_RATE_LIMITED' } });
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
