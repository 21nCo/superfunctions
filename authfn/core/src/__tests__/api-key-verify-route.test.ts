import { describe, expect, it } from 'vitest';
import { wrapWithRowLevelNamespace } from '@superfunctions/db';
import {
  createApiKey,
  findApiKeyById,
  issueRootApiKey,
  revokeApiKeyById,
  setApiKeyEnabled,
  type RootApiKeyScope
} from '../core/api-keys.js';
import { createInMemoryAuthFnRoutingReplayStore } from '../core/gateway-routing.js';
import { authFnMultiRegionEnvironment } from '../core/regions.js';
import { hashSecret, issueSession } from '../core/sessions.js';
import type { AuthFnRuntimeConfig, AuthFnServer } from '../index.js';
import { createDatabase, NOW, setup, signInToApiKeys, type Setup } from './api-key-helpers.js';
import { AUTHORITY, createHarness, keyring, placement } from './gateway-harness.js';
import { createTestServer } from './test-server.js';

const LATER = new Date(NOW.getTime() + 86_400_000);
const OPERATOR = { operator: true } as const;
const INSTALLATION: RootApiKeyScope = { type: 'installation' };
const PRIVATE_NAME = 'test-private-name';
const PRIVATE_NOTE = 'test-private-metadata';
const now = () => NOW;

const tenantOf = (userId: string | null, externalIdentity = 'org_one'): RootApiKeyScope =>
  ({ type: 'tenant', userId, externalIdentity });

const issueRoot = (config: AuthFnRuntimeConfig, rootScope: RootApiKeyScope, expiresAt?: Date) =>
  issueRootApiKey(config, OPERATOR, { name: 'test-root', rootScope, expiresAt }, { now });

const issueCustomer = (config: AuthFnRuntimeConfig, userId: string | null, externalIdentity?: string, expiresAt = LATER) =>
  createApiKey(config, {
    userId, externalIdentity, name: PRIVATE_NAME, metadata: { note: PRIVATE_NOTE }, scopes: ['docs:read'], expiresAt
  }, { now });

const servers = new WeakMap<AuthFnRuntimeConfig, AuthFnServer>();

/** One server per config, as in a process: what a server remembers lasts from call to call. */
function serverOf(config: AuthFnRuntimeConfig): AuthFnServer {
  if (!servers.has(config)) servers.set(config, createTestServer(config));
  return servers.get(config)!;
}

/** Calls the route as a machine does: no cookie, the caller's key in the Authorization header. */
async function post(config: AuthFnRuntimeConfig, headers: Record<string, string>, body: string) {
  const response = await serverOf(config).router.handle(new Request('https://account.example.com/auth/api-keys/verify', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-request-id': 'test-request', ...headers }, body
  }));
  const text = await response.text();
  return { status: response.status, headers: response.headers, text, body: JSON.parse(text) };
}

const verify = (config: AuthFnRuntimeConfig, caller: string, candidate: string, scheme = 'Bearer') =>
  post(config, { authorization: `${scheme} ${caller}` }, JSON.stringify({ secret: candidate }));

const answer = (data: unknown) => ({ status: 200, body: { ok: true, data, requestId: 'test-request' } });
const REFUSED = {
  ok: false,
  error: { code: 'AUTHFN_UNAUTHENTICATED', message: 'A valid root key is required', retryable: false },
  requestId: 'test-request'
};

/** No secret, hash, display prefix or private field is in what the caller or an event sink sees. */
function expectNothingRaw({ events }: Setup, responses: Array<{ text: string }>, keys: Array<{ secret: string; record: { displayPrefix?: string | null } }>) {
  const visible = JSON.stringify([responses.map(({ text }) => text), events]);
  for (const { secret, record } of keys) {
    for (const hidden of [secret, hashSecret(secret), record.displayPrefix!]) expect(visible).not.toContain(hidden);
  }
  for (const hidden of [PRIVATE_NAME, PRIVATE_NOTE]) expect(visible).not.toContain(hidden);
}

