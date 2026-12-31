import {
  createAuthFnBearerIdentityResolver,
  createAuthFnOAuthRequestIdentityResolver,
  createInMemoryAuthFnCredentialPlacementIndex,
  createInMemoryAuthFnPlacementDirectory,
  createStoreBackedAuthFnCredentialPlacementIndex,
  createStoreBackedAuthFnPlacementDirectory,
  hashAuthFnCredential,
  type AuthFnCanonicalGatewayOptions,
  type AuthFnCredentialPlacementIndex
} from '@authfn/multi-region';
import { describe, expect, it, vi } from 'vitest';
import { hashAuthFnOAuthCodePlacement } from '../core/credential-placement.js';
import { AUTHFN_BODY_READ_TIMEOUT_MS, AUTHFN_MAX_BODY_BYTES } from '../http/body-limit.js';
import { createMemoryAtomicKVStore } from '../../../../packages/db/src/adapters/memory/index.js';
import { AUTH, AUTHORITY, CLIENT_HEADERS, RESOURCE, createHarness, placement } from './gateway-harness.js';

const TOKEN = '/auth/oauth/token';
const REVOKE = '/auth/oauth/revoke';
const FORM: [string, string][] = [['content-type', 'application/x-www-form-urlencoded']];
const CODE = 'example-authorization-code';
const REFRESH = 'example-refresh-token';
const HOUR = 3_600_000;
const START = Date.parse('2026-12-30T00:00:00.000Z');
const ADA = { identityKey: 'person:ada', allowInitialPlacement: false };
const UNAVAILABLE = {
  error: 'temporarily_unavailable',
  error_description: 'The authorization server is temporarily unavailable; try again later'
};
const codeForm = (code = CODE) => `grant_type=authorization_code&code=${code}`;
const refreshForm = (token = REFRESH) => `grant_type=refresh_token&refresh_token=${token}`;

const write = (credential: string, ttlMs = HOUR) => ({
  credentialHash: credential === CODE
    ? hashAuthFnOAuthCodePlacement(hashAuthFnCredential(credential))
    : hashAuthFnCredential(credential),
  identityKey: 'person:ada',
  expiresAt: new Date(START + ttlMs)
});

/** A gateway in front of two regions; Ada is at home in the second one. */
async function setup(
  options: Partial<AuthFnCanonicalGatewayOptions<string>> = { oauthCredentialErrors: true },
  overrides: Partial<AuthFnCredentialPlacementIndex> = {},
  cellDirectory?: AuthFnCanonicalGatewayOptions<string>['placementDirectory']
) {
  const clock = { now: START };
  const index = { ...createInMemoryAuthFnCredentialPlacementIndex({ now: () => new Date(clock.now) }), ...overrides };
  await index.put(write(CODE));
  await index.put(write(REFRESH));
  const harness = createHarness(placement('eu-west-1', 1), {
    resolveIdentity: createAuthFnOAuthRequestIdentityResolver({ index }),
    ...options
  }, cellDirectory);
  const post = (path: string, body: BodyInit, headers = FORM, signal?: AbortSignal) =>
    harness.send(path, headers, { method: 'POST', body, signal, duplex: 'half' } as RequestInit);
  return { ...harness, clock, index, post };
}

const indexes: [string, (now: () => number) => AuthFnCredentialPlacementIndex][] = [
  ['in-memory', (now) => createInMemoryAuthFnCredentialPlacementIndex({ now: () => new Date(now()) })],
  ['store-backed', (now) => createStoreBackedAuthFnCredentialPlacementIndex(
    createMemoryAtomicKVStore(now),
    { now: () => new Date(now()) }
  )]
];

