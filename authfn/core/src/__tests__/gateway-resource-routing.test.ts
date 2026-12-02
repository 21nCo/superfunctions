import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRouter, type Middleware, type Router } from '@superfunctions/http';
import type { ConditionalKVStoreAdapter } from '@superfunctions/db';
import {
  createAuthFnBearerIdentityResolver,
  createStoreBackedAuthFnCredentialPlacementIndex,
  hashAuthFnCredential
} from '../core/credential-placement.js';
import {
  authFnVerifiedRoutingIdentityKey,
  createAuthFnCanonicalGateway,
  createAuthFnCellPlacementMiddleware,
  createInMemoryAuthFnPlacementDirectory,
  createInMemoryAuthFnRoutingReplayStore,
  type AuthFnCanonicalGatewayOptions,
  type AuthFnCellPlacementMiddlewareOptions,
  type AuthFnGatewayResourceRoutes
} from '../core/gateway-routing.js';
import type {
  AuthFnIdentityPlacement,
  AuthFnIdentityPlacementDirectoryAdapter,
  AuthFnRoutingKeyring
} from '../plugin-types.js';
import { AUTHFN_MAX_BODY_BYTES, assertAuthRequestBodyLimit } from '../http/body-limit.js';

const AUTHORITY = 'https://account.example.com';
const NOW = Date.parse('2026-11-30T00:00:00.000Z');
const keyring: AuthFnRoutingKeyring = {
  active: { keyId: 'routing-2026-11', secret: 'test-routing-secret-with-enough-entropy' }
};
const MIB = 1024 * 1024;

/** The cells' authoritative credential table; the gateway index is only a routing hint. */
interface CellCredential {
  identityKey: string;
  revoked?: boolean;
}

interface Harness {
  gateway: ReturnType<typeof createAuthFnCanonicalGateway<Router>>;
  directory: AuthFnIdentityPlacementDirectoryAdapter;
  cells: Map<string, Router>;
  dispatched: string[];
  executed: string[];
  placementWrites: string[];
  cellCredentials: Map<string, CellCredential>;
  kv: Map<string, string>;
  /** Fault switches for the gateway's view of the directory and the cells. */
  faults: {
    hangDirectoryReads: boolean;
    cell: 'up' | 'unresolvable' | 'dispatch-throws';
    /** The cells' own directory reads fail (an outage the gateway does not see). */
    cellDirectoryDown: boolean;
    /** Identities the gateway's directory no longer has a record for. */
    absentIdentities: Set<string>;
  };
  directoryReads: string[];
  /** Answers each held gateway directory read with the record it read when it started. */
  releaseHeldReads(): Promise<void>;
}

function challenge(): Response {
  return new Response(JSON.stringify({ error: 'invalid_token' }), {
    status: 401,
    headers: {
      'content-type': 'application/json',
      'www-authenticate': 'Bearer resource_metadata="https://account.example.com/.well-known/oauth-protected-resource"'
    }
  });
}

