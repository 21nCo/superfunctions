import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryAtomicKVStore } from '@superfunctions/db/adapters/memory';
import { createSqlAtomicKVStore, SQL_ATOMIC_KV_DDL, type SqlAtomicKVStore } from '../../../../packages/db/src/adapters/sql-kv/index.js';
import { createApiKeyRateLimitAdmission, type ApiKeyRateLimitAdmissionOptions } from '../core/api-key-limit-admission.js';
import {
  AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS,
  authenticateRootApiKey,
  createApiKey,
  findApiKeyById,
  issueRootApiKey,
  rotateApiKey,
  setApiKeyRateLimit,
  verifyApiKey,
  type ApiKeyAdmission,
  type ApiKeyRateLimitConfig
} from '../core/api-keys.js';
import type { AuthFnRuntimeConfig } from '../index.js';
import { createDatabase, NOW, postApiKeyVerification, setup } from './api-key-helpers.js';

const OPERATOR = { operator: true } as const;
const LIMITS: ApiKeyRateLimitConfig = { maxLimit: 100, minWindowSeconds: 1, default: { limit: 2, windowSeconds: 60 } };
const SERVICE_ERROR = { code: 'AUTHFN_INTERNAL_ERROR', status: 500, message: 'The API key could not be admitted' };
const now = () => NOW;

const open: Database.Database[] = [];
afterEach(() => {
  vi.useRealTimers();
  open.splice(0).forEach((sqlite) => sqlite.close());
});

/** The store a host shares between its servers, on SQLite. */
function sqlStore(): SqlAtomicKVStore {
  const sqlite = new Database(':memory:');
  open.push(sqlite);
  sqlite.exec(SQL_ATOMIC_KV_DDL.sqlite);
  return createSqlAtomicKVStore({
    dialect: 'sqlite',
    query: async (sql, params) => {
      const statement = sqlite.prepare<unknown[], { value?: string | null; updated?: '0' | '1' }>(sql);
      const bindings = Object.fromEntries(params.map((value, index) => [index + 1, value]));
      if (statement.reader) return statement.all(bindings);
      statement.run(bindings);
      return [];
    }
  });
}

/** Customer keys, an installation root key that covers them all, and servers that share one store. */
async function start(cache = false, options: Partial<ApiKeyRateLimitAdmissionOptions> = {}, limits = LIMITS) {
  const context = await setup({ database: createDatabase('sqlite') });
  const atomicStore = options.atomicStore ?? sqlStore();
  const base: AuthFnRuntimeConfig = { ...context.config, apiKeyVerificationCache: cache, apiKeyRateLimit: limits };
  const server = (changes: Partial<AuthFnRuntimeConfig> = {}): AuthFnRuntimeConfig => {
    const config = { ...base, ...changes };
    return { ...config, apiKeyAdmission: createApiKeyRateLimitAdmission(config, { ...options, atomicStore }) };
  };
  const config = server();
  const issue = (userId: string | null = context.ada.id, externalIdentity?: string) =>
    createApiKey(config, { userId, externalIdentity, name: 'test-key', scopes: ['docs:read'] }, { now });
  const { secret: rootSecret } = await issueRootApiKey(config, OPERATOR, { name: 'test-root', rootScope: { type: 'installation' } }, { now });
  const root = (await authenticateRootApiKey(config, rootSecret, { now }))!;
  const verify = async (secret: string, through = config) => (await verifyApiKey(through, root, secret, { now })).code;
  const codes = async (secret: string, count: number) => {
    const seen: string[] = [];
    for (let index = 0; index < count; index += 1) seen.push(await verify(secret));
    return seen;
  };
  const limit = (keyId: string, value: number, windowSeconds = 60) =>
    setApiKeyRateLimit(config, OPERATOR, keyId, { limit: value, windowSeconds });
  return { ...context, atomicStore, server, config, issue, root, rootSecret, verify, codes, limit };
}

