import { describe, expect, it } from 'vitest';
import {
  createAuthFnCanonicalGateway,
  createAuthFnCellPlacementMiddleware,
  createInMemoryAuthFnPlacementDirectory,
  createInMemoryAuthFnRoutingReplayStore,
  type AuthFnCanonicalGatewayOptions
} from '../core/gateway-routing.js';
import type { AuthFnIdentityPlacement, AuthFnRoutingKeyring } from '../plugin-types.js';

const AUTHORITY = 'https://account.example.com';
const ASSERTION_HEADER = 'x-authfn-routing-assertion';
const keyring: AuthFnRoutingKeyring = {
  active: { keyId: 'routing-test', secret: 'test-routing-secret-with-enough-entropy' }
};

const PLAIN_FIELDS: [string, string][] = [
  ['x-authfn-caller-identity', 'person:forged'],
  ['x-authfn-caller-key-id', 'forged-key-id'],
  ['x-authfn-caller-scopes', 'forged:admin']
];

/** Headers a client owns, which must reach the backend unchanged. */
const CLIENT_HEADERS: [string, string][] = [
  ['authorization', 'Bearer test-bearer-ada'],
  ['x-api-key', 'test-api-key'],
  ['x-authfn-csrf', 'test-csrf'],
  ['x-authfn-callers', 'kept'],
  ['x-caller-note', 'kept']
];

const PUBLIC = '/auth/environment';
const AUTH = '/auth/session';
const RESOURCE = '/v1/items';

function placement(regionId: string, epoch: number, state: AuthFnIdentityPlacement['state'] = 'active'): AuthFnIdentityPlacement {
  return { identityKey: 'person:ada', regionId, epoch, state, updatedAt: '2026-12-26T00:00:00.000Z' };
}

function headerEntries(request: Request): [string, string][] {
  const entries: [string, string][] = [];
  request.headers.forEach((value, name) => entries.push([name, value]));
  return entries;
}

function callerFields(request: Request): [string, string][] {
  return headerEntries(request).filter(
    ([name, value]) => name.replaceAll('_', '-').startsWith('x-authfn-caller-') || /forged/i.test(value)
  );
}

/** A gateway whose host callbacks and backends record every request they are given. */
function createHarness(
  initial = placement('us-east-1', 1),
  overrides: Partial<AuthFnCanonicalGatewayOptions<string>> = {}
) {
  const directory = createInMemoryAuthFnPlacementDirectory([initial]);
  const dispatched: Request[] = [];
  const resolved: Request[] = [];
  const cells = new Map(['us-east-1', 'eu-west-1'].map((regionId) => [
    regionId,
    createAuthFnCellPlacementMiddleware({ basePath: '/auth' }, {
      routing: {
        mode: 'gateway',
        publicAuthority: AUTHORITY,
        placementDirectory: directory,
        identityKeyForIdentifier: (identifier) => identifier,
        identityKeyForUserId: (userId) => userId,
        cell: {
          regionId,
          audience: `cell:${regionId}`,
          keyring,
          replayStore: createInMemoryAuthFnRoutingReplayStore()
        }
      }
    } as Parameters<typeof createAuthFnCellPlacementMiddleware>[1])!
  ]));
  const resolveIdentity = (request: Request) => {
    resolved.push(request);
    return request.headers.get('authorization') === 'Bearer test-bearer-ada' ? { identityKey: 'person:ada' } : null;
  };
  const gateway = createAuthFnCanonicalGateway<string>({
    publicAuthority: AUTHORITY,
    placementDirectory: directory,
    keyring,
    placementCacheTtlMs: 60_000,
    resolveIdentity,
    selectInitialRegion: () => 'us-east-1',
    resolveCell: (regionId) => ({ regionId, audience: `cell:${regionId}`, target: regionId }),
    dispatch: async (regionId, request) => {
      dispatched.push(request.clone());
      return cells.get(regionId)!(request, {}, async () => Response.json({ regionId, body: await request.text() }));
    },
    handleGlobal: (request) => {
      dispatched.push(request.clone());
      return new Response('public');
    },
    resourceRoutes: {
      classify: (request) => new URL(request.url).pathname.startsWith('/v1/') ? 'api' : null,
      resolveIdentity,
      challenge: () => new Response(null, { status: 401 })
    },
    ...overrides
  });
  const send = (path: string, headers: [string, string][], init: RequestInit = {}) =>
    gateway.handle(new Request(`${AUTHORITY}${path}`, { ...init, headers }));
  return { directory, dispatched, resolved, send };
}

