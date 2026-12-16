import { createHash, createHmac, scryptSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRouter, type Router } from '@superfunctions/http';
import { authFnPasswordPlugin } from '@authfn/password';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import {
  createAuthFnCanonicalGateway,
  createAuthFnCellPlacementMiddleware,
  createInMemoryAuthFnPlacementDirectory,
  createInMemoryAuthFnRoutingReplayStore,
  type AuthFnRoutingRequestBinding
} from '../core/gateway-routing.js';
import { AuthFnConfigError } from '../core/errors.js';
import {
  AUTHFN_PASSWORD_MAX_BYTES,
  createPasswordCredential,
  getPasswordCredentialByUserId
} from '../core/passwords.js';
import { createUser } from '../core/users.js';
import { AUTHFN_MAX_BODY_BYTES } from '../http/body-limit.js';
import type { AuthFnIdentityPlacementDirectoryAdapter, AuthFnRoutingKeyring } from '../plugin-types.js';
import type { AuthFnRuntimeConfig } from '../types.js';
import { createTestServer } from './test-server.js';

/** Synthetic vectors and gateway payloads shared with the Python package's tests. */
interface BindingFixture {
  keyring: { keyId: string; secret: string };
  cell: { regionId: string; audience: string; identityKey: string; epoch: number };
  requestTargets: Array<{ url: string; requestTarget: string; pythonRequestTarget?: string }>;
  bindingVectors: Array<{
    name: string;
    nonce: string;
    method: string;
    pathAndQuery: string;
    body: string;
    requestMac: string;
  }>;
  assertions: Array<{
    origin: 'typescript' | 'python';
    binding: AuthFnRoutingRequestBinding;
    issuedAt: number;
    request: { method: string; url: string; requestId: string; body: string };
    /** The URL the gateway forwarded to the cell. */
    forwardedUrl: string;
    payload: string;
  }>;
}

const fixture = JSON.parse(readFileSync(
  new URL('./fixtures/gateway-request-binding.json', import.meta.url),
  'utf8'
)) as BindingFixture;
const AUTHORITY = 'https://account.example.com';
const keyring: AuthFnRoutingKeyring = { active: fixture.keyring };
const PASSWORD = 'test-password';
const RESET_TOKEN = 'test-reset-token';
const PASSWORD_BODY = JSON.stringify({ email: 'ada@example.com', password: PASSWORD });

afterEach(() => {
  vi.useRealTimers();
});

