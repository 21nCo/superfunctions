import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { createRouter, type Router } from '@superfunctions/http';
import type { AuthFnRuntimeConfig } from 'authfn';
import {
  createAuthFnBearerIdentityResolver,
  createInMemoryAuthFnCredentialPlacementIndex,
  hashAuthFnCredential,
  type AuthFnCredentialPlacementIndex
} from 'authfn/core/credential-placement';
import {
  AUTHFN_PLACEMENT_RETIREMENT_DEADLINE_MS,
  backfillAuthFnCredentialPlacements,
  resolveAuthFnCredentialPlacement
} from 'authfn/core/credential-placement-lifecycle';
import { removePreVerificationAccess } from 'authfn/core/account-claim';
import { deleteAccountForUser } from 'authfn/core/account';
import { authenticateApiKey, createApiKey, createApiKeyCredentialPlacementSource } from 'authfn/core/api-keys';
import { authenticateSessionToken, hashSecret } from 'authfn/core/sessions';
import { AuthFnConfigError, AuthFnConflictError, AuthFnPlacementDirectoryUnavailableError } from 'authfn/core/errors';
import { authFnMultiRegionEnvironment } from 'authfn/core/regions';
import {
  authFnVerifiedRoutingIdentityKey,
  createAuthFnCanonicalGateway,
  createAuthFnCellPlacementMiddleware,
  createInMemoryAuthFnPlacementDirectory,
  createInMemoryAuthFnRoutingReplayStore
} from 'authfn/core/gateway-routing';
import type { AuthFnIdentityPlacementDirectoryAdapter, AuthFnRoutingKeyring } from 'authfn/plugin-types';
import {
  authFnOAuthProviderPlugin,
  disconnectOAuthClient,
  eraseOAuthUserData,
  OAUTH_DEVICE_CODE_GRANT_TYPE,
  revokeOAuthGrant,
  verifyOAuthAccessToken,
  type OAuthProviderClient
} from '../index.js';
import {
  claimCode,
  createGrantWithCode,
  createOAuthProviderSchema,
  findGrant,
  findToken,
  revokeGrant,
  stageTokens,
  type OAuthStore
} from '../store.js';
import { createProviderApp, MEMOTRON, RFC6749_CLIENT, RFC7636_CHALLENGE, setupProvider } from './harness.js';
import { generateDrizzleSchemaFile, generateLibraryAbstractSchema } from '../../../../packages/cli/src/utils/schema-generators.js';

const AUTHORITY = 'https://api.example.com';
const keyring: AuthFnRoutingKeyring = { active: { keyId: 'routing-test', secret: 'test-routing-secret-with-enough-entropy' } };
/** The test cells' stable placement key for a user ID. */
const idOf = (userId: string) => `user:${userId}`;

type Provider = Awaited<ReturnType<typeof setupProvider>>;

interface IndexFaults {
  failPuts?: { value: boolean };
  /** Runs before each put, for example to stall one. */
  beforePut?: { value: ((credentialHash: string) => Promise<void>) | null };
  /** `fail` rejects every retire; `hang` never settles one. */
  retires?: { value: 'ok' | 'fail' | 'hang' };
  /** Called as each retire starts, with its credential hash. */
  onRetire?: { value: ((credentialHash: string) => void) | null };
  /** Delays each retire, as a healthy but distant index does. */
  retireLatencyMs?: { value: number };
  /** Rejects the retire of these credential hashes only. */
  failRetiresOf?: Set<string>;
}

/** The index reads the cells' shared test clock. */
function createIndex(options: IndexFaults = {}) {
  const clock = { now: () => new Date('2026-11-14T00:00:00.000Z') };
  const inner = createInMemoryAuthFnCredentialPlacementIndex({ now: () => clock.now() });
  const index: AuthFnCredentialPlacementIndex = {
    ...inner,
    put: async (input) => {
      await options.beforePut?.value?.(input.credentialHash);
      if (options.failPuts?.value) throw new Error('index connection refused');
      return inner.put(input);
    },
    retire: async (input) => {
      options.onRetire?.value?.(input.credentialHash);
      const latency = options.retireLatencyMs?.value ?? 0;
      if (latency > 0) await new Promise((resolve) => setTimeout(resolve, latency));
      if (options.retires?.value === 'fail' || options.failRetiresOf?.has(input.credentialHash)) throw new Error('index connection reset');
      if (options.retires?.value === 'hang') return new Promise<never>(() => undefined);
      return inner.retire(input);
    }
  };
  return { index, clock };
}

/** Two OAuth provider cells behind the slice 1 gateway, sharing one credential placement index. */
async function createCells(options: IndexFaults = {}) {
  const { index, clock } = createIndex(options);
  const credentialPlacement = { index, identityKeyForUserId: idOf, indexId: 'test-index-a' };
  const us = await setupProvider({ credentialPlacement, email: 'ada@example.com' });
  const eu = await setupProvider({ credentialPlacement, email: 'grace@example.com' });
  clock.now = us.now;
  const directory = createInMemoryAuthFnPlacementDirectory([
    { identityKey: idOf(us.user.id), regionId: 'us-east-1', epoch: 1, state: 'active', updatedAt: '2026-11-14T00:00:00.000Z' },
    { identityKey: idOf(eu.user.id), regionId: 'eu-west-1', epoch: 1, state: 'active', updatedAt: '2026-11-14T00:00:00.000Z' }
  ]);
  const executed: string[] = [];
  const cells = new Map<string, Router>([
    ['us-east-1', resourceCell('us-east-1', us, directory, executed)],
    ['eu-west-1', resourceCell('eu-west-1', eu, directory, executed)]
  ]);
  const gateway = createAuthFnCanonicalGateway<Router>({
    publicAuthority: AUTHORITY,
    placementDirectory: directory,
    keyring,
    resolveIdentity: () => { throw new Error('only resource routes are used here'); },
    selectInitialRegion: () => 'us-east-1',
    resolveCell: (regionId) => {
      const target = cells.get(regionId);
      return target ? { regionId, audience: `cell:${regionId}`, target } : null;
    },
    dispatch: (target, request) => target.handle(request),
    resourceRoutes: {
      classify: (request) => (new URL(request.url).pathname === '/mcp' ? 'mcp' : null),
      resolveIdentity: createAuthFnBearerIdentityResolver({ index }),
      challenge: () => Response.json({ error: 'host-challenge' }, { status: 401 })
    }
  });
  const call = async (token: string) => {
    const response = await gateway.handle(new Request(`${AUTHORITY}/mcp`, { headers: { authorization: `Bearer ${token}` } }));
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const advance = (seconds: number) => { us.advance(seconds); eu.advance(seconds); };
  const store = (cell: Provider): OAuthStore => ({ database: cell.database, namespace: 'authfn', credentialPlacement: { index, identityKeyForUserId: idOf } });
  /** A host's call with the cell's AuthFn runtime config as the store, without an explicit placement. */
  const runtimeConfig = (cell: Provider): OAuthStore => ({
    database: cell.database,
    namespace: 'authfn',
    plugins: [{ name: 'multiRegion' }] as AuthFnRuntimeConfig['plugins'],
    environment: authFnMultiRegionEnvironment({ credentialPlacement })
  });
  /** The cell's full runtime config: the OAuth provider and its own placement, for a backfill. */
  const cellConfig = (cell: Provider) => ({
    ...runtimeConfig(cell),
    plugins: [authFnOAuthProviderPlugin(), { name: 'multiRegion' }]
  }) as unknown as AuthFnRuntimeConfig;
  return { index, us, eu, call, advance, executed, store, runtimeConfig, cellConfig };
}

function resourceCell(regionId: string, provider: Provider, directory: AuthFnIdentityPlacementDirectoryAdapter, executed: string[]): Router {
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
      path: '/mcp',
      handler: async (request) => {
        // The cell verifies the token under its own validity rule; the index only routed it here.
        const token = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
        const info = await verifyOAuthAccessToken({ database: provider.database }, token, { resource: MEMOTRON, now: provider.now });
        if (!info || idOf(info.userId) !== authFnVerifiedRoutingIdentityKey(request)) {
          return Response.json({ error: 'cell-refused', regionId }, { status: 401 });
        }
        executed.push(regionId);
        return Response.json({ executedIn: regionId });
      }
    }]
  });
}

/** Issues a code for the cell's user without the browser half, for staging tokens directly. */
async function issueCode(provider: Provider, store: OAuthStore) {
  const { grantId } = await createGrantWithCode(store, {
    clientId: RFC6749_CLIENT.clientId,
    userId: provider.user.id,
    resource: MEMOTRON,
    scopes: ['memotron:read'],
    redirectUri: RFC6749_CLIENT.redirectUris[0],
    codeChallenge: RFC7636_CHALLENGE,
    now: provider.now()
  });
  const grant = (await findGrant(store, grantId))!;
  const codes = await store.database.findMany<{ id: string }>({
    model: 'oauth_provider_codes',
    where: [{ field: 'grantId', operator: 'eq', value: grantId }],
    namespace: 'authfn'
  });
  return { grant, codeId: codes[0].id };
}

const challenged = { status: 401, body: { error: 'host-challenge' } };

/** A public device-flow client, configured ahead of time. */
const CLI: OAuthProviderClient = { clientId: 'memotron-cli', name: 'Memotron CLI', redirectUris: ['http://127.0.0.1/callback'] };

/** One opted-in cell with the device grant on, sharing the index's clock. */
async function createDeviceCell(options: IndexFaults = {}) {
  const { index, clock } = createIndex(options);
  const provider = await setupProvider({ clients: [CLI], device: {}, credentialPlacement: { index, identityKeyForUserId: idOf, indexId: 'test-index-a' } });
  clock.now = provider.now;
  const start = async () => {
    const response = await provider.handle('/auth/oauth/device_authorization', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: CLI.clientId, resource: MEMOTRON })
    });
    return await response.json() as { device_code: string; user_code: string; interval: number };
  };
  const decide = (userCode: string) => provider.handle('/auth/oauth/device', {
    method: 'POST',
    headers: { cookie: provider.cookie, 'content-type': 'application/json', 'x-authfn-csrf': provider.session.csrfToken },
    body: JSON.stringify({ user_code: userCode, decision: 'approve' })
  });
  const poll = (deviceCode: string) =>
    provider.token({ grant_type: OAUTH_DEVICE_CODE_GRANT_TYPE, device_code: deviceCode, client_id: CLI.clientId });
  return { index, provider, start, decide, poll };
}

/** Makes reads of the tokens issued under a grant fail while `failing.value` is set. */
function failTokenInventoryReads(provider: Provider, failing: { value: boolean }) {
  const findMany = provider.database.findMany.bind(provider.database);
  provider.database.findMany = (async (args: Parameters<typeof findMany>[0]) => {
    if (failing.value && args.model === 'oauth_provider_tokens' && args.where?.some((clause) => clause.field === 'grantId')) {
      throw new Error('token inventory read failed');
    }
    return findMany(args);
  }) as typeof provider.database.findMany;
}

