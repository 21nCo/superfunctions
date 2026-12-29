import { describe, expect, it, vi } from 'vitest';
import {
  createApiKey,
  findApiKeyById,
  getApiKeyRateLimit,
  getEffectiveApiKeyRateLimit,
  issueRootApiKey,
  resolveApiKeyRateLimit,
  revokeApiKeyById,
  rotateApiKey,
  setApiKeyRateLimit,
  verifyApiKey,
  type ApiKeyRateLimit,
  type ApiKeyRateLimitConfig,
  type RootApiKeyScope
} from '../core/api-keys.js';
import { hashSecret } from '../core/sessions.js';
import type { AuthFnRuntimeConfig } from '../index.js';
import { aroundNextWrite, createDatabase, NOW, openSqlite, setup, signInToApiKeys } from './api-key-helpers.js';
import { createTestServer } from './test-server.js';

const OPERATOR = { operator: true } as const;
const BOUNDS = { maxLimit: 100, minWindowSeconds: 10 };
const HOST: ApiKeyRateLimit = { limit: 50, windowSeconds: 60 };
const OWNER: ApiKeyRateLimit = { limit: 70, windowSeconds: 30 };
const KEY: ApiKeyRateLimit = { limit: 20, windowSeconds: 20 };
const FLOOR: ApiKeyRateLimit = { limit: 100, windowSeconds: 10 };
const now = () => NOW;

/** Ada's keys in two tenants, Bob's in a tenant of the same name, and root keys for each. */
async function limitSetup(kind: 'memory' | 'sqlite', rateLimit: ApiKeyRateLimitConfig = { ...BOUNDS, default: HOST }) {
  const context = await setup({ database: createDatabase(kind) });
  const config: AuthFnRuntimeConfig = { ...context.config, apiKeyRateLimit: rateLimit };
  const { ada, bob } = context;
  const customer = (userId: string | null, externalIdentity?: string) =>
    createApiKey(config, { userId, externalIdentity, name: 'test-key', scopes: ['docs:read'] }, { now });
  const root = (rootScope: RootApiKeyScope) => issueRootApiKey(config, OPERATOR, { name: 'test-root', rootScope }, { now });
  const tenant = (userId: string, externalIdentity: string) => root({ type: 'tenant', userId, externalIdentity });
  const keys = {
    ada: await customer(ada.id, 'org_one'),
    adaOther: await customer(ada.id, 'org_two'),
    adaNoTenant: await customer(ada.id),
    bob: await customer(bob.id, 'org_one'),
    unowned: await customer(null, 'org_one')
  };
  const roots = {
    ada: await tenant(ada.id, 'org_one'),
    bob: await tenant(bob.id, 'org_one'),
    installation: await root({ type: 'installation' })
  };
  const server = createTestServer(config);
  /** Calls the root key routes as a machine does. */
  const managed = async (secret: string, keyId: string, body?: unknown, init: RequestInit = {}) => {
    const response = await server.router.handle(new Request(`https://account.example.com/auth/api-keys/managed/${keyId}/rate-limit`, {
      method: body === undefined ? 'GET' : 'PUT',
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json', 'x-request-id': 'test-request' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...init
    }));
    const text = await response.text();
    return { status: response.status, headers: response.headers, text, body: JSON.parse(text) };
  };
  const browser = await signInToApiKeys(config, ada);
  const owner = (keyId: string, body?: unknown, headers = {}) => browser(`/${keyId}/rate-limit`, {
    headers, ...(body === undefined ? {} : { method: 'PUT', body: JSON.stringify(body) })
  });
  const stored = async (keyId: string) => {
    const row = await findApiKeyById(config, keyId);
    return [row?.rateLimit ?? null, row?.rateLimitWindowSeconds ?? null];
  };
  const changes = () => context.events.filter(({ type }) => type === 'authfn.api_key.rate_limit_updated');
  return { ...context, config, keys, roots, managed, owner, stored, changes };
}

