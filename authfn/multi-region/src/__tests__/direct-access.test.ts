import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { AuthFnConfigError } from 'authfn';
import {
  createAuthFnCanonicalGateway,
  createAuthFnCellPlacementMiddleware,
  createAuthFnVerifiedCallerReader,
  createInMemoryAuthFnPlacementDirectory,
  createInMemoryAuthFnRoutingReplayStore,
  type AuthFnGatewayVerifiedCaller,
  type AuthFnRoutingCellConfig
} from '../index.js';

const AUTHORITY = 'https://account.example.com';
const REGION = 'us-east-1';
const ASSERTION = 'x-authfn-routing-assertion';
const IDENTITY = 'x-authfn-caller-identity';
const KEY_ID = 'x-authfn-caller-key-id';
const SCOPES = 'x-authfn-caller-scopes';
const SECRET = 'test-routing-secret-with-enough-entropy';
const keyring = { active: { keyId: 'routing-test', secret: SECRET } };
const directory = createInMemoryAuthFnPlacementDirectory([
  { identityKey: 'person:ada', regionId: REGION, epoch: 1, state: 'active', updatedAt: '2026-12-26T00:00:00.000Z' }
]);

function callerWith(session: Partial<AuthFnGatewayVerifiedCaller['session']> = {}): AuthFnGatewayVerifiedCaller {
  return {
    identityKey: 'person:ada',
    session: {
      actorId: 'user_ada',
      credential: { type: 'api-key', id: 'key_ada' },
      scopes: ['notes:read', 'notes:write'],
      ...session
    }
  };
}

const CALLER = callerWith();

interface SendOptions {
  caller?: AuthFnGatewayVerifiedCaller;
  trusted?: boolean;
  requestBinding?: 'keyed' | 'legacy';
  now?: () => Date;
  path?: string;
}

/** The request the real gateway dispatches to the backend. */
async function gatewayRequest(options: SendOptions = {}): Promise<Request> {
  let dispatched: Request | undefined;
  const gateway = createAuthFnCanonicalGateway<string>({
    publicAuthority: AUTHORITY,
    placementDirectory: directory,
    keyring,
    now: options.now,
    requestBinding: options.requestBinding,
    resolveIdentity: () => ({ identityKey: 'person:ada', verifiedCaller: options.caller }),
    selectInitialRegion: () => REGION,
    resolveCell: (regionId) => ({ regionId, audience: `cell:${regionId}`, target: regionId }),
    dispatch: async (_target, request) => {
      dispatched = request;
      return new Response('ok');
    },
    callerIdentity: { regions: [{ regionId: REGION }], trustedRegionIds: options.trusted === false ? [] : [REGION] }
  });
  const response = await gateway.handle(new Request(`${AUTHORITY}${options.path ?? '/auth/session?view=full'}`, {
    method: 'POST',
    headers: { [IDENTITY]: 'user_forged' },
    body: 'test-body'
  }));
  expect(response.status).toBe(200);
  return dispatched!;
}

function cellConfig(overrides: Partial<AuthFnRoutingCellConfig> = {}): AuthFnRoutingCellConfig {
  return {
    regionId: REGION,
    audience: `cell:${REGION}`,
    keyring,
    replayStore: createInMemoryAuthFnRoutingReplayStore(),
    ...overrides
  };
}

function withHeaders(request: Request, change: (headers: Headers) => void): Request {
  const headers = new Headers(request.headers);
  change(headers);
  return new Request(request.clone(), { headers });
}

/** Signs the request's own assertion again after `change`, as a gateway with the routing key could. */
function resigned(request: Request, change: (payload: Record<string, unknown>) => void): Request {
  const [encoded] = request.headers.get(ASSERTION)!.split('.');
  const payload = JSON.parse(Buffer.from(encoded!, 'base64url').toString('utf8')) as Record<string, unknown>;
  change(payload);
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = createHmac('sha256', SECRET).update(body).digest('base64url');
  return withHeaders(request, (headers) => headers.set(ASSERTION, `${body}.${signature}`));
}

