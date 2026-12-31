import { authfn, type AuthFnRuntimeConfig } from 'authfn';
import {
  createAuthFnBearerIdentityResolver,
  createAuthFnOAuthRequestIdentityResolver,
  createInMemoryAuthFnCredentialPlacementIndex,
  hashAuthFnCredential,
  type AuthFnCredentialPlacementIndex
} from 'authfn/core/credential-placement';
import { backfillAuthFnCredentialPlacements } from 'authfn/core/credential-placement-lifecycle';
import {
  createAuthFnCanonicalGateway,
  createAuthFnCellPlacementMiddleware,
  createInMemoryAuthFnPlacementDirectory,
  createInMemoryAuthFnRoutingReplayStore
} from 'authfn/core/gateway-routing';
import { authFnMultiRegionEnvironment } from 'authfn/core/regions';
import type { AuthFnMultiRegionRegionConfig } from 'authfn/plugin-types';
import { describe, expect, it } from 'vitest';
import { authFnOAuthProviderPlugin, verifyOAuthAccessToken, type OAuthProviderClient } from '../index.js';
import { createGrantWithCode, eraseOAuthUserData, readGeneration, recordConsent } from '../store.js';
import { OAUTH_REFRESH_TOKEN_TTL_SECONDS } from '../types.js';
import { ORIGIN, RFC7636_CHALLENGE, RFC7636_VERIFIER, setupProvider } from './harness.js';

const RESOURCE = 'https://api.example.com/mcp';
const REGIONS = ['us-east-1', 'eu-west-1'];
const EU_ORIGIN = 'https://eu.auth.example.com';
const APP: OAuthProviderClient = {
  clientId: 'example-app',
  name: 'Example App',
  trusted: true,
  redirectUris: ['https://client.example.com/callback']
};
const identityKeyForUserId = (userId: string) => `user:${userId}`;

/** A region with its own database, whose signed-in user has approved `APP` before. */
async function createRegion(
  regionId: string,
  index?: AuthFnCredentialPlacementIndex,
  regions?: AuthFnMultiRegionRegionConfig[],
  rememberConsent = true
) {
  const cell = await setupProvider({ email: `${regionId}@example.com` });
  const server = authfn({
    scopes: { example: ['read'] },
    plugins: [authFnOAuthProviderPlugin(), { name: 'multiRegion' }]
  }).createServer({
    database: cell.database,
    environment: authFnMultiRegionEnvironment({
      regions,
      ...(index ? { credentialPlacement: { index, identityKeyForUserId, indexId: 'example-index' } } : {})
    }),
    pluginRuntime: {
      oauthProvider: {
        clients: [APP],
        resources: [{ resource: RESOURCE, scopes: ['example:read'] }],
        now: cell.now,
        loginRequired: () => new Response(null, { status: 401 }),
        consent: ({ params, decisionUrl }) => Response.json({ params, decisionUrl })
      }
    }
  });
  if (rememberConsent) {
    const store = { database: cell.database };
    const triple = { clientId: APP.clientId, userId: cell.user.id, resource: RESOURCE };
    const generation = await readGeneration(store, triple);
    await recordConsent(store, { ...triple, scopes: ['example:read'], generation, now: cell.now() });
  }
  const authorize = (origin = ORIGIN) => {
    const query = cell.authorizeQuery({ resource: RESOURCE, scope: 'example:read' }, APP);
    return server.router.handle(new Request(`${origin}/auth/oauth/authorize?${query}`, { headers: { cookie: cell.cookie } }));
  };
  const code = async () => new URL((await authorize()).headers.get('location')!).searchParams.get('code')!;
  return { ...cell, server, authorize, code };
}