describe.each(indexes)('locating a credential (%s index)', (_name, create) => {
  it('writes an expired locate-only record already retired', async () => {
    let now = START;
    const index = create(() => now);
    const expired = write('spent-refresh-token', -HOUR);
    const { entry } = await index.put({ ...expired, locateOnly: true });
    now -= 2 * HOUR;
    expect(entry.retiredAt).toBeDefined();
    expect(await index.resolve(expired.credentialHash)).toBeNull();
    expect(await index.locate!(expired.credentialHash)).toEqual(entry);
    await expect(index.put(expired)).rejects.toMatchObject({ status: 409 });
  });

  it('finds retired and expired entries that no longer route', async () => {
    let now = START;
    const index = create(() => now);
    const retired = write('retired-token');
    const expired = write('expired-token');
    await index.put(retired);
    await index.put(expired);
    await index.retire(retired);
    now += 2 * HOUR;
    for (const { credentialHash } of [retired, expired]) {
      expect(await index.resolve(credentialHash)).toBeNull();
      expect(await index.locate!(credentialHash)).toMatchObject({ credentialHash, identityKey: 'person:ada' });
    }
    expect(await index.locate!(hashAuthFnCredential('unknown-token'))).toBeNull();
    expect(await index.locate!('not-a-hash')).toBeNull();
  });

  it('still refuses a retired or expired token in the Authorization header', async () => {
    let now = START;
    const index = create(() => now);
    await index.put(write('retired-token'));
    await index.put(write('expired-token'));
    const { dispatched, send } = createHarness(placement('eu-west-1', 1), {
      resourceRoutes: {
        classify: () => 'api',
        resolveIdentity: createAuthFnBearerIdentityResolver({ index }),
        challenge: () => new Response(null, { status: 401 })
      }
    });
    const call = async (token: string) => (await send('/v1/items', [['authorization', `Bearer ${token}`]])).status;
    expect(await call('retired-token')).toBe(200);
    await index.retire(write('retired-token'));
    now += 2 * HOUR;
    expect(await call('retired-token')).toBe(401);
    expect(await call('expired-token')).toBe(401);
    expect(dispatched).toHaveLength(1);
  });
});

it('reports a damaged index record as an outage, never as an unknown credential', async () => {
  const index = createStoreBackedAuthFnCredentialPlacementIndex({
    ...createMemoryAtomicKVStore(),
    get: async () => '{"damaged":true}'
  });
  await expect(index.locate!(hashAuthFnCredential(CODE))).rejects.toMatchObject({ status: 503 });
});

it.each([
  ['wrong credential hash', { credentialHash: hashAuthFnCredential('other-token') }],
  ['invalid identity key', { identityKey: ' invalid ' }]
])('reports a custom index entry with %s as unavailable for both resolvers', async (_case, mismatch) => {
  const locate = async (credentialHash: string) => ({
    ...write(REFRESH), expiresAt: new Date(START + HOUR).toISOString(), credentialHash, ...mismatch
  });
  const { index, post, dispatched } = await setup(undefined, { locate, resolve: locate });
  const resolveBearer = createAuthFnBearerIdentityResolver({ index });
  const bearer = new Request(AUTHORITY, { headers: { authorization: `Bearer ${REFRESH}` } });
  for (const [path, body] of [[TOKEN, codeForm()], [REVOKE, `token=${REFRESH}`]]) {
    const response = await post(path, body);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual(UNAVAILABLE);
  }
  await expect(resolveBearer(bearer)).rejects.toMatchObject({ status: 503 });
  expect(dispatched).toEqual([]);
});

