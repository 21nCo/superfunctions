import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRateLimiter } from '@superfunctions/middleware/rate-limit';
import type { SqlAtomicKVStore } from '../../../../packages/db/src/adapters/sql-kv/index.js';
import { createApiKeyRateLimitAdmission } from '../core/api-key-limit-admission.js';
import {
  AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS,
  getApiKeyRateLimitStatus,
  issueRootApiKey,
  verifyApiKey,
  type ApiKeyAdmission,
  type ApiKeyAdmissionResult,
  type ApiKeyRateLimitAccess,
  type RootApiKeyScope
} from '../core/api-keys.js';
import type { AuthFnRuntimeConfig } from '../index.js';
import { NOW, postApiKeyVerification, signInToApiKeys } from './api-key-helpers.js';
import { LIMITS, now, OPERATOR, sqlStore, start } from './api-key-limit-helpers.js';
import { createTestServer } from './test-server.js';

const at = (seconds: number) => new Date(NOW.getTime() + seconds * 1_000).toISOString();
const wait = (seconds: number) => vi.setSystemTime(at(seconds));
const down = async (): Promise<never> => { throw new Error('test-private-detail'); };
const failure = (message: string) => ({ code: 'AUTHFN_INTERNAL_ERROR', status: 500, message });
const UNREADABLE = failure('The API key rate limit status could not be read');

/** The limiter keeps the clock it finds, so the clock is set before it is made. */
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: NOW }); });
afterEach(() => { vi.useRealTimers(); });

/** One customer key with its answers and its status, both in full. */
async function startKey(...options: Parameters<typeof start>) {
  const context = await start(...options);
  const { keyId, secret } = await context.issue();
  return {
    ...context,
    keyId,
    secret,
    ask: (config = context.config) => verifyApiKey(config, context.root, secret, { now }),
    status: (config = context.config) => getApiKeyRateLimitStatus(config, OPERATOR, keyId)
  };
}

