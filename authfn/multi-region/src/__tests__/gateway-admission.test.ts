import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthFnConfigError, AuthFnError, AuthFnRateLimitedError, type AuthFnRuntimeConfig } from 'authfn';
import { createApiKeyRateLimitAdmission } from 'authfn/core/api-key-limit-admission';
import {
  createApiKey,
  issueRootApiKey,
  revokeApiKeyById,
  setApiKeyEnabled,
  type ApiKeyAdmission,
  type ApiKeyAdmissionResult
} from 'authfn/core/api-keys';
import { createUser } from 'authfn/core/users';
import { createMemoryAtomicKVStore } from '../../../../packages/db/src/adapters/memory/stores.js';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import {
  AUTHFN_GATEWAY_KEY_ADMISSION_TIMEOUT_MS,
  createAuthFnCanonicalGateway,
  createAuthFnGatewayKeyAdmission,
  createInMemoryAuthFnPlacementDirectory,
  type AuthFnGatewayAdmission,
  type AuthFnGatewayKeyAdmissionOptions
} from '../index.js';

type RateLimitStore = Parameters<typeof createApiKeyRateLimitAdmission>[1]['atomicStore'];

const AUTHORITY = 'https://account.example.com';
const NOW = new Date('2026-12-01T00:00:00.000Z');
const OPERATOR = { operator: true } as const;
const UNAUTHENTICATED = { code: 'AUTHFN_UNAUTHENTICATED', message: 'Authentication required', retryable: false };
const UNVERIFIED = { code: 'AUTHFN_INTERNAL_ERROR', message: 'The API key could not be verified', retryable: true };

const PUBLIC_ANSWER = { 'cache-control': 'public, max-age=60', 'cdn-cache-control': 'max-age=60' };

let servers: Server[];
let received: { backend: string; url: string; headers: IncomingHttpHeaders; body: string }[];
let origins: { notes: string; billing: string };
let events: { type: string; outcome?: string; metadata?: Record<string, unknown> }[];
let config: AuthFnRuntimeConfig;
let ada: string;

async function startBackend(backend: string): Promise<string> {
  const server = createServer(async (request, response) => {
    const chunks: string[] = [];
    for await (const chunk of request) chunks.push(String(chunk));
    received.push({ backend, url: request.url!, headers: request.headers, body: chunks.join('') });
    response.end(`from ${backend}`);
  });
  servers.push(server);
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeEach(async () => {
  // Only the clock: the backends need real timers.
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  [servers, received, events] = [[], [], []];
  origins = { notes: await startBackend('notes'), billing: await startBackend('billing') };
  config = {
    plugins: [],
    database: memoryAdapter({ debug: false }),
    observability: { events: { emit: async (event: (typeof events)[number]) => { events.push(event); } } } as never
  };
  ada = (await createUser(config, { primaryEmail: 'ada@example.com' })).id;
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(servers.map((server) => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  })));
});

const issue = (input: { externalIdentity?: string; expiresAt?: Date } = {}) =>
  createApiKey(config, { userId: ada, name: 'test-key', ...input });

function createGateway(changes: Partial<AuthFnRuntimeConfig> = {}, options?: AuthFnGatewayKeyAdmissionOptions, admit?: AuthFnGatewayAdmission) {
  const gateway = createAuthFnCanonicalGateway<string>({
    publicAuthority: AUTHORITY,
    placementDirectory: createInMemoryAuthFnPlacementDirectory([
      { identityKey: 'person:ada', regionId: 'us', epoch: 1, state: 'active', updatedAt: NOW.toISOString() }
    ]),
    keyring: { active: { keyId: 'routing-test', secret: 'test-routing-secret-with-enough-entropy' } },
    resolveIdentity: () => ({ identityKey: 'person:ada' }),
    selectInitialRegion: () => 'us',
    resolveCell: (regionId) => ({ regionId, audience: `cell:${regionId}`, target: regionId }),
    dispatch: async () => new Response('from cell', { headers: PUBLIC_ANSWER }),
    handleGlobal: () => new Response('from global'),
    protectedRoutes: {
      backends: { notes: { baseUrl: origins.notes }, billing: { baseUrl: origins.billing } },
      routes: [{ path: '/v1/notes/**', backend: 'notes' }, { path: '/v1/billing/*', methods: ['GET', 'POST'], backend: 'billing' }],
      admit: admit ?? createAuthFnGatewayKeyAdmission({ ...config, ...changes }, options)
    }
  });
  return (path: string, headers: HeadersInit = {}, init: RequestInit = {}) =>
    gateway.handle(new Request(`${AUTHORITY}${path}`, { ...init, headers }));
}

