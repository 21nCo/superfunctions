import { describe, expect, it } from 'vitest';
import { AuthFnConfigError } from 'authfn';
import {
  createAuthFnCanonicalGateway,
  createInMemoryAuthFnPlacementDirectory,
  type AuthFnGatewayCallerIdentityOptions
} from '../index.js';

// These tests use the option as a host does, through this package's entry point. Core's shared
// gateway harness builds core's source gateway; gateway-trusted-backends.test.ts uses it there to
// cover resource routes and stale-placement retries.
const TRUSTED = 'us-east-1';
const UNTRUSTED = 'eu-west-1';
const CALLER = {
  'x-authfn-caller-identity': 'user_ada',
  'x-authfn-caller-key-id': 'key_ada',
  'x-authfn-caller-scopes': 'notes:read'
};
const regions = [{ regionId: TRUSTED }, { regionId: UNTRUSTED }];

/** A gateway with a verified caller placed in `regionId`, recording what each backend receives. */
function createGateway(regionId: string, callerIdentity?: AuthFnGatewayCallerIdentityOptions) {
  const received: [target: string, caller: Record<string, string>][] = [];
  const gateway = createAuthFnCanonicalGateway<string>({
    publicAuthority: 'https://account.example.com',
    placementDirectory: createInMemoryAuthFnPlacementDirectory([
      { identityKey: 'person:ada', regionId, epoch: 1, state: 'active', updatedAt: '2026-12-26T00:00:00.000Z' }
    ]),
    keyring: { active: { keyId: 'routing-test', secret: 'test-routing-secret-with-enough-entropy' } },
    resolveIdentity: () => ({
      identityKey: 'person:ada',
      verifiedCaller: {
        identityKey: 'person:ada',
        session: { actorId: 'user_ada', credential: { type: 'api-key', id: 'key_ada' }, scopes: ['notes:read'] }
      }
    }),
    selectInitialRegion: () => regionId,
    resolveCell: (id) => ({ regionId: id, audience: `cell:${id}`, target: id }),
    dispatch: async (target, request) => {
      const caller: Record<string, string> = {};
      request.headers.forEach((value, name) => {
        if (name.startsWith('x-authfn-caller-')) caller[name] = value;
      });
      received.push([target, caller]);
      return new Response('ok');
    },
    callerIdentity
  });
  const send = async () => {
    const response = await gateway.handle(new Request('https://account.example.com/auth/session', {
      headers: { 'x-authfn-caller-identity': 'forged' }
    }));
    expect(response.status).toBe(200);
    return received;
  };
  return { send };
}

describe('AuthFn gateway trusted backends', () => {
  it('sends the caller to a trusted backend and none to another', async () => {
    const callerIdentity = { regions, trustedRegionIds: [TRUSTED] };

    expect(await createGateway(TRUSTED, callerIdentity).send()).toEqual([[TRUSTED, CALLER]]);
    expect(await createGateway(UNTRUSTED, callerIdentity).send()).toEqual([[UNTRUSTED, {}]]);
  });

  it.each([
    ['the option is left out', undefined],
    ['the option names no region', { regions, trustedRegionIds: [] }]
  ])('sends the caller nowhere when %s', async (_label, callerIdentity) => {
    expect(await createGateway(TRUSTED, callerIdentity).send()).toEqual([[TRUSTED, {}]]);
    expect(await createGateway(UNTRUSTED, callerIdentity).send()).toEqual([[UNTRUSTED, {}]]);
  });

  it('accepts a region listed once per product domain', async () => {
    const callerIdentity = { regions: [...regions, ...regions], trustedRegionIds: [TRUSTED] };

    expect(await createGateway(TRUSTED, callerIdentity).send()).toEqual([[TRUSTED, CALLER]]);
    expect(await createGateway(UNTRUSTED, callerIdentity).send()).toEqual([[UNTRUSTED, {}]]);
  });

  it.each([
    ['null', null],
    ['a list instead of the options', [TRUSTED]],
    ['no regions', { trustedRegionIds: [TRUSTED] }],
    ['regions that are not a list', { regions: TRUSTED, trustedRegionIds: [TRUSTED] }],
    ['a null region', { regions: [null], trustedRegionIds: [] }],
    ['a region without a name', { regions: [{}], trustedRegionIds: [] }],
    ['a region with an empty name', { regions: [{ regionId: ' ' }], trustedRegionIds: [] }],
    ['no trusted regions field', { regions }],
    ['one trusted name instead of a list', { regions, trustedRegionIds: TRUSTED }],
    ['a trusted name that is not a string', { regions, trustedRegionIds: [1] }],
    ['an empty trusted name', { regions, trustedRegionIds: [''] }],
    ['a hole in the trusted names', { regions, trustedRegionIds: new Array<string>(1) }],
    ['a trusted name given twice', { regions, trustedRegionIds: [TRUSTED, TRUSTED] }],
    ['an unknown trusted name', { regions, trustedRegionIds: ['us-east-2'] }],
    ['a trusted name in another letter case', { regions, trustedRegionIds: ['US-EAST-1'] }]
  ])('refuses %s when the gateway is created', (_label, callerIdentity) => {
    expect(() => createGateway(TRUSTED, callerIdentity as never)).toThrow(AuthFnConfigError);
  });

  it('keeps the trusted regions it was created with', async () => {
    const trustedRegionIds = [TRUSTED];
    const { send } = createGateway(UNTRUSTED, { regions, trustedRegionIds });
    trustedRegionIds.push(UNTRUSTED);

    expect(await send()).toEqual([[UNTRUSTED, {}]]);
  });
});