describe.each(['memory', 'sqlite'] as const)('POST /auth/api-keys/verify on %s', (kind) => {
  it.each([
    ['tenant', 'Bearer'], ['installation', 'Api-Key']
  ] as const)('gives a %s root key every code for a key it covers', async (type, scheme) => {
    const context = await setup({ database: createDatabase(kind) });
    const { config, clock, ada, events } = context;
    const root = await issueRoot(config, type === 'tenant' ? tenantOf(ada.id) : INSTALLATION);
    const customer = await issueCustomer(config, ada.id, 'org_one');
    const { keyId, secret } = customer;
    const key = { keyId, userId: ada.id, externalIdentity: 'org_one', expiresAt: LATER.toISOString() };
    const call = (candidate = secret) => verify(config, root.secret, candidate, scheme);
    events.length = 0;

    const responses = [await call()];
    expect(responses[0]).toMatchObject(answer({ code: 'allowed', key, scopes: ['docs:read'] }));
    expect((await findApiKeyById(config, keyId))!.lastUsedAt).toEqual(NOW);
    await setApiKeyEnabled(config, OPERATOR, keyId, false, { now });
    responses.push(await call());
    clock.value = LATER.getTime();
    responses.push(await call());
    await revokeApiKeyById(config, keyId, { now });
    responses.push(await call(), await call('ak_test-unknown-key'));

    expect(responses.map(({ body }) => body.data)).toEqual([
      { code: 'allowed', key, scopes: ['docs:read'] }, { code: 'disabled', key }, { code: 'expired', key }, { code: 'revoked', key }, { code: 'invalid' }
    ]);
    for (const { status, headers } of responses) {
      expect(status).toBe(200);
      expect(headers.get('cache-control')).toBe('no-store');
      expect(headers.get('set-cookie')).toBeNull();
    }
    expect(events.filter(({ domain }) => domain === 'authfn')).toEqual(['allowed', 'disabled', 'expired', 'revoked', 'invalid'].map((outcome) => ({
      domain: 'authfn', component: 'authfn', type: 'authfn.api_key.verified', requestId: 'test-request', outcome,
      metadata: { rootKeyId: root.keyId, ...(outcome === 'invalid' ? {} : { keyId }) }
    })));
    expectNothingRaw(context, responses, [root, customer]);
  });

  it('refuses every caller but a root key that may act with one answer', async () => {
    const context = await setup({ database: createDatabase(kind) });
    const { config, ada, events } = context;
    const candidate = await issueCustomer(config, ada.id, 'org_one');
    const body = JSON.stringify({ secret: candidate.secret });
    const callers = {
      customer: await issueCustomer(config, ada.id, 'org_one'),
      unowned: await issueCustomer(config, null),
      revokedCustomer: await issueCustomer(config, ada.id),
      revoked: await issueRoot(config, INSTALLATION),
      disabled: await issueRoot(config, INSTALLATION),
      expired: await issueRoot(config, INSTALLATION, NOW),
      orphaned: await issueRoot(config, tenantOf('test-deleted-user'))
    };
    await revokeApiKeyById(config, callers.revoked.keyId);
    await revokeApiKeyById(config, callers.revokedCustomer.keyId);
    await setApiKeyEnabled(config, OPERATOR, callers.disabled.keyId, false);
    const session = await issueSession(config, {}, {
      request: new Request('https://account.example.com/auth/session'), userId: ada.id, methods: ['password']
    });
    const browser = await signInToApiKeys(config, ada);
    const before = await findApiKeyById(config, candidate.keyId);
    events.length = 0;

    const authorizations = [
      ...Object.values(callers).flatMap(({ secret }) => [`Bearer ${secret}`, `Api-Key ${secret}`]),
      `Bearer ${session.sessionToken}`, `Bearer ${candidate.secret}`, 'Bearer test-unknown', 'Bearer', `Basic ${btoa('test-user:test-password')}`, ''
    ];
    const responses = [await post(config, {}, body)];
    for (const authorization of authorizations) responses.push(await post(config, { authorization }, body));
    // The caller is refused before the body is looked at.
    responses.push(await post(config, {}, 'test-not-json'));
    for (const response of responses) {
      expect(response).toMatchObject({ status: 401 });
      expect(response.body).toEqual(REFUSED);
    }
    // A signed-in browser, with and without its CSRF token, and with a customer key of its own.
    for (const headers of [{}, { 'x-authfn-csrf': '' }, { authorization: `Bearer ${callers.customer.secret}` }]) {
      const response = await browser('/verify', { method: 'POST', body, headers });
      expect(response).toMatchObject({ status: 401, body: { error: REFUSED.error } });
      responses.push(response);
    }
    expect(events.filter(({ type }) => type === 'authfn.api_key.verified')).toEqual([]);
    expect(await findApiKeyById(config, candidate.keyId)).toEqual(before);
    expectNothingRaw(context, responses, [candidate, ...Object.values(callers)]);
  });

  it('answers a tenant root key for a key outside its tenant as for an unknown one', async () => {
    const context = await setup({ database: createDatabase(kind) });
    const { config, ada, bob, events } = context;
    const root = await issueRoot(config, tenantOf(ada.id));
    const outside = [
      await issueCustomer(config, ada.id, 'org_two'),
      await issueCustomer(config, bob.id, 'org_one'),
      await issueCustomer(config, null, 'org_one'),
      await issueCustomer(config, ada.id),
      await issueCustomer(config, bob.id, 'org_one', NOW),
      await issueCustomer(config, bob.id, 'org_one'),
      await issueRoot(config, INSTALLATION),
      root
    ];
    await revokeApiKeyById(config, outside[5]!.keyId);
    const rows = () => Promise.all(outside.slice(0, 6).map(({ keyId }) => findApiKeyById(config, keyId)));
    const before = await rows();
    events.length = 0;
    const responses = [];
    for (const candidate of ['ak_test-unknown-key', '', ...outside.map(({ secret }) => secret)]) {
      responses.push(await verify(config, root.secret, candidate));
    }
    expect(new Set(responses.map(({ status, text }) => `${status} ${text}`)))
      .toEqual(new Set([`200 ${JSON.stringify({ ok: true, data: { code: 'invalid' }, requestId: 'test-request' })}`]));
    expect(new Set(events.filter(({ domain }) => domain === 'authfn').map((event) => JSON.stringify(event))).size).toBe(1);
    expect(await rows()).toEqual(before);
    expectNothingRaw(context, responses, outside);
  });
});

