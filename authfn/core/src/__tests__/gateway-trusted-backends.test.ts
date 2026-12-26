import { describe, expect, it } from 'vitest';
import type { AuthFnGatewayCallerIdentityOptions } from '../core/gateway-routing.js';
import {
  AUTH,
  CLIENT_HEADERS,
  PLAIN_FIELDS,
  RESOURCE,
  TRUST_ALL_REGIONS,
  callerFields,
  createHarness,
  placement
} from './gateway-harness.js';

const TRUSTED = 'us-east-1';
const UNTRUSTED = 'eu-west-1';
const { regions } = TRUST_ALL_REGIONS;
const TRUST_ONE = { regions, trustedRegionIds: [TRUSTED] };
const CALLER: [string, string][] = [
  ['x-authfn-caller-identity', 'user_ada'],
  ['x-authfn-caller-key-id', 'key_ada'],
  ['x-authfn-caller-scopes', 'notes:read']
];
const FORGED = [...CLIENT_HEADERS, ...PLAIN_FIELDS];

/** The shared harness, whose resolvers always return a verified caller. */
function createCallerHarness(
  regionId: string,
  callerIdentity?: AuthFnGatewayCallerIdentityOptions,
  overrides: Parameters<typeof createHarness>[1] = {}
) {
  const resolveIdentity = () => ({
    identityKey: 'person:ada',
    verifiedCaller: {
      identityKey: 'person:ada',
      session: { actorId: 'user_ada', credential: { type: 'api-key' as const, id: 'key_ada' }, scopes: ['notes:read'] }
    }
  });
  return createHarness(placement(regionId, 1), {
    callerIdentity,
    resolveIdentity,
    resourceRoutes: {
      classify: (request) => new URL(request.url).pathname === RESOURCE ? 'api' : null,
      resolveIdentity,
      challenge: () => new Response(null, { status: 401 })
    },
    ...overrides
  });
}

describe.each([AUTH, RESOURCE])('AuthFn canonical gateway trusted backends on %s', (path) => {
  it.each([
    ['the caller to a trusted region', TRUSTED, TRUST_ONE, CALLER],
    ['no caller to a region that is not trusted', UNTRUSTED, TRUST_ONE, []],
    ['no caller when no region is named', TRUSTED, { regions, trustedRegionIds: [] }, []],
    ['no caller without the option', TRUSTED, undefined, []]
  ])('sends %s', async (_label, regionId, callerIdentity, fields) => {
    const { dispatched, send } = createCallerHarness(regionId, callerIdentity);

    expect((await send(path, FORGED)).status).toBe(200);

    expect(dispatched.map(callerFields)).toEqual([fields]);
  });

  it.each([
    [TRUSTED, CALLER, UNTRUSTED, []],
    [UNTRUSTED, [], TRUSTED, CALLER]
  ])('decides again when a stale placement moves the retry from %s', async (from, fromFields, to, toFields) => {
    const { directory, dispatched, send } = createCallerHarness(from, TRUST_ONE);
    expect((await send(path, FORGED)).status).toBe(200);
    await directory.compareAndSet({
      identityKey: 'person:ada',
      expectedEpoch: 1,
      expectedState: 'active',
      placement: placement(to, 2)
    });

    expect(await (await send(path, FORGED)).json()).toMatchObject({ regionId: to });

    // The first request, then the refused dispatch to the cached region and its retry.
    expect(dispatched.map(callerFields)).toEqual([fromFields, fromFields, toFields]);
  });

  it('sends no caller when the host changes its placement record after the cell is resolved', async () => {
    const live = placement(UNTRUSTED, 1);
    const targets: string[] = [];
    const { dispatched, send } = createCallerHarness(UNTRUSTED, TRUST_ONE, {
      placementDirectory: {
        get: async () => live,
        putIfAbsent: async () => ({ inserted: false, existing: live }),
        compareAndSet: async () => ({ updated: false, existing: live })
      },
      resolveCell: (regionId) => ({
        regionId,
        get audience() {
          live.regionId = TRUSTED;
          return `cell:${regionId}`;
        },
        get target() {
          targets.push(regionId);
          return regionId;
        }
      })
    });

    await send(path, FORGED);

    expect(targets).toEqual([UNTRUSTED]);
    expect(dispatched.map(callerFields)).toEqual([[]]);
  });
});