async function createHarness(overrides: Partial<AuthFnGatewayResourceRoutes> = {}, gatewayOverrides: Partial<AuthFnCanonicalGatewayOptions<Router>> = {}): Promise<Harness> {
  const kv = new Map<string, string>();
  const store: ConditionalKVStoreAdapter = {
    async get(key) { return kv.get(key) ?? null; },
    async set(input) { kv.set(input.key, input.value); },
    async setIfAbsent(input) {
      const existing = kv.get(input.key);
      if (existing !== undefined) return { inserted: false, existing };
      kv.set(input.key, input.value);
      return { inserted: true };
    },
    async compareAndSet(input) {
      const existing = kv.get(input.key) ?? null;
      if (existing !== input.expected) return { updated: false, existing: existing ?? undefined };
      kv.set(input.key, input.value);
      return { updated: true };
    },
    async delete(key) { kv.delete(key); }
  };
  const clock = { now: NOW };
  const index = createStoreBackedAuthFnCredentialPlacementIndex(store, { now: () => new Date(clock.now) });
  const seed = async (credential: string, identityKey: string, expiresAt = '2026-12-30T00:00:00.000Z') => {
    await index.put({ credentialHash: hashAuthFnCredential(credential), identityKey, expiresAt });
  };
  await seed('test-bearer-ada', 'person:ada');
  await seed('test-bearer-grace', 'person:grace');
  await seed('test-bearer-expired', 'person:ada', '2026-11-30T00:00:01.000Z');
  await seed('test-bearer-retired', 'person:ada');
  await seed('test-bearer-stale', 'person:ada');
  await seed('test-bearer-unplaced', 'person:nobody');
  await index.retire({ credentialHash: hashAuthFnCredential('test-bearer-retired'), identityKey: 'person:ada' });
  clock.now = NOW + 2_000;

  const inner = createInMemoryAuthFnPlacementDirectory([
    placement('person:ada', 'us-east-1', 1),
    placement('person:grace', 'eu-west-1', 1)
  ]);
  const placementWrites: string[] = [];
  const directoryReads: string[] = [];
  const faults: Harness['faults'] = {
    hangDirectoryReads: false,
    cell: 'up',
    cellDirectoryDown: false,
    absentIdentities: new Set()
  };
  const heldReads: Array<() => void> = [];
  const directory: AuthFnIdentityPlacementDirectoryAdapter = {
    get: (identityKey) => {
      directoryReads.push(identityKey);
      const read = faults.absentIdentities.has(identityKey) ? Promise.resolve(null) : inner.get(identityKey);
      if (!faults.hangDirectoryReads) return read;
      return new Promise((resolve) => heldReads.push(() => resolve(read)));
    },
    putIfAbsent: (record) => { placementWrites.push(record.identityKey); return inner.putIfAbsent(record); },
    compareAndSet: (input) => inner.compareAndSet(input)
  };
  const cellCredentials = new Map<string, CellCredential>([
    ['test-bearer-ada', { identityKey: 'person:ada' }],
    ['test-bearer-grace', { identityKey: 'person:grace' }],
    // The index still routes this credential, but the cell has revoked it.
    ['test-bearer-stale', { identityKey: 'person:ada', revoked: true }]
  ]);
  const dispatched: string[] = [];
  const executed: string[] = [];
  const cellDirectory: AuthFnIdentityPlacementDirectoryAdapter = {
    get: async (identityKey) => {
      if (faults.cellDirectoryDown) throw new Error('cell directory connection refused');
      return inner.get(identityKey);
    },
    putIfAbsent: (record) => inner.putIfAbsent(record),
    compareAndSet: (input) => inner.compareAndSet(input)
  };
  const cells = new Map<string, Router>([
    ['us-east-1', createResourceCell('us-east-1', cellDirectory, cellCredentials, executed)],
    ['eu-west-1', createResourceCell('eu-west-1', cellDirectory, cellCredentials, executed)]
  ]);
  const gateway = createAuthFnCanonicalGateway<Router>({
    publicAuthority: AUTHORITY,
    placementDirectory: directory,
    keyring,
    resolveIdentity: () => { throw new Error('AuthFn identity resolution must not run for resource routes'); },
    selectInitialRegion: () => 'us-east-1',
    resolveCell: (regionId) => {
      if (faults.cell === 'unresolvable') return null;
      const target = cells.get(regionId);
      return target ? { regionId, audience: `cell:${regionId}`, target } : null;
    },
    async dispatch(target, request) {
      dispatched.push([...cells].find(([, router]) => router === target)?.[0] ?? 'unknown');
      if (faults.cell === 'dispatch-throws') throw new Error('cell connection reset');
      return target.handle(request);
    },
    resourceRoutes: {
      classify: (request) => {
        const { pathname } = new URL(request.url);
        if (pathname === '/mcp' || pathname.startsWith('/mcp/')) return 'mcp';
        if (pathname.startsWith('/v1/')) return 'api';
        return null;
      },
      resolveIdentity: createAuthFnBearerIdentityResolver({ index }),
      challenge,
      ...overrides
    },
    ...gatewayOverrides
  });
  const releaseHeldReads = async () => {
    for (const release of heldReads.splice(0)) release();
    for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  return {
    gateway, directory: inner, cells, dispatched, executed, placementWrites, cellCredentials, kv, faults, directoryReads,
    releaseHeldReads
  };
}

function createCellMiddleware(
  regionId: string,
  directory: AuthFnIdentityPlacementDirectoryAdapter,
  basePath = '/auth',
  // These cells guard host resource handlers.
  options: AuthFnCellPlacementMiddlewareOptions = { unsignedGlobalRoutes: 'none' }
): Middleware {
  const middleware = createAuthFnCellPlacementMiddleware({ basePath }, {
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
  }, options);
  if (!middleware) throw new Error('cell middleware missing');
  return middleware;
}

function createResourceCell(
  regionId: string,
  directory: AuthFnIdentityPlacementDirectoryAdapter,
  credentials: Map<string, CellCredential>,
  executed: string[]
): Router {
  const middleware = createCellMiddleware(regionId, directory);
  const handler = async (request: Request) => {
    // The cell verifies the credential itself and checks it against the signed routing identity.
    const credential = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
    const record = credentials.get(credential);
    const routedIdentity = authFnVerifiedRoutingIdentityKey(request);
    if (!record || record.revoked || record.identityKey !== routedIdentity) {
      return new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer error="invalid_token"' } });
    }
    executed.push(regionId);
    const body = request.method === 'POST' ? (await request.arrayBuffer()).byteLength : 0;
    return Response.json({ executedIn: regionId, identityKey: routedIdentity, path: new URL(request.url).pathname, body });
  };
  return createRouter({
    middleware: [middleware],
    routes: [
      { method: 'POST', path: '/mcp/demo', handler },
      { method: 'GET', path: '/v1/demo/items', handler },
      { method: 'POST', path: '/v1/demo/items', handler },
      { method: 'GET', path: '/auth/account/demo', handler: () => Response.json({ executedIn: regionId }) }
    ]
  });
}

function placement(identityKey: string, regionId: string, epoch: number): AuthFnIdentityPlacement {
  return { identityKey, regionId, epoch, state: 'active', updatedAt: '2026-11-30T00:00:00.000Z' };
}

function resourceRequest(path: string, init: { authorization?: string; body?: BodyInit; method?: string; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...init.headers };
  if (init.authorization !== undefined) headers.authorization = init.authorization;
  return new Request(`${AUTHORITY}${path}`, {
    method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
    headers,
    body: init.body,
    ...(init.body instanceof ReadableStream ? { duplex: 'half' } : {})
  } as RequestInit);
}

describe('AuthFn gateway bearer resource routing', () => {
  it.each([
    ['/mcp/demo', 'test-bearer-ada', 'us-east-1', 'person:ada', '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'],
    ['/v1/demo/items', 'test-bearer-grace', 'eu-west-1', 'person:grace', undefined]
  ])('routes %s to the identity home cell, which verifies the signed assertion', async (path, credential, regionId, identityKey, body) => {
    const harness = await createHarness();
    const response = await harness.gateway.handle(resourceRequest(path, { authorization: `Bearer ${credential}`, body }));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ executedIn: regionId, identityKey, path });
    expect(harness.dispatched).toEqual([regionId]);
    expect(response.headers.get('x-authfn-routing-assertion')).toBeNull();

    // The same request sent straight to the cell, without the gateway's assertion, is refused.
    const direct = await harness.cells.get(regionId)!.handle(resourceRequest(path, { authorization: `Bearer ${credential}`, body }));
    expect(direct.status).toBe(401);
    await expect(direct.json()).resolves.toMatchObject({ error: { code: 'AUTHFN_ROUTING_ASSERTION_INVALID' } });
    expect(harness.executed).toEqual([regionId]);
  });

  it('reroutes after a placement move through the pre-execution retry with the refreshed epoch', async () => {
    const harness = await createHarness({}, { placementCacheTtlMs: 60_000 });
    const send = () => harness.gateway.handle(resourceRequest('/mcp/demo', { authorization: 'Bearer test-bearer-ada', body: '{}' }));
    expect((await send()).status).toBe(200);
    const moved = await harness.directory.compareAndSet({
      identityKey: 'person:ada',
      expectedEpoch: 1,
      expectedState: 'active',
      placement: placement('person:ada', 'eu-west-1', 2)
    });
    expect(moved.updated).toBe(true);

    const response = await send();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ executedIn: 'eu-west-1' });
    expect(harness.dispatched).toEqual(['us-east-1', 'us-east-1', 'eu-west-1']);
    expect(harness.executed).toEqual(['us-east-1', 'eu-west-1']);
  });

  it.each([
    ['missing', undefined],
    ['unknown', 'Bearer test-bearer-unknown'],
    ['expired', 'Bearer test-bearer-expired'],
    ['retired', 'Bearer test-bearer-retired'],
    ['malformed', 'Bearer test-bearer-ada extra'],
    ['another scheme', 'Basic test-bearer-ada'],
    ['indexed for an identity with no placement', 'Bearer test-bearer-unplaced']
  ])('answers a %s credential with the host challenge before any cell', async (_label, authorization) => {
    const harness = await createHarness();
    const kvBefore = new Map(harness.kv);
    const response = await harness.gateway.handle(resourceRequest('/mcp/demo', { authorization, body: '{}' }));
    const expected = challenge();
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe(expected.headers.get('www-authenticate'));
    const text = await response.text();
    expect(text).toBe(await expected.text());
    expect(text).not.toMatch(/test-bearer|person:|us-east|eu-west/);
    expect(harness.dispatched).toEqual([]);
    expect(harness.placementWrites).toEqual([]);
    await expect(harness.directory.get('person:nobody')).resolves.toBeNull();
    expect(harness.kv).toEqual(kvBefore);
  });

  it('answers a warm-cache request for a tombstoned identity with the host challenge, not the cell envelope', async () => {
    const harness = await createHarness({}, {
      placementCacheTtlMs: 60_000,
      resolveIdentity: () => ({ identityKey: 'person:ada' })
    });
    const send = () => harness.gateway.handle(resourceRequest('/mcp/demo', { authorization: 'Bearer test-bearer-ada', body: '{}' }));
    expect((await send()).status).toBe(200);
    // Warm the AuthFn-route cache too, then tombstone the identity behind both caches.
    expect((await harness.gateway.handle(resourceRequest('/auth/account/demo'))).status).toBe(200);
    const tombstoned = await harness.directory.compareAndSet({
      identityKey: 'person:ada',
      expectedEpoch: 1,
      expectedState: 'active',
      placement: { ...placement('person:ada', 'us-east-1', 2), state: 'tombstoned' }
    });
    expect(tombstoned.updated).toBe(true);

    const cold = await harness.gateway.handle(resourceRequest('/mcp/demo', { authorization: 'Bearer test-bearer-unknown', body: '{}' }));
    for (const response of [await send(), await send()]) {
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe(cold.headers.get('www-authenticate'));
      expect(response.headers.get('x-authfn-routing-inactive')).toBeNull();
      await expect(response.text()).resolves.toBe(await challenge().text());
    }
    // The cell refused the first one before execution; the second never left the gateway.
    expect(harness.dispatched).toEqual(['us-east-1', 'us-east-1', 'us-east-1']);
    expect(harness.executed).toEqual(['us-east-1']);

    // AuthFn routes keep the cell's error envelope, without the internal marker.
    const authfn = await harness.gateway.handle(resourceRequest('/auth/account/demo'));
    expect(authfn.status).toBe(404);
    expect(authfn.headers.get('x-authfn-routing-inactive')).toBeNull();
    await expect(authfn.json()).resolves.toMatchObject({ error: { code: 'AUTHFN_REGION_NOT_FOUND' } });
  });

  it('gives the host challenge the client request on cold-cache, warm-cache and unknown-credential paths', async () => {
    // A request-sensitive challenge: it echoes the request ID it was given, if any.
    const echoChallenge = (request: Request) => new Response(null, {
      status: 401,
      headers: { 'www-authenticate': 'Bearer', 'x-echo-request-id': request.headers.get('x-request-id') ?? 'none' }
    });
    const warm = await createHarness({ challenge: echoChallenge }, { placementCacheTtlMs: 60_000 });
    const send = (harness: Harness, credential: string) => harness.gateway.handle(
      resourceRequest('/mcp/demo', { authorization: `Bearer ${credential}`, body: '{}' })
    );
    expect((await send(warm, 'test-bearer-ada')).status).toBe(200);
    const cold = await createHarness({ challenge: echoChallenge }, { placementCacheTtlMs: 0 });
    for (const harness of [warm, cold]) {
      await harness.directory.compareAndSet({
        identityKey: 'person:ada',
        expectedEpoch: 1,
        expectedState: 'active',
        placement: { ...placement('person:ada', 'us-east-1', 2), state: 'tombstoned' }
      });
    }
    const responses = [
      await send(warm, 'test-bearer-ada'),
      await send(cold, 'test-bearer-ada'),
      await send(cold, 'test-bearer-unknown')
    ];
    // The warm-cache request reached the cell, which refused it before execution.
    expect(warm.dispatched).toEqual(['us-east-1', 'us-east-1']);
    expect(cold.dispatched).toEqual([]);
    for (const response of responses) {
      expect(response.status).toBe(401);
      expect(response.headers.get('x-echo-request-id')).toBe('none');
    }
  });

  it('never claims placement for a resource identity, even when the resolver asks to', async () => {
    const harness = await createHarness({
      resolveIdentity: () => ({ identityKey: 'person:new', allowInitialPlacement: true })
    });
    const response = await harness.gateway.handle(resourceRequest('/v1/demo/items', { authorization: 'Bearer test-bearer-ada' }));
    expect(response.status).toBe(401);
    expect(harness.placementWrites).toEqual([]);
    expect(harness.dispatched).toEqual([]);
  });

  it('leaves a credential with a stale index entry to the cell, which refuses it', async () => {
    const harness = await createHarness();
    const response = await harness.gateway.handle(resourceRequest('/v1/demo/items', { authorization: 'Bearer test-bearer-stale' }));
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');
    expect(harness.dispatched).toEqual(['us-east-1']);
    expect(harness.executed).toEqual([]);
  });

  it.each([
    ['GET', '/environment'],
    ['GET', '/discovery'],
    ['GET', '/.well-known/oauth-protected-resource'],
    ['POST', '/regions/lookup']
  ])('keeps the AuthFn global route %s %s global even when the host classifier matches it', async (method, path) => {
    const globals: string[] = [];
    let resourceLookups = 0;
    const harness = await createHarness({
      classify: () => 'everything',
      resolveIdentity: () => { resourceLookups += 1; return { identityKey: 'person:ada' }; }
    }, {
      handleGlobal: (_request, classification) => {
        globals.push(classification.family);
        return Response.json({ global: classification.family });
      }
    });
    const response = await harness.gateway.handle(resourceRequest(path, {
      method,
      authorization: 'Bearer test-bearer-ada',
      ...(method === 'POST' ? { body: '{}' } : {})
    }));
    expect(response.status).toBe(200);
    expect(globals).toHaveLength(1);
    expect(resourceLookups).toBe(0);
    expect(harness.dispatched).toEqual([]);
  });

  it('dispatches only requests the cell verifies against a signed assertion, whatever the host classifier matches', async () => {
    const verified: Array<string | null> = [];
    const middlewares = new Map<string, Middleware>();
    const harness: Harness = await createHarness({ classify: () => 'everything' }, {
      handleGlobal: () => Response.json({ global: true }),
      async dispatch(target, request) {
        const regionId = [...harness.cells].find(([, router]) => router === target)![0];
        harness.dispatched.push(regionId);
        if (!middlewares.has(regionId)) middlewares.set(regionId, createCellMiddleware(regionId, harness.directory));
        return middlewares.get(regionId)!(request, {}, async () => {
          verified.push(authFnVerifiedRoutingIdentityKey(request) ?? null);
          return Response.json({ ok: true });
        });
      }
    });
    const requests: Array<[string, string]> = [
      ['GET', '/environment'],
      ['GET', '/.well-known/openid-configuration'],
      ['POST', '/regions/lookup'],
      ['GET', '/discovery'],
      ['POST', '/mcp/demo'],
      ['GET', '/v1/demo/items'],
      ['GET', '/session'],
      ['POST', '/sign-out']
    ];
    for (const [method, path] of requests) {
      await harness.gateway.handle(resourceRequest(path, {
        method,
        authorization: 'Bearer test-bearer-ada',
        ...(method === 'POST' ? { body: '{}' } : {})
      }));
    }
    expect(harness.dispatched).toHaveLength(4);
    expect(verified).toEqual(['person:ada', 'person:ada', 'person:ada', 'person:ada']);
  });

  it.each([
    ['an untrimmed', ' person:ada'],
    ['an overlong', `person:${'a'.repeat(600)}`],
    ['an empty', '']
  ])('challenges a credential whose stored record has %s identity key', async (_label, identityKey) => {
    const harness = await createHarness();
    harness.kv.set(`authfn:credential-placement:${hashAuthFnCredential('test-bearer-ada')}`, JSON.stringify({
      credentialHash: hashAuthFnCredential('test-bearer-ada'),
      identityKey,
      expiresAt: '2026-12-30T00:00:00.000Z'
    }));
    const response = await harness.gateway.handle(resourceRequest('/mcp/demo', { authorization: 'Bearer test-bearer-ada', body: '{}' }));
    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe(await challenge().text());
    expect(harness.dispatched).toEqual([]);
    expect(harness.placementWrites).toEqual([]);
  });

  it('verifies a routed request at the cell even when the cell base path makes it look global', async () => {
    // The gateway's AuthFn base path is /auth; this cell serves AuthFn under /v1.
    const routed: Request[] = [];
    const verified: Array<string | null> = [];
    let middleware: Middleware | undefined;
    const runCell = (request: Request) => middleware!(request, {}, async () => {
      verified.push(authFnVerifiedRoutingIdentityKey(request) ?? null);
      return Response.json({ ok: true });
    });
    const harness: Harness = await createHarness({}, {
      async dispatch(target, request) {
        const regionId = [...harness.cells].find(([, router]) => router === target)![0];
        harness.dispatched.push(regionId);
        middleware ??= createCellMiddleware(regionId, harness.directory, '/v1');
        routed.push(request.clone());
        return runCell(request);
      }
    });
    const response = await harness.gateway.handle(resourceRequest('/v1/environment', { authorization: 'Bearer test-bearer-ada' }));
    expect(response.status).toBe(200);
    expect(harness.dispatched).toEqual(['us-east-1']);
    expect(verified).toEqual(['person:ada']);

    // Replaying the routed request straight to the cell is refused, not served as a global route.
    const replay = await runCell(routed[0]!);
    expect(replay.status).toBe(401);
    await expect(replay.json()).resolves.toMatchObject({ error: { code: 'AUTHFN_ROUTING_ASSERTION_INVALID' } });
    const forged = await runCell(resourceRequest('/v1/environment', { headers: { 'x-authfn-routing-assertion': 'forged' } }));
    expect(forged.status).toBe(401);

    // A host resource handler never runs without a verified routing identity, even on a path
    // the cell's AuthFn base path makes global.
    for (const path of ['/v1/environment', '/v1/.well-known/demo', '/environment']) {
      const plain = await runCell(resourceRequest(path));
      expect(plain.status).toBe(401);
      await expect(plain.json()).resolves.toMatchObject({ error: { code: 'AUTHFN_ROUTING_ASSERTION_INVALID' } });
    }
    expect(verified).toEqual(['person:ada']);

    // AuthFn's own global routes stay reachable without an assertion.
    const authFnRoutes = createCellMiddleware('us-east-1', harness.directory, '/v1', { unsignedGlobalRoutes: 'authfn' });
    const global = await authFnRoutes(resourceRequest('/v1/environment'), {}, async () => Response.json({ global: true }));
    expect(global.status).toBe(200);
    await expect(global.json()).resolves.toEqual({ global: true });
  });

  it('formats resource routing failures with the host formatter', async () => {
    const harness = await createHarness({
      formatError: (_request, error) => Response.json({ error: 'resource_unavailable', code: error.code }, { status: error.status })
    }, { resolveCell: () => null });
    const response = await harness.gateway.handle(resourceRequest('/mcp/demo', { authorization: 'Bearer test-bearer-ada', body: '{}' }));
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'resource_unavailable', code: 'AUTHFN_ROUTING_CELL_UNAVAILABLE' });
  });
});

