import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { authFnApiKeyPlugin } from '@authfn/api-keys';
import { drizzleAdapter } from '@superfunctions/db/adapters/drizzle';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import {
  AUTHFN_API_KEY_PAGE_LIMIT,
  createApiKey,
  findApiKeyById,
  getApiKey,
  listApiKeys,
  type ApiKeyReadScope,
  type ListApiKeysOptions
} from '../core/api-keys.js';
import { issueSessionCookies } from '../core/cookies.js';
import { issueSession } from '../core/sessions.js';
import { createUser } from '../core/users.js';
import type { AuthFnRuntimeConfig } from '../index.js';
import { authFnSqliteSchema, migrationStatements } from './sqlite/fixture.js';
import { createTestServer } from './test-server.js';

const NOW = new Date('2026-12-01T00:00:00.000Z');
const NOT_FOUND = { code: 'AUTHFN_NOT_FOUND' };
const INVALID = { code: 'AUTHFN_VALIDATION_ERROR' };
const KEY_FIELDS = [
  'createdAt', 'displayPrefix', 'enabled', 'expiresAt', 'externalIdentity', 'id', 'lastUsedAt',
  'metadata', 'name', 'revokedAt', 'scopes', 'status', 'updatedAt', 'userId'
];

type TestDatabase = AuthFnRuntimeConfig['database'];

function sqliteDatabase(): TestDatabase {
  const sqlite = new Database(':memory:');
  for (const statement of migrationStatements) sqlite.exec(statement);
  return drizzleAdapter({ db: drizzle(sqlite, { schema: authFnSqliteSchema }), dialect: 'sqlite' });
}

async function setup(database: TestDatabase = memoryAdapter({ debug: false })) {
  const config: AuthFnRuntimeConfig = {
    database,
    namespace: 'authfn',
    scopes: { docs: ['read'] },
    plugins: [authFnApiKeyPlugin()],
    pluginRuntime: { apiKey: { now: () => NOW } }
  };
  const ada = await createUser(config, { primaryEmail: 'ada@example.com' });
  const bob = await createUser(config, { primaryEmail: 'bob@example.com' });
  const issue = (userId: string | null, at = NOW, externalIdentity?: string) =>
    createApiKey(config, { userId, name: 'test-key', externalIdentity }, { now: () => at });
  const issueMany = async (userId: string | null, count: number, at = NOW) => {
    const ids: string[] = [];
    for (let index = 0; index < count; index += 1) ids.push((await issue(userId, at)).keyId);
    return ids.sort();
  };
  const patch = (keyId: string, data: Record<string, unknown>) => database.update({
    model: 'api_keys', namespace: 'authfn', where: [{ field: 'id', operator: 'eq', value: keyId }], data
  });
  const remove = (keyId: string) => database.delete({
    model: 'api_keys', namespace: 'authfn', where: [{ field: 'id', operator: 'eq', value: keyId }]
  });
  /** Every page's key IDs, failing when paging does not end. */
  const pages = async (scope: ApiKeyReadScope, options: ListApiKeysOptions = {}) => {
    const result: string[][] = [];
    let cursor: string | undefined;
    do {
      const page = await listApiKeys(config, scope, { ...options, cursor });
      result.push(page.keys.map(({ id }) => id));
      cursor = page.nextCursor ?? undefined;
      if (result.length > 50) throw new Error('paging does not end');
    } while (cursor !== undefined);
    return result;
  };
  return { config, ada, bob, issue, issueMany, patch, remove, pages };
}

async function signIn(config: AuthFnRuntimeConfig, user: { id: string; primaryEmail?: string }) {
  const auth = createTestServer(config);
  const issued = await issueSession(config, {}, {
    request: new Request('https://account.example.com/auth/session'),
    userId: user.id,
    primaryEmail: user.primaryEmail,
    methods: ['password']
  });
  const cookie = Object.values(issueSessionCookies(issued.cookiePolicy!, issued.sessionToken, issued.csrfToken))
    .map((value) => value.slice(0, value.indexOf(';'))).join('; ');
  return async (path: string, init: RequestInit = {}) => {
    const response = await auth.router.handle(new Request(`https://account.example.com/auth/api-keys${path}`, {
      ...init,
      headers: { cookie, 'content-type': 'application/json', 'x-authfn-csrf': issued.csrfToken }
    }));
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) };
  };
}