describe('AuthFn canonical gateway inbound caller identity', () => {
  it.each([
    ['public', PUBLIC, false],
    ['AuthFn', AUTH, true],
    ['resource', RESOURCE, true]
  ])('removes the fields and keeps client headers on an allowed %s route', async (_label, path, routed) => {
    const { dispatched, resolved, send } = createHarness();

    expect((await send(path, [...CLIENT_HEADERS, ...PLAIN_FIELDS])).status).toBe(200);

    expect(dispatched).toHaveLength(1);
    expect(callerFields(dispatched[0])).toEqual([]);
    expect(headerEntries(dispatched[0])).toEqual(expect.arrayContaining(CLIENT_HEADERS));
    expect(dispatched[0].headers.has(ASSERTION_HEADER)).toBe(routed);
    // A host resolver cannot mistake a forged field for a verified one either.
    expect(resolved).toHaveLength(routed ? 1 : 0);
    expect(resolved.flatMap(callerFields)).toEqual([]);
  });

  it.each([
    ['mixed case', PLAIN_FIELDS.map(([name, value]) => [name.replace('x-authfn-caller', 'X-AuthFn-CALLER'), value])],
    ['repeated', PLAIN_FIELDS.flatMap(([name, value]) => [[name, value], [name, `${value}-again`]])],
    ['repeated in mixed case', PLAIN_FIELDS.flatMap(([name, value]) => [[name.toUpperCase(), value], [name, value]])],
    ['underscored', PLAIN_FIELDS.flatMap(([name, value]) => [[name.replaceAll('-', '_'), value], [name.replace('caller-', 'caller_'), value]])],
    ['unlisted', [['x-authfn-caller-tenant', 'forged-tenant']]]
  ] as [string, [string, string][]][])('removes %s forms on every route', async (_label, fields) => {
    for (const path of [PUBLIC, AUTH, RESOURCE]) {
      const { dispatched, send } = createHarness();
      expect((await send(path, [CLIENT_HEADERS[0], ...fields])).status).toBe(200);
      expect(dispatched).toHaveLength(1);
      expect(callerFields(dispatched[0])).toEqual([]);
    }
  });

  it.each([
    ['AuthFn', AUTH, 400],
    ['resource', RESOURCE, 401]
  ])('does not let the fields stand in for a credential on a denied %s route', async (_label, path, status) => {
    const { dispatched, resolved, send } = createHarness();

    expect((await send(path, PLAIN_FIELDS)).status).toBe(status);

    expect(resolved).toHaveLength(1);
    expect(resolved.flatMap(callerFields)).toEqual([]);
    expect(dispatched).toEqual([]);
  });

  it.each([AUTH, RESOURCE])('sends no fields to a cell that refuses the request on %s', async (path) => {
    // The gateway still trusts its cached placement; the cell sees that the identity is moving.
    const { directory, dispatched, send } = createHarness();
    expect((await send(path, CLIENT_HEADERS)).status).toBe(200);
    await directory.compareAndSet({
      identityKey: 'person:ada',
      expectedEpoch: 1,
      expectedState: 'active',
      placement: placement('us-east-1', 2, 'moving')
    });

    expect((await send(path, [...CLIENT_HEADERS, ...PLAIN_FIELDS])).status).toBe(503);

    expect(dispatched).toHaveLength(2);
    expect(dispatched.flatMap(callerFields)).toEqual([]);
  });

  it.each([AUTH, RESOURCE])('removes the fields from the retry after a stale placement on %s, body intact', async (path) => {
    const { directory, dispatched, send } = createHarness();
    expect((await send(path, CLIENT_HEADERS)).status).toBe(200);
    await directory.compareAndSet({
      identityKey: 'person:ada',
      expectedEpoch: 1,
      expectedState: 'active',
      placement: placement('eu-west-1', 2)
    });

    const response = await send(path, [...CLIENT_HEADERS, ...PLAIN_FIELDS], { method: 'POST', body: 'test-body' });

    expect(await response.json()).toEqual({ regionId: 'eu-west-1', body: 'test-body' });
    expect(dispatched).toHaveLength(3);
    expect(dispatched.flatMap(callerFields)).toEqual([]);
  });

  it('removes underscored forms of the routing fields', async () => {
    const { dispatched, send } = createHarness();

    expect((await send(AUTH, [CLIENT_HEADERS[0], ['x_authfn_routing_assertion', 'forged']])).status).toBe(200);

    expect(headerEntries(dispatched[0]).filter(([, value]) => value === 'forged')).toEqual([]);
  });
});
