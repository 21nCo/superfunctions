import { drizzle } from 'drizzle-orm/better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import { drizzleAdapter } from '@superfunctions/db/adapters/drizzle';
import { API_KEY_OWNER_CACHE_MAX_ENTRIES, ApiKeyOwnerCache, apiKeyOwnerCacheOf } from '../core/api-key-owner-cache.js';
import {
  authenticateRootApiKey,
  createApiKey,
  findApiKeyById,
  issueRootApiKey,
  revokeApiKeyById,
  rotateApiKey,
  setApiKeyEnabled,
  updateApiKey,
  verifyApiKey,
  type RootApiKeyScope
} from '../core/api-keys.js';
import { hashSecret } from '../core/sessions.js';
import type { AuthFnRuntimeConfig } from '../index.js';
import { createDatabase, NOW, openSqlite, setup, setupDefaults, type TestDatabase } from './api-key-helpers.js';
import { authFnSqliteSchema } from './sqlite/fixture.js';
import { createTestServer } from './test-server.js';

// Everything the function and the route promise holds with the cache on: their own tests run here again.
setupDefaults.apiKeyVerificationCache = true;
await import('./api-key-machine-verify.test.js');
await import('./api-key-verify-route.test.js');

const OPERATOR = { operator: true } as const;
const INSTALLATION: RootApiKeyScope = { type: 'installation' };
const LATER = new Date(NOW.getTime() + 86_400_000);
const at = (milliseconds: number) => () => new Date(NOW.getTime() + milliseconds);
const tenantOf = (userId: string | null, externalIdentity = 'org_one'): RootApiKeyScope =>
  ({ type: 'tenant', userId, externalIdentity });

const COLD = ['findOne api_keys', 'findOne api_keys', 'findOne users', 'update api_keys'];
/** A full check of a key marked as used lately reads it once more instead of writing. */
const COLD_MARKED = [...COLD.slice(0, 3), 'findOne api_keys'];
const UNKNOWN = ['findOne api_keys'];
/** Both reads start before either has answered. */
const WARM = ['findOne api_keys', 'findOne users'];

/** The database with a log of its calls. A call that starts while another runs is logged as `together`. */
function counted(database: TestDatabase) {
  const calls: string[] = [];
  let running = 0;
  let together = 0;
  const proxy = new Proxy(database, {
    get(target, property) {
      const value = Reflect.get(target, property);
      if (typeof value !== 'function' || property === 'then') return value;
      return async (params: { model?: string }) => {
        calls.push(`${String(property)} ${params?.model}`);
        together = Math.max(together, running += 1);
        try {
          return await Reflect.apply(value, target, [params]);
        } finally {
          running -= 1;
        }
      };
    }
  });
  const take = () => {
    const taken = { calls: calls.splice(0), together };
    together = 0;
    return taken;
  };
  return { proxy, take };
}

/** This instance, with its calls logged, and a second one on the same stored data. */
async function start(kind: 'memory' | 'sqlite', cache = true) {
  const context = await setup({ database: createDatabase(kind) });
  const { proxy, take } = counted(context.config.database);
  const here: AuthFnRuntimeConfig = { ...context.config, database: proxy, apiKeyVerificationCache: cache };
  const there: AuthFnRuntimeConfig = {
    ...context.config,
    database: kind === 'sqlite'
      ? drizzleAdapter({ db: drizzle(openSqlite(), { schema: authFnSqliteSchema }), dialect: 'sqlite' })
      : context.config.database
  };
  const issue = (userId: string | null, externalIdentity: string | undefined = 'org_one') => createApiKey(there, {
    userId, externalIdentity, name: 'test-key', scopes: ['docs:read'], expiresAt: LATER
  }, { now: at(0) });
  const verifierOf = async (rootScope: RootApiKeyScope) => {
    const { secret } = await issueRootApiKey(there, OPERATOR, { name: 'test-root', rootScope }, { now: at(0) });
    const root = (await authenticateRootApiKey(there, secret, { now: at(0) }))!;
    return async (candidate: string, now = at(1_000)) => {
      take();
      const result = await verifyApiKey(here, root, candidate, { now });
      return { result, ...take() };
    };
  };
  return { ...context, here, there, issue, verifierOf };
}

const where = (id: string) => [{ field: 'id', operator: 'eq' as const, value: id }];