describe('resolveApiKeyRateLimit', () => {
  it.each([
    ['the key before everything', { override: KEY, ownerDefault: OWNER, hostDefault: HOST }, KEY],
    ['the owner before the host', { ownerDefault: OWNER, hostDefault: HOST }, OWNER],
    ['null levels as absent', { override: null, ownerDefault: null, hostDefault: HOST }, HOST],
    ['the bounds when nothing is set', {}, FLOOR],
    ['a looser key', { override: { limit: 101, windowSeconds: 9 }, ownerDefault: OWNER }, FLOOR],
    ['a looser owner default', { ownerDefault: { limit: 500, windowSeconds: 60 } }, { limit: 100, windowSeconds: 60 }],
    ['a looser host default', { hostDefault: { limit: 5, windowSeconds: 1 } }, { limit: 5, windowSeconds: 10 }],
    ['a stricter key as it is', { override: { limit: 1, windowSeconds: 86_400 } }, { limit: 1, windowSeconds: 86_400 }],
    ['the bounds exactly', { override: FLOOR }, FLOOR]
  ])('takes %s', (_name, levels, expected) => {
    expect(resolveApiKeyRateLimit(levels, BOUNDS)).toEqual(expected);
  });
});

describe('apiKeyRateLimit option', () => {
  it.each([
    { ...BOUNDS, maxLimit: 0 }, { ...BOUNDS, maxLimit: Infinity }, { ...BOUNDS, minWindowSeconds: 1.5 },
    { maxLimit: 100 }, null, { ...BOUNDS, default: { limit: 101, windowSeconds: 10 } },
    { ...BOUNDS, default: { limit: 1, windowSeconds: 9 } }, { ...BOUNDS, default: { limit: 1 } }, { ...BOUNDS, ownerDefault: OWNER }
  ])('refuses %j when the server is created and when a key is read', async (rateLimit) => {
    const { config, ada, issue } = await setup();
    const broken = { ...config, apiKeyRateLimit: rateLimit as never };
    expect(() => createTestServer(broken)).toThrow(expect.objectContaining({ code: 'AUTHFN_CONFIG_INVALID' }));
    if (rateLimit === null) return;
    const { keyId } = await issue(ada.id);
    await expect(getApiKeyRateLimit(broken, { userId: ada.id }, keyId)).rejects.toMatchObject({ code: 'AUTHFN_CONFIG_INVALID' });
  });

  it('is needed to set a limit; without it a key has none', async () => {
    const { config, ada, issue } = await setup();
    const { keyId } = await issue(ada.id);
    await expect(setApiKeyRateLimit(config, { userId: ada.id }, keyId, KEY)).rejects.toMatchObject({ code: 'AUTHFN_CONFIG_INVALID' });
    await expect(getApiKeyRateLimit(config, { userId: ada.id }, keyId)).resolves.toEqual({ override: null, effective: null });
  });
});