/** Runs a revocation and checks it settled within the placement retirement deadline (with slack). */
async function withinRetirementDeadline<T>(run: () => Promise<T>): Promise<T> {
  const started = performance.now();
  try {
    return await run();
  } finally {
    expect(performance.now() - started).toBeLessThan(AUTHFN_PLACEMENT_RETIREMENT_DEADLINE_MS + 1_000);
  }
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

/** Deletes the cell's signed-in account over HTTP, so the OAuth provider's deletion hook runs. */
function deleteAccountOverHttp(cell: Provider): Promise<Response> {
  return onTestClock(cell.now(), () => cell.handle('/auth/account', {
    method: 'DELETE',
    headers: { cookie: cell.cookie, 'x-authfn-csrf': cell.session.csrfToken }
  }));
}

/** The token rows that name the cell's signed-in user. */
function tokenRowsOf(cell: Provider): Promise<unknown[]> {
  return cell.database.findMany({
    model: 'oauth_provider_tokens',
    where: [{ field: 'userId', operator: 'eq', value: cell.user.id }],
    namespace: 'authfn'
  });
}

describe('OAuth provider credential placements', () => {
  it('routes committed access tokens to their issuing cell and challenges revoked and expired ones', async () => {
    const { index, us, eu, call, advance, executed } = await createCells();
    const usTokens = await us.obtainTokens();
    const euTokens = await eu.obtainTokens();
    expect(await index.resolve(hashAuthFnCredential(usTokens.access_token))).toEqual({
      credentialHash: hashAuthFnCredential(usTokens.access_token),
      identityKey: idOf(us.user.id),
      expiresAt: '2026-11-14T01:00:00.000Z'
    });
    expect(await index.resolve(hashAuthFnCredential(usTokens.refresh_token))).toMatchObject({
      identityKey: idOf(us.user.id),
      expiresAt: '2026-12-14T00:00:00.000Z'
    });

    expect(await call(usTokens.access_token)).toEqual({ status: 200, body: { executedIn: 'us-east-1' } });
    expect(await call(euTokens.access_token)).toEqual({ status: 200, body: { executedIn: 'eu-west-1' } });

    expect((await us.revoke(usTokens.access_token)).status).toBe(200);
    expect(await call(usTokens.access_token)).toEqual(challenged);

    advance(3600);
    expect(await call(euTokens.access_token)).toEqual(challenged);
    expect(executed).toEqual(['us-east-1', 'eu-west-1']);
  });

  it('retires a rotated refresh token and every token of a revoked grant', async () => {
    const { index, us, call, store, runtimeConfig } = await createCells();
    const first = await us.obtainTokens();
    const rotated = await (await us.refresh(first.refresh_token)).json() as { access_token: string; refresh_token: string };
    expect(await index.resolve(hashAuthFnCredential(first.refresh_token))).toBeNull();
    expect(await index.resolve(hashAuthFnCredential(rotated.refresh_token))).toMatchObject({ identityKey: idOf(us.user.id) });
    expect((await call(rotated.access_token)).status).toBe(200);
    expect((await call(first.access_token)).status).toBe(200);

    // Revoking the refresh token revokes its grant, with every access token issued under it.
    expect((await us.revoke(rotated.refresh_token)).status).toBe(200);
    for (const token of [first.access_token, rotated.access_token]) expect(await call(token)).toEqual(challenged);
    expect(await index.resolve(hashAuthFnCredential(rotated.refresh_token))).toBeNull();

    // A host revoking a grant with the cell's runtime config retires its tokens' entries too.
    const other = await us.obtainTokens();
    const grantId = (await findToken(store(us), other.access_token))!.grantId;
    expect(await revokeOAuthGrant(runtimeConfig(us), grantId, { now: us.now })).toBe(true);
    for (const token of [other.access_token, other.refresh_token]) {
      expect(await index.resolve(hashAuthFnCredential(token))).toBeNull();
    }
    expect(await call(other.access_token)).toEqual(challenged);
  });

  it('returns no tokens and spends no code when the index fails during the exchange', async () => {
    const failPuts = { value: false };
    const { us, call } = await createCells({ failPuts });
    const callback = await us.authorize();
    const code = callback.searchParams.get('code')!;
    failPuts.value = true;

    const refused = await us.exchange(code);
    expect(refused.status).toBe(503);
    const body = await refused.json() as Record<string, unknown>;
    expect(body.error).toBe('temporarily_unavailable');
    expect(body).not.toHaveProperty('access_token');

    // The code is still unspent: a retry once the index recovers succeeds.
    failPuts.value = false;
    const retried = await us.exchange(code);
    expect(retried.status).toBe(200);
    const tokens = await retried.json() as { access_token: string };
    expect((await call(tokens.access_token)).status).toBe(200);
  });

  it('answers an exchange with the retryable error in bounded time when the index write hangs, spending no code', async () => {
    const beforePut = { value: null as ((credentialHash: string) => Promise<void>) | null };
    const { us } = await createCells({ beforePut });
    const code = (await us.authorize()).searchParams.get('code')!;
    beforePut.value = () => new Promise<void>(() => undefined);

    const refused = await withinRetirementDeadline(() => us.exchange(code));
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({ error: 'temporarily_unavailable' });
    beforePut.value = null;
    expect((await us.exchange(code)).status).toBe(200);
  }, 15_000);

  it('retires an exchange\'s index write that lands after the exchange gave up', async () => {
    const beforePut = { value: null as ((credentialHash: string) => Promise<void>) | null };
    const onRetire: IndexFaults['onRetire'] = { value: null };
    const { index, us } = await createCells({ beforePut, onRetire });
    const code = (await us.authorize()).searchParams.get('code')!;
    const late: string[] = [];
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const retired = new Set<string>();
    onRetire.value = (hash) => { retired.add(hash); };
    beforePut.value = async (credentialHash) => {
      late.push(credentialHash);
      await blocked;
    };

    try {
      expect((await us.exchange(code)).status).toBe(503);
      expect(late).toHaveLength(2);
      expect(new Set(late).size).toBe(2);
    } finally {
      release();
    }
    await vi.waitFor(async () => {
      for (const hash of late) {
        expect(retired.has(hash) && await index.resolve(hash) === null).toBe(true);
      }
    });
  }, 15_000);

  it('retires the other token placement when one write rejects without spending the code', async () => {
    const beforePut: IndexFaults['beforePut'] = { value: null };
    const onRetire: IndexFaults['onRetire'] = { value: null };
    const { index, us } = await createCells({ beforePut, onRetire });
    const code = (await us.authorize()).searchParams.get('code')!;
    const attempted: string[] = [];
    const retired = new Set<string>();
    onRetire.value = (hash) => { retired.add(hash); };
    beforePut.value = async (hash) => {
      attempted.push(hash);
      if (attempted.length === 2) throw new Error('test index write failed');
    };

    expect((await us.exchange(code)).status).toBe(503);
    expect(attempted).toHaveLength(2);
    await vi.waitFor(async () => {
      expect(retired).toEqual(new Set(attempted));
      expect(await index.resolve(attempted[0])).toBeNull();
    });
    beforePut.value = null;
    expect((await us.exchange(code)).status).toBe(200);
  });

  it('answers a refresh without waiting on a hanging retirement of the spent token', async () => {
    const retires = { value: 'ok' as 'ok' | 'fail' | 'hang' };
    const { index, us, call } = await createCells({ retires });
    const first = await us.obtainTokens();
    retires.value = 'hang';
    const started = Date.now();
    const refreshed = await us.refresh(first.refresh_token);
    expect(refreshed.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(4_000);
    const rotated = await refreshed.json() as { access_token: string; refresh_token: string };
    expect(await call(rotated.access_token)).toEqual({ status: 200, body: { executedIn: 'us-east-1' } });
    expect(await index.resolve(hashAuthFnCredential(rotated.refresh_token))).toMatchObject({ identityKey: idOf(us.user.id) });
  });

  it('answers a revocation whose retirement failed as retryable, and keeps replays invalid_grant', async () => {
    const retires = { value: 'ok' as 'ok' | 'fail' | 'hang' };
    const { us, call } = await createCells({ retires });
    const tokens = await us.obtainTokens();
    retires.value = 'fail';

    // RFC 7009: the token is revoked, the client is told to retry.
    const failed = await us.revoke(tokens.access_token);
    expect(failed.status).toBe(503);
    expect(await failed.json()).toMatchObject({ error: 'temporarily_unavailable' });
    expect(await call(tokens.access_token)).toEqual({ status: 401, body: { error: 'cell-refused', regionId: 'us-east-1' } });

    // A replayed code still answers invalid_grant and revokes its grant.
    const callback = await us.authorize();
    const code = callback.searchParams.get('code')!;
    const issued = await (await us.exchange(code)).json() as { access_token: string; refresh_token: string };
    const replay = await us.exchange(code);
    expect(replay.status).toBe(400);
    expect(await replay.json()).toMatchObject({ error: 'invalid_grant' });
    expect(await call(issued.access_token)).toEqual({ status: 401, body: { error: 'cell-refused', regionId: 'us-east-1' } });

    // Retrying once the index recovers retires the entries the failures left.
    retires.value = 'ok';
    expect((await us.revoke(tokens.access_token)).status).toBe(200);
    expect((await us.revoke(issued.refresh_token)).status).toBe(200);
    for (const token of [tokens.access_token, issued.access_token, issued.refresh_token]) {
      expect(await call(token)).toEqual(challenged);
    }
  });

  it.each(['code', 'refresh', 'device'] as const)(
    'answers a %s replay with invalid_grant promptly when the index hangs, with the grant revoked',
    async (kind) => {
      const retires = { value: 'ok' as 'ok' | 'fail' | 'hang' };
      const { provider, start, decide, poll } = await createDeviceCell({ retires });
      let live: { access_token: string };
      let replay: () => Promise<Response>;
      if (kind === 'code') {
        const code = (await provider.authorize()).searchParams.get('code')!;
        live = await (await provider.exchange(code)).json() as { access_token: string };
        replay = () => provider.exchange(code);
      } else if (kind === 'refresh') {
        const first = await provider.obtainTokens();
        live = await (await provider.refresh(first.refresh_token)).json() as { access_token: string };
        replay = () => provider.refresh(first.refresh_token);
      } else {
        const device = await start();
        expect((await decide(device.user_code)).status).toBe(200);
        live = await (await poll(device.device_code)).json() as { access_token: string };
        provider.advance(device.interval + 1);
        replay = () => poll(device.device_code);
      }
      const plain = { database: provider.database };
      expect(await verifyOAuthAccessToken(plain, live.access_token, { resource: MEMOTRON, now: provider.now })).not.toBeNull();
      retires.value = 'hang';

      const started = Date.now();
      const response = await replay();
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'invalid_grant' });
      expect(Date.now() - started).toBeLessThan(4_000);
      const grantId = (await findToken(plain, live.access_token))!.grantId;
      expect((await findGrant(plain, grantId))!.revokedAt).toBeTruthy();
      expect(await verifyOAuthAccessToken(plain, live.access_token, { resource: MEMOTRON, now: provider.now })).toBeNull();
    },
    15_000
  );

  it('withdraws an authorization disconnected mid-approval even when reading its grant\'s tokens fails', async () => {
    const { us } = await createCells();
    const store: OAuthStore = { database: us.database, namespace: 'authfn' };
    const failing = { value: false };
    failTokenInventoryReads(us, failing);
    const response = await us.getAuthorize(us.authorizeQuery());
    expect(response.status).toBe(200);
    const consent = us.consents[us.consents.length - 1];
    const creatingGrant = us.control.arm('oauth_provider_grants');
    const decided = us.decide({ ...consent.params }, 'approve');
    await creatingGrant;
    // The app is disconnected while the approval creates its grant.
    await disconnectOAuthClient(store, { userId: us.user.id, clientId: RFC6749_CLIENT.clientId, resource: MEMOTRON, now: us.now });
    failing.value = true;
    us.control.release();

    const answered = await decided;
    expect(answered.status).toBe(200);
    expect((await answered.json() as { data: { redirectTo: string } }).data.redirectTo).toContain('error=access_denied');
    failing.value = false;
    const grants = await us.database.findMany<{ revokedAt?: Date | null }>({ model: 'oauth_provider_grants', namespace: 'authfn' });
    expect(grants).toHaveLength(1);
    expect(grants[0].revokedAt).toBeTruthy();
    expect(await us.database.findMany({ model: 'oauth_provider_consents', namespace: 'authfn' })).toEqual([]);
  });

  it('records a device approval withdrawn mid-approval as denied even when reading its grant\'s tokens fails', async () => {
    const { provider, start, decide, poll } = await createDeviceCell();
    const store: OAuthStore = { database: provider.database, namespace: 'authfn' };
    const failing = { value: false };
    failTokenInventoryReads(provider, failing);
    const device = await start();
    const creatingGrant = provider.control.arm('oauth_provider_grants');
    const decided = decide(device.user_code);
    await creatingGrant;
    await disconnectOAuthClient(store, { userId: provider.user.id, clientId: CLI.clientId, resource: MEMOTRON, now: provider.now });
    failing.value = true;
    provider.control.release();

    // The approval answers that it was withdrawn, not a server error.
    const answered = await decided;
    expect(answered.status).toBe(400);
    expect(await answered.json()).toMatchObject({ error: 'access_denied' });
    failing.value = false;
    const row = await provider.database.findOne<{ decision?: string | null }>({
      model: 'oauth_provider_device_codes',
      where: [{ field: 'deviceCodeHash', operator: 'eq', value: hashSecret(device.device_code) }],
      namespace: 'authfn'
    });
    expect(row?.decision).toBe('denied');
    const polled = await poll(device.device_code);
    expect(polled.status).toBe(400);
    expect(await polled.json()).toMatchObject({ error: 'access_denied' });
  });

  it('never authenticates a staged token whose claim lost or never committed', async () => {
    const { index, us, call, store } = await createCells();
    const cellStore = store(us);
    const { grant, codeId } = await issueCode(us, cellStore);
    const winner = await stageTokens(cellStore, grant, grant.scopes, us.now(), codeId);
    const loser = await stageTokens(cellStore, grant, grant.scopes, us.now(), codeId);
    const unclaimed = await issueCode(us, cellStore);
    const uncommitted = await stageTokens(cellStore, unclaimed.grant, unclaimed.grant.scopes, us.now(), unclaimed.codeId);
    expect(await claimCode(cellStore, codeId, us.now(), winner.claimId)).toBe(true);
    expect(await claimCode(cellStore, codeId, us.now(), loser.claimId)).toBe(false);

    // Their entries were written before the claim, so they route; the cell refuses them.
    for (const staged of [loser, uncommitted]) {
      expect(await index.resolve(hashAuthFnCredential(staged.tokens.accessToken))).not.toBeNull();
      expect(await call(staged.tokens.accessToken)).toEqual({ status: 401, body: { error: 'cell-refused', regionId: 'us-east-1' } });
    }
    expect(await call(winner.tokens.accessToken)).toEqual({ status: 200, body: { executedIn: 'us-east-1' } });

    // The losing exchange revokes the grant as a replay, which retires every staged entry.
    await revokeGrant(cellStore, grant.id, 'code_replay', us.now());
    for (const staged of [winner, loser]) {
      expect(await call(staged.tokens.accessToken)).toEqual(challenged);
      // A delayed issuance write landing after the revocation cannot restore the entry.
      const write = {
        credentialHash: hashAuthFnCredential(staged.tokens.accessToken),
        identityKey: idOf(us.user.id),
        expiresAt: staged.records[0].expiresAt
      };
      await expect(index.put(write)).rejects.toBeInstanceOf(AuthFnConflictError);
      expect(await index.resolve(write.credentialHash)).toBeNull();
    }
  });

  it('backfills a cell twice and reads back the same valid entries', async () => {
    const { index, clock } = createIndex();
    // The cell's tokens from before it opted in.
    const cell = await setupProvider();
    clock.now = cell.now;
    const store: OAuthStore = { database: cell.database, namespace: 'authfn' };
    const expiredAccess = await cell.obtainTokens();
    cell.advance(3600);
    const live = await cell.obtainTokens();
    const spent = await cell.obtainTokens();
    const rotated = await (await cell.refresh(spent.refresh_token)).json() as { access_token: string; refresh_token: string };
    const revokedGrant = await cell.obtainTokens();
    await cell.revoke(revokedGrant.refresh_token);
    const revokedAccess = await cell.obtainTokens();
    await cell.revoke(revokedAccess.access_token);
    const unclaimed = await issueCode(cell, store);
    const staged = (await stageTokens(store, unclaimed.grant, unclaimed.grant.scopes, cell.now(), unclaimed.codeId)).tokens;

    const valid = [
      expiredAccess.refresh_token,
      live.access_token,
      live.refresh_token,
      spent.access_token,
      rotated.access_token,
      rotated.refresh_token,
      revokedAccess.refresh_token
    ];
    const invalid = [
      expiredAccess.access_token,
      spent.refresh_token,
      revokedGrant.access_token,
      revokedGrant.refresh_token,
      revokedAccess.access_token,
      staged.accessToken,
      staged.refreshToken
    ];
    const readBack = () => Promise.all([...valid, ...invalid].map((token) => index.resolve(hashAuthFnCredential(token))));
    expect((await readBack()).every((entry) => entry === null)).toBe(true);

    const config = { database: cell.database, namespace: 'authfn', plugins: [authFnOAuthProviderPlugin()] } as unknown as AuthFnRuntimeConfig;
    const placement = { index, identityKeyForUserId: idOf };
    const first = await backfillAuthFnCredentialPlacements(config, { placement, now: cell.now, pageSize: 3 });
    // The unexpired revoked and rotated tokens' hashes are left retired, fencing them.
    const notIndexed = {
      'expired:oauth_access_token': 1,
      'uncommitted:oauth_access_token': 1,
      'uncommitted:oauth_refresh_token': 1
    };
    expect(first).toEqual({ indexed: 7, unchanged: 0, retired: 4, conflicts: 0, removed: 0, skipped: notIndexed });
    const entries = await readBack();
    const owner = idOf(cell.user.id);
    expect(entries.slice(0, valid.length)).toEqual(valid.map((token) => expect.objectContaining({
      credentialHash: hashAuthFnCredential(token),
      identityKey: owner
    })));
    expect(entries.slice(valid.length)).toEqual(invalid.map(() => null));

    const second = await backfillAuthFnCredentialPlacements(config, { placement, now: cell.now });
    expect(second).toEqual({
      indexed: 0,
      unchanged: 7,
      retired: 0,
      conflicts: 0,
      removed: 0,
      skipped: {
        ...notIndexed,
        'rotated:oauth_refresh_token': 1,
        'revoked:oauth_access_token': 2,
        'revoked:oauth_refresh_token': 1
      }
    });
    expect(await readBack()).toEqual(entries);

    // A token revoked on the cell after a backfill loses its entry on the next one.
    await cell.revoke(live.access_token);
    const third = await backfillAuthFnCredentialPlacements(config, { placement, now: cell.now });
    expect(third).toMatchObject({ indexed: 0, unchanged: 6, retired: 1 });
    expect(await index.resolve(hashAuthFnCredential(live.access_token))).toBeNull();
  });

  it('keeps a rotated refresh token unroutable when a stale backfill write lands after its rotation', async () => {
    const beforePut: NonNullable<IndexFaults['beforePut']> = { value: null };
    const { index, clock } = createIndex({ beforePut });
    // Issued and rotated on a cell that maintains no entries, as before it opted in.
    const cell = await setupProvider();
    clock.now = cell.now;
    const tokens = await cell.obtainTokens();
    const spentHash = hashAuthFnCredential(tokens.refresh_token);
    const config = { database: cell.database, namespace: 'authfn', plugins: [authFnOAuthProviderPlugin()] } as unknown as AuthFnRuntimeConfig;
    const placement = { index, identityKeyForUserId: idOf };

    // A backfill reads the refresh token as live and stalls before its write.
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const reached = new Promise<void>((resolve) => {
      beforePut.value = async (credentialHash) => {
        if (credentialHash !== spentHash) return;
        beforePut.value = null;
        resolve();
        await released;
      };
    });
    const stale = backfillAuthFnCredentialPlacements(config, { placement, now: cell.now });
    await reached;

    // The token rotates without anything reaching the index; a fresh backfill fences its hash.
    const rotated = await (await cell.refresh(tokens.refresh_token)).json() as { refresh_token: string };
    expect(await backfillAuthFnCredentialPlacements(config, { placement, now: cell.now })).toMatchObject({ retired: 1 });
    release();
    expect(await stale).toMatchObject({ conflicts: 1 });
    expect(await index.resolve(spentHash)).toBeNull();
    expect(await index.resolve(hashAuthFnCredential(rotated.refresh_token))).toMatchObject({ identityKey: idOf(cell.user.id) });
  });

  it.each(['fail', 'hang'] as const)(
    'revokes grants locally on an account claim when the index retire %ss, and a backfill retires their tokens',
    async (fault) => {
      const retires = { value: 'ok' as 'ok' | 'fail' | 'hang' };
      const { index, us, call } = await createCells({ retires });
      const tokens = await us.obtainTokens();
      const config = {
        database: us.database,
        namespace: 'authfn',
        plugins: [authFnOAuthProviderPlugin(), { name: 'multiRegion' }],
        environment: authFnMultiRegionEnvironment({ credentialPlacement: { index, identityKeyForUserId: idOf, indexId: 'test-index-a' } })
      } as unknown as AuthFnRuntimeConfig;
      retires.value = fault;

      await removePreVerificationAccess(config, us.user.id, us.now());
      // The grant is revoked at the cell; the token entries still route there and are refused.
      expect(await call(tokens.access_token)).toEqual({ status: 401, body: { error: 'cell-refused', regionId: 'us-east-1' } });
      expect(await us.database.findMany({ model: 'oauth_provider_consents', where: [], namespace: 'authfn' })).toEqual([]);
      const refreshed = await us.refresh(tokens.refresh_token);
      expect(refreshed.status).toBe(400);
      expect(await refreshed.json()).toMatchObject({ error: 'invalid_grant' });

      retires.value = 'ok';
      const placement = { index, identityKeyForUserId: idOf };
      expect(await backfillAuthFnCredentialPlacements(config, { placement, now: us.now })).toMatchObject({ indexed: 0, retired: 2 });
      expect(await call(tokens.access_token)).toEqual(challenged);
      expect(await index.resolve(hashAuthFnCredential(tokens.refresh_token))).toBeNull();
    },
    15_000
  );

  it('revokes every grant of a disconnected app locally before retiring their tokens', async () => {
    const retires = { value: 'ok' as 'ok' | 'fail' | 'hang' };
    const { index, us, call, runtimeConfig } = await createCells({ retires });
    const first = await us.obtainTokens();
    const second = await us.obtainTokens();
    const grantOf = async (token: string) => (await findToken(runtimeConfig(us), token))!.grantId;
    const grantIds = [await grantOf(first.access_token), await grantOf(second.access_token)];
    expect(grantIds[0]).not.toBe(grantIds[1]);
    retires.value = 'fail';

    // The index failure is reported only after both grants of the app are revoked at the cell.
    await expect(revokeOAuthGrant(runtimeConfig(us), grantIds[0], { now: us.now })).rejects.toBeInstanceOf(AuthFnPlacementDirectoryUnavailableError);
    for (const grantId of grantIds) expect((await findGrant(runtimeConfig(us), grantId))?.revokedAt).toBeInstanceOf(Date);
    for (const token of [first.access_token, second.access_token]) {
      expect(await call(token)).toEqual({ status: 401, body: { error: 'cell-refused', regionId: 'us-east-1' } });
    }

    // A retry once the index recovers retires both grants' tokens.
    retires.value = 'ok';
    expect(await revokeOAuthGrant(runtimeConfig(us), grantIds[0], { now: us.now })).toBe(false);
    for (const token of [first.access_token, first.refresh_token, second.access_token, second.refresh_token]) {
      expect(await index.resolve(hashAuthFnCredential(token))).toBeNull();
    }
    for (const token of [first.access_token, second.access_token]) expect(await call(token)).toEqual(challenged);
  });

  it('answers token, grant and app revocations with the retryable error in bounded time when the index hangs', async () => {
    const retires = { value: 'ok' as 'ok' | 'fail' | 'hang' };
    const { us, call, runtimeConfig } = await createCells({ retires });
    const first = await us.obtainTokens();
    const second = await us.obtainTokens();
    const third = await us.obtainTokens();
    retires.value = 'hang';
    const refused = { status: 401, body: { error: 'cell-refused', regionId: 'us-east-1' } };

    // RFC 7009: an access token alone, then a refresh token with its whole grant.
    for (const token of [first.access_token, second.refresh_token]) {
      const response = await withinRetirementDeadline(() => us.revoke(token));
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: 'temporarily_unavailable' });
    }
    // A host disconnecting the app, by grant.
    const grantId = (await findToken(runtimeConfig(us), third.access_token))!.grantId;
    await expect(withinRetirementDeadline(() => revokeOAuthGrant(runtimeConfig(us), grantId, { now: us.now })))
      .rejects.toBeInstanceOf(AuthFnPlacementDirectoryUnavailableError);
    // Every revocation committed at the cell before the index was waited on.
    for (const token of [first.access_token, second.access_token, third.access_token]) expect(await call(token)).toEqual(refused);
  }, 20_000);

  it('retires every grant of a disconnected app even when the first one outlasts the deadline', async () => {
    const retireLatencyMs = { value: 0 };
    const { index, us, call, runtimeConfig } = await createCells({ retireLatencyMs });
    let first = await us.obtainTokens();
    // Unexpired access tokens of earlier rotations keep the first grant's retirement long.
    for (let rotation = 0; rotation < 3; rotation += 1) {
      first = await (await us.refresh(first.refresh_token)).json() as typeof first;
    }
    const second = await us.obtainTokens();
    const grantId = (await findToken(runtimeConfig(us), first.access_token))!.grantId;
    retireLatencyMs.value = 700;

    await expect(withinRetirementDeadline(() => revokeOAuthGrant(runtimeConfig(us), grantId, { now: us.now })))
      .rejects.toBeInstanceOf(AuthFnPlacementDirectoryUnavailableError);
    // The retirement carries on past the deadline and reaches the second grant's tokens.
    const deadline = performance.now() + 10_000;
    while (performance.now() < deadline && await index.resolve(hashAuthFnCredential(second.refresh_token))) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    for (const token of [first.refresh_token, second.access_token, second.refresh_token]) {
      expect(await index.resolve(hashAuthFnCredential(token))).toBeNull();
    }
    expect(await call(second.access_token)).toEqual(challenged);
  }, 30_000);

  it('confirms the retirement of a rotated refresh token revoked by the client', async () => {
    const retires = { value: 'ok' as 'ok' | 'fail' | 'hang' };
    const retireLatencyMs = { value: 0 };
    const { index, us, call } = await createCells({ retires, retireLatencyMs });
    const spent = await us.obtainTokens();
    retires.value = 'fail';
    const current = await (await us.refresh(spent.refresh_token)).json() as typeof spent;
    expect(await index.resolve(hashAuthFnCredential(spent.refresh_token))).toMatchObject({ identityKey: idOf(us.user.id) });

    // Still failing: the revocation stands and the client is told to retry.
    expect((await us.revoke(spent.refresh_token)).status).toBe(503);
    expect(await call(current.access_token)).toEqual({ status: 401, body: { error: 'cell-refused', regionId: 'us-east-1' } });
    // Its own retirement is awaited, not left to the background, even on a slow index.
    retires.value = 'ok';
    retireLatencyMs.value = 200;
    expect((await us.revoke(spent.refresh_token)).status).toBe(200);
    expect(await index.resolve(hashAuthFnCredential(spent.refresh_token))).toBeNull();
  }, 20_000);

  it('revokes a grant without waiting on its confirmed rotation history, and only once an unconfirmed rotation is retired', async () => {
    const retires = { value: 'ok' as 'ok' | 'fail' | 'hang' };
    const retireLatencyMs = { value: 0 };
    const failRetiresOf = new Set<string>();
    const { index, us, call } = await createCells({ retires, retireLatencyMs, failRetiresOf });
    const spent = await us.obtainTokens();
    // The first rotation's retirement of the spent token fails: its entry still routes (to a refusing cell).
    failRetiresOf.add(hashAuthFnCredential(spent.refresh_token));
    let tokens = await (await us.refresh(spent.refresh_token)).json() as typeof spent;
    expect(await index.resolve(hashAuthFnCredential(spent.refresh_token))).toMatchObject({ identityKey: idOf(us.user.id) });
    for (let rotation = 0; rotation < 20; rotation += 1) {
      us.advance(3601);
      tokens = await (await us.refresh(tokens.refresh_token)).json() as typeof tokens;
    }
    retireLatencyMs.value = 100;

    // While the unconfirmed rotation still fails to retire, the revocation stands but is not confirmed.
    expect((await withinRetirementDeadline(() => us.revoke(tokens.refresh_token))).status).toBe(503);
    expect(await call(tokens.access_token)).toEqual(challenged);
    expect(await index.resolve(hashAuthFnCredential(spent.refresh_token))).toMatchObject({ identityKey: idOf(us.user.id) });

    failRetiresOf.clear();
    const started = performance.now();
    expect((await us.revoke(tokens.refresh_token)).status).toBe(200);
    // The confirmed rotations are not awaited (20 of them would take over 2 s).
    expect(performance.now() - started).toBeLessThan(1_000);
    // Success means the unconfirmed rotation's entry no longer routes, with no background work left.
    expect(await index.resolve(hashAuthFnCredential(spent.refresh_token))).toBeNull();
    expect(await index.resolve(hashAuthFnCredential(tokens.refresh_token))).toBeNull();
  }, 30_000);

  it('revokes a grant without waiting on rotation history the cell\'s own backfill already retired', async () => {
    const retires = { value: 'ok' as 'ok' | 'fail' | 'hang' };
    const retireLatencyMs = { value: 0 };
    const { index, us, cellConfig, runtimeConfig } = await createCells({ retires, retireLatencyMs });
    let tokens = await us.obtainTokens();
    const spent: string[] = [];
    // Rotations whose own retirement was never confirmed, as before the cell opted in.
    retires.value = 'fail';
    for (let rotation = 0; rotation < 20; rotation += 1) {
      us.advance(3601);
      spent.push(tokens.refresh_token);
      tokens = await (await us.refresh(tokens.refresh_token)).json() as typeof tokens;
    }
    retires.value = 'ok';
    // A backfill into another index records nothing: this cell's index still routes the spent tokens.
    const other = createIndex().index;
    await backfillAuthFnCredentialPlacements(cellConfig(us), { placement: { index: other, identityKeyForUserId: idOf }, now: us.now });
    for (const token of spent) {
      expect(await index.resolve(hashAuthFnCredential(token))).toMatchObject({ identityKey: idOf(us.user.id) });
      expect((await findToken(runtimeConfig(us), token))?.placementRetiredIndexId ?? null).toBeNull();
    }
    // A run before the cell opts in retires them in the index it names, but cannot establish that it is
    // the cell's index, so it records nothing, whatever indexId it is given.
    await backfillAuthFnCredentialPlacements(
      { database: us.database, namespace: 'authfn', plugins: [authFnOAuthProviderPlugin()] } as unknown as AuthFnRuntimeConfig,
      { placement: { index, identityKeyForUserId: idOf, indexId: 'test-index-a' }, now: us.now }
    );
    for (const token of spent) {
      expect(await index.resolve(hashAuthFnCredential(token))).toBeNull();
      expect((await findToken(runtimeConfig(us), token))?.placementRetiredIndexId ?? null).toBeNull();
    }
    // The cell's own backfill records them for its configured indexId.
    await backfillAuthFnCredentialPlacements(cellConfig(us), { now: us.now });
    for (const token of spent) {
      expect(await index.resolve(hashAuthFnCredential(token))).toBeNull();
      expect((await findToken(runtimeConfig(us), token))?.placementRetiredIndexId).toBe('test-index-a');
    }
    retireLatencyMs.value = 100;

    const started = performance.now();
    expect((await us.revoke(tokens.refresh_token)).status).toBe(200);
    // Only the current access and refresh tokens are awaited (20 backfilled rotations would take over 2 s).
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(await index.resolve(hashAuthFnCredential(tokens.refresh_token))).toBeNull();
  }, 30_000);

  it.each(['migrated', 'custom'] as const)(
    'keeps a rotation record in SQL storage, and keeps tokens usable without one, with a %s token table',
    async (table) => {
      const { index, clock } = createIndex();
      const credentialPlacement = { index, identityKeyForUserId: idOf, indexId: 'test-index-a' };
      // A custom schema that predates the column, as on a token table that was never migrated.
      const schema = createOAuthProviderSchema().map((model) => {
        if (table === 'migrated' || model.modelName !== 'oauth_provider_tokens') return model;
        const { placementRetiredIndexId: _omitted, ...fields } = model.fields;
        return { ...model, fields };
      });
      const provider = await setupProvider({ sql: true, plugin: { schema }, credentialPlacement });
      clock.now = provider.now;
      const store: OAuthStore = {
        database: provider.database,
        namespace: 'authfn',
        plugins: [{ name: 'multiRegion' }] as AuthFnRuntimeConfig['plugins'],
        environment: authFnMultiRegionEnvironment({ credentialPlacement })
      };
      const spent = await provider.obtainTokens();
      const current = await (await provider.refresh(spent.refresh_token)).json() as typeof spent;
      expect(await index.resolve(hashAuthFnCredential(spent.refresh_token))).toBeNull();
      expect((await findToken(store, spent.refresh_token))?.placementRetiredIndexId ?? null)
        .toBe(table === 'migrated' ? 'test-index-a' : null);

      // Rows with no record, or no column for one, stay usable: the current refresh token rotates in turn.
      expect((await findToken(store, current.refresh_token))?.placementRetiredIndexId ?? null).toBeNull();
      expect((await provider.refresh(current.refresh_token)).status).toBe(200);
      expect(await index.resolve(hashAuthFnCredential(current.refresh_token))).toBeNull();
    }
  );

  it.each(['reject', 'throw', 'stall'] as const)(
    'retires every inventory chunk a disconnect could read when another chunk\'s read %ss',
    async (fault) => {
      const { index, us, call, runtimeConfig } = await createCells();
      // 51 grants of one app: two inventory chunks of 50 grants.
      const issued: Array<Awaited<ReturnType<typeof us.obtainTokens>>> = [];
      for (let grant = 0; grant < 51; grant += 1) issued.push(await us.obtainTokens());
      const faulty = fault === 'reject' ? 2 : 1;
      const findMany = us.database.findMany.bind(us.database);
      let reads = 0;
      us.database.findMany = ((args: Parameters<typeof findMany>[0]) => {
        const inventory = args.model === 'oauth_provider_tokens' && args.where?.some((clause) => clause.field === 'grantId' && clause.operator === 'in');
        if (inventory && ++reads === faulty) {
          if (fault === 'reject') return Promise.reject(new Error('token inventory read failed'));
          if (fault === 'throw') throw new Error('token inventory read threw');
          return new Promise<never>(() => undefined);
        }
        return findMany(args);
      }) as typeof us.database.findMany;
      const grantId = (await findToken(runtimeConfig(us), issued[0].access_token))!.grantId;

      await expect(withinRetirementDeadline(() => revokeOAuthGrant(runtimeConfig(us), grantId, { now: us.now })))
        .rejects.toBeInstanceOf(AuthFnPlacementDirectoryUnavailableError);
      // The chunk that was read is retired: the first 50 grants when the second read fails, the last one when the first throws or stalls.
      const readable = fault === 'reject' ? issued.slice(0, 50) : issued.slice(50);
      for (const tokens of readable) {
        expect(await index.resolve(hashAuthFnCredential(tokens.access_token))).toBeNull();
        expect(await index.resolve(hashAuthFnCredential(tokens.refresh_token))).toBeNull();
      }
      expect(await call(readable[0].access_token)).toEqual(challenged);
    },
    60_000
  );

  it.each([
    ['revokeGrant', 'a hand-built placement'],
    ['revokeOAuthGrant', 'a hand-built placement'],
    ['revokeGrant', 'the cell switched to it with its own indexId'],
    ['revokeOAuthGrant', 'the cell switched to it with its own indexId']
  ] as const)(
    'awaits rotated tokens through another index whatever a rotation recorded for the cell\'s index (%s, %s)',
    async (operation, via) => {
      const { index, us, cellConfig, runtimeConfig } = await createCells();
      const failRetiresOf = new Set<string>();
      const other = createIndex({ failRetiresOf }).index;
      const spent = await us.obtainTokens();
      // Another index is backfilled while the token is live; the rotation then retires it in the cell's index only.
      await backfillAuthFnCredentialPlacements(cellConfig(us), { placement: { index: other, identityKeyForUserId: idOf }, now: us.now });
      const current = await (await us.refresh(spent.refresh_token)).json() as typeof spent;
      const spentHash = hashAuthFnCredential(spent.refresh_token);
      expect(await index.resolve(spentHash)).toBeNull();
      expect(await other.resolve(spentHash)).toMatchObject({ identityKey: idOf(us.user.id) });
      const grantId = (await findToken(runtimeConfig(us), current.access_token))!.grantId;
      const throughOther = via === 'a hand-built placement'
        ? { ...runtimeConfig(us), credentialPlacement: { index: other, identityKeyForUserId: idOf } }
        : {
          ...runtimeConfig(us),
          environment: authFnMultiRegionEnvironment({
            credentialPlacement: { index: other, identityKeyForUserId: idOf, indexId: 'test-index-b' }
          })
        };
      // The rotation recorded its retirement for the cell's index A only.
      expect((await findToken(runtimeConfig(us), spent.refresh_token))?.placementRetiredIndexId).toBe('test-index-a');
      const revoke = () => (operation === 'revokeGrant'
        ? revokeGrant(throughOther, grantId, 'revoked', us.now())
        : revokeOAuthGrant(throughOther, grantId, { now: us.now }));

      // The other index refuses to retire the spent token: the revocation stands but is not confirmed.
      failRetiresOf.add(spentHash);
      await expect(withinRetirementDeadline(revoke)).rejects.toBeInstanceOf(AuthFnPlacementDirectoryUnavailableError);
      expect(await other.resolve(spentHash)).not.toBeNull();
      // Once it retires it, the retry succeeds and the other index routes none of the grant's tokens.
      failRetiresOf.clear();
      await revoke();
      for (const token of [spent.refresh_token, current.access_token, current.refresh_token]) {
        expect(await other.resolve(hashAuthFnCredential(token))).toBeNull();
      }
    },
    20_000
  );

  it('refuses an OAuth cell\'s credential placement without an indexId, at startup and on a store call', async () => {
    const { index } = createIndex();
    const unidentified = { index, identityKeyForUserId: idOf };
    await expect(setupProvider({ credentialPlacement: unidentified })).rejects.toThrow(AuthFnConfigError);
    const { us, runtimeConfig } = await createCells();
    const tokens = await us.obtainTokens();
    const grantId = (await findToken(runtimeConfig(us), tokens.access_token))!.grantId;
    const store = { ...runtimeConfig(us), environment: authFnMultiRegionEnvironment({ credentialPlacement: unidentified }) };
    await expect(revokeOAuthGrant(store, grantId, { now: us.now })).rejects.toThrow('requires indexId');
    await expect(revokeGrant(store, grantId, 'revoked', us.now())).rejects.toThrow('requires indexId');
    // Rejected before any write: the grant is live and its tokens still work.
    expect((await findGrant(runtimeConfig(us), grantId))?.revokedAt ?? null).toBeNull();
    expect((await us.introspect(tokens.access_token)).body).toMatchObject({ active: true });
    expect((await us.refresh(tokens.refresh_token)).status).toBe(200);
  });

  it('converges a grant revocation over a long unconfirmed rotation history: each retry skips what was recorded', async () => {
    const retires = { value: 'ok' as 'ok' | 'fail' | 'hang' };
    const retireLatencyMs = { value: 0 };
    let retireCalls = 0;
    const onRetire = { value: () => { retireCalls += 1; } };
    const { index, us, runtimeConfig, cellConfig } = await createCells({ retires, retireLatencyMs, onRetire });
    let tokens = await us.obtainTokens();
    const spent: string[] = [];
    // 200 rotations whose own retirement was never confirmed, so none of them is recorded.
    retires.value = 'fail';
    for (let rotation = 0; rotation < 200; rotation += 1) {
      us.advance(3601);
      spent.push(tokens.refresh_token);
      tokens = await (await us.refresh(tokens.refresh_token)).json() as typeof tokens;
    }
    retires.value = 'ok';
    retireLatencyMs.value = 20;

    // At 20 ms a retirement, the history outlasts the deadline: the revocation stands and answers retryable.
    expect((await withinRetirementDeadline(() => us.revoke(tokens.refresh_token))).status).toBe(503);
    const firstCalls = retireCalls;
    retireCalls = 0;
    // The retry retires only what the first attempt left, so it confirms within the deadline.
    expect((await withinRetirementDeadline(() => us.revoke(tokens.refresh_token))).status).toBe(200);
    expect(firstCalls).toBeGreaterThan(2);
    expect(retireCalls).toBeLessThan(200);
    for (const token of spent) expect(await index.resolve(hashAuthFnCredential(token))).toBeNull();
    // Every rotation is recorded now: a later revocation retires only the current tokens, also through the
    // cell's resolved placement given to a storage-only store.
    retireCalls = 0;
    expect((await us.revoke(tokens.refresh_token)).status).toBe(200);
    expect(retireCalls).toBe(2);
    const grantId = (await findToken(runtimeConfig(us), tokens.access_token))!.grantId;
    retireCalls = 0;
    await revokeOAuthGrant(
      { database: us.database, namespace: 'authfn', credentialPlacement: resolveAuthFnCredentialPlacement(cellConfig(us)) },
      grantId,
      { now: us.now }
    );
    expect(retireCalls).toBe(2);
  }, 60_000);

  it.each([0, 600])(
    'confirms a grant revocation within the deadline while its rotation record write stalls (retire latency %i ms)',
    async (latency) => {
      const failRetiresOf = new Set<string>();
      const retireLatencyMs = { value: 0 };
      const { index, us } = await createCells({ failRetiresOf, retireLatencyMs });
      const spent = await us.obtainTokens();
      // The rotation's retirement of the spent token fails, so it is not recorded.
      failRetiresOf.add(hashAuthFnCredential(spent.refresh_token));
      const current = await (await us.refresh(spent.refresh_token)).json() as typeof spent;
      failRetiresOf.clear();
      // At 600 ms, the last of the four retirements (two access tokens, the refresh token and the spent one) confirms about 2.4 s in.
      retireLatencyMs.value = latency;
      const updateMany = us.database.updateMany.bind(us.database);
      us.database.updateMany = ((args: Parameters<typeof updateMany>[0]) => (
        args.model === 'oauth_provider_tokens' && 'placementRetiredIndexId' in (args.data ?? {})
          ? new Promise<never>(() => undefined)
          : updateMany(args)
      )) as typeof us.database.updateMany;

      // Every entry is retired, so the stalled record write neither fails the revocation, nor its retry,
      // nor holds either past the deadline.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const started = performance.now();
        expect((await us.revoke(current.refresh_token)).status).toBe(200);
        expect(performance.now() - started).toBeLessThan(AUTHFN_PLACEMENT_RETIREMENT_DEADLINE_MS + 250);
        expect(await index.resolve(hashAuthFnCredential(spent.refresh_token))).toBeNull();
      }
    },
    20_000
  );

  it('keeps non-opted-in flows working on an unmigrated token table, and records rotations once it is migrated', async () => {
    // The default declared schema over a token table without placement_retired_index_id.
    const plain = await setupProvider({ sql: true, unmigrated: true });
    const issued = await plain.obtainTokens();
    const rotated = await plain.refresh(issued.refresh_token);
    expect(rotated.status).toBe(200);
    const current = await rotated.json() as typeof issued;
    expect((await plain.introspect(current.access_token)).body).toMatchObject({ active: true });
    expect((await plain.refresh(issued.refresh_token)).status).toBe(400);
    expect((await plain.revoke(current.refresh_token)).status).toBe(200);
    expect((await plain.introspect(current.access_token)).body).toMatchObject({ active: false });

    const { index, clock } = createIndex();
    const credentialPlacement = { index, identityKeyForUserId: idOf, indexId: 'test-index-a' };
    const cell = await setupProvider({ sql: true, unmigrated: true, credentialPlacement });
    clock.now = cell.now;
    const store: OAuthStore = { database: cell.database, namespace: 'authfn', credentialPlacement: null };
    const before = await cell.obtainTokens();
    const middle = await (await cell.refresh(before.refresh_token)).json() as typeof before;
    // Without the column a rotation records nothing, and its tokens stay usable.
    expect((await findToken(store, before.refresh_token))?.placementRetiredIndexId ?? null).toBeNull();
    cell.migrate();
    // Rows from before the migration hold no record; the first rotation after it records the cell's indexId.
    expect((await findToken(store, before.refresh_token))?.placementRetiredIndexId ?? null).toBeNull();
    const after = await (await cell.refresh(middle.refresh_token)).json() as typeof before;
    expect((await findToken(store, middle.refresh_token))?.placementRetiredIndexId).toBe('test-index-a');
    expect((await findToken(store, after.refresh_token))?.placementRetiredIndexId ?? null).toBeNull();
    expect(await index.resolve(hashAuthFnCredential(after.access_token))).toMatchObject({ identityKey: idOf(cell.user.id) });
  });

  it('declares placement_retired_index_id in the generated Drizzle model, and the documented migration adds it', async () => {
    const schema = await generateLibraryAbstractSchema({ getSchema: () => createProviderApp().getSchema() as never }, {});
    const generated = generateDrizzleSchemaFile(schema, 'authfn', 'authfn', 'sqlite');
    // The generated model selects the column, so every host needs it; it is nullable, so existing rows need no value.
    const column = generated.split('\n').find((line) => line.includes("'placement_retired_index_id'"));
    expect(column).toBeDefined();
    expect(column).not.toContain('notNull');
    expect(generated).toContain("'authfn_oauth_provider_tokens'");

    // The token table as an earlier release created it, with its physical column names, as a STRICT table.
    const model = createOAuthProviderSchema().find((table) => table.modelName === 'oauth_provider_tokens')!;
    const columns = Object.values(model.fields).map((field) => (field as { fieldName: string }).fieldName)
      .filter((name) => name !== 'placement_retired_index_id');
    const sqlite = new Database(':memory:');
    sqlite.exec(`CREATE TABLE authfn_oauth_provider_tokens (${columns.map((name) => `${name} ANY`).join(', ')}) STRICT`);
    sqlite.prepare('INSERT INTO authfn_oauth_provider_tokens (id, kind) VALUES (?, ?)').run('otk_legacy', 'refresh');
    // The SQLite DDL the README, schema reference and changelog give.
    sqlite.exec('ALTER TABLE authfn_oauth_provider_tokens ADD COLUMN placement_retired_index_id TEXT;');
    const marker = () => sqlite.prepare('SELECT placement_retired_index_id AS marker FROM authfn_oauth_provider_tokens').get();
    expect(marker()).toEqual({ marker: null });
    sqlite.prepare('UPDATE authfn_oauth_provider_tokens SET placement_retired_index_id = ? WHERE id = ?').run('test-index-a', 'otk_legacy');
    expect(marker()).toEqual({ marker: 'test-index-a' });
    sqlite.close();
  });

  it('retires the tokens of an inventory read that settles after its attempt time', async () => {
    const { index, us, runtimeConfig } = await createCells();
    const tokens = await us.obtainTokens();
    const grantId = (await findToken(runtimeConfig(us), tokens.access_token))!.grantId;
    const findMany = us.database.findMany.bind(us.database);
    us.database.findMany = (async (args: Parameters<typeof findMany>[0]) => {
      const inventory = args.model === 'oauth_provider_tokens' && args.where?.some((clause) => clause.field === 'grantId' && clause.operator === 'in');
      if (inventory) await new Promise((resolve) => setTimeout(resolve, 1_500));
      return findMany(args);
    }) as typeof us.database.findMany;

    // The read outlasts its attempt time, so the queue starts empty; its tokens are still retired before success.
    expect(await withinRetirementDeadline(() => revokeOAuthGrant(runtimeConfig(us), grantId, { now: us.now }))).toBe(true);
    for (const token of [tokens.access_token, tokens.refresh_token]) expect(await index.resolve(hashAuthFnCredential(token))).toBeNull();
  }, 20_000);

  it('retires the chunk a disconnect could read while later inventory reads stall', async () => {
    const { index, us, runtimeConfig } = await createCells();
    // 151 grants of one app: the first chunk reads at once, the other three never settle.
    const issued: Array<Awaited<ReturnType<typeof us.obtainTokens>>> = [];
    for (let grant = 0; grant < 151; grant += 1) issued.push(await us.obtainTokens());
    const grants = await us.database.findMany<{ id: string }>({ model: 'oauth_provider_grants', where: [], namespace: 'authfn' });
    const firstChunk = new Set(grants.slice(0, 50).map((grant) => grant.id));
    const findMany = us.database.findMany.bind(us.database);
    let reads = 0;
    us.database.findMany = ((args: Parameters<typeof findMany>[0]) => {
      const inventory = args.model === 'oauth_provider_tokens' && args.where?.some((clause) => clause.field === 'grantId' && clause.operator === 'in');
      if (inventory && ++reads > 1) return new Promise<never>(() => undefined);
      return findMany(args);
    }) as typeof us.database.findMany;

    await expect(withinRetirementDeadline(() => revokeOAuthGrant(runtimeConfig(us), grants[0].id, { now: us.now })))
      .rejects.toBeInstanceOf(AuthFnPlacementDirectoryUnavailableError);
    for (const tokens of issued) {
      const record = await findToken({ database: us.database, namespace: 'authfn' }, tokens.access_token);
      if (!record || !firstChunk.has(record.grantId)) continue;
      expect(await index.resolve(hashAuthFnCredential(tokens.access_token))).toBeNull();
    }
  }, 60_000);

  it('retires the current tokens of a chunk a disconnect has read while later inventory reads run', async () => {
    const started: number[] = [];
    const onRetire = { value: (() => { started.push(performance.now()); }) as ((credentialHash: string) => void) | null };
    const { us, runtimeConfig } = await createCells({ onRetire });
    for (let grant = 0; grant < 101; grant += 1) await us.obtainTokens();
    const grants = await us.database.findMany<{ id: string }>({ model: 'oauth_provider_grants', where: [], namespace: 'authfn' });
    // Each of the three inventory reads takes 600 ms, under the attempt time.
    const findMany = us.database.findMany.bind(us.database);
    us.database.findMany = (async (args: Parameters<typeof findMany>[0]) => {
      const inventory = args.model === 'oauth_provider_tokens' && args.where?.some((clause) => clause.field === 'grantId' && clause.operator === 'in');
      if (inventory) await new Promise((resolve) => setTimeout(resolve, 600));
      return findMany(args);
    }) as typeof us.database.findMany;

    const begin = performance.now();
    await revokeOAuthGrant(runtimeConfig(us), grants[0].id, { now: us.now });
    // The first chunk's tokens start retiring as soon as it is read, not once all three reads are done (1.8 s).
    expect(started[0] - begin).toBeLessThan(1_000);
    expect(started).toHaveLength(202);
  }, 60_000);

  it('paces one retirement queue across every inventory chunk of a disconnect, current tokens first', async () => {
    const retires = { value: 'ok' as 'ok' | 'fail' | 'hang' };
    const started: string[] = [];
    const onRetire = { value: ((credentialHash: string) => { started.push(credentialHash); }) as ((credentialHash: string) => void) | null };
    const { us, runtimeConfig } = await createCells({ retires, onRetire });
    const issued: Array<Awaited<ReturnType<typeof us.obtainTokens>>> = [];
    for (let grant = 0; grant < 101; grant += 1) issued.push(await us.obtainTokens());
    // The first inventory chunk holds only rotated history: its grants keep just a spent refresh token each.
    const grants = await us.database.findMany<{ id: string }>({ model: 'oauth_provider_grants', where: [], namespace: 'authfn' });
    const firstChunk = grants.slice(0, 50).map((grant) => grant.id);
    const inFirstChunk = { field: 'grantId', operator: 'in' as const, value: firstChunk };
    await us.database.deleteMany({ model: 'oauth_provider_tokens', where: [inFirstChunk, { field: 'kind', operator: 'eq', value: 'access' }], namespace: 'authfn' });
    await us.database.updateMany({ model: 'oauth_provider_tokens', where: [inFirstChunk], data: { rotatedAt: us.now() }, namespace: 'authfn' });
    const currentHashes = new Set<string>();
    for (const tokens of issued) {
      const record = (await findToken(runtimeConfig(us), tokens.access_token));
      if (record) for (const token of [tokens.access_token, tokens.refresh_token]) currentHashes.add(hashAuthFnCredential(token));
    }
    started.length = 0;
    retires.value = 'hang';
    let startedBy300ms = -1;
    const sampler = setTimeout(() => { startedBy300ms = started.length; }, 300);

    await expect(withinRetirementDeadline(() => revokeOAuthGrant(runtimeConfig(us), grants[0].id, { now: us.now })))
      .rejects.toBeInstanceOf(AuthFnPlacementDirectoryUnavailableError);
    clearTimeout(sampler);
    // A hung index gets one new call per attempt time for the whole disconnect, starting with a current token.
    expect(startedBy300ms).toBe(1);
    expect(started.length).toBeLessThanOrEqual(4);
    expect(currentHashes.has(started[0])).toBe(true);
  }, 60_000);

  it.each(['healthy', 'failing'] as const)(
    'retires a deleted account\'s tokens under a resolver that loads the user (%s index during deletion)',
    async (state) => {
      const retires = { value: 'ok' as 'ok' | 'fail' | 'hang' };
      const { index, us, call } = await createCells({ retires });
      const tokens = await us.obtainTokens();
      // A host resolver that loads the user, as the canonical gateway recipe's email-based identity key needs.
      const loadingResolver = async (userId: string) => {
        const user = await us.database.findOne({ model: 'users', where: [{ field: 'id', operator: 'eq', value: userId }], namespace: 'authfn' });
        if (!user) throw new Error('unknown user');
        return idOf(userId);
      };
      const config = {
        database: us.database,
        namespace: 'authfn',
        plugins: [authFnOAuthProviderPlugin(), { name: 'multiRegion' }],
        environment: authFnMultiRegionEnvironment({ credentialPlacement: { index, identityKeyForUserId: loadingResolver, indexId: 'test-index-a' } })
      } as unknown as AuthFnRuntimeConfig;
      retires.value = state === 'failing' ? 'fail' : 'ok';

      const deletion = await onTestClock(us.now(), () => deleteAccountForUser(config, {}, { user: us.user }));
      expect(deletion.counts).toMatchObject({ users: 1 });
      if (state === 'healthy') {
        // The identity key was resolved before the user was deleted.
        expect(deletion.counts.oauthTokensAwaitingPlacementRetirement).toBeUndefined();
        // Nothing routes the deleted owner's tokens any more, so their rows (kept here, as no provider hook ran) go.
        expect(await backfillAuthFnCredentialPlacements(config, { now: us.now })).toEqual({
          indexed: 0,
          unchanged: 0,
          retired: 0,
          conflicts: 0,
          removed: 2,
          skipped: { 'unresolved:oauth_access_token': 1, 'unresolved:oauth_refresh_token': 1 }
        });
      } else {
        expect(deletion.counts.oauthTokensAwaitingPlacementRetirement).toBe(2);
        expect(await call(tokens.access_token)).toEqual({ status: 401, body: { error: 'cell-refused', regionId: 'us-east-1' } });
        retires.value = 'ok';
        // The deleted owner cannot be keyed any more: each token is retired under the identity its entry names,
        // then its row goes.
        expect(await backfillAuthFnCredentialPlacements(config, { now: us.now }))
          .toEqual({ indexed: 0, unchanged: 0, retired: 2, conflicts: 0, removed: 2, skipped: {} });
      }
      expect(await backfillAuthFnCredentialPlacements(config, { now: us.now }))
        .toEqual({ indexed: 0, unchanged: 0, retired: 0, conflicts: 0, removed: 0, skipped: {} });
      expect(await call(tokens.access_token)).toEqual(challenged);
      for (const token of [tokens.access_token, tokens.refresh_token]) {
        expect(await index.resolve(hashAuthFnCredential(token))).toBeNull();
        // Fenced: a stale write that read the token as live cannot index it again.
        await expect(index.put({
          credentialHash: hashAuthFnCredential(token),
          identityKey: idOf(us.user.id),
          expiresAt: new Date(us.now().getTime() + 60_000)
        })).rejects.toBeInstanceOf(AuthFnConflictError);
      }
    },
    15_000
  );

  it.each(['claim', 'deletion'] as const)(
    'refuses OAuth tokens and sessions before an account %s waits on a hanging index',
    async (operation) => {
      const retires = { value: 'ok' as 'ok' | 'fail' | 'hang' };
      const onRetire = { value: null as (() => void) | null };
      const { index, us, call } = await createCells({ retires, onRetire });
      const tokens = await us.obtainTokens();
      // API keys and the OAuth provider both installed on the opted-in cell.
      const config = {
        database: us.database,
        namespace: 'authfn',
        scopes: { memotron: ['read'] },
        plugins: [authFnOAuthProviderPlugin(), { name: 'apiKey' }, { name: 'multiRegion' }],
        environment: authFnMultiRegionEnvironment({ credentialPlacement: { index, identityKeyForUserId: idOf, indexId: 'test-index-a' } })
      } as unknown as AuthFnRuntimeConfig;
      const key = await createApiKey(config, { userId: us.user.id, name: 'pre-verification' }, { now: us.now });
      expect(await call(tokens.access_token)).toEqual({ status: 200, body: { executedIn: 'us-east-1' } });
      retires.value = 'hang';
      const firstRetire = new Promise<void>((resolve) => { onRetire.value = resolve; });

      const removal = operation === 'claim'
        ? onTestClock(us.now(), () => removePreVerificationAccess(config, us.user.id, us.now()))
        : onTestClock(us.now(), () => deleteAccountForUser(config, {}, { user: us.user }).then(() => undefined));
      await firstRetire;
      // The index is still holding the first retirement: every local removal has already committed.
      expect(await call(tokens.access_token)).toEqual({ status: 401, body: { error: 'cell-refused', regionId: 'us-east-1' } });
      const plain = { database: us.database, namespace: 'authfn', plugins: [] } as unknown as AuthFnRuntimeConfig;
      expect(await authenticateSessionToken(plain, us.session.sessionToken)).toBeNull();
      await expect(authenticateApiKey(config, key.secret, { now: us.now })).rejects.toThrow();
      await removal;
    },
    15_000
  );

  it.each(['oauth_provider_grants', 'oauth_provider_tokens'] as const)(
    'deletes the account when its OAuth token inventory read (%s) fails, and a backfill retires the tokens',
    async (model) => {
      const { index, us, call } = await createCells();
      const tokens = await us.obtainTokens();
      const config = {
        database: us.database,
        namespace: 'authfn',
        plugins: [authFnOAuthProviderPlugin(), { name: 'multiRegion' }],
        environment: authFnMultiRegionEnvironment({ credentialPlacement: { index, identityKeyForUserId: idOf, indexId: 'test-index-a' } })
      } as unknown as AuthFnRuntimeConfig;
      const findMany = us.database.findMany.bind(us.database);
      const failing = { value: true };
      us.database.findMany = (async (args: Parameters<typeof findMany>[0]) => {
        if (failing.value && args.model === model) throw new Error('inventory read failed');
        return findMany(args);
      }) as typeof us.database.findMany;

      const deletion = await onTestClock(us.now(), () => deleteAccountForUser(config, {}, { user: us.user }));
      // The placement-only read never holds the deletion back; what it missed is reported for a backfill.
      expect(deletion.counts).toMatchObject({ users: 1, credentialInventoriesAwaitingBackfill: 1 });
      expect(await us.database.findOne({ model: 'users', where: [{ field: 'id', operator: 'eq', value: us.user.id }], namespace: 'authfn' })).toBeNull();
      const plain = { database: us.database, namespace: 'authfn', plugins: [] } as unknown as AuthFnRuntimeConfig;
      expect(await authenticateSessionToken(plain, us.session.sessionToken)).toBeNull();
      // The entries still route to the cell, which refuses the deleted account's token.
      expect(await index.resolve(hashAuthFnCredential(tokens.access_token))).not.toBeNull();
      expect(await call(tokens.access_token)).toEqual({ status: 401, body: { error: 'cell-refused', regionId: 'us-east-1' } });

      failing.value = false;
      expect(await backfillAuthFnCredentialPlacements(config, { now: us.now })).toMatchObject({ indexed: 0, retired: 2 });
      expect(await call(tokens.access_token)).toEqual(challenged);
      expect(await index.resolve(hashAuthFnCredential(tokens.refresh_token))).toBeNull();
    },
    15_000
  );

  it.each(['claim', 'deletion'] as const)(
    'finishes every local removal of an account %s when its API key inventory read fails',
    async (operation) => {
      const { index, us, call, runtimeConfig } = await createCells();
      const tokens = await us.obtainTokens();
      const grantId = (await findToken(runtimeConfig(us), tokens.access_token))!.grantId;
      const config = {
        database: us.database,
        namespace: 'authfn',
        scopes: { memotron: ['read'] },
        // The core API key source, so a backfill scans the keys too.
        plugins: [authFnOAuthProviderPlugin(), { name: 'apiKey', credentialPlacementSource: createApiKeyCredentialPlacementSource }, { name: 'multiRegion' }],
        environment: authFnMultiRegionEnvironment({ credentialPlacement: { index, identityKeyForUserId: idOf, indexId: 'test-index-a' } })
      } as unknown as AuthFnRuntimeConfig;
      const key = await createApiKey(config, { userId: us.user.id, name: 'pre-verification' }, { now: us.now });
      const findMany = us.database.findMany.bind(us.database);
      const failing = { value: true };
      us.database.findMany = (async (args: Parameters<typeof findMany>[0]) => {
        if (failing.value && args.model === 'api_keys') throw new Error('inventory read failed');
        return findMany(args);
      }) as typeof us.database.findMany;

      if (operation === 'claim') {
        await onTestClock(us.now(), () => removePreVerificationAccess(config, us.user.id, us.now()));
        expect((await findGrant(runtimeConfig(us), grantId))?.revokedAt).toBeInstanceOf(Date);
        expect(await findMany({ model: 'oauth_provider_consents', where: [], namespace: 'authfn' })).toEqual([]);
      } else {
        const deletion = await onTestClock(us.now(), () => deleteAccountForUser(config, {}, { user: us.user }));
        expect(deletion.counts).toMatchObject({
          users: 1,
          apiKeysAwaitingPlacementRetirement: 1,
          credentialInventoriesAwaitingBackfill: 1
        });
        expect(await us.database.findOne({ model: 'users', where: [{ field: 'id', operator: 'eq', value: us.user.id }], namespace: 'authfn' })).toBeNull();
      }
      const plain = { database: us.database, namespace: 'authfn', plugins: [] } as unknown as AuthFnRuntimeConfig;
      expect(await authenticateSessionToken(plain, us.session.sessionToken)).toBeNull();
      // The OAuth inventory was read, so the healthy index retired the token's entries.
      expect(await call(tokens.access_token)).toEqual(challenged);
      // The key is revoked at the cell; its entry is left for a backfill.
      await expect(authenticateApiKey(config, key.secret, { now: us.now })).rejects.toThrow();
      expect(await index.resolve(hashAuthFnCredential(key.secret))).not.toBeNull();

      failing.value = false;
      expect(await backfillAuthFnCredentialPlacements(config, { now: us.now }))
        // A deletion also removes the deleted owner's two token rows, kept here as no provider hook ran.
        .toMatchObject({ indexed: 0, retired: 1, removed: operation === 'deletion' ? 3 : 0 });
      expect(await index.resolve(hashAuthFnCredential(key.secret))).toBeNull();
      if (operation === 'claim') {
        // A claimed account's revoked row is deleted by the next pass.
        await onTestClock(us.now(), () => removePreVerificationAccess(config, us.user.id, us.now()));
      }
      expect(await findMany({ model: 'api_keys', where: [], namespace: 'authfn' })).toEqual([]);
    },
    15_000
  );

  it.each(['acknowledged', 'lost acknowledgement'] as const)(
    'fences a token the deletion\'s inventory missed under the identity key it resolved before deleting the user (%s)',
    async (ack) => {
    const { index, clock } = createIndex();
    const cell: { database?: Provider['database'] } = {};
    const identityKeyForUserId = async (userId: string) => {
      const user = await cell.database!.findOne({ model: 'users', where: [{ field: 'id', operator: 'eq', value: userId }], namespace: 'authfn' });
      if (!user) throw new Error('unknown user');
      return idOf(userId);
    };
    const provider = await setupProvider({ credentialPlacement: { index, identityKeyForUserId, indexId: 'test-index-a' } });
    cell.database = provider.database;
    clock.now = provider.now;
    // Staged but not yet indexed, as by an exchange still running when the account is deleted.
    const unindexed: OAuthStore = { database: provider.database, namespace: 'authfn', credentialPlacement: null };
    const { grant, codeId } = await issueCode(provider, unindexed);
    const { tokens } = await stageTokens(unindexed, grant, grant.scopes, provider.now(), codeId);
    const findMany = provider.database.findMany.bind(provider.database);
    provider.database.findMany = (async (args: Parameters<typeof findMany>[0]) => {
      if (args.model === 'oauth_provider_grants') throw new Error('inventory read failed');
      return findMany(args);
    }) as typeof provider.database.findMany;
    if (ack === 'lost acknowledgement') {
      // The user row is deleted, but the delete reports a failure: the failure hook erases.
      const deleteMany = provider.database.deleteMany.bind(provider.database);
      provider.database.deleteMany = (async (args: Parameters<typeof deleteMany>[0]) => {
        const removed = await deleteMany(args);
        if (args.model === 'users') throw new Error('acknowledgement lost');
        return removed;
      }) as typeof provider.database.deleteMany;
    }

    const response = await deleteAccountOverHttp(provider);
    if (ack === 'acknowledged') expect(response.status).toBe(200);
    expect(await tokenRowsOf(provider)).toEqual([]);
    // The exchange's late index write is refused: the erasure fenced the hash under the user's identity.
    await expect(index.put({
      credentialHash: hashAuthFnCredential(tokens.accessToken),
      identityKey: idOf(provider.user.id),
      expiresAt: new Date(provider.now().getTime() + 60_000)
    })).rejects.toBeInstanceOf(AuthFnConflictError);
  }, 15_000);

  it('keeps erasing the tokens it can read when one entry read stalls and the deleted user cannot be keyed', async () => {
    const retires = { value: 'ok' as 'ok' | 'fail' | 'hang' };
    const { index, clock } = createIndex({ retires });
    const cell: { database?: Provider['database'] } = {};
    const identityKeyForUserId = async (userId: string) => {
      const user = await cell.database!.findOne({ model: 'users', where: [{ field: 'id', operator: 'eq', value: userId }], namespace: 'authfn' });
      if (!user) throw new Error('unknown user');
      return idOf(userId);
    };
    const credentialPlacement = { index, identityKeyForUserId, indexId: 'test-index-a' };
    const provider = await setupProvider({ credentialPlacement });
    cell.database = provider.database;
    clock.now = provider.now;
    const tokens = await provider.obtainTokens();
    retires.value = 'fail';
    expect((await deleteAccountOverHttp(provider)).status).toBe(200);
    expect(await tokenRowsOf(provider)).toHaveLength(2);

    retires.value = 'ok';
    const stalled = hashAuthFnCredential(tokens.access_token);
    const resolve = index.resolve.bind(index);
    index.resolve = (credentialHash) => (credentialHash === stalled ? new Promise(() => undefined) : resolve(credentialHash));
    const config = {
      database: provider.database,
      namespace: 'authfn',
      plugins: [authFnOAuthProviderPlugin(), { name: 'multiRegion' }],
      environment: authFnMultiRegionEnvironment({ credentialPlacement })
    } as unknown as AuthFnRuntimeConfig;
    await onTestClock(provider.now(), () => eraseOAuthUserData(config, provider.user.id));
    // The refresh token's entry was read and retired, so its row went; the stalled one stays for a repeat.
    expect(await resolve(hashAuthFnCredential(tokens.refresh_token))).toBeNull();
    expect(await tokenRowsOf(provider)).toEqual([expect.objectContaining({ tokenHash: stalled })]);
  }, 15_000);

  it('retires the OAuth tokens a deletion\'s own inventory missed when the provider erases the account', async () => {
    const { index, us, call } = await createCells();
    const tokens = await us.obtainTokens();
    const findMany = us.database.findMany.bind(us.database);
    us.database.findMany = (async (args: Parameters<typeof findMany>[0]) => {
      if (args.model === 'oauth_provider_grants') throw new Error('inventory read failed');
      return findMany(args);
    }) as typeof us.database.findMany;

    expect((await deleteAccountOverHttp(us)).status).toBe(200);
    expect(await call(tokens.access_token)).toEqual(challenged);
    expect(await index.resolve(hashAuthFnCredential(tokens.refresh_token))).toBeNull();
    expect(await tokenRowsOf(us)).toEqual([]);
  }, 15_000);

  it.each(['backfill', 'repeated erasure', 'backfill after the tokens expire'] as const)(
    'keeps a deleted account\'s token rows until their entries retire, then a %s retires and removes them',
    async (finish) => {
      const retires = { value: 'ok' as 'ok' | 'fail' | 'hang' };
      const { index, us, call, cellConfig } = await createCells({ retires });
      const tokens = await us.obtainTokens();
      retires.value = 'fail';

      expect((await deleteAccountOverHttp(us)).status).toBe(200);
      // The cell already refuses them (their user is gone); the rows stay only until their entries retire.
      expect(await call(tokens.access_token)).toEqual({ status: 401, body: { error: 'cell-refused', regionId: 'us-east-1' } });
      expect(await tokenRowsOf(us)).toHaveLength(2);
      expect(await us.database.findMany({ model: 'oauth_provider_grants', where: [], namespace: 'authfn' })).toEqual([]);

      retires.value = 'ok';
      if (finish === 'backfill') {
        expect(await backfillAuthFnCredentialPlacements(cellConfig(us), { now: us.now })).toMatchObject({ retired: 2, removed: 2 });
      } else if (finish === 'backfill after the tokens expire') {
        // Expired entries route nowhere; the rows naming the deleted user still go.
        us.advance(31 * 24 * 60 * 60);
        expect(await backfillAuthFnCredentialPlacements(cellConfig(us), { now: us.now })).toMatchObject({ retired: 0, removed: 2 });
      } else {
        await onTestClock(us.now(), () => eraseOAuthUserData(cellConfig(us), us.user.id));
      }
      expect(await call(tokens.access_token)).toEqual(challenged);
      expect(await index.resolve(hashAuthFnCredential(tokens.refresh_token))).toBeNull();
      expect(await tokenRowsOf(us)).toEqual([]);
    },
    15_000
  );

  it.each(['healthy', 'failing'] as const)(
    'erases a deleted account\'s tokens under a resolver that loads the user (%s index during deletion)',
    async (state) => {
      const retires = { value: 'ok' as 'ok' | 'fail' | 'hang' };
      const { index, clock } = createIndex({ retires });
      const cell: { database?: Provider['database'] } = {};
      const identityKeyForUserId = async (userId: string) => {
        const user = await cell.database!.findOne({ model: 'users', where: [{ field: 'id', operator: 'eq', value: userId }], namespace: 'authfn' });
        if (!user) throw new Error('unknown user');
        return idOf(userId);
      };
      const credentialPlacement = { index, identityKeyForUserId, indexId: 'test-index-a' };
      const provider = await setupProvider({ credentialPlacement });
      cell.database = provider.database;
      clock.now = provider.now;
      const tokens = await provider.obtainTokens();
      retires.value = state === 'failing' ? 'fail' : 'ok';

      expect((await deleteAccountOverHttp(provider)).status).toBe(200);
      if (state === 'failing') {
        expect(await tokenRowsOf(provider)).toHaveLength(2);
        retires.value = 'ok';
        // The deleted owner cannot be keyed any more: each token is retired under the identity its entry names.
        const config = {
          database: provider.database,
          namespace: 'authfn',
          plugins: [authFnOAuthProviderPlugin(), { name: 'multiRegion' }],
          environment: authFnMultiRegionEnvironment({ credentialPlacement })
        } as unknown as AuthFnRuntimeConfig;
        await onTestClock(provider.now(), () => eraseOAuthUserData(config, provider.user.id));
      }
      for (const token of [tokens.access_token, tokens.refresh_token]) {
        expect(await index.resolve(hashAuthFnCredential(token))).toBeNull();
      }
      expect(await tokenRowsOf(provider)).toEqual([]);
    },
    15_000
  );

  it.each([false, true])('skips expired tokens without reading their grant (rotated, bearer-only=%s)', async (bearerOnly) => {
    const { index, us } = await createCells();
    const expired = await us.obtainTokens();
    const expiredGrantId = (await findToken({ database: us.database }, expired.access_token))!.grantId;
    if (bearerOnly) {
      await us.database.updateMany({
        model: 'oauth_provider_tokens',
        where: [{ field: 'tokenHash', operator: 'eq', value: hashAuthFnCredential(expired.refresh_token) }],
        data: { rotatedAt: us.now() },
        namespace: 'authfn'
      });
    }
    us.advance(31 * 24 * 60 * 60);
    const live = await us.obtainTokens();
    const findOne = us.database.findOne.bind(us.database);
    us.database.findOne = (async (args: Parameters<typeof findOne>[0]) => {
      if (args.model === 'oauth_provider_grants' && args.where.some((clause) => clause.value === expiredGrantId)) {
        throw new Error('grant read failed');
      }
      return findOne(args);
    }) as typeof us.database.findOne;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const config = {
        database: us.database,
        namespace: 'authfn',
        plugins: [authFnOAuthProviderPlugin()]
      } as unknown as AuthFnRuntimeConfig;
      const placement = { index: bearerOnly ? { ...index, locate: undefined } : index, identityKeyForUserId: idOf };
      expect(await backfillAuthFnCredentialPlacements(config, { placement, now: us.now })).toEqual({
        indexed: 0,
        unchanged: 2,
        retired: 0,
        conflicts: 0,
        removed: 0,
        skipped: { 'expired:oauth_access_token': 1, 'expired:oauth_refresh_token': 1 }
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(await index.resolve(hashAuthFnCredential(live.access_token))).toMatchObject({ identityKey: idOf(us.user.id) });
  });
});
