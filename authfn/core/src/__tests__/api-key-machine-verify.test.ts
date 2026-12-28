import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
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
  type CreateApiKeyInput,
  type RootApiKeyScope
} from '../core/api-keys.js';
import { requireScopes } from '../core/scopes.js';
import { hashSecret } from '../core/sessions.js';
import type { AuthFnRuntimeConfig } from '../index.js';
import { aroundNextWrite, createDatabase, NOW, openSqlite, setup, type Setup, type TestDatabase } from './api-key-helpers.js';

const DAY = 86_400_000;
const LATER = new Date(NOW.getTime() + DAY);
const OPERATOR = { operator: true } as const;
const INSTALLATION: RootApiKeyScope = { type: 'installation' };
const NAME = 'test-private-name';
const METADATA = { note: 'test-private-metadata' };
const now = () => NOW;

const tenantOf = (userId: string | null, externalIdentity = 'org_one'): RootApiKeyScope =>
  ({ type: 'tenant', userId, externalIdentity });

/** Verifies as the holder of a new root key does: that key is authenticated first. */
async function verifierOf({ config }: Setup, rootScope: RootApiKeyScope) {
  const issued = await issueRootApiKey(config, OPERATOR, { name: 'test-root', rootScope }, { now });
  const root = (await authenticateRootApiKey(config, issued.secret, { now }))!;
  return {
    ...issued,
    verify: (secret: string, options: { config?: AuthFnRuntimeConfig; now?: () => Date } = {}) =>
      verifyApiKey(options.config ?? config, root, secret, { now: options.now ?? now, requestId: 'test-request' })
  };
}

function issueCustomer({ config }: Setup, input: Pick<CreateApiKeyInput, 'userId'> & Partial<CreateApiKeyInput>) {
  return createApiKey(config, {
    name: NAME, externalIdentity: 'org_one', scopes: ['docs:read'], metadata: METADATA, expiresAt: LATER, ...input
  }, { now });
}

const event = (outcome: string, rootKeyId: string, keyId?: string) => ({
  domain: 'authfn',
  type: 'authfn.api_key.verified',
  requestId: 'test-request',
  outcome,
  metadata: keyId === undefined ? { rootKeyId } : { rootKeyId, keyId }
});

function setUser(database: TestDatabase, id: string, metadata: Record<string, unknown>) {
  return database.update({ model: 'users', where: [{ field: 'id', operator: 'eq', value: id }], data: { metadata }, namespace: 'authfn' });
}

