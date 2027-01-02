import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createProviderApp, ORIGIN, RESOURCES, RFC6749_CLIENT, setupProvider
} from '../../../oauth-provider/src/__tests__/harness.js';
import { createAuthFnClient, createAuthFnOAuthConsentModel, createAuthFnOAuthConsentSource, createAuthFnRegionalClient } from '../index.js';

const page = {
  client: { clientId: 'test-client', name: 'Example Client' },
  resource: 'https://api.example.com',
  scopes: ['read'],
  params: { client_id: 'test-client', redirect_uri: 'https://app.example.com/callback' }
};
const success = <T>(data: T) => ({ ok: true as const, data, requestId: 'test-request' });
const load = (client: ReturnType<typeof createAuthFnClient>) => client.loadOAuthConsent(new URLSearchParams());

afterEach(() => vi.unstubAllGlobals());

it.each([['allow', 'code'], ['deny', 'error']] as const)(
  '%s sends a cookie and CSRF decision to the real provider and delivers its %s',
  async (action, responseParam) => {
    const fixture = await setupProvider();
    const server = createProviderApp().createServer({
      database: fixture.database,
      pluginRuntime: {
        oauthProvider: {
          clients: [RFC6749_CLIENT],
          resources: RESOURCES,
          loginRequired: () => new Response(null, { status: 401 }),
          consent: ({ client, resource, scopes, params, request }) => {
            expect(request.headers.get('accept')).toBe('application/json');
            return Response.json({ ok: true, data: { client, resource, scopes, params }, requestId: 'test-request' });
          }
        }
      }
    });
    const fetchImpl: typeof fetch = async (url, init) => {
      const headers = new Headers(init?.headers);
      expect(init?.credentials).toBe('include');
      expect(init?.redirect).toBe('manual');
      headers.set('cookie', fixture.cookie);
      return server.router.handle(new Request(url, { ...init, headers }));
    };
    const client = createAuthFnClient({
      baseUrl: ORIGIN + '/auth',
      cookieAccessor: () => fixture.cookie,
      fetch: fetchImpl
    });
    const query = fixture.authorizeQuery({ scope: 'memotron:read' });
    query.set('name', 'Forged client name');
    const onRedirect = vi.fn();
    const consent = createAuthFnOAuthConsentModel(createAuthFnOAuthConsentSource(client, query), {
      onRedirect, onSignedOut: vi.fn()
    });

    await consent.load();
    expect(consent.getState()).toMatchObject({
      kind: 'ready',
      view: { client: { name: RFC6749_CLIENT.name }, redirect: { address: RFC6749_CLIENT.redirectUris[0] } }
    });
    await consent[action]();
    expect(onRedirect).toHaveBeenCalledOnce();
    const callback = new URL(onRedirect.mock.calls[0][0]);
    expect(callback.searchParams.get('state')).toBe('xyz');
    expect(callback.searchParams.get(responseParam)).toEqual(action === 'deny' ? 'access_denied' : expect.any(String));
  }
);

it('keeps OAuth error details on regional consent calls only', async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(success(page))).mockImplementation(async () =>
    Response.json({ error: 'temporarily_unavailable', error_description: 'Try later' }, {
      status: 503, headers: { 'retry-after': '25' }
    }));
  const client = createAuthFnRegionalClient({
    defaultRegionId: 'eu',
    resolveBaseUrl: (region) => `https://${region}.example.com/auth`,
    clientOptions: { fetch: fetchImpl }
  });
  const query = new URLSearchParams({ client_id: 'test-client' });
  const loaded = await client.loadOAuthConsent(query);
  if (!loaded.ok) throw new Error('Consent did not load');
  const load = await client.loadOAuthConsent(query);
  const decide = await client.decideOAuthConsent(loaded.data.params, 'deny');
  for (const result of [load, decide]) {
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'temporarily_unavailable', retryable: true, details: { status: 503, retryAfter: '25' } }
    });
  }
  expect(fetchImpl.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
    ['https://eu.example.com/auth/oauth/authorize?client_id=test-client', 'GET'],
    ['https://eu.example.com/auth/oauth/authorize?client_id=test-client', 'GET'],
    ['https://eu.example.com/auth/oauth/authorize', 'POST']
  ]);
  expect(await client.getAccountDetails()).toMatchObject({ error: { code: 'AUTHFN_INTERNAL_ERROR' } });
});