const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` });
const verifications = () => events.filter(({ type }) => type === 'authfn.api_key.verified');

/** The refusal's error. Nothing reached a backend, and neither the answer nor an event holds one of `secrets`. */
async function refused(response: Response, status: number, secrets: readonly string[] = []) {
  const text = await response.text();
  expect(response.status, text).toBe(status);
  expect(received).toEqual([]);
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  const seen = JSON.stringify([text, Array.from(response.headers as never), events]);
  for (const secret of secrets) expect(seen).not.toContain(secret);
  return JSON.parse(text).error;
}

/** Limits every key to 2 requests a minute, counted in `atomicStore` as in one shared database. */
function limited(atomicStore = createMemoryAtomicKVStore() as RateLimitStore): Partial<AuthFnRuntimeConfig> {
  const apiKeyRateLimit = { maxLimit: 10, minWindowSeconds: 1, default: { limit: 2, windowSeconds: 60 } };
  return { apiKeyRateLimit, apiKeyAdmission: createApiKeyRateLimitAdmission({ ...config, apiKeyRateLimit }, { atomicStore }) };
}

describe('AuthFn gateway key admission', () => {
  it('sends a verified request to the backend of its route, without the key', async () => {
    const { secret } = await issue();
    const send = createGateway();
    for (const scheme of ['Bearer', 'bearer', 'Api-Key']) {
      const response = await send('/v1/notes/1?x=1', { authorization: `${scheme} ${secret}`, cookie: 'a=1', 'x-kept': 'kept' });
      expect(await response.text()).toBe('from notes');
    }
    expect(await (await send('/v1/billing/1', bearer(secret), { method: 'POST', body: 'amount=1' })).text()).toBe('from billing');
    expect(received.map(({ backend, url, body }) => [backend, url, body])).toEqual([
      ...Array(3).fill(['notes', '/v1/notes/1?x=1', '']), ['billing', '/v1/billing/1', 'amount=1']
    ]);
    expect(received[0]!.headers).toMatchObject({ cookie: 'a=1', 'x-kept': 'kept' });
    expect(JSON.stringify([received, events])).not.toContain(secret);
  });

  it('answers a missing, malformed, unknown or root key alike, and the first two without a lookup', async () => {
    const { secret } = await issue();
    const { secret: root } = await issueRootApiKey(config, OPERATOR, { name: 'test-root', rootScope: { type: 'installation' } });
    const findOne = vi.spyOn(config.database, 'findOne');
    const send = createGateway();
    const twice = new Headers(bearer(secret));
    twice.append('authorization', `Bearer ${secret}`);
    const refusedUnread: HeadersInit[] = [
      {}, twice, { authorization: secret }, { authorization: 'Bearer ' }, { authorization: `Basic ${secret}` },
      { authorization: `Bearer ${secret} x` }, { authorization: `Bearer ${'a'.repeat(4097)}` }, { 'x-api-key': secret }
    ];
    for (const headers of refusedUnread) {
      expect(await refused(await send(`/v1/notes/1?api_key=${secret}`, headers), 401, [secret])).toEqual(UNAUTHENTICATED);
    }
    expect([findOne.mock.calls, events]).toEqual([[], []]);
    for (const wrong of ['ak_test-unknown-key', `${secret}x`, root]) {
      expect(await refused(await send('/v1/notes/1', bearer(wrong)), 401, [wrong])).toEqual(UNAUTHENTICATED);
    }
    expect(verifications().map(({ outcome }) => outcome)).toEqual(['invalid', 'invalid', 'invalid']);
  });

  it('refuses a disabled, expired or revoked key with its own code and names neither key nor owner', async () => {
    const [disabled, expired, revoked] = [await issue(), await issue({ expiresAt: new Date(NOW.getTime() + 1_000) }), await issue()];
    await setApiKeyEnabled(config, OPERATOR, disabled.keyId, false);
    await revokeApiKeyById(config, revoked.keyId);
    vi.setSystemTime(NOW.getTime() + 1_000);
    const send = createGateway();
    for (const [{ secret, keyId }, code] of [[disabled, 'DISABLED'], [expired, 'EXPIRED'], [revoked, 'REVOKED']] as const) {
      const error = await refused(await send('/v1/notes/1', bearer(secret)), 401, [secret]);
      expect(error).toMatchObject({ code: `AUTHFN_API_KEY_${code}`, retryable: false });
      expect(JSON.stringify(error)).not.toMatch(new RegExp(`${keyId}|${ada}`));
    }
  });

  it('calls a key expired, not disabled, when both are true', async () => {
    const { secret, keyId } = await issue({ expiresAt: new Date(NOW.getTime() + 1_000) });
    await setApiKeyEnabled(config, OPERATOR, keyId, false);
    vi.setSystemTime(NOW.getTime() + 1_000);
    expect(await refused(await createGateway()('/v1/notes/1', bearer(secret)), 401)).toMatchObject({ code: 'AUTHFN_API_KEY_EXPIRED' });
  });

  it('takes the key from the configured headers only, and from one of them', async () => {
    const { secret } = await issue();
    const send = createGateway({}, { headers: ['X-Api-Key', 'authorization'] });
    expect((await send('/v1/notes/1', { 'x-api-key': secret, x_api_key: secret })).status).toBe(200);
    expect((await send('/v1/notes/1', bearer(secret))).status).toBe(200);
    expect(JSON.stringify(received)).not.toContain(secret);
    received = [];
    await refused(await send('/v1/notes/1', { ...bearer(secret), 'x-api-key': secret }), 401, [secret]);

    // Not a header the gateway reads, so it is the backend's own.
    await createGateway({}, { headers: ['x-api-key'] })('/v1/notes/1', { 'x-api-key': secret, authorization: 'Basic test-backend' });
    expect(received[0]!.headers.authorization).toBe('Basic test-backend');
  });

  it('accepts only the keys of the tenant it is set up for', async () => {
    const [own, other, none] = [await issue({ externalIdentity: 'org_one' }), await issue({ externalIdentity: 'org_two' }), await issue()];
    const send = createGateway({}, { rootScope: { type: 'tenant', userId: ada, externalIdentity: 'org_one' } });
    for (const { secret } of [other, none]) {
      expect(await refused(await send('/v1/notes/1', bearer(secret)), 401)).toEqual(UNAUTHENTICATED);
    }
    expect((await send('/v1/notes/1', bearer(own.secret))).status).toBe(200);
  });

  describe.each<[string, (settings: AuthFnRuntimeConfig) => AuthFnRuntimeConfig]>([
    ['inherits', (settings) => Object.create(settings)],
    ['has getters for', (settings) => Object.create(Object.defineProperties({}, Object.fromEntries(
      (Object.keys(settings) as (keyof AuthFnRuntimeConfig)[]).map((name) => [name, { get: () => settings[name] }])
    )))]
  ])('with a config that %s its settings', (_label, shape) => {
    const start = async () => {
      const settings: AuthFnRuntimeConfig = {
        ...config, namespace: 'test-other', apiKeyVerificationCache: true,
        apiKeyRateLimit: { maxLimit: 10, minWindowSeconds: 1, default: { limit: 2, windowSeconds: 60 } }, apiKeyAdmission: undefined
      };
      const host = shape(settings);
      expect(Object.keys(host)).toEqual([]);
      const { secret } = await createApiKey(host, { userId: ada, name: 'test-key' });
      return { settings, host, secret };
    };

    it('uses its namespace, limit, step, cache and events', async () => {
      const { settings, host, secret } = await start();
      settings.apiKeyAdmission = createApiKeyRateLimitAdmission(host, { atomicStore: createMemoryAtomicKVStore() as RateLimitStore });
      const [findOne, update] = [vi.spyOn(config.database, 'findOne'), vi.spyOn(config.database, 'update')];
      const send = createGateway({}, undefined, createAuthFnGatewayKeyAdmission(host));
      expect((await send('/v1/notes/1', bearer(secret))).status).toBe(200);
      expect((await send('/v1/notes/1', bearer(secret))).status).toBe(200);
      received = [];
      expect(await refused(await send('/v1/notes/1', bearer(secret)), 429)).toMatchObject({ code: 'AUTHFN_RATE_LIMITED' });
      // The memory adapter does not separate namespaces, so this looks at what it is asked for.
      expect(new Set(findOne.mock.calls.map(([{ namespace }]) => namespace))).toEqual(new Set(['test-other']));
      expect(update).toHaveBeenCalledTimes(1);
      expect(verifications().map(({ outcome }) => outcome)).toEqual(['allowed', 'allowed', 'rate_limited']);
    });

    it('is refused at startup when nothing enforces its limits', async () => {
      const { host } = await start();
      expect(() => createAuthFnGatewayKeyAdmission(host)).toThrow(AuthFnConfigError);
    });

    it('keeps its step when the config loses it later', async () => {
      const { settings, host, secret } = await start();
      settings.apiKeyAdmission = () => ({ code: 'rate_limited' });
      const send = createGateway({}, undefined, createAuthFnGatewayKeyAdmission(host));
      settings.apiKeyAdmission = undefined;
      await refused(await send('/v1/notes/1', bearer(secret)), 429);
    });
  });

  it('takes an inherited tenant scope and refuses one whose fields are inherited', async () => {
    const [own, other] = [await issue({ externalIdentity: 'org_one' }), await issue({ externalIdentity: 'org_two' })];
    const rootScope = { type: 'tenant', userId: ada, externalIdentity: 'org_one' } as const;
    const send = createGateway({}, undefined, createAuthFnGatewayKeyAdmission(config, Object.create({ rootScope })));
    await refused(await send('/v1/notes/1', bearer(other.secret)), 401);
    expect((await send('/v1/notes/1', bearer(own.secret))).status).toBe(200);
    expect(() => createAuthFnGatewayKeyAdmission(config, { rootScope: Object.create(rootScope) })).toThrow(AuthFnConfigError);
  });

  it.each([false, true])('evaluates each protected request once and no other request (cache %s)', async (apiKeyVerificationCache) => {
    const { secret, keyId } = await issue();
    const admission = vi.fn<ApiKeyAdmission>(() => ({ code: 'admitted' }));
    const send = createGateway({ apiKeyVerificationCache, apiKeyAdmission: admission });
    const evaluations = async (path: string, init?: RequestInit) => {
      events = [];
      admission.mockClear();
      const { status } = await send(path, bearer(secret), init);
      return [status, verifications().length, admission.mock.calls.length];
    };
    for (let round = 0; round < 3; round += 1) expect(await evaluations('/v1/notes/1')).toEqual([200, 1, 1]);
    expect(verifications()).toMatchObject([{ outcome: 'allowed', metadata: { rootKeyId: 'gateway', keyId } }]);
    expect(admission.mock.calls[0]![0]).toMatchObject({ key: { keyId }, root: { keyId: 'gateway', rootScope: { type: 'installation' } } });
    // Refused by the step, by the body limit, and by the key's state.
    admission.mockReturnValue({ code: 'rate_limited' });
    expect(await evaluations('/v1/notes/1')).toEqual([429, 1, 1]);
    admission.mockReturnValue({ code: 'admitted' });
    expect(await evaluations('/v1/notes/1', { method: 'POST', body: 'x'.repeat(65_537) })).toEqual([413, 1, 1]);
    await setApiKeyEnabled(config, OPERATOR, keyId, false);
    expect(await evaluations('/v1/notes/1')).toEqual([401, 1, 0]);
    for (const [path, status] of [
      ['/v1/other', 200], ['/auth/session', 200], ['/environment', 200], ['/v1//notes/1', 400]
    ] as const) expect(await evaluations(path), path).toEqual([status, 0, 0]);
    expect(await evaluations('/v1/billing/1', { method: 'DELETE' })).toEqual([405, 0, 0]);
  });

  it('answers 429 with Retry-After at the limit, across gateways, and admits again in the next window', async () => {
    const [{ secret, keyId }, other] = [await issue(), await issue()];
    const atomicStore = createMemoryAtomicKVStore() as RateLimitStore;
    const [first, second] = [createGateway(limited(atomicStore)), createGateway(limited(atomicStore))];
    expect([(await first('/v1/notes/1', bearer(secret))).status, (await second('/v1/billing/1', bearer(secret))).status]).toEqual([200, 200]);
    received = [];
    vi.setSystemTime(NOW.getTime() + 20_000);
    for (const send of [first, second]) {
      const response = await send('/v1/notes/1', bearer(secret));
      expect(response.headers.get('retry-after')).toBe('40');
      const error = await refused(response, 429, [secret]);
      expect(error).toEqual({
        code: 'AUTHFN_RATE_LIMITED', message: expect.any(String), retryable: true,
        details: {
          retryAfterSeconds: 40,
          rateLimit: { limit: 2, windowSeconds: 60, remaining: 0, resetAt: new Date(NOW.getTime() + 60_000).toISOString() }
        }
      });
      expect(JSON.stringify(error)).not.toMatch(new RegExp(`${keyId}|${ada}`));
    }
    expect((await first('/v1/notes/1', bearer(other.secret))).status).toBe(200);
    vi.setSystemTime(NOW.getTime() + 60_000);
    expect((await second('/v1/notes/1', bearer(secret))).status).toBe(200);
  });

  it('passes on the refusals of a step of the host', async () => {
    const { secret } = await issue();
    const answer = async (result: ApiKeyAdmissionResult) => {
      const response = await createGateway({ apiKeyAdmission: () => result })('/v1/notes/1', bearer(secret));
      return [response.headers.get('retry-after'), await refused(response, 429)];
    };
    expect(await answer({ code: 'rate_limited' })).toMatchObject([null, { code: 'AUTHFN_RATE_LIMITED', details: {} }]);
    expect((await createGateway({}, undefined, () => { throw new AuthFnRateLimitedError(undefined, { retryAfterSeconds: 0 }); })('/v1/notes/1')).headers.get('retry-after')).toBe('0');
    const provider = Object.assign(new Error('slow down'), { code: 'PROVIDER_RATE_LIMITED', details: { retryAfterSeconds: 7 } });
    const limitedByProvider = await createGateway({}, undefined, () => { throw provider; })('/v1/notes/1');
    expect([limitedByProvider.status, limitedByProvider.headers.get('retry-after')]).toEqual([429, '7']);
    expect(await answer({ code: 'usage_exceeded' })).toEqual([null, {
      code: 'AUTHFN_USAGE_EXCEEDED', message: 'The usage allowed for this API key is used up', retryable: false
    }]);
  });

  describe('failures', () => {
    const broken = () => Promise.reject(new Error('internal text of 10.0.0.7'));
    it.each<[string, () => Partial<AuthFnRuntimeConfig>]>([
      ['the key cannot be read', () => ({ database: Object.assign(Object.create(config.database), { findOne: broken }) })],
      ['the limiter store fails', () => limited({ ...createMemoryAtomicKVStore(), get: broken } as never)],
      ['the step throws', () => ({ apiKeyAdmission: broken })],
      ['the step answers something else', () => ({ apiKeyAdmission: () => ({ code: 'allowed' }) as never })],
      ['the step answers nothing', () => ({ apiKeyAdmission: () => undefined as never })]
    ])('forwards nothing when %s', async (_label, changes) => {
      const { secret } = await issue();
      expect(await refused(await createGateway(changes())('/v1/notes/1', bearer(secret)), 500, [secret, '10.0.0.7'])).toEqual(UNVERIFIED);
    });

    it('forwards and counts nothing when the verification does not answer in time, also when it does later', async () => {
      const { secret } = await issue();
      let answer!: () => void;
      const answered = new Promise<void>((resolve) => { answer = resolve; });
      const findOne = vi.fn((params: never) => answered.then(() => config.database.findOne(params)));
      const { setTimeout: later } = globalThis;
      const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number) =>
        later(run, ms === AUTHFN_GATEWAY_KEY_ADMISSION_TIMEOUT_MS ? 0 : ms)) as typeof setTimeout);
      const admission = vi.fn<ApiKeyAdmission>(() => ({ code: 'admitted' }));
      const send = createGateway({ database: Object.assign(Object.create(config.database), { findOne }), apiKeyAdmission: admission });
      const response = await send('/v1/notes/1', bearer(secret)).finally(() => timer.mockRestore());
      expect(findOne).toHaveBeenCalled();
      expect(await refused(response, 500, [secret])).toEqual(UNVERIFIED);
      // Past the deadline the check would end before it reaches the step. With this little time left, the step must not start.
      const late = performance.now() + AUTHFN_GATEWAY_KEY_ADMISSION_TIMEOUT_MS - 1_000;
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => late);
      answer();
      // The key's scope, the key and its owner: the step comes next.
      await vi.waitFor(() => expect(findOne).toHaveBeenCalledTimes(3));
      await new Promise((resolve) => { later(resolve, 20); });
      clock.mockRestore();
      expect([admission.mock.calls, verifications(), received]).toEqual([[], [], []]);
    });

    it('counts nothing for a request whose time ends while the limiter reads its store', async () => {
      const { secret } = await issue();
      let elapsed = 0;
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
      const pass = (ms: number) => { elapsed += ms; vi.setSystemTime(NOW.getTime() + elapsed); };
      const store = createMemoryAtomicKVStore() as RateLimitStore;
      const write = vi.spyOn(store, 'compareAndSet');
      const get = vi.fn(async (key: string) => { pass(4_000); return store.get(key); });
      let first = true;
      const findOne = async (params: never) => {
        if (first) pass(1_000);
        first = false;
        return config.database.findOne(params);
      };
      const send = createGateway({ database: Object.assign(Object.create(config.database), { findOne }),
        ...limited({ get, compareAndSet: store.compareAndSet } as never) });
      const response = await send('/v1/notes/1', bearer(secret)).finally(() => clock.mockRestore());
      expect(await refused(response, 500, [secret])).toEqual(UNVERIFIED);
      expect([get.mock.calls.length, write.mock.calls.length]).toEqual([1, 0]);
    });

    it.each<[string, (block: (ms: number) => void) => Partial<AuthFnRuntimeConfig>]>([
      ['the lookup for 5 seconds', (block) => ({
        database: Object.assign(Object.create(config.database), {
          findOne: (params: never) => { block(5_000); return config.database.findOne(params); }
        })
      })],
      ['the step for 3 seconds', (block) => ({ apiKeyAdmission: () => { block(3_000); return { code: 'admitted' }; } })]
    ])('forwards nothing when %s blocked the process, which also stops the timers', async (_label, changes) => {
      const { secret } = await issue();
      let elapsed = 0;
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
      const send = createGateway(changes((ms) => { elapsed = ms; }));
      const response = await send('/v1/notes/1', bearer(secret)).finally(() => clock.mockRestore());
      expect(await refused(response, 500, [secret])).toEqual(UNVERIFIED);
    });

    it('does not start the limiter when its time no longer fits', async () => {
      const { secret } = await issue();
      let elapsed = 0;
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
      const admission = vi.fn<ApiKeyAdmission>(() => ({ code: 'admitted' }));
      const findOne = (params: never) => { elapsed = 2_000; return config.database.findOne(params); };
      const send = createGateway({ database: Object.assign(Object.create(config.database), { findOne }), apiKeyAdmission: admission });
      const response = await send('/v1/notes/1', bearer(secret)).finally(() => clock.mockRestore());
      expect(await refused(response, 500, [secret])).toEqual(UNVERIFIED);
      expect(admission).not.toHaveBeenCalled();
    });

    it('hides the error of a config that cannot be read', async () => {
      const host = Object.create(config, { namespace: { get: () => { throw new AuthFnRateLimitedError('internal text', { host: '10.0.0.7' }); } } });
      const send = createGateway({}, undefined, createAuthFnGatewayKeyAdmission(host));
      expect(await refused(await send('/v1/notes/1', bearer('ak_test-unknown-key')), 500, ['10.0.0.7'])).toEqual(UNVERIFIED);
    });

    it('does not read the body of a refused request', async () => {
      const pull = vi.fn((controller: ReadableStreamDefaultController) => { controller.enqueue(new Uint8Array(65_536)); });
      const cancel = vi.fn();
      const body = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
      const response = await createGateway()('/v1/notes/1', bearer('ak_test-unknown-key'), { method: 'POST', body, duplex: 'half' } as RequestInit);
      await refused(response, 401);
      expect([pull.mock.calls.length, cancel.mock.calls.length]).toEqual([0, 1]);
    });
  });

  it('reads the headers to drop and the scope once', async () => {
    const names = Object.defineProperty([''], 0, { get: vi.fn(() => 'x-other').mockReturnValueOnce('authorization') });
    await createGateway({}, undefined, () => ({ admitted: true, dropHeaders: names }))('/v1/notes/1', bearer('test-api-token'));
    expect(received[0]!.headers.authorization).toBeUndefined();

    const tenant = { type: 'tenant', userId: ada, externalIdentity: 'org_one' };
    const options = Object.defineProperty({}, 'rootScope', { enumerable: true, get: vi.fn(() => tenant).mockReturnValueOnce(undefined as never) });
    expect(() => createAuthFnGatewayKeyAdmission(config, options)).toThrow(AuthFnConfigError);
    const vanishing = { get rootScope() { delete (this as { rootScope?: unknown }).rootScope; return undefined; } };
    expect(() => createAuthFnGatewayKeyAdmission(config, vanishing)).toThrow(AuthFnConfigError);
  });

  it('keeps its own headers when a wrapper adds one to drop', async () => {
    const { secret } = await issue();
    const verify = createAuthFnGatewayKeyAdmission(config);
    const send = createGateway({}, undefined, async (input) => {
      const result = await verify(input);
      (result.dropHeaders as string[]).push('x-other');
      return result;
    });
    for (let round = 0; round < 2; round += 1) {
      expect((await send('/v1/notes/1', { ...bearer(secret), 'x-other': 'one' })).status).toBe(200);
    }
    expect(received.map(({ headers }) => headers['x-other'])).toEqual([undefined, undefined]);
  });

  it.each(['authorization', ['authorization:'], [' authorization'], [undefined], new Array(1), null])('refuses a request when the headers to drop are %j', async (dropHeaders) => {
    const send = createGateway({}, undefined, () => ({ admitted: true, dropHeaders: dropHeaders as never }));
    expect(await refused(await send('/v1/notes/1', bearer('test-api-token')), 500)).toMatchObject({ code: 'AUTHFN_INTERNAL_ERROR' });
  });

  it.each<[string, () => unknown]>([
    ['no database', () => createAuthFnGatewayKeyAdmission({} as never)],
    ['a step that is no function', () => createAuthFnGatewayKeyAdmission({ ...config, apiKeyAdmission: {} as never })],
    ['limits that nothing enforces', () => createAuthFnGatewayKeyAdmission({ ...config, ...limited(), apiKeyAdmission: undefined })],
    ...[{ headers: [] }, { headers: 'authorization' }, { headers: ['x-key', 'X-Key'] }, { headers: ['x key'] }, { headers: ['x-request-id'] }, { headers: ['X-Authfn-Caller-Key'] }, { headers: ['proxy-authorization'] }, { header: ['x-key'] },
      { rootScope: { type: 'tenant' } }, { rootScope: { type: 'installation', userId: 'one' } }, { rootScope: null }, { rootScope: undefined }
    ].map((options): [string, () => unknown] => [`the options ${inspect(options)}`, () => createAuthFnGatewayKeyAdmission(config, options as never)])
  ])('refuses %s at startup', (_label, create) => {
    expect(create).toThrow(AuthFnConfigError);
  });

  describe('with a shared cache in front', () => {
    /** Serves the notes route with these headers instead. */
    async function answerWith(headers: Record<string, string | string[]>) {
      const lines = Object.entries(headers).flatMap(([name, values]) => [values].flat().map((value) => `${name}: ${value}`));
      // Written as text, since Node refuses to send some of the values.
      const text = ['HTTP/1.1 200 OK', ...lines, 'content-length: 12', 'connection: close', '', 'private note'].join('\r\n');
      const backend = createServer((_request, response) => { response.socket!.end(text, 'latin1'); });
      servers.push(backend);
      await new Promise<void>((resolve) => { backend.listen(0, '127.0.0.1', resolve); });
      origins.notes = `http://127.0.0.1:${(backend.address() as AddressInfo).port}`;
    }

    const allOf = (headers: Headers) => Object.fromEntries(Array.from(headers as never) as [string, string][]);

    /**
     * Stores what RFC 9111 lets a shared cache store, heuristic freshness included, and answers any later request with it.
     * It drops a `Cache-Control` that is malformed or has a wrong number, as a strict cache may.
     */
    function behindCache(send: ReturnType<typeof createGateway>) {
      const stored = new Map<string, Response>();
      return async (path: string, headers: Record<string, string> = {}) => {
        const hit = stored.get(path);
        if (hit) return hit.clone();
        const response = await send(path, headers);
        const field = response.headers.get('cache-control') ?? '';
        const strict = /^[\w-]+(?:=(?:[\w-]+|"[ !#-~]*?"))?(?:, [\w-]+(?:=(?:[\w-]+|"[ !#-~]*?"))?)*$/.test(field) && !/(?:age|date|error)=(?!"?\d+"?(?:,|$))/.test(field);
        const directives = (strict ? field : '').split(',').map((one) => one.trim().toLowerCase());
        const has = (...names: string[]) => names.some((name) => directives.some((one) => one === name || one.startsWith(`${name}=`)));
        if (response.ok && !directives.includes('private') && (!has('no-store') || has('must-understand'))
          && (!('authorization' in headers) || has('public', 's-maxage', 'must-revalidate'))) stored.set(path, response.clone());
        return response;
      };
    }

    it.each([
      ['max-age=60', 'private, max-age=60'],
      ['public, max-age=60', 'private, max-age=60'],
      ['s-maxage=60', 'private'],
      [undefined, 'private'],
      ['private', 'private'],
      ['no-store', 'private, no-store'],
      ['no-store, must-understand, public', 'private, no-store, must-understand'],
      ['private="x-note, x-owner", max-age=60', 'private, max-age=60'],
      ['PUBLIC \t,S-MaxAge="60",proxy-revalidate , Must-Revalidate, no-cache="X-A, public"', 'private, must-revalidate, no-cache="X-A, public"'],
      ['public, note="a = b", Max-Age="60"', 'private, note="a = b", max-age="60"'],
      [['public', 'max-age=60'], 'private, max-age=60'],
      [['public, note="a', 'b", max-age=60'], 'private, note="a, b", max-age=60'],
      // Malformed, or a known directive with a wrong value.
      ...[
        'public, note="open, public', 'public, note="a"b', 'public,, max-age=60', 'public, max-age=60,', 'public; max-age=60', 'public max-age=60',
        'public, max-age = 60', 'public, =60', 'public, note=', 'public, note="\xe9"', 'public, note="a\\"', 'public, note="a \\" b"', '',
        'public, max-age=soon', 'public, max-age', 'public, stale-if-error=-1', 'public, must-revalidate=1', 'no-store="x-note"', ['public, note="a', 'max-age=60']
      ].map((sent): [string | string[], string] => [sent, 'private, no-store'])
    ] as [string | string[] | undefined, string][])('keeps an answer with cache-control %j for the client that sent the key', async (sent, expected) => {
      await answerWith({ expires: 'Fri, 01 Jan 2100 00:00:00 GMT', pragma: 'public', ...(sent === undefined ? {} : { 'cache-control': sent }) });
      const { secret } = await issue();
      for (const header of ['x-api-key', 'authorization']) {
        const send = behindCache(createGateway({}, { headers: [header] }));
        const answer = await send('/v1/notes/1', header === 'authorization' ? bearer(secret) : { [header]: secret });
        expect([answer.status, answer.headers.get('cache-control'), await answer.text()]).toEqual([200, expected, 'private note']);
        await refused(await send('/v1/notes/1'), 401);
      }
    });

    it('removes the headers for shared caches and keeps those for the client', async () => {
      const kept = { expires: 'Tue, 01 Dec 2026 01:00:00 GMT', etag: '"note"', vary: 'accept' };
      const names = ['CDN-Cache-Control', 'Cloudflare-CDN-Cache-Control', 'Surrogate-Control', 'Edge-Control', 'X-Accel-Expires'];
      await answerWith({ ...kept, ...Object.fromEntries(names.map((name) => [name, 'max-age=60'])) });
      const { headers } = await createGateway()('/v1/notes/1', bearer((await issue()).secret));
      expect(names.filter((name) => headers.has(name))).toEqual([]);
      expect(allOf(headers)).toMatchObject({ ...kept, 'cache-control': 'private' });
    });

    it('keeps a refusal of the host from a cache that ignores no-store', async () => {
      const { secret } = await issue();
      const check = createAuthFnGatewayKeyAdmission(config);
      const send = createGateway({}, undefined, (input) => {
        if (!input.request.headers.has('authorization')) throw new AuthFnError('AUTHFN_NOT_FOUND', 'Not found', { status: 404 });
        return check(input);
      });
      let stored: Response | undefined;
      const cached = async (headers: HeadersInit = {}) => {
        const response = stored ?? await send('/v1/notes/1', headers);
        if (!/private/.test(response.headers.get('cache-control') ?? '')) stored = response;
        return response.status;
      };
      expect([await cached(), await cached(bearer(secret))]).toEqual([404, 200]);
    });

    it('does not let the backend leave its page for an edge to assemble', async () => {
      const { secret } = await issue();
      const offers = { 'surrogate-capability': 'edge="ESI/1.0 SSI/1.0"', 'x-lscache': 'on,esi', x_litemage: 'on' };
      expect((await createGateway()('/v1/notes/1', { ...bearer(secret), ...offers, 'x-kept': 'kept' })).status).toBe(200);
      expect(received[0]!.headers['x-kept']).toBe('kept');
      expect(Object.keys(offers).filter((name) => name in received[0]!.headers)).toEqual([]);
    });

    it('leaves a public path as it is, which the cache then stores', async () => {
      const gateway = createGateway();
      const send = vi.fn(gateway);
      const cached = behindCache(send);
      for (let round = 0; round < 2; round += 1) {
        expect(allOf((await cached('/v1/other')).headers)).toMatchObject(PUBLIC_ANSWER);
      }
      expect(send).toHaveBeenCalledTimes(1);
    });

    it('sends every other refusal with private, no-store', async () => {
      const { secret } = await issue();
      origins.billing = 'http://127.0.0.1:1';
      // `fetch` refuses the control character.
      await answerWith({ 'cache-control': 'public, note="\x01"' });
      const send = createGateway();
      const answers = [
        await send('/v1//notes/1'), await send('/v1/billing/1', {}, { method: 'DELETE' }),
        await send('/v1/notes/1', bearer(secret), { method: 'POST', body: 'x'.repeat(65_537) }), await send('/v1/billing/1', bearer(secret)),
        await send('/v1/notes/1', bearer(secret))
      ];
      expect(answers.map(({ status, headers }) => [status, headers.get('cache-control')]))
        .toEqual([400, 405, 413, 502, 502].map((status) => [status, 'private, no-store']));
    });
  });
});