describe.each(['memory', 'sqlite'] as const)('API key rate limit settings on %s', (kind) => {
  it('asks for the owner default only for an owned key without a setting', async () => {
    const ownerDefault = vi.fn(async ({ userId }: { userId: string }) => userId === context.ada.id ? OWNER : null);
    const context = await limitSetup(kind, { ...BOUNDS, default: HOST, ownerDefault });
    const { config, keys, ada } = context;
    const effective = async (keyId: string) => (await getApiKeyRateLimit(config, OPERATOR, keyId)).effective;

    expect(await effective(keys.ada.keyId)).toEqual(OWNER);
    expect(await effective(keys.bob.keyId)).toEqual(HOST);
    expect(ownerDefault.mock.calls).toEqual([[{ userId: ada.id }], [{ userId: context.bob.id }]]);
    ownerDefault.mockClear();
    expect(await effective(keys.unowned.keyId)).toEqual(HOST);
    expect(await setApiKeyRateLimit(config, OPERATOR, keys.ada.keyId, KEY)).toEqual({ override: KEY, effective: KEY });
    expect(await effective(keys.ada.keyId)).toEqual(KEY);
    expect(ownerDefault).not.toHaveBeenCalled();
  });

  it.each([
    ['throws', () => { throw new Error('test-failure'); }],
    ['rejects', async () => { throw new Error('test-failure'); }],
    ...[{ limit: 5 }, { limit: Infinity, windowSeconds: 60 }, { limit: -1, windowSeconds: 60 }, 'unlimited', false, 0]
      .map((value) => [`returns ${JSON.stringify(value)}`, () => value] as const)
  ])('falls back to the host default, then the bounds, when the owner default %s', async (_name, ownerDefault) => {
    const { config, keys } = await limitSetup(kind);
    const read = async (rateLimit: object) =>
      (await getApiKeyRateLimit({ ...config, apiKeyRateLimit: { ...BOUNDS, ...rateLimit, ownerDefault: ownerDefault as never } }, OPERATOR, keys.ada.keyId)).effective;
    expect(await read({ default: HOST })).toEqual(HOST);
    expect(await read({})).toEqual(FLOOR);
  });

  it('applies tightened bounds to a stored setting without rewriting it', async () => {
    const { config, keys, stored } = await limitSetup(kind);
    await setApiKeyRateLimit(config, OPERATOR, keys.ada.keyId, KEY);
    const tightened = { ...config, apiKeyRateLimit: { maxLimit: 5, minWindowSeconds: 3600 } };
    await expect(getApiKeyRateLimit(tightened, OPERATOR, keys.ada.keyId))
      .resolves.toEqual({ override: KEY, effective: { limit: 5, windowSeconds: 3600 } });
    expect(await stored(keys.ada.keyId)).toEqual([20, 20]);
  });

  it('lets an owner read, set and remove the limit of their own keys only', async () => {
    const { keys, roots, owner, stored, changes, ada } = await limitSetup(kind);
    const { keyId } = keys.ada;
    expect(await owner(keyId)).toMatchObject({ status: 200, body: { data: { override: null, effective: HOST } } });
    expect(await owner(keyId, KEY)).toMatchObject({ status: 200, body: { data: { override: KEY, effective: KEY } } });
    expect(await stored(keyId)).toEqual([20, 20]);
    expect((await owner(keyId)).body.data).toEqual({ override: KEY, effective: KEY });
    expect((await owner(keyId, null)).body.data).toEqual({ override: null, effective: HOST });
    expect(await stored(keyId)).toEqual([null, null]);
    expect(changes().map(({ actorId, userId, outcome, metadata }) => ({ actorId, userId, outcome, metadata }))).toEqual([
      { actorId: ada.id, userId: ada.id, outcome: 'updated', metadata: { keyId, rateLimit: KEY, previousRateLimit: null } },
      { actorId: ada.id, userId: ada.id, outcome: 'updated', metadata: { keyId, rateLimit: null, previousRateLimit: KEY } }
    ]);

    for (const id of [keys.bob.keyId, keys.unowned.keyId, roots.bob.keyId, roots.installation.keyId, 'key_test-missing']) {
      for (const body of [undefined, KEY]) {
        const response = await owner(id, body);
        expect(response).toMatchObject({ status: 404, body: { error: { code: 'AUTHFN_NOT_FOUND', message: 'API key not found' } } });
      }
      expect(await stored(id)).toEqual([null, null]);
    }
    for (const body of [undefined, KEY]) {
      expect(await owner(roots.ada.keyId, body)).toMatchObject({ status: 400, body: { error: { code: 'AUTHFN_VALIDATION_ERROR' } } });
    }
    expect(await owner(keyId, KEY, { 'x-authfn-csrf': '' })).toMatchObject({ status: 403 });
    expect(await stored(roots.ada.keyId)).toEqual([null, null]);
    expect(await stored(keyId)).toEqual([null, null]);
    expect(changes()).toHaveLength(2);
  });

  it('lets a root key manage exactly the customer keys it covers', async () => {
    const context = await limitSetup(kind);
    const { keys, roots, managed, stored, changes, events } = context;
    const covered = {
      ada: [keys.ada.keyId],
      bob: [keys.bob.keyId],
      installation: Object.values(keys).map(({ keyId }) => keyId)
    };
    const everyKey = [...Object.values(keys), ...Object.values(roots)].map(({ keyId }) => keyId);
    const visible: string[] = [];
    for (const name of ['ada', 'bob', 'installation'] as const) {
      const root = roots[name];
      const missing = await managed(root.secret, 'key_test-missing', KEY);
      expect(missing).toMatchObject({ status: 404, body: { error: { code: 'AUTHFN_NOT_FOUND' } } });
      for (const keyId of everyKey) {
        const before = await findApiKeyById(context.config, keyId);
        const responses = [await managed(root.secret, keyId, KEY), await managed(root.secret, keyId)];
        visible.push(...responses.map(({ text }) => text));
        for (const response of responses) {
          expect(response.headers.get('server-timing')).toBeNull();
          if (covered[name].includes(keyId)) {
            expect(response).toMatchObject({ status: 200, body: { data: { override: KEY, effective: KEY } } });
            expect(response.headers.get('cache-control')).toBe('no-store');
          } else {
            // Nothing but the ID the caller sent tells it from a missing key.
            expect(response.status).toBe(404);
            expect(response.text.replaceAll(keyId, 'key_test-missing')).toBe(missing.text);
          }
        }
        if (covered[name].includes(keyId)) {
          expect(changes().at(-1)).toMatchObject({ requestId: 'test-request', metadata: { keyId, rootKeyId: root.keyId, rateLimit: KEY, previousRateLimit: null } });
          expect(changes().at(-1)).not.toHaveProperty('actorId');
          expect(await stored(keyId)).toEqual([20, 20]);
          await managed(root.secret, keyId, null);
          expect(await stored(keyId)).toEqual([null, null]);
        } else if (keyId !== root.keyId) {
          expect(await findApiKeyById(context.config, keyId)).toEqual(before);
        } else {
          expect(await stored(keyId)).toEqual([null, null]);
        }
      }
    }
    expect(changes()).toHaveLength(14);
    const shown = JSON.stringify([visible, events]);
    for (const { secret, record } of [...Object.values(keys), ...Object.values(roots)]) {
      for (const hidden of [secret, hashSecret(secret), record.displayPrefix!]) expect(shown).not.toContain(hidden);
    }
  });

  it('refuses every other caller on the root key routes', async () => {
    const { config, keys, roots, managed, owner, stored, changes } = await limitSetup(kind);
    await revokeApiKeyById(config, roots.bob.keyId);
    const { keyId } = keys.ada;
    for (const secret of [keys.ada.secret, roots.bob.secret, 'test-unknown']) {
      for (const body of [undefined, KEY]) {
        expect(await managed(secret, keyId, body)).toMatchObject({ status: 401, body: { error: { message: 'A valid root key is required' } } });
      }
    }
    // The session cookie does not open the root key route, nor a root key the owner's.
    expect(await owner(`managed/${keyId}`, KEY)).toMatchObject({ status: 401 });
    const response = await createTestServer(config).router.handle(new Request(`https://account.example.com/auth/api-keys/${keyId}/rate-limit`, {
      headers: { authorization: `Bearer ${roots.installation.secret}` }
    }));
    expect(response.status).toBe(401);
    expect(await stored(keyId)).toEqual([null, null]);
    expect(changes()).toEqual([]);
  });

  it('refuses a setting outside the bounds, malformed or half, and writes nothing', async () => {
    const { config, keys, roots, managed, owner, changes } = await limitSetup(kind);
    const { keyId } = keys.ada;
    await setApiKeyRateLimit(config, OPERATOR, keyId, KEY, { now });
    const before = await findApiKeyById(config, keyId);
    const bodies = [
      { limit: 101, windowSeconds: 10 }, { limit: 1, windowSeconds: 9 }, { limit: 0, windowSeconds: 10 }, { limit: -1, windowSeconds: 10 },
      { limit: 1.5, windowSeconds: 10 }, { limit: '5', windowSeconds: 10 }, { limit: 5, windowSeconds: 2_147_483_648 },
      { limit: 5 }, { windowSeconds: 10 }, { limit: 5, windowSeconds: null }, { limit: null, windowSeconds: null },
      { ...KEY, algorithm: 'token-bucket' }, {}, [], [5, 10], 5, '', false
    ];
    for (const body of bodies) {
      for (const response of [await owner(keyId, body), await managed(roots.ada.secret, keyId, body)]) {
        expect(response, JSON.stringify(body)).toMatchObject({ status: 400, body: { error: { code: 'AUTHFN_VALIDATION_ERROR' } } });
      }
    }
    // An empty or broken body is no request to remove the limit.
    for (const body of ['', 'test-not-json']) {
      expect(await managed(roots.ada.secret, keyId, null, { body })).toMatchObject({ status: 400 });
    }
    await expect(setApiKeyRateLimit(config, OPERATOR, keyId, undefined as never)).rejects.toMatchObject({ code: 'AUTHFN_VALIDATION_ERROR' });
    expect(await findApiKeyById(config, keyId)).toEqual(before);
    expect(changes()).toHaveLength(1);
  });

  it.each([
    { rateLimit: 5 }, { rateLimitWindowSeconds: 60 }, { rateLimit: 0, rateLimitWindowSeconds: 60 }, { rateLimit: 5, rateLimitWindowSeconds: -1 }
  ])('reads a row with %j as no setting', async (row) => {
    const { config, keys } = await limitSetup(kind);
    const { keyId } = keys.ada;
    await config.database.update({
      model: 'api_keys', namespace: 'authfn', where: [{ field: 'id', operator: 'eq', value: keyId }],
      data: { rateLimit: null, rateLimitWindowSeconds: null, ...row }
    });
    await expect(getApiKeyRateLimit(config, OPERATOR, keyId)).resolves.toEqual({ override: null, effective: HOST });
    const next = await rotateApiKey(config, OPERATOR, keyId, {}, { now });
    await expect(getApiKeyRateLimit(config, OPERATOR, next.keyId)).resolves.toEqual({ override: null, effective: HOST });
  });

  it('keeps one of two concurrent settings, never a mix', async () => {
    const context = await limitSetup(kind);
    const { config, keys, stored } = context;
    const { keyId } = keys.ada;
    const other = { limit: 90, windowSeconds: 900 };
    await Promise.all([setApiKeyRateLimit(config, OPERATOR, keyId, KEY), setApiKeyRateLimit(config, { userId: context.ada.id }, keyId, other)]);
    expect([[20, 20], [90, 900]]).toContainEqual(await stored(keyId));
    const raced = aroundNextWrite({ ...context, config }, 'before', () => setApiKeyRateLimit(config, OPERATOR, keyId, other));
    await setApiKeyRateLimit(raced, OPERATOR, keyId, KEY);
    expect(await stored(keyId)).toEqual([20, 20]);
  });

  it('does not change a revoked key, also when it is revoked meanwhile', async () => {
    const context = await limitSetup(kind);
    const { config, keys, stored, changes } = context;
    const { keyId } = keys.ada;
    const raced = aroundNextWrite({ ...context, config }, 'before', () => revokeApiKeyById(config, keyId));
    for (const using of [raced, config]) {
      await expect(setApiKeyRateLimit(using, OPERATOR, keyId, KEY)).rejects.toMatchObject({ code: 'AUTHFN_CONFLICT' });
    }
    expect(await stored(keyId)).toEqual([null, null]);
    expect(changes()).toEqual([]);
  });

  it('carries the setting to a rotated key, where it changes on its own', async () => {
    const { config, keys, ada } = await limitSetup(kind);
    await setApiKeyRateLimit(config, OPERATOR, keys.ada.keyId, KEY);
    const next = await rotateApiKey(config, { userId: ada.id }, keys.ada.keyId, {}, { now });
    await expect(getApiKeyRateLimit(config, OPERATOR, next.keyId)).resolves.toEqual({ override: KEY, effective: KEY });
    await setApiKeyRateLimit(config, OPERATOR, next.keyId, null);
    await expect(getApiKeyRateLimit(config, OPERATOR, keys.ada.keyId)).resolves.toMatchObject({ override: KEY });
  });

  it('gives the admission step the limit in force and leaves the verify answer as it was', async () => {
    const { config, keys, roots, ada } = await limitSetup(kind);
    const { keyId, secret } = keys.ada;
    const seen: unknown[] = [];
    const admitting: AuthFnRuntimeConfig = {
      ...config,
      apiKeyAdmission: async (check) => {
        seen.push(await getEffectiveApiKeyRateLimit(config, check));
        return { code: 'admitted' };
      }
    };
    const root = { keyId: roots.ada.keyId, rootScope: { type: 'tenant', userId: ada.id, externalIdentity: 'org_one' } } as const;
    const verify = () => verifyApiKey(admitting, root, secret, { now });
    await verify();
    await setApiKeyRateLimit(config, root, keyId, KEY);
    expect(await verify()).toEqual({
      code: 'allowed', scopes: ['docs:read'], key: { keyId, userId: ada.id, externalIdentity: 'org_one', expiresAt: null }
    });
    expect(seen).toEqual([HOST, KEY]);
    await expect(getEffectiveApiKeyRateLimit(config, { key: { ...root, keyId: 'key_test-missing', userId: null, externalIdentity: null, expiresAt: null } }))
      .rejects.toMatchObject({ code: 'AUTHFN_NOT_FOUND' });
    await expect(getEffectiveApiKeyRateLimit({ ...config, apiKeyRateLimit: undefined }, { key: { keyId, userId: null, externalIdentity: null, expiresAt: null } }))
      .resolves.toBeNull();
  });

  it('covers nothing for a root key without a scope', async () => {
    const { config, keys, roots } = await limitSetup(kind);
    for (const rootScope of [undefined, null, {}, { type: 'tenant' }, { type: 'other' }]) {
      const access = { keyId: roots.installation.keyId, rootScope } as never;
      await expect(getApiKeyRateLimit(config, access, keys.unowned.keyId)).rejects.toThrow();
      await expect(setApiKeyRateLimit(config, access, keys.unowned.keyId, KEY)).rejects.toThrow();
    }
  });
});

