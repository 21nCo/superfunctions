import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  authenticateApiKey,
  authenticateRootApiKey,
  createApiKey,
  findApiKeyById,
  issueRootApiKey,
  revokeApiKeyById,
  setApiKeyEnabled,
  updateApiKey,
  verifyApiKey,
  type ApiKeyAdmission
} from '../core/api-keys.js';
import { hashSecret } from '../core/sessions.js';
import type { AuthFnRuntimeConfig } from '../index.js';
import { aroundNextWrite, createDatabase, NOW, postApiKeyVerification, setup } from './api-key-helpers.js';
import { createTestServer } from './test-server.js';

const OPERATOR = { operator: true } as const;
const LATER = new Date(NOW.getTime() + 86_400_000);
const at = (milliseconds: number) => new Date(NOW.getTime() + milliseconds);

/** A key and a root key, both unused, and every way to use one of them, each at a given time. */
async function start(kind: 'memory' | 'sqlite', apiKeyVerificationCache: boolean) {
  const context = await setup({ database: createDatabase(kind) });
  const config: AuthFnRuntimeConfig = { ...context.config, apiKeyVerificationCache };
  const { ada, events } = context;
  const { keyId, secret } = await createApiKey(config, {
    userId: ada.id, externalIdentity: 'org_one', name: 'test-key', scopes: ['docs:read'], expiresAt: LATER
  }, { now: () => NOW });
  const root = await issueRootApiKey(config, OPERATOR, { name: 'test-root', rootScope: { type: 'installation' } }, { now: () => NOW });
  const principal = { keyId: root.keyId, rootScope: { type: 'installation' as const } };
  const use = {
    /** A request made with the key. */
    request: async (now: Date, using = config) => Boolean(await authenticateApiKey(using, secret, { now: () => now })),
    /** A check for the holder of a root key. */
    verify: async (now: Date, using = config) => (await verifyApiKey(using, principal, secret, { now: () => now })).code === 'allowed',
    /** The root key's own check. */
    root: async (now: Date, using = config) => Boolean(await authenticateRootApiKey(using, root.secret, { now: () => now }))
  };
  const idOf = (way: Way) => way === 'root' ? root.keyId : keyId;
  const read = async (way: Way = 'request') => (await findApiKeyById(config, idOf(way)))!;
  const change = (model: 'users' | 'api_keys', id: string, data: Record<string, unknown>) =>
    config.database.update({ model, where: [{ field: 'id', operator: 'eq', value: id }], data, namespace: 'authfn' });
  const code = async (now: Date, using = config) => (await verifyApiKey(using, principal, secret, { now: () => now })).code;
  events.length = 0;
  return { ...context, config, keyId, secret, root, use, idOf, read, change, code, writes: vi.spyOn(config.database, 'update') };
}
afterEach(() => { vi.useRealTimers(); });

/** The row without `updatedAt`, which a check without the cache stores even when it leaves the rest alone. */
const withoutUpdatedAt = (row: unknown) => ({ ...(row as object), updatedAt: undefined });

type Way = 'request' | 'verify' | 'root';
const WAYS: Way[] = ['request', 'verify', 'root'];

/** The config of a server whose usage writes fail while `failing.on` is set. */
function withFailingWrites(config: AuthFnRuntimeConfig, hidden: string) {
  const failing = { on: true };
  const database = new Proxy(config.database, {
    get: (target, property) => property !== 'update' ? Reflect.get(target, property) : async (params: never) => {
      if (failing.on) throw Object.assign(new Error(`test-failure ${hidden}`), { code: 'ER_TEST' });
      return target.update(params);
    }
  });
  return { failing, using: { ...config, database } };
}

