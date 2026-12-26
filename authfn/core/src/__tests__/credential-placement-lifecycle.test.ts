import { inspect } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { createRouter, type Router } from '@superfunctions/http';
import { authFnApiKeyPlugin } from '@authfn/api-keys';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import type { AuthFnPlugin, AuthFnRuntimeConfig } from '../index.js';
import { authenticateApiKey, createApiKey, issueRootApiKey, listApiKeysForUser, revokeApiKeyById, rotateApiKey, setApiKeyEnabled, updateApiKey } from '../core/api-keys.js';
import { deleteAccountForUser } from '../core/account.js';
import { removePreVerificationAccess } from '../core/account-claim.js';
import { issueSessionCookies } from '../core/cookies.js';
import {
  createAuthFnBearerIdentityResolver,
  createInMemoryAuthFnCredentialPlacementIndex,
  hashAuthFnCredential,
  type AuthFnCredentialPlacementIndex
} from '../core/credential-placement.js';
import {
  AUTHFN_NON_EXPIRING_CREDENTIAL_PLACEMENT_EXPIRY,
  AUTHFN_PLACEMENT_RETIREMENT_DEADLINE_MS,
  AUTHFN_RETIRED_CREDENTIAL_FENCE_TTL_MS,
  backfillAuthFnCredentialPlacements,
  resolveAuthFnCredentialPlacement,
  retireAuthFnCredentialPlacements,
  type AuthFnCredentialPlacementSource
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

/** Keys a cell issued before it opted in: never indexed. */
const BEFORE_OPT_IN = { credentialPlacement: null };

/**
 * A host `identityKeyForUserId` that loads the user, as the canonical gateway
 * recipe's email-based identity key needs: it cannot key a deleted user.
 */
function loadingIdentityKeys(database: AuthFnRuntimeConfig['database']) {
  return async (userId: string) => {
    const user = await database.findOne({ model: 'users', where: [{ field: 'id', operator: 'eq', value: userId }], namespace: 'authfn' });
    if (!user) throw new Error('unknown user');
    return idOf(userId);
  };
}

function cellConfig(
  index: AuthFnCredentialPlacementIndex | null,
  now: () => Date,
  events: Array<{ type: string; outcome?: string }> = [],
  options: { loadUsers?: boolean } = {}
): AuthFnRuntimeConfig {
  const database = memoryAdapter({ debug: false });
  const identityKeyForUserId = options.loadUsers ? loadingIdentityKeys(database) : idOf;
  return {
    observability: { events: { emit: async (event: { type: string; outcome?: string }) => { events.push(event); } } } as never,
    database,
    namespace: 'authfn',
    scopes: { skills: ['read'] },
    plugins: index ? [authFnApiKeyPlugin(), multiRegionPlugin] : [authFnApiKeyPlugin()],
    pluginRuntime: { apiKey: { now } },
    ...(index ? { environment: authFnMultiRegionEnvironment({ credentialPlacement: { index, identityKeyForUserId, indexId: 'test-index-a' } }) } : {})
  };
}

/** Two regional cells behind the slice 1 gateway, sharing one credential placement index. */
function createHarness(options: {
  wrapIndex?: (index: AuthFnCredentialPlacementIndex) => AuthFnCredentialPlacementIndex;
  /** The cells key users with a resolver that loads the user. */
  loadUsers?: boolean;
} = {}) {
  const clock = createClock();
  const working = createInMemoryAuthFnCredentialPlacementIndex({ now: clock.now });
  const index = options.wrapIndex?.(working) ?? working;
  const events: Array<{ type: string; outcome?: string }> = [];
  const directory = createInMemoryAuthFnPlacementDirectory();
  const executed: string[] = [];
  const cells = new Map<string, Cell>();
  for (const regionId of ['us-east-1', 'eu-west-1']) {
    const config = cellConfig(index, clock.now, events, { loadUsers: options.loadUsers });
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
  return { clock, index, cells, gateway, placeUser, call, executed, events, cell: (regionId: string) => cells.get(regionId)! };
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

/**
 * Runs `run` with the host's clock (`new Date()`, read by account deletion)
 * set to the cells' test clock, so issuance, deletion and the index share one clock.
 */
async function onTestClock<T>(now: Date, run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'], now });
  try {
    return await run();
  } finally {
    vi.useRealTimers();
  }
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
    // A direct call with the cell's runtime config maintains the placement too.
    const graceKey = await createApiKey(harness.cell('eu-west-1').config, { userId: grace.id, name: 'eu' }, {
      now: harness.clock.now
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
      now: harness.clock.now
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
    await expect(createApiKey(config, { userId: user.id, name: 'direct' }))
      .rejects.toBeInstanceOf(AuthFnPlacementDirectoryUnavailableError);
    expect(await listApiKeysForUser(config, user.id)).toEqual([]);
  });

  it('keeps a revoked key unroutable against late backfills and delayed issuance writes', async () => {
    const harness = createHarness();
    const ada = await harness.placeUser('us-east-1', 'ada@example.com');
    const us = harness.cell('us-east-1');
    // Issued before the cell opted in, so it was never indexed.
    const legacy = await createApiKey(us.config, { userId: ada.id, name: 'legacy' }, { now: harness.clock.now, ...BEFORE_OPT_IN });
    const indexed = await createApiKey(us.config, { userId: ada.id, name: 'indexed' }, { now: harness.clock.now });
    for (const key of [legacy, indexed]) {
      await revokeApiKeyById(us.config, key.keyId, { now: harness.clock.now });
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
    const key = await createApiKey(us.config, { userId: ada.id, name: 'stale' }, { now: harness.clock.now });
    // Revoked without reaching the index: the entry still routes, the cell still refuses.
    await revokeApiKeyById(us.config, key.keyId, { now: harness.clock.now, ...BEFORE_OPT_IN });
    expect(await harness.index.resolve(key.record.secretHash)).not.toBeNull();
    expect(await harness.call(key.secret)).toEqual({ status: 401, body: { error: 'cell-refused', regionId: 'us-east-1' } });
    expect(harness.executed).toEqual([]);

    // A repeated revocation on the opted-in cell retires what the first one left.
    await revokeApiKeyById(us.config, key.keyId, { now: harness.clock.now });
    expect(await harness.call(key.secret)).toEqual({ status: 401, body: { error: 'host-challenge' } });
  });

  it('backfills a cell twice and reads back the same live entries', async () => {
    const harness = createHarness();
    const ada = await harness.placeUser('us-east-1', 'ada@example.com');
    const us = harness.cell('us-east-1');
    const now = harness.clock.now;
    const before = { now, ...BEFORE_OPT_IN };
    // A cell's keys from before it opted in.
    const live = await createApiKey(us.config, { userId: ada.id, name: 'live', expiresAt: new Date('2026-12-02T00:00:00.000Z') }, before);
    const legacy = await createApiKey(us.config, { userId: ada.id, name: 'legacy-non-expiring' }, before);
    const expired = await createApiKey(us.config, { userId: ada.id, name: 'expired', expiresAt: new Date('2026-11-30T00:00:00.000Z') }, before);
    const revoked = await createApiKey(us.config, { userId: ada.id, name: 'revoked' }, before);
    await revokeApiKeyById(us.config, revoked.keyId, before);
    const unowned = await createApiKey(us.config, { userId: null, name: 'service' }, before);
    for (const key of [live, legacy]) expect((await harness.call(key.secret)).status).toBe(401);

    const first = await backfillAuthFnCredentialPlacements(us.config, { now, pageSize: 2 });
    // The never-indexed revoked key's hash is left retired, fencing it.
    expect(first).toEqual({
      indexed: 2,
      unchanged: 0,
      retired: 1,
      conflicts: 0,
      removed: 0,
      skipped: { 'expired:api_key': 1, 'unowned:api_key': 1 }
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
    expect(second).toEqual({
      indexed: 0,
      unchanged: 2,
      retired: 0,
      conflicts: 0,
      removed: 0,
      skipped: { 'expired:api_key': 1, 'revoked:api_key': 1, 'unowned:api_key': 1 }
    });
    expect(await Promise.all([live, legacy, expired, revoked, unowned].map((key) => harness.index.resolve(key.record.secretHash))))
      .toEqual(entries);
    for (const key of [live, legacy]) expect((await harness.call(key.secret)).status).toBe(200);
  });

  it('skips a credential that expires during the scan and indexes the live ones after it', async () => {
    const harness = createHarness();
    const ada = await harness.placeUser('us-east-1', 'ada@example.com');
    const us = harness.cell('us-east-1');
    const scanStart = harness.clock.now();
    const before = { now: harness.clock.now, ...BEFORE_OPT_IN };
    const expiring = await createApiKey(us.config, { userId: ada.id, name: 'expiring', expiresAt: new Date(scanStart.getTime() + 60_000) }, before);
    const legacy = await createApiKey(us.config, { userId: ada.id, name: 'legacy' }, before);
    const live = (key: typeof legacy) => ({
      kind: 'api_key',
      credentialHash: key.record.secretHash,
      userId: ada.id,
      expiresAt: key.record.expiresAt ?? null,
      status: 'live' as const
    });
    // Both keys were read as live; the first expires before it is written.
    const source: AuthFnCredentialPlacementSource = {
      async *scan() {
        harness.clock.advance(61);
        yield live(expiring);
        yield live(legacy);
      }
    };
    const expected = { indexed: 1, unchanged: 0, retired: 0, conflicts: 0, removed: 0, skipped: { 'expired:api_key': 1 } };
    // The index refuses the elapsed write by its own clock, even when the host's lags behind it.
    expect(await backfillAuthFnCredentialPlacements(us.config, { sources: [source], now: () => scanStart })).toEqual(expected);
    // The host re-reads its clock for each credential.
    expect(await backfillAuthFnCredentialPlacements(us.config, { sources: [source], now: harness.clock.now }))
      .toEqual({ ...expected, indexed: 0, unchanged: 1 });
    expect(await harness.index.resolve(expiring.record.secretHash)).toBeNull();
    expect((await harness.call(legacy.secret)).status).toBe(200);
  });

  it.each(['reject', 'throw', 'stall'] as const)(
    'keeps backfilling when a source\'s retirement bookkeeping %ss',
    async (fault) => {
      const harness = createHarness();
      const ada = await harness.placeUser('us-east-1', 'ada@example.com');
      const us = harness.cell('us-east-1');
      const legacy = await createApiKey(us.config, { userId: ada.id, name: 'legacy' }, { now: harness.clock.now, ...BEFORE_OPT_IN });
      const recorded: string[] = [];
      const source: AuthFnCredentialPlacementSource = {
        async *scan() {
          const expiresAt = new Date(harness.clock.now().getTime() + 3_600_000);
          yield { kind: 'oauth_refresh_token', credentialHash: hashAuthFnCredential('test-rotated-credential'), userId: ada.id, expiresAt, status: 'rotated' };
          yield { kind: 'api_key', credentialHash: legacy.record.secretHash, userId: ada.id, expiresAt: null, status: 'live' };
        },
        recordRetired(credential, indexId) {
          recorded.push(`${credential.kind}@${indexId}`);
          if (fault === 'throw') throw new Error('bookkeeping threw');
          return fault === 'reject' ? Promise.reject(new Error('bookkeeping failed')) : new Promise<never>(() => undefined);
        }
      };
      expect(await backfillAuthFnCredentialPlacements(us.config, { sources: [source], now: harness.clock.now }))
        .toEqual({ indexed: 1, unchanged: 0, retired: 1, conflicts: 0, removed: 0, skipped: {} });
      // Recorded for the identity of the cell's configured index, which revocations compare it with.
      expect(recorded).toEqual(['oauth_refresh_token@test-index-a']);
      expect((await harness.call(legacy.secret)).status).toBe(200);
    },
    10_000
  );

  it('retires the entries of keys an account claim or deletion removes', async () => {
    const harness = createHarness();
    const us = harness.cell('us-east-1');
    const ada = await harness.placeUser('us-east-1', 'ada@example.com');
    const grace = await harness.placeUser('us-east-1', 'grace@example.com');
    const claimed = await createApiKey(us.config, { userId: ada.id, name: 'pre-verification' }, { now: harness.clock.now });
    const legacy = await createApiKey(us.config, { userId: ada.id, name: 'legacy' }, { now: harness.clock.now, ...BEFORE_OPT_IN });
    const deleted = await createApiKey(us.config, { userId: grace.id, name: 'deleted-account' }, { now: harness.clock.now });
    for (const key of [claimed, deleted]) expect((await harness.call(key.secret)).status).toBe(200);

    await removePreVerificationAccess(us.config, ada.id, harness.clock.now());
    await onTestClock(harness.clock.now(), () => deleteAccountForUser(us.config, {}, { user: grace }));
    expect(await listApiKeysForUser(us.config, ada.id)).toEqual([]);
    for (const [key, owner] of [[claimed, ada], [legacy, ada], [deleted, grace]] as const) {
      expect(await harness.index.resolve(key.record.secretHash)).toBeNull();
      // Fenced: a backfill or issuance write that read the key before it was removed cannot index it.
      await expect(harness.index.put({
        credentialHash: key.record.secretHash,
        identityKey: idOf(owner.id),
        expiresAt: AUTHFN_NON_EXPIRING_CREDENTIAL_PLACEMENT_EXPIRY
      })).rejects.toBeInstanceOf(AuthFnConflictError);
      expect(await harness.call(key.secret)).toEqual({ status: 401, body: { error: 'host-challenge' } });
    }
  });

  it('refuses a disabled key in its cell and never moves a routed key\'s expiry later', async () => {
    const harness = createHarness();
    const us = harness.cell('us-east-1');
    const ada = await harness.placeUser('us-east-1', 'ada@example.com');
    const scope = { userId: ada.id };
    const inHours = (hours: number) => new Date(harness.clock.now().getTime() + hours * 3_600_000);
    const key = await createApiKey(us.config, { userId: ada.id, name: 'routed', expiresAt: inHours(2) }, { now: harness.clock.now });
    const expire = (expiresAt: Date | null) =>
      updateApiKey(us.config, scope, key.keyId, { expiresAt }, { now: harness.clock.now });

    await setApiKeyEnabled(us.config, scope, key.keyId, false, { now: harness.clock.now });
    expect(await harness.call(key.secret)).toEqual({ status: 401, body: { error: 'cell-refused', regionId: 'us-east-1' } });
    await setApiKeyEnabled(us.config, scope, key.keyId, true, { now: harness.clock.now });
    expect((await harness.call(key.secret)).status).toBe(200);

    for (const later of [null, inHours(3)]) await expect(expire(later)).rejects.toBeInstanceOf(AuthFnConflictError);
    await expect(expire(inHours(1))).resolves.toMatchObject({ expiresAt: inHours(1) });
    expect((await harness.call(key.secret)).status).toBe(200);
    expect(await backfillAuthFnCredentialPlacements(us.config, { now: harness.clock.now }))
      .toMatchObject({ unchanged: 1, conflicts: 0 });
    // Unowned keys are never routed, so their expiry is free.
    const service = await createApiKey(us.config, { userId: null, name: 'service', expiresAt: inHours(1) }, { now: harness.clock.now });
    await expect(updateApiKey(us.config, { operator: true }, service.keyId, { expiresAt: null })).resolves.toMatchObject({ expiresAt: null });

    harness.clock.advance(3601);
    expect(await harness.call(key.secret)).toEqual({ status: 401, body: { error: 'cell-refused', regionId: 'us-east-1' } });
  });

  it('routes a rotated key next to the old one until the old one is retired', async () => {
    const harness = createHarness();
    const { config } = harness.cell('us-east-1');
    const ada = await harness.placeUser('us-east-1', 'ada@example.com');
    const scope = { userId: ada.id };
    const now = harness.clock.now;
    const old = await createApiKey(config, { userId: ada.id, name: 'routed' }, { now });
    const put = vi.spyOn(harness.index, 'put');
    const settled = await Promise.allSettled([1, 2].map(() => rotateApiKey(config, scope, old.keyId, {}, { now })));
    const [rotated] = settled.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
    expect(settled.map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected']);

    expect((await harness.call(old.secret)).body.keyId).toBe(old.keyId);
    expect((await harness.call(rotated!.secret)).body.keyId).toBe(rotated!.keyId);
    // Of the entries both rotations wrote, only the stored key's still routes.
    const indexed = [...new Set(put.mock.calls.map(([entry]) => entry.credentialHash))];
    const routed = [];
    for (const hash of indexed) if (await harness.index.resolve(hash)) routed.push(hash);
    expect(indexed).toHaveLength(2);
    expect(routed).toEqual([hashAuthFnCredential(rotated!.secret)]);

    await revokeApiKeyById(config, old.keyId, { userId: ada.id, now });
    expect(await harness.call(old.secret)).toEqual({ status: 401, body: { error: 'host-challenge' } });
    expect((await harness.call(rotated!.secret)).status).toBe(200);
  });

  it('reports a failed retirement as retryable once the revocation has committed', async () => {
    let retireFails = true;
    const harness = createHarness({
      wrapIndex: (working) => ({
        ...working,
        retire: async (input) => {
          if (retireFails) throw new Error('index connection reset');
          return working.retire(input);
        }
      })
    });
    const ada = await harness.placeUser('us-east-1', 'ada@example.com');
    const us = harness.cell('us-east-1');
    const server = createTestServer(us.config);
    const headers = await cookieSession(us.config, ada.id);
    const routed = await createApiKey(us.config, { userId: ada.id, name: 'routed' }, { now: harness.clock.now });
    const legacy = await createApiKey(us.config, { userId: ada.id, name: 'legacy' }, { now: harness.clock.now, ...BEFORE_OPT_IN });
    const revoke = () => server.router.handle(new Request(`${AUTHORITY}/auth/api-keys/${routed.keyId}`, { method: 'DELETE', headers }));

    // The key is revoked and the revocation reported; the client may retry.
    const failed = await revoke();
    expect(failed.status).toBe(503);
    expect(await failed.text()).toContain('AUTHFN_PLACEMENT_DIRECTORY_UNAVAILABLE');
    expect(harness.events.filter((event) => event.type === 'authfn.api_key.revoked')).toHaveLength(1);
    expect(await harness.call(routed.secret)).toEqual({ status: 401, body: { error: 'cell-refused', regionId: 'us-east-1' } });

    // A never-indexed key's fencing entry stops routing on its own and still fences the hash.
    await expect(revokeApiKeyById(us.config, legacy.keyId, { now: harness.clock.now }))
      .rejects.toBeInstanceOf(AuthFnPlacementDirectoryUnavailableError);
    expect(await harness.call(legacy.secret)).toEqual({ status: 401, body: { error: 'cell-refused', regionId: 'us-east-1' } });
    harness.clock.advance(AUTHFN_RETIRED_CREDENTIAL_FENCE_TTL_MS / 1000 + 1);
    expect(await harness.call(legacy.secret)).toEqual({ status: 401, body: { error: 'host-challenge' } });
    await expect(harness.index.put({
      credentialHash: legacy.record.secretHash,
      identityKey: idOf(ada.id),
      expiresAt: AUTHFN_NON_EXPIRING_CREDENTIAL_PLACEMENT_EXPIRY
    })).rejects.toBeInstanceOf(AuthFnConflictError);

    // Retrying once the index recovers retires what the failure left.
    retireFails = false;
    expect((await revoke()).status).toBe(200);
    expect(await harness.call(routed.secret)).toEqual({ status: 401, body: { error: 'host-challenge' } });
    expect(harness.executed).toEqual([]);
  });

  it('bounds key revocation, issuance cleanup and each retirement when the index hangs', async () => {
    const hanging = new Set<string>();
    let latencyMs = 0;
    const harness = createHarness({
      wrapIndex: (working) => ({
        ...working,
        retire: async (input) => {
          if (hanging.has('*') || hanging.has(input.credentialHash)) return new Promise<never>(() => undefined);
          await new Promise((resolve) => setTimeout(resolve, latencyMs));
          return working.retire(input);
        }
      })
    });
    const ada = await harness.placeUser('us-east-1', 'ada@example.com');
    const us = harness.cell('us-east-1');
    const server = createTestServer(us.config);
    const headers = await cookieSession(us.config, ada.id);
    const first = await createApiKey(us.config, { userId: ada.id, name: 'first' }, { now: harness.clock.now });
    const second = await createApiKey(us.config, { userId: ada.id, name: 'second' }, { now: harness.clock.now });
    const third = await createApiKey(us.config, { userId: ada.id, name: 'third' }, { now: harness.clock.now });
    const refused = { status: 401, body: { error: 'cell-refused', regionId: 'us-east-1' } };
    const bounded = async <T>(run: () => Promise<T>): Promise<T> => {
      const started = performance.now();
      try {
        return await run();
      } finally {
        expect(performance.now() - started).toBeLessThan(AUTHFN_PLACEMENT_RETIREMENT_DEADLINE_MS + 1_000);
      }
    };
    hanging.add('*');

    // The route and a direct call answer the retryable error, with each key revoked.
    const response = await bounded(() =>
      server.router.handle(new Request(`${AUTHORITY}/auth/api-keys/${first.keyId}`, { method: 'DELETE', headers })));
    expect(response.status).toBe(503);
    expect(await response.text()).toContain('AUTHFN_PLACEMENT_DIRECTORY_UNAVAILABLE');
    await expect(bounded(() => revokeApiKeyById(us.config, second.keyId, { now: harness.clock.now })))
      .rejects.toBeInstanceOf(AuthFnPlacementDirectoryUnavailableError);
    for (const key of [first, second]) expect(await harness.call(key.secret)).toEqual(refused);

    // A storage failure during issuance is reported without waiting on the hanging cleanup.
    const database = us.config.database;
    const create = database.create.bind(database);
    database.create = (async (args: Parameters<typeof create>[0]) => {
      if (args.model === 'api_keys') throw new Error('api key write failed');
      return create(args);
    }) as typeof database.create;
    await expect(bounded(() => createApiKey(us.config, { userId: ada.id, name: 'unstored' }, { now: harness.clock.now })))
      .rejects.toMatchObject({ code: 'AUTHFN_INTERNAL_ERROR', message: 'The API key could not be stored' });
    database.create = create;

    // One stalled entry does not starve the next: only it is left for a retry.
    hanging.clear();
    hanging.add(first.record.secretHash);
    const placement = resolveAuthFnCredentialPlacement(us.config)!;
    const credentials = [first, second].map((key) => ({ credentialHash: key.record.secretHash, userId: ada.id, expiresAt: null }));
    await expect(bounded(() => retireAuthFnCredentialPlacements(placement, credentials, harness.clock.now)))
      .rejects.toBeInstanceOf(AuthFnPlacementDirectoryUnavailableError);
    expect(await harness.call(second.secret)).toEqual({ status: 401, body: { error: 'host-challenge' } });
    expect(await harness.call(first.secret)).toEqual(refused);
    hanging.clear();
    expect((await revokeApiKeyById(us.config, first.keyId, { now: harness.clock.now })).revokedAt).toBeInstanceOf(Date);
    expect(await harness.call(first.secret)).toEqual({ status: 401, body: { error: 'host-challenge' } });

    // A retirement slower than one attempt but within the deadline still confirms the revocation.
    latencyMs = 1_200;
    expect((await bounded(() => revokeApiKeyById(us.config, third.keyId, { now: harness.clock.now }))).revokedAt)
      .toBeInstanceOf(Date);
    expect(await harness.call(third.secret)).toEqual({ status: 401, body: { error: 'host-challenge' } });
    expect(harness.executed).toEqual([]);
  }, 20_000);

  it.each(['fail', 'hang'] as const)(
    'removes keys locally on a claim or deletion when the index retire %ss, and a backfill or retry retires them',
    async (fault) => {
      const broken = { value: false };
      const harness = createHarness({
        wrapIndex: (working) => ({
          ...working,
          retire: async (input) => {
            if (!broken.value) return working.retire(input);
            if (fault === 'hang') return new Promise<never>(() => undefined);
            throw new Error('index connection reset');
          }
        })
      });
      const us = harness.cell('us-east-1');
      const ada = await harness.placeUser('us-east-1', 'ada@example.com');
      const grace = await harness.placeUser('us-east-1', 'grace@example.com');
      const claimed = await createApiKey(us.config, { userId: ada.id, name: 'pre-verification' }, { now: harness.clock.now });
      const deleted = await createApiKey(us.config, { userId: grace.id, name: 'deleted-account' }, { now: harness.clock.now });
      await createApiKey(us.config, {
        userId: grace.id,
        name: 'expired',
        expiresAt: new Date(harness.clock.now().getTime() + 1_000)
      }, { now: harness.clock.now });
      harness.clock.advance(2);
      broken.value = true;

      // Neither waits on the index for long, and neither fails.
      await removePreVerificationAccess(us.config, ada.id, harness.clock.now());
      const deletion = await onTestClock(harness.clock.now(), () => deleteAccountForUser(us.config, {}, { user: grace }));
      // The expired key no longer routes, so its row goes at once.
      expect(deletion.counts).toMatchObject({ apiKeys: 1, apiKeysAwaitingPlacementRetirement: 1, users: 1 });
      // The keys are revoked at the cell; their entries still route there and are refused.
      for (const key of [claimed, deleted]) {
        await expect(authenticateApiKey(us.config, key.secret, { now: harness.clock.now })).rejects.toThrow();
        expect(await harness.call(key.secret)).toEqual({ status: 401, body: { error: 'cell-refused', regionId: 'us-east-1' } });
      }
      expect(harness.executed).toEqual([]);

      // Once the index recovers, a backfill retires the entries the revoked rows
      // still name, and deletes the deleted account's rows once nothing routes them.
      broken.value = false;
      expect(await backfillAuthFnCredentialPlacements(us.config, { now: harness.clock.now }))
        .toEqual({ indexed: 0, unchanged: 0, retired: 2, conflicts: 0, removed: 1, skipped: {} });
      for (const key of [claimed, deleted]) {
        expect(await harness.call(key.secret)).toEqual({ status: 401, body: { error: 'host-challenge' } });
      }
      expect(await listApiKeysForUser(us.config, grace.id)).toEqual([]);
      // A repeated claim then deletes the claimed account's revoked row.
      await removePreVerificationAccess(us.config, ada.id, harness.clock.now());
      expect(await listApiKeysForUser(us.config, ada.id)).toEqual([]);
      expect(await backfillAuthFnCredentialPlacements(us.config, { now: harness.clock.now }))
        .toEqual({ indexed: 0, unchanged: 0, retired: 0, conflicts: 0, removed: 0, skipped: {} });
    },
    15_000
  );

  it('keeps a key revoked while a stale backfill write was in flight unroutable', async () => {
    const failPuts = { value: false };
    let hold: { hash: string; reached: () => void; release: Promise<void> } | null = null;
    const harness = createHarness({
      wrapIndex: (working) => ({
        ...working,
        put: async (input) => {
          if (hold?.hash === input.credentialHash) {
            const held = hold;
            hold = null;
            held.reached();
            await held.release;
          }
          if (failPuts.value) throw new Error('index connection refused');
          return working.put(input);
        }
      })
    });
    const ada = await harness.placeUser('us-east-1', 'ada@example.com');
    const us = harness.cell('us-east-1');
    const legacy = await createApiKey(us.config, { userId: ada.id, name: 'legacy' }, { now: harness.clock.now, ...BEFORE_OPT_IN });

    // A backfill reads the key as live and stalls before its write.
    let release!: () => void;
    const reached = new Promise<void>((resolve) => {
      hold = { hash: legacy.record.secretHash, reached: resolve, release: new Promise<void>((done) => { release = done; }) };
    });
    const stale = backfillAuthFnCredentialPlacements(us.config, { now: harness.clock.now });
    await reached;

    // The key is revoked, and its retirement fails before anything reaches the index.
    failPuts.value = true;
    await expect(revokeApiKeyById(us.config, legacy.keyId, { now: harness.clock.now }))
      .rejects.toBeInstanceOf(AuthFnPlacementDirectoryUnavailableError);
    failPuts.value = false;

    // A fresh backfill leaves the revoked key's hash retired, so the stalled write is refused.
    expect(await backfillAuthFnCredentialPlacements(us.config, { now: harness.clock.now }))
      .toMatchObject({ indexed: 0, retired: 1 });
    release();
    expect(await stale).toMatchObject({ indexed: 0, conflicts: 1 });
    expect(await harness.index.resolve(legacy.record.secretHash)).toBeNull();
    expect(await harness.call(legacy.secret)).toEqual({ status: 401, body: { error: 'host-challenge' } });
  });

  it('acts only on the keys a claim pass read, leaving later ones to the next pass', async () => {
    const retireFails = { value: false };
    const harness = createHarness({
      wrapIndex: (working) => ({
        ...working,
        retire: async (input) => {
          if (retireFails.value) throw new Error('index connection reset');
          return working.retire(input);
        }
      })
    });
    const us = harness.cell('us-east-1');
    const ada = await harness.placeUser('us-east-1', 'ada@example.com');
    const database = us.config.database;
    const findMany = database.findMany.bind(database);
    // Runs inside the claim's read of the user's keys, before or after it.
    const duringRead: Array<{ before?: () => Promise<void>; after?: () => Promise<void> }> = [];
    database.findMany = (async (args: Parameters<typeof findMany>[0]) => {
      const hook = args.model === 'api_keys' ? duringRead.shift() : undefined;
      await hook?.before?.();
      const rows = await findMany(args);
      await hook?.after?.();
      return rows;
    }) as typeof database.findMany;
    const issue = (name: string) => createApiKey(us.config, { userId: ada.id, name }, { now: harness.clock.now });

    // A key stored after the first pass read the keys: the first pass leaves it,
    // the second retires and deletes it, so its entry cannot outlive the row.
    let afterRead!: Awaited<ReturnType<typeof issue>>;
    duringRead.push({ after: async () => { afterRead = await issue('after-read'); } });
    await removePreVerificationAccess(us.config, ada.id, harness.clock.now());
    expect(await listApiKeysForUser(us.config, ada.id)).toEqual([]);
    expect(await harness.index.resolve(afterRead.record.secretHash)).toBeNull();
    await expect(harness.index.put({
      credentialHash: afterRead.record.secretHash,
      identityKey: idOf(ada.id),
      expiresAt: AUTHFN_NON_EXPIRING_CREDENTIAL_PLACEMENT_EXPIRY
    })).rejects.toBeInstanceOf(AuthFnConflictError);

    // A key stored between the final pass's revoke and its read is revoked by
    // that pass, even though its retirement then fails and its row is kept.
    retireFails.value = true;
    let beforeRead!: Awaited<ReturnType<typeof issue>>;
    duringRead.push({}, { before: async () => { beforeRead = await issue('before-read'); } });
    await removePreVerificationAccess(us.config, ada.id, harness.clock.now());
    await expect(authenticateApiKey(us.config, beforeRead.secret, { now: harness.clock.now })).rejects.toThrow();
    expect(await harness.call(beforeRead.secret)).toEqual({ status: 401, body: { error: 'cell-refused', regionId: 'us-east-1' } });

    // A key stored after the final pass read the keys, while it retires them,
    // is revoked before the claim returns; a backfill then fences its entry.
    retireFails.value = false;
    let afterFinalRead!: Awaited<ReturnType<typeof issue>>;
    duringRead.push({}, { after: async () => { afterFinalRead = await issue('after-final-read'); } });
    await removePreVerificationAccess(us.config, ada.id, harness.clock.now());
    await expect(authenticateApiKey(us.config, afterFinalRead.secret, { now: harness.clock.now })).rejects.toThrow();
    expect(await harness.call(afterFinalRead.secret)).toEqual({ status: 401, body: { error: 'cell-refused', regionId: 'us-east-1' } });
    expect(await backfillAuthFnCredentialPlacements(us.config, { now: harness.clock.now })).toMatchObject({ indexed: 0, retired: 1 });
    expect(await harness.call(afterFinalRead.secret)).toEqual({ status: 401, body: { error: 'host-challenge' } });
    await expect(harness.index.put({
      credentialHash: afterFinalRead.record.secretHash,
      identityKey: idOf(ada.id),
      expiresAt: AUTHFN_NON_EXPIRING_CREDENTIAL_PLACEMENT_EXPIRY
    })).rejects.toBeInstanceOf(AuthFnConflictError);
    expect(harness.executed).toEqual([]);
  });

  it('retires and removes a deleted owner\'s keys without aborting the scan for them', async () => {
    const harness = createHarness();
    const us = harness.cell('us-east-1');
    const now = harness.clock.now;
    const ada = await harness.placeUser('us-east-1', 'ada@example.com');
    const bob = await harness.placeUser('us-east-1', 'bob@example.com');
    const carol = await harness.placeUser('us-east-1', 'carol@example.com');
    const adaKey = await createApiKey(us.config, { userId: ada.id, name: 'live' }, { now, ...BEFORE_OPT_IN });
    const carolKey = await createApiKey(us.config, { userId: carol.id, name: 'disabled-owner' }, { now, ...BEFORE_OPT_IN });
    const bobKey = await createApiKey(us.config, { userId: bob.id, name: 'orphaned' }, { now });
    const bobLegacy = await createApiKey(us.config, { userId: bob.id, name: 'orphaned-never-indexed' }, { now, ...BEFORE_OPT_IN });
    const bobExpired = await createApiKey(us.config, {
      userId: bob.id,
      name: 'orphaned-expired',
      expiresAt: new Date(now().getTime() + 1_000)
    }, { now, ...BEFORE_OPT_IN });
    harness.clock.advance(2);
    // Bob's user row is gone while his unrevoked keys remain; Carol is disabled but still exists.
    await us.config.database.deleteMany({ model: 'users', where: [{ field: 'id', operator: 'eq', value: bob.id }], namespace: 'authfn' });
    await us.config.database.update({
      model: 'users',
      where: [{ field: 'id', operator: 'eq', value: carol.id }],
      data: { metadata: { disabled: true } },
      namespace: 'authfn'
    });

    // A host resolver that loads the user cannot key a deleted owner. The scan
    // goes on: the indexed key is retired under the identity its entry names,
    // nothing routes the never-indexed one, and all three rows are deleted.
    const loadingResolver = { index: harness.index, identityKeyForUserId: loadingIdentityKeys(us.config.database) };
    expect(await backfillAuthFnCredentialPlacements(us.config, { placement: loadingResolver, now })).toEqual({
      indexed: 2,
      unchanged: 0,
      retired: 1,
      conflicts: 0,
      removed: 3,
      skipped: { 'expired:api_key': 1, 'unresolved:api_key': 1 }
    });
    expect(await backfillAuthFnCredentialPlacements(us.config, { now }))
      .toEqual({ indexed: 0, unchanged: 2, retired: 0, conflicts: 0, removed: 0, skipped: {} });
    expect(await listApiKeysForUser(us.config, bob.id)).toEqual([]);
    for (const key of [bobKey, bobLegacy, bobExpired]) expect(await harness.index.resolve(key.record.secretHash)).toBeNull();
    await expect(harness.index.put({
      credentialHash: bobKey.record.secretHash,
      identityKey: idOf(bob.id),
      expiresAt: AUTHFN_NON_EXPIRING_CREDENTIAL_PLACEMENT_EXPIRY
    })).rejects.toBeInstanceOf(AuthFnConflictError);
    for (const [key, owner] of [[adaKey, ada], [carolKey, carol]] as const) {
      expect(await harness.index.resolve(key.record.secretHash)).toMatchObject({ identityKey: idOf(owner.id) });
    }
  });

  it('never routes a root key and removes its row with its owner', async () => {
    const harness = createHarness();
    const us = harness.cell('us-east-1');
    const now = harness.clock.now;
    const issueFor = async (email: string) => {
      const user = await harness.placeUser('us-east-1', email);
      const rootScope = { type: 'tenant', userId: user.id, externalIdentity: 'org_one' } as const;
      return { user, root: await issueRootApiKey(us.config, { userId: user.id }, { name: 'root', rootScope }, { now }) };
    };
    const ada = await issueFor('ada@example.com');
    const bob = await issueFor('bob@example.com');
    const rotated = await rotateApiKey(us.config, { userId: ada.user.id }, ada.root.keyId, {}, { now });
    for (const { secret, record } of [ada.root, rotated]) {
      expect(await harness.call(secret)).toEqual({ status: 401, body: { error: 'host-challenge' } });
      expect(await harness.index.resolve(record.secretHash)).toBeNull();
    }
    await revokeApiKeyById(us.config, ada.root.keyId, { now });
    expect(await backfillAuthFnCredentialPlacements(us.config, { now }))
      .toEqual({ indexed: 0, unchanged: 0, retired: 0, conflicts: 0, removed: 0, skipped: { 'unowned:api_key': 2, 'revoked:api_key': 1 } });

    expect((await onTestClock(now(), () => deleteAccountForUser(us.config, {}, { user: ada.user }))).counts)
      .toMatchObject({ apiKeys: 2, users: 1 });
    // A row whose owner went without it: the next backfill deletes it.
    await us.config.database.deleteMany({ model: 'users', where: [{ field: 'id', operator: 'eq', value: bob.user.id }], namespace: 'authfn' });
    for (const method of ['findOne', 'deleteMany'] as const) {
      const fail = async (args: { model: string; where: unknown }) => {
        if (args.model === 'api_keys') throw new Error(JSON.stringify(args.where));
        return null;
      };
      const failing = { ...us.config, database: { ...us.config.database, [method]: fail } as never };
      const error = await backfillAuthFnCredentialPlacements(failing, { now }).then(() => null, (thrown) => thrown);
      expect(error).toMatchObject({ code: 'AUTHFN_INTERNAL_ERROR' });
      expect(inspect(error, { depth: 9 })).not.toContain(bob.root.record.secretHash);
    }
    expect(await backfillAuthFnCredentialPlacements(us.config, { now })).toMatchObject({ removed: 1, skipped: { 'orphaned:api_key': 1 } });
    expect(await us.config.database.findMany({ model: 'api_keys', where: [], namespace: 'authfn' })).toEqual([]);
  });

  it('keeps a deleted owner\'s key row until the cell\'s own index no longer routes it', async () => {
    const harness = createHarness();
    const us = harness.cell('us-east-1');
    const now = harness.clock.now;
    const bob = await harness.placeUser('us-east-1', 'bob@example.com');
    const bobKey = await createApiKey(us.config, { userId: bob.id, name: 'orphaned' }, { now });
    await us.config.database.deleteMany({ model: 'users', where: [{ field: 'id', operator: 'eq', value: bob.id }], namespace: 'authfn' });

    // A backfill into another index retires the key there only: the cell's index still routes it, so its row stays,
    // also when the backfill's config cannot resolve the cell's placement.
    const other = createInMemoryAuthFnCredentialPlacementIndex({ now });
    const unresolvable = { ...us.config, environment: authFnMultiRegionEnvironment({ credentialPlacement: { index: harness.index } as never }) };
    expect(await backfillAuthFnCredentialPlacements(unresolvable, { placement: { index: other, identityKeyForUserId: idOf }, now }))
      .toEqual({ indexed: 0, unchanged: 0, retired: 1, conflicts: 0, removed: 0, skipped: {} });
    expect(await backfillAuthFnCredentialPlacements(us.config, { placement: { index: other, identityKeyForUserId: idOf }, now }))
      .toMatchObject({ retired: 0, removed: 0 });
    expect(await harness.index.resolve(bobKey.record.secretHash)).toMatchObject({ identityKey: idOf(bob.id) });
    expect(await us.config.database.findMany({ model: 'api_keys', where: [], namespace: 'authfn' })).toHaveLength(1);

    // The cell's own backfill then retires it in the cell's index and deletes the row.
    expect(await backfillAuthFnCredentialPlacements(us.config, { now }))
      .toEqual({ indexed: 0, unchanged: 0, retired: 1, conflicts: 0, removed: 1, skipped: {} });
    expect(await harness.index.resolve(bobKey.record.secretHash)).toBeNull();
    expect(await us.config.database.findMany({ model: 'api_keys', where: [], namespace: 'authfn' })).toEqual([]);
  });

  it.each(['healthy', 'failing'] as const)(
    'retires a deleted account\'s keys under a resolver that loads the user (%s index during deletion)',
    async (state) => {
      const broken = { value: false };
      const harness = createHarness({
        loadUsers: true,
        wrapIndex: (working) => ({
          ...working,
          retire: async (input) => {
            if (broken.value) throw new Error('index connection reset');
            return working.retire(input);
          }
        })
      });
      const us = harness.cell('us-east-1');
      const grace = await harness.placeUser('us-east-1', 'grace@example.com');
      const routed = await createApiKey(us.config, { userId: grace.id, name: 'routed' }, { now: harness.clock.now });
      const legacy = await createApiKey(us.config, { userId: grace.id, name: 'legacy' }, { now: harness.clock.now, ...BEFORE_OPT_IN });
      expect((await harness.call(routed.secret)).status).toBe(200);
      broken.value = state === 'failing';

      const deletion = await onTestClock(harness.clock.now(), () => deleteAccountForUser(us.config, {}, { user: grace }));
      if (state === 'healthy') {
        // The identity key was resolved before the user was deleted: both entries retired, both rows deleted.
        expect(deletion.counts).toMatchObject({ apiKeys: 2, users: 1 });
        expect(deletion.counts.apiKeysAwaitingPlacementRetirement).toBeUndefined();
      } else {
        expect(deletion.counts).toMatchObject({ apiKeys: 0, apiKeysAwaitingPlacementRetirement: 2, users: 1 });
        expect(await harness.call(routed.secret)).toEqual({ status: 401, body: { error: 'cell-refused', regionId: 'us-east-1' } });
        broken.value = false;
        // The same resolver cannot key the deleted owner: each entry (the legacy key's
        // short-lived fencing entry too) is retired under the identity it names, and
        // both kept rows are deleted.
        expect(await backfillAuthFnCredentialPlacements(us.config, { now: harness.clock.now }))
          .toEqual({ indexed: 0, unchanged: 0, retired: 2, conflicts: 0, removed: 2, skipped: {} });
      }
      expect(await backfillAuthFnCredentialPlacements(us.config, { now: harness.clock.now }))
        .toEqual({ indexed: 0, unchanged: 0, retired: 0, conflicts: 0, removed: 0, skipped: {} });
      expect(await listApiKeysForUser(us.config, grace.id)).toEqual([]);
      expect(await harness.index.resolve(routed.record.secretHash)).toBeNull();
      await expect(harness.index.put({
        credentialHash: routed.record.secretHash,
        identityKey: idOf(grace.id),
        expiresAt: AUTHFN_NON_EXPIRING_CREDENTIAL_PLACEMENT_EXPIRY
      })).rejects.toBeInstanceOf(AuthFnConflictError);
      for (const key of [routed, legacy]) {
        expect(await harness.call(key.secret)).toEqual({ status: 401, body: { error: 'host-challenge' } });
      }
      expect(harness.executed).toEqual(['us-east-1']);
    }
  );

  it('fences a revoked key from the time of the write, and reports an unconfirmed fence as retryable', async () => {
    const harness = createHarness();
    const ada = await harness.placeUser('us-east-1', 'ada@example.com');
    const us = harness.cell('us-east-1');
    const now = harness.clock.now;
    const slow = await createApiKey(us.config, { userId: ada.id, name: 'slow-identity' }, { now, ...BEFORE_OPT_IN });
    const late = await createApiKey(us.config, { userId: ada.id, name: 'late-write' }, { now, ...BEFORE_OPT_IN });
    const write = (key: typeof slow) => ({
      credentialHash: key.record.secretHash,
      identityKey: idOf(ada.id),
      expiresAt: AUTHFN_NON_EXPIRING_CREDENTIAL_PLACEMENT_EXPIRY
    });

    // Resolving the identity outlasts the fence TTL counted from the revocation; the fence still lands.
    await revokeApiKeyById(us.config, slow.keyId, {
      now,
      credentialPlacement: {
        index: harness.index,
        identityKeyForUserId: (userId) => {
          harness.clock.advance(AUTHFN_RETIRED_CREDENTIAL_FENCE_TTL_MS / 1000 + 1);
          return idOf(userId);
        }
      }
    });
    await expect(harness.index.put(write(slow))).rejects.toBeInstanceOf(AuthFnConflictError);

    // The index applies the fencing write only after it has expired: the revocation is not reported as done.
    const placement = {
      index: {
        ...harness.index,
        put: async (input: Parameters<AuthFnCredentialPlacementIndex['put']>[0]) => {
          harness.clock.advance(AUTHFN_RETIRED_CREDENTIAL_FENCE_TTL_MS / 1000 + 1);
          return harness.index.put(input);
        }
      },
      identityKeyForUserId: idOf
    };
    await expect(revokeApiKeyById(us.config, late.keyId, { now, credentialPlacement: placement }))
      .rejects.toBeInstanceOf(AuthFnPlacementDirectoryUnavailableError);
    // A repeated revocation fences it.
    await revokeApiKeyById(us.config, late.keyId, { now });
    await expect(harness.index.put(write(late))).rejects.toBeInstanceOf(AuthFnConflictError);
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
    expect(resolveAuthFnCredentialPlacement(withEnvironment({ index, identityKeyForUserId: idOf, indexId: 'test-index-b' }))?.indexId)
      .toBe('test-index-b');
    expect(resolveAuthFnCredentialPlacement(withEnvironment({ index, identityKeyForUserId: idOf, indexId: 'test-index-\u{1F600}' }))?.indexId)
      .toBe('test-index-\u{1F600}');
    expect(resolveAuthFnCredentialPlacement(withEnvironment({ index, identityKeyForUserId: idOf, indexId: '\u{1F600}'.repeat(255) }))?.indexId)
      .toBe('\u{1F600}'.repeat(255));
    for (const indexId of ['', 'x'.repeat(256), '\u{1F600}'.repeat(256), 7, 'index\0a', 'index-\uD800']) {
      expect(() => resolveAuthFnCredentialPlacement(withEnvironment({ index, identityKeyForUserId: idOf, indexId })))
        .toThrow('indexId must be a well-formed string');
    }
    expect(() => resolveAuthFnCredentialPlacement(withEnvironment({ index })))
      .toThrow('requires identityKeyForUserId');
    expect(() => resolveAuthFnCredentialPlacement(withEnvironment({ index: {}, identityKeyForUserId: idOf })))
      .toThrow('requires an index');
    // With the OAuth provider installed, an indexId is required, so grant revocations record what they retired.
    const withOAuth = (credentialPlacement: object) =>
      ({ ...withEnvironment(credentialPlacement), plugins: [multiRegionPlugin, { name: 'oauthProvider' }] }) as never;
    expect(() => resolveAuthFnCredentialPlacement(withOAuth({ index, identityKeyForUserId: idOf })))
      .toThrow('requires indexId when the OAuth provider is installed');
    expect(resolveAuthFnCredentialPlacement(withOAuth({ index, identityKeyForUserId: idOf, indexId: 'test-index-a' }))?.indexId)
      .toBe('test-index-a');
    // Without the multi-region plugin installed, the environment's settings are ignored.
    expect(resolveAuthFnCredentialPlacement({ ...withEnvironment({ index, identityKeyForUserId: idOf }), plugins: [] })).toBeNull();
  });
});
