import { describe, expect, it, vi } from 'vitest';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import { authenticateApiKey, createApiKey, revokeApiKeyById } from '../core/api-keys.js';
import {
  AuthFnApiKeyRevokedError,
  AuthFnSessionExpiredError,
  AuthFnSessionRevokedError,
  AuthFnUnauthenticatedError
} from '../core/errors.js';
import type {
  AuthFnCanonicalGatewayOptions,
  AuthFnGatewayIdentity,
  AuthFnGatewayVerifiedCaller
} from '../core/gateway-routing.js';
import {
  AUTH,
  CLIENT_HEADERS,
  PLAIN_FIELDS,
  PUBLIC,
  RESOURCE,
  TRUST_ALL_REGIONS,
  callerFields,
  createHarness,
  placement
} from './gateway-harness.js';

const IDENTITY = 'x-authfn-caller-identity';
const KEY_ID = 'x-authfn-caller-key-id';
const SCOPES = 'x-authfn-caller-scopes';
const VERIFIED: [string, string][] = [
  [IDENTITY, 'user_ada'],
  [KEY_ID, 'key_ada'],
  [SCOPES, 'notes:read notes:write']
];

type Session = AuthFnGatewayVerifiedCaller['session'];

function verifiedCaller(session: Partial<Session> = {}, identityKey = 'person:ada'): AuthFnGatewayVerifiedCaller {
  return {
    identityKey,
    session: {
      actorId: 'user_ada',
      credential: { type: 'api-key', id: 'key_ada' },
      scopes: ['notes:read', 'notes:write'],
      ...session
    }
  };
}

/** The shared harness with both regions trusted and both resolvers answering `resolve`. */
function createForwardHarness(resolve: () => AuthFnGatewayIdentity | null | Promise<AuthFnGatewayIdentity | null>) {
  const resolveIdentity = vi.fn(async () => resolve());
  const overrides: Partial<AuthFnCanonicalGatewayOptions<string>> = {
    callerIdentity: TRUST_ALL_REGIONS,
    resolveIdentity,
    resourceRoutes: {
      classify: (request) => new URL(request.url).pathname === RESOURCE ? 'api' : null,
      resolveIdentity,
      challenge: () => new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer realm="test"' } })
    }
  };
  return { ...createHarness(placement('us-east-1', 1), overrides), resolveIdentity };
}

const sendForged = (harness: ReturnType<typeof createForwardHarness>, path: string, init?: RequestInit) =>
  harness.send(path, [...CLIENT_HEADERS, ...PLAIN_FIELDS], init);