describe.each(['memory', 'sqlite'] as const)('the verification cache on %s', (kind) => {
  let context: Awaited<ReturnType<typeof start>>;
  beforeEach(async () => { context = await start(kind); });

  it.each(['tenant', 'installation'] as const)('answers a repeated call of a %s root key from two reads made together, without a write', async (type) => {
    const { ada, there, issue, verifierOf } = context;
    const verify = await verifierOf(type === 'tenant' ? tenantOf(ada.id) : INSTALLATION);
    const { keyId, secret } = await issue(ada.id);
    const cold = await verify(secret);
    expect(cold).toMatchObject({ calls: COLD, together: 1, result: { code: 'allowed', key: { keyId }, scopes: ['docs:read'] } });
    const stored = await findApiKeyById(there, keyId);
    for (const now of [at(1_000), at(2_000), at(60_999)]) {
      expect(await verify(secret, now)).toEqual({ result: cold.result, calls: WARM, together: 2 });
    }
    expect(await findApiKeyById(there, keyId)).toEqual(stored);
  });

  it('answers a repeated call for an unowned key from one read', async () => {
    const { issue, verifierOf } = context;
    const verify = await verifierOf(INSTALLATION);
    const { secret } = await issue(null);
    const cold = await verify(secret);
    expect(await verify(secret)).toEqual({ result: cold.result, calls: ['findOne api_keys'], together: 1 });
  });

  it('does not trust the time it remembers: the stored one decides', async () => {
    const { ada, there, issue, verifierOf } = context;
    const verify = await verifierOf(tenantOf(ada.id));
    const { keyId, secret } = await issue(ada.id);
    await verify(secret);
    await there.database.update({ model: 'api_keys', where: where(keyId), data: { lastUsedAt: null }, namespace: 'authfn' });
    expect((await verify(secret)).calls).toEqual([...WARM, ...COLD]);
    expect((await findApiKeyById(there, keyId))!.lastUsedAt).toEqual(at(1_000)());
  });

  it('leaves a failed read to the full check', async () => {
    const { ada, here, there, issue, verifierOf } = context;
    const verify = await verifierOf(tenantOf(ada.id));
    const { keyId, secret } = await issue(ada.id);
    await verify(secret);
    const { findOne } = here.database;
    const fail = (model: string, times: number) => {
      here.database.findOne = (async (params: { model: string }) => {
        if (params.model === model && times-- > 0) throw new Error('test-failed-read');
        return findOne(params as never);
      }) as never;
    };
    fail('api_keys', 1);
    expect((await verify(secret)).result.code).toBe('allowed');
    fail('users', 2);
    await expect(verify(secret)).rejects.toMatchObject({ code: 'AUTHFN_INTERNAL_ERROR' });
    // A revoked key needs no owner, so its answer does not depend on that read.
    await revokeApiKeyById(there, keyId);
    fail('users', 1);
    expect((await verify(secret)).result.code).toBe('revoked');
  });

  it('marks the key as used again once the stored time is 60 seconds old', async () => {
    const { ada, there, issue, verifierOf } = context;
    const verify = await verifierOf(tenantOf(ada.id));
    const { keyId, secret } = await issue(ada.id);
    await verify(secret);
    const late = await verify(secret, at(61_000));
    expect(late.result.code).toBe('allowed');
    expect(late.calls).toEqual(COLD);
    expect(await findApiKeyById(there, keyId)).toMatchObject({ lastUsedAt: at(61_000)(), updatedAt: at(61_000)() });
    expect((await verify(secret, at(62_000))).calls).toEqual(WARM);
    // Marked by a server whose clock is far ahead.
    await there.database.update({ model: 'api_keys', where: where(keyId), data: { lastUsedAt: LATER }, namespace: 'authfn' });
    expect((await verify(secret, at(63_000))).calls).toEqual([...WARM, ...COLD]);
    expect((await verify(secret, at(64_000))).calls).toEqual(WARM);
  });

  it.each([
    ['a disable', { code: 'disabled' }, ({ there }, keyId) => setApiKeyEnabled(there, OPERATOR, keyId, false)],
    ['a revocation', { code: 'revoked' }, ({ there }, keyId) => revokeApiKeyById(there, keyId)],
    ['an expiry', { code: 'expired' }, ({ there }, keyId) => updateApiKey(there, OPERATOR, keyId, { expiresAt: at(1_000)() })],
    ['a scope change', { code: 'allowed', scopes: ['docs:write'] }, ({ there }, keyId) => updateApiKey(there, OPERATOR, keyId, { scopes: ['docs:write'] })],
    ['a deletion', { code: 'invalid' }, ({ there }, keyId) => there.database.delete({ model: 'api_keys', where: where(keyId), namespace: 'authfn' })],
    ['a disabled owner', { code: 'disabled' }, ({ there, ada }) =>
      there.database.update({ model: 'users', where: where(ada.id), data: { metadata: { disabled: true } }, namespace: 'authfn' })],
    ['a deleted owner', { code: 'disabled' }, ({ there, ada }) =>
      there.database.delete({ model: 'users', where: where(ada.id), namespace: 'authfn' })],
    ['a move to another owner', { code: 'invalid' }, ({ there, bob }, keyId) =>
      there.database.update({ model: 'api_keys', where: where(keyId), data: { userId: bob.id }, namespace: 'authfn' })]
  ] as Array<[string, object, (context: Awaited<ReturnType<typeof start>>, keyId: string) => Promise<unknown>]>)(
    'sees %s by another instance on the very next call', async (_name, expected, change) => {
      const { ada, issue, verifierOf } = context;
      const verify = await verifierOf(tenantOf(ada.id));
      const { keyId, secret } = await issue(ada.id);
      await verify(secret);
      expect((await verify(secret)).calls).toEqual(WARM);
      await change(context, keyId);
      expect((await verify(secret)).result).toMatchObject(expected);
      expect((await verify(secret)).result).toMatchObject(expected);
    }
  );

  it('refuses a key whose expiry passes while it is remembered', async () => {
    const { ada, there, issue, verifierOf } = context;
    const verify = await verifierOf(tenantOf(ada.id));
    const { keyId, secret } = await issue(ada.id);
    await updateApiKey(there, OPERATOR, keyId, { expiresAt: at(5_000)() }, { now: at(0) });
    await verify(secret);
    expect(await verify(secret, at(4_999))).toMatchObject({ calls: WARM, result: { code: 'allowed' } });
    expect((await verify(secret, at(5_000))).result.code).toBe('expired');
  });

  it('sees both keys of a rotation by another instance, and the revocation that ends it', async () => {
    const { ada, there, issue, verifierOf } = context;
    const verify = await verifierOf(tenantOf(ada.id));
    const { keyId, secret } = await issue(ada.id);
    await verify(secret);
    const next = await rotateApiKey(there, OPERATOR, keyId, {}, { now: at(1_000) });
    expect((await verify(secret)).result.code).toBe('allowed');
    expect((await verify(next.secret)).result).toMatchObject({ code: 'allowed', key: { keyId: next.keyId } });
    await revokeApiKeyById(there, keyId);
    expect((await verify(secret)).result.code).toBe('revoked');
    expect(await verify(next.secret)).toMatchObject({ calls: WARM, result: { code: 'allowed' } });
  });

  it('never uses an entry for a call with another scope', async () => {
    const { ada, bob, issue, verifierOf } = context;
    const { secret } = await issue(ada.id);
    const own = await verifierOf(tenantOf(ada.id));
    const foreign = [await verifierOf(tenantOf(ada.id, 'org_two')), await verifierOf(tenantOf(bob.id)), await verifierOf(tenantOf(null))];
    const installation = await verifierOf(INSTALLATION);
    const refuseAll = async () => {
      for (const verify of foreign) {
        const unknown = await verify('ak_test-unknown-key');
        expect(unknown).toEqual({ result: { code: 'invalid' }, calls: UNKNOWN, together: 1 });
        expect(await verify(secret)).toEqual(unknown);
      }
    };
    await own(secret);
    await refuseAll();
    // The installation covers the key, but starts without an entry of its own; so does the tenant after it.
    expect((await installation(secret)).calls).toEqual(COLD_MARKED);
    await refuseAll();
    for (const verify of [own, installation]) expect((await verify(secret)).calls).toEqual(WARM);

    const other = await issue(ada.id);
    await installation(other.secret);
    expect((await own(other.secret)).calls).toEqual(COLD_MARKED);
  });

  it('remembers only allowed keys, and holds no secret and no stored hash', async () => {
    const { ada, here, there, issue, verifierOf } = context;
    const verify = await verifierOf(INSTALLATION);
    const { entries } = apiKeyOwnerCacheOf(here.database);
    const [owned, unowned, disabled] = [await issue(ada.id), await issue(null), await issue(ada.id)];
    await setApiKeyEnabled(there, OPERATOR, disabled.keyId, false);
    for (const secret of [disabled.secret, 'ak_test-unknown-key']) await verify(secret);
    expect(entries.size).toBe(0);
    for (const { secret } of [owned, unowned]) await verify(secret);
    expect([...entries.values()]).toEqual([ada.id, null].map((userId) => ({ userId, lastUsedAt: at(1_000)() })));
    const held = JSON.stringify([...entries]);
    for (const { secret, keyId } of [owned, unowned]) {
      const hash = hashSecret(secret);
      for (const hidden of [secret, keyId, hash, Buffer.from(hash, 'hex').toString('base64')]) expect(held).not.toContain(hidden);
    }
    // A refused key is forgotten.
    await revokeApiKeyById(there, owned.keyId);
    await verify(owned.secret);
    expect([...entries.values()].map(({ userId }) => userId)).toEqual([null]);
  });

  it('changes nothing while it is off', async () => {
    const { ada, here, issue, verifierOf } = await start(kind, false);
    const verify = await verifierOf(tenantOf(ada.id));
    const { secret } = await issue(ada.id);
    for (let call = 0; call < 3; call += 1) {
      expect(await verify(secret)).toMatchObject({ calls: COLD, together: 1, result: { code: 'allowed' } });
    }
    expect((await verify('ak_test-unknown-key')).calls).toEqual(UNKNOWN);
    expect(apiKeyOwnerCacheOf(here.database).entries.size).toBe(0);
  });
});

