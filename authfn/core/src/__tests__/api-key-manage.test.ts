import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { authFnApiKeyPlugin, type ApiKeyPluginConfig } from '@authfn/api-keys';
import { drizzleAdapter } from '@superfunctions/db/adapters/drizzle';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import {
  authenticateApiKey,
  createApiKey,
  findApiKeyById,
  getApiKey,
  revokeApiKeyById,
  setApiKeyEnabled,
  updateApiKey,
  type ApiKeyReadScope,
  type UpdateApiKeyInput
} from '../core/api-keys.js';
import { createInMemoryAuthFnPlacementDirectory } from '../core/gateway-routing.js';
import { createAuthFnPlacementContextIssuer } from '../core/placement-context.js';
import { createUser } from '../core/users.js';
import type { AuthFnRuntimeConfig } from '../index.js';
import { signInToApiKeys } from './api-key-helpers.js';
import { authFnSqliteSchema, migrationStatements } from './sqlite/fixture.js';
import { createTestServer } from './test-server.js';

const NOW = new Date('2026-12-01T00:00:00.000Z');
const DAY = 86_400_000;
const NOT_FOUND = { code: 'AUTHFN_NOT_FOUND', status: 404 };
const INVALID = { code: 'AUTHFN_VALIDATION_ERROR', status: 400 };
const CONFLICT = { code: 'AUTHFN_CONFLICT', status: 409 };
const REVOKED = { code: 'AUTHFN_API_KEY_REVOKED' };

type TestDatabase = AuthFnRuntimeConfig['database'];
type Setup = Awaited<ReturnType<typeof setup>>;

const open: Database.Database[] = [];
afterEach(() => open.splice(0).forEach((sqlite) => sqlite.close()));

function createDatabase(kind: 'memory' | 'sqlite'): TestDatabase {
  if (kind === 'memory') return memoryAdapter({ debug: false });
  const sqlite = new Database(':memory:');
  open.push(sqlite);
  migrationStatements.forEach((statement) => sqlite.exec(statement));
  return drizzleAdapter({ db: drizzle(sqlite, { schema: authFnSqliteSchema }), dialect: 'sqlite' });
}

async function setup(options: { database?: TestDatabase; plugin?: ApiKeyPluginConfig } = {}) {
  const clock = { value: NOW.getTime() };
  const now = () => new Date(clock.value);
  const events: Array<Record<string, any>> = [];
  const config: AuthFnRuntimeConfig = {
    database: options.database ?? createDatabase('memory'),
    namespace: 'authfn',
    scopes: { docs: ['read', 'write'] },
    plugins: [authFnApiKeyPlugin(options.plugin)],
    pluginRuntime: { apiKey: { now } },
    observability: { events: { emit: async (event: Record<string, any>) => { events.push(event); } } } as never
  };
  const ada = await createUser(config, { primaryEmail: 'ada@example.com' });
  const bob = await createUser(config, { primaryEmail: 'bob@example.com' });
  const issue = (userId: string | null, expiresAt?: Date) => createApiKey(
    config,
    { userId, name: 'test-key', scopes: ['docs:read'], metadata: { team: 'one' }, expiresAt },
    { now }
  );
  const auth = createTestServer(config);
  const authenticate = (secret: string) => auth.provider.authenticate(
    new Request('https://account.example.com/demo', { headers: { authorization: `Bearer ${secret}` } })
  );
  const issuer = createAuthFnPlacementContextIssuer({
    config,
    regionId: 'test-region',
    placementDirectory: createInMemoryAuthFnPlacementDirectory([{
      identityKey: ada.id, regionId: 'test-region', epoch: 1, state: 'active', updatedAt: NOW.toISOString()
    }]),
    identityKeyForUserId: (userId) => userId,
    publicAuthority: 'https://account.example.com',
    audiences: ['test-audience'],
    subjectSecret: 'test-subject-secret-with-enough-length'
  });
  const derive = (secret: string) => issuer.derive(
    new Request('https://account.example.com/demo', { headers: { authorization: `Bearer ${secret}` } })
  );
  return { config, clock, events, ada, bob, issue, authenticate, derive };
}

