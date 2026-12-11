import { describe, expect, it } from 'vitest';
import { createTestServer } from './test-server.js';
import { cookieHeaderFromSetCookies, createGithubFetcher } from './social-test-fixtures.js';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import { authFnSocialOAuthPlugin } from '@authfn/social-oauth';
import type { AuthFnRuntimeConfig } from '../index.js';
import { createUser, markUserEmailVerified } from '../core/users.js';

describe('authfn github social oauth', () => {
  it('links to an existing verified local user and returns the handoff in JSON', async () => {
    const config: AuthFnRuntimeConfig = {
      database: memoryAdapter({ debug: false }),
      namespace: 'authfn',
      plugins: [
        authFnSocialOAuthPlugin()
      ],
      pluginRuntime: {
        socialOAuth: {
          fetcher: createGithubFetcher(),
          providers: {
            github: {
              clientId: 'github-client-id',
              clientSecret: 'github-client-secret',
              linkByVerifiedEmail: true
            }
          }
        }
      }
    };
    const auth = createTestServer(config);
    const user = await createUser(config, {
      primaryEmail: 'ada@example.com'
    });
    await markUserEmailVerified(config, user.id, new Date('2026-03-22T00:00:00.000Z'));

    const start = await auth.router.handle(
      new Request('https://account.example.com/auth/social/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'github',
          callbackMode: 'json',
          handoffMode: 'session-token'
        })
      })
    );
    expect(start.status).toBe(200);
    const startBody = await start.json();

    const callback = await auth.router.handle(
      new Request(
        `https://account.example.com/auth/social/callback/github?code=github_code&state=${encodeURIComponent(startBody.data.stateId)}`,
        { headers: { cookie: cookieHeaderFromSetCookies(start.headers.getSetCookie()) } }
      )
    );
    expect(callback.status).toBe(200);
    expect(callback.headers.get('location')).toBeNull();
    expect(callback.headers.getSetCookie()).toHaveLength(3);
    expect(await callback.json()).toEqual({
      ok: true,
      data: {
        linked: true,
        provider: 'github',
        session: expect.objectContaining({
          primaryEmail: 'ada@example.com',
          methods: ['oauth-github']
        }),
        handoff: expect.objectContaining({ type: 'session-token', token: expect.stringMatching(/^st_/) })
      },
      requestId: expect.any(String)
    });

    const linked = await config.database.findOne({
      model: 'oauth_accounts',
      where: [
        { field: 'provider', operator: 'eq', value: 'github' },
        { field: 'providerAccountId', operator: 'eq', value: '4242' }
      ],
      namespace: 'authfn'
    });
    expect(linked?.userId).toBe(user.id);
  });

  it('maps token exchange failures to canonical authfn errors without leaking secrets', async () => {
    const config: AuthFnRuntimeConfig = {
      database: memoryAdapter({ debug: false }),
      namespace: 'authfn',
      plugins: [
        authFnSocialOAuthPlugin()
      ],
      pluginRuntime: {
        socialOAuth: {
          fetcher: createGithubFetcher({ failTokenExchange: true }),
          providers: {
            github: {
              clientId: 'github-client-id',
              clientSecret: 'github-client-secret'
            }
          }
        }
      }
    };
    const auth = createTestServer(config);

    const start = await auth.router.handle(
      new Request('https://account.example.com/auth/social/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'github',
          callbackMode: 'json'
        })
      })
    );
    const startBody = await start.json();

    const callback = await auth.router.handle(
      new Request(
        `https://account.example.com/auth/social/callback/github?code=github_code&state=${encodeURIComponent(startBody.data.stateId)}`,
        { headers: { cookie: cookieHeaderFromSetCookies(start.headers.getSetCookie()) } }
      )
    );
    expect(callback.status).toBe(500);
    const body = await callback.json();
    expect(body.error.code).toBe('AUTHFN_INTERNAL_ERROR');
    expect(JSON.stringify(body)).not.toContain('github-client-secret');
  });

  it('maps provider rate limits to the canonical authfn rate-limited error', async () => {
    const config: AuthFnRuntimeConfig = {
      database: memoryAdapter({ debug: false }),
      namespace: 'authfn',
      plugins: [
        authFnSocialOAuthPlugin()
      ],
      pluginRuntime: {
        socialOAuth: {
          fetcher: createGithubFetcher({ rateLimited: true }),
          providers: {
            github: {
              clientId: 'github-client-id',
              clientSecret: 'github-client-secret'
            }
          }
        }
      }
    };
    const auth = createTestServer(config);

    const start = await auth.router.handle(
      new Request('https://account.example.com/auth/social/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'github',
          callbackMode: 'json'
        })
      })
    );
    const startBody = await start.json();

    const callback = await auth.router.handle(
      new Request(
        `https://account.example.com/auth/social/callback/github?code=github_code&state=${encodeURIComponent(startBody.data.stateId)}`,
        { headers: { cookie: cookieHeaderFromSetCookies(start.headers.getSetCookie()) } }
      )
    );
    expect(callback.status).toBe(429);
    expect((await callback.json()).error.code).toBe('AUTHFN_RATE_LIMITED');
  });

  it('supports first-class mobile handoff with a bearer-usable session token artifact', async () => {
    const config: AuthFnRuntimeConfig = {
      database: memoryAdapter({ debug: false }),
      namespace: 'authfn',
      plugins: [
        authFnSocialOAuthPlugin()
      ],
      pluginRuntime: {
        socialOAuth: {
          fetcher: createGithubFetcher(),
          providers: {
            github: {
              clientId: 'github-client-id',
              clientSecret: 'github-client-secret',
              allowlistedReturnTo: ['memotron://oauthsignembed']
            }
          }
        }
      }
    };
    const auth = createTestServer(config);

    const start = await auth.router.handle(
      new Request('https://account.example.com/auth/social/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'github',
          returnTo: 'memotron://oauthsignembed'
        })
      })
    );
    const startBody = await start.json();

    const callback = await auth.router.handle(
      new Request(
        `https://account.example.com/auth/social/callback/github?code=github_code&state=${encodeURIComponent(startBody.data.stateId)}`,
        { headers: { cookie: cookieHeaderFromSetCookies(start.headers.getSetCookie()) } }
      )
    );
    expect(callback.status).toBe(303);
    const location = callback.headers.get('location');
    expect(location).toBeTruthy();
    const redirectTarget = new URL(location!);
    expect(redirectTarget.protocol).toBe('memotron:');
    const fragment = new URLSearchParams(redirectTarget.hash.replace(/^#/, ''));
    expect(fragment.get('token')).toMatch(/^st_/);
    expect(fragment.get('sessionId')).toMatch(/^sess_/);
    expect(redirectTarget.searchParams.get('token')).toBeNull();
  });
});
