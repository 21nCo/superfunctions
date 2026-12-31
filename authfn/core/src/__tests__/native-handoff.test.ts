import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCookieJar } from './cookie-jar.js';
import { createTestServer } from './test-server.js';
import { NotFoundError } from '../../../../packages/db/src/index.js';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import { authFnMultiRegionEnvironment, authFnMultiRegionPlugin } from '@authfn/multi-region';
import { authFnNativeHandoffPlugin } from '@authfn/native-handoff';
import { authFnPasswordPlugin } from '@authfn/password';
import type { AuthFnRuntimeConfig } from '../index.js';

function createConfig(database = memoryAdapter({ debug: false })): AuthFnRuntimeConfig {
  return {
    database,
    namespace: 'authfn',
    environment: authFnMultiRegionEnvironment({
      regions: [
        {
          regionId: 'us-east-1',
          authority: 'https://us.account.example.com',
          hosts: ['us.account.example.com']
        }
      ]
    }),
    plugins: [
      authFnPasswordPlugin(),
      authFnMultiRegionPlugin(),
      authFnNativeHandoffPlugin()
    ]
  };
}

type Database = AuthFnRuntimeConfig['database'];

/** A server on the memory adapter with a fresh native handoff code. */
async function startNativeHandoff(operations: object, overrides: (memory: Database) => Partial<Database>) {
  const memory: Database = memoryAdapter({ debug: false });
  const events: Array<{ type: string; outcome?: string }> = [];
  const auth = createTestServer({
    ...createConfig({
      ...memory,
      capabilities: { ...memory.capabilities, operations: { ...memory.capabilities.operations, ...operations } },
      ...overrides(memory)
    } as never),
    observability: { events: { emit: async (event: never) => { events.push(event); } } } as never
  });
  const post = (path: string, body: object, token?: string) => auth.router.handle(
    new Request(`https://us.account.example.com/auth${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body)
    })
  );
  const signUp = await post('/sign-up/password', {
    email: 'test-handoff@example.com', password: 'Test-passphrase-123!', sessionMode: 'hybrid'
  });
  const start = await post('/handoff/native/start', {}, (await signUp.json()).data.token);
  const { code, expiresAt } = (await start.json()).data;
  return { memory, events, expiresAt, exchange: () => post('/handoff/native/exchange', { code }) };
}

describe('authfn native handoff plugin', () => {
  afterEach(() => { vi.useRealTimers(); });

  it.each([true, false])('refuses a code that expires during the lookups, returning %s', async (returning) => {
    let expireAt: string | undefined;
    const { memory, events, expiresAt, exchange } = await startNativeHandoff({ returning, batch: true }, (memory) => ({
      async findOne(params) {
        // The user is looked up last before the write.
        if (params.model === 'users' && expireAt) vi.setSystemTime(new Date(expireAt));
        return memory.findOne(params);
      }
    }));
    vi.useFakeTimers({ toFake: ['Date'] });
    expireAt = expiresAt;

    const refused = await exchange();
    expect(refused.status).toBe(400);
    expect((await refused.json()).error.message).toBe('Handoff code has expired');
    expect(events).toContainEqual(expect.objectContaining({ type: 'authfn.handoff.failed', outcome: 'expired' }));
    expect(await memory.findMany({ model: 'native_handoff_codes', where: [], namespace: 'authfn' }))
      .toEqual([expect.objectContaining({ consumedAt: null })]);
  });

  // Each adapter offers the other write as well, with an answer that cannot be
  // used: update() reads the written row back with the guard of the write and
  // misses it, and updateMany() writes but counts NaN.
  it.each([
    { returning: false, batch: true, write: 'updateMany', status: 200 },
    { returning: false, batch: undefined, write: 'updateMany', status: 200 },
    { returning: false, batch: false, write: 'update', status: 200 },
    { returning: undefined, batch: true, write: 'update', status: 200 },
    { returning: undefined, batch: undefined, write: 'update', status: 200 },
    { returning: true, batch: true, write: 'update', status: 200 },
    { returning: false, batch: true, write: 'update', status: 409 }
  ] as const)('exchanges a code once: $write works, returning $returning, batch $batch', async ({ returning, batch, write, status }) => {
    const isCode = (params: { model: string }) => params.model === 'native_handoff_codes';
    const { exchange } = await startNativeHandoff({ returning, batch }, (memory) => ({
      async update(params) {
        const row = await memory.update(params);
        if (isCode(params) && write !== 'update') throw new NotFoundError(params.model, params.where);
        return row as never;
      },
      async updateMany(params) {
        const count = await memory.updateMany(params);
        return isCode(params) && write !== 'updateMany' ? Number.NaN : count;
      }
    }));

    const first = await exchange();
    const body = await first.json();
    expect(first.status, JSON.stringify(body.error)).toBe(status);
    if (status === 200) expect(body.data.token).toMatch(/^st_/);
    expect((await exchange()).status).toBe(409);
  });

  it('can create native handoff codes from bearer web sessions for embedded WebViews', async () => {
    const auth = createTestServer(createConfig());
    const dispatch = async (
      path: string,
      init: {
        method?: string;
        body?: Record<string, unknown>;
        bearerToken?: string;
      } = {}
    ) => {
      const headers = new Headers();
      if (init.body !== undefined) {
        headers.set('content-type', 'application/json');
      }
      if (init.bearerToken) {
        headers.set('authorization', `Bearer ${init.bearerToken}`);
      }
      return auth.router.handle(
        new Request(`https://us.account.example.com/auth${path}`, {
          method: init.method,
          headers,
          body: init.body !== undefined ? JSON.stringify(init.body) : undefined
        })
      );
    };

    const signUp = await dispatch('/sign-up/password', {
      method: 'POST',
      body: {
        email: 'embed@example.com',
        password: 'Sup3rSecurePassphrase!',
        sessionMode: 'hybrid'
      }
    });
    expect(signUp.status).toBe(200);
    const signUpBody = await signUp.json();
    expect(signUpBody.data.token).toMatch(/^st_/);

    const nativeStart = await dispatch('/handoff/native/start', {
      method: 'POST',
      bearerToken: signUpBody.data.token
    });
    expect(nativeStart.status).toBe(200);
    const nativeStartBody = await nativeStart.json();
    expect(nativeStartBody.data.code).toMatch(/^hf_/);
  });

  it('guards handoff code consumption with consumedAt for single-use exchanges', async () => {
    const database = memoryAdapter({ debug: false });
    const handoffUpdates: unknown[] = [];
    const auth = createTestServer(createConfig({
      ...database,
      async update(params) {
        if (params.model === 'native_handoff_codes') {
          handoffUpdates.push(params);
        }
        return database.update(params);
      }
    }));
    const dispatch = async (
      path: string,
      init: {
        method?: string;
        body?: Record<string, unknown>;
        bearerToken?: string;
      } = {}
    ) => {
      const headers = new Headers();
      if (init.body !== undefined) {
        headers.set('content-type', 'application/json');
      }
      if (init.bearerToken) {
        headers.set('authorization', `Bearer ${init.bearerToken}`);
      }
      return auth.router.handle(
        new Request(`https://us.account.example.com/auth${path}`, {
          method: init.method,
          headers,
          body: init.body !== undefined ? JSON.stringify(init.body) : undefined
        })
      );
    };

    const signUp = await dispatch('/sign-up/password', {
      method: 'POST',
      body: {
        email: 'single-use@example.com',
        password: 'Sup3rSecurePassphrase!',
        sessionMode: 'hybrid'
      }
    });
    const signUpBody = await signUp.json();
    const start = await dispatch('/handoff/native/start', {
      method: 'POST',
      bearerToken: signUpBody.data.token
    });
    const startBody = await start.json();
    const exchange = await dispatch('/handoff/native/exchange', {
      method: 'POST',
      body: {
        code: startBody.data.code
      }
    });

    expect(exchange.status).toBe(200);
    expect(handoffUpdates).toContainEqual(expect.objectContaining({
      model: 'native_handoff_codes',
      where: expect.arrayContaining([
        expect.objectContaining({ field: 'consumedAt', operator: 'eq', value: null })
      ])
    }));
  });

  it('exchanges web cookie sessions to native bearer sessions and back to web cookies', async () => {
    const auth = createTestServer(createConfig());
    const cookieJar = createCookieJar();

    const dispatch = async (
      path: string,
      init: {
        method?: string;
        body?: Record<string, unknown>;
        headers?: HeadersInit;
        bearerToken?: string;
      } = {}
    ) => {
      const headers = new Headers(init.headers);
      if (init.body !== undefined) {
        headers.set('content-type', 'application/json');
      }
      const cookieHeader = cookieJar.header();
      if (cookieHeader) {
        headers.set('cookie', cookieHeader);
      }
      if (init.bearerToken) {
        headers.set('authorization', `Bearer ${init.bearerToken}`);
      }

      const response = await auth.router.handle(
        new Request(`https://us.account.example.com/auth${path}`, {
          method: init.method,
          headers,
          body: init.body !== undefined ? JSON.stringify(init.body) : undefined
        })
      );
      cookieJar.applySetCookies(response.headers.getSetCookie());
      return response;
    };

    const signUp = await dispatch('/sign-up/password', {
      method: 'POST',
      body: {
        email: 'ada@example.com',
        password: 'Sup3rSecurePassphrase!'
      }
    });
    expect(signUp.status).toBe(200);

    const nativeStart = await dispatch('/handoff/native/start', {
      method: 'POST',
      headers: {
        'x-authfn-csrf': cookieJar.csrf()
      }
    });
    expect(nativeStart.status).toBe(200);
    const nativeStartBody = await nativeStart.json();
    const nativeCode = nativeStartBody.data.code;

    const nativeExchange = await dispatch('/handoff/native/exchange', {
      method: 'POST',
      body: {
        code: nativeCode,
        device: {
          platform: 'ios'
        }
      }
    });
    expect(nativeExchange.status).toBe(200);
    const nativeExchangeBody = await nativeExchange.json();
    expect(nativeExchangeBody.data.token).toMatch(/^st_/);
    expect(nativeExchangeBody.data.session.regionId).toBe('us-east-1');

    const replay = await dispatch('/handoff/native/exchange', {
      method: 'POST',
      body: {
        code: nativeCode
      }
    });
    expect(replay.status).toBe(409);

    const webStart = await dispatch('/handoff/web/start', {
      method: 'POST',
      bearerToken: nativeExchangeBody.data.token,
      body: {
        returnTo: '/app'
      }
    });
    expect(webStart.status).toBe(200);
    const webStartBody = await webStart.json();
    expect(webStartBody.data.consumeUrl).toContain('/auth/handoff/web/consume?code=');

    const consumeResponse = await auth.router.handle(new Request(webStartBody.data.consumeUrl));
    expect(consumeResponse.status).toBe(302);
    expect(consumeResponse.headers.get('location')).toBe('/app');
    expect(consumeResponse.headers.getSetCookie().some((cookie) => cookie.includes('.session='))).toBe(true);
  });
});