it.each(['new', 'copied', 'another client'])('refuses %s consent parameters without sending a decision', async (origin) => {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(success(page)));
  const client = createAuthFnClient({ fetch: fetchImpl });
  const reader = origin === 'another client' ? createAuthFnClient({ fetch: fetchImpl }) : client;
  const loaded = await load(reader);
  if (!loaded.ok) throw new Error('Consent did not load');
  const params = origin === 'new' ? page.params : origin === 'copied' ? { ...loaded.data.params } : loaded.data.params;
  expect(await client.decideOAuthConsent(params, 'approve')).toMatchObject({
    ok: false, error: { code: 'invalid-request-data', retryable: false }
  });
  expect(fetchImpl).toHaveBeenCalledOnce();
});

it('reads consent without using the cache and leaves ordinary requests alone', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(success(page)));
  const client = createAuthFnClient({ fetch: fetchImpl });
  await load(client);
  await client.getAccountDetails();
  expect(fetchImpl.mock.calls.map(([, init]) => init?.cache)).toEqual(['no-store', undefined]);
});

it('uses the document base for consent dispatch, handoff and the loaded endpoint', async () => {
  vi.stubGlobal('location', { href: 'https://app.example.com/page' });
  vi.stubGlobal('document', { baseURI: 'https://auth.example.com/one/' });
  try {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.redirect('https://auth.example.com/sign-in'))
      .mockResolvedValueOnce(Response.json(success(page)));
    vi.stubGlobal('fetch', fetchImpl);
    const client = createAuthFnClient({ baseUrl: 'auth' });
    const query = new URLSearchParams({ client_id: 'test-client' });
    const url = `https://auth.example.com/one/auth/oauth/authorize?${query}`;
    expect(await client.loadOAuthConsent(query)).toMatchObject({
      ok: false, error: { details: { authorizationUrl: url } }
    });
    expect(fetchImpl.mock.calls[0][0]).toBe(url);
    const loaded = await load(client);
    if (!loaded.ok) throw new Error('Consent did not load');
    vi.stubGlobal('document', { baseURI: 'https://auth.example.com/two/' });
    expect(await client.decideOAuthConsent(loaded.data.params, 'deny')).toMatchObject({
      ok: false, error: { code: 'AUTHFN_UNAUTHENTICATED' }
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('gives an own fetch the relative consent address unchanged', async () => {
  vi.stubGlobal('location', { href: 'https://app.example.com/page' });
  try {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(success(page)))
      .mockResolvedValueOnce(Response.json(success({ redirectTo: page.params.redirect_uri })))
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: '/sign-in' } }));
    const client = createAuthFnClient({ fetch: fetchImpl });
    const query = new URLSearchParams({ client_id: 'test-client' });
    const loaded = await client.loadOAuthConsent(query);
    if (!loaded.ok) throw new Error('Consent did not load');
    expect(await client.decideOAuthConsent(loaded.data.params, 'approve')).toMatchObject({ ok: true });
    expect(await client.loadOAuthConsent(query)).toMatchObject({
      error: { details: { authorizationUrl: 'https://app.example.com/auth/oauth/authorize?client_id=test-client' } }
    });
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      '/auth/oauth/authorize?client_id=test-client', '/auth/oauth/authorize', '/auth/oauth/authorize?client_id=test-client'
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each([['a relative', '/auth'], ['an absolute', 'https://api.example.com/auth']])(
  'sends the consent authorization header only to the configured origin with an own fetch and %s base address',
  async (_name, baseUrl) => {
    vi.stubGlobal('location', { href: 'https://app.example.com/page' });
    try {
      const sent: unknown[] = [];
      const client = createAuthFnClient({
        baseUrl,
        bearerToken: 'test-bearer-token',
        fetch: async (input, init) => {
          const { origin } = new URL(String(input), 'https://api.example.com');
          sent.push([init?.method, origin, new Headers(init?.headers).get('authorization')]);
          return Response.json(success(init?.method === 'POST' ? { redirectTo: page.params.redirect_uri } : page));
        }
      });
      const loaded = await load(client);
      if (!loaded.ok) throw new Error('Consent did not load');
      await client.decideOAuthConsent(loaded.data.params, 'approve');
      expect(sent).toEqual(['GET', 'POST'].map((method) => [method, 'https://api.example.com', 'Bearer test-bearer-token']));
    } finally {
      vi.unstubAllGlobals();
    }
  }
);

describe.each([
  ['page', () => vi.stubGlobal('location', { href: 'https://app.example.com/two/page' })],
  ['document base', () => vi.stubGlobal('document', { baseURI: 'https://app.example.com/two/' })]
])('a %s that moves while the bearer token is awaited', (_name, move) => {
  function setup(ownFetch: boolean) {
    vi.stubGlobal('location', { href: 'https://app.example.com/one/page' });
    const sent: unknown[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const scope = globalThis as { document?: { baseURI: string }; location?: { href: string } };
      sent.push([init?.method, new URL(String(input), scope.document?.baseURI ?? scope.location?.href).href]);
      return Response.json(success(init?.method === 'POST' ? { redirectTo: page.params.redirect_uri } : page));
    };
    if (!ownFetch) vi.stubGlobal('fetch', fetchImpl);
    const token = { onRead: () => {} };
    const client = createAuthFnClient({
      baseUrl: 'auth',
      bearerToken: async () => {
        token.onRead();
        return 'test-bearer-token';
      },
      ...(ownFetch ? { fetch: fetchImpl } : {})
    });
    return { client, sent, token };
  }

  it.each([['an own', true], ['the built-in', false]])('sends no decision with %s fetch', async (_fetch, ownFetch) => {
    const { client, sent, token } = setup(ownFetch);
    const loaded = await load(client);
    if (!loaded.ok) throw new Error('Consent did not load');
    token.onRead = move;
    const decision = await client.decideOAuthConsent(loaded.data.params, 'approve');
    expect(sent).toEqual([['GET', 'https://app.example.com/one/auth/oauth/authorize?']]);
    expect(decision).toMatchObject({ ok: false, error: { code: 'AUTHFN_UNAUTHENTICATED' } });
  });

  it.each([['an own', true], ['the built-in', false]])('ties a load to the address it was sent to with %s fetch', async (_fetch, ownFetch) => {
    const { client, sent, token } = setup(ownFetch);
    token.onRead = move;
    const loaded = await load(client);
    if (!loaded.ok) throw new Error('Consent did not load');
    expect(await client.decideOAuthConsent(loaded.data.params, 'approve')).toMatchObject({ ok: true });
    expect(sent).toEqual([
      ['GET', 'https://app.example.com/two/auth/oauth/authorize?'], ['POST', 'https://app.example.com/two/auth/oauth/authorize']
    ]);
  });
});

it('reads the fetch option once, before any ordinary call', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(success({})));
  let reads = 0;
  const client = createAuthFnClient({
    get fetch() {
      reads += 1;
      if (reads > 1) throw new Error('The fetch option was read again');
      return fetchImpl;
    }
  });
  expect(await client.getAccountDetails()).toMatchObject({ ok: true });
  expect(fetchImpl).toHaveBeenCalledOnce();
});