/** A cell whose handler returns what `read` finds behind the real cell middleware. */
function createMiddlewareCell(overrides: Partial<AuthFnRoutingCellConfig> = {}) {
  const cell = cellConfig(overrides);
  const readWithCell = createAuthFnVerifiedCallerReader(cell);
  const middleware = createAuthFnCellPlacementMiddleware({ basePath: '/auth' }, {
    routing: {
      mode: 'gateway',
      publicAuthority: AUTHORITY,
      placementDirectory: directory,
      identityKeyForIdentifier: (identifier) => identifier,
      identityKeyForUserId: (userId) => userId,
      cell
    }
  }, { unsignedGlobalRoutes: 'none' })!;
  const handle = async (request: Request, read = readWithCell) =>
    (await middleware(request, {} as never, async () => Response.json(await read(request)))).json();
  return { handle, readWithCell };
}

const refused = (reason: string) => ({ status: 'refused', reason });

describe('AuthFn direct backend access', () => {
  it.each([
    ['an API key with scopes', CALLER],
    ['a session without a key or scopes', callerWith({ credential: undefined, scopes: [] })],
    ['IDs that need encoding', callerWith({
      actorId: ' Ada Łovelace, 100%/a?b=c\n😀 ',
      credential: { type: 'api-key', id: 'key,1 %41' },
      scopes: ['notes:read', 'notes:read', 'a,b%20c']
    })]
  ])('reads exactly the caller the resolver verified for %s', async (_label, caller) => {
    for (const requestBinding of ['keyed', 'legacy'] as const) {
      const request = await gatewayRequest({ caller, requestBinding });

      expect(await createAuthFnVerifiedCallerReader(cellConfig())(request)).toEqual({ status: 'verified', caller });
      expect(await request.text()).toBe('test-body');
    }
  });

  it.each([
    ['the resolver verified nobody', {}],
    ['the region is not trusted', { caller: CALLER, trusted: false }]
  ])('reads no caller when %s', async (_label, options) => {
    expect(await createAuthFnVerifiedCallerReader(cellConfig())(await gatewayRequest(options))).toEqual({ status: 'none' });
  });

  it.each<[string, (headers: Headers) => void, string]>([
    ['no assertion', (headers) => headers.delete(ASSERTION), 'assertion-missing'],
    ['no assertion and no caller', (headers) => {
      for (const name of [ASSERTION, IDENTITY, KEY_ID, SCOPES]) headers.delete(name);
    }, 'assertion-missing'],
    ['an assertion that is not one', (headers) => headers.set(ASSERTION, 'bnVsbA.test-signature'), 'assertion-invalid'],
    ['a changed signature', (headers) => headers.set(ASSERTION, `${headers.get(ASSERTION)!.split('.')[0]}.AAAA`), 'assertion-invalid'],
    ['another request ID', (headers) => headers.set('x-request-id', 'req_other'), 'assertion-invalid'],
    ['a changed identity', (headers) => headers.set(IDENTITY, 'user_grace'), 'caller-mismatch'],
    ['a changed key ID', (headers) => headers.set(KEY_ID, 'key_grace'), 'caller-mismatch'],
    ['an added scope', (headers) => headers.append(SCOPES, 'notes:admin'), 'caller-mismatch'],
    ['another spelling of the same identity', (headers) => headers.set(IDENTITY, 'user%5Fada'), 'caller-mismatch'],
    ['a removed identity', (headers) => headers.delete(IDENTITY), 'caller-mismatch'],
    ['a removed key ID', (headers) => headers.delete(KEY_ID), 'caller-mismatch'],
    ['removed scopes', (headers) => headers.delete(SCOPES), 'caller-mismatch'],
    ['every caller header removed', (headers) => {
      for (const name of [IDENTITY, KEY_ID, SCOPES]) headers.delete(name);
    }, 'caller-mismatch'],
    ['an unknown caller header', (headers) => headers.set('x-authfn-caller-role', 'admin'), 'caller-mismatch'],
    ['an underscored caller header', (headers) => headers.set('x_authfn_caller_identity', 'user_grace'), 'caller-mismatch']
  ])('refuses %s without using up the genuine request', async (_label, change, reason) => {
    const genuine = await gatewayRequest({ caller: CALLER });
    const read = createAuthFnVerifiedCallerReader(cellConfig());

    expect(await read(withHeaders(genuine, change))).toEqual(refused(reason));
    expect(await read(genuine)).toEqual({ status: 'verified', caller: CALLER });
  });

  it('refuses a key ID added to a caller that has none', async () => {
    const genuine = await gatewayRequest({ caller: callerWith({ credential: undefined }) });

    expect(await createAuthFnVerifiedCallerReader(cellConfig())(
      withHeaders(genuine, (headers) => headers.set(KEY_ID, 'key_ada'))
    )).toEqual(refused('caller-mismatch'));
  });

  it('refuses caller headers on a gateway request that carries no caller', async () => {
    const genuine = await gatewayRequest();

    expect(await createAuthFnVerifiedCallerReader(cellConfig())(
      withHeaders(genuine, (headers) => headers.set(IDENTITY, 'user_ada'))
    )).toEqual(refused('caller-mismatch'));
  });

  it('refuses a stale and a replayed assertion', async () => {
    const read = createAuthFnVerifiedCallerReader(cellConfig());
    const stale = await gatewayRequest({ caller: CALLER, now: () => new Date(Date.now() - 60_000) });
    expect(await read(stale)).toEqual(refused('assertion-invalid'));

    const genuine = await gatewayRequest({ caller: CALLER });
    const replay = genuine.clone();
    expect(await read(genuine)).toEqual({ status: 'verified', caller: CALLER });
    expect(await read(replay)).toEqual(refused('assertion-invalid'));
  });

  it('refuses the assertion of another request, caller, or cell', async () => {
    const read = createAuthFnVerifiedCallerReader(cellConfig());
    const first = await gatewayRequest({ caller: CALLER });
    const other = await gatewayRequest({ caller: callerWith({ actorId: 'user_grace' }), path: '/auth/account' });
    const borrow = (keepRequestId: boolean) => withHeaders(other, (headers) => {
      headers.set(ASSERTION, first.headers.get(ASSERTION)!);
      if (!keepRequestId) headers.set('x-request-id', first.headers.get('x-request-id')!);
    });

    expect(await read(borrow(true))).toEqual(refused('assertion-invalid'));
    expect(await read(borrow(false))).toEqual(refused('assertion-invalid'));
    const sameTarget = await gatewayRequest({ caller: callerWith({ actorId: 'user_grace' }) });
    expect(await read(withHeaders(first, (headers) => headers.set(IDENTITY, sameTarget.headers.get(IDENTITY)!))))
      .toEqual(refused('caller-mismatch'));
    for (const overrides of [
      { audience: 'cell:eu-west-1' },
      { regionId: 'eu-west-1' },
      { keyring: { active: { keyId: 'routing-other', secret: SECRET } } }
    ]) {
      expect(await createAuthFnVerifiedCallerReader(cellConfig(overrides))(first.clone()))
        .toEqual(refused('assertion-invalid'));
    }
    expect(await read(first)).toEqual({ status: 'verified', caller: CALLER });
  });

  it('refuses caller headers from a gateway that does not sign them yet', async () => {
    const earlier = resigned(await gatewayRequest({ caller: CALLER }), (payload) => {
      expect(payload.callerSha256).toEqual(expect.any(String));
      delete payload.callerSha256;
    });
    const read = createAuthFnVerifiedCallerReader(cellConfig());

    expect(await read(earlier)).toEqual(refused('caller-mismatch'));
    expect(await read(resigned(earlier, (payload) => { payload.callerSha256 = null; })))
      .toEqual(refused('assertion-invalid'));
  });

  it('refuses the caller when the check cannot finish', async () => {
    const failing = { claim: async () => { throw new Error('test replay store outage'); } };
    const read = createAuthFnVerifiedCallerReader(cellConfig({ replayStore: failing }));
    expect(await read(await gatewayRequest({ caller: CALLER }))).toEqual(refused('unavailable'));

    const consumed = await gatewayRequest({ caller: CALLER });
    await consumed.text();
    expect(await createAuthFnVerifiedCallerReader(cellConfig())(consumed)).toEqual(refused('unavailable'));
  });

  it('refuses a body over the limit without using up the assertion', async () => {
    const cell = cellConfig();
    const genuine = await gatewayRequest({ caller: CALLER });
    const size = 'test-body'.length;

    expect(await createAuthFnVerifiedCallerReader(cell, { maxBodyBytes: size - 1 })(genuine.clone()))
      .toEqual(refused('unavailable'));
    expect(await createAuthFnVerifiedCallerReader(cell, { maxBodyBytes: size })(genuine))
      .toEqual({ status: 'verified', caller: CALLER });
    expect(() => createAuthFnVerifiedCallerReader(cell, { maxBodyBytes: 0 })).toThrow(AuthFnConfigError);
  });

  it('reads the caller behind the cell middleware, which already used the assertion', async () => {
    const { handle, readWithCell } = createMiddlewareCell();

    expect(await handle(await gatewayRequest({ caller: CALLER }))).toEqual({ status: 'verified', caller: CALLER });
    expect(await handle(await gatewayRequest())).toEqual({ status: 'none' });
    expect(await handle(withHeaders(
      await gatewayRequest({ caller: CALLER }),
      (headers) => headers.set(IDENTITY, 'user_grace')
    ))).toEqual(refused('caller-mismatch'));

    expect(await handle(await gatewayRequest({ caller: CALLER }), async (request) => {
      await readWithCell(request);
      await request.text();
      return readWithCell(request);
    })).toEqual({ status: 'verified', caller: CALLER });
    expect(await handle(await gatewayRequest({ caller: CALLER }), (request) => readWithCell(request.clone())))
      .toEqual(refused('assertion-invalid'));
    // A reader stricter than the middleware keeps its own settings.
    for (const strict of [
      { acceptLegacyRequestBinding: false },
      { keyring: { active: { keyId: 'routing-other', secret: SECRET } } },
      { keyring: { active: { keyId: 'routing-test', secret: 'test-another-routing-secret-with-entropy' } } },
      { audience: 'cell:other' }
    ]) {
      expect(await handle(
        await gatewayRequest({ caller: CALLER, requestBinding: 'legacy' }),
        createAuthFnVerifiedCallerReader(cellConfig(strict))
      )).toEqual(refused('assertion-invalid'));
    }
    const late = { caller: CALLER, now: () => new Date(Date.now() - 23_000) };
    expect(await handle(await gatewayRequest(late))).toEqual({ status: 'verified', caller: CALLER });
    expect(await handle(await gatewayRequest(late), createAuthFnVerifiedCallerReader(cellConfig({ clockSkewSeconds: 0 }))))
      .toEqual(refused('assertion-invalid'));
  });

  it.each([
    ['issued ahead of the first check', 3_000],
    ['expired when its nonce was claimed', -18_000]
  ])('applies a stricter clock skew to an assertion %s', async (_label, gatewayOffset) => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_798_761_600_000 });
    try {
      const { handle, readWithCell } = createMiddlewareCell({
        replayStore: {
          claim: async () => {
            vi.setSystemTime(Date.now() + 4_000);
            return true;
          }
        }
      });
      const request = () => gatewayRequest({ caller: CALLER, now: () => new Date(Date.now() + gatewayOffset) });

      expect(await handle(await request(), readWithCell)).toEqual({ status: 'verified', caller: CALLER });
      expect(await handle(await request(), createAuthFnVerifiedCallerReader(cellConfig({ clockSkewSeconds: 0 }))))
        .toEqual(refused('assertion-invalid'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads the caller again in a handler that outlives the assertion', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { handle, readWithCell } = createMiddlewareCell();
      expect(await handle(await gatewayRequest({ caller: CALLER }), async (request) => {
        vi.setSystemTime(Date.now() + 60_000);
        return readWithCell(request);
      })).toEqual({ status: 'verified', caller: CALLER });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['a short key', { keyring: { active: { keyId: 'routing-test', secret: 'test-short' } } }],
    ['an empty audience', { audience: ' ' }],
    ['no replay store', { replayStore: undefined as never }]
  ])('refuses %s when the reader is created', (_label, overrides) => {
    expect(() => createAuthFnVerifiedCallerReader(cellConfig(overrides))).toThrow(AuthFnConfigError);
  });
});