describe('api key secret output', () => {
  it('returns the secret at issuance only', async () => {
    const { config, ada } = await setup();
    const request = await signIn(config, ada);
    const created = await request('', { method: 'POST', body: JSON.stringify({ name: 'ci', scopes: ['docs:read'] }) });
    expect(created.status).toBe(201);
    const { keyId, secret } = created.body.data;
    expect(secret).toMatch(/^ak_/);
    const { secretHash } = (await findApiKeyById(config, keyId))!;

    const listed = await request('');
    const detail = await request(`/${keyId}`);
    expect(listed.status).toBe(200);
    expect(detail.status).toBe(200);
    expect(listed.body.data).toEqual({ keys: [detail.body.data.key], nextCursor: null });
    for (const { text } of [listed, detail]) {
      expect(text).toContain(keyId);
      expect(text).not.toContain(secret);
      expect(text).not.toContain(secret.slice(-26));
      expect(text).not.toContain(secretHash);
      expect(text).not.toMatch(/secret|hash/i);
    }
  });

  it('does not return a stored field it does not know', async () => {
    const { config, ada, issue, patch } = await setup();
    const key = await issue(ada.id);
    await patch(key.keyId, { futureColumn: 'test-private-value' });
    const detail = await getApiKey(config, { userId: ada.id }, key.keyId);
    const { keys } = await listApiKeys(config, { userId: ada.id });
    expect(Object.keys(detail).sort()).toEqual(KEY_FIELDS);
    expect(keys).toEqual([detail]);
  });
});

describe('api key read scope', () => {
  it('answers for a foreign, an unowned and a missing key alike', async () => {
    const { config, ada, bob, issue } = await setup();
    const own = await issue(ada.id);
    const foreign = await issue(bob.id);
    const unowned = await issue(null);
    const request = await signIn(config, ada);

    const answers = [];
    for (const keyId of [foreign.keyId, unowned.keyId, 'key_missing', 'key%00']) {
      const { status, body } = await request(`/${keyId}`);
      const { keyId: echoed, ...details } = body.error.details;
      expect(echoed).toBe(decodeURIComponent(keyId));
      answers.push({ status, error: { ...body.error, details } });
    }
    expect(answers[0]).toMatchObject({ status: 404, error: NOT_FOUND });
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
    expect((await request('')).body.data.keys.map(({ id }: { id: string }) => id)).toEqual([own.keyId]);
  });

  it('needs a session on both routes', async () => {
    const { config, ada, issue } = await setup();
    const key = await issue(ada.id);
    const auth = createTestServer(config);
    for (const path of ['', `/${key.keyId}`]) {
      for (const headers of [{}, { authorization: `Bearer ${key.secret}` }]) {
        const response = await auth.router.handle(new Request(`https://account.example.com/auth/api-keys${path}`, { headers }));
        expect(response.status).toBe(401);
      }
    }
  });

  it('lets an operator read every key, one owner or the unowned keys', async () => {
    const { config, ada, bob, issue } = await setup();
    const [a, b, service] = [await issue(ada.id), await issue(bob.id), await issue(null)];
    const read = async (scope: ApiKeyReadScope) =>
      (await listApiKeys(config, scope)).keys.map(({ id }) => id).sort();
    expect(await read({ operator: true })).toEqual([a.keyId, b.keyId, service.keyId].sort());
    expect(await read({ operator: true, userId: bob.id })).toEqual([b.keyId]);
    expect(await read({ operator: true, userId: null })).toEqual([service.keyId]);

    await expect(getApiKey(config, { operator: true }, service.keyId)).resolves.toMatchObject({ userId: null });
    await expect(getApiKey(config, { operator: true, userId: ada.id }, b.keyId)).rejects.toMatchObject(NOT_FOUND);
    await expect(getApiKey(config, { operator: true, userId: null }, a.keyId)).rejects.toMatchObject(NOT_FOUND);
  });

  it.each([
    [undefined], [{}], [{ userId: undefined }], [{ userId: null }], [{ userId: '' }],
    [{ operator: false }], [{ operator: 'yes' }], [{ operator: true, userId: '' }]
  ])('refuses the scope %j instead of reading every key', async (scope) => {
    const { config, issue } = await setup();
    const key = await issue(null);
    const invalid = scope as unknown as ApiKeyReadScope;
    await expect(listApiKeys(config, invalid)).rejects.toMatchObject(INVALID);
    await expect(getApiKey(config, invalid, key.keyId)).rejects.toMatchObject(INVALID);
  });

  it('compares owner, identity and key ID exactly when the database ignores case', async () => {
    const { config, issue } = await setup();
    const own = await issue('user_a', NOW, 'org_a');
    await issue('user_A', NOW, 'org_a');
    await issue('user_a', NOW, 'org_A');
    // MySQL's default collation matches every row here.
    const database: TestDatabase = {
      ...config.database,
      findOne: (params) => config.database.findOne({
        ...params, where: params.where.map((clause) => ({ ...clause, value: String(clause.value).toLowerCase() }))
      } as typeof params),
      findMany: (params) => config.database.findMany({
        ...params, where: params.where?.filter(({ field }) => field === 'createdAt')
      })
    };
    const loose = { ...config, database };
    const page = await listApiKeys(loose, { userId: 'user_a' }, { externalIdentity: 'org_a', limit: 1 });
    expect(page).toMatchObject({ keys: [{ id: own.keyId }], nextCursor: null });
    await expect(getApiKey(loose, { userId: 'user_A' }, own.keyId)).rejects.toMatchObject(NOT_FOUND);
    await expect(getApiKey(loose, { userId: 'user_a' }, own.keyId.toUpperCase())).rejects.toMatchObject(NOT_FOUND);
  });
});

