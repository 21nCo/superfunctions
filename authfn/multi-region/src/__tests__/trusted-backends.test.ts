import { describe, expect, it } from 'vitest';
import { AuthFnConfigError } from 'authfn';
import {
  createAuthFnCanonicalGateway,
  createAuthFnCellPlacementMiddleware,
  createInMemoryAuthFnPlacementDirectory,
  createInMemoryAuthFnRoutingReplayStore,
  type AuthFnGatewayCallerIdentityOptions,
  type AuthFnIdentityPlacement
} from '../index.js';

const AUTHORITY = 'https://account.example.com';
const AUTH = '/auth/session';
const RESOURCE = '/v1/items';
const TRUSTED = 'us-east-1';
const UNTRUSTED = 'eu-west-1';
const regions = [{ regionId: TRUSTED }, { regionId: UNTRUSTED }];
const keyring = { active: { keyId: 'routing-test', secret: 'test-routing-secret-with-enough-entropy' } };
const CALLER = {
  'x-authfn-caller-identity': 'user_ada',
  'x-authfn-caller-key-id': 'key_ada',
  'x-authfn-caller-scopes': 'notes:read notes:write'
};

function placement(regionId: string, epoch = 1): AuthFnIdentityPlacement {
  return { identityKey: 'person:ada', regionId, epoch, state: 'active', updatedAt: '2026-12-26T00:00:00.000Z' };
}

/** A gateway over two verifying cells, whose resolvers always return a verified caller. */
function createHarness(regionId: string, callerIdentity?: AuthFnGatewayCallerIdentityOptions) {
  const directory = createInMemoryAuthFnPlacementDirectory([placement(regionId)]);
  const dispatched: { regionId: string; caller: Record<string, string> }[] = [];
  const cells = new Map(regions.map(({ regionId: cellRegionId }) => [
    cellRegionId,
    createAuthFnCellPlacementMiddleware({ basePath: '/auth' }, {
      routing: {
        mode: 'gateway',
        publicAuthority: AUTHORITY,
        placementDirectory: directory,
        identityKeyForIdentifier: (identifier) => identifier,
        identityKeyForUserId: (userId) => userId,
        cell: {
          regionId: cellRegionId,
          audience: `cell:${cellRegionId}`,
          keyring,
          replayStore: createInMemoryAuthFnRoutingReplayStore()
        }
      }
    })!
  ]));
  const resolveIdentity = () => ({
    identityKey: 'person:ada',
    verifiedCaller: {
      identityKey: 'person:ada',
      session: {
        actorId: 'user_ada',
        credential: { type: 'api-key' as const, id: 'key_ada' },
        scopes: ['notes:read', 'notes:write']
      }
    }
  });
  const gateway = createAuthFnCanonicalGateway<string>({
    publicAuthority: AUTHORITY,
    placementDirectory: directory,
    keyring,
    placementCacheTtlMs: 60_000,
    resolveIdentity,
    selectInitialRegion: () => regionId,
    resolveCell: (id) => ({ regionId: id, audience: `cell:${id}`, target: id }),
    dispatch: async (target, request) => {
      const caller: Record<string, string> = {};
      request.headers.forEach((value, name) => {
        if (name.startsWith('x-authfn-caller-')) caller[name] = value;
      });
      dispatched.push({ regionId: target, caller });
      return cells.get(target)!(request, {}, async () => Response.json({ regionId: target }));
    },
    resourceRoutes: {
      classify: (request) => new URL(request.url).pathname === RESOURCE ? 'api' : null,
      resolveIdentity,
      challenge: () => new Response(null, { status: 401 })
    },
    callerIdentity
  });
  const send = async (path: string) => {
    const response = await gateway.handle(new Request(`${AUTHORITY}${path}`, {
      headers: { 'x-authfn-caller-identity': 'forged', 'x-authfn-caller-note': 'forged' }
    }));
    expect(response.status).toBe(200);
    return response.json();
  };
  const move = (to: string) => directory.compareAndSet({
    identityKey: 'person:ada',
    expectedEpoch: 1,
    expectedState: 'active',
    placement: placement(to, 2)
  });
  return { dispatched, move, send };
}