describe('AuthFn gateway request binding', () => {
  it('binds the path and query a WHATWG URL parser serializes, as the shared request targets record', () => {
    const keyedTarget = (url: string) => {
      const parsed = new URL(url);
      return `${parsed.pathname}${parsed.search}`;
    };
    for (const { url, requestTarget, pythonRequestTarget } of fixture.requestTargets) {
      // Runtimes differ on encoding ^ in a raw path that also holds non-ASCII characters; either
      // form is accepted for raw input, and the forwarded forms below must bind unchanged.
      expect([requestTarget, pythonRequestTarget ?? requestTarget], url).toContain(keyedTarget(url));
      // Forwarding either gateway's bound form changes nothing, so a cell binds what the gateway bound.
      for (const forwarded of [requestTarget, pythonRequestTarget ?? requestTarget]) {
        expect(keyedTarget(`${AUTHORITY}${forwarded}`), url).toBe(forwarded);
      }
    }
  });

  it('verifies the shared binding vectors and gives every nonce a distinct binding', async () => {
    for (const vector of fixture.bindingVectors) {
      const issuedAt = Math.floor(Date.now() / 1000);
      const token = sign({
        ...requestPayload(`req_vector_${vector.nonce}`, issuedAt),
        method: vector.method,
        nonce: vector.nonce,
        bindingVersion: 2,
        requestMac: vector.requestMac
      });
      const { cell, effects } = createCell();
      const send = (pathAndQuery: string, body: string) => cell.handle(new Request(`${AUTHORITY}${pathAndQuery}`, {
        method: vector.method,
        headers: { 'x-request-id': `req_vector_${vector.nonce}`, 'x-authfn-routing-assertion': token },
        body: vector.method === 'GET' ? undefined : body
      }));

      if (vector.method !== 'GET') {
        expect((await send(vector.pathAndQuery, `${vector.body} `)).status, vector.name).toBe(401);
      }
      expect((await send(`${vector.pathAndQuery}${vector.pathAndQuery.includes('?') ? '&' : '?'}x=1`, vector.body)).status)
        .toBe(401);
      expect(effects).toEqual([]);
      expect((await send(vector.pathAndQuery, vector.body)).status, vector.name).toBe(200);
      expect(effects).toEqual([vector.pathAndQuery.split('?')[0]]);
    }
    const macs = fixture.bindingVectors.map((vector) => vector.requestMac);
    expect(new Set(macs).size).toBe(macs.length);
  });

  it.each(fixture.assertions.map((entry) => [entry.origin, entry.binding, entry] as const))(
    'verifies a %s gateway %s assertion in a TypeScript cell and rejects a changed request',
    async (_origin, binding, entry) => {
      vi.useFakeTimers({ toFake: ['Date'], now: entry.issuedAt * 1000 });
      const token = signEncoded(entry.payload);
      const send = (
        cell: Router,
        change: { url?: string; method?: string; body?: string; requestId?: string } = {}
      ) => cell.handle(new Request(change.url ?? entry.forwardedUrl, {
        method: change.method ?? entry.request.method,
        headers: {
          'content-type': 'application/json',
          'x-request-id': change.requestId ?? entry.request.requestId,
          'x-authfn-routing-assertion': token
        },
        body: change.body ?? entry.request.body
      }));

      const changed = createCell();
      const rejected = [
        await send(changed.cell, { body: entry.request.body.replace(PASSWORD, 'test-other-password') }),
        await send(changed.cell, { url: `${entry.forwardedUrl}&changed=1` }),
        await send(changed.cell, { method: 'PUT' }),
        await send(changed.cell, { requestId: 'req_fixture_changed' }),
        await send(createCell({ regionId: 'eu-west-1' }).cell)
      ];
      expect(rejected.map((response) => response.status)).toEqual([401, 401, 401, 401, 401]);
      expect(changed.effects).toEqual([]);

      const refusing = createCell({ acceptLegacyRequestBinding: false });
      expect((await send(refusing.cell)).status).toBe(binding === 'keyed' ? 200 : 401);
      expect(refusing.effects).toHaveLength(binding === 'keyed' ? 1 : 0);

      const accepting = createCell();
      expect((await send(accepting.cell)).status).toBe(200);
      expect(accepting.effects).toEqual([new URL(entry.forwardedUrl).pathname]);
    }
  );

  it('emits the same payload shape as the shared fixture for each binding', async () => {
    for (const binding of ['keyed', 'legacy'] as const) {
      const { payload } = await routeThroughGateway({ binding });
      const expected = fixture.assertions.find((entry) => entry.origin === 'typescript' && entry.binding === binding)!;
      expect(Object.keys(payload)).toEqual(Object.keys(JSON.parse(expected.payload) as object));
    }
  });

  it('keeps password material out of the keyed assertion, gateway events, cell events, and errors', async () => {
    const url = `${AUTHORITY}/auth/password/reset/confirm?token=${RESET_TOKEN}`;
    const routed = await routeThroughGateway({ binding: 'keyed', url });
    expect(routed.response.status).toBe(200);
    const header = routed.assertion;
    const decoded = Buffer.from(header.split('.')[0]!, 'base64url').toString('utf8');
    // The unkeyed body digest a v1 assertion would carry for PASSWORD_BODY. The legacy gateway
    // computes it below, which keeps this precomputed value tied to the fixture body.
    const legacyDigest = 'L6iEnpY8jVz0wj8QXCkp8uzffUEPCw4Kg65RIJQx51U';
    const legacy = await routeThroughGateway({ binding: 'legacy', url });
    expect(legacy.payload.bodySha256).toBe(legacyDigest);
    for (const material of [PASSWORD, RESET_TOKEN, 'password/reset', legacyDigest]) {
      expect(decoded).not.toContain(material);
    }
    expect(routed.payload).not.toHaveProperty('path');
    expect(routed.payload).not.toHaveProperty('bodySha256');
    expect(routed.payload).toMatchObject({ bindingVersion: 2, method: 'POST' });

    // A changed body is refused without echoing either body or the binding.
    const cellEvents: unknown[] = [];
    const { cell, effects } = createCell({ events: cellEvents });
    const refused = await cell.handle(new Request(url, {
      method: 'POST',
      headers: { 'x-request-id': routed.requestId, 'x-authfn-routing-assertion': header },
      body: PASSWORD_BODY.replace(PASSWORD, 'test-changed-password')
    }));
    expect(refused.status).toBe(401);
    expect(effects).toEqual([]);
    const observed = JSON.stringify([
      routed.gatewayEvents,
      routed.cellEvents,
      cellEvents,
      await refused.json(),
      [...refused.headers]
    ]);
    for (const material of [PASSWORD, 'test-changed-password', RESET_TOKEN, legacyDigest, String(routed.payload.requestMac)]) {
      expect(observed).not.toContain(material);
    }
    expect(routed.gatewayEvents).toContainEqual(expect.objectContaining({
      type: 'authfn.routing.forwarded',
      metadata: expect.objectContaining({ requestBinding: 'keyed' })
    }));
    expect(routed.cellEvents).toContainEqual(expect.objectContaining({
      type: 'authfn.routing.placement_lookup',
      outcome: 'validated',
      metadata: expect.objectContaining({ requestBinding: 'keyed' })
    }));
  });

  it('verifies an existing over-limit password routed with a keyed binding and leaves its hash intact', async () => {
    const database = memoryAdapter({ debug: false });
    const server = createTestServer({
      database,
      namespace: 'authfn',
      plugins: [authFnPasswordPlugin({ allowLegacyLongPasswords: true })]
    });
    const email = 'legacy@example.com';
    const user = await createUser({ database, namespace: 'authfn' }, { primaryEmail: email });
    const framing = Buffer.byteLength(JSON.stringify({ email, password: '' }));
    // The largest password one request body can carry, far over the normal byte limit.
    const password = 'a'.repeat(AUTHFN_MAX_BODY_BYTES - framing);
    expect(password.length).toBeGreaterThan(AUTHFN_PASSWORD_MAX_BYTES);
    const salt = Buffer.from('test-salt-legacy').toString('base64url');
    const legacyHash = `scrypt$16384$8$1$${salt}$${scryptSync(password, salt, 64).toString('base64url')}`;
    await createPasswordCredential({ database, namespace: 'authfn' }, { userId: user.id, passwordHash: legacyHash });
    const route = (body: string) => routeThroughGateway({
      binding: 'keyed',
      body,
      cellHandler: (request) => server.router.handle(request)
    });

    const wrong = await route(JSON.stringify({ email, password: `${password.slice(1)}b` }));
    expect(wrong.response.status).toBe(401);
    const routed = await route(JSON.stringify({ email, password }));
    expect(routed.response.status).toBe(200);
    expect(routed.effects).toEqual(['/auth/sign-in/password']);
    expect(routed.payload).toMatchObject({ bindingVersion: 2 });
    expect(routed.payload).not.toHaveProperty('bodySha256');
    await expect(getPasswordCredentialByUserId({ database, namespace: 'authfn' }, user.id))
      .resolves.toMatchObject({ passwordHash: legacyHash });

    const oversized = await route(JSON.stringify({ email, password: `${password}a` }));
    expect(oversized.response.status).toBe(413);
    expect(oversized.effects).toEqual([]);
  });

  it('keeps every stage of the rollout and its rollback safe', async () => {
    const stage = async (binding: AuthFnRoutingRequestBinding, acceptLegacyRequestBinding: boolean) => {
      const routed = await routeThroughGateway({ binding, acceptLegacyRequestBinding });
      return {
        status: routed.response.status,
        code: routed.response.status === 200 ? undefined : (await routed.response.json() as { error: { code: string } }).error.code,
        effects: routed.effects,
        // A cell from before the keyed binding requires the clear path and body digest.
        preChangeCellAccepts: typeof routed.payload.path === 'string' && typeof routed.payload.bodySha256 === 'string'
      };
    };
    const executed = { status: 200, code: undefined, effects: ['/auth/sign-in/password'] };
    const refused = { status: 401, code: 'AUTHFN_ROUTING_ASSERTION_INVALID', effects: [] };

    // 1. Upgrade cells first: they accept both bindings, so gateways not yet upgraded keep working.
    expect(await stage('legacy', true)).toEqual({ ...executed, preChangeCellAccepts: true });
    // 2. Switch gateways to the keyed binding. A cell not yet upgraded refuses it before any
    //    handler runs, so a gateway upgraded too early fails closed rather than executing.
    expect(await stage('keyed', true)).toEqual({ ...executed, preChangeCellAccepts: false });
    // 3. Retire the legacy binding in cells.
    expect(await stage('keyed', false)).toEqual({ ...executed, preChangeCellAccepts: false });
    // A gateway rolled back while cells refuse the legacy binding is refused before execution.
    expect(await stage('legacy', false)).toEqual({ ...refused, preChangeCellAccepts: true });
    // Rollback re-enables the legacy binding in cells before any gateway goes back to it.
    expect(await stage('legacy', true)).toEqual({ ...executed, preChangeCellAccepts: true });
  });

  it('verifies a keyed binding made with a previous key during rotation', async () => {
    const previous = { keyId: 'routing-binding-previous', secret: 'test-previous-routing-secret-with-entropy' };
    const routed = await routeThroughGateway({
      binding: 'keyed',
      gatewayKeyring: { active: previous },
      cellKeyring: { active: fixture.keyring, previous: [previous] }
    });
    expect(routed.response.status).toBe(200);
    expect(routed.effects).toEqual(['/auth/sign-in/password']);
  });

  it('rejects assertions that mix, alter, or forge a binding', async () => {
    const issuedAt = Math.floor(Date.now() / 1000);
    const vector = fixture.bindingVectors[0]!;
    const keyed = {
      ...requestPayload(`req_vector_${vector.nonce}`, issuedAt),
      nonce: vector.nonce,
      bindingVersion: 2,
      requestMac: vector.requestMac
    };
    const legacy = {
      ...requestPayload(`req_vector_${vector.nonce}`, issuedAt),
      nonce: vector.nonce,
      path: vector.pathAndQuery,
      bodySha256: createHash('sha256').update(vector.body).digest('base64url')
    };
    const otherKey = 'test-unrelated-routing-secret-with-entropy';
    const forged = createHmac('sha256', createHmac('sha256', otherKey).update('authfn-routing-request-binding-v2').digest())
      .update('forged')
      .digest('base64url');
    const cases: Record<string, Record<string, unknown>> = {
      'keyed with a clear path': { ...keyed, path: vector.pathAndQuery },
      'keyed with a body digest': { ...keyed, bodySha256: legacy.bodySha256 },
      'unknown binding version': { ...keyed, bindingVersion: 3 },
      'binding version as a string': { ...keyed, bindingVersion: '2' },
      'missing request MAC': { ...keyed, requestMac: undefined },
      'request MAC from another key': { ...keyed, requestMac: forged },
      'request MAC of another nonce': { ...keyed, requestMac: fixture.bindingVectors[3]!.requestMac },
      'legacy with a request MAC': { ...legacy, requestMac: vector.requestMac }
    };
    for (const [name, payload] of Object.entries(cases)) {
      const { cell, effects } = createCell();
      const response = await cell.handle(new Request(`${AUTHORITY}${vector.pathAndQuery}`, {
        method: 'POST',
        headers: { 'x-request-id': `req_vector_${vector.nonce}`, 'x-authfn-routing-assertion': sign(payload) },
        body: vector.body
      }));
      expect(response.status, name).toBe(401);
      expect(effects, name).toEqual([]);
    }
    // The unchanged assertions are accepted, so each refusal above comes from its change.
    for (const payload of [keyed, legacy]) {
      const { cell, effects } = createCell();
      const response = await cell.handle(new Request(`${AUTHORITY}${vector.pathAndQuery}`, {
        method: 'POST',
        headers: { 'x-request-id': `req_vector_${vector.nonce}`, 'x-authfn-routing-assertion': sign(payload) },
        body: vector.body
      }));
      expect(response.status).toBe(200);
      expect(effects).toEqual(['/auth/sign-in/password']);
    }
  });

  it('checks the keyed binding with the key that verified the signature when the keyring changes', async () => {
    const previous = { keyId: 'routing-binding-previous', secret: 'test-previous-routing-secret-with-entropy' };
    const routed = await routeThroughGateway({ binding: 'keyed', gatewayKeyring: { active: previous } });
    expect(routed.response.status).toBe(401);
    const cellKeyring: AuthFnRoutingKeyring = { active: fixture.keyring, previous: [previous] };
    const { cell, effects } = createCell({ keyring: cellKeyring });
    const body = new TextEncoder().encode(PASSWORD_BODY);
    // The previous key is retired while the cell reads the body, after the signature check.
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        cellKeyring.previous = [];
        controller.enqueue(body);
        controller.close();
      }
    });
    const response = await cell.handle(new Request(`${AUTHORITY}/auth/sign-in/password`, {
      method: 'POST',
      headers: { 'x-request-id': routed.requestId, 'x-authfn-routing-assertion': routed.assertion },
      body: stream,
      duplex: 'half'
    } as RequestInit));
    expect(response.status).toBe(200);
    expect(effects).toEqual(['/auth/sign-in/password']);
  });

  it('refuses a keyed assertion for a path the router matches differently', async () => {
    for (const [signed, received] of [
      ['/auth/a^b', '/auth/a%5Eb'],
      ['/auth/a%5Eb', '/auth/a^b']
    ]) {
      const routed = await routeThroughGateway({ binding: 'keyed', url: `${AUTHORITY}${signed}` });
      const send = async (path: string) => {
        const { cell, effects } = createCell();
        const response = await cell.handle(new Request(`${AUTHORITY}${path}`, {
          method: 'POST',
          headers: { 'x-request-id': routed.requestId, 'x-authfn-routing-assertion': routed.assertion },
          body: PASSWORD_BODY
        }));
        return { status: response.status, effects };
      };
      expect(await send(received), received).toEqual({ status: 401, effects: [] });
      expect(await send(signed), signed).toEqual({ status: 200, effects: [new URL(`${AUTHORITY}${signed}`).pathname] });
    }
  });

  it('rejects an unknown binding selection and a non-boolean legacy setting', () => {
    expect(() => createAuthFnCanonicalGateway<string>({
      publicAuthority: AUTHORITY,
      placementDirectory: createInMemoryAuthFnPlacementDirectory(),
      keyring,
      requestBinding: 'clear' as AuthFnRoutingRequestBinding,
      resolveIdentity: () => null,
      selectInitialRegion: () => 'us-east-1',
      resolveCell: () => null,
      dispatch: async () => new Response()
    })).toThrow(AuthFnConfigError);
    expect(() => createCell({ acceptLegacyRequestBinding: 'false' as unknown as boolean })).toThrow(AuthFnConfigError);
    expect(() => createCell({ acceptLegacyRequestBinding: null as unknown as boolean })).toThrow(AuthFnConfigError);
  });
});