describe('a refusal', () => {
  it('says when to retry at the start, middle and end of a window, and an admitted answer does not', async () => {
    const { ask, keyId } = await startKey();
    wait(5);
    for (let index = 0; index < 2; index += 1) {
      expect(Object.keys(await ask()).sort()).toEqual(['code', 'key', 'scopes']);
    }
    const refusal = (retryAfterSeconds: number) => ({
      code: 'rate_limited',
      key: expect.objectContaining({ keyId }),
      retryAfterSeconds,
      rateLimit: { limit: 2, windowSeconds: 60, remaining: 0, resetAt: at(65) }
    });
    for (const [second, retry] of [[5, 60], [5.001, 60], [35, 30], [63.999, 2], [64, 1], [64.999, 1]] as const) {
      wait(second);
      expect(await ask()).toEqual(refusal(retry));
    }
    wait(65);
    expect((await ask()).code).toBe('allowed');
  });

  it('follows an edited limit', async () => {
    const { ask, codes, limit, keyId, secret } = await startKey();
    await codes(secret, 2);
    wait(10);
    await limit(keyId, 1, 300);
    expect(await ask()).toMatchObject({ retryAfterSeconds: 290, rateLimit: { limit: 1, windowSeconds: 300, remaining: 0, resetAt: at(300) } });
    await limit(keyId, 2, 20);
    expect(await ask()).toMatchObject({ retryAfterSeconds: 10, rateLimit: { limit: 2, windowSeconds: 20, remaining: 0, resetAt: at(20) } });
  });

  it('never asks for more than one window when another server has a clock ahead', async () => {
    const { ask, codes, secret } = await startKey();
    wait(500);
    await codes(secret, 2);
    wait(0);
    expect(await ask()).toMatchObject({ code: 'rate_limited', retryAfterSeconds: 60 });
  });

  it('says what is left for a request that costs more, and no time when it can never fit', async () => {
    const cost = vi.fn(() => 3);
    const { ask, limit, keyId } = await startKey(false, { cost });
    await limit(keyId, 5);
    expect((await ask()).code).toBe('allowed');
    expect(await ask()).toMatchObject({ retryAfterSeconds: 60, rateLimit: { remaining: 2, resetAt: at(60) } });
    cost.mockReturnValue(6);
    const refused = await ask();
    expect(refused).toMatchObject({ code: 'rate_limited', rateLimit: { remaining: 2 } });
    expect(refused).not.toHaveProperty('retryAfterSeconds');
    wait(60);
    expect(await ask()).toMatchObject({ code: 'rate_limited', rateLimit: { remaining: 5, resetAt: null } });
  });

  it('carries the same through the verify route, with status 200 and no Retry-After', async () => {
    const { config, codes, rootSecret, secret } = await startKey(true);
    await codes(secret, 2);
    const answer = await postApiKeyVerification(config, { authorization: `Bearer ${rootSecret}` }, JSON.stringify({ secret }));
    expect(answer.status).toBe(200);
    expect(answer.headers.get('retry-after')).toBeNull();
    expect(answer.body.data).toMatchObject({ code: 'rate_limited', retryAfterSeconds: 60, rateLimit: { remaining: 0, resetAt: at(60) } });
  });

  const good = { limit: 2, windowSeconds: 60, remaining: 0, resetAt: at(60) };
  it.each<[string, unknown, object]>([
    ['nothing more', {}, {}],
    ['both', { retryAfterSeconds: 7, rateLimit: good }, { retryAfterSeconds: 7, rateLimit: good }],
    ['other fields', { note: 'test-private-detail', rateLimit: { ...good, note: 'test-private-detail' } }, { rateLimit: good }],
    ['no whole second', { retryAfterSeconds: 0.5, rateLimit: good }, { rateLimit: good }],
    ['no time to wait', { retryAfterSeconds: 0 }, {}],
    ['a text', { retryAfterSeconds: '7', rateLimit: 'test-private-detail' }, {}],
    ['a wait longer than the window', { retryAfterSeconds: 61, rateLimit: good }, { rateLimit: good }],
    ['a wait longer than the window of a malformed status', { retryAfterSeconds: 61, rateLimit: { ...good, resetAt: 'soon' } }, {}],
    ['a day that does not exist', { rateLimit: { ...good, resetAt: '2026-02-30T00:00:00.000Z' } }, {}],
    ['more left than the limit', { retryAfterSeconds: 7, rateLimit: { ...good, remaining: 3 } }, { retryAfterSeconds: 7 }],
    ['an end that is no time', { rateLimit: { ...good, resetAt: 'test-private-detail' } }, {}],
    ['a field that throws', { get rateLimit() { throw new Error('test-private-detail'); } }, {}]
  ])('of a step of the host stays a refusal with %s', async (_name, details, expected) => {
    const { config, ask } = await startKey();
    const answer = (code: string) => Object.defineProperties({ code }, Object.getOwnPropertyDescriptors(details)) as ApiKeyAdmissionResult;
    const through = (code: string) => ask({ ...config, apiKeyAdmission: () => answer(code) });
    const key = expect.any(Object);
    expect(await through('rate_limited')).toEqual({ code: 'rate_limited', key, ...expected });
    expect(await through('usage_exceeded')).toEqual({ code: 'usage_exceeded', key });
    expect(Object.keys(await through('admitted')).sort()).toEqual(['code', 'key', 'scopes']);
  });
});