describe('createAuthFnOAuthRequestIdentityResolver', () => {
  const request = (path: string, body: string, method = 'POST') =>
    new Request(`${AUTHORITY}${path}`, { method, headers: FORM, ...(method === 'POST' ? { body } : {}) });

  it.each([
    [TOKEN, codeForm()],
    [`${TOKEN}/`, codeForm()],
    [TOKEN, refreshForm()],
    [REVOKE, `token=${REFRESH}`]
  ])('finds the identity of %s with %s', async (path, body) => {
    const { index } = await setup();
    const resolve = createAuthFnOAuthRequestIdentityResolver({ index });
    expect(await resolve(request(path, body))).toEqual(ADA);
    await index.retire(write(body.includes(CODE) ? CODE : REFRESH));
    expect(await resolve(request(path, body))).toEqual(ADA);
  });

  it('answers only for its two endpoints under the configured base path', async () => {
    const { index } = await setup();
    const resolve = createAuthFnOAuthRequestIdentityResolver({ index, basePath: '/id/' });
    expect(await resolve(request('/id/oauth/token', codeForm()))).toEqual(ADA);
    for (const other of [
      request(TOKEN, codeForm()),
      request('/id/oauth/token', '', 'GET'),
      request('/id/oauth/introspect', `token=${REFRESH}`)
    ]) expect(await resolve(other)).toBeNull();
  });

  it('needs an index that can locate used credentials', async () => {
    const { index } = await setup();
    expect(() => createAuthFnOAuthRequestIdentityResolver({ index: { ...index, locate: undefined } }))
      .toThrow(expect.objectContaining({ code: 'AUTHFN_CONFIG_INVALID' }));
  });
});