describe.each([
  ['memory', false], ['memory', true], ['sqlite', false], ['sqlite', true]
] as const)('lastUsedAt on %s with the verification cache %s', (kind, cache) => {
  let context: Awaited<ReturnType<typeof start>>;
  beforeEach(async () => { context = await start(kind, cache); });

  it.each(WAYS)('is written once per interval with the cache and per check without it: %s', async (way) => {
    const { use, read, writes } = context;
    for (const elapsed of [0, 1, 30_000, 59_999]) expect(await use[way](at(elapsed))).toBe(true);
    expect(writes).toHaveBeenCalledTimes(cache ? 1 : 4);
    expect(await read(way)).toMatchObject(cache ? { lastUsedAt: at(0), updatedAt: at(0) } : { lastUsedAt: at(59_999), updatedAt: at(59_999) });
    writes.mockClear();
    for (const elapsed of [120_000, 120_001]) expect(await use[way](at(elapsed))).toBe(true);
    expect(writes).toHaveBeenCalledTimes(cache ? 1 : 2);
    expect((await read(way)).lastUsedAt).toEqual(at(cache ? 120_000 : 120_001));
  });

  it('counts a request and a verification of the same key together', async () => {
    const { use, writes } = context;
    for (const way of ['request', 'verify', 'request', 'verify'] as const) expect(await use[way](at(1_000))).toBe(true);
    expect(writes).toHaveBeenCalledTimes(cache ? 1 : 4);
  });

  it.each([
    ['disabled', () => setApiKeyEnabled(context.config, OPERATOR, context.keyId, false)],
    ['expired', () => updateApiKey(context.config, OPERATOR, context.keyId, { expiresAt: at(500) })],
    ['revoked', () => revokeApiKeyById(context.config, context.keyId)],
    ['disabled', () => context.change('users', context.ada.id, { metadata: { disabled: true } })],
    ['disabled', () => context.change('api_keys', context.keyId, { userId: 'test-deleted-user' })]
  ] as const)('is not written for a key that is %s (case %#)', async (code, refuse) => {
    const { config, secret, read, writes } = context;
    await refuse();
    const before = await read();
    writes.mockClear();
    expect(await context.code(at(1_000))).toBe(code);
    const request = authenticateApiKey(config, secret, { now: () => at(1_000) });
    await (code === 'revoked' ? expect(request).rejects.toMatchObject({ code: 'AUTHFN_API_KEY_REVOKED' }) : expect(request).resolves.toBeNull());
    expect(writes).not.toHaveBeenCalled();
    expect(await read()).toEqual(before);
  });

  it('is not written for a value that is no key, or that the admission step refuses', async () => {
    const { config, code, read, writes } = context;
    expect(await authenticateApiKey(config, 'ak_test-unknown-key')).toBeNull();
    for (const refusal of ['rate_limited', 'usage_exceeded'] as const) {
      const apiKeyAdmission: ApiKeyAdmission = () => ({ code: refusal });
      expect(await code(at(1_000), { ...config, apiKeyAdmission })).toBe(refusal);
    }
    expect(writes).not.toHaveBeenCalled();
    expect((await read()).lastUsedAt).toBeNull();
  });

  it.each([
    ['disabled', () => setApiKeyEnabled(context.config, OPERATOR, context.keyId, false)],
    ['expired', () => updateApiKey(context.config, OPERATOR, context.keyId, { expiresAt: at(1_000) })],
    ['revoked', () => revokeApiKeyById(context.config, context.keyId)],
    ['invalid', () => context.change('api_keys', context.keyId, { userId: context.bob.id })]
  ] as const)('is not written for a key that becomes %s between its read and the write', async (code, change) => {
    let changed: unknown;
    const racing = aroundNextWrite(context, 'before', async () => {
      await change();
      changed = await context.read();
    });
    expect(await context.code(at(1_000), { ...racing, apiKeyVerificationCache: cache })).toBe(code);
    expect(changed).toMatchObject({ lastUsedAt: null });
    expect(withoutUpdatedAt(await context.read())).toEqual(withoutUpdatedAt(changed));
  });

  it('answers expired for a key that expires while its deleted owner is looked up', async () => {
    const { config, keyId, change } = context;
    await change('api_keys', keyId, { userId: 'test-deleted-user', expiresAt: at(1_000) });
    let now = at(999);
    const database = new Proxy(config.database, {
      get: (target, property) => property !== 'findOne' ? Reflect.get(target, property) : async (params: { model: string }) => {
        if (params.model === 'users') now = at(1_000);
        return target.findOne(params as never);
      }
    });
    const principal = { keyId: 'test-root', rootScope: { type: 'installation' as const } };
    expect(await verifyApiKey({ ...config, database }, principal, context.secret, { now: () => now })).toMatchObject({ code: 'expired' });
  });

  it.each(WAYS)('keeps the later time when two servers write out of order: %s', async (way) => {
    const { use, read } = context;
    await use[way](at(0));
    let later: unknown;
    // Both read the time of the first use; this one is overtaken before its write.
    const slow = aroundNextWrite(context, 'before', async () => {
      expect(await use[way](at(200_000))).toBe(true);
      later = await read(way);
    });
    expect(await use[way](at(150_000), { ...slow, apiKeyVerificationCache: cache })).toBe(true);
    expect(later).toMatchObject({ lastUsedAt: at(200_000) });
    expect(withoutUpdatedAt(await read(way))).toEqual(withoutUpdatedAt(later));
    // A clock slightly behind reads a time ahead of its own.
    expect(await use[way](at(199_000))).toBe(true);
    expect(withoutUpdatedAt(await read(way))).toEqual(withoutUpdatedAt(later));
    expect(await use[way](at(270_000))).toBe(true);
    expect((await read(way)).lastUsedAt).toEqual(at(270_000));
  });

  it('does not take a use that a slow write finds a whole interval later for a wrong time', async () => {
    const { use, read } = context;
    await use.request(at(0));
    const slow = aroundNextWrite(context, 'before', () => use.request(at(200_000)));
    expect(await use.request(at(100_000), { ...slow, apiKeyVerificationCache: cache })).toBe(true);
    expect((await read()).lastUsedAt).toEqual(at(200_000));
  });

  it('replaces a time an interval or more ahead of the clock, and keeps one closer than that', async () => {
    const { use, read, change, keyId } = context;
    await change('api_keys', keyId, { lastUsedAt: at(59_999) });
    expect(await use.request(at(0))).toBe(true);
    expect((await read()).lastUsedAt).toEqual(at(59_999));
    for (const ahead of [60_000, 86_400_000]) {
      await change('api_keys', keyId, { lastUsedAt: at(ahead) });
      expect(await use.request(at(0))).toBe(true);
      expect((await read()).lastUsedAt).toEqual(at(0));
    }
  });

  it.each(WAYS)('is written by the next accepted check after a failed write: %s', async (way) => {
    const { config, events, secret, use, idOf, read } = context;
    const { failing, using } = withFailingWrites(config, hashSecret(secret));
    const signals = () => events.filter(({ type }) => type === 'authfn.api_key.last_used_failed');
    if (cache) {
      expect(await use[way](at(1_000), using)).toBe(true);
      expect(signals()).toEqual([expect.objectContaining({
        outcome: 'failure', metadata: { keyId: idOf(way), errorType: 'Error', errorCode: 'ER_TEST' }
      })]);
      expect(JSON.stringify(events)).not.toContain(hashSecret(secret));
    } else {
      await expect(use[way](at(1_000), using)).rejects.toMatchObject({ code: 'AUTHFN_INTERNAL_ERROR' });
      expect(events).toEqual([]);
    }
    expect((await read(way)).lastUsedAt).toBeNull();
    failing.on = false;
    events.length = 0;
    expect(await use[way](at(2_000), using)).toBe(true);
    expect((await read(way)).lastUsedAt).toEqual(at(2_000));
    expect(signals()).toEqual([]);
  });

  it('does not let a failed write hide a revocation', async () => {
    const { config, keyId, code } = context;
    const { using } = withFailingWrites(config, 'test');
    const { update } = using.database;
    const database = new Proxy(using.database, {
      get: (target, property) => property !== 'update' ? Reflect.get(target, property) : async (params: never) => {
        await revokeApiKeyById(config, keyId);
        return update(params);
      }
    });
    const checked = code(at(1_000), { ...using, database });
    await (cache ? expect(checked).resolves.toBe('revoked') : expect(checked).rejects.toMatchObject({ code: 'AUTHFN_INTERNAL_ERROR' }));
  });
});