/** Every change of a key, called with a scope. */
const actions: Array<[string, (config: AuthFnRuntimeConfig, scope: ApiKeyReadScope, keyId: string) => Promise<unknown>]> = [
  ['update', (config, scope, keyId) => updateApiKey(config, scope, keyId, { name: 'changed' })],
  ['disable', (config, scope, keyId) => setApiKeyEnabled(config, scope, keyId, false)],
  ['enable', (config, scope, keyId) => setApiKeyEnabled(config, scope, keyId, true)]
];

/** The same changes, and revocation, as requests. */
const requests: Array<[string, string, RequestInit]> = [
  ['update', '', { method: 'PATCH', body: JSON.stringify({ name: 'changed' }) }],
  ['disable', '/disable', { method: 'POST' }],
  ['enable', '/enable', { method: 'POST' }],
  ['revoke', '', { method: 'DELETE' }]
];

/** Runs `effect` right before or after the next write, as a concurrent request could. */
function aroundNextWrite({ config }: Setup, when: 'before' | 'after', effect: () => Promise<unknown>): AuthFnRuntimeConfig {
  let pending = true;
  const database = new Proxy(config.database, {
    get(target, property) {
      if (property !== 'update' && property !== 'updateMany') return Reflect.get(target, property);
      return async (params: Parameters<TestDatabase['update']>[0]) => {
        const run = pending;
        pending = false;
        if (run && when === 'before') await effect();
        const result = await target[property](params);
        if (run && when === 'after') await effect();
        return result;
      };
    }
  });
  return { ...config, database };
}

describe('api key management scope', () => {
  it.each(actions)('refuses to %s a foreign, unowned, missing or malformed key alike', async (_name, act) => {
    const { config, ada, bob, issue } = await setup();
    const foreign = await issue(bob.id);
    const unowned = await issue(null);
    const messages = new Set<string>();
    for (const keyId of [foreign.keyId, unowned.keyId, 'key_missing', 'key\0']) {
      const error = await act(config, { userId: ada.id }, keyId).then(() => null, (thrown) => thrown);
      expect(error).toMatchObject({ ...NOT_FOUND, details: { keyId } });
      messages.add(error.message);
    }
    expect(messages.size).toBe(1);
    expect(await findApiKeyById(config, foreign.keyId)).toEqual(foreign.record);
    expect(await findApiKeyById(config, unowned.keyId)).toEqual(unowned.record);
  });

  it.each(actions)('lets an operator %s any key, within the owner it names', async (_name, act) => {
    const { config, ada, bob, issue } = await setup();
    for (const key of [await issue(ada.id), await issue(null)]) {
      await expect(act(config, { operator: true }, key.keyId)).resolves.toMatchObject({ id: key.keyId });
    }
    const key = await issue(ada.id);
    await expect(act(config, { operator: true, userId: ada.id }, key.keyId)).resolves.toMatchObject({ id: key.keyId });
    for (const userId of [bob.id, null]) {
      await expect(act(config, { operator: true, userId }, key.keyId)).rejects.toMatchObject(NOT_FOUND);
    }
  });

  it.each(actions)('refuses to %s without a scope', async (_name, act) => {
    const { config, ada, issue } = await setup();
    const key = await issue(ada.id);
    for (const scope of [undefined, {}, { userId: '' }, { userId: null }, { operator: false }, { operator: 'true' }]) {
      await expect(act(config, scope as never, key.keyId)).rejects.toMatchObject(INVALID);
    }
    expect(await findApiKeyById(config, key.keyId)).toEqual(key.record);
  });

  it('limits revocation to the owner it names, and refuses an empty one', async () => {
    const { config, ada, bob, issue } = await setup();
    const key = await issue(ada.id);
    await expect(revokeApiKeyById(config, key.keyId, { userId: bob.id })).rejects.toMatchObject(NOT_FOUND);
    await expect(revokeApiKeyById(config, key.keyId, { userId: '' })).rejects.toMatchObject(INVALID);
    expect(await findApiKeyById(config, key.keyId)).toEqual(key.record);
  });

  it.each(requests)('answers a %s request for a foreign and a missing key alike', async (_name, path, init) => {
    const { config, events, ada, bob, issue } = await setup();
    const own = await issue(ada.id);
    const foreign = await issue(bob.id);
    const request = await signInToApiKeys(config, ada);
    const answers = [];
    for (const keyId of [foreign.keyId, 'key_missing']) {
      const { status, body } = await request(`/${keyId}${path}`, init);
      expect(body.error.details).toEqual({ keyId });
      answers.push({ status, error: { ...body.error, details: null } });
    }
    expect(answers[0]).toMatchObject({ status: 404, error: { code: 'AUTHFN_NOT_FOUND' } });
    expect(answers[1]).toEqual(answers[0]);
    expect(await findApiKeyById(config, foreign.keyId)).toEqual(foreign.record);

    // Neither a missing session nor a missing CSRF token gets as far as the key.
    expect((await request(`/${own.keyId}${path}`, { ...init, headers: { cookie: '' } })).status).toBe(401);
    expect((await request(`/${own.keyId}${path}`, { ...init, headers: { 'x-authfn-csrf': '' } })).status).toBe(403);
    // An API key cannot manage keys, not even itself.
    const bearer = { cookie: '', authorization: `Bearer ${own.secret}` };
    expect((await request(`/${own.keyId}${path}`, { ...init, headers: bearer })).status).toBe(401);
    expect(await findApiKeyById(config, own.keyId)).toEqual(own.record);
    expect(events.filter(({ type }) => type.startsWith('authfn.api_key.'))).toEqual([]);
  });
});

