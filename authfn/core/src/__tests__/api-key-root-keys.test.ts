import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { wrapWithRowLevelNamespace } from '@superfunctions/db';
import {
  authenticateApiKey,
  authenticateRootApiKey,
  createApiKey,
  findApiKeyById,
  getApiKey,
  issueRootApiKey,
  listApiKeys,
  revokeApiKeyById,
  rotateApiKey,
  setApiKeyEnabled,
  updateApiKey,
  type ApiKeyReadScope,
  type RootApiKeyScope
} from '../core/api-keys.js';
import { hashSecret } from '../core/sessions.js';
import { aroundNextWrite, createDatabase, NOW, setup, signInToApiKeys, type Setup } from './api-key-helpers.js';

const DAY = 86_400_000;
const NOT_FOUND = { code: 'AUTHFN_NOT_FOUND', status: 404 };
const INVALID = { code: 'AUTHFN_VALIDATION_ERROR', status: 400 };
const CONFLICT = { code: 'AUTHFN_CONFLICT', status: 409 };
const REVOKED = { code: 'AUTHFN_API_KEY_REVOKED', status: 401 };
const OPERATOR = { operator: true } as const;
const now = () => NOW;

const tenantOf = (userId: string | null, externalIdentity = 'org_one'): RootApiKeyScope =>
  ({ type: 'tenant', userId, externalIdentity });

function issueRoot({ config }: Setup, rootScope: RootApiKeyScope, issuer: ApiKeyReadScope = OPERATOR, expiresAt?: Date) {
  return issueRootApiKey(config, issuer, { name: 'test-root', rootScope, expiresAt }, { now });
}

/** The key as every customer path and the root path see it. */
async function expectRootOnly({ config, authenticate, derive }: Setup, secret: string, rootScope: RootApiKeyScope) {
  await expect(authenticateApiKey(config, secret, { now })).resolves.toBeNull();
  await expect(authenticate(secret)).resolves.toBeNull();
  await expect(derive(secret)).rejects.toMatchObject({ code: 'AUTHFN_UNAUTHENTICATED' });
  await expect(authenticateRootApiKey(config, secret, { now })).resolves.toMatchObject({ type: 'root-key', rootScope });
}