it('does not depend on the other columns of a key, a foreign or a covered one', async () => {
  const { keys, roots, managed, changes } = await limitSetup('sqlite');
  openSqlite().prepare('UPDATE authfn_api_keys SET metadata = ? WHERE id = ?').run('{test-broken', keys.bob.keyId);
  openSqlite().prepare('UPDATE authfn_api_keys SET metadata = ?, revoked_at = ? WHERE id = ?').run('{test-broken', 8.64e15 + 1, keys.adaOther.keyId);
  for (const keyId of [keys.bob.keyId, keys.adaOther.keyId]) {
    for (const body of [undefined, KEY]) expect((await managed(roots.ada.secret, keyId, body)).status).toBe(404);
  }
  expect(await managed(roots.bob.secret, keys.bob.keyId, KEY)).toMatchObject({ status: 200, body: { data: { override: KEY } } });
  expect(changes()).toHaveLength(1);
});

it('needs a recent sign-in to set a limit where one is configured', async () => {
  const { config, clock, ada, issue } = await setup({ plugin: { recentAuthenticationSeconds: 60 } });
  const { keyId } = await issue(ada.id);
  const call = await signInToApiKeys({ ...config, apiKeyRateLimit: BOUNDS }, ada);
  clock.value = Date.now() + 3_600_000;
  expect(await call(`/${keyId}/rate-limit`, { method: 'PUT', body: JSON.stringify(KEY) }))
    .toMatchObject({ status: 403, body: { error: { code: 'AUTHFN_REAUTHENTICATION_REQUIRED' } } });
  expect(await call(`/${keyId}/rate-limit`)).toMatchObject({ status: 200 });
});