describe('the status', () => {
  // The status asks for 1, discards the write and gives the 1 back, so it relies on this.
  it('rests on a limiter that reports what is left after the charge', async () => {
    const limiter = createRateLimiter({ windowMs: 60_000, maxRequests: 0, strict: true, atomicStore: sqlStore() });
    const check = async (limit: number, windowSeconds = 60) => {
      const { allowed, remaining, resetAt } = await limiter.check({ key: 'test-key', limit, windowSeconds });
      return [allowed, remaining, resetAt];
    };
    expect(await check(2)).toEqual([true, 1, at(60)]);
    wait(10);
    expect(await check(2)).toEqual([true, 0, at(60)]);
    expect(await check(2)).toEqual([false, 0, at(60)]);
    expect(await check(4, 90)).toEqual([true, 1, at(90)]);
    expect(await check(1, 90)).toEqual([false, 0, at(90)]);
    wait(90);
    expect(await check(4, 90)).toEqual([true, 3, at(180)]);
  });

  it('is what the next check would get: unused, part used, used up, edited and after the window', async () => {
    const { ask, status, limit, keyId } = await startKey();
    const window = { limit: 2, windowSeconds: 60 };
    expect(await status()).toEqual({ ...window, remaining: 2, resetAt: null });
    wait(10);
    // Reading it started no window.
    expect((await ask()).code).toBe('allowed');
    expect(await status()).toEqual({ ...window, remaining: 1, resetAt: at(70) });
    wait(20);
    expect((await ask()).code).toBe('allowed');
    expect(await status()).toEqual({ ...window, remaining: 0, resetAt: at(70) });
    expect(await ask()).toMatchObject({ code: 'rate_limited', rateLimit: await status() });

    await limit(keyId, 5, 90);
    expect(await status()).toEqual({ limit: 5, windowSeconds: 90, remaining: 3, resetAt: at(100) });
    await limit(keyId, 1, 90);
    expect(await status()).toEqual({ limit: 1, windowSeconds: 90, remaining: 0, resetAt: at(100) });
    expect(await ask()).toMatchObject({ code: 'rate_limited', rateLimit: await status() });
    wait(99.999);
    expect(await status()).toMatchObject({ remaining: 0 });
    wait(100);
    expect(await status()).toEqual({ limit: 1, windowSeconds: 90, remaining: 1, resetAt: null });
    expect((await ask()).code).toBe('allowed');
  });

  it.each([1, 2, 3, 7])('counts down with a limit of %i as the checks do', async (value) => {
    const { ask, status, limit, keyId } = await startKey();
    await limit(keyId, value);
    for (let left = value; left > 0; left -= 1) {
      expect(await status()).toMatchObject({ remaining: left });
      expect((await ask()).code).toBe('allowed');
    }
    expect(await status()).toMatchObject({ remaining: 0 });
    expect((await ask()).code).toBe('rate_limited');
  });

  it('changes nothing when read 100 times', async () => {
    const { codes, status, secret } = await startKey();
    for (const [left, code] of [[2, 'allowed'], [1, 'allowed'], [0, 'rate_limited']] as const) {
      const seen = await Promise.all(Array.from({ length: 100 }, () => status()));
      expect(seen.every((entry) => entry?.remaining === left)).toBe(true);
      expect(await codes(secret, 1)).toEqual([code]);
    }
  });

  it('calls nothing but get on the store', async () => {
    const store = sqlStore();
    const { config, status, codes, secret } = await startKey(false, { atomicStore: store });
    const calls: string[] = [];
    const watched = new Proxy(store, {
      get: (target, name) => name === 'get' ? target.get : () => { calls.push(String(name)); throw new Error('Not a read'); }
    });
    const reader: AuthFnRuntimeConfig = { ...config, apiKeyAdmission: createApiKeyRateLimitAdmission(config, { atomicStore: watched }) };
    for (const left of [2, 1, 0]) {
      expect(await status(reader)).toMatchObject({ remaining: left });
      await codes(secret, 1);
    }
    wait(60);
    expect(await status(reader)).toMatchObject({ remaining: 2, resetAt: null });
    expect(calls).toEqual([]);
  });

  it('is of one key alone, and of the counts that every server shares', async () => {
    const { ada, bob, codes, issue, secret, server, status, config } = await startKey();
    await codes(secret, 2);
    expect(await status(server())).toMatchObject({ remaining: 0 });
    for (const other of [await issue(), await issue(ada.id, 'org_one'), await issue(bob.id), await issue(null)]) {
      expect(await getApiKeyRateLimitStatus(config, OPERATOR, other.keyId)).toMatchObject({ remaining: 2, resetAt: null });
    }
  });
});

