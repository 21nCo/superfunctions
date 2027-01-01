import { createAuthFnClient, createAuthFnOAuthConsentSource, type AuthFnOAuthConsentRequest } from '@authfn/client';
import { get } from 'svelte/store';
import { describe, expect, it, vi } from 'vitest';
import { createAuthFnOAuthConsentStore } from '../index.js';

const address = 'https://app.example.com';
const longScheme = 'com.example.' + 'a'.repeat(60);
const request: AuthFnOAuthConsentRequest = {
  client: { clientId: 'test-client', name: '<b>Example Client</b>' },
  resource: 'https://api.example.com',
  scopes: ['read', 'unknown'],
  params: { redirect_uri: address, client_id: 'test-client' },
  accountLabel: 'user@example.com',
  workspaces: [{ id: 'test-workspace', name: 'Docs' }]
};

const success = <T>(data: T) => ({ ok: true as const, data, requestId: 'test-request' });
const error = (code: string) => ({
  ok: false as const, error: { code, message: 'Test request failed', retryable: false }, requestId: 'test-request'
});

function setup(redirectUri = address, redirectTo = redirectUri + '?code=test-code') {
  const source = {
    load: vi.fn(async () => success({ ...request, params: { ...request.params, redirect_uri: redirectUri } })),
    decide: vi.fn(async (_params: Readonly<Record<string, string>>, _decision: 'approve' | 'deny') =>
      success({ redirectTo }))
  };
  const onRedirect = vi.fn();
  const onSignedOut = vi.fn();
  const store = createAuthFnOAuthConsentStore(source, {
    onRedirect,
    onSignedOut,
    describeResource: () => 'Files',
    describeScope: (scope) => scope === 'read' ? 'Read files' : undefined
  });
  return { store, source, onRedirect, onSignedOut };
}

describe('OAuth consent store with an app source', () => {
  it('loads app workspaces, keeps client text as data and describes every scope', async () => {
    const { store } = setup();
    const states: string[] = [];
    const unsubscribe = store.subscribe((state) => states.push(state.kind));
    expect(get(store)).toEqual({ kind: 'loading' });
    await store.load();
    unsubscribe();
    expect(states).toEqual(['loading', 'ready']);
    expect(get(store)).toMatchObject({
      kind: 'ready',
      view: {
        client: request.client,
        appName: 'Files',
        accountLabel: request.accountLabel,
        workspaces: request.workspaces,
        rights: [{ scope: 'read', label: 'Read files' }, { scope: 'unknown', label: 'unknown' }],
        redirect: { address, host: 'app.example.com', local: false }
      }
    });
    expect(get(store)).not.toHaveProperty('view.params');
  });

  it('sends one decision even if allow and deny are clicked while sending', async () => {
    const { store, source, onRedirect } = setup();
    await store.load();
    const pending = store.allow();
    expect(get(store)).toMatchObject({ kind: 'sending', decision: 'approve' });
    await Promise.all([store.allow(), store.deny(), store.load()]);
    await pending;
    expect(source.decide).toHaveBeenCalledExactlyOnceWith(request.params, 'approve');
    expect(source.load).toHaveBeenCalledOnce();
    expect(get(store)).toEqual({ kind: 'leaving' });
    expect(onRedirect).toHaveBeenCalledExactlyOnceWith(address + '?code=test-code');
  });

  it('hands over the denial address and records refusal', async () => {
    const redirectTo = address + '?error=access_denied';
    const { store, source, onRedirect } = setup(address, redirectTo);
    await store.load();
    await store.deny();
    expect(source.decide).toHaveBeenCalledExactlyOnceWith(request.params, 'deny');
    expect(get(store)).toEqual({ kind: 'refused' });
    expect(onRedirect).toHaveBeenCalledExactlyOnceWith(redirectTo);
  });

  it('retries after a dropped connection during load and decision', async () => {
    const { store, source, onRedirect } = setup();
    source.load.mockRejectedValueOnce(new TypeError('Connection lost'));
    source.decide.mockRejectedValueOnce(new TypeError('Connection lost'));
    await store.load();
    expect(get(store)).toMatchObject({ kind: 'fault', retryable: true });
    await store.load();
    expect(get(store)).toMatchObject({ kind: 'ready' });
    await store.allow();
    expect(get(store)).toMatchObject({ kind: 'fault', retryable: true });
    expect(onRedirect).not.toHaveBeenCalled();
    await store.allow();
    expect(source.decide).toHaveBeenCalledTimes(2);
    expect(get(store)).toEqual({ kind: 'leaving' });
  });

  it.each([
    'https://app.example.com.evil.test?code=test-code',
    'https://app.example.com@evil.test?code=test-code',
    'https://app.example.com/another-path?code=test-code',
    'https://app.example.com?code=test-code#fragment'
  ])('refuses a decision redirect to %s', async (target) => {
    const { store, source, onRedirect } = setup(address, target);
    await store.load();
    await store.allow();
    expect(get(store)).toMatchObject({ kind: 'fault', retryable: false });
    await store.allow();
    expect(source.decide).toHaveBeenCalledOnce();
    expect(onRedirect).not.toHaveBeenCalled();
  });

  it.each([
    ['http://127.0.0.1:8765/cb', '127.0.0.1:8765', undefined, true],
    ['http://[::1]:8765/cb', '[::1]:8765', undefined, true],
    ['http://localhost:8765/cb', 'localhost:8765', undefined, true],
    ['https://localhost.example.com/cb', 'localhost.example.com', undefined, false],
    ['com.example.app:/callback', undefined, 'com.example.app', false],
    [`${longScheme}:/callback`, undefined, longScheme, false],
    ['edge-tools.example.app:/callback', undefined, 'edge-tools.example.app', false],
    ['exampleapp://host.example/callback', undefined, 'exampleapp', false]
  ])('describes %s and accepts appended response parameters', async (uri, host, scheme, local) => {
    const { store, onRedirect } = setup(uri);
    await store.load();
    expect(get(store)).toMatchObject({ view: { redirect: { address: uri, local, ...(host ? { host } : { scheme }) } } });
    await store.allow();
    expect(onRedirect).toHaveBeenCalledWith(uri + '?code=test-code');
  });

  it.each([`app${'a'.repeat(64)}:/cb`, 'edge-tools:/cb'])('refuses the native scheme in %s', async (uri) => {
    const { store } = setup(uri);
    await store.load();
    expect(get(store)).toMatchObject({ kind: 'fault', code: 'invalid-request-data', retryable: false });
  });

  it.each([
    ['from=docs', '2&code=test-code'],
    ['from=docs', '&from=personal&code=test-code'],
    ['%3Fworkspace=docs', '&?workspace=personal&code=test-code']
  ])('protects the shown query %s from a suffix of %s', async (query, suffix) => {
    const uri = address + '/cb?' + query;
    const { store, onRedirect } = setup(uri, uri + suffix);
    await store.load();
    await store.allow();
    expect(get(store)).toMatchObject({ kind: 'fault', retryable: false });
    expect(onRedirect).not.toHaveBeenCalled();
  });

  it('marks a decision that can no longer be accepted as expired', async () => {
    const onRedirect = vi.fn();
    const source = { load: async () => success(request), decide: async () => error('invalid_request') };
    const consent = createAuthFnOAuthConsentStore(source, { onRedirect, onSignedOut: vi.fn() });
    await consent.load();
    await consent.deny();
    expect(get(consent)).toEqual({ kind: 'expired' });
    expect(onRedirect).not.toHaveBeenCalled();
  });

  it('reports a missing session and calls the signed-out handler', async () => {
    const onSignedOut = vi.fn();
    const store = createAuthFnOAuthConsentStore({
      load: async () => error('AUTHFN_SESSION_REVOKED'),
      decide: vi.fn()
    }, { onRedirect: vi.fn(), onSignedOut });
    await store.load();
    expect(get(store)).toEqual({ kind: 'signed-out' });
    expect(onSignedOut).toHaveBeenCalledOnce();
  });
});