describe.each(['memory', 'sqlite'] as const)('without the verification cache on %s', (kind) => {
  it.each([
    ['a second', 2_000, 2], ['longer than the interval', 120_000, 2], ['shortly, by a clock slightly behind,', 0, 1]
  ] as const)('refuses a key revoked %s after its last use although key reads are old', async (_when, elapsed, updates) => {
    const { config, secret, keyId, use, read, code, writes } = await start(kind, false);
    await use.request(at(1_000));
    const old = await read();
    await revokeApiKeyById(config, keyId, { now: () => at(1_500) });
    const revoked = await read();
    // As a lagging replica or a query cache answers.
    const database = new Proxy(config.database, {
      get: (target, property) => property !== 'findOne' ? Reflect.get(target, property)
        : async (params: { model: string }) => params.model === 'api_keys' ? old : target.findOne(params as never)
    });
    writes.mockClear();
    await expect(authenticateApiKey({ ...config, database }, secret, { now: () => at(elapsed) }))
      .rejects.toMatchObject({ code: 'AUTHFN_API_KEY_REVOKED' });
    // A write that matches no row is followed by one that stores only `updatedAt` and returns the row.
    expect(writes).toHaveBeenCalledTimes(updates);
    expect(await code(at(elapsed), { ...config, database })).toBe('revoked');
    expect(withoutUpdatedAt(await read())).toEqual(withoutUpdatedAt(revoked));
  });
});