/** Two regions behind one gateway. `calls` names the region of every request that reached one. */
async function createRegions(rememberConsent = true, maintainIndex = true) {
  let failing = false;
  let now = () => new Date(0);
  const memory = createInMemoryAuthFnCredentialPlacementIndex({ now: () => now() });
  const guard = <T>(work: () => Promise<T>) => (failing ? Promise.reject(new Error('index offline')) : work());
  const index: AuthFnCredentialPlacementIndex = {
    ...memory,
    put: (input) => guard(() => memory.put(input)),
    locate: (hash) => guard(() => memory.locate!(hash))
  };
  const [us, eu] = await Promise.all(REGIONS.map((regionId) =>
    createRegion(regionId, maintainIndex ? index : undefined, undefined, rememberConsent)));
  now = eu.now;
  const placementDirectory = createInMemoryAuthFnPlacementDirectory([us, eu].map((region, at) => ({
    identityKey: identityKeyForUserId(region.user.id), regionId: REGIONS[at], epoch: 1, state: 'active', updatedAt: now()
  })));
  const keyring = { active: { keyId: 'routing-test', secret: 'test-routing-secret-with-enough-entropy' } };
  const cells = new Map([us, eu].map(({ server }, at) => [REGIONS[at], {
    server,
    admit: createAuthFnCellPlacementMiddleware({ basePath: '/auth' }, {
      routing: {
        mode: 'gateway',
        publicAuthority: ORIGIN,
        placementDirectory,
        identityKeyForIdentifier: (identifier) => identifier,
        identityKeyForUserId,
        cell: {
          regionId: REGIONS[at],
          audience: `cell:${REGIONS[at]}`,
          keyring,
          replayStore: createInMemoryAuthFnRoutingReplayStore()
        }
      }
    })!
  }]));
  const calls: string[] = [];
  const resolveOAuthRequest = createAuthFnOAuthRequestIdentityResolver({ index });
  const gateway = createAuthFnCanonicalGateway<string>({
    publicAuthority: ORIGIN,
    placementDirectory,
    keyring,
    resolveIdentity: (request) => {
      // Stand-in for the application's verified browser-session resolver.
      if (new URL(request.url).pathname === '/auth/oauth/authorize' && request.headers.get('cookie') === eu.cookie) {
        return { identityKey: identityKeyForUserId(eu.user.id), allowInitialPlacement: false };
      }
      return resolveOAuthRequest(request);
    },
    oauthCredentialErrors: true,
    resourceRoutes: {
      classify: (request) => new URL(request.url).pathname === '/test-resource' ? 'api' : null,
      resolveIdentity: createAuthFnBearerIdentityResolver({ index }),
      challenge: () => new Response(null, { status: 401 })
    },
    selectInitialRegion: () => { throw new Error('a sign-in request never places a user'); },
    resolveCell: (regionId) => ({ regionId, audience: `cell:${regionId}`, target: regionId }),
    dispatch: async (regionId, request) => {
      calls.push(regionId);
      const { admit, server } = cells.get(regionId)!;
      return admit(request, {}, () => server.router.handle(request));
    }
  });
  const post = async (path: 'token' | 'revoke', form: Record<string, string>, direct = false) => {
    const request = new Request(`${ORIGIN}/auth/oauth/${path}`, {
      method: 'POST',
      body: new URLSearchParams({ client_id: APP.clientId, ...form })
    });
    const response = await (direct ? eu.server.router.handle(request) : gateway.handle(request));
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : null) as Record<string, string> | null };
  };
  return {
    us,
    eu,
    index,
    calls,
    request: (request: Request) => gateway.handle(request),
    failIndex: (value: boolean) => { failing = value; },
    exchange: (code: string, direct = false) => post('token', {
      grant_type: 'authorization_code', code, redirect_uri: APP.redirectUris[0], code_verifier: RFC7636_VERIFIER
    }, direct),
    refresh: (token: string, direct = false) => post('token', { grant_type: 'refresh_token', refresh_token: token }, direct),
    revoke: (token: string, direct = false) => post('revoke', { token }, direct),
    isActive: async (token: string) =>
      await verifyOAuthAccessToken({ database: eu.database }, token, { resource: RESOURCE, now: eu.now }) !== null
  };
}

