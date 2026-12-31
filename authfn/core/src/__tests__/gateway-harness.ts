import {
  createAuthFnCanonicalGateway,
  createAuthFnCellPlacementMiddleware,
  createInMemoryAuthFnPlacementDirectory,
  createInMemoryAuthFnRoutingReplayStore,
  type AuthFnCanonicalGatewayOptions
} from '../core/gateway-routing.js';
import type { AuthFnIdentityPlacement, AuthFnRoutingKeyring } from '../plugin-types.js';

export const AUTHORITY = 'https://account.example.com';
export const ASSERTION_HEADER = 'x-authfn-routing-assertion';
export const keyring: AuthFnRoutingKeyring = {
  active: { keyId: 'routing-test', secret: 'test-routing-secret-with-enough-entropy' }
};

export const PLAIN_FIELDS: [string, string][] = [
  ['x-authfn-caller-identity', 'person:forged'],
  ['x-authfn-caller-key-id', 'forged-key-id'],
  ['x-authfn-caller-scopes', 'forged:admin']
];

/** Headers a client owns, which must reach the backend unchanged. */
export const CLIENT_HEADERS: [string, string][] = [
  ['authorization', 'Bearer test-bearer-ada'],
  ['x-api-key', 'test-api-key'],
  ['x-authfn-csrf', 'test-csrf'],
  ['x-authfn-callers', 'kept'],
  ['x-caller-note', 'kept']
];

export const PUBLIC = '/auth/environment';
export const AUTH = '/auth/session';
export const RESOURCE = '/v1/items';

/** Trusts both of the harness's regions with the verified caller. */
export const TRUST_ALL_REGIONS = {
  regions: [{ regionId: 'us-east-1' }, { regionId: 'eu-west-1' }],
  trustedRegionIds: ['us-east-1', 'eu-west-1']
};

export function placement(regionId: string, epoch: number, state: AuthFnIdentityPlacement['state'] = 'active'): AuthFnIdentityPlacement {
  return { identityKey: 'person:ada', regionId, epoch, state, updatedAt: '2026-12-26T00:00:00.000Z' };
}

export function headerEntries(request: Request): [string, string][] {
  const entries: [string, string][] = [];
  request.headers.forEach((value, name) => entries.push([name, value]));
  return entries;
}

export function callerFields(request: Request): [string, string][] {
  return headerEntries(request).filter(
    ([name, value]) => name.replaceAll('_', '-').startsWith('x-authfn-caller-') || /forged/i.test(value)
  );
}

/** A gateway whose host callbacks and backends record every request they are given. */
export function createHarness(
  initial = placement('us-east-1', 1),
  overrides: Partial<AuthFnCanonicalGatewayOptions<string>> = {},
  cellDirectory?: AuthFnCanonicalGatewayOptions<string>['placementDirectory']
) {
  const directory = createInMemoryAuthFnPlacementDirectory([initial]);
  const dispatched: Request[] = [];
  const handled: Request[] = [];
  const resolved: Request[] = [];
  const cells = new Map(['us-east-1', 'eu-west-1'].map((regionId) => [
    regionId,
    createAuthFnCellPlacementMiddleware({ basePath: '/auth' }, {
      routing: {
        mode: 'gateway',
        publicAuthority: AUTHORITY,
        placementDirectory: cellDirectory ?? directory,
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
      return cells.get(regionId)!(request, {}, async () => {
        handled.push(request);
        return Response.json({ regionId, body: await request.text() });
      });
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
  return { directory, dispatched, handled, resolved, send, handle: gateway.handle };
}