it.each([
  ['a time slightly ahead', 1_000, false],
  ['a use that overtakes it', null, true]
] as const)('needs no right to update other columns than the two times, also for %s', async (_when, lastUsedAt, overtaken) => {
  const { config, keyId, use, read, change } = await start('sqlite', false);
  if (lastUsedAt !== null) await change('api_keys', keyId, { lastUsedAt: at(lastUsedAt) });
  let pending = overtaken;
  // As a PostgreSQL role with column grants answers.
  const database = new Proxy(config.database, {
    get: (target, property) => property !== 'update' ? Reflect.get(target, property) : async (params: { data: object }) => {
      if (Object.keys(params.data).some((column) => !['lastUsedAt', 'updatedAt'].includes(column))) throw new Error('test-permission-denied');
      if (pending) {
        pending = false;
        await use.request(at(1_000));
      }
      return target.update(params as never);
    }
  });
  expect(await use.request(at(0), { ...config, database })).toBe(true);
  expect((await read()).lastUsedAt).toEqual(at(1_000));
});

it('reports a failed write for the request it belongs to', async () => {
  const { config, secret, root, events, idOf } = await start('memory', true);
  const { using } = withFailingWrites(config, 'test');
  // The provider reads the real clock, and the key expires.
  vi.useFakeTimers({ toFake: ['Date'], now: at(1_000) });
  await postApiKeyVerification(using, { authorization: `Bearer ${root.secret}` }, JSON.stringify({ secret }));
  await createTestServer(using).provider.authenticate(new Request('https://account.example.com/demo', {
    headers: { authorization: `Bearer ${secret}`, 'x-request-id': 'test-other-request' }
  }));
  expect(events.filter(({ type }) => type === 'authfn.api_key.last_used_failed')).toMatchObject([
    { requestId: 'test-request', metadata: { keyId: idOf('root') } },
    { requestId: 'test-request', metadata: { keyId: idOf('verify') } },
    { requestId: 'test-other-request', metadata: { keyId: idOf('request') } }
  ]);
});

it.each([[false, 6], [true, 2]] as const)('counts the root key too on POST /auth/api-keys/verify with the cache %s', async (cache, expected) => {
  const { config, clock, secret, root, writes, read } = await start('memory', cache);
  for (const elapsed of [1_000, 2_000, 3_000]) {
    clock.value = at(elapsed).getTime();
    expect(await postApiKeyVerification(config, { authorization: `Bearer ${root.secret}` }, JSON.stringify({ secret })))
      .toMatchObject({ status: 200, body: { data: { code: 'allowed' } } });
  }
  expect(writes).toHaveBeenCalledTimes(expected);
  for (const way of ['root', 'verify'] as const) expect((await read(way)).lastUsedAt).toEqual(at(cache ? 1_000 : 3_000));
});