describe('a sign-in at one gateway in front of two regions', () => {
  it('keeps authorization codes out of bearer routing', async () => {
    const { eu, calls, request } = await createRegions();
    const code = await eu.code();
    const bearer = (value: string) => request(new Request(`${ORIGIN}/test-resource`, {
      headers: { authorization: `Bearer ${value}` }
    }));
    const known = await bearer(code);
    const unknown = await bearer('test-unknown-token');
    expect([known.status, await known.text()]).toEqual([unknown.status, await unknown.text()]);
    expect(known.status).toBe(401);
    expect(calls).toEqual([]);
  });

  it('sends browser authorization through the gateway to the signed cell', async () => {
    const { eu, calls, request, exchange } = await createRegions(false);
    const query = eu.authorizeQuery({ resource: RESOURCE, scope: 'example:read' }, APP);
    const response = await request(new Request(`${ORIGIN}/auth/oauth/authorize?${query}`, {
      headers: { cookie: eu.cookie }
    }));
    const consent = await response.json() as { params: Record<string, string>; decisionUrl: string };
    expect(consent.decisionUrl).toBe(`${ORIGIN}/auth/oauth/authorize`);
    const approved = await request(new Request(consent.decisionUrl, {
      method: 'POST',
      headers: { cookie: eu.cookie, 'content-type': 'application/json', 'x-authfn-csrf': eu.session.csrfToken },
      body: JSON.stringify({ ...consent.params, decision: 'approve' })
    }));
    const result = await approved.json() as { data: { redirectTo: string } };
    const code = new URL(result.data.redirectTo).searchParams.get('code')!;
    expect((await exchange(code)).status).toBe(200);
    expect(calls).toEqual(['eu-west-1', 'eu-west-1', 'eu-west-1']);
  });

  it('leaves no grant or code rows when the placement write fails', async () => {
    const { eu, failIndex } = await createRegions();
    failIndex(true);
    expect((await eu.authorize()).status).toBe(503);
    for (const model of ['oauth_provider_grants', 'oauth_provider_codes']) {
      expect(await eu.database.findMany({ model, where: [], namespace: 'authfn' })).toEqual([]);
    }
  });

  it('exchanges, refreshes and revokes in the home region alone', async () => {
    const { eu, calls, exchange, refresh, revoke, isActive } = await createRegions();
    const first = await exchange(await eu.code());
    expect(first).toMatchObject({ status: 200, body: { token_type: 'Bearer', scope: 'example:read' } });
    const second = await refresh(first.body!.refresh_token);
    expect(second.status).toBe(200);
    expect(await isActive(second.body!.access_token)).toBe(true);
    expect(await revoke(second.body!.refresh_token)).toEqual({ status: 200, body: null });
    expect(await isActive(second.body!.access_token)).toBe(false);
    expect(calls).toEqual(['eu-west-1', 'eu-west-1', 'eu-west-1']);
  });

  it.each([0, 61])('ends the grant when a used code comes back after %i seconds', async (seconds) => {
    const { eu, calls, exchange, isActive } = await createRegions();
    const code = await eu.code();
    const { body } = await exchange(code);
    eu.advance(seconds);
    expect(await isActive(body!.access_token)).toBe(true);
    expect(await exchange(code)).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    expect(await isActive(body!.access_token)).toBe(false);
    expect(calls).toEqual(['eu-west-1', 'eu-west-1']);
  });

  it('ends the grant when an exchanged refresh token comes back', async () => {
    const { eu, index, exchange, refresh, isActive } = await createRegions();
    const { body } = await exchange(await eu.code());
    const next = await refresh(body!.refresh_token);
    expect(await index.resolve(hashAuthFnCredential(body!.refresh_token))).toBeNull();
    expect(await refresh(body!.refresh_token)).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    expect(await isActive(next.body!.access_token)).toBe(false);
  });

  it.each(['replay', 'revoke', 'revoked grant', 'expired successor', 'expires during backfill'])(
    'backfills an expired pre-rollout rotation only while its grant can still be used (%s)', async (operation) => {
      const { eu, index, calls, exchange, refresh, revoke, isActive } = await createRegions(true, false);
      const first = await exchange(await eu.code(), true);
      const spent = first.body!.refresh_token;
      eu.advance(OAUTH_REFRESH_TOKEN_TTL_SECONDS - 1);
      const next = await refresh(spent, true);
      if (operation !== 'expires during backfill') eu.advance(2);
      if (operation === 'revoked grant') await revoke(next.body!.refresh_token, true);
      if (operation === 'expired successor') eu.advance(OAUTH_REFRESH_TOKEN_TTL_SECONDS);
      const hash = hashAuthFnCredential(spent);
      expect(await index.locate!(hash)).toBeNull();
      const config = { database: eu.database, plugins: [authFnOAuthProviderPlugin()] } as unknown as AuthFnRuntimeConfig;
      const identifyUser = (userId: string) => {
        if (operation === 'expires during backfill') eu.advance(2);
        return identityKeyForUserId(userId);
      };
      const backfill = () => backfillAuthFnCredentialPlacements(config, {
        now: eu.now, placement: { index, identityKeyForUserId: identifyUser }
      });
      await backfill();
      expect(await index.resolve(hash)).toBeNull();
      if (operation === 'revoked grant' || operation === 'expired successor') {
        expect(await index.locate!(hash)).toBeNull();
        return;
      }
      expect(await isActive(next.body!.access_token)).toBe(true);
      const located = await index.locate!(hash);
      expect(located).toMatchObject({ identityKey: identityKeyForUserId(eu.user.id) });
      await backfill();
      expect(await index.locate!(hash)).toEqual(located);
      if (operation === 'replay') {
        expect(await refresh(spent)).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
      } else {
        expect(await revoke(spent)).toEqual({ status: 200, body: null });
      }
      expect(calls).toEqual(['eu-west-1']);
      expect(await isActive(next.body!.access_token)).toBe(false);
    }
  );

  it('answers a code of a deleted user like an unknown one', async () => {
    const { eu, calls, exchange, revoke } = await createRegions();
    const code = await eu.code();
    const unknown = await exchange('unknown-code');
    expect(unknown).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    expect(await revoke('unknown-token')).toEqual({ status: 200, body: null });
    expect(calls).toEqual([]);
    await eraseOAuthUserData({ database: eu.database }, eu.user.id);
    expect(await exchange(code)).toEqual(unknown);
    expect(calls).toEqual(['eu-west-1']);
  });

  it('returns no code while the index fails, and never calls a good one invalid', async () => {
    const { eu, calls, exchange, failIndex } = await createRegions();
    const code = await eu.code();
    failIndex(true);
    const refused = await eu.authorize();
    expect(refused.status).toBe(503);
    expect(refused.headers.get('location')).toBeNull();
    expect(await refused.json()).toMatchObject({ error: 'temporarily_unavailable' });
    expect(await exchange(code)).toMatchObject({ status: 503, body: { error: 'temporarily_unavailable' } });
    expect(calls).toEqual([]);
    failIndex(false);
    expect((await exchange(code)).status).toBe(200);
  });
});