describe('api key update', () => {
  it('changes only the given fields and returns safe metadata', async () => {
    const { config, clock, events, ada, issue, authenticate } = await setup();
    const key = await issue(ada.id);
    const request = await signInToApiKeys(config, ada);
    clock.value += 1000;
    const expiresAt = new Date(Date.now() + DAY);
    const updated = await request(`/${key.keyId}`, {
      method: 'PATCH',
      body: JSON.stringify({ name: 'renamed', scopes: ['docs:write'], expiresAt: expiresAt.toISOString() })
    });
    expect(updated.status).toBe(200);
    expect(await findApiKeyById(config, key.keyId)).toEqual({
      ...key.record, name: 'renamed', scopes: ['docs:write'], expiresAt, updatedAt: new Date(clock.value)
    });
    expect(updated.body.data.key).toEqual(
      JSON.parse(JSON.stringify(await getApiKey(config, { userId: ada.id }, key.keyId, { now: () => NOW })))
    );
    await expect(authenticate(key.secret)).resolves.toMatchObject({ scopes: ['docs:write'], metadata: { team: 'one' } });

    const event = events.find(({ type }) => type === 'authfn.api_key.updated');
    expect(event).toMatchObject({
      actorId: ada.id, userId: ada.id, outcome: 'updated',
      metadata: { keyId: key.keyId, fields: ['name', 'scopes', 'expiresAt'], scopes: ['docs:write'] }
    });
    for (const text of [updated.text, JSON.stringify(events)]) {
      expect(text).not.toContain(key.secret);
      expect(text).not.toContain(key.record.secretHash);
    }

    await updateApiKey(config, { userId: ada.id }, key.keyId, { metadata: {}, expiresAt: null });
    expect(await findApiKeyById(config, key.keyId)).toMatchObject({ name: 'renamed', metadata: {}, expiresAt: null });
  });

  it.each<[string, unknown]>([
    ['no field', {}],
    ['only undefined fields', { name: undefined }],
    ['no object', null],
    ['a list', ['name']],
    ['an empty name', { name: ' ' }],
    ['a null name', { name: null }],
    ['an unregistered scope', { scopes: ['docs:delete'] }],
    ['null scopes', { scopes: null }],
    ['metadata that is no object', { metadata: null }],
    ['an invalid expiry', { expiresAt: new Date(Number.NaN) }],
    ['an expiry that is no date', { expiresAt: 0 }],
    ...['id', 'userId', 'externalIdentity', 'secretHash', 'displayPrefix', 'enabled', 'revokedAt', 'createdAt', 'lastUsedAt']
      .map((field): [string, unknown] => [`the fixed field ${field}`, { name: 'changed', [field]: null }])
  ])('refuses %s and stores nothing', async (_name, input) => {
    const { config, ada, issue } = await setup();
    const key = await issue(ada.id);
    await expect(updateApiKey(config, { userId: ada.id }, key.keyId, input as UpdateApiKeyInput)).rejects.toMatchObject(INVALID);
    const request = await signInToApiKeys(config, ada);
    // JSON has no invalid date; the request carries an unreadable one instead.
    const body = JSON.stringify(input, (field, value) => field === 'expiresAt' ? value ?? 'not-a-date' : value);
    expect((await request(`/${key.keyId}`, { method: 'PATCH', body })).status).toBe(400);
    expect(await findApiKeyById(config, key.keyId)).toEqual(key.record);
  });

  it.each(['', '{', 'null'])('answers 400 to the body %j', async (body) => {
    const { config, ada, issue } = await setup();
    const key = await issue(ada.id);
    const request = await signInToApiKeys(config, ada);
    const answer = await request(`/${key.keyId}`, { method: 'PATCH', body });
    expect(answer).toMatchObject({ status: 400, body: { error: { code: 'AUTHFN_VALIDATION_ERROR' } } });
  });

  it('keeps the maximum lifetime counted from the creation of the key', async () => {
    const { config, clock, ada, issue } = await setup({ plugin: { maxExpiresInSeconds: DAY / 1000 } });
    const key = await issue(ada.id, new Date(NOW.getTime() + DAY / 2));
    const request = await signInToApiKeys(config, ada);
    clock.value += DAY / 4;
    const expire = (expiresAt: string | null) =>
      request(`/${key.keyId}`, { method: 'PATCH', body: JSON.stringify({ expiresAt }) });
    for (const expiresAt of [null, new Date(NOW.getTime() + DAY + 1).toISOString(), 'soon']) {
      expect((await expire(expiresAt)).status).toBe(400);
    }
    expect((await expire(new Date(NOW.getTime() + DAY).toISOString())).status).toBe(200);
    // A change of another field leaves the lifetime alone.
    expect((await request(`/${key.keyId}`, { method: 'PATCH', body: '{"name":"renamed"}' })).status).toBe(200);
  });

  it('needs a recent sign-in to update or enable a key, not to disable or revoke it', async () => {
    const { config, clock, ada, issue } = await setup({ plugin: { recentAuthenticationSeconds: 600 } });
    clock.value = Date.now();
    const key = await issue(ada.id);
    const request = await signInToApiKeys(config, ada);
    const statuses = async () => {
      const result: Record<string, number> = {};
      for (const [name, path, init] of requests.slice(0, 3)) {
        result[name] = (await request(`/${key.keyId}${path}`, init)).status;
      }
      return result;
    };
    expect(await statuses()).toEqual({ update: 200, disable: 200, enable: 200 });
    clock.value += 601_000;
    expect(await statuses()).toEqual({ update: 403, disable: 200, enable: 403 });
    expect((await request(`/${key.keyId}`, { method: 'DELETE' })).status).toBe(200);
  });
});