describe.each(['memory', 'sqlite'] as const)('verifyApiKey on %s', (kind) => {
  const start = () => setup({ database: createDatabase(kind) });

  it.each(['tenant', 'installation'] as const)('gives each state its code and only the safe fields to a %s root key', async (type) => {
    const context = await start();
    const { config, ada, events } = context;
    const root = await verifierOf(context, type === 'tenant' ? tenantOf(ada.id) : INSTALLATION);
    const { keyId, secret, record } = await issueCustomer(context, { userId: ada.id });
    const key = { keyId, userId: ada.id, externalIdentity: 'org_one', expiresAt: LATER };
    const scope = { userId: ada.id };
    events.length = 0;

    const results = [await root.verify(secret)];
    expect(results[0]).toEqual({ code: 'allowed', key, scopes: ['docs:read'] });
    await setApiKeyEnabled(config, scope, keyId, false, { now });
    results.push(await root.verify(secret));
    expect(results[1]).toEqual({ code: 'disabled', key });
    // Disabled as well as expired, then revoked as well.
    results.push(await root.verify(secret, { now: () => LATER }));
    expect(results[2]).toEqual({ code: 'expired', key });
    await revokeApiKeyById(config, keyId, { ...scope, now });
    results.push(await root.verify(secret, { now: () => LATER }));
    expect(results[3]).toEqual({ code: 'revoked', key });
    results.push(await root.verify('ak_test-unknown-key'));
    expect(results[4]).toEqual({ code: 'invalid' });

    expect(events).toEqual([
      ...['allowed', 'disabled', 'expired', 'revoked'].map((code) => event(code, root.keyId, keyId)),
      event('invalid', root.keyId)
    ]);
    const visible = inspect([results, events], { depth: 9 });
    for (const hidden of [secret, hashSecret(secret), root.secret, hashSecret(root.secret), record.displayPrefix!, NAME, METADATA.note]) {
      expect(visible).not.toContain(hidden);
    }
  });

  it('marks an allowed key as used, and changes nothing about a refused one', async () => {
    const context = await start();
    const { config, ada } = context;
    const { verify } = await verifierOf(context, INSTALLATION);
    const { keyId, secret } = await issueCustomer(context, { userId: ada.id });
    const used = new Date(NOW.getTime() + 1_000);
    await verify(secret, { now: () => used });
    expect(await findApiKeyById(config, keyId)).toMatchObject({ lastUsedAt: used, updatedAt: used });
    await setApiKeyEnabled(config, OPERATOR, keyId, false, { now });
    const before = await findApiKeyById(config, keyId);
    for (const at of [used, LATER]) await verify(secret, { now: () => at });
    await revokeApiKeyById(config, keyId, { now: () => NOW });
    const revoked = await findApiKeyById(config, keyId);
    await verify(secret, { now: () => used });
    expect(await findApiKeyById(config, keyId)).toEqual(revoked);
    expect(revoked).toEqual({ ...before, revokedAt: NOW });
  });

  it('answers for a key outside the scope exactly as for a missing one and does not touch it', async () => {
    const context = await start();
    const { config, ada, bob, events } = context;
    const adaRoot = await verifierOf(context, tenantOf(ada.id));
    const unownedRoot = await verifierOf(context, tenantOf(null));
    const installationRoot = await verifierOf(context, INSTALLATION);
    const customers = {
      ada: await issueCustomer(context, { userId: ada.id }),
      adaOther: await issueCustomer(context, { userId: ada.id, externalIdentity: 'org_two' }),
      adaCase: await issueCustomer(context, { userId: ada.id, externalIdentity: 'ORG_ONE' }),
      adaNone: await issueCustomer(context, { userId: ada.id, externalIdentity: undefined }),
      bob: await issueCustomer(context, { userId: bob.id }),
      unowned: await issueCustomer(context, { userId: null })
    };
    // A foreign key's state must not show either.
    const states = await Promise.all(['disabled', 'revoked', 'expired'].map(async (state) => {
      const key = await issueCustomer(context, { userId: bob.id, expiresAt: state === 'expired' ? NOW : LATER });
      if (state === 'disabled') await setApiKeyEnabled(config, OPERATOR, key.keyId, false);
      if (state === 'revoked') await revokeApiKeyById(config, key.keyId);
      return key;
    }));
    const { ada: own, adaOther, adaCase, adaNone, bob: foreign, unowned } = customers;
    const roots = [adaRoot, unownedRoot, installationRoot];
    const noKey = [
      ...roots.map(({ secret }) => secret),
      'ak_test-unknown-key', '', ' ', '\0', '\uD800', `${own.secret} `, own.keyId, hashSecret(own.secret), `root-tenant:${hashSecret(adaRoot.secret)}`,
      undefined as never, null as never, 5 as never, {} as never, [own.secret] as never
    ];
    const refused = [
      [adaRoot, [adaOther, adaCase, adaNone, foreign, unowned, ...states]],
      [unownedRoot, [own, adaOther, adaCase, adaNone, foreign, ...states]],
      [installationRoot, []]
    ] as const;
    const rows = () => Promise.all([...Object.values(customers), ...states, ...roots].map(({ keyId }) => findApiKeyById(config, keyId)));
    const before = await rows();
    for (const [root, keys] of refused) {
      for (const secret of [...keys.map((key) => key.secret), ...noKey]) {
        events.length = 0;
        expect(await root.verify(secret)).toEqual({ code: 'invalid' });
        expect(events).toEqual([event('invalid', root.keyId)]);
      }
    }
    expect(await rows()).toEqual(before);

    await expect(adaRoot.verify(own.secret)).resolves.toMatchObject({ code: 'allowed' });
    await expect(unownedRoot.verify(unowned.secret)).resolves.toMatchObject({ code: 'allowed', key: { userId: null } });
    for (const { keyId, secret } of Object.values(customers)) {
      await expect(installationRoot.verify(secret)).resolves.toMatchObject({ code: 'allowed', key: { keyId } });
    }
  });

  it('verifies a key stored before the newer columns existed as authenticateApiKey does', async () => {
    const context = await start();
    const { config, ada } = context;
    const installation = await verifierOf(context, INSTALLATION);
    const tenant = await verifierOf(context, tenantOf(ada.id));
    const secret = 'test-old-api-key';
    await config.database.create({
      model: 'api_keys',
      data: {
        id: 'key_old', userId: ada.id, name: NAME, secretHash: hashSecret(secret),
        scopes: ['docs:*', 'removed:read', 5], metadata: METADATA, createdAt: NOW, updatedAt: NOW
      },
      namespace: 'authfn'
    });
    const key = { keyId: 'key_old', userId: ada.id, externalIdentity: null, expiresAt: null };
    const session = await authenticateApiKey(config, secret, { now });
    expect(session).toMatchObject({ id: key.keyId, scopes: ['docs:*'] });
    const verified = await installation.verify(secret);
    expect(verified).toEqual({ code: 'allowed', key, scopes: session!.scopes });
    expect(() => requireScopes(verified as { scopes: string[] }, 'docs:write')).not.toThrow();
    // It names no tenant, so it belongs to none.
    await expect(tenant.verify(secret)).resolves.toEqual({ code: 'invalid' });
    await revokeApiKeyById(config, key.keyId);
    await expect(installation.verify(secret)).resolves.toEqual({ code: 'revoked', key });
  });

  it.each([
    ['disabled', (config: AuthFnRuntimeConfig, keyId: string) => setApiKeyEnabled(config, OPERATOR, keyId, false)],
    ['revoked', (config: AuthFnRuntimeConfig, keyId: string) => revokeApiKeyById(config, keyId)],
    ['expired', (config: AuthFnRuntimeConfig, keyId: string) => updateApiKey(config, OPERATOR, keyId, { expiresAt: NOW })]
  ] as const)('answers %s when that lands during the call', async (code, change) => {
    const context = await start();
    const { config, ada, events } = context;
    const root = await verifierOf(context, tenantOf(ada.id));
    const { keyId, secret } = await issueCustomer(context, { userId: ada.id });
    events.length = 0;
    const racing = aroundNextWrite(context, 'before', () => change(config, keyId));
    const result = await root.verify(secret, { config: racing });
    expect(result).toEqual({
      code, key: { keyId, userId: ada.id, externalIdentity: 'org_one', expiresAt: code === 'expired' ? NOW : LATER }
    });
    expect(events).toEqual([event(code, root.keyId, keyId)]);
  });
});

