import { createHash } from 'node:crypto';
import { authFnSocialOAuthPlugin, type SocialOAuthPluginConfig } from '@authfn/social-oauth';
import { describe, expect, it } from 'vitest';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import { AuthFnConfigError } from '../core/errors.js';
import type { AuthFnRuntimeConfig } from '../index.js';
import { cookieHeaderFromSetCookies, createGithubFetcher, createGoogleFetcher } from './social-test-fixtures.js';
import { createTestServer } from './test-server.js';

const ORIGIN = 'https://account.example.com';
const WEB_TARGET = 'https://app.example.com/post-auth';
const RELATIVE_TARGET = '/post-auth';
const NATIVE_TARGET = 'exampleapp://oauthsignin';
const REGION = 'test-region';
const VERIFIER = 'test-browser-verifier'.padEnd(64, 'v');
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');
const providers = ['google', 'github'] as const;
type Provider = (typeof providers)[number] | 'apple';

const fetchers = {
  google: createGoogleFetcher(),
  github: createGithubFetcher(),
  apple: async (url: string) => {
    if (url !== 'https://appleid.apple.com/auth/token') {
      throw new Error(`unexpected fetch: ${url}`);
    }
    return Response.json({ access_token: 'test-apple-access-token' });
  }
};

function setup(provider: Provider, input: {
  options?: SocialOAuthPluginConfig;
  hooks?: AuthFnRuntimeConfig['hooks'];
  now?: () => Date;
} = {}) {
  const database = memoryAdapter({ debug: false });
  const auth = createTestServer({
    database,
    environment: { resolve: () => ({ issuer: ORIGIN, baseUrl: ORIGIN, regionId: REGION }) },
    hooks: input.hooks,
    plugins: [authFnSocialOAuthPlugin(input.options)],
    pluginRuntime: {
      socialOAuth: {
        now: input.now,
        fetcher: fetchers[provider],
        providers: {
          [provider]: {
            clientId: `test-${provider}-client-id`,
            clientSecret: `test-${provider}-client-secret`,
            allowlistedReturnTo: [WEB_TARGET, RELATIVE_TARGET, NATIVE_TARGET],
            ...(provider === 'apple' && {
              profileResolver: () => ({
                providerAccountId: 'test-apple-user',
                email: 'apple-user@example.com',
                emailVerified: true
              })
            })
          }
        }
      }
    }
  });
  const post = (path: string, body: Record<string, unknown>) => auth.router.handle(new Request(`${ORIGIN}/auth/social/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  }));
  return {
    start: (body: Record<string, unknown>) => post('start', { provider, ...body }),
    async callback(start: Response, { sameBrowser = true, includeCode = true } = {}) {
      expect(start.status).toBe(200);
      const { data: { stateId } } = await start.clone().json();
      const params = new URLSearchParams({ state: stateId });
      if (includeCode) params.set('code', 'test-provider-code');
      const headers = new Headers();
      if (sameBrowser) headers.set('cookie', cookieHeaderFromSetCookies(start.headers.getSetCookie()));
      const path = `${ORIGIN}/auth/social/callback/${provider}`;
      if (provider === 'apple') {
        return auth.router.handle(new Request(path, { method: 'POST', headers, body: params }));
      }
      return auth.router.handle(new Request(`${path}?${params}`, { headers }));
    },
    exchange: (code: string, verifier = VERIFIER) => post('handoff/exchange', { code, verifier }),
    count: (model: 'oauth_states' | 'sessions') => database.count({ model, namespace: 'authfn' })
  };
}

function expectNoSessionCookies(response: Response) {
  expect(response.headers.getSetCookie().some((cookie) => /\.(?:session|csrf)=/.test(cookie))).toBe(false);
}

function readWebReturn(response: Response, returnTo: string, expected: 'cookie' | 'code' | `AUTHFN_${string}`) {
  expect(response.status).toBe(303);
  const rawLocation = response.headers.get('location')!;
  const location = new URL(rawLocation, ORIGIN);
  const target = new URL(returnTo, ORIGIN);
  expect(rawLocation.startsWith('/')).toBe(returnTo.startsWith('/'));
  expect(`${location.origin}${location.pathname}`).toBe(`${target.origin}${target.pathname}`);
  const fragment = new URLSearchParams(location.hash.slice(1));
  const code = fragment.get('token');
  expect(location.searchParams.has('token')).toBe(false);
  for (const params of [location.searchParams, fragment]) {
    for (const [key, value] of params) {
      expect(key).not.toMatch(/^(?:session(?:_?(?:id|token))?|csrf(?:_?token)?)$/i);
      expect(value).not.toMatch(/^(?:st_|sess_|csrf_)/);
      if (value.startsWith('shc_')) expect([expected, key]).toEqual(['code', 'token']);
    }
  }
  if (expected === 'code') {
    expect(location.searchParams.has('auth_error_code')).toBe(false);
    expect(fragment.get('handoff')).toBe('code');
    expect(fragment.get('regionId')).toBe(REGION);
    expect(code).toMatch(/^shc_/);
    expect(response.headers.getSetCookie()).toEqual([]);
    return fragment;
  }
  expect(fragment.has('token')).toBe(false);
  expect(fragment.has('handoff')).toBe(false);
  if (expected === 'cookie') {
    expect(location.searchParams.has('auth_error_code')).toBe(false);
    expect(response.headers.getSetCookie()).toEqual(expect.arrayContaining([
      expect.stringContaining('.session='),
      expect.stringMatching(/oauth_binding\..*Max-Age=0/i)
    ]));
  } else {
    expect(location.searchParams.get('auth_error_code')).toBe(expected);
    expectNoSessionCookies(response);
  }
  return fragment;
}

describe.each(providers)('%s web OAuth return', (provider) => {
  it.each([
    { returnTo: WEB_TARGET, explicitMode: true },
    { returnTo: RELATIVE_TARGET, explicitMode: false }
  ])('requires a challenge before storing state for $returnTo (explicit mode: $explicitMode)', async ({ returnTo, explicitMode }) => {
    const flow = setup(provider, explicitMode ? {} : { options: { defaultHandoffMode: 'session-token' } });
    const response = await flow.start({ returnTo, ...(explicitMode ? { handoffMode: 'session-token' } : {}) });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: 'AUTHFN_VALIDATION_ERROR', details: { field: 'handoffChallenge' } }
    });
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(await flow.count('oauth_states')).toBe(0);
  });

  it.each([
    { returnTo: WEB_TARGET, handoff: {} },
    { returnTo: RELATIVE_TARGET, handoff: { handoffMode: 'none' } }
  ])('binds the cookie callback for $returnTo to the starting browser', async ({ returnTo, handoff }) => {
    const flow = setup(provider);
    const started = await flow.start({ returnTo, ...handoff });
    const wrongBrowser = await flow.callback(started, { sameBrowser: false });
    readWebReturn(wrongBrowser, returnTo, 'AUTHFN_OAUTH_STATE_INVALID');
    expect(await flow.count('sessions')).toBe(0);
    readWebReturn(await flow.callback(started), returnTo, 'cookie');
    expect(await flow.count('sessions')).toBe(1);
  });

  it.each([WEB_TARGET, RELATIVE_TARGET])('returns a code for %s and issues one session to its verifier holder', async (returnTo) => {
    const flow = setup(provider, { options: { allowWebSessionTokenHandoff: false } });
    const started = await flow.start({ returnTo, handoffMode: 'session-token', handoffChallenge: CHALLENGE });
    expect(started.headers.getSetCookie()).toEqual([]);
    const completed = await flow.callback(started, { sameBrowser: false });
    const code = readWebReturn(completed, returnTo, 'code').get('token')!;
    expect(await flow.count('sessions')).toBe(0);

    const wrongVerifier = await flow.exchange(code, 'test-other-browser'.padEnd(64, 'v'));
    expect(await wrongVerifier.json()).toMatchObject({ error: { code: 'AUTHFN_OAUTH_STATE_INVALID' } });
    expect(await flow.count('sessions')).toBe(0);
    const redeemed = await flow.exchange(code);
    expect(redeemed.status).toBe(200);
    expect(await redeemed.json()).toMatchObject({
      data: { session: { id: expect.stringMatching(/^sess_/) }, handoff: { token: expect.stringMatching(/^st_/) } }
    });
    expect(redeemed.headers.get('location')).toBeNull();
    expect(redeemed.headers.getSetCookie()).toEqual([]);
    const replay = await flow.exchange(code);
    expect(await replay.json()).toMatchObject({ error: { code: 'AUTHFN_OAUTH_STATE_REPLAYED' } });
    expect(await flow.count('sessions')).toBe(1);
  });

  it.each([undefined, 30])('refuses a code past its lifetime (configured seconds: %s)', async (ttl) => {
    let clock = Date.now();
    const flow = setup(provider, { options: { handoffCodeTtlSeconds: ttl }, now: () => new Date(clock) });
    const startBody = { returnTo: WEB_TARGET, handoffMode: 'session-token', handoffChallenge: CHALLENGE };
    const first = await flow.callback(await flow.start(startBody));
    const second = await flow.callback(await flow.start(startBody));
    const firstCode = readWebReturn(first, WEB_TARGET, 'code').get('token')!;
    const secondCode = readWebReturn(second, WEB_TARGET, 'code').get('token')!;
    clock += ((ttl ?? 60) * 1000) - 1;
    expect((await flow.exchange(firstCode)).status).toBe(200);
    clock += 2;
    const expired = await flow.exchange(secondCode);
    expect(await expired.json()).toMatchObject({ error: { code: 'AUTHFN_OAUTH_STATE_REPLAYED' } });
    expect(await flow.count('sessions')).toBe(1);
  });

  it('returns a web error without handoff material when a challenged flow fails', async () => {
    const flow = setup(provider);
    const start = await flow.start({ returnTo: RELATIVE_TARGET, handoffMode: 'session-token', handoffChallenge: CHALLENGE });
    readWebReturn(await flow.callback(start, { includeCode: false }), RELATIVE_TARGET, 'AUTHFN_VALIDATION_ERROR');
    expect(await flow.count('sessions')).toBe(0);
  });

  it('refuses a hook changing a cookie callback into a web session-token redirect', async () => {
    const flow = setup(provider, {
      hooks: {
        afterOAuthCallback: async (_ctx, completion) => {
          completion.redirectTo = RELATIVE_TARGET;
          completion.handoffMode = 'session-token';
        }
      }
    });
    const start = await flow.start({ returnTo: WEB_TARGET, handoffMode: 'none' });
    readWebReturn(await flow.callback(start), WEB_TARGET, 'AUTHFN_VALIDATION_ERROR');
  });

  it('refuses a hook converting a JSON handoff into a web redirect even with a challenge', async () => {
    const flow = setup(provider, {
      hooks: {
        afterOAuthCallback: async (_ctx, completion) => {
          completion.callbackMode = 'redirect';
          completion.redirectTo = WEB_TARGET;
        }
      }
    });
    const start = await flow.start({ callbackMode: 'json', handoffMode: 'session-token', handoffChallenge: CHALLENGE });
    const callback = await flow.callback(start);
    expect(callback.status).toBe(400);
    const body = await callback.json();
    expect(body).toMatchObject({ error: { code: 'AUTHFN_VALIDATION_ERROR' } });
    expect(body.data).toBeUndefined();
    expect(callback.headers.get('location')).toBeNull();
    expectNoSessionCookies(callback);
  });
});

it('issues an Apple form POST handoff code that the starting browser can exchange', async () => {
  const flow = setup('apple');
  const start = await flow.start({ returnTo: WEB_TARGET, handoffMode: 'session-token', handoffChallenge: CHALLENGE });
  const code = readWebReturn(await flow.callback(start, { sameBrowser: false }), WEB_TARGET, 'code').get('token')!;
  expect(await flow.count('sessions')).toBe(0);
  expect((await flow.exchange(code)).status).toBe(200);
});

it('keeps native session-token redirects available to shells that opt out of browser cookies', async () => {
  const flow = setup('github', { options: { bindBrowserState: false } });
  const start = await flow.start({ returnTo: NATIVE_TARGET });
  expect(start.headers.getSetCookie()).toEqual([]);
  const callback = await flow.callback(start, { sameBrowser: false });
  expect(callback.status).toBe(303);
  const location = new URL(callback.headers.get('location')!);
  expect(location.protocol).toBe('exampleapp:');
  expect(new URLSearchParams(location.hash.slice(1)).get('token')).toMatch(/^st_/);
});

it('rejects the removed factory opt-in and lifetimes over 300 seconds', () => {
  const legacyOptIn = () => authFnSocialOAuthPlugin({
    // @ts-expect-error Legacy JavaScript or an old compiled host can still pass true at runtime.
    allowWebSessionTokenHandoff: true
  });
  expect(legacyOptIn).toThrow(AuthFnConfigError);
  expect(legacyOptIn).toThrow(/Migrating to 0\.3/);
  expect(() => authFnSocialOAuthPlugin({ handoffCodeTtlSeconds: 301 })).toThrow(AuthFnConfigError);
  expect(() => authFnSocialOAuthPlugin({ allowWebSessionTokenHandoff: false, bindBrowserState: false })).not.toThrow();
});