describe('api key enabled column', () => {
  it('refuses to report a key disabled when the database does not store the flag', async () => {
    const database = createDatabase('memory');
    // Like Drizzle with a model from before schema v5: an unknown field is dropped without an error.
    const withoutColumn = new Proxy(database, {
      get(target, property) {
        if (property !== 'create' && property !== 'update' && property !== 'updateMany') return Reflect.get(target, property);
        return ({ data: { enabled: _dropped, ...data }, ...params }: Parameters<TestDatabase['update']>[0]) =>
          target[property]({ ...params, data });
      }
    });
    const { config, events, ada, issue } = await setup({ database: withoutColumn });
    const key = await issue(ada.id);
    await expect(setApiKeyEnabled(config, { userId: ada.id }, key.keyId, false)).rejects.toMatchObject({ code: 'AUTHFN_CONFIG_INVALID' });
    const request = await signInToApiKeys(config, ada);
    expect((await request(`/${key.keyId}/disable`, { method: 'POST' })).body.error.code).toBe('AUTHFN_CONFIG_INVALID');
    expect(events.filter(({ type }) => type === 'authfn.api_key.disabled')).toEqual([]);
  });
});

describe.each(['memory', 'sqlite'] as const)('api key state on %s', (kind) => {
  it('refuses a key right after it is disabled or revoked, on every path', async () => {
    const { config, events, ada, issue, authenticate, derive } = await setup({ database: createDatabase(kind) });
    const key = await issue(ada.id);
    const request = await signInToApiKeys(config, ada);
    const act = (path: string, method = 'POST') => request(`/${key.keyId}${path}`, { method });
    await expect(authenticate(key.secret)).resolves.toMatchObject({ type: 'api-key' });
    await expect(derive(key.secret)).resolves.toMatchObject({ actorType: 'api-key' });

    expect((await act('/disable')).body.data.key).toMatchObject({ enabled: false, status: 'disabled' });
    await expect(authenticate(key.secret)).resolves.toBeNull();
    await expect(authenticateApiKey(config, key.secret)).resolves.toBeNull();
    await expect(derive(key.secret)).rejects.toMatchObject({ code: 'AUTHFN_UNAUTHENTICATED' });
    expect((await act('/disable')).status).toBe(200);

    expect((await act('/enable')).body.data.key).toMatchObject({ enabled: true, status: 'active' });
    await expect(authenticate(key.secret)).resolves.toMatchObject({ type: 'api-key' });
    await expect(derive(key.secret)).resolves.toMatchObject({ actorType: 'api-key' });

    expect((await act('', 'DELETE')).status).toBe(200);
    await expect(authenticate(key.secret)).rejects.toMatchObject(REVOKED);
    await expect(authenticateApiKey(config, key.secret)).rejects.toMatchObject(REVOKED);
    await expect(derive(key.secret)).rejects.toMatchObject(REVOKED);

    const managed = events.filter(({ type }) => type.startsWith('authfn.api_key.'));
    expect(managed.map(({ outcome }) => outcome)).toEqual(['disabled', 'disabled', 'enabled', 'revoked']);
    for (const event of managed) {
      expect(event).toMatchObject({
        type: `authfn.api_key.${event.outcome}`, actorId: ada.id, userId: ada.id, metadata: { keyId: key.keyId }
      });
    }
  });

  it('never changes or enables a revoked key', async () => {
    const { config, clock, ada, issue } = await setup({ database: createDatabase(kind) });
    const key = await issue(ada.id);
    await setApiKeyEnabled(config, { userId: ada.id }, key.keyId, false);
    const first = await revokeApiKeyById(config, key.keyId, { userId: ada.id, now: () => NOW });
    clock.value += 1000;
    for (const [, act] of actions) {
      await expect(act(config, { userId: ada.id }, key.keyId)).rejects.toMatchObject(CONFLICT);
    }
    await revokeApiKeyById(config, key.keyId, { userId: ada.id });
    expect(await findApiKeyById(config, key.keyId)).toEqual(first);
    expect(first).toMatchObject({ revokedAt: NOW, enabled: false, name: 'test-key' });
  });

  it.each(actions)('lets a revocation win over a %s that has already read the key', async (_name, act) => {
    const state = await setup({ database: createDatabase(kind) });
    const { config, ada, issue } = state;
    const key = await issue(ada.id);
    const revoke = () => revokeApiKeyById(config, key.keyId, { now: () => NOW });
    await expect(act(aroundNextWrite(state, 'before', revoke), { userId: ada.id }, key.keyId)).rejects.toMatchObject(CONFLICT);
    expect(await findApiKeyById(config, key.keyId)).toEqual({ ...key.record, revokedAt: NOW });
  });

  it('reports a change that was stored before the key was revoked', async () => {
    const state = await setup({ database: createDatabase(kind) });
    const { config, ada, issue } = state;
    const key = await issue(ada.id);
    const revoke = () => revokeApiKeyById(config, key.keyId);
    await expect(updateApiKey(aroundNextWrite(state, 'after', revoke), { userId: ada.id }, key.keyId, { name: 'changed' }))
      .resolves.toMatchObject({ name: 'changed', status: 'revoked' });
  });

  it('keeps every field of concurrent updates, disabling and use', async () => {
    const { config, ada, issue } = await setup({ database: createDatabase(kind) });
    const scope = { userId: ada.id };
    const expiresAt = new Date(Date.now() + DAY);
    for (let round = 0; round < 10; round += 1) {
      const key = await issue(ada.id);
      const names = Array.from({ length: 10 }, (_, index) => `name-${round}-${index}`);
      await Promise.all([
        ...names.map((name) => updateApiKey(config, scope, key.keyId, { name })),
        updateApiKey(config, scope, key.keyId, { scopes: ['docs:write'] }),
        authenticateApiKey(config, key.secret),
        updateApiKey(config, scope, key.keyId, { metadata: { team: 'two' } }),
        setApiKeyEnabled(config, scope, key.keyId, false),
        updateApiKey(config, scope, key.keyId, { expiresAt })
      ]);
      const stored = await findApiKeyById(config, key.keyId);
      expect(stored).toMatchObject({ scopes: ['docs:write'], metadata: { team: 'two' }, enabled: false, expiresAt });
      expect(names).toContain(stored!.name);
      expect(stored).toMatchObject({ secretHash: key.record.secretHash, userId: ada.id, revokedAt: null });
    }
  });

  it('keeps the last write of each field, in any order of the writes', async () => {
    const state = await setup({ database: createDatabase(kind) });
    const { config, ada, issue } = state;
    const scope = { userId: ada.id };
    const key = await issue(ada.id);
    // Each call reads the key before the other one writes, and writes after it.
    const later = aroundNextWrite(state, 'before', () => updateApiKey(config, scope, key.keyId, { name: 'first', scopes: ['docs:write'] }));
    await expect(updateApiKey(later, scope, key.keyId, { name: 'last' }))
      .resolves.toMatchObject({ name: 'last', scopes: ['docs:write'] });
    const disabling = aroundNextWrite(state, 'before', () => setApiKeyEnabled(config, scope, key.keyId, false));
    await expect(updateApiKey(disabling, scope, key.keyId, { name: 'after' }))
      .resolves.toMatchObject({ name: 'after', enabled: false, status: 'disabled' });
  });

  it.each([
    ['disabled', { enabled: false }, null],
    ['revoked', { revokedAt: NOW }, REVOKED]
  ] as const)('issues no session when the key is %s while it is being checked', async (_name, data, error) => {
    const { config, ada, issue } = await setup({ database: createDatabase(kind) });
    const key = await issue(ada.id);
    const { database } = config;
    const racing = new Proxy(database, {
      get(target, property) {
        if (property !== 'update') return Reflect.get(target, property);
        return async (params: Parameters<TestDatabase['update']>[0]) => {
          await target.update({ ...params, data });
          return target.update(params);
        };
      }
    });
    const checked = authenticateApiKey({ ...config, database: racing }, key.secret);
    await (error ? expect(checked).rejects.toMatchObject(error) : expect(checked).resolves.toBeNull());
  });
});