it('is used by the HTTP route from one request to the next', async () => {
  const { config, clock, ada } = await setup();
  const { secret: root, keyId: rootKeyId } = await issueRootApiKey(config, OPERATOR, { name: 'test-root', rootScope: INSTALLATION });
  const { secret, keyId } = await createApiKey(config, { userId: ada.id, name: 'test-key' });
  const { router } = createTestServer(config);
  for (const [elapsed, marked] of [[0, 0], [59_999, 0], [60_000, 60_000]] as const) {
    clock.value = at(elapsed)().getTime();
    const response = await router.handle(new Request('https://account.example.com/auth/api-keys/verify', {
      method: 'POST', headers: { authorization: `Bearer ${root}`, 'content-type': 'application/json' }, body: JSON.stringify({ secret })
    }));
    expect(await response.json()).toMatchObject({ data: { code: 'allowed' } });
    expect((await findApiKeyById(config, rootKeyId))!.lastUsedAt).toEqual(at(marked)());
    expect((await findApiKeyById(config, keyId))!.lastUsedAt).toEqual(at(marked)());
  }
});

describe('ApiKeyOwnerCache', () => {
  it('drops the least recently used entry at its bound', () => {
    const cache = new ApiKeyOwnerCache();
    const known = { userId: null, lastUsedAt: NOW };
    for (let index = 0; index < API_KEY_OWNER_CACHE_MAX_ENTRIES; index += 1) cache.set(`entry-${index}`, known);
    cache.set('entry-0', known);
    for (const key of ['new-1', 'new-2', 'new-2']) {
      cache.set(key, known);
      expect(cache.entries.size).toBe(10_000);
    }
    expect(['entry-0', 'entry-1', 'entry-2', 'entry-3'].map((key) => cache.entries.has(key))).toEqual([true, false, false, true]);
  });

  it('keys an entry by namespace, whole scope and secret, differently in every process', () => {
    const cache = new ApiKeyOwnerCache();
    const keys = [
      cache.entryKey('authfn', INSTALLATION, 'test-hash'), cache.entryKey('other', INSTALLATION, 'test-hash'),
      cache.entryKey('authfn', INSTALLATION, 'test-hash-2'), cache.entryKey('authfn', tenantOf(null, 'a'), 'test-hash'),
      cache.entryKey('authfn', tenantOf('null', 'a'), 'test-hash'), cache.entryKey('authfn', tenantOf('a', 'null'), 'test-hash'),
      new ApiKeyOwnerCache().entryKey('authfn', INSTALLATION, 'test-hash')
    ];
    expect(new Set(keys).size).toBe(keys.length);
    expect(cache.entryKey('authfn', INSTALLATION, 'test-hash')).toBe(keys[0]);
  });
});