function requestPayload(requestId: string, issuedAt: number) {
  return {
    kind: 'request',
    keyId: fixture.keyring.keyId,
    identityKey: fixture.cell.identityKey,
    regionId: fixture.cell.regionId,
    epoch: fixture.cell.epoch,
    requestId,
    method: 'POST',
    audience: fixture.cell.audience,
    issuedAt,
    expiresAt: issuedAt + 20
  };
}

function sign(payload: Record<string, unknown>): string {
  return signEncoded(JSON.stringify(payload));
}

function signEncoded(json: string, secret: string = fixture.keyring.secret): string {
  const encoded = Buffer.from(json).toString('base64url');
  return `${encoded}.${createHmac('sha256', secret).update(encoded).digest('base64url')}`;
}

function placementDirectory(): AuthFnIdentityPlacementDirectoryAdapter {
  return createInMemoryAuthFnPlacementDirectory([{
    identityKey: fixture.cell.identityKey,
    regionId: fixture.cell.regionId,
    epoch: fixture.cell.epoch,
    state: 'active',
    updatedAt: '2026-12-01T00:00:00.000Z'
  }]);
}

function createCell(options: {
  regionId?: string;
  acceptLegacyRequestBinding?: boolean;
  keyring?: AuthFnRoutingKeyring;
  events?: unknown[];
  directory?: AuthFnIdentityPlacementDirectoryAdapter;
  handler?: (request: Request) => Response | Promise<Response>;
} = {}): { cell: Router; effects: string[] } {
  const regionId = options.regionId ?? fixture.cell.regionId;
  const effects: string[] = [];
  const events = options.events;
  const middleware = createAuthFnCellPlacementMiddleware(
    {
      basePath: '/auth',
      observability: events
        ? { events: { emit: (event: unknown) => { events.push(event); } } } as unknown as AuthFnRuntimeConfig['observability']
        : undefined
    },
    {
      routing: {
        mode: 'gateway',
        publicAuthority: AUTHORITY,
        placementDirectory: options.directory ?? placementDirectory(),
        identityKeyForIdentifier: (identifier) => identifier,
        identityKeyForUserId: (userId) => userId,
        cell: {
          regionId,
          audience: `cell:${regionId}`,
          keyring: options.keyring ?? keyring,
          replayStore: createInMemoryAuthFnRoutingReplayStore(),
          ...(options.acceptLegacyRequestBinding === undefined
            ? {}
            : { acceptLegacyRequestBinding: options.acceptLegacyRequestBinding })
        }
      }
    }
  );
  if (!middleware) throw new Error('cell middleware missing');
  const handler = (request: Request) => {
    effects.push(new URL(request.url).pathname);
    return options.handler ? options.handler(request) : Response.json({ ok: true });
  };
  return {
    cell: createRouter({
      basePath: '/auth',
      middleware: [middleware],
      routes: [
        { method: 'POST', path: '/sign-in/password', handler },
        { method: 'POST', path: '/sign-in/password;v=1', handler },
        { method: 'PUT', path: '/sign-in/password;v=1', handler },
        { method: 'POST', path: '/a^b', handler },
        { method: 'POST', path: '/a%5Eb', handler },
        { method: 'PUT', path: '/sign-in/password', handler },
        { method: 'POST', path: '/password/reset/confirm', handler },
        { method: 'GET', path: '/password/reset', handler },
        { method: 'POST', path: '/sign-out', handler }
      ]
    }),
    effects
  };
}