describe.each(['memory', 'sqlite'] as const)('root keys on %s', (kind) => {
  it('issues, reads, rotates and revokes a tenant key through the routes and returns each secret once', async () => {
    const context = await setup({ database: createDatabase(kind) });
    const { config, events, ada } = context;
    const request = await signInToApiKeys(config, ada);
    const rootScope = tenantOf(ada.id);
    const issued = await request('/root', {
      method: 'POST',
      body: JSON.stringify({ name: 'verifier', rootScope: { type: 'tenant', externalIdentity: 'org_one' } })
    });
    expect(issued.status).toBe(201);
    const { keyId, secret } = issued.body.data;
    expect(issued.body.data).toEqual({ keyId, secret, secretReturnedOnce: true });
    await expectRootOnly(context, secret, rootScope);
    const principal = await authenticateRootApiKey(config, secret, { now });
    // Nothing a session consumer could read as an actor, a grant or a credential.
    expect(principal).toEqual({ type: 'root-key', keyId, rootScope, expiresAt: undefined });

    const rotated = await request(`/${keyId}/rotate`, { method: 'POST' });
    expect(rotated.status).toBe(201);
    const next = rotated.body.data;
    await expectRootOnly(context, next.secret, rootScope);
    await expectRootOnly(context, secret, rootScope);

    const listed = await request('');
    expect(listed.body.data.keys).toEqual([
      expect.objectContaining({ id: keyId, name: 'verifier', role: 'root', rootScope, replacedByKeyId: next.keyId }),
      expect.objectContaining({ id: next.keyId, name: 'verifier', role: 'root', rootScope, replacesKeyId: keyId })
    ]);
    const detail = await request(`/${next.keyId}`);
    expect(detail.body.data.key).toMatchObject({ role: 'root', rootScope, displayPrefix: next.secret.slice(0, 14) });

    expect((await request(`/${keyId}`, { method: 'DELETE' })).status).toBe(200);
    await expect(authenticateRootApiKey(config, secret, { now })).rejects.toMatchObject(REVOKED);
    await expect(authenticateApiKey(config, secret, { now })).resolves.toBeNull();
    await expectRootOnly(context, next.secret, rootScope);

    expect(events.filter(({ type }) => type.startsWith('authfn.api_key.'))).toMatchObject([
      { type: 'authfn.api_key.created', actorId: ada.id, metadata: { keyId, role: 'root', scopes: [] } },
      { type: 'authfn.api_key.rotated', metadata: { keyId, replacedByKeyId: next.keyId, role: 'root', scopes: [] } },
      { type: 'authfn.api_key.revoked', metadata: { keyId } }
    ]);
    const rows = [await findApiKeyById(config, keyId), await findApiKeyById(config, next.keyId)];
    for (const hidden of [secret, next.secret]) {
      expect(JSON.stringify([listed.text, detail.text, events, rows])).not.toContain(hidden);
      expect(JSON.stringify([listed.text, detail.text, events])).not.toContain(hashSecret(hidden));
    }
  });

  it('binds an installation key to the namespace and keeps it so when it is rotated', async () => {
    const context = await setup({ database: createDatabase(kind) });
    const old = await issueRoot(context, { type: 'installation' });
    const next = await rotateApiKey(context.config, OPERATOR, old.keyId, {}, { now });
    for (const { secret } of [old, next]) await expectRootOnly(context, secret, { type: 'installation' });
    await revokeApiKeyById(context.config, next.keyId);
    await expect(authenticateRootApiKey(context.config, next.secret)).rejects.toMatchObject(REVOKED);
  });

  it('never accepts a customer key as a root key, also after it is changed or rotated', async () => {
    const { config, ada, issue, authenticate } = await setup({ database: createDatabase(kind) });
    const scope = { userId: ada.id };
    const customer = await issue(ada.id);
    const identified = await createApiKey(config, {
      userId: null, name: 'test-key', externalIdentity: 'org_one', scopes: ['*'], metadata: { role: 'root', rootScope: { type: 'installation' } }
    }, { now, secretPrefix: 'ak_root' });
    const forged = { name: 'root', role: 'root', rootScope: { type: 'installation' } } as never;
    await expect(updateApiKey(config, scope, customer.keyId, forged)).rejects.toMatchObject(INVALID);
    const rotated = await rotateApiKey(config, scope, customer.keyId, {}, { now });
    await expect(rotateApiKey(config, scope, rotated.keyId, { rootScope: { type: 'installation' } } as never)).rejects.toMatchObject(INVALID);
    const request = await signInToApiKeys(config, ada);
    const ignored = await request('', { method: 'POST', body: JSON.stringify({ role: 'root', rootScope: { type: 'installation' } }) });

    for (const { keyId, secret } of [customer, identified, rotated, ignored.body.data]) {
      await expect(authenticateRootApiKey(config, secret, { now })).resolves.toBeNull();
      // Not even with the text that is stored for a root key, or its own stored hash.
      for (const text of [`root-tenant:${secret}`, `root-installation:${hashSecret(secret)}`, hashSecret(secret)]) {
        await expect(authenticateRootApiKey(config, text, { now })).resolves.toBeNull();
      }
      await expect(authenticate(secret)).resolves.toMatchObject({ type: 'api-key' });
      await expect(getApiKey(config, OPERATOR, keyId)).resolves.toMatchObject({ role: 'customer', rootScope: null });
    }
  });
});