it.each(['visible', 'opaque'])('opens the authorization request after a %s redirect', async (type) => {
  const redirect = type === 'visible' ? Response.redirect('https://login.example.com/') : Response.error();
  if (type === 'opaque') Object.defineProperty(redirect, 'type', { value: 'opaqueredirect' });
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(redirect);
  const baseUrl = 'https://auth.example.com/auth';
  const onRequestMetric = vi.fn();
  const client = createAuthFnClient({ baseUrl, fetch: fetchImpl, onRequestMetric });
  const onRedirect = vi.fn();
  const query = new URLSearchParams({ client_id: 'test-client', state: '#'.repeat(2100) });
  const store = createAuthFnOAuthConsentStore(
    createAuthFnOAuthConsentSource(client, query),
    { onRedirect, onSignedOut: vi.fn() }
  );
  await store.load();
  const authorizationUrl = `${baseUrl}/oauth/authorize?${query}`;
  expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(authorizationUrl, expect.objectContaining({ redirect: 'manual' }));
  expect(onRedirect).toHaveBeenCalledExactlyOnceWith(authorizationUrl);
  expect(onRequestMetric).toHaveBeenCalledWith(expect.objectContaining({
    url: baseUrl + '/oauth/authorize', path: '/oauth/authorize'
  }));
  expect(get(store)).toEqual({ kind: 'leaving' });
});

it('requires a fresh consent read after the cookie session changes', async () => {
  let csrf = 'test-first';
  const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => init?.method === 'GET'
    ? Response.json(success(request))
    : Response.json(success({ redirectTo: address + '?code=test-code' })));
  const client = createAuthFnClient({ cookieAccessor: () => `authfn.csrf=${csrf}`, fetch: fetchImpl });
  const onRedirect = vi.fn();
  const onSignedOut = vi.fn();
  const store = createAuthFnOAuthConsentStore(createAuthFnOAuthConsentSource(client, new URLSearchParams()), {
    onRedirect, onSignedOut
  });
  await store.load();
  csrf = 'test-second';
  await store.allow();
  expect(fetchImpl).toHaveBeenCalledOnce();
  expect(onRedirect).not.toHaveBeenCalled();
  expect(onSignedOut).toHaveBeenCalledOnce();
  expect(get(store)).toEqual({ kind: 'signed-out' });
  await store.load();
  await store.allow();
  expect(new Headers(fetchImpl.mock.calls[2][1]?.headers).get('x-authfn-csrf')).toBe(csrf);
  expect(get(store)).toEqual({ kind: 'leaving' });
});

it('can reload from the signed-out callback after a JSON 401', async () => {
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ error: 'unauthorized' }, { status: 401 }))
    .mockResolvedValueOnce(Response.json(success(request)));
  const client = createAuthFnClient({ fetch: fetchImpl });
  const store = createAuthFnOAuthConsentStore(createAuthFnOAuthConsentSource(client, new URLSearchParams()), {
    onRedirect: vi.fn(),
    onSignedOut: () => store.load()
  });
  await store.load();
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  expect(get(store)).toMatchObject({ kind: 'ready' });
});