describe.each([false, true])('per-key admission with the verification cache %s', (cache) => {
  let context: Awaited<ReturnType<typeof start>>;
  beforeEach(async () => { context = await start(cache); });

  it('counts two keys of one owner apart and writes nothing for a refused request', async () => {
    const { config, issue, codes, verify } = context;
    const [first, second] = [await issue(), await issue()];
    expect(await codes(first.secret, 2)).toEqual(['allowed', 'allowed']);
    const used = await findApiKeyById(config, first.keyId);
    const writes = vi.spyOn(config.database, 'update');
    expect(await codes(first.secret, 3)).toEqual(['rate_limited', 'rate_limited', 'rate_limited']);
    expect(writes).not.toHaveBeenCalled();
    expect(await findApiKeyById(config, first.keyId)).toEqual(used);
    expect(await codes(second.secret, 3)).toEqual(['allowed', 'allowed', 'rate_limited']);
    expect(await verify(first.secret)).toBe('rate_limited');
  });

  it('applies an edited limit to the next request, tightened and loosened, also after many refusals', async () => {
    const { issue, codes, verify, limit } = context;
    const { keyId, secret } = await issue();
    await limit(keyId, 4);
    expect(await codes(secret, 2)).toEqual(['allowed', 'allowed']);
    await limit(keyId, 2);
    expect(new Set(await codes(secret, 10))).toEqual(new Set(['rate_limited']));
    await limit(keyId, 3);
    expect(await codes(secret, 2)).toEqual(['allowed', 'rate_limited']);
    // Another window goes on with the same count.
    await limit(keyId, 3, 90);
    expect(await verify(secret)).toBe('rate_limited');
    await limit(keyId, 5, 90);
    expect(await codes(secret, 3)).toEqual(['allowed', 'allowed', 'rate_limited']);
  });

  it('answers rate_limited through the verify route', async () => {
    const { config, issue, rootSecret } = context;
    const { keyId, secret } = await issue();
    const post = async () => {
      const { status, body } = await postApiKeyVerification(config, { authorization: `Bearer ${rootSecret}` }, JSON.stringify({ secret }));
      return [status, body.data ?? body];
    };
    for (const code of ['allowed', 'allowed', 'rate_limited']) {
      expect(await post()).toEqual([200, expect.objectContaining({ code, key: expect.objectContaining({ keyId }) })]);
    }
  });
});

describe('buckets', () => {
  it('starts a new count for a rotated key and when the window ends', async () => {
    // Before the limiter is made, which keeps the clock it finds.
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    const { config, issue, codes, verify } = await start();
    const { keyId, secret } = await issue();
    expect(await codes(secret, 3)).toEqual(['allowed', 'allowed', 'rate_limited']);
    const next = await rotateApiKey(config, OPERATOR, keyId, {}, { now });
    expect(await verify(next.secret)).toBe('allowed');
    vi.setSystemTime(NOW.getTime() + 59_999);
    expect(await verify(secret)).toBe('rate_limited');
    vi.setSystemTime(NOW.getTime() + 60_000);
    expect(await verify(secret)).toBe('allowed');
  });

  it.each([1, 2])('keeps the count of a window that is made longer, at cost %i, after the shorter one ended', async (cost) => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    // This store lets entries expire by the same clock.
    const store = Object.assign(createMemoryAtomicKVStore(), { incrIfAtMost: undefined as never }) as SqlAtomicKVStore;
    if (cost > 1) store.incrIfAtMost = async () => { throw new Error('Not used with these windows'); };
    const { issue, codes, limit, verify } = await start(false, { atomicStore: store, cost: () => cost });
    const { keyId, secret } = await issue();
    await limit(keyId, 2 * cost, 60);
    expect(await codes(secret, 2)).toEqual(['allowed', 'allowed']);
    await limit(keyId, 2 * cost, 3_600);
    for (const seconds of [61, 3_599]) {
      vi.setSystemTime(NOW.getTime() + seconds * 1_000);
      expect(await verify(secret)).toBe('rate_limited');
    }
    vi.setSystemTime(NOW.getTime() + 3_600_000);
    expect(await verify(secret)).toBe('allowed');
  });

  it('keeps owners, tenants and installations with the same key ID apart, and no root key', async () => {
    const { config, atomicStore, issue, server } = await start();
    const { keyId } = await issue();
    const root: Parameters<ApiKeyAdmission>[0]['root'] = { keyId: 'key_test-root', rootScope: { type: 'installation' } };
    const ask = (admission: ApiKeyAdmission, userId: string | null, externalIdentity: string | null, asking = root) =>
      admission({ key: { keyId, userId, externalIdentity, expiresAt: null }, root: asking });
    const owners: Array<[string | null, string | null]> = [
      ['user_a', 'org_one'], ['user_a', 'org_two'], ['user_b', 'org_one'], ['user_a', null], [null, 'user_a'], [null, null],
      ['null', null], ['user_a","org_one', null], ['USER_A', 'org_one'], ['user_a', 'org one \u00e9 \u{1f511}'], ['user_a', 'x'.repeat(255)]
    ];
    const admission = config.apiKeyAdmission!;
    for (const owner of owners) {
      expect(await ask(admission, ...owner)).toEqual({ code: 'admitted' });
      expect(await ask(admission, ...owner, { ...root, keyId: 'key_test-other-root' })).toEqual({ code: 'admitted' });
    }
    for (const owner of owners) expect(await ask(admission, ...owner)).toEqual({ code: 'rate_limited' });

    // The same database row read by an installation of another name on the same store.
    const row = await findApiKeyById(config, keyId);
    const other = { ...server().database, findOne: async () => row } as AuthFnRuntimeConfig['database'];
    const elsewhere = createApiKeyRateLimitAdmission({ ...config, database: other, namespace: 'test-other' }, { atomicStore: atomicStore as SqlAtomicKVStore });
    expect(await ask(elsewhere, 'user_a', 'org_one')).toEqual({ code: 'admitted' });
  });

  it('never admits more than the limit through several servers at once', async () => {
    const { issue, limit, server, verify } = await start();
    const { keyId, secret } = await issue();
    await limit(keyId, 10);
    const servers = [server(), server(), server()];
    const seen = await Promise.all(Array.from({ length: 30 }, (_, index) =>
      verify(secret, servers[index % 3]).catch((error: { code: string }) => error.code)));
    expect(seen.filter((code) => code === 'allowed')).toHaveLength(10);
    expect(new Set(seen)).not.toContain('invalid');
  });
});

