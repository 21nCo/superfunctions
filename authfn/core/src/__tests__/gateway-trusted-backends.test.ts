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

  it.each([
    ['placement', UNTRUSTED, []],
    ['cell', TRUSTED, CALLER]
  ])('keeps the checked region and backend when the host changes its %s record', async (record, regionId, fields) => {
    const live = placement(regionId, 1);
    const cell = { regionId, audience: `cell:${regionId}`, target: regionId };
    const targets: string[] = [];
    let resolved = false;
    const { dispatched, send } = createCallerHarness(regionId, TRUST_ONE, {
      placementDirectory: {
        get: async () => live,
        putIfAbsent: async () => ({ inserted: false, existing: live }),
        compareAndSet: async () => ({ updated: false, existing: live })
      },
      resolveCell: () => {
        resolved = true;
        return cell;
      },
      // The gateway reads the clock after it has checked the cell and before it dispatches.
      now: () => {
        if (resolved && record === 'placement') live.regionId = TRUSTED;
        if (resolved && record === 'cell') cell.target = UNTRUSTED;
        return new Date();
      },
      dispatch: async (target, request) => {
        targets.push(target);
        dispatched.push(request);
        return new Response('ok');
      }
    });

    expect((await send(path, FORGED)).status).toBe(200);

    expect(resolved).toBe(true);
    expect(targets).toEqual([regionId]);
    expect(dispatched.map(callerFields)).toEqual([fields]);
  });

  it('routes a placement record whose fields are prototype getters, with the cache off', async () => {
    const record = placement(TRUSTED, 1);
    class GetterPlacement {
      get identityKey() { return record.identityKey; }
      get regionId() { return record.regionId; }
      get epoch() { return record.epoch; }
      get state() { return record.state; }
      get updatedAt() { return record.updatedAt; }
    }
    const live = new GetterPlacement();
    const { dispatched, send } = createCallerHarness(TRUSTED, TRUST_ONE, {
      placementCacheTtlMs: 0,
      placementDirectory: {
        get: async () => live,
        putIfAbsent: async () => ({ inserted: false, existing: live }),
        compareAndSet: async () => ({ updated: false, existing: live })
      }
    });

    const response = await send(path, FORGED);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ regionId: TRUSTED });
    expect(dispatched.map(callerFields)).toEqual([CALLER]);
  });
});