describe('POST /auth/api-keys/verify', () => {
  it('stays in its installation when two of them share the tables', async () => {
    const database = wrapWithRowLevelNamespace(createDatabase('memory'), { enabled: true, columnName: '__ns', mandatory: true });
    const { config } = await setup({ database });
    const other = { ...config, namespace: 'other' };
    const [root, otherRoot, tenantRoot] = [await issueRoot(config, INSTALLATION), await issueRoot(other, INSTALLATION), await issueRoot(config, tenantOf(null))];
    const [own, foreign] = [await issueCustomer(config, null, 'org_one'), await issueCustomer(other, null, 'org_one')];
    for (const { secret } of [root, tenantRoot]) {
      expect((await verify(config, secret, own.secret)).body.data).toMatchObject({ code: 'allowed', key: { keyId: own.keyId } });
      expect((await verify(config, secret, foreign.secret)).body.data).toEqual({ code: 'invalid' });
      // The other installation does not know this root key at all.
      expect(await verify(other, secret, foreign.secret)).toMatchObject({ status: 401, body: REFUSED });
    }
    expect((await verify(other, otherRoot.secret, foreign.secret)).body.data).toMatchObject({ code: 'allowed' });
  });

  it('reads no cookie: a session beside a root key adds and changes nothing', async () => {
    const { config, ada } = await setup();
    const root = await issueRoot(config, tenantOf(ada.id));
    const { secret } = await issueCustomer(config, ada.id);
    const browser = await signInToApiKeys(config, ada);
    const response = await browser('/verify', {
      method: 'POST', body: JSON.stringify({ secret }), headers: { authorization: `Bearer ${root.secret}`, 'x-authfn-csrf': 'test-wrong-csrf' }
    });
    expect(response).toMatchObject({ status: 200, body: { data: { code: 'invalid' } } });
  });

  it('covers a key created through POST /auth/api-keys only with an installation root key: it names no tenant', async () => {
    const { config, ada } = await setup();
    const browser = await signInToApiKeys(config, ada);
    const { body: { data } } = await browser('', { method: 'POST', body: JSON.stringify({ name: 'test-key' }) });
    const [tenant, installation] = [await issueRoot(config, tenantOf(ada.id)), await issueRoot(config, INSTALLATION)];
    expect((await verify(config, tenant.secret, data.secret)).body.data).toEqual({ code: 'invalid' });
    expect((await verify(config, installation.secret, data.secret)).body.data)
      .toMatchObject({ code: 'allowed', key: { keyId: data.keyId, externalIdentity: null } });
  });

  it('refuses a malformed body without repeating any of it', async () => {
    const context = await setup();
    const { config, events } = context;
    const root = await issueRoot(config, INSTALLATION);
    const customer = await issueCustomer(config, null);
    const { secret } = customer;
    events.length = 0;
    const responses = [];
    for (const body of [
      '', secret, `{"secret":${secret}}`, `{"secret":"${secret}"`, JSON.stringify(secret), 'null', '[]', '{}',
      JSON.stringify([secret]), JSON.stringify({ [secret]: true }), JSON.stringify({ secret: [secret] }), '{"secret":null}',
      JSON.stringify({ secret, [secret]: 1 }), JSON.stringify({ secret, rootScope: INSTALLATION })
    ]) {
      const response = await post(config, { authorization: `Bearer ${root.secret}` }, body);
      expect(response).toMatchObject({ status: 400, body: { error: { code: 'AUTHFN_VALIDATION_ERROR' } } });
      expect(response.text).toBe(responses[0]?.text ?? response.text);
      // The parser's message can quote only the start of the key.
      expect(JSON.stringify([response.text, events])).not.toContain(secret.slice(0, 5));
      responses.push(response);
    }
    expect(events.filter(({ type }) => type === 'authfn.api_key.verified')).toEqual([]);
    expectNothingRaw(context, responses, [root, customer]);
  });

  it('sends no database counts or timings, which would tell a refused root key from an unknown one', async () => {
    const { config, ada } = await setup();
    const root = await issueRoot(config, tenantOf(ada.id));
    const orphaned = await issueRoot(config, tenantOf('test-deleted-user'));
    const { secret } = await issueCustomer(config, ada.id, 'org_one');
    for (const [caller, status] of [[root.secret, 200], [orphaned.secret, 401], ['ak_test-unknown-key', 401]] as const) {
      const { status: answered, headers } = await verify(config, caller, secret);
      expect(answered).toBe(status);
      const names: string[] = [];
      headers.forEach((_value, name) => names.push(name));
      expect(names.sort()).toEqual(['content-type', 'x-request-id', ...(status === 200 ? ['cache-control'] : [])].sort());
    }
  });

  it('lets a gateway follow a root key that its own resolver routes to another cell', async () => {
    const { config } = await setup();
    const root = await issueRoot(config, INSTALLATION);
    const { secret } = await issueCustomer(config, null);
    const servers = new Map<string, AuthFnServer>();
    const called: string[] = [];
    const { directory, send } = createHarness(placement('us-east-1', 1), {
      resolveIdentity: () => ({ identityKey: 'person:ada' }),
      dispatch: async (regionId, request) => {
        called.push(regionId);
        return servers.get(regionId)!.router.handle(request);
      }
    });
    for (const regionId of ['us-east-1', 'eu-west-1']) {
      servers.set(regionId, createTestServer({
        ...config,
        plugins: [...config.plugins, { name: 'multiRegion' }],
        environment: authFnMultiRegionEnvironment({
          routing: {
            mode: 'gateway',
            publicAuthority: AUTHORITY,
            placementDirectory: directory,
            identityKeyForIdentifier: (identifier) => identifier,
            identityKeyForUserId: (userId) => userId,
            cell: { regionId, audience: `cell:${regionId}`, keyring, replayStore: createInMemoryAuthFnRoutingReplayStore() }
          }
        })
      }));
    }
    const call = async () => {
      const response = await send('/auth/api-keys/verify', [['authorization', `Bearer ${root.secret}`]], { method: 'POST', body: JSON.stringify({ secret }) });
      return { status: response.status, body: await response.json() };
    };
    const allowed = { status: 200, body: { data: { code: 'allowed' } } };
    expect(await call()).toMatchObject(allowed);
    await directory.compareAndSet({ identityKey: 'person:ada', expectedEpoch: 1, expectedState: 'active', placement: placement('eu-west-1', 2) });
    // The first cell refuses the cached placement, and its signed answer sends the gateway to the second.
    expect(await call()).toMatchObject(allowed);
    expect(called).toEqual(['us-east-1', 'us-east-1', 'eu-west-1']);
  });

  it('reports a failed lookup of the caller as an internal error, not as a refusal', async () => {
    const context = await setup();
    const { config, events } = context;
    const root = await issueRoot(config, INSTALLATION);
    events.length = 0;
    const database = new Proxy(config.database, {
      get: (target, property) => property !== 'findOne' ? Reflect.get(target, property) : async (params: unknown) => {
        throw new Error(JSON.stringify(params));
      }
    });
    const response = await verify({ ...config, database }, root.secret, 'ak_test-unknown-key');
    expect(response).toMatchObject({ status: 500, body: { error: { code: 'AUTHFN_INTERNAL_ERROR' } } });
    expectNothingRaw(context, [response], [root]);
  });
});
