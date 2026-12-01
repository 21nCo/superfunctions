import { describe, expect, it, vi } from 'vitest';
import { createRouter, type Router } from '@superfunctions/http';
import { authFnApiKeyPlugin } from '@authfn/api-keys';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import type { AuthFnPlugin, AuthFnRuntimeConfig } from '../index.js';
import { authenticateApiKey, createApiKey, listApiKeysForUser, revokeApiKeyById } from '../core/api-keys.js';
import { issueSessionCookies } from '../core/cookies.js';
import {
  createAuthFnBearerIdentityResolver,
  createInMemoryAuthFnCredentialPlacementIndex,
  hashAuthFnCredential,
  type AuthFnCredentialPlacementIndex
} from '../core/credential-placement.js';
import {
  AUTHFN_NON_EXPIRING_CREDENTIAL_PLACEMENT_EXPIRY,
  backfillAuthFnCredentialPlacements,
  resolveAuthFnCredentialPlacement
} from '../core/credential-placement-lifecycle.js';
import { AuthFnConflictError, AuthFnPlacementDirectoryUnavailableError } from '../core/errors.js';
import {
  authFnVerifiedRoutingIdentityKey,
  createAuthFnCanonicalGateway,
  createAuthFnCellPlacementMiddleware,
  createInMemoryAuthFnPlacementDirectory,
  createInMemoryAuthFnRoutingReplayStore
} from '../core/gateway-routing.js';
import { authFnMultiRegionEnvironment } from '../core/regions.js';
import { issueSession } from '../core/sessions.js';
import { createUser } from '../core/users.js';
import type { AuthFnIdentityPlacementDirectoryAdapter, AuthFnRoutingKeyring } from '../plugin-types.js';
import { createTestServer } from './test-server.js';

const AUTHORITY = 'https://account.example.com';
const keyring: AuthFnRoutingKeyring = { active: { keyId: 'routing-test', secret: 'test-routing-secret-with-enough-entropy' } };
/** The test cells' stable placement key for a user ID. */
const idOf = (userId: string) => `user:${userId}`;
/** Stands in for `authFnMultiRegionPlugin()`, which lives in a package that depends on this one. */
const multiRegionPlugin: AuthFnPlugin<'multiRegion'> = { name: 'multiRegion' };

interface Cell {
  regionId: string;
  config: AuthFnRuntimeConfig;
  router: Router;
}

function createClock() {
  const clock = { value: Date.parse('2026-12-01T00:00:00.000Z') };
  return { now: () => new Date(clock.value), advance: (seconds: number) => { clock.value += seconds * 1000; } };
}

function cellConfig(index: AuthFnCredentialPlacementIndex | null, now: () => Date): AuthFnRuntimeConfig {
  return {
    database: memoryAdapter({ debug: false }),
    namespace: 'authfn',
    scopes: { skills: ['read'] },
    plugins: index ? [authFnApiKeyPlugin(), multiRegionPlugin] : [authFnApiKeyPlugin()],
    pluginRuntime: { apiKey: { now } },
    ...(index ? { environment: authFnMultiRegionEnvironment({ credentialPlacement: { index, identityKeyForUserId: idOf } }) } : {})
  };
}