describe('verifyApiKey', () => {
  it('answers invalid for a foreign key whose row cannot be read', async () => {
    const context = await setup({ database: createDatabase('sqlite') });
    const { config, ada, bob, events } = context;
    const root = await verifierOf(context, tenantOf(ada.id));
    const { keyId, secret } = await issueCustomer(context, { userId: bob.id });
    // A stored text that is no JSON makes the adapter fail as soon as it decodes the row.
    openSqlite().prepare('UPDATE authfn_api_keys SET metadata = ? WHERE id = ?').run('test-not-json', keyId);
    await expect(findApiKeyById(config, keyId)).rejects.toThrow();
    events.length = 0;
    await expect(root.verify(secret)).resolves.toEqual({ code: 'invalid' });
    expect(events).toEqual([event('invalid', root.keyId)]);
  });

  it.each([
    ['revoked, and its owner deleted, before the owner is read', 'users', 'revoked'],
    ['deleted before its owner is read', 'users', 'invalid'],
    ['deleted before it is marked as used', 'api_keys', 'invalid']
  ] as const)('sees a key that is %s', async (_when, model, code) => {
    for (const kind of ['memory', 'sqlite'] as const) {
      const context = await setup({ database: createDatabase(kind) });
      const { config, ada, events } = context;
      const root = await verifierOf(context, INSTALLATION);
      const { keyId, secret } = await issueCustomer(context, { userId: ada.id });
      const remove = (table: string, id: string) =>
        config.database.delete({ model: table, where: [{ field: 'id', operator: 'eq', value: id }], namespace: 'authfn' });
      events.length = 0;
      let pending = true;
      const database = new Proxy(config.database, {
        get: (target, property) => property !== 'findOne' && property !== 'update' ? Reflect.get(target, property) : async (params: { model: string }) => {
          if (pending && params.model === model && (property === 'update' || model === 'users')) {
            pending = false;
            await (code === 'revoked' ? revokeApiKeyById(config, keyId) : remove('api_keys', keyId));
            if (model === 'users') await remove('users', ada.id);
          }
          return target[property](params as never);
        }
      });
      await expect(root.verify(secret, { config: { ...config, database } })).resolves.toMatchObject({ code });
      expect(events).toEqual([event(code, root.keyId, code === 'invalid' ? undefined : keyId)]);
    }
  });

  it('answers disabled while the owner cannot act, after the key\'s own state', async () => {
    const context = await setup();
    const { config, ada } = context;
    const { verify } = await verifierOf(context, INSTALLATION);
    const { keyId, secret } = await issueCustomer(context, { userId: ada.id });
    const orphan = await issueCustomer(context, { userId: 'test-deleted-user' });
    await expect(verify(orphan.secret)).resolves.toMatchObject({ code: 'disabled', key: { keyId: orphan.keyId } });
    await setUser(config.database, ada.id, { disabled: true });
    await expect(verify(secret)).resolves.toMatchObject({ code: 'disabled', key: { keyId } });
    await expect(verify(secret, { now: () => LATER })).resolves.toMatchObject({ code: 'expired' });
    expect((await findApiKeyById(config, keyId))!.lastUsedAt).toBeNull();
    await setUser(config.database, ada.id, {});
    await expect(verify(secret)).resolves.toMatchObject({ code: 'allowed' });
  });

  it('covers nothing for a scope of another shape', async () => {
    const context = await setup();
    const { secret } = await issueCustomer(context, { userId: null, externalIdentity: undefined });
    for (const rootScope of [undefined, null, {}, { type: 'root' }, { type: 'tenant' }, { type: 'tenant', userId: null }, { type: 'tenant', userId: null, externalIdentity: null }]) {
      await expect(verifyApiKey(context.config, { keyId: 'key_root', rootScope: rootScope as never }, secret, { now }))
        .resolves.toEqual({ code: 'invalid' });
    }
  });

  it.each([
    ['the full read', 'findOne'], ['the usage write', 'update']
  ] as const)('answers invalid for a key that leaves the scope before %s, and does not touch it', async (_when, method) => {
    const context = await setup({ database: createDatabase('sqlite') });
    const { config, ada, bob, events } = context;
    const root = await verifierOf(context, tenantOf(ada.id));
    const { keyId, secret } = await issueCustomer(context, { userId: ada.id });
    const readRow = () => openSqlite().prepare('SELECT * FROM authfn_api_keys WHERE id = ?').get(keyId);
    let moved: unknown;
    const database = new Proxy(config.database, {
      get: (target, property) => property !== method ? Reflect.get(target, property) : async (params: { model: string; select?: string[] }) => {
        if (params.model === 'api_keys' && !params.select && !moved) {
          // No AuthFn function moves a key; this is an edit made in the database, with metadata no adapter can decode.
          openSqlite().prepare('UPDATE authfn_api_keys SET user_id = ?, metadata = ? WHERE id = ?').run(bob.id, 'test-not-json', keyId);
          moved = readRow();
        }
        return target[method](params as never);
      }
    });
    events.length = 0;
    await expect(root.verify(secret, { config: { ...config, database } })).resolves.toEqual({ code: 'invalid' });
    expect(events).toEqual([event('invalid', root.keyId)]);
    expect(moved).toMatchObject({ user_id: bob.id });
    expect(readRow()).toEqual(moved);
  });

  it.each([
    ['key lookup', 'findOne', 'api_keys'], ['owner lookup', 'findOne', 'users'], ['write', 'update', 'api_keys']
  ] as const)('keeps the query of a failed %s out of the error and emits no result', async (_step, method, model) => {
    const context = await setup();
    const { config, ada, events } = context;
    const { verify } = await verifierOf(context, tenantOf(ada.id));
    const { secret } = await issueCustomer(context, { userId: ada.id });
    events.length = 0;
    const database = new Proxy(config.database, {
      get: (target, property) => property !== method ? Reflect.get(target, property) : async (params: { model: string }) => {
        if (params.model !== model) return target[method](params as never);
        throw Object.assign(new Error(JSON.stringify([params, hashSecret(secret)])), { code: 'ER_TEST' });
      }
    });
    const checked = verify(secret, { config: { ...config, database } });
    if (method === 'update' && config.apiKeyVerificationCache) {
      // The key is not marked as used, and the check stands.
      expect(await checked).toMatchObject({ code: 'allowed' });
      expect(events.map(({ type }) => type)).toEqual(['authfn.api_key.last_used_failed', 'authfn.api_key.verified']);
      for (const hidden of [secret, hashSecret(secret), ada.id]) expect(JSON.stringify(events)).not.toContain(hidden);
      return;
    }
    const error = await checked.then(() => null, (thrown) => thrown);
    expect(error).toMatchObject({ code: 'AUTHFN_INTERNAL_ERROR', status: 500, cause: { message: 'ER_TEST' } });
    const visible = inspect(error, { depth: 9 });
    for (const hidden of [secret, hashSecret(secret), ada.id]) expect(visible).not.toContain(hidden);
    expect(events).toEqual([]);
  });
});