describe('root key authority', () => {
  it('stays in its installation when two of them share the tables', async () => {
    const context = await setup({ database: wrapWithRowLevelNamespace(createDatabase('memory'), { enabled: true, columnName: '__ns', mandatory: true }) });
    const { secret } = await issueRoot(context, { type: 'installation' });
    await expect(authenticateRootApiKey(context.config, secret, { now })).resolves.toMatchObject({ type: 'root-key' });
    await expect(authenticateRootApiKey({ ...context.config, namespace: 'other' }, secret, { now })).resolves.toBeNull();
  });

  it('manages no key by presenting itself, its own included', async () => {
    const context = await setup();
    const { config, ada, issue } = context;
    const root = await issueRoot(context, tenantOf(ada.id));
    const installation = await issueRoot(context, { type: 'installation' });
    const customer = await issue(ada.id);
    const before = (await listApiKeys(config, OPERATOR)).keys;
    const request = await signInToApiKeys(config, ada);
    for (const secret of [root.secret, installation.secret]) {
      for (const scheme of ['Bearer', 'Api-Key']) {
        const call = (path: string, method: string, body?: unknown) => request(path, {
          method, body: body && JSON.stringify(body), headers: { cookie: '', authorization: `${scheme} ${secret}` }
        });
        const answers = [
          await call('', 'GET'),
          await call('', 'POST', { name: 'new' }),
          await call('/root', 'POST', { rootScope: { type: 'tenant', externalIdentity: 'org_one' } })
        ];
        for (const keyId of [root.keyId, installation.keyId, customer.keyId]) {
          answers.push(
            await call(`/${keyId}`, 'GET'),
            await call(`/${keyId}`, 'PATCH', { name: 'changed' }),
            await call(`/${keyId}/disable`, 'POST'),
            await call(`/${keyId}/enable`, 'POST'),
            await call(`/${keyId}/rotate`, 'POST'),
            await call(`/${keyId}`, 'DELETE')
          );
        }
        expect(answers.map(({ status }) => status)).toEqual(answers.map(() => 401));
      }
    }
    expect((await listApiKeys(config, OPERATOR)).keys).toEqual(before);
  });

  it('refuses a key that is disabled, expired, revoked meanwhile, or whose owner cannot act', async () => {
    const context = await setup();
    const { config, ada } = context;
    const scope = { userId: ada.id };
    const { keyId, secret } = await issueRoot(context, tenantOf(ada.id), scope, new Date(NOW.getTime() + DAY));
    await setApiKeyEnabled(config, scope, keyId, false);
    await expect(authenticateRootApiKey(config, secret, { now })).resolves.toBeNull();
    await setApiKeyEnabled(config, scope, keyId, true);
    await expect(authenticateRootApiKey(config, secret, { now })).resolves.toMatchObject({ expiresAt: new Date(NOW.getTime() + DAY) });
    await expect(authenticateRootApiKey(config, secret, { now: () => new Date(NOW.getTime() + DAY) })).resolves.toBeNull();

    const user = { model: 'users', where: [{ field: 'id', operator: 'eq' as const, value: ada.id }], namespace: 'authfn' };
    await config.database.update({ ...user, data: { metadata: { disabled: true } } });
    await expect(authenticateRootApiKey(config, secret, { now })).resolves.toBeNull();
    await config.database.update({ ...user, data: { metadata: {} } });

    const racing = aroundNextWrite(context, 'before', () => revokeApiKeyById(config, keyId, scope));
    await expect(authenticateRootApiKey(racing, secret, { now })).rejects.toMatchObject(REVOKED);
  });

  it('keeps the hash of a presented secret out of the error of a failed lookup', async () => {
    const context = await setup();
    const { secret, record } = await issueRoot(context, tenantOf(null));
    const failing = {
      ...context.config,
      database: {
        ...context.config.database,
        findOne: async ({ where }: { where: unknown }) => { throw Object.assign(new Error(JSON.stringify(where)), { code: 'ER_NO_SUCH_TABLE' }); }
      } as never
    };
    for (const authenticate of [authenticateRootApiKey, authenticateApiKey]) {
      const error = await authenticate(failing, secret).then(() => null, (thrown) => thrown);
      expect(error).toMatchObject({ code: 'AUTHFN_INTERNAL_ERROR', status: 500, cause: { message: 'ER_NO_SUCH_TABLE' } });
      expect(inspect(error, { depth: 9 })).not.toContain(hashSecret(secret));
    }
    expect(record.secretHash).toContain(hashSecret(secret));
  });

  it('covers nothing when the stored row does not fit its kind', async () => {
    const context = await setup();
    const { config, ada } = context;
    const tenant = await issueRoot(context, tenantOf(null));
    const installation = await issueRoot(context, { type: 'installation' });
    // As with an ORM model that has no external identity column, or an edit made in the database.
    for (const [{ keyId, secret }, data] of [
      [tenant, { externalIdentity: null }], [installation, { externalIdentity: 'org_one' }], [installation, { externalIdentity: null, userId: ada.id }]
    ] as const) {
      await config.database.update({ model: 'api_keys', where: [{ field: 'id', operator: 'eq', value: keyId }], data, namespace: 'authfn' });
      await expect(authenticateRootApiKey(config, secret, { now })).resolves.toBeNull();
      await expect(getApiKey(config, OPERATOR, keyId)).resolves.toMatchObject({ role: 'root', rootScope: null });
    }
  });
});