describe('cost', () => {
  it('takes the cost the server chose, told only the key and the root key', async () => {
    const cost = vi.fn(async ({ key }: Parameters<ApiKeyAdmission>[0]) => key.externalIdentity === 'org_heavy' ? 4 : 1);
    const { ada, issue, codes, root } = await start(false, { cost }, { ...LIMITS, default: { limit: 9, windowSeconds: 60 } });
    const heavy = await issue(ada.id, 'org_heavy');
    expect(await codes(heavy.secret, 3)).toEqual(['allowed', 'allowed', 'rate_limited']);
    expect(new Set(await codes((await issue()).secret, 9))).toEqual(new Set(['allowed']));
    expect(cost.mock.calls[0]).toEqual([{
      key: { keyId: heavy.keyId, userId: ada.id, externalIdentity: 'org_heavy', expiresAt: null },
      root: { keyId: root.keyId, rootScope: { type: 'installation' } }
    }]);
  });

  it.each([0, -1, 1.5, NaN, Infinity, 1_000_001, '2', null, undefined])('fails the check for a cost of %s', async (cost) => {
    const { atomicStore, issue, verify } = await start(false, { cost: () => cost as number });
    const charge = vi.spyOn(atomicStore, 'compareAndSet');
    await expect(verify((await issue()).secret)).rejects.toMatchObject(SERVICE_ERROR);
    expect(charge).not.toHaveBeenCalled();
  });
});