describe.each([AUTH, RESOURCE])('AuthFn gateway trusted backends on %s', (path) => {
  it.each([
    ['sends the caller to a trusted region', TRUSTED, CALLER],
    ['sends no caller to a region that is not trusted', UNTRUSTED, {}]
  ])('%s', async (_label, regionId, caller) => {
    const { dispatched, send } = createHarness(regionId, { regions, trustedRegionIds: [TRUSTED] });

    await send(path);

    expect(dispatched).toEqual([{ regionId, caller }]);
  });

  it.each([
    ['is left out', undefined],
    ['names no region', { regions, trustedRegionIds: [] }]
  ])('sends the caller nowhere when the option %s', async (_label, callerIdentity) => {
    for (const { regionId } of regions) {
      const { dispatched, send } = createHarness(regionId, callerIdentity);

      await send(path);

      expect(dispatched).toEqual([{ regionId, caller: {} }]);
    }
  });

  it.each([
    [TRUSTED, CALLER, UNTRUSTED, {}],
    [UNTRUSTED, {}, TRUSTED, CALLER]
  ])('decides again when a stale placement moves the retry from %s', async (from, fromCaller, to, toCaller) => {
    const { dispatched, move, send } = createHarness(from, { regions, trustedRegionIds: [TRUSTED] });
    await send(path);
    await move(to);

    expect(await send(path)).toEqual({ regionId: to });

    // The first request, then the refused dispatch to the cached region and its retry.
    expect(dispatched).toEqual([
      { regionId: from, caller: fromCaller },
      { regionId: from, caller: fromCaller },
      { regionId: to, caller: toCaller }
    ]);
  });
});

describe('AuthFn gateway trusted backend configuration', () => {
  it.each([
    ['null', null],
    ['a list instead of the options', [TRUSTED]],
    ['no regions', { trustedRegionIds: [TRUSTED] }],
    ['regions that are not a list', { regions: TRUSTED, trustedRegionIds: [TRUSTED] }],
    ['a null region', { regions: [null], trustedRegionIds: [] }],
    ['a region without a name', { regions: [{}], trustedRegionIds: [] }],
    ['a region with an empty name', { regions: [{ regionId: ' ' }], trustedRegionIds: [] }],
    ['a region listed twice', { regions: [...regions, { regionId: TRUSTED }], trustedRegionIds: [] }],
    ['no trusted regions field', { regions }],
    ['one trusted name instead of a list', { regions, trustedRegionIds: TRUSTED }],
    ['a trusted name that is not a string', { regions, trustedRegionIds: [1] }],
    ['an empty trusted name', { regions, trustedRegionIds: [''] }],
    ['a hole in the trusted names', { regions, trustedRegionIds: new Array<string>(1) }],
    ['a trusted name given twice', { regions, trustedRegionIds: [TRUSTED, TRUSTED] }],
    ['an unknown trusted name', { regions, trustedRegionIds: ['us-east-2'] }],
    ['a trusted name in another letter case', { regions, trustedRegionIds: ['US-EAST-1'] }]
  ])('refuses %s when the gateway is created', (_label, callerIdentity) => {
    expect(() => createHarness(TRUSTED, callerIdentity as never)).toThrow(AuthFnConfigError);
  });

  it('keeps the trusted regions it was created with', async () => {
    const callerIdentity = { regions, trustedRegionIds: [TRUSTED] };
    const { dispatched, send } = createHarness(UNTRUSTED, callerIdentity);
    callerIdentity.trustedRegionIds.push(UNTRUSTED);

    await send(AUTH);

    expect(dispatched).toEqual([{ regionId: UNTRUSTED, caller: {} }]);
  });
});