describe('AuthFn gateway resource body limits', () => {
  const fourMiB = () => 'a'.repeat(4 * MIB);

  it('admits a 4 MiB resource body under an explicit limit and refuses it under the default', async () => {
    const explicit = await createHarness({ maxBodyBytes: 5 * MIB });
    const accepted = await explicit.gateway.handle(resourceRequest('/mcp/demo', { authorization: 'Bearer test-bearer-ada', body: fourMiB() }));
    expect(accepted.status).toBe(200);
    await expect(accepted.json()).resolves.toMatchObject({ body: 4 * MIB });

    const defaults = await createHarness();
    const refused = await defaults.gateway.handle(resourceRequest('/mcp/demo', { authorization: 'Bearer test-bearer-ada', body: fourMiB() }));
    expect(refused.status).toBe(413);
    expect(defaults.dispatched).toEqual([]);
  });

  it.each([
    ['without a placement', 'test-bearer-unplaced', 'none'],
    ['with a tombstoned placement and a cold cache', 'test-bearer-ada', 'cold'],
    ['with a tombstoned placement and a warm cache', 'test-bearer-ada', 'warm']
  ])('challenges an oversize body for an indexed identity %s like an unknown credential', async (_label, credential, cacheState) => {
    const harness = await createHarness({}, { placementCacheTtlMs: cacheState === 'cold' ? 0 : 60_000 });
    if (cacheState !== 'none') {
      if (cacheState === 'warm') {
        expect((await harness.gateway.handle(resourceRequest('/mcp/demo', { authorization: `Bearer ${credential}`, body: '{}' }))).status).toBe(200);
      }
      await harness.directory.compareAndSet({
        identityKey: 'person:ada',
        expectedEpoch: 1,
        expectedState: 'active',
        placement: { ...placement('person:ada', 'us-east-1', 2), state: 'tombstoned' }
      });
    }
    const dispatchedBefore = harness.dispatched.length;
    const unknown = await harness.gateway.handle(resourceRequest('/mcp/demo', { authorization: 'Bearer test-bearer-unknown', body: fourMiB() }));
    const response = await harness.gateway.handle(resourceRequest('/mcp/demo', { authorization: `Bearer ${credential}`, body: fourMiB() }));
    expect(unknown.status).toBe(401);
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe(unknown.headers.get('www-authenticate'));
    await expect(response.text()).resolves.toBe(await unknown.text());
    expect(harness.dispatched).toHaveLength(dispatchedBefore);
  });

  it('rejects an oversize streamed body without Content-Length before dispatching', async () => {
    const harness = await createHarness({
      maxBodyBytes: MIB,
      formatError: (_request, error) => Response.json({ error: 'too_large', maxBytes: error.details?.maxBytes }, { status: error.status })
    });
    const chunk = new Uint8Array(256 * 1024);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        if (sent > 8) controller.close();
        else controller.enqueue(chunk);
      }
    });
    const request = resourceRequest('/mcp/demo', { authorization: 'Bearer test-bearer-ada', body });
    expect(request.headers.get('content-length')).toBeNull();
    const response = await harness.gateway.handle(request);
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({ error: 'too_large', maxBytes: MIB });
    expect(harness.dispatched).toEqual([]);
  });

  it('challenges an unrecognized credential before reading the body, and gives the resolver no body', async () => {
    const seenBodies: Array<ReadableStream | null> = [];
    const resolver = createAuthFnBearerIdentityResolver({
      index: { resolve: async () => null, put: async () => { throw new Error('unused'); }, retire: async () => { throw new Error('unused'); } }
    });
    const harness = await createHarness({
      maxBodyBytes: 64 * MIB,
      resolveIdentity: (request, classification) => { seenBodies.push(request.body); return resolver(request, classification); }
    });
    let pulls = 0;
    let canceled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(256 * 1024));
      },
      // The gateway must not wait for this handler.
      cancel() { canceled += 1; return new Promise<void>(() => undefined); }
    });
    const response = await harness.gateway.handle(resourceRequest('/mcp/demo', { authorization: 'Bearer test-bearer-unknown', body }));
    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe(await challenge().text());
    expect(seenBodies).toEqual([null]);
    // At most the stream's eager first pull; the gateway never read the body, and released it.
    expect(pulls).toBeLessThanOrEqual(1);
    expect(canceled).toBe(1);
    expect(harness.dispatched).toEqual([]);
  });

  it('releases the unread body when the resource resolver fails, and keeps the host error response', async () => {
    const harness = await createHarness({
      resolveIdentity: () => { throw new Error('index offline'); },
      formatError: (_request, error) => Response.json({ error: 'unavailable', code: error.code }, { status: error.status })
    });
    let canceled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(new Uint8Array(1024)); },
      cancel() { canceled += 1; return new Promise<void>(() => undefined); }
    });
    const response = await harness.gateway.handle(resourceRequest('/mcp/demo', { authorization: 'Bearer test-bearer-ada', body }));
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({ error: 'unavailable' });
    expect(canceled).toBe(1);
    expect(harness.dispatched).toEqual([]);
  });

  it('keeps AuthFn route limits and OAuth error bodies when resource routes are configured', async () => {
    const harness = await createHarness(
      { maxBodyBytes: 5 * MIB, classify: () => 'everything' },
      { oauthBodyErrorOperations: ['oauthRegister'] }
    );
    const oauth = await harness.gateway.handle(new Request(`${AUTHORITY}/auth/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'a'.repeat(AUTHFN_MAX_BODY_BYTES + 1)
    }));
    expect(oauth.status).toBe(400);
    await expect(oauth.json()).resolves.toMatchObject({ error: 'invalid_client_metadata' });

    const signIn = await harness.gateway.handle(new Request(`${AUTHORITY}/auth/sign-in/password`, {
      method: 'POST',
      body: 'a'.repeat(AUTHFN_MAX_BODY_BYTES + 1)
    }));
    expect(signIn.status).toBe(413);
    await expect(signIn.json()).resolves.toMatchObject({ error: { code: 'AUTHFN_VALIDATION_ERROR' } });
    expect(harness.dispatched).toEqual([]);
  });

  it('keeps the reader abort bound under a custom limit', async () => {
    const controller = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      pull(stream) {
        stream.enqueue(new Uint8Array(1024));
        controller.abort();
      }
    });
    const request = new Request(`${AUTHORITY}/mcp/demo`, {
      method: 'POST',
      body,
      signal: controller.signal,
      duplex: 'half'
    } as RequestInit);
    await expect(assertAuthRequestBodyLimit(request, { maxBytes: 5 * MIB })).rejects.toMatchObject({ status: 408 });
  });

  it.each([
    ['a zero resource limit', { maxBodyBytes: 0 }, {}],
    ['a resource limit above 64 MiB', { maxBodyBytes: 64 * MIB + 1 }, {}],
    ['a root AuthFn base path', {}, { basePath: '/' }]
  ])('rejects %s at construction', async (_label, overrides, gatewayOverrides) => {
    await expect(createHarness(overrides, gatewayOverrides)).rejects.toMatchObject({ code: 'AUTHFN_CONFIG_INVALID' });
  });
});

describe('AuthFn gateway resource failure settling', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const caches = ['cold', 'warm'] as const;
  const send = (harness: Harness, credential: string, init: { body?: BodyInit; signal?: AbortSignal } = {}) => {
    const request = resourceRequest('/mcp/demo', { authorization: `Bearer ${credential}`, body: init.body ?? '{}' });
    return harness.gateway.handle(init.signal ? new Request(request, { signal: init.signal }) : request);
  };
  /** Builds a harness whose gateway cache is warm (a routed request for ada) or cold (no cache). */
  async function harnessWithCache(cache: 'cold' | 'warm', overrides: Partial<AuthFnGatewayResourceRoutes> = {}) {
    const harness = await createHarness(overrides, { placementCacheTtlMs: cache === 'warm' ? 60_000 : 0 });
    if (cache === 'warm') expect((await send(harness, 'test-bearer-ada')).status).toBe(200);
    return harness;
  }
  async function setAdaState(harness: Harness, state: 'tombstoned' | 'moving') {
    const result = await harness.directory.compareAndSet({
      identityKey: 'person:ada',
      expectedEpoch: 1,
      expectedState: 'active',
      placement: { ...placement('person:ada', 'us-east-1', 2), state }
    });
    expect(result.updated).toBe(true);
  }
  const formatError: AuthFnGatewayResourceRoutes['formatError'] = (_request, error) =>
    Response.json({ error: 'resource_error', code: error.code }, { status: error.status });

  it.each([
    ['cold', 'unresolvable'],
    ['warm', 'unresolvable'],
    // A cold cache reads the tombstone before dispatch, so nothing reaches the cell.
    ['cold', 'dispatch-throws']
  ] as const)('challenges a tombstoned identity like an unknown credential when the former cell is %s-cache %s', async (cache, fault) => {
    const harness = await harnessWithCache(cache, { formatError });
    await setAdaState(harness, 'tombstoned');
    harness.faults.cell = fault;
    const unknown = await send(harness, 'test-bearer-unknown');
    const before = harness.dispatched.length;
    const response = await send(harness, 'test-bearer-ada');
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe(unknown.headers.get('www-authenticate'));
    await expect(response.text()).resolves.toBe(await unknown.text());
    expect(harness.dispatched.length - before).toBe(0);
  });

  it.each(['tombstoned', 'absent'] as const)(
    'keeps the unavailable-cell error after a dispatch with an unknown outcome when the identity is now %s',
    async (state) => {
      const harness = await harnessWithCache('warm', { formatError });
      if (state === 'tombstoned') await setAdaState(harness, 'tombstoned');
      else harness.faults.absentIdentities.add('person:ada');
      harness.faults.cell = 'dispatch-throws';
      const before = harness.dispatched.length;
      const response = await send(harness, 'test-bearer-ada');
      // The cell may have executed the request, so it is not reported as unauthenticated.
      expect(response.status).toBe(503);
      expect(response.headers.get('www-authenticate')).toBeNull();
      await expect(response.json()).resolves.toEqual({ error: 'resource_error', code: 'AUTHFN_ROUTING_CELL_UNAVAILABLE' });
      expect(harness.dispatched.length - before).toBe(1);
    }
  );

  it.each(caches.flatMap((cache) => [
    [cache, 'unresolvable'] as const,
    [cache, 'dispatch-throws'] as const
  ]))('keeps the unavailable-cell error for an active identity (%s cache, %s)', async (cache, fault) => {
    const harness = await harnessWithCache(cache, { formatError });
    harness.faults.cell = fault;
    const response = await send(harness, 'test-bearer-ada');
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'resource_error', code: 'AUTHFN_ROUTING_CELL_UNAVAILABLE' });
  });

  it.each(caches)('answers a moving identity the same way with a %s cache, whatever the body size', async (cache) => {
    const harness = await harnessWithCache(cache, { formatError });
    await setAdaState(harness, 'moving');
    const before = harness.dispatched.length;
    const oversize = await send(harness, 'test-bearer-ada', { body: 'a'.repeat(AUTHFN_MAX_BODY_BYTES + 1) });
    expect(oversize.status).toBe(503);
    await expect(oversize.json()).resolves.toEqual({ error: 'resource_error', code: 'AUTHFN_PLACEMENT_MOVING' });
    expect(harness.dispatched).toHaveLength(before);

    // A small body that reaches the cell gets the same host-formatted error, not the cell envelope.
    const small = await send(harness, 'test-bearer-ada');
    expect(small.status).toBe(503);
    expect(small.headers.get('x-authfn-routing-inactive')).toBeNull();
    await expect(small.json()).resolves.toEqual({ error: 'resource_error', code: 'AUTHFN_PLACEMENT_MOVING' });
    expect(harness.executed.filter((region) => region === 'us-east-1')).toHaveLength(cache === 'warm' ? 1 : 0);
  });

  it('gives the host challenge a released client body on cold, warm-inactive and unknown paths', async () => {
    const seen: Array<{ bodyUsed: boolean; locked: boolean | undefined }> = [];
    const recordingChallenge = (request: Request) => {
      seen.push({ bodyUsed: request.bodyUsed, locked: request.body?.locked });
      return challenge();
    };
    const warm = await harnessWithCache('warm', { challenge: recordingChallenge });
    const cold = await harnessWithCache('cold', { challenge: recordingChallenge });
    await setAdaState(warm, 'tombstoned');
    await setAdaState(cold, 'tombstoned');
    const responses = [
      await send(warm, 'test-bearer-ada'),
      await send(cold, 'test-bearer-ada'),
      await send(cold, 'test-bearer-unknown')
    ];
    expect(warm.dispatched).toEqual(['us-east-1', 'us-east-1']);
    expect(responses.map((response) => response.status)).toEqual([401, 401, 401]);
    expect(seen).toHaveLength(3);
    expect(seen).toEqual([seen[2], seen[2], seen[2]]);
    expect(seen[2]).toEqual({ bodyUsed: true, locked: false });
  });

  it('answers an aborted body at once, without waiting for a hanging directory', async () => {
    const harness = await harnessWithCache('warm');
    harness.faults.hangDirectoryReads = true;
    const reads = harness.directoryReads.length;
    const controller = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      pull(stream) {
        stream.enqueue(new Uint8Array(1024));
        controller.abort();
      }
    });
    const response = await Promise.race([
      send(harness, 'test-bearer-ada', { body, signal: controller.signal }),
      new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 1_000))
    ]);
    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(408);
    expect(harness.directoryReads).toHaveLength(reads);
    expect(harness.dispatched).toEqual(['us-east-1']);
  });

  it.each([
    ['a body that times out', 'timeout'],
    ['an oversize body', 'oversize']
  ] as const)('answers %s within the body-read bound when the directory hangs', async (_label, kind) => {
    const harness = await harnessWithCache('warm');
    harness.faults.hangDirectoryReads = true;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let pulled = false;
    const body = kind === 'timeout'
      ? new ReadableStream<Uint8Array>({ pull() { pulled = true; return new Promise<void>(() => undefined); } })
      : 'a'.repeat(AUTHFN_MAX_BODY_BYTES + 1);
    let settled: Response | undefined;
    void send(harness, 'test-bearer-ada', { body }).then((response) => { settled = response; });
    // Let the request reach the body reader (or the settle read) on real macrotasks.
    for (let turn = 0; turn < 50 && !(kind === 'timeout' ? pulled : harness.directoryReads.length > 1); turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    await vi.advanceTimersByTimeAsync(4_000);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    for (let turn = 0; turn < 10 && !settled; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(settled?.status).toBe(kind === 'timeout' ? 408 : 413);
    // A timed-out body skips the directory; an oversize one reads it once, bounded by the deadline.
    expect(harness.directoryReads).toHaveLength(kind === 'timeout' ? 1 : 2);
    expect(harness.dispatched).toEqual(['us-east-1']);
  });

  it('keeps the unavailable-cell error within the same bound when the directory hangs', async () => {
    const harness = await harnessWithCache('warm', { formatError });
    harness.faults.hangDirectoryReads = true;
    harness.faults.cell = 'unresolvable';
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let settled: Response | undefined;
    void send(harness, 'test-bearer-ada').then((response) => { settled = response; });
    for (let turn = 0; turn < 50 && harness.directoryReads.length < 2; turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(harness.directoryReads).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    for (let turn = 0; turn < 10 && !settled; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(settled?.status).toBe(503);
    await expect(settled!.json()).resolves.toEqual({ error: 'resource_error', code: 'AUTHFN_ROUTING_CELL_UNAVAILABLE' });
  });
  it('never tells a client to retry after a dispatch with an unknown outcome, even when the identity is now moving', async () => {
    const seen: Array<{ code: string; retryable: boolean; details: unknown }> = [];
    const harness = await harnessWithCache('warm', {
      formatError: (request, error) => {
        seen.push({ code: error.code, retryable: error.retryable, details: error.details });
        return formatError!(request, error);
      }
    });
    await setAdaState(harness, 'moving');
    harness.faults.cell = 'dispatch-throws';
    const before = harness.dispatched.length;
    const response = await send(harness, 'test-bearer-ada');
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'resource_error', code: 'AUTHFN_ROUTING_CELL_UNAVAILABLE' });
    expect(seen).toEqual([{ code: 'AUTHFN_ROUTING_CELL_UNAVAILABLE', retryable: false, details: undefined }]);
    expect(harness.dispatched.length - before).toBe(1);
  });

  it.each(caches)('settles a cell directory outage against the gateway directory (%s cache)', async (cache) => {
    const harness = await harnessWithCache(cache, { formatError });
    harness.faults.cellDirectoryDown = true;
    // An active identity keeps the outage, formatted by the host.
    const active = await send(harness, 'test-bearer-ada');
    expect(active.status).toBe(503);
    expect(active.headers.get('x-authfn-routing-inactive')).toBeNull();
    await expect(active.json()).resolves.toEqual({ error: 'resource_error', code: 'AUTHFN_PLACEMENT_DIRECTORY_UNAVAILABLE' });

    // A tombstoned identity looks like an unknown credential, whatever the gateway cached.
    const warmAgain = await harnessWithCache(cache, { formatError });
    warmAgain.faults.cellDirectoryDown = true;
    await setAdaState(warmAgain, 'tombstoned');
    const unknown = await send(warmAgain, 'test-bearer-unknown');
    const tombstoned = await send(warmAgain, 'test-bearer-ada');
    expect(tombstoned.status).toBe(401);
    expect(tombstoned.headers.get('www-authenticate')).toBe(unknown.headers.get('www-authenticate'));
    await expect(tombstoned.text()).resolves.toBe(await unknown.text());
    expect(warmAgain.executed).toEqual(cache === 'warm' ? ['us-east-1'] : []);
  });

  it('keeps the cell envelope for an AuthFn route during a cell directory outage, without the marker', async () => {
    const harness = await createHarness({}, { resolveIdentity: () => ({ identityKey: 'person:ada' }) });
    harness.faults.cellDirectoryDown = true;
    const response = await harness.gateway.handle(resourceRequest('/auth/account/demo'));
    expect(response.status).toBe(503);
    expect(response.headers.get('x-authfn-routing-inactive')).toBeNull();
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'AUTHFN_PLACEMENT_DIRECTORY_UNAVAILABLE' } });
  });

  it('marks only the cell refusals of verified requests, never a handler response', async () => {
    const directory = createInMemoryAuthFnPlacementDirectory([placement('person:ada', 'us-east-1', 1)]);
    const cell = createRouter({
      middleware: [createCellMiddleware('us-east-1', directory)],
      routes: [{ method: 'GET', path: '/v1/demo/items', handler: () => new Response(null, { status: 404 }) }]
    });
    let routed: Request | undefined;
    const gateway = createAuthFnCanonicalGateway<Router>({
      publicAuthority: AUTHORITY,
      placementDirectory: directory,
      keyring,
      resolveIdentity: () => ({ identityKey: 'person:ada' }),
      selectInitialRegion: () => 'us-east-1',
      resolveCell: (regionId) => ({ regionId, audience: `cell:${regionId}`, target: cell }),
      async dispatch(target, request) {
        routed = request.clone();
        return target.handle(request);
      },
      resourceRoutes: { classify: () => 'api', resolveIdentity: () => ({ identityKey: 'person:ada' }), challenge }
    });
    const response = await gateway.handle(resourceRequest('/v1/demo/items'));
    // The handler's own 404 passes through.
    expect(response.status).toBe(404);
    // A forged request is refused unmarked; the marker is for verified requests only.
    const forged = new Request(routed!, { headers: { ...Object.fromEntries(routed!.headers), 'x-authfn-routing-assertion': 'forged.token' } });
    const refusedForged = await cell.handle(forged);
    expect(refusedForged.status).toBe(401);
    expect(refusedForged.headers.get('x-authfn-routing-inactive')).toBeNull();
    // A replay is marked as a delivery that may have run, never as a pre-execution refusal.
    const replayed = await cell.handle(routed!);
    expect(replayed.status).toBe(401);
    expect(replayed.headers.get('x-authfn-routing-inactive')).toBe('unclaimed');
  });

  it.each(['moving', 'tombstoned'] as const)(
    'never reports a redelivered request as unexecuted when the placement is now %s',
    async (state) => {
      const directory = createInMemoryAuthFnPlacementDirectory([placement('person:ada', 'us-east-1', 1)]);
      let executions = 0;
      const cell = createRouter({
        middleware: [createCellMiddleware('us-east-1', directory)],
        routes: [{ method: 'POST', path: '/mcp/demo', handler: () => { executions += 1; return Response.json({ ok: true }); } }]
      });
      let deliveries = 0;
      const gateway = createAuthFnCanonicalGateway<Router>({
        publicAuthority: AUTHORITY,
        placementDirectory: directory,
        keyring,
        resolveIdentity: () => ({ identityKey: 'person:ada' }),
        selectInitialRegion: () => 'us-east-1',
        resolveCell: (regionId) => ({ regionId, audience: `cell:${regionId}`, target: cell }),
        async dispatch(target, request) {
          // The first delivery runs, its response is lost, and the transport redelivers it.
          deliveries += 1;
          await target.handle(request.clone());
          const moved = await directory.compareAndSet({
            identityKey: 'person:ada',
            expectedEpoch: 1,
            expectedState: 'active',
            placement: { ...placement('person:ada', 'us-east-1', 2), state }
          });
          expect(moved.updated).toBe(true);
          deliveries += 1;
          return target.handle(request);
        },
        resourceRoutes: { classify: () => 'mcp', resolveIdentity: () => ({ identityKey: 'person:ada' }), challenge }
      });
      const response = await gateway.handle(new Request(`${AUTHORITY}/mcp/demo`, {
        method: 'POST',
        headers: { authorization: 'Bearer test-bearer-ada' },
        body: '{}'
      }));
      expect(executions).toBe(1);
      expect(deliveries).toBe(2);
      expect(response.status).toBe(503);
      expect(response.headers.get('www-authenticate')).toBeNull();
      expect(response.headers.get('x-authfn-routing-inactive')).toBeNull();
      const body = await response.json();
      expect(body).toMatchObject({ error: { code: 'AUTHFN_ROUTING_CELL_UNAVAILABLE', retryable: false } });
      expect(JSON.stringify(body)).not.toContain('executionStarted');
    }
  );

  it('never reports a request as unexecuted when the transport redelivers it after its assertion expired', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const directory = createInMemoryAuthFnPlacementDirectory([placement('person:ada', 'us-east-1', 1)]);
    let executions = 0;
    const cell = createRouter({
      middleware: [createCellMiddleware('us-east-1', directory)],
      routes: [{ method: 'POST', path: '/mcp/demo', handler: () => { executions += 1; return Response.json({ ok: true }); } }]
    });
    let marker: string | null = null;
    const gateway = createAuthFnCanonicalGateway<Router>({
      publicAuthority: AUTHORITY,
      placementDirectory: directory,
      keyring,
      resolveIdentity: () => ({ identityKey: 'person:ada' }),
      selectInitialRegion: () => 'us-east-1',
      resolveCell: (regionId) => ({ regionId, audience: `cell:${regionId}`, target: cell }),
      async dispatch(target, request) {
        // The first delivery runs, its response is lost, and the redelivery arrives after the
        // assertion's lifetime and the cell's clock skew.
        await target.handle(request.clone());
        vi.setSystemTime(Date.now() + 60_000);
        const response = await target.handle(request);
        marker = response.headers.get('x-authfn-routing-inactive');
        return response;
      },
      resourceRoutes: { classify: () => 'mcp', resolveIdentity: () => ({ identityKey: 'person:ada' }), challenge }
    });
    const response = await gateway.handle(new Request(`${AUTHORITY}/mcp/demo`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-bearer-ada' },
      body: '{}'
    }));
    expect(executions).toBe(1);
    expect(marker).toBe('unclaimed');
    expect(response.status).toBe(503);
    expect(response.headers.get('www-authenticate')).toBeNull();
    const body = await response.json();
    expect(body).toMatchObject({ error: { code: 'AUTHFN_ROUTING_CELL_UNAVAILABLE', retryable: false } });
    expect(JSON.stringify(body)).not.toContain('executionStarted');

    // A forged token outside any window stays an unmarked refusal.
    const forged = await cell.handle(new Request(`${AUTHORITY}/mcp/demo`, {
      method: 'POST',
      headers: { 'x-authfn-routing-assertion': 'forged.token' },
      body: '{}'
    }));
    expect(forged.status).toBe(401);
    expect(forged.headers.get('x-authfn-routing-inactive')).toBeNull();
  });

  it('never runs a redelivery again when its assertion window closes while the cell validates it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const directory = createInMemoryAuthFnPlacementDirectory([placement('person:ada', 'us-east-1', 1)]);
    let executions = 0;
    const cell = createRouter({
      middleware: [createCellMiddleware('us-east-1', directory)],
      routes: [{ method: 'POST', path: '/mcp/demo', handler: () => { executions += 1; return Response.json({ ok: true }); } }]
    });
    let marker: string | null = null;
    const gateway = createAuthFnCanonicalGateway<Router>({
      publicAuthority: AUTHORITY,
      placementDirectory: directory,
      keyring,
      resolveIdentity: () => ({ identityKey: 'person:ada' }),
      selectInitialRegion: () => 'us-east-1',
      resolveCell: (regionId) => ({ regionId, audience: `cell:${regionId}`, target: cell }),
      async dispatch(target, request) {
        // The first delivery runs and its response is lost. The redelivery passes the window
        // check, but the clock crosses the window (and the first claim's expiry) while the cell
        // reads its body.
        await target.handle(request.clone());
        const bytes = new Uint8Array(await request.clone().arrayBuffer());
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            vi.setSystemTime(Date.now() + 60_000);
            controller.enqueue(bytes);
            controller.close();
          }
        });
        const response = await target.handle(new Request(request.url, {
          method: request.method,
          headers: request.headers,
          body,
          duplex: 'half'
        } as RequestInit));
        marker = response.headers.get('x-authfn-routing-inactive');
        return response;
      },
      resourceRoutes: { classify: () => 'mcp', resolveIdentity: () => ({ identityKey: 'person:ada' }), challenge }
    });
    const response = await gateway.handle(new Request(`${AUTHORITY}/mcp/demo`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-bearer-ada' },
      body: '{}'
    }));
    expect(executions).toBe(1);
    expect(marker).toBe('unclaimed');
    expect(response.status).toBe(503);
    expect(response.headers.get('www-authenticate')).toBeNull();
    const body = await response.json();
    expect(body).toMatchObject({ error: { code: 'AUTHFN_ROUTING_CELL_UNAVAILABLE', retryable: false } });
    expect(JSON.stringify(body)).not.toContain('executionStarted');
  });

  it('keeps a claim fenced through the last second the cell accepts its assertion', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const directory = createInMemoryAuthFnPlacementDirectory([placement('person:ada', 'us-east-1', 1)]);
    // A shared store that expires a claim once its clock reaches the supplied second.
    const claims = new Map<string, number>();
    const replayStore = {
      async claim(nonce: string, expiresAt: number) {
        const current = Math.floor(Date.now() / 1000);
        for (const [key, expiry] of claims) if (expiry <= current) claims.delete(key);
        if (claims.has(nonce)) return false;
        claims.set(nonce, expiresAt);
        return true;
      }
    };
    const middleware = createAuthFnCellPlacementMiddleware({ basePath: '/auth' }, {
      routing: {
        mode: 'gateway',
        publicAuthority: AUTHORITY,
        placementDirectory: directory,
        identityKeyForIdentifier: (identifier) => identifier,
        identityKeyForUserId: (userId) => userId,
        cell: { regionId: 'us-east-1', audience: 'cell:us-east-1', keyring, replayStore }
      }
    }, { unsignedGlobalRoutes: 'none' })!;
    let executions = 0;
    const handler = async () => { executions += 1; return Response.json({ ok: true }); };
    const gateway = createAuthFnCanonicalGateway<Middleware>({
      publicAuthority: AUTHORITY,
      placementDirectory: directory,
      keyring,
      resolveIdentity: () => ({ identityKey: 'person:ada' }),
      selectInitialRegion: () => 'us-east-1',
      resolveCell: (regionId) => ({ regionId, audience: `cell:${regionId}`, target: middleware }),
      async dispatch(target, request) {
        // The first delivery runs and its response is lost; the redelivery arrives in the last
        // second the cell accepts (expiresAt plus the default 5-second skew).
        await target(request.clone(), {} as never, handler);
        const token = request.headers.get('x-authfn-routing-assertion')!;
        const { expiresAt } = JSON.parse(Buffer.from(token.split('.')[0]!, 'base64url').toString('utf8')) as {
          expiresAt: number;
        };
        vi.setSystemTime((expiresAt + 5) * 1000);
        return target(request, {} as never, handler);
      },
      resourceRoutes: { classify: () => 'api', resolveIdentity: () => ({ identityKey: 'person:ada' }), challenge }
    });
    const response = await gateway.handle(new Request(`${AUTHORITY}/v1/demo/items`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-bearer-ada' },
      body: '{}'
    }));
    expect(executions).toBe(1);
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: 'AUTHFN_ROUTING_CELL_UNAVAILABLE', retryable: false }
    });
  });

  it('never reports a request as unexecuted when the replay store cannot claim its nonce', async () => {
    const directory = createInMemoryAuthFnPlacementDirectory([placement('person:ada', 'us-east-1', 1)]);
    const middleware = createAuthFnCellPlacementMiddleware({ basePath: '/auth' }, {
      routing: {
        mode: 'gateway',
        publicAuthority: AUTHORITY,
        placementDirectory: directory,
        identityKeyForIdentifier: (identifier) => identifier,
        identityKeyForUserId: (userId) => userId,
        cell: {
          regionId: 'us-east-1',
          audience: 'cell:us-east-1',
          keyring,
          replayStore: { claim: () => Promise.reject(new Error('replay store down')) }
        }
      }
    }, { unsignedGlobalRoutes: 'none' })!;
    let ran = false;
    let marker: string | null = null;
    const gateway = createAuthFnCanonicalGateway<Middleware>({
      publicAuthority: AUTHORITY,
      placementDirectory: directory,
      keyring,
      resolveIdentity: () => ({ identityKey: 'person:ada' }),
      selectInitialRegion: () => 'us-east-1',
      resolveCell: (regionId) => ({ regionId, audience: `cell:${regionId}`, target: middleware }),
      async dispatch(target, request) {
        // The identity is tombstoned after routing, so a directory settlement would challenge.
        const tombstoned = await directory.compareAndSet({
          identityKey: 'person:ada',
          expectedEpoch: 1,
          expectedState: 'active',
          placement: { ...placement('person:ada', 'us-east-1', 2), state: 'tombstoned' }
        });
        expect(tombstoned.updated).toBe(true);
        const response = await target(request, {} as never, async () => { ran = true; return new Response(null); });
        marker = response.headers.get('x-authfn-routing-inactive');
        return response;
      },
      resourceRoutes: { classify: () => 'api', resolveIdentity: () => ({ identityKey: 'person:ada' }), challenge }
    });
    // An earlier delivery may have run, so the failure is neither retryable nor a challenge.
    const response = await gateway.handle(resourceRequest('/v1/demo/items'));
    expect(ran).toBe(false);
    expect(marker).toBe('unclaimed');
    expect(response.status).toBe(503);
    expect(response.headers.get('www-authenticate')).toBeNull();
    expect(response.headers.get('x-authfn-routing-inactive')).toBeNull();
    const body = await response.json();
    expect(body).toMatchObject({ error: { code: 'AUTHFN_ROUTING_CELL_UNAVAILABLE', retryable: false } });
    expect(JSON.stringify(body)).not.toContain('executionStarted');
  });

  it.each(['aborted', 'deadline'] as const)(
    'bounds the first placement lookup of a resource request when the directory hangs (%s)',
    async (kind) => {
      const harness = await harnessWithCache('cold', { formatError });
      harness.faults.hangDirectoryReads = true;
      const cancel = vi.fn(() => new Promise<void>(() => undefined));
      const body = new ReadableStream<Uint8Array>({ pull() { return new Promise<void>(() => undefined); }, cancel });
      const controller = new AbortController();
      if (kind === 'deadline') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      let settled: Response | undefined;
      void send(harness, 'test-bearer-ada', { body, signal: controller.signal }).then((response) => { settled = response; });
      for (let turn = 0; turn < 50 && harness.directoryReads.length < 1; turn += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(harness.directoryReads).toEqual(['person:ada']);
      if (kind === 'aborted') {
        controller.abort();
      } else {
        await vi.advanceTimersByTimeAsync(4_000);
        expect(settled).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1_000);
      }
      for (let turn = 0; turn < 10 && !settled; turn += 1) await new Promise((resolve) => setImmediate(resolve));
      expect(settled?.status).toBe(kind === 'aborted' ? 408 : 503);
      if (kind === 'deadline') {
        await expect(settled!.json()).resolves.toEqual({ error: 'resource_error', code: 'AUTHFN_PLACEMENT_DIRECTORY_UNAVAILABLE' });
      }
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(harness.dispatched).toEqual([]);
    }
  );

  it('never lets an abandoned directory read refill the placement cache', async () => {
    const harness = await createHarness({ formatError }, { placementCacheTtlMs: 60_000 });
    harness.faults.hangDirectoryReads = true;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let settled: Response | undefined;
    void send(harness, 'test-bearer-ada').then((response) => { settled = response; });
    for (let turn = 0; turn < 50 && harness.directoryReads.length < 1; turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    await vi.advanceTimersByTimeAsync(5_000);
    for (let turn = 0; turn < 10 && !settled; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(settled?.status).toBe(503);
    vi.useRealTimers();

    // The identity is tombstoned, then the abandoned read answers with the old active record.
    await setAdaState(harness, 'tombstoned');
    harness.faults.hangDirectoryReads = false;
    await harness.releaseHeldReads();
    const response = await send(harness, 'test-bearer-ada');
    expect(response.status).toBe(401);
    // Had the late read been cached, the request would have been dispatched on stale placement.
    expect(harness.dispatched).toEqual([]);
  });
  /** A gateway in front of one cell whose directory may disagree with the gateway's. */
  function singleCellGateway(input: {
    handler?: (request: Request) => Response | Promise<Response>;
    gatewayDirectory?: AuthFnIdentityPlacementDirectoryAdapter;
    cellDirectory?: AuthFnIdentityPlacementDirectoryAdapter;
  } = {}) {
    const cellDirectory = input.cellDirectory
      ?? createInMemoryAuthFnPlacementDirectory([placement('person:ada', 'us-east-1', 1)]);
    const handler = input.handler ?? (() => Response.json({ executed: true }));
    const cell = createRouter({
      middleware: [createCellMiddleware('us-east-1', cellDirectory)],
      routes: [
        { method: 'GET', path: '/v1/demo/items', handler },
        { method: 'GET', path: '/auth/account/demo', handler }
      ]
    });
    const dispatched: Array<{ request: Request; response: Response }> = [];
    const gateway = createAuthFnCanonicalGateway<Router>({
      publicAuthority: AUTHORITY,
      placementDirectory: input.gatewayDirectory ?? cellDirectory,
      keyring,
      resolveIdentity: () => ({ identityKey: 'person:ada' }),
      selectInitialRegion: () => 'us-east-1',
      resolveCell: (regionId) => ({ regionId, audience: `cell:${regionId}`, target: cell }),
      async dispatch(target, request) {
        const routed = request.clone();
        const response = await target.handle(request);
        dispatched.push({ request: routed, response: response.clone() });
        return response;
      },
      resourceRoutes: {
        classify: (request) => new URL(request.url).pathname.startsWith('/v1/') ? 'api' : null,
        resolveIdentity: () => ({ identityKey: 'person:ada' }),
        challenge,
        formatError
      }
    });
    return { gateway, cellDirectory, dispatched };
  }

  it('never marks a cell response once its handler was called, even when the handler throws at once', async () => {
    const { gateway, cellDirectory, dispatched } = singleCellGateway();
    expect((await gateway.handle(resourceRequest('/v1/demo/items'))).status).toBe(200);
    // A fresh cell middleware has not seen this nonce, so the request passes its routing checks.
    const middleware = createCellMiddleware('us-east-1', cellDirectory);
    const response = await middleware(dispatched[0]!.request, {} as never, () => {
      throw new Error('handler exploded');
    });
    expect(response.headers.get('x-authfn-routing-inactive')).toBeNull();
  });

  it('passes a handler response that carries the refusal marker through unchanged, without the marker', async () => {
    const { gateway, dispatched } = singleCellGateway({
      handler: () => Response.json({ upstream: 'ok' }, { headers: { 'x-authfn-routing-inactive': 'absent' } })
    });
    const response = await gateway.handle(resourceRequest('/v1/demo/items', { authorization: 'Bearer test-bearer-ada' }));
    expect(response.status).toBe(200);
    expect(response.headers.get('www-authenticate')).toBeNull();
    expect(response.headers.get('x-authfn-routing-inactive')).toBeNull();
    await expect(response.json()).resolves.toEqual({ upstream: 'ok' });
    // The cell itself strips the marker, so no upstream can claim a routing refusal.
    expect(dispatched[0]!.response.headers.get('x-authfn-routing-inactive')).toBeNull();
  });

  it('answers a second pre-execution mismatch on a resource route in the host format', async () => {
    // The gateway's directory keeps a stale epoch that the cell refuses on both attempts.
    const gatewayDirectory = createInMemoryAuthFnPlacementDirectory([placement('person:ada', 'us-east-1', 1)]);
    const cellDirectory = createInMemoryAuthFnPlacementDirectory([placement('person:ada', 'us-east-1', 2)]);
    let ran = 0;
    const { gateway, dispatched } = singleCellGateway({
      gatewayDirectory,
      cellDirectory,
      handler: () => { ran += 1; return Response.json({ executed: true }); }
    });
    const resource = await gateway.handle(resourceRequest('/v1/demo/items'));
    expect(resource.status).toBe(409);
    expect(resource.headers.get('x-authfn-routing-mismatch')).toBeNull();
    await expect(resource.json()).resolves.toEqual({ error: 'resource_error', code: 'AUTHFN_REGION_MISMATCH' });
    expect(dispatched).toHaveLength(2);

    // AuthFn routes keep the cell's envelope.
    const authfn = await gateway.handle(resourceRequest('/auth/account/demo'));
    expect(authfn.status).toBe(409);
    await expect(authfn.json()).resolves.toMatchObject({ error: { code: 'AUTHFN_REGION_MISMATCH' } });
    expect(ran).toBe(0);
  });

  it.each(['aborted', 'deadline'] as const)(
    'bounds the credential-index lookup of a resource request when the index store hangs (%s)',
    async (kind) => {
      let indexReads = 0;
      const hanging = <T>() => new Promise<T>(() => undefined);
      const store: ConditionalKVStoreAdapter = {
        get: () => { indexReads += 1; return hanging(); },
        set: () => hanging(),
        setIfAbsent: () => hanging(),
        compareAndSet: () => hanging(),
        delete: () => hanging()
      };
      const index = createStoreBackedAuthFnCredentialPlacementIndex(store);
      const harness = await harnessWithCache('cold', { formatError, resolveIdentity: createAuthFnBearerIdentityResolver({ index }) });
      const cancel = vi.fn(() => new Promise<void>(() => undefined));
      const body = new ReadableStream<Uint8Array>({ pull() { return new Promise<void>(() => undefined); }, cancel });
      const controller = new AbortController();
      if (kind === 'deadline') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      let settled: Response | undefined;
      void send(harness, 'test-bearer-ada', { body, signal: controller.signal }).then((response) => { settled = response; });
      for (let turn = 0; turn < 50 && indexReads < 1; turn += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(indexReads).toBe(1);
      if (kind === 'aborted') {
        controller.abort();
      } else {
        await vi.advanceTimersByTimeAsync(4_000);
        expect(settled).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1_000);
      }
      for (let turn = 0; turn < 10 && !settled; turn += 1) await new Promise((resolve) => setImmediate(resolve));
      expect(settled?.status).toBe(kind === 'aborted' ? 408 : 503);
      if (kind === 'deadline') {
        await expect(settled!.json()).resolves.toEqual({ error: 'resource_error', code: 'AUTHFN_PLACEMENT_DIRECTORY_UNAVAILABLE' });
      }
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(harness.directoryReads).toEqual([]);
      expect(harness.dispatched).toEqual([]);
    }
  );

  it.each(['aborted', 'deadline'] as const)(
    'bounds the pre-execution retry directory read of a resource request when the directory hangs (%s)',
    async (kind) => {
      const harness = await harnessWithCache('warm', { formatError });
      // Ada moves behind the warm cache, so her home cell refuses the cached placement.
      const moved = await harness.directory.compareAndSet({
        identityKey: 'person:ada',
        expectedEpoch: 1,
        expectedState: 'active',
        placement: placement('person:ada', 'eu-west-1', 2)
      });
      expect(moved.updated).toBe(true);
      harness.faults.hangDirectoryReads = true;
      const reads = harness.directoryReads.length;
      const controller = new AbortController();
      if (kind === 'deadline') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      let settled: Response | undefined;
      void send(harness, 'test-bearer-ada', { signal: controller.signal }).then((response) => { settled = response; });
      for (let turn = 0; turn < 50 && harness.directoryReads.length <= reads; turn += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      // The retry's read started after the cell's pre-execution mismatch.
      expect(harness.directoryReads.length).toBe(reads + 1);
      expect(harness.dispatched).toEqual(['us-east-1', 'us-east-1']);
      if (kind === 'aborted') {
        controller.abort();
      } else {
        await vi.advanceTimersByTimeAsync(4_000);
        expect(settled).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1_000);
      }
      for (let turn = 0; turn < 10 && !settled; turn += 1) await new Promise((resolve) => setImmediate(resolve));
      expect(settled?.status).toBe(kind === 'aborted' ? 408 : 503);
      if (kind === 'deadline') {
        await expect(settled!.json()).resolves.toEqual({ error: 'resource_error', code: 'AUTHFN_PLACEMENT_DIRECTORY_UNAVAILABLE' });
      }
      // No second dispatch, and the request never executed anywhere after the move.
      expect(harness.dispatched).toEqual(['us-east-1', 'us-east-1']);
      expect(harness.executed).toEqual(['us-east-1']);
    }
  );
});