/** Two regional cells behind the slice 1 gateway, sharing one credential placement index. */
function createHarness(options: { index?: AuthFnCredentialPlacementIndex } = {}) {
  const clock = createClock();
  const index = options.index ?? createInMemoryAuthFnCredentialPlacementIndex({ now: clock.now });
  const directory = createInMemoryAuthFnPlacementDirectory();
  const executed: string[] = [];
  const cells = new Map<string, Cell>();
  for (const regionId of ['us-east-1', 'eu-west-1']) {
    const config = cellConfig(index, clock.now);
    cells.set(regionId, { regionId, config, router: createResourceCell(regionId, config, directory, clock.now, executed) });
  }
  const gateway = createAuthFnCanonicalGateway<Router>({
    publicAuthority: AUTHORITY,
    placementDirectory: directory,
    keyring,
    resolveIdentity: () => { throw new Error('only resource routes are used here'); },
    selectInitialRegion: () => 'us-east-1',
    resolveCell: (regionId) => {
      const cell = cells.get(regionId);
      return cell ? { regionId, audience: `cell:${regionId}`, target: cell.router } : null;
    },
    dispatch: (target, request) => target.handle(request),
    resourceRoutes: {
      classify: (request) => (new URL(request.url).pathname.startsWith('/v1/') ? 'api' : null),
      resolveIdentity: createAuthFnBearerIdentityResolver({ index }),
      challenge: () => Response.json({ error: 'host-challenge' }, { status: 401 })
    }
  });
  /** Creates a user in a cell and places its identity there. */
  const placeUser = async (regionId: string, email: string) => {
    const user = await createUser(cells.get(regionId)!.config, { primaryEmail: email });
    await directory.putIfAbsent({
      identityKey: idOf(user.id),
      regionId,
      epoch: 1,
      state: 'active',
      updatedAt: '2026-12-01T00:00:00.000Z'
    });
    return user;
  };
  const call = async (secret: string) => {
    const response = await gateway.handle(new Request(`${AUTHORITY}/v1/items`, { headers: { authorization: `Bearer ${secret}` } }));
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  return { clock, index, cells, gateway, placeUser, call, executed, cell: (regionId: string) => cells.get(regionId)! };
}

function createResourceCell(
  regionId: string,
  config: AuthFnRuntimeConfig,
  directory: AuthFnIdentityPlacementDirectoryAdapter,
  now: () => Date,
  executed: string[]
): Router {
  const middleware = createAuthFnCellPlacementMiddleware({ basePath: '/auth' }, {
    routing: {
      mode: 'gateway',
      publicAuthority: AUTHORITY,
      placementDirectory: directory,
      identityKeyForIdentifier: (identifier) => identifier,
      identityKeyForUserId: idOf,
      cell: { regionId, audience: `cell:${regionId}`, keyring, replayStore: createInMemoryAuthFnRoutingReplayStore() }
    }
  }, { unsignedGlobalRoutes: 'none' });
  if (!middleware) throw new Error('cell middleware missing');
  return createRouter({
    middleware: [middleware],
    routes: [{
      method: 'GET',
      path: '/v1/items',
      handler: async (request) => {
        // The cell's own key state is authoritative; the index only routed the request here.
        const secret = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
        const session = await authenticateApiKey(config, secret, { now }).catch(() => null);
        if (!session || idOf(session.actorId) !== authFnVerifiedRoutingIdentityKey(request)) {
          return Response.json({ error: 'cell-refused', regionId }, { status: 401 });
        }
        executed.push(regionId);
        return Response.json({ executedIn: regionId, keyId: session.id });
      }
    }]
  });
}

async function cookieSession(config: AuthFnRuntimeConfig, userId: string) {
  const issued = await issueSession(config, {}, {
    request: new Request(`${AUTHORITY}/auth/session`),
    userId,
    methods: ['password']
  });
  const cookie = Object.values(issueSessionCookies(issued.cookiePolicy!, issued.sessionToken, issued.csrfToken))
    .map((value) => value.slice(0, value.indexOf(';')))
    .join('; ');
  return { cookie, 'content-type': 'application/json', 'x-authfn-csrf': issued.csrfToken };
}

describe('AuthFn API key credential placements', () => {
  it('routes a newly issued key to its issuing cell and challenges it once revoked or expired', async () => {
    const harness = createHarness();
    const ada = await harness.placeUser('us-east-1', 'ada@example.com');
    const grace = await harness.placeUser('eu-west-1', 'grace@example.com');
    const us = harness.cell('us-east-1');
    const server = createTestServer(us.config);
    const headers = await cookieSession(us.config, ada.id);

    const created = await server.router.handle(new Request(`${AUTHORITY}/auth/api-keys`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'routed', expiresAt: '2026-12-01T01:00:00.000Z' })
    }));
    expect(created.status).toBe(201);
    const { data: adaKey } = await created.json() as { data: { keyId: string; secret: string } };
    expect(await harness.index.resolve(hashAuthFnCredential(adaKey.secret))).toEqual({
      credentialHash: hashAuthFnCredential(adaKey.secret),
      identityKey: idOf(ada.id),
      expiresAt: '2026-12-01T01:00:00.000Z'
    });
    const graceKey = await createApiKey(harness.cell('eu-west-1').config, { userId: grace.id, name: 'eu' }, {
      now: harness.clock.now,
      credentialPlacement: resolveAuthFnCredentialPlacement(harness.cell('eu-west-1').config)
    });

    expect(await harness.call(adaKey.secret)).toEqual({ status: 200, body: { executedIn: 'us-east-1', keyId: adaKey.keyId } });
    expect(await harness.call(graceKey.secret)).toEqual({ status: 200, body: { executedIn: 'eu-west-1', keyId: graceKey.keyId } });

    const revoked = await server.router.handle(new Request(`${AUTHORITY}/auth/api-keys/${adaKey.keyId}`, { method: 'DELETE', headers }));
    expect(revoked.status).toBe(200);
    expect(await harness.call(adaKey.secret)).toEqual({ status: 401, body: { error: 'host-challenge' } });

    harness.clock.advance(400 * 24 * 3600);
    // Grace's key never expires, so its entry still routes; a key with an elapsed expiry does not.
    expect((await harness.call(graceKey.secret)).status).toBe(200);
    const shortLived = await createApiKey(us.config, { userId: ada.id, name: 'short', expiresAt: new Date(harness.clock.now().getTime() + 60_000) }, {
      now: harness.clock.now,
      credentialPlacement: resolveAuthFnCredentialPlacement(us.config)
    });
    expect((await harness.call(shortLived.secret)).status).toBe(200);
    harness.clock.advance(61);
    expect(await harness.call(shortLived.secret)).toEqual({ status: 401, body: { error: 'host-challenge' } });
    expect(harness.executed).toEqual(['us-east-1', 'eu-west-1', 'eu-west-1', 'us-east-1']);
  });

  it('returns and stores no key when the index fails during issuance', async () => {
    const clock = createClock();
    const working = createInMemoryAuthFnCredentialPlacementIndex({ now: clock.now });
    const index: AuthFnCredentialPlacementIndex = {
      ...working,
      put: vi.fn(async () => { throw new Error('index connection refused'); })
    };
    const config = cellConfig(index, clock.now);
    const user = await createUser(config, { primaryEmail: 'ada@example.com' });
    const server = createTestServer(config);

    const response = await server.router.handle(new Request(`${AUTHORITY}/auth/api-keys`, {
      method: 'POST',
      headers: await cookieSession(config, user.id),
      body: JSON.stringify({ name: 'never-returned' })
    }));
    const body = await response.text();
    expect(response.status).toBe(503);
    expect(body).toContain('AUTHFN_PLACEMENT_DIRECTORY_UNAVAILABLE');
    expect(body).not.toContain('"secret"');
    await expect(createApiKey(config, { userId: user.id, name: 'direct' }, {
      credentialPlacement: resolveAuthFnCredentialPlacement(config)
    })).rejects.toBeInstanceOf(AuthFnPlacementDirectoryUnavailableError);
    expect(await listApiKeysForUser(config, user.id)).toEqual([]);
  });

  it('keeps a revoked key unroutable against late backfills and delayed issuance writes', async () => {
    const harness = createHarness();
    const ada = await harness.placeUser('us-east-1', 'ada@example.com');
    const us = harness.cell('us-east-1');
    const placement = resolveAuthFnCredentialPlacement(us.config)!;
    // Issued before the cell opted in, so it was never indexed.
    const legacy = await createApiKey(us.config, { userId: ada.id, name: 'legacy' }, { now: harness.clock.now });
    const indexed = await createApiKey(us.config, { userId: ada.id, name: 'indexed' }, {
      now: harness.clock.now,
      credentialPlacement: placement
    });
    for (const key of [legacy, indexed]) {
      await revokeApiKeyById(us.config, key.keyId, { now: harness.clock.now, credentialPlacement: placement });
    }

    for (const key of [legacy, indexed]) {
      const write = {
        credentialHash: key.record.secretHash,
        identityKey: idOf(ada.id),
        expiresAt: AUTHFN_NON_EXPIRING_CREDENTIAL_PLACEMENT_EXPIRY
      };
      // A backfill that read the key before it was revoked, or a delayed issuance write.
      await expect(harness.index.put(write)).rejects.toBeInstanceOf(AuthFnConflictError);
      expect(await harness.index.resolve(key.record.secretHash)).toBeNull();
      expect(await harness.call(key.secret)).toEqual({ status: 401, body: { error: 'host-challenge' } });
    }
    const rerun = await backfillAuthFnCredentialPlacements(us.config);
    expect(rerun).toMatchObject({ indexed: 0, unchanged: 0, conflicts: 0, skipped: { 'revoked:api_key': 2 } });
    expect(await harness.index.resolve(legacy.record.secretHash)).toBeNull();
  });

  it('lets the cell refuse a stale entry whose retirement never reached the index', async () => {
    const harness = createHarness();
    const ada = await harness.placeUser('us-east-1', 'ada@example.com');
    const us = harness.cell('us-east-1');
    const key = await createApiKey(us.config, { userId: ada.id, name: 'stale' }, {
      now: harness.clock.now,
      credentialPlacement: resolveAuthFnCredentialPlacement(us.config)
    });
    // Revoked without reaching the index: the entry still routes, the cell still refuses.
    await revokeApiKeyById(us.config, key.keyId, { now: harness.clock.now });
    expect(await harness.index.resolve(key.record.secretHash)).not.toBeNull();
    expect(await harness.call(key.secret)).toEqual({ status: 401, body: { error: 'cell-refused', regionId: 'us-east-1' } });
    expect(harness.executed).toEqual([]);

    // A repeated revocation on the opted-in cell retires what the first one left.
    await revokeApiKeyById(us.config, key.keyId, { now: harness.clock.now, credentialPlacement: resolveAuthFnCredentialPlacement(us.config) });
    expect(await harness.call(key.secret)).toEqual({ status: 401, body: { error: 'host-challenge' } });
  });

  it('backfills a cell twice and reads back the same live entries', async () => {
    const harness = createHarness();
    const ada = await harness.placeUser('us-east-1', 'ada@example.com');
    const us = harness.cell('us-east-1');
    const now = harness.clock.now;
    // A cell's keys from before it opted in.
    const live = await createApiKey(us.config, { userId: ada.id, name: 'live', expiresAt: new Date('2026-12-02T00:00:00.000Z') }, { now });
    const legacy = await createApiKey(us.config, { userId: ada.id, name: 'legacy-non-expiring' }, { now });
    const expired = await createApiKey(us.config, { userId: ada.id, name: 'expired', expiresAt: new Date('2026-11-30T00:00:00.000Z') }, { now });
    const revoked = await createApiKey(us.config, { userId: ada.id, name: 'revoked' }, { now });
    await revokeApiKeyById(us.config, revoked.keyId, { now });
    const unowned = await createApiKey(us.config, { userId: null, name: 'service' }, { now });
    for (const key of [live, legacy]) expect((await harness.call(key.secret)).status).toBe(401);

    const first = await backfillAuthFnCredentialPlacements(us.config, { now, pageSize: 2 });
    expect(first).toEqual({
      indexed: 2,
      unchanged: 0,
      retired: 0,
      conflicts: 0,
      skipped: { 'expired:api_key': 1, 'revoked:api_key': 1, 'unowned:api_key': 1 }
    });
    const entries = await Promise.all([live, legacy, expired, revoked, unowned].map((key) => harness.index.resolve(key.record.secretHash)));
    expect(entries).toEqual([
      { credentialHash: live.record.secretHash, identityKey: idOf(ada.id), expiresAt: '2026-12-02T00:00:00.000Z' },
      { credentialHash: legacy.record.secretHash, identityKey: idOf(ada.id), expiresAt: AUTHFN_NON_EXPIRING_CREDENTIAL_PLACEMENT_EXPIRY },
      null,
      null,
      null
    ]);

    const second = await backfillAuthFnCredentialPlacements(us.config, { now });
    expect(second).toEqual({ ...first, indexed: 0, unchanged: 2 });
    expect(await Promise.all([live, legacy, expired, revoked, unowned].map((key) => harness.index.resolve(key.record.secretHash))))
      .toEqual(entries);
    for (const key of [live, legacy]) expect((await harness.call(key.secret)).status).toBe(200);
  });

  it('leaves a cell that has not opted in unchanged', async () => {
    const clock = createClock();
    const config = cellConfig(null, clock.now);
    const user = await createUser(config, { primaryEmail: 'ada@example.com' });
    expect(resolveAuthFnCredentialPlacement(config)).toBeNull();
    const server = createTestServer(config);
    const headers = await cookieSession(config, user.id);
    const created = await server.router.handle(new Request(`${AUTHORITY}/auth/api-keys`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'plain' })
    }));
    expect(created.status).toBe(201);
    const { data } = await created.json() as { data: { keyId: string; secret: string } };
    expect(await authenticateApiKey(config, data.secret, { now: clock.now })).toMatchObject({ id: data.keyId });
    const revoked = await server.router.handle(new Request(`${AUTHORITY}/auth/api-keys/${data.keyId}`, { method: 'DELETE', headers }));
    expect(revoked.status).toBe(200);
    await expect(backfillAuthFnCredentialPlacements(config)).rejects.toThrow('requires credentialPlacement');
  });

  it('resolves identityKeyForUserId from gateway routing and rejects incomplete settings', () => {
    const index = createInMemoryAuthFnCredentialPlacementIndex();
    const directory = createInMemoryAuthFnPlacementDirectory();
    const routingKey = (userId: string) => `routing:${userId}`;
    const withEnvironment = (credentialPlacement: object, routing?: object) => ({
      plugins: [multiRegionPlugin],
      environment: authFnMultiRegionEnvironment({ credentialPlacement, routing } as never)
    });
    const fromRouting = resolveAuthFnCredentialPlacement(withEnvironment({ index }, {
      mode: 'gateway',
      publicAuthority: AUTHORITY,
      placementDirectory: directory,
      identityKeyForIdentifier: (identifier: string) => identifier,
      identityKeyForUserId: routingKey
    }));
    expect(fromRouting?.identityKeyForUserId).toBe(routingKey);
    expect(() => resolveAuthFnCredentialPlacement(withEnvironment({ index })))
      .toThrow('requires identityKeyForUserId');
    expect(() => resolveAuthFnCredentialPlacement(withEnvironment({ index: {}, identityKeyForUserId: idOf })))
      .toThrow('requires an index');
    // Without the multi-region plugin installed, the environment's settings are ignored.
    expect(resolveAuthFnCredentialPlacement({ ...withEnvironment({ index, identityKeyForUserId: idOf }), plugins: [] })).toBeNull();
  });
});