describe.each([['off', undefined], ['on', { maxAgeMs: 1000 }]])('regional consent with session reuse %s', (_name, sessionReuse) => {
  function setup(resolveBaseUrl = (region: string) => `https://${region}.example.com/auth`) {
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => Response.json(success(
      init?.method === 'POST' ? { redirectTo: page.params.redirect_uri } : page
    )));
    const create = () => createAuthFnRegionalClient({
      defaultRegionId: 'eu',
      resolveBaseUrl,
      clientOptions: { fetch: fetchImpl, cookieAccessor: () => 'authfn.csrf=test-csrf', sessionReuse }
    });
    return { fetchImpl, client: create(), create };
  }

  it('asks for a new sign-in when the region and its address change', async () => {
    const { client, fetchImpl } = setup();
    const onSignedOut = vi.fn();
    const model = createAuthFnOAuthConsentModel(createAuthFnOAuthConsentSource(client, new URLSearchParams()), {
      onRedirect: vi.fn(), onSignedOut
    });
    await model.load();
    const loaded = await load(client);
    if (!loaded.ok) throw new Error('Consent did not load');
    client.setCurrentRegionId('us');
    expect(await client.decideOAuthConsent(loaded.data.params, 'approve')).toMatchObject({
      ok: false, error: { code: 'AUTHFN_UNAUTHENTICATED' }
    });
    await model.allow();
    expect(model.getState()).toEqual({ kind: 'signed-out' });
    expect(onSignedOut).toHaveBeenCalledOnce();
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'GET']);
  });

  it('accepts a decision after returning to the region that loaded it', async () => {
    const { client, fetchImpl } = setup();
    const loaded = await load(client);
    if (!loaded.ok) throw new Error('Consent did not load');
    client.setCurrentRegionId('us');
    await client.getAccountDetails();
    client.setCurrentRegionId('eu');
    expect(await client.decideOAuthConsent(loaded.data.params, 'approve')).toMatchObject({ ok: true });
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      'https://eu.example.com/auth/oauth/authorize?', 'https://us.example.com/auth/account', 'https://eu.example.com/auth/oauth/authorize'
    ]);
  });

  it('accepts a decision after a region change that keeps the address and cookie', async () => {
    const { client, fetchImpl } = setup(() => 'https://auth.example.com/auth');
    const loaded = await load(client);
    if (!loaded.ok) throw new Error('Consent did not load');
    client.setCurrentRegionId('us');
    expect(await client.decideOAuthConsent(loaded.data.params, 'approve')).toMatchObject({ ok: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([['eu', 'us'], ['us', 'eu']])(
    'asks for a new sign-in when %s and %s spell one page address differently',
    async (from, to) => {
      vi.stubGlobal('location', { href: 'https://app.example.com/page' });
      const { client, fetchImpl } = setup((region) => region === 'eu' ? '/auth' : 'https://app.example.com/auth');
      client.setCurrentRegionId(from);
      const loaded = await load(client);
      if (!loaded.ok) throw new Error('Consent did not load');
      client.setCurrentRegionId(to);
      expect(await client.decideOAuthConsent(loaded.data.params, 'approve')).toMatchObject({
        ok: false, error: { code: 'AUTHFN_UNAUTHENTICATED' }
      });
      expect(fetchImpl).toHaveBeenCalledOnce();
    }
  );

  it('refuses consent parameters loaded by another regional client', async () => {
    const { client, create, fetchImpl } = setup();
    const loaded = await load(create());
    if (!loaded.ok) throw new Error('Consent did not load');
    expect(await client.decideOAuthConsent(loaded.data.params, 'approve')).toMatchObject({
      ok: false, error: { code: 'invalid-request-data', retryable: false }
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
});

it('retains status and Retry-After after a consent response body fails', async () => {
  const fetchImpl: typeof fetch = async () => new Response(new ReadableStream({
    start: (controller) => controller.error(new Error('Connection lost'))
  }), { status: 401, headers: { 'retry-after': '25' } });
  const client = createAuthFnClient({ fetch: fetchImpl });
  const onSignedOut = vi.fn();
  const model = createAuthFnOAuthConsentModel(createAuthFnOAuthConsentSource(client, new URLSearchParams()), {
    onRedirect: vi.fn(), onSignedOut
  });
  expect(await load(client)).toMatchObject({ ok: false, error: { details: { status: 401, retryAfter: '25' } } });
  await model.load();
  expect(model.getState()).toEqual({ kind: 'signed-out' });
  expect(onSignedOut).toHaveBeenCalledOnce();
});

it.each(['read', 'decision'])('rejects a success envelope on a failed consent %s', async (step) => {
  const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => {
    if (init?.method === 'POST') return Response.json(success({ redirectTo: page.params.redirect_uri }), { status: 401 });
    return Response.json(success(page), { status: step === 'read' ? 401 : 200 });
  });
  const client = createAuthFnClient({ fetch: fetchImpl });
  const onSignedOut = vi.fn();
  const onRedirect = vi.fn();
  const model = createAuthFnOAuthConsentModel(createAuthFnOAuthConsentSource(client, new URLSearchParams()), {
    onRedirect, onSignedOut
  });
  await model.load();
  if (step === 'decision') await model.allow();
  expect(model.getState()).toEqual({ kind: 'signed-out' });
  expect(onSignedOut).toHaveBeenCalledOnce();
  expect(onRedirect).not.toHaveBeenCalled();
});

it.each(['GET', 'POST'])('isolates a throwing metric callback on consent %s', async (method) => {
  const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => Response.json(success(init?.method === 'POST'
    ? { redirectTo: page.params.redirect_uri } : page)));
  const failure = new Error('Metric listener failed');
  const onRequestMetric = vi.fn(({ method: reportedMethod, path }: { method: string; path: string }) => {
    if (reportedMethod === method || path === '/account') throw failure;
  });
  const client = createAuthFnClient({ fetch: fetchImpl, onRequestMetric });
  const loaded = await load(client);
  if (!loaded.ok) throw new Error('Consent did not load');
  expect(await client.decideOAuthConsent(loaded.data.params, 'approve')).toMatchObject({
    ok: true, data: { redirectTo: page.params.redirect_uri }
  });
  await expect(client.getAccountDetails()).rejects.toBe(failure);
  expect(onRequestMetric).toHaveBeenCalledTimes(3);
});

it('reports a fixed metric message for a failed consent request', async () => {
  const onRequestMetric = vi.fn();
  const fetchImpl: typeof fetch = async (url) => { throw new TypeError(`Could not load ${url}`); };
  const client = createAuthFnClient({ fetch: fetchImpl, onRequestMetric });
  await client.loadOAuthConsent(new URLSearchParams({ state: 'test-consent-state' }));
  await client.getAccountDetails();
  expect(onRequestMetric.mock.calls.map(([metric]) => metric.error)).toEqual([
    { message: 'AuthFn request failed before a response was received' },
    { name: 'TypeError', message: 'Could not load /auth/account' }
  ]);
});