describe('AuthFn canonical gateway verified caller identity', () => {
  it.each([AUTH, RESOURCE])('forwards the verified values in place of forged ones on %s', async (path) => {
    const harness = createForwardHarness(() => ({ identityKey: ' person:ada ', verifiedCaller: verifiedCaller() }));

    expect((await sendForged(harness, path)).status).toBe(200);

    expect(harness.dispatched).toHaveLength(1);
    expect(callerFields(harness.dispatched[0])).toEqual(VERIFIED);
  });

  it.each([AUTH, RESOURCE])('forwards the verified values on the retry after a stale placement on %s', async (path) => {
    const harness = createForwardHarness(() => ({ identityKey: 'person:ada', verifiedCaller: verifiedCaller() }));
    expect((await sendForged(harness, path)).status).toBe(200);
    await harness.directory.compareAndSet({
      identityKey: 'person:ada',
      expectedEpoch: 1,
      expectedState: 'active',
      placement: placement('eu-west-1', 2)
    });

    const response = await sendForged(harness, path, { method: 'POST', body: 'test-body' });

    expect(await response.json()).toEqual({ regionId: 'eu-west-1', body: 'test-body' });
    expect(harness.dispatched.map(callerFields)).toEqual([VERIFIED, VERIFIED, VERIFIED]);
  });

  it.each([AUTH, RESOURCE])('forwards no caller on %s when the resolver verified nothing', async (path) => {
    const harness = createForwardHarness(() => ({ identityKey: 'person:ada' }));

    expect((await sendForged(harness, path)).status).toBe(200);

    expect(harness.dispatched).toHaveLength(1);
    expect(callerFields(harness.dispatched[0])).toEqual([]);
  });

  it.each([
    ['no key ID for a user session', { credential: undefined, scopes: ['*'] }, [[IDENTITY, 'user_ada'], [SCOPES, '*']]],
    ['no scopes field for a key without scopes', { scopes: [] }, [[IDENTITY, 'user_ada'], [KEY_ID, 'key_ada']]],
    [
      'IDs that are not header-safe, encoded',
      { actorId: 'ada ü,\r\nx@example.com', credential: { type: 'api-key', id: 'key/1' }, scopes: ['notes:read'] },
      [[IDENTITY, 'ada%20%C3%BC%2C%0D%0Ax%40example.com'], [KEY_ID, 'key%2F1'], [SCOPES, 'notes:read']]
    ]
  ] as [string, Partial<Session>, [string, string][]][])('forwards %s', async (_label, session, fields) => {
    const harness = createForwardHarness(() => ({
      identityKey: 'person:ada',
      verifiedCaller: verifiedCaller(session)
    }));

    expect((await sendForged(harness, AUTH)).status).toBe(200);

    expect(callerFields(harness.dispatched[0])).toEqual(fields);
  });

  it.each([
    ['a failed verification', null],
    ['a caller of another routing identity', verifiedCaller({}, 'person:grace')],
    ['a caller without a routing identity', { session: verifiedCaller().session }],
    ['a caller without a session', { identityKey: 'person:ada', session: null }],
    ['an empty identity', verifiedCaller({ actorId: ' ' })],
    ['an identity with a lone surrogate', verifiedCaller({ actorId: 'ada\uD800' })],
    ['a credential without an ID', verifiedCaller({ credential: { type: 'api-key', id: '' } })],
    ['a null credential', verifiedCaller({ credential: null as never })],
    ['a credential that is not an API key', verifiedCaller({ credential: { type: 'oauth', id: 'key_ada' } as never })],
    ['a sparse scope list', verifiedCaller({ scopes: new Array<string>(1) })],
    ['missing scopes', verifiedCaller({ scopes: undefined })],
    ['a scope that would read as two', verifiedCaller({ scopes: ['notes:read notes:admin'] })],
    ['a scope with a line break', verifiedCaller({ scopes: ['notes:read\nnotes:admin'] })],
    ['an empty scope', verifiedCaller({ scopes: [''] })]
  ])('refuses %s and dispatches nothing', async (_label, caller) => {
    for (const path of [AUTH, RESOURCE]) {
      const harness = createForwardHarness(() => ({
        identityKey: 'person:ada',
        verifiedCaller: caller as AuthFnGatewayVerifiedCaller | null
      }));

      expect((await sendForged(harness, path, { method: 'POST', body: 'test-body' })).status).toBe(401);

      expect(harness.resolveIdentity).toHaveBeenCalledTimes(1);
      expect(harness.dispatched).toEqual([]);
    }
  });

  it('forwards no caller on a global route, even one the host classifies as a resource', async () => {
    const harness = createForwardHarness(() => ({ identityKey: 'person:ada', verifiedCaller: verifiedCaller() }));
    const claiming = createHarness(placement('us-east-1', 1), {
      callerIdentity: TRUST_ALL_REGIONS,
      resourceRoutes: {
        classify: () => 'api',
        resolveIdentity: harness.resolveIdentity,
        challenge: () => new Response(null, { status: 401 })
      }
    });

    for (const [{ send, dispatched }, path] of [[harness, PUBLIC], [claiming, '/.well-known/test']] as const) {
      expect((await send(path, [...CLIENT_HEADERS, ...PLAIN_FIELDS])).status).toBe(200);
      expect(dispatched).toHaveLength(1);
      expect(callerFields(dispatched[0])).toEqual([]);
    }
    expect(harness.resolveIdentity).not.toHaveBeenCalled();
  });

  it.each([
    ['revoked API key', new AuthFnApiKeyRevokedError(), 401],
    ['expired session', new AuthFnSessionExpiredError(), 401],
    ['revoked session', new AuthFnSessionRevokedError(), 401],
    ['unauthenticated caller', new AuthFnUnauthenticatedError(), 401],
    ['refusal from another copy of the package', Object.assign(new Error('test'), { code: 'AUTHFN_API_KEY_REVOKED' }), 401],
    ['verifier outage', new Error('test-outage'), 500]
  ])('dispatches nothing when a resource verifier throws for a(n) %s', async (_label, error, status) => {
    const harness = createForwardHarness(() => { throw error; });

    const response = await sendForged(harness, RESOURCE);

    expect(response.status).toBe(status);
    expect(response.headers.has('www-authenticate')).toBe(status === 401);
    expect(harness.dispatched).toEqual([]);
  });

  it('keeps the verified routing key when the region selector changes its copy', async () => {
    const { directory, dispatched, send } = createHarness(placement('us-east-1', 1), {
      callerIdentity: TRUST_ALL_REGIONS,
      resolveIdentity: () => ({
        identityKey: 'person:new',
        allowInitialPlacement: true,
        verifiedCaller: verifiedCaller({}, 'person:new')
      }),
      selectInitialRegion: ({ identity }) => {
        identity.identityKey = 'person:other';
        return 'us-east-1';
      }
    });

    expect((await send(AUTH, CLIENT_HEADERS)).status).toBe(200);

    expect(callerFields(dispatched[0])).toEqual(VERIFIED);
    expect(await directory.get('person:new')).toMatchObject({ regionId: 'us-east-1' });
    expect(await directory.get('person:other')).toBeNull();
  });

  it('forwards an authenticated API key and refuses an unknown or revoked one alike', async () => {
    const config = { database: memoryAdapter(), namespace: 'authfn', scopes: { notes: ['read', 'write'] } };
    const issued = await createApiKey(config, { userId: null, name: 'test-key', scopes: ['notes:read'] });
    let secret = issued.secret;
    const harness = createForwardHarness(async () => {
      const session = await authenticateApiKey(config, secret);
      // An unowned key routes by a host-chosen identity; the placement is the same either way.
      return { identityKey: 'person:ada', verifiedCaller: session && { identityKey: 'person:ada', session } };
    });

    expect((await sendForged(harness, RESOURCE)).status).toBe(200);
    expect(callerFields(harness.dispatched[0])).toEqual([
      [IDENTITY, issued.keyId],
      [KEY_ID, issued.keyId],
      [SCOPES, 'notes:read']
    ]);

    secret = 'test-unknown-key';
    const unknown = await sendForged(harness, RESOURCE);
    secret = issued.secret;
    await revokeApiKeyById(config, issued.keyId);
    const revoked = await sendForged(harness, RESOURCE);
    for (const response of [unknown, revoked]) {
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe('Bearer realm="test"');
      expect(await response.text()).toBe('');
    }
    expect((await sendForged(harness, AUTH)).status).toBe(401);
    expect(harness.dispatched).toHaveLength(1);
  });
});