describe('failures', () => {
  const failing = (changes: Partial<SqlAtomicKVStore>) => ({ atomicStore: { ...sqlStore(), ...changes } });
  const down = async (): Promise<never> => { throw new Error('test-private-detail'); };

  it.each([
    ['the store cannot be read', () => failing({ get: down }), 'RATE_LIMIT_STORE_FAILED'],
    ['the store cannot be written', () => failing({ compareAndSet: down }), 'RATE_LIMIT_STORE_FAILED'],
    ['the stored count is not usable', () => failing({ get: async () => '{"count":"many"}' }), 'RATE_LIMIT_STORE_FAILED'],
    ['other servers always win', () => failing({ compareAndSet: async () => ({ updated: false }) }), 'RATE_LIMIT_STORE_FAILED'],
    ['the store cannot charge the cost', () => ({ atomicStore: createMemoryAtomicKVStore() as SqlAtomicKVStore, cost: () => 2 }), 'RATE_LIMIT_COST_UNSUPPORTED'],
    ['the cost function throws', () => ({ cost: () => { throw new Error('test-private-detail'); } }), 'no error code']
  ])('gives a service error when %s, with the cache off and on', async (_name, options, cause) => {
    for (const cache of [false, true]) {
      const { config, issue, verify } = await start(cache, options());
      const { keyId, secret } = await issue();
      // Remembered as allowed first, so that the short path is taken with the cache on.
      expect(await verify(secret, { ...config, apiKeyAdmission: undefined })).toBe('allowed');
      const used = await findApiKeyById(config, keyId);
      const error = await verify(secret).catch((reason: unknown) => reason);
      expect(error).toMatchObject({ ...SERVICE_ERROR, retryable: true, cause: { message: cause } });
      expect(await findApiKeyById(config, keyId)).toEqual(used);
    }
  });

  it('gives a service error when the setting cannot be read or was taken away', async () => {
    const { config, issue, verify, server } = await start();
    const { secret } = await issue();
    const findOne = config.database.findOne.bind(config.database);
    const broken = server({ database: { ...config.database, findOne: ((query: { select?: string[] }) =>
      query.select?.includes('rateLimit') ? down() : findOne(query as never)) as typeof findOne } });
    await expect(verify(secret, broken)).rejects.toMatchObject(SERVICE_ERROR);

    const changed = { ...config };
    changed.apiKeyAdmission = createApiKeyRateLimitAdmission(changed, { atomicStore: sqlStore() });
    changed.apiKeyRateLimit = undefined;
    await expect(verify(secret, changed)).rejects.toMatchObject(SERVICE_ERROR);
  });

  it('gives up on a store that never answers', async () => {
    const store = sqlStore();
    const { issue, verify } = await start(false, { atomicStore: store });
    const { secret } = await issue();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const read = vi.spyOn(store, 'get').mockImplementationOnce(() => new Promise(() => undefined));
    const stuck = verify(secret).catch((error: unknown) => error);
    await vi.waitFor(() => expect(read).toHaveBeenCalled(), { interval: 1 });
    await vi.advanceTimersByTimeAsync(AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS);
    expect(await stuck).toMatchObject(SERVICE_ERROR);
  });

  it('does not hold up a key behind a request that never ends, without a timer of that request', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: NOW });
    const store = sqlStore();
    const { issue, verify } = await start(false, { atomicStore: store });
    const { secret } = await issue();
    const read = vi.spyOn(store, 'get').mockImplementationOnce(() => new Promise(() => undefined));
    void verify(secret).catch(() => undefined);
    await vi.waitFor(() => expect(read).toHaveBeenCalled(), { interval: 1 });
    // Only the clock moves: no timer fires.
    vi.setSystemTime(Date.now() + AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS);
    expect(await verify(secret)).toBe('allowed');
    expect(await verify(secret)).toBe('allowed');
    expect(await verify(secret)).toBe('rate_limited');
  });

  it('does not count a check that has already failed, also after its window was made longer', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: NOW });
    const store = sqlStore();
    const { issue, codes, limit, verify } = await start(false, { atomicStore: store });
    const { keyId, secret } = await issue();
    await limit(keyId, 2, 10);
    expect(await codes(secret, 2)).toEqual(['allowed', 'allowed']);
    vi.setSystemTime(NOW.getTime() + 11_000);
    let release!: () => void;
    const stalled = new Promise<void>((resolve) => { release = resolve; });
    const get = store.get;
    const [read, write] = [vi.spyOn(store, 'get'), vi.spyOn(store, 'compareAndSet')];
    read.mockImplementationOnce(async (key) => { await stalled; return get(key); });
    const late = verify(secret).catch((error: unknown) => error);
    await vi.waitFor(() => expect(read).toHaveBeenCalled(), { interval: 1 });
    await vi.advanceTimersByTimeAsync(AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS);
    expect(await late).toMatchObject(SERVICE_ERROR);
    await limit(keyId, 2, 60);
    expect(await verify(secret)).toBe('rate_limited');
    write.mockClear();
    release();
    await vi.advanceTimersByTimeAsync(10);
    expect(write).not.toHaveBeenCalled();
    expect(await verify(secret)).toBe('rate_limited');
  });

  it.each([
    ['no apiKeyRateLimit', undefined, () => ({ atomicStore: sqlStore() })],
    ['malformed bounds', { maxLimit: 0, minWindowSeconds: 1 }, () => ({ atomicStore: sqlStore() })],
    ['no store', LIMITS, () => ({})],
    ['a store without compareAndSet', LIMITS, () => ({ atomicStore: { ...sqlStore(), compareAndSet: undefined } })],
    ['a cost that is no function', LIMITS, () => ({ atomicStore: sqlStore(), cost: 2 })]
  ])('is not created with %s', async (_name, apiKeyRateLimit, options) => {
    const { config } = await setup();
    expect(() => createApiKeyRateLimitAdmission({ ...config, apiKeyRateLimit }, options() as unknown as ApiKeyRateLimitAdmissionOptions))
      .toThrow(expect.objectContaining({ code: 'AUTHFN_CONFIG_INVALID' }));
  });
});