async function routeThroughGateway(options: {
  binding: AuthFnRoutingRequestBinding;
  acceptLegacyRequestBinding?: boolean;
  url?: string;
  gatewayKeyring?: AuthFnRoutingKeyring;
  cellKeyring?: AuthFnRoutingKeyring;
  body?: string;
  cellHandler?: (request: Request) => Response | Promise<Response>;
}) {
  const directory = placementDirectory();
  const cellEvents: unknown[] = [];
  const { cell, effects } = createCell({
    acceptLegacyRequestBinding: options.acceptLegacyRequestBinding,
    keyring: options.cellKeyring,
    events: cellEvents,
    directory,
    handler: options.cellHandler
  });
  const gatewayEvents: unknown[] = [];
  let assertion = '';
  const requestId = 'req_binding_route';
  const gateway = createAuthFnCanonicalGateway<Router>({
    publicAuthority: AUTHORITY,
    placementDirectory: directory,
    keyring: options.gatewayKeyring ?? keyring,
    requestBinding: options.binding,
    resolveIdentity: () => ({ identityKey: fixture.cell.identityKey }),
    selectInitialRegion: () => fixture.cell.regionId,
    resolveCell: (regionId) => ({ regionId, audience: `cell:${regionId}`, target: cell }),
    dispatch: (target, request) => {
      assertion = request.headers.get('x-authfn-routing-assertion') ?? '';
      return target.handle(request);
    },
    onEvent: (event) => { gatewayEvents.push(event); }
  });
  const response = await gateway.handle(new Request(options.url ?? `${AUTHORITY}/auth/sign-in/password`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-request-id': requestId },
    body: options.body ?? PASSWORD_BODY
  }));
  const payload = assertion === '' ? {} : JSON.parse(Buffer.from(assertion.split('.')[0]!, 'base64url').toString('utf8')) as Record<string, unknown>;
  return { response, payload, assertion, requestId, effects, gatewayEvents, cellEvents };
}