describe('who may read it', () => {
  async function access() {
    const context = await start();
    const { ada, bob, config, issue, codes } = context;
    const key = await issue(ada.id, 'org_one');
    await codes(key.secret, 1);
    const root = async (rootScope: RootApiKeyScope) => {
      const { keyId, secret } = await issueRootApiKey(config, OPERATOR, { name: 'test-root', rootScope }, { now });
      return { secret, keyId, access: { keyId, rootScope } satisfies ApiKeyRateLimitAccess };
    };
    const tenant = (userId: string, externalIdentity: string) => root({ type: 'tenant', userId, externalIdentity });
    return {
      ...context, key,
      covering: await tenant(ada.id, 'org_one'),
      foreign: [await tenant(ada.id, 'org_two'), await tenant(bob.id, 'org_one')]
    };
  }
  const STATUS = { limit: 2, windowSeconds: 60, remaining: 1, resetAt: at(60) };

  it('answers the owner, an operator and a root key in its scope, and refuses all others like an unknown key', async () => {
    const { ada, bob, config, covering, foreign, key } = await access();
    const read = (who: ApiKeyRateLimitAccess, keyId = key.keyId) => getApiKeyRateLimitStatus(config, who, keyId);
    for (const who of [{ userId: ada.id }, OPERATOR, covering.access]) expect(await read(who)).toEqual(STATUS);

    const get = vi.spyOn(config.apiKeyAdmission!, 'readStatus');
    const refused = async (who: ApiKeyRateLimitAccess, keyId: string) => {
      const { code, status, message, details } = await read(who, keyId).catch((error: any) => error);
      return { code, status, message, details: { ...details, keyId: 'test-id' } };
    };
    const unknown = await refused({ userId: ada.id }, 'key_test-missing');
    expect(unknown).toMatchObject({ code: 'AUTHFN_NOT_FOUND', status: 404 });
    for (const who of [{ userId: bob.id }, ...foreign.map((root) => root.access)]) {
      expect(await refused(who, key.keyId)).toEqual(unknown);
    }
    // For its own holder a root key looks missing as well.
    expect(await refused(covering.access, covering.keyId)).toEqual(unknown);
    expect(get).not.toHaveBeenCalled();
    await expect(read(OPERATOR, covering.keyId)).rejects.toMatchObject({ code: 'AUTHFN_VALIDATION_ERROR' });
  });

  it('answers the same over HTTP', async () => {
    const { ada, bob, config, covering, foreign, key } = await access();
    const server = createTestServer(config);
    const managed = async (keyId: string, headers: Record<string, string>) => {
      const response = await server.router.handle(new Request(
        `https://account.example.com/auth/api-keys/managed/${keyId}/rate-limit/status`, { headers: { 'x-request-id': 'test-request', ...headers } }
      ));
      return { status: response.status, cache: response.headers.get('cache-control'), body: await response.json() as any };
    };
    const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` });
    const answer = await managed(key.keyId, bearer(covering.secret));
    expect(answer).toMatchObject({ status: 200, cache: 'no-store', body: { data: { rateLimit: STATUS } } });
    const missing = await managed('key_test-missing', bearer(covering.secret));
    expect(missing.status).toBe(404);
    for (const { secret } of foreign) {
      const refused = await managed(key.keyId, bearer(secret));
      expect(JSON.stringify(refused).replaceAll(key.keyId, 'key_test-missing')).toBe(JSON.stringify(missing));
    }
    for (const headers of [{}, bearer(key.secret)] as Array<Record<string, string>>) {
      expect((await managed(key.keyId, headers)).status).toBe(401);
    }

    const path = `/${key.keyId}/rate-limit/status`;
    const [asAda, asBob] = [await signInToApiKeys(config, ada), await signInToApiKeys(config, bob)];
    expect((await asAda(path)).body.data).toEqual({ rateLimit: STATUS });
    expect((await asBob(path)).status).toBe(404);
    expect((await asAda(path, { headers: { cookie: '' } })).status).toBe(401);
  });
});

describe('without an answer', () => {
  it.each<[string, (store: SqlAtomicKVStore) => Partial<SqlAtomicKVStore>]>([
    ['the store fails', () => ({ get: down })],
    ['the store answers nothing', () => ({ get: async () => undefined as never })],
    ['the count is not usable', () => ({ get: async () => '{"count":"many"}' })],
    ['the count is no JSON', () => ({ get: async () => 'test-private-detail' })]
  ])('fails when %s', async (_name, change) => {
    const store = sqlStore();
    const { status } = await startKey(false, { atomicStore: { ...store, ...change(store) } });
    const error = await status().catch((reason: unknown) => reason);
    expect(error).toMatchObject({ ...UNREADABLE, cause: { message: 'RATE_LIMIT_STORE_FAILED' } });
    expect(String((error as Error).stack)).not.toContain('test-private-detail');
  });

  it('fails when the limit cannot be read', async () => {
    const { config, status } = await startKey();
    const broken = { ...config, database: { ...config.database, findOne: down } } as AuthFnRuntimeConfig;
    await expect(status(broken)).rejects.toMatchObject(failure('The API key could not be read'));
    const step = createApiKeyRateLimitAdmission(broken, { atomicStore: sqlStore() });
    await expect(status({ ...config, apiKeyAdmission: step })).rejects.toMatchObject(UNREADABLE);
  });

  it('passes on only the four fields of a step of the host, and fails for anything else', async () => {
    const { config, status } = await startKey();
    const good = { limit: 2, windowSeconds: 60, remaining: 1, resetAt: at(60) };
    const through = (answer: unknown) => status({
      ...config, apiKeyAdmission: Object.assign(() => ({ code: 'admitted' as const }), { readStatus: async () => answer as typeof good })
    });
    expect(await through({ ...good, note: 'test-private-detail' })).toEqual(good);
    for (const answer of [undefined, null, {}, 'test-private-detail', { ...good, remaining: -1 }, { ...good, resetAt: undefined }]) {
      await expect(through(answer)).rejects.toMatchObject(UNREADABLE);
    }
  });

  it.each([{ userId: 'user_test-other' }, { externalIdentity: 'org_other' }])(
    'tells nothing of a key that gets %o between the access check and the read of its limit', async (moved) => {
      const { ada, ask, config, keyId } = await startKey();
      const findOne = config.database.findOne.bind(config.database);
      let reads = 0;
      const database = { ...config.database, findOne: async (query: { select?: string[] }) => {
        const row = await findOne<object>(query as never);
        if (!query.select?.includes('rateLimit')) return row;
        reads += 1;
        return reads === 1 ? row : { ...row, ...moved, rateLimit: 77, rateLimitWindowSeconds: 77 };
      } } as AuthFnRuntimeConfig['database'];
      const changed = { ...config, database };
      changed.apiKeyAdmission = createApiKeyRateLimitAdmission(changed, { atomicStore: sqlStore() });
      await expect(getApiKeyRateLimitStatus(changed, { userId: ada.id }, keyId)).rejects.toMatchObject(UNREADABLE);
      // A check reads the limit once, so this is its moved row.
      await expect(ask(changed)).rejects.toMatchObject(failure('The API key could not be admitted'));
    }
  );

  it('gives up on a store that never answers, and holds up no check meanwhile', async () => {
    const store = sqlStore();
    const { ask, status } = await startKey(false, { atomicStore: store });
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: NOW });
    const read = vi.spyOn(store, 'get').mockImplementationOnce(() => new Promise(() => undefined));
    const stuck = status().catch((error: unknown) => error);
    await vi.waitFor(() => expect(read).toHaveBeenCalled(), { interval: 1 });
    expect((await ask()).code).toBe('allowed');
    await vi.advanceTimersByTimeAsync(AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS);
    expect(await stuck).toMatchObject(UNREADABLE);
  });

  it('is a configuration error when limits are set but no step counts them, after the access check', async () => {
    const { bob, config, keyId, status } = await startKey();
    const own: ApiKeyAdmission = (check) => config.apiKeyAdmission!(check);
    for (const apiKeyAdmission of [undefined, own]) {
      const server = { ...config, apiKeyAdmission };
      await expect(status(server)).rejects.toMatchObject({ code: 'AUTHFN_CONFIG_INVALID', details: { option: 'apiKeyAdmission' } });
      await expect(getApiKeyRateLimitStatus(server, { userId: bob.id }, keyId)).rejects.toMatchObject({ code: 'AUTHFN_NOT_FOUND' });
    }
    const combined = Object.assign(own, { readStatus: config.apiKeyAdmission!.readStatus });
    expect(await status({ ...config, apiKeyAdmission: combined })).toMatchObject({ limit: LIMITS.default!.limit, remaining: 2 });
  });

  it('is null without per-key limits', async () => {
    const { config, status } = await startKey();
    expect(await status({ ...config, apiKeyRateLimit: undefined })).toBeNull();
  });
});
