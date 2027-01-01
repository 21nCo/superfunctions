import { expect, it, vi } from 'vitest';
import {
  createProviderApp, ORIGIN, RESOURCES, RFC6749_CLIENT, setupProvider
} from '../../../oauth-provider/src/__tests__/harness.js';
import { createAuthFnClient, createAuthFnOAuthConsentModel, createAuthFnOAuthConsentSource, createAuthFnRegionalClient } from '../index.js';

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
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () =>
    Response.json({ error: 'temporarily_unavailable', error_description: 'Try later' }, {
      status: 503, headers: { 'retry-after': '25' }
    }));
  const client = createAuthFnRegionalClient({
    defaultRegionId: 'eu',
    resolveBaseUrl: (region) => `https://${region}.example.com/auth`,
    clientOptions: { fetch: fetchImpl }
  });
  const query = new URLSearchParams({ client_id: 'test-client' });
  const load = await client.loadOAuthConsent(query);
  const decide = await client.decideOAuthConsent({ client_id: 'test-client' }, 'deny');
  for (const result of [load, decide]) {
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'temporarily_unavailable', retryable: true, details: { status: 503, retryAfter: '25' } }
    });
  }
  expect(fetchImpl.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
    ['https://eu.example.com/auth/oauth/authorize?client_id=test-client', 'GET'],
    ['https://eu.example.com/auth/oauth/authorize', 'POST']
  ]);
  expect(await client.getAccountDetails()).toMatchObject({ error: { code: 'AUTHFN_INTERNAL_ERROR' } });
});