describe('root key scope', () => {
  it('is issued only inside the issuer\'s own scope, with the 404 of a missing key', async () => {
    const context = await setup();
    const { config, ada, bob } = context;
    const refused: Array<[ApiKeyReadScope, RootApiKeyScope]> = [
      [{ userId: ada.id }, tenantOf(bob.id)],
      [{ userId: ada.id }, tenantOf(null)],
      [{ userId: ada.id }, { type: 'installation' }],
      [{ operator: true, userId: ada.id }, tenantOf(bob.id)],
      [{ operator: true, userId: ada.id }, { type: 'installation' }],
      [{ operator: true, userId: null }, tenantOf(ada.id)],
      [{ operator: true, userId: null }, { type: 'installation' }]
    ];
    for (const [issuer, rootScope] of refused) {
      await expect(issueRoot(context, rootScope, issuer)).rejects.toMatchObject(NOT_FOUND);
    }
    const request = await signInToApiKeys(config, ada);
    for (const rootScope of [tenantOf(bob.id), tenantOf(null), { type: 'installation' }]) {
      expect(await request('/root', { method: 'POST', body: JSON.stringify({ rootScope }) }))
        .toMatchObject({ status: 404, body: { error: { code: 'AUTHFN_NOT_FOUND' } } });
    }
    expect((await listApiKeys(config, OPERATOR)).keys).toEqual([]);
    for (const issuer of [{ userId: ada.id }, { operator: true, userId: ada.id }, OPERATOR] as const) {
      await expect(issueRoot(context, tenantOf(ada.id), issuer)).resolves.toMatchObject({ record: { userId: ada.id } });
    }
    await expect(issueRoot(context, tenantOf(null), { operator: true, userId: null })).resolves.toMatchObject({ record: { userId: null } });
    const unowned = { operator: true, userId: null } as const;
    const [{ id }] = (await listApiKeys(config, unowned)).keys;
    await expect(revokeApiKeyById(config, id, { scope: unowned })).resolves.toMatchObject({ revokedAt: expect.any(Date) });
  });

  it('refuses a scope or a request that is not exactly one tenant or the installation', async () => {
    const context = await setup();
    const { config, ada } = context;
    const request = await signInToApiKeys(config, ada);
    for (const rootScope of [
      undefined, null, 'installation', [], {}, { type: 'root' }, { type: 'installation', userId: ada.id },
      { type: 'tenant' }, { type: 'tenant', userId: ada.id }, { type: 'tenant', userId: '', externalIdentity: 'org_one' },
      { type: 'tenant', userId: ada.id, externalIdentity: ' ' }, { type: 'tenant', userId: ada.id, externalIdentity: null },
      { type: 'tenant', userId: ada.id, externalIdentity: 'org_one', namespace: 'other' }
    ]) {
      await expect(issueRoot(context, rootScope as never)).rejects.toMatchObject(INVALID);
      expect((await request('/root', { method: 'POST', body: JSON.stringify({ rootScope }) })).status).toBe(400);
    }
    const rootScope = { type: 'tenant', externalIdentity: 'org_one' };
    for (const body of [null, [], { rootScope, scopes: ['*'] }, { rootScope, userId: ada.id }, { rootScope, expiresAt: 5 },
      { rootScope, expiresAt: 'soon' }, { rootScope, metadata: 'text' }, { rootScope, name: '' }]) {
      expect((await request('/root', { method: 'POST', body: JSON.stringify(body) })).status).toBe(400);
    }
    await expect(issueRoot(context, tenantOf(ada.id), { userId: '' })).rejects.toMatchObject(INVALID);
    expect((await listApiKeys(config, OPERATOR)).keys).toEqual([]);
  });

  it('is reached only from the scope that could issue it, and no update changes it', async () => {
    const context = await setup();
    const { config, ada, bob } = context;
    const tenant = await issueRoot(context, tenantOf(ada.id));
    const installation = await issueRoot(context, { type: 'installation' });
    const foreign: Array<[string, ApiKeyReadScope]> = [
      [tenant.keyId, { userId: bob.id }], [tenant.keyId, { operator: true, userId: null }],
      [installation.keyId, { userId: ada.id }], [installation.keyId, { operator: true, userId: null }]
    ];
    for (const [keyId, scope] of foreign) {
      await expect(getApiKey(config, scope, keyId)).rejects.toMatchObject(NOT_FOUND);
      await expect(updateApiKey(config, scope, keyId, { name: 'changed' })).rejects.toMatchObject(NOT_FOUND);
      await expect(setApiKeyEnabled(config, scope, keyId, false)).rejects.toMatchObject(NOT_FOUND);
      await expect(rotateApiKey(config, scope, keyId)).rejects.toMatchObject(NOT_FOUND);
      await expect(revokeApiKeyById(config, keyId, { scope })).rejects.toMatchObject(NOT_FOUND);
      expect((await listApiKeys(config, scope)).keys.map(({ id }) => id)).not.toContain(keyId);
    }

    const { keyId } = tenant;
    const stored = await findApiKeyById(config, keyId);
    for (const changes of [
      { role: 'customer' }, { rootScope: { type: 'installation' } }, { userId: null }, { externalIdentity: 'org_two' },
      { secretHash: 'test-hash' }, { scopes: ['*'] }
    ]) {
      await expect(updateApiKey(config, OPERATOR, keyId, { name: 'changed', ...changes } as never)).rejects.toMatchObject(INVALID);
      await expect(rotateApiKey(config, OPERATOR, keyId, changes as never)).rejects.toMatchObject(INVALID);
    }
    // An inherited value is no field of an update.
    const inherited = Object.assign(Object.create({ scopes: ['*'] }), { name: 'test-root' });
    expect((await updateApiKey(config, OPERATOR, keyId, inherited, { now })).scopes).toBeUndefined();
    expect(await findApiKeyById(config, keyId)).toEqual(stored);
    await expect(revokeApiKeyById(config, keyId, { userId: ada.id, scope: OPERATOR })).rejects.toMatchObject(INVALID);
    await expect(updateApiKey(config, { userId: ada.id }, keyId, { name: 'renamed', metadata: { team: 'one' } }))
      .resolves.toMatchObject({ name: 'renamed', role: 'root', rootScope: tenantOf(ada.id) });
  });

  it('lets one of several concurrent rotations win and never links or issues a customer key', async () => {
    const context = await setup({ database: createDatabase('sqlite') });
    const { config, ada } = context;
    const { keyId } = await issueRoot(context, tenantOf(ada.id));
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => rotateApiKey(config, { userId: ada.id }, keyId, {}, { now })));
    const won = results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
    expect(won).toHaveLength(1);
    for (const result of results) if (result.status === 'rejected') expect(result.reason).toMatchObject(CONFLICT);
    await expectRootOnly(context, won[0]!.secret, tenantOf(ada.id));
    expect((await listApiKeys(config, OPERATOR)).keys.map(({ role }) => role)).toEqual(['root', 'root']);
  });

  it('needs what creating a key needs: a recent sign-in and an allowed lifetime', async () => {
    const { config, clock, ada } = await setup({ plugin: { recentAuthenticationSeconds: 600, defaultExpiresInSeconds: 60, maxExpiresInSeconds: 120 } });
    clock.value = Date.now();
    const request = await signInToApiKeys(config, ada);
    const issue = (body = {}, headers = {}) => request('/root', {
      method: 'POST', headers, body: JSON.stringify({ rootScope: { type: 'tenant', externalIdentity: 'org_one' }, ...body })
    });
    expect((await issue({}, { 'x-authfn-csrf': 'test-wrong-csrf' })).status).toBe(403);
    expect((await issue({ expiresAt: new Date(clock.value + 121_000) })).status).toBe(400);
    const { body } = await issue();
    expect((await findApiKeyById(config, body.data.keyId))!.expiresAt).toEqual(new Date(clock.value + 60_000));
    clock.value += 601_000;
    expect((await issue()).body.error.code).toBe('AUTHFN_REAUTHENTICATION_REQUIRED');
  });
});