it('makes only the database calls of the grant and the code in a region without an index', async () => {
  const region = await createRegion('eu-west-1');
  const calls: string[] = [];
  const database = new Proxy(region.database, {
    get(target, name, receiver) {
      const value = Reflect.get(target, name, receiver) as unknown;
      if (typeof value !== 'function') return value;
      return (params: { model: string }) => {
        calls.push(`${String(name)} ${params.model}`);
        return (value as (input: unknown) => unknown).call(target, params);
      };
    }
  }) as AuthFnRuntimeConfig['database'];
  await createGrantWithCode({ database }, {
    clientId: APP.clientId,
    userId: region.user.id,
    resource: RESOURCE,
    scopes: ['example:read'],
    redirectUri: APP.redirectUris[0],
    codeChallenge: RFC7636_CHALLENGE,
    now: region.now()
  });
  expect(calls).toEqual([
    'create oauth_provider_grants', 'findOne users', 'create oauth_provider_codes', 'findOne users'
  ]);
});

it('names the public address on the public host and its own on the host of the region', async () => {
  const own = { regionId: 'eu-west-1', authority: EU_ORIGIN };
  // `auth.example.com` also covers its subdomains, so the public record stands last.
  const publicRecord = { ...own, hosts: [new URL(ORIGIN).hostname], issuer: ORIGIN, baseUrl: ORIGIN };
  const region = await createRegion('eu-west-1', undefined, [own, publicRecord]);
  for (const origin of [ORIGIN, EU_ORIGIN]) {
    const metadata = await region.server.router.handle(new Request(`${origin}/auth/.well-known/oauth-authorization-server`));
    expect(await metadata.json()).toMatchObject({
      issuer: origin,
      authorization_endpoint: `${origin}/auth/oauth/authorize`,
      token_endpoint: `${origin}/auth/oauth/token`,
      revocation_endpoint: `${origin}/auth/oauth/revoke`
    });
    const location = new URL((await region.authorize(origin)).headers.get('location')!);
    expect(location.searchParams.get('code')).toBeTruthy();
    expect(location.searchParams.get('iss')).toBe(origin);
  }
});