describe('api key pages', () => {
  it('never holds more than the limit, whatever the caller asks for', async () => {
    const { config, ada, issueMany } = await setup();
    const ids = await issueMany(ada.id, AUTHFN_API_KEY_PAGE_LIMIT + 1);
    const findMany = vi.spyOn(config.database, 'findMany');
    for (const limit of [undefined, 101, 1e9, Number.MAX_SAFE_INTEGER]) {
      const page = await listApiKeys(config, { userId: ada.id }, { limit });
      expect(page.keys.map(({ id }) => id)).toEqual(ids.slice(0, 100));
      expect(page.nextCursor).toEqual(expect.any(String));
    }
    for (const [params] of findMany.mock.calls) expect(params.limit).toBeLessThanOrEqual(102);

    const request = await signIn(config, ada);
    const first = await request(`?limit=${'9'.repeat(400)}`);
    expect(first.status).toBe(400);
    const capped = await request('?limit=100000');
    expect(capped.body.data.keys).toHaveLength(100);
    const last = await request(`?cursor=${capped.body.data.nextCursor}`);
    expect(last.body.data).toMatchObject({ keys: [{ id: ids[100] }], nextCursor: null });
  });

  it.each([
    ['limit=0'], ['limit=-1'], ['limit=1.5'], ['limit=ten'], ['limit='], ['cursor='], ['cursor=test'],
    [`cursor=${Buffer.from('{}').toString('base64url')}`],
    [`cursor=${Buffer.from('null').toString('base64url')}`],
    [`cursor=${Buffer.from('["2026-12-01","key"]').toString('base64url')}`],
    [`cursor=${Buffer.from('[9e15,"key"]').toString('base64url')}`],
    [`cursor=${Buffer.from('[0,1]').toString('base64url')}`]
  ])('refuses %s', async (query) => {
    const { config, ada } = await setup();
    const { status, body } = await (await signIn(config, ada))(`?${query}`);
    expect(status).toBe(400);
    expect(body.error).toMatchObject({ ...INVALID, details: { field: query.split('=')[0] } });
  });

  it.each([['memory', () => memoryAdapter({ debug: false })], ['SQLite', sqliteDatabase]])(
    'orders by creation time, then ID, and returns each key once (%s)',
    async (_name, createDatabase) => {
      const { ada, bob, issue, issueMany, pages } = await setup(createDatabase());
      const later = await issueMany(ada.id, 3, new Date(NOW.getTime() + 1));
      const same = await issueMany(ada.id, 5);
      const earlier = await issueMany(ada.id, 1, new Date(NOW.getTime() - 1));
      await issue(bob.id);
      const all = [...earlier, ...same, ...later];
      for (const limit of [1, 2, 3, 8, 9, 10]) {
        const result = await pages({ userId: ada.id }, { limit });
        expect(result.flat()).toEqual(all);
        expect(result).toHaveLength(Math.ceil(all.length / limit));
      }
    }
  );

  it('continues at the same place when keys are added or removed between pages', async () => {
    const { config, ada, issueMany, remove } = await setup();
    const ids = await issueMany(ada.id, 6);
    const owner = { userId: ada.id };
    const first = await listApiKeys(config, owner, { limit: 3 });
    // The cursor's own key and one before it go; a newer key arrives.
    await remove(ids[0]!);
    await remove(ids[2]!);
    const added = await issueMany(ada.id, 1, new Date(NOW.getTime() + 1));
    const rest = await listApiKeys(config, owner, { cursor: first.nextCursor! });
    expect(rest.keys.map(({ id }) => id)).toEqual([...ids.slice(3), ...added]);
  });

  it('returns each key once when the database keeps a finer time than a Date', async () => {
    const { config, ada, issueMany } = await setup();
    const ids = await issueMany(ada.id, 7);
    // PostgreSQL orders by microseconds, which a Date read from it has lost:
    // here the keys of one millisecond come back in the reverse of ID order.
    const database: TestDatabase = {
      ...config.database,
      findMany: async ({ limit, offset = 0, ...params }) =>
        (await config.database.findMany<never>(params)).reverse().slice(offset, offset + limit!)
    };
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 4; page += 1) {
      const result = await listApiKeys({ ...config, database }, { userId: ada.id }, { limit: 2, cursor });
      seen.push(...result.keys.map(({ id }) => id));
      cursor = result.nextCursor ?? undefined;
    }
    expect(cursor).toBeUndefined();
    expect(seen).toEqual([...ids].reverse());
  });

  it('gives a cursor no reach beyond the scope it is used with', async () => {
    const { config, ada, bob, issueMany } = await setup();
    await issueMany(ada.id, 2);
    const foreign = await issueMany(bob.id, 2, new Date(NOW.getTime() + 1));
    const { nextCursor } = await listApiKeys(config, { userId: ada.id }, { limit: 1 });
    const page = await listApiKeys(config, { userId: bob.id }, { cursor: nextCursor! });
    expect(page.keys.map(({ id }) => id)).toEqual(foreign);
  });

  it('filters one owner by external identity', async () => {
    const { ada, bob, issue, pages } = await setup();
    const expected = [(await issue(ada.id, NOW, 'org_a')).keyId, (await issue(ada.id, NOW, 'org_a')).keyId].sort();
    await issue(ada.id, NOW, 'org_b');
    await issue(bob.id, NOW, 'org_a');
    expect(await pages({ userId: ada.id }, { externalIdentity: 'org_a', limit: 1 })).toEqual(expected.map((id) => [id]));
  });
});

describe('api key status', () => {
  const past = new Date(NOW.getTime() - 1);
  const future = new Date(NOW.getTime() + 1);
  it.each([
    ['active', {}],
    ['active', { expiresAt: future }],
    ['active', { enabled: null }],
    ['disabled', { enabled: false }],
    ['disabled', { enabled: 0 }],
    ['expired', { expiresAt: NOW }],
    ['expired', { expiresAt: past, enabled: false }],
    ['revoked', { revokedAt: past, expiresAt: past, enabled: false }]
  ])('is %s for %j', async (status, data) => {
    const { config, ada, issue, patch } = await setup();
    const key = await issue(ada.id);
    await patch(key.keyId, data);
    const request = await signIn(config, ada);
    expect((await request(`/${key.keyId}`)).body.data.key.status).toBe(status);
    expect((await request('')).body.data.keys[0].status).toBe(status);
  });
});