describe('gateway answers for sign-in requests', () => {
  it.each(['oversized', 'stalled'])('cancels the source of a rejected %s upload', async (kind) => {
    vi.useFakeTimers();
    try {
      const { dispatched, post } = await setup();
      const cancel = vi.fn();
      const pending = post(TOKEN, new ReadableStream<Uint8Array>({
        start(controller) {
          if (kind === 'oversized') controller.enqueue(new Uint8Array(AUTHFN_MAX_BODY_BYTES + 1));
        },
        cancel
      }));
      await vi.advanceTimersByTimeAsync(AUTHFN_BODY_READ_TIMEOUT_MS);
      const response = await pending;
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'invalid_request' });
      expect(cancel).toHaveBeenCalledOnce();
      expect(dispatched).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['used', 'locked'])('refuses a form with an already %s body', async (state) => {
    const { dispatched, handle } = await setup();
    const request = new Request(`${AUTHORITY}${TOKEN}`, { method: 'POST', headers: FORM, body: codeForm() });
    const reader = state === 'locked' ? request.body!.getReader() : undefined;
    try {
      if (state === 'used') await request.text();
      const response = await handle(request);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'invalid_request' });
      expect(dispatched).toEqual([]);
    } finally {
      reader?.releaseLock();
    }
  });

  it.each(['deadline', 'abort'])('bounds a cached request’s cell placement read by %s', async (bound) => {
    vi.useFakeTimers();
    try {
      const cellDirectory = createInMemoryAuthFnPlacementDirectory([placement('eu-west-1', 1)]);
      const { handled, post } = await setup(undefined, {}, cellDirectory);
      expect((await post(TOKEN, codeForm())).status).toBe(200);
      const get = vi.spyOn(cellDirectory, 'get').mockImplementation(() => new Promise(() => undefined));
      const caller = new AbortController();
      const settled = vi.fn();
      void post(TOKEN, codeForm(), FORM, caller.signal).then(settled);
      await vi.waitFor(() => expect(get).toHaveBeenCalledOnce());
      if (bound === 'abort') caller.abort();
      await vi.advanceTimersByTimeAsync(bound === 'deadline' ? AUTHFN_BODY_READ_TIMEOUT_MS : 0);
      expect(handled).toHaveLength(1);
      expect(settled).toHaveBeenCalledOnce();
      const response: Response = settled.mock.calls[0]![0];
      if (bound === 'deadline') expect([response.status, await response.json()]).toEqual([503, UNAVAILABLE]);
      else expect(response.status).toBe(408);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, false])('lets the strict reread decide a revocation after the cell refuses it (active=%s)', async (active) => {
    const placementDirectory = createInMemoryAuthFnPlacementDirectory();
    const current = placement('eu-west-1', 1);
    const get = vi.spyOn(placementDirectory, 'get').mockResolvedValueOnce(current).mockResolvedValue(active ? current : null);
    const { dispatched, handled, post } = await setup({ oauthCredentialErrors: true, placementDirectory }, {},
      createInMemoryAuthFnPlacementDirectory());
    const response = await post(REVOKE, `token=${REFRESH}`);
    if (active) expect([response.status, await response.json()]).toEqual([503, UNAVAILABLE]);
    else expect([response.status, await response.text()]).toEqual([200, '']);
    expect(get).toHaveBeenNthCalledWith(2, ADA.identityKey, { rejectUnreadable: true });
    expect(dispatched).toHaveLength(1);
    expect(handled).toEqual([]);
  });

  it('distinguishes a damaged placement from a missing placement', async () => {
    let raw: string | null = '{"damaged":true}';
    const placementDirectory = createStoreBackedAuthFnPlacementDirectory({
      ...createMemoryAtomicKVStore(),
      get: async () => raw
    });
    const { dispatched, post } = await setup({ oauthCredentialErrors: true, placementDirectory });
    for (const [path, body] of [[TOKEN, codeForm()], [REVOKE, `token=${REFRESH}`]]) {
      const response = await post(path, body);
      expect([response.status, await response.json()]).toEqual([503, UNAVAILABLE]);
    }
    raw = null;
    expect((await post(TOKEN, codeForm())).status).toBe(400);
    const revoked = await post(REVOKE, `token=${REFRESH}`);
    expect([revoked.status, await revoked.text()]).toEqual([200, '']);
    expect(dispatched).toEqual([]);
  });

  it('treats a malformed custom placement as unavailable before answering a revocation', async () => {
    const directory = createInMemoryAuthFnPlacementDirectory();
    const current = placement('eu-west-1', 1);
    vi.spyOn(directory, 'get').mockResolvedValue({ ...current, state: 'actve' as typeof current.state });
    const { dispatched, post } = await setup({ oauthCredentialErrors: true, placementDirectory: directory });
    const response = await post(REVOKE, `token=${REFRESH}`);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual(UNAVAILABLE);
    expect(dispatched).toEqual([]);
  });

  it.each([false, 0, ''])('rejects a falsy directory or index record (%j) before routing sign-in', async (record) => {
    const directory = createInMemoryAuthFnPlacementDirectory();
    vi.spyOn(directory, 'get').mockResolvedValue(record as never);
    const viaDirectory = await setup({ oauthCredentialErrors: true, placementDirectory: directory });
    const viaIndex = await setup(undefined, { locate: async () => record as never });

    for (const { dispatched, post } of [viaDirectory, viaIndex]) {
      for (const [path, body] of [[TOKEN, codeForm()], [REVOKE, `token=${REFRESH}`]]) {
        const response = await post(path, body);
        expect([response.status, await response.text()]).toEqual([503, JSON.stringify(UNAVAILABLE)]);
      }
      expect(dispatched).toEqual([]);
    }
  });

  it('refuses a placement that settles after the deadline before the timeout callback runs', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    try {
      const directory = createInMemoryAuthFnPlacementDirectory([placement('eu-west-1', 1)]);
      const get = vi.spyOn(directory, 'get').mockImplementationOnce(async () => {
        // Move the clock without running timers, as when the lookup holds the event loop.
        vi.setSystemTime(START + AUTHFN_BODY_READ_TIMEOUT_MS + 1);
        return placement('eu-west-1', 1);
      });
      const { dispatched, post } = await setup({ oauthCredentialErrors: true, placementDirectory: directory });
      const late = await post(TOKEN, codeForm());
      expect([late.status, await late.json()]).toEqual([503, UNAVAILABLE]);
      expect(dispatched).toEqual([]);

      expect((await post(TOKEN, codeForm())).status).toBe(200);
      expect(get).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])('bounds a stalled placement read (retry=%s)', async (retry) => {
    vi.useFakeTimers();
    try {
      const get = vi.fn()
        .mockImplementationOnce(() => retry ? JSON.stringify(placement('us-east-1', 1)) : new Promise(() => undefined))
        .mockImplementation(() => new Promise(() => undefined));
      const placementDirectory = createStoreBackedAuthFnPlacementDirectory({
        ...createMemoryAtomicKVStore(),
        get
      });
      const { dispatched, post } = await setup({ oauthCredentialErrors: true, placementDirectory });
      const settled = vi.fn();
      void post(TOKEN, codeForm()).then(settled);
      await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(retry ? 2 : 1));
      await vi.advanceTimersByTimeAsync(5_001);
      expect(settled).toHaveBeenCalledWith(expect.objectContaining({ status: 503 }));
      expect(dispatched).toHaveLength(retry ? 1 : 0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops waiting for the placement directory when the caller leaves', async () => {
    const get = vi.fn(() => new Promise<string | null>(() => undefined));
    const placementDirectory = createStoreBackedAuthFnPlacementDirectory({ ...createMemoryAtomicKVStore(), get });
    const { dispatched, post } = await setup({ oauthCredentialErrors: true, placementDirectory });
    const caller = new AbortController();
    const pending = post(TOKEN, codeForm(), FORM, caller.signal);
    await vi.waitFor(() => expect(get).toHaveBeenCalledOnce());
    caller.abort();
    const response = await pending;
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_request' });
    expect(dispatched).toEqual([]);
  });

  it('answers invalid_request when reading the form stream fails', async () => {
    const { dispatched, post } = await setup();
    const response = await post(TOKEN, new ReadableStream({
      start: (controller) => controller.error(new Error('test body read failed'))
    }));
    expect([response.status, await response.json()]).toEqual([
      400, { error: 'invalid_request', error_description: 'Request body could not be read' }
    ]);
    expect(dispatched).toEqual([]);
  });

  it.each([
    [TOKEN, codeForm()],
    [TOKEN, refreshForm()],
    [REVOKE, `token=${REFRESH}`]
  ])('sends %s with %s to the home region, also when it is used and expired', async (path, body) => {
    const { clock, dispatched, index, post } = await setup();
    expect(await (await post(path, body)).json()).toEqual({ regionId: 'eu-west-1', body });
    await index.retire(write(body.includes(CODE) ? CODE : REFRESH));
    clock.now += 2 * HOUR;
    expect(await (await post(path, body)).json()).toEqual({ regionId: 'eu-west-1', body });
    expect(dispatched).toHaveLength(2);
  });

  it.each([
    [codeForm('unknown-code'), 'Authorization code is invalid'],
    [refreshForm('unknown-token'), 'Refresh token is invalid']
  ])('answers invalid_grant for %s without a region', async (body, error_description) => {
    const { dispatched, post } = await setup();
    const response = await post(TOKEN, body);
    expect(response.status).toBe(400);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'invalid_grant', error_description });
    expect(dispatched).toEqual([]);
  });

  it('answers 200 with an empty body when an unknown token is revoked', async () => {
    const { dispatched, post } = await setup();
    const response = await post(REVOKE, 'token=unknown-token');
    expect([response.status, await response.text()]).toEqual([200, '']);
    expect(dispatched).toEqual([]);
  });

  const json: [string, string][] = [['content-type', 'application/json']];
  it.each<[string, string, string, [string, string][], string]>([
    ['no code', TOKEN, 'grant_type=authorization_code', FORM, 'invalid_request'],
    ['no refresh token', TOKEN, 'grant_type=refresh_token&code=x', FORM, 'invalid_request'],
    ['no grant type', TOKEN, `code=${CODE}`, FORM, 'invalid_request'],
    ['no token', REVOKE, 'token=', FORM, 'invalid_request'],
    ['a repeated code', TOKEN, `${codeForm()}&code=${CODE}`, FORM, 'invalid_request'],
    ['a repeated token', REVOKE, `token=${REFRESH}&token=x`, FORM, 'invalid_request'],
    ['a JSON body', TOKEN, JSON.stringify({ grant_type: 'authorization_code', code: CODE }), json, 'invalid_request'],
    ['an oversized body', TOKEN, `${codeForm()}&pad=${'x'.repeat(65_536)}`, FORM, 'invalid_request'],
    ['a device code', TOKEN, 'grant_type=urn:ietf:params:oauth:grant-type:device_code&device_code=x', FORM, 'unsupported_grant_type']
  ])('refuses %s in the OAuth format', async (_name, path, body, headers, error) => {
    const { dispatched, post } = await setup();
    const response = await post(path, body, headers);
    const text = await response.text();
    expect([response.status, JSON.parse(text).error]).toEqual([400, error]);
    expect(text).not.toContain(CODE);
    expect(text).not.toContain(REFRESH);
    expect(dispatched).toEqual([]);
  });

  it('refuses a body that does not arrive in time', async () => {
    vi.useFakeTimers();
    try {
      const { dispatched, post } = await setup();
      const pending = post(TOKEN, new ReadableStream({ start: () => undefined }));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await (await pending).json()).toMatchObject({ error: 'invalid_request' });
      expect(dispatched).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([[TOKEN, codeForm()], [REVOKE, `token=${REFRESH}`]])('answers %s with 503 when the index fails', async (path, body) => {
    const onEvent = vi.fn();
    const { dispatched, post } = await setup({ oauthCredentialErrors: true, onEvent }, {
      locate: async (hash) => { throw new Error(`index refused ${hash}`); }
    });
    const response = await post(path, body);
    expect([response.status, await response.json()]).toEqual([503, UNAVAILABLE]);
    expect(dispatched).toEqual([]);
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'authfn.routing.directory_unavailable' }));
    const events = JSON.stringify(onEvent.mock.calls);
    for (const secret of [CODE, REFRESH]) {
      expect(events).not.toContain(secret);
      expect(events).not.toContain(hashAuthFnCredential(secret));
    }
  });

  it('answers 503 when the index hangs', async () => {
    vi.useFakeTimers();
    try {
      const { post } = await setup(undefined, { locate: () => new Promise(() => undefined) });
      const pending = post(TOKEN, codeForm());
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await pending).status).toBe(503);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['tombstoned', 400, { error: 'invalid_grant', error_description: 'Authorization code is invalid' }],
    ['deleting', 503, UNAVAILABLE]
  ] as const)('answers for a %s user alike before and after the placement is cached', async (state, status, answer) => {
    for (const cached of [false, true]) {
      const { directory, post } = await setup();
      if (cached) expect((await post(TOKEN, codeForm())).status).toBe(200);
      const active = (await directory.get('person:ada'))!;
      await directory.compareAndSet({
        identityKey: 'person:ada',
        expectedEpoch: 1,
        expectedState: 'active',
        placement: { ...active, epoch: 2, state }
      });
      const response = await post(TOKEN, codeForm());
      expect([response.status, await response.json()]).toEqual([status, answer]);
    }
  });

  it('keeps the AuthFn answers without the option', async () => {
    const { dispatched, post } = await setup({});
    for (const [path, body] of [[TOKEN, codeForm('unknown-code')], [REVOKE, 'token=unknown-token'], [TOKEN, 'grant_type=x']]) {
      const response = await post(path, body);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: 'AUTHFN_VALIDATION_ERROR' } });
    }
    expect((await post(TOKEN, `${codeForm()}&pad=${'x'.repeat(65_536)}`)).status).toBe(413);
    expect(dispatched).toEqual([]);
  });

  it.each([
    ['index', 'deadline'], ['index', 'abort'],
    ['placement', 'deadline'], ['placement', 'abort'],
    ['retry', 'deadline'], ['retry', 'abort']
  ])('bounds a stalled %s read by %s with AuthFn error formatting', async (read, bound) => {
    vi.useFakeTimers();
    try {
      const stall = vi.fn(() => new Promise<never>(() => undefined));
      const directory = createInMemoryAuthFnPlacementDirectory([placement('eu-west-1', 1)]);
      const get = vi.spyOn(directory, 'get');
      if (read === 'retry') get.mockResolvedValueOnce(placement('us-east-1', 1));
      if (read !== 'index') get.mockImplementation(stall);
      const { dispatched, post } = await setup({ placementDirectory: directory },
        read === 'index' ? { locate: stall } : {},
        createInMemoryAuthFnPlacementDirectory([placement('eu-west-1', 2)]));
      const caller = new AbortController();
      const settled = vi.fn();
      void post(TOKEN, codeForm(), FORM, caller.signal).then(settled);
      await vi.waitFor(() => expect(stall).toHaveBeenCalledOnce());
      if (bound === 'abort') caller.abort();
      await vi.advanceTimersByTimeAsync(bound === 'abort' ? 0 : AUTHFN_BODY_READ_TIMEOUT_MS + 1);
      expect(settled).toHaveBeenCalledWith(expect.objectContaining({ status: bound === 'abort' ? 408 : 503 }));
      expect(await settled.mock.calls[0]![0].json()).toMatchObject({ error: { code: expect.any(String) } });
      expect(dispatched).toHaveLength(read === 'retry' ? 1 : 0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('placement identity checks', () => {
  const otherIdentity = { ...placement('eu-west-1', 1), identityKey: 'person:grace' };

  it.each([AUTH, RESOURCE])('refuses a mismatched directory answer for %s at either routing check', async (path) => {
    const wrongDirectory = createInMemoryAuthFnPlacementDirectory();
    vi.spyOn(wrongDirectory, 'get').mockResolvedValue(otherIdentity);
    for (const atCell of [false, true]) {
      const current = placement('eu-west-1', 1);
      // If the cell returns another identity, even a subsequent absence at the gateway cannot make it safe.
      const gatewayDirectory = createInMemoryAuthFnPlacementDirectory();
      vi.spyOn(gatewayDirectory, 'get').mockResolvedValueOnce(current).mockResolvedValue(null);
      const { handled, dispatched, send } = createHarness(current,
        { placementDirectory: atCell ? gatewayDirectory : wrongDirectory }, atCell ? wrongDirectory : undefined);
      const response = await send(path, CLIENT_HEADERS);
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: { code: 'AUTHFN_PLACEMENT_DIRECTORY_UNAVAILABLE' } });
      expect(dispatched).toHaveLength(atCell ? 1 : 0);
      expect(handled).toEqual([]);
    }
  });

  it('does not route or cache a placement claim returned for another identity', async () => {
    const placementDirectory = createInMemoryAuthFnPlacementDirectory();
    const get = vi.spyOn(placementDirectory, 'get').mockResolvedValueOnce(null)
      .mockResolvedValueOnce(placement('eu-west-1', 1));
    vi.spyOn(placementDirectory, 'putIfAbsent').mockResolvedValue({ inserted: false, existing: otherIdentity });
    const { dispatched, send } = createHarness(placement('eu-west-1', 1), {
      placementDirectory, resolveIdentity: () => ({ ...ADA, allowInitialPlacement: true })
    });
    const refused = await send(AUTH, CLIENT_HEADERS);
    const recovered = await send(AUTH, CLIENT_HEADERS);
    expect([refused.status, recovered.status]).toEqual([503, 200]);
    expect(await refused.json()).toMatchObject({ error: { code: 'AUTHFN_PLACEMENT_DIRECTORY_UNAVAILABLE' } });
    expect(get).toHaveBeenCalledTimes(2);
    expect(dispatched).toHaveLength(1);
  });
});
