import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createTestServer } from './test-server.js';
import { cookieHeaderFromSetCookies, createGoogleFetcher } from './social-test-fixtures.js';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import { authFnSocialOAuthPlugin } from '@authfn/social-oauth';
import type { AuthFnEvent, AuthFnRuntimeConfig } from '../index.js';
import { createUser, markUserEmailVerified } from '../core/users.js';
import { upsertOAuthAccount } from '../core/oauth-accounts.js';

function createConfig(overrides: Partial<AuthFnRuntimeConfig> = {}): AuthFnRuntimeConfig {
  return {
    database: memoryAdapter({ debug: false }),
    namespace: 'authfn',
    plugins: [
      authFnSocialOAuthPlugin()
    ],
    pluginRuntime: {
      socialOAuth: {
        fetcher: createGoogleFetcher(),
        providers: {
          google: {
            clientId: 'google-client-id',
            clientSecret: 'google-client-secret',
            allowlistedReturnTo: [
              'https://app.example.com/post-auth',
              'https://app.example.com/post-auth#tab=settings',
              'https://app.example.com/alternate-post-auth'
            ]
          }
        }
      }
    },
    ...overrides
  };
}

async function completeGoogleSignIn(auth: ReturnType<typeof createTestServer>, start: Response) {
  const { data: { stateId } } = await start.clone().json();
  return auth.router.handle(new Request(
    `https://account.example.com/auth/social/callback/google?code=abc123&state=${encodeURIComponent(stateId)}`,
    { headers: { cookie: cookieHeaderFromSetCookies(start.headers.getSetCookie()) } }
  ));
}

describe('social OAuth persistence bounds', () => {
  it('rejects oversized provider account IDs in the direct upsert helper', async () => {
    const config = createConfig();

    await expect(upsertOAuthAccount(config, {
      userId: 'user_1',
      provider: 'google',
      providerAccountId: 'p'.repeat(256),
      connectionId: 'soc_google_fixed'
    })).rejects.toMatchObject({
      code: 'AUTHFN_VALIDATION_ERROR',
      details: { fieldName: 'providerAccountId', maxLength: 255 }
    });
    await expect(upsertOAuthAccount(config, {
      userId: 'user_1',
      provider: 'google',
      providerAccountId: 'provider-account',
      connectionId: 'c'.repeat(769)
    })).rejects.toMatchObject({
      code: 'AUTHFN_VALIDATION_ERROR',
      details: { fieldName: 'connectionId', maxLength: 768 }
    });
    await expect(upsertOAuthAccount(config, {
      userId: 'u'.repeat(256),
      provider: 'google',
      providerAccountId: 'provider-account',
      connectionId: 'soc_google_fixed'
    })).rejects.toMatchObject({
      code: 'AUTHFN_VALIDATION_ERROR',
      details: { fieldName: 'userId', maxLength: 255 }
    });
    await expect(config.database.count({
      model: 'oauth_accounts',
      namespace: 'authfn'
    })).resolves.toBe(0);
  });

  it('preserves an unchanged legacy user ID on an existing OAuth account', async () => {
    const config = createConfig();
    const legacyUserId = 'legacy-user-'.padEnd(300, 'x');
    const now = new Date();
    await config.database.create({
      model: 'oauth_accounts',
      namespace: 'authfn',
      data: {
        id: 'oauth_legacy',
        userId: legacyUserId,
        provider: 'google',
        providerAccountId: 'legacy-provider-account',
        connectionId: 'legacy-connection',
        createdAt: now,
        updatedAt: now
      }
    });

    const account = await upsertOAuthAccount(config, {
      userId: legacyUserId,
      provider: 'google',
      providerAccountId: 'legacy-provider-account',
      connectionId: 'legacy-connection'
    });

    expect(account.userId).toBe(legacyUserId);
  });

  it('creates a new OAuth account for a persisted legacy user ID', async () => {
    const config = createConfig();
    const legacyUserId = 'legacy-user-'.padEnd(300, 'x');
    const now = new Date();
    await config.database.create({
      model: 'users',
      namespace: 'authfn',
      data: {
        id: legacyUserId,
        primaryEmail: 'legacy-oauth@example.com',
        createdAt: now,
        updatedAt: now
      }
    });

    const account = await upsertOAuthAccount(config, {
      userId: legacyUserId,
      provider: 'google',
      providerAccountId: 'new-provider-account',
      connectionId: 'soc_google_legacy_new'
    });

    expect(account.userId).toBe(legacyUserId);
    await expect(config.database.findOne({
      model: 'oauth_accounts',
      namespace: 'authfn',
      where: [{ field: 'id', operator: 'eq', value: account.id }]
    })).resolves.toMatchObject({ userId: legacyUserId });
  });

  it('preserves an existing legacy provider account ID through callback lookup', async () => {
    const providerAccountId = 'legacy-provider-'.padEnd(300, 'x');
    const config = createConfig({
      pluginRuntime: {
        socialOAuth: {
          fetcher: createGoogleFetcher(providerAccountId),
          providers: {
            google: {
              clientId: 'google-client-id',
              clientSecret: 'google-client-secret'
            }
          }
        }
      }
    });
    const user = await createUser(config, { primaryEmail: 'legacy-provider@example.com' });
    const now = new Date();
    await config.database.create({
      model: 'oauth_accounts',
      namespace: 'authfn',
      data: {
        id: 'oauth_legacy_provider',
        userId: user.id,
        provider: 'google',
        providerAccountId,
        connectionId: 'legacy-provider-connection',
        email: user.primaryEmail,
        profile: null,
        createdAt: now,
        updatedAt: now
      }
    });
    const auth = createTestServer(config);
    const start = await auth.router.handle(new Request(
      'https://account.example.com/auth/social/start',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'google', callbackMode: 'json' })
      }
    ));
    const callback = await completeGoogleSignIn(auth, start);

    expect(callback.status).toBe(200);
    const preserved = await config.database.findOne({
      model: 'oauth_accounts',
      namespace: 'authfn',
      where: [
        { field: 'provider', operator: 'eq', value: 'google' },
        { field: 'providerAccountId', operator: 'eq', value: providerAccountId }
      ]
    });
    expect(preserved).toMatchObject({
      id: 'oauth_legacy_provider',
      userId: user.id,
      providerAccountId,
      connectionId: 'legacy-provider-connection'
    });
  });
});

describe('authfn google social oauth', () => {
  it('completes start/callback redirect flow and rejects replayed state and disallowed returns', async () => {
    const config = createConfig();
    const auth = createTestServer(config);

    const start = await auth.router.handle(
      new Request('https://account.example.com/auth/social/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'google',
          returnTo: 'https://app.example.com/post-auth'
        })
      })
    );
    expect(start.status).toBe(200);
    const startBody = await start.clone().json();
    expect(startBody).toEqual({
      ok: true,
      data: {
        provider: 'google',
        redirectTo: expect.stringContaining('https://accounts.google.com/o/oauth2/v2/auth'),
        stateId: expect.any(String),
        expiresAt: expect.any(String)
      },
      requestId: expect.any(String)
    });

    const callback = await completeGoogleSignIn(auth, start);
    expect(callback.status).toBe(303);
    expect(callback.headers.get('location')).toBe('https://app.example.com/post-auth');
    expect(callback.headers.getSetCookie()).toHaveLength(3);

    const linkedAccount = await config.database.findOne?.({
      model: 'oauth_accounts',
      where: [
        { field: 'provider', operator: 'eq', value: 'google' },
        { field: 'providerAccountId', operator: 'eq', value: 'google-user-01' }
      ],
      namespace: 'authfn'
    });
    expect(linkedAccount?.email).toBe('ada@example.com');
    expect(linkedAccount?.connectionId).toMatch(/^soc_google_[a-f0-9]{64}$/);

    const replay = await completeGoogleSignIn(auth, start);
    expect(replay.status).toBe(303);
    const replayRedirect = new URL(replay.headers.get('location')!);
    expect(replayRedirect.origin + replayRedirect.pathname).toBe('https://app.example.com/post-auth');
    expect(replayRedirect.searchParams.get('auth_error')).toBe('oauth_callback_failed');
    expect(replayRedirect.searchParams.get('auth_error_code')).toBe('AUTHFN_OAUTH_STATE_REPLAYED');
    expect(replayRedirect.searchParams.get('auth_provider')).toBe('google');
    expect(replayRedirect.searchParams.get('auth_request_id')).toEqual(expect.any(String));

    const invalidReturnTo = await auth.router.handle(
      new Request('https://account.example.com/auth/social/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'google',
          returnTo: 'https://evil.example.com/callback'
        })
      })
    );
    expect(invalidReturnTo.status).toBe(400);
    expect((await invalidReturnTo.json()).error.code).toBe('AUTHFN_REDIRECT_URI_DISALLOWED');
  });

  it('rejects provider account identifiers that exceed the database key limit', async () => {
    const auth = createTestServer(createConfig({
      pluginRuntime: {
        socialOAuth: {
          fetcher: createGoogleFetcher('g'.repeat(256)),
          providers: {
            google: {
              clientId: 'google-client-id',
              clientSecret: 'google-client-secret',
              allowlistedReturnTo: ['https://app.example.com/post-auth']
            }
          }
        }
      }
    }));

    const start = await auth.router.handle(new Request(
      'https://account.example.com/auth/social/start',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'google',
          returnTo: 'https://app.example.com/post-auth'
        })
      }
    ));
    const callback = await completeGoogleSignIn(auth, start);

    expect(callback.status).toBe(303);
    const redirect = new URL(callback.headers.get('location')!);
    expect(redirect.searchParams.get('auth_error_code')).toBe('AUTHFN_VALIDATION_ERROR');
  });

  it('allows afterOAuthCallback hooks to transform an allowlisted redirect target', async () => {
    const auth = createTestServer(createConfig({
      hooks: {
        afterOAuthCallback: async (_ctx, payload) => {
          payload.redirectTo = 'https://app.example.com/alternate-post-auth';
        }
      }
    }));

    const start = await auth.router.handle(
      new Request('https://account.example.com/auth/social/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'google',
          returnTo: 'https://app.example.com/post-auth'
        })
      })
    );
    const callback = await completeGoogleSignIn(auth, start);
    expect(callback.status).toBe(303);
    expect(callback.headers.get('location')).toBe('https://app.example.com/alternate-post-auth');
  });

  /**
   * Starts a session-token flow to exampleapp://oauthsignin whose
   * afterOAuthCallback hook moves the target, and completes the callback.
   */
  async function callbackWithHookTarget(input: {
    hookTarget: string;
    handoffChallenge?: boolean;
  }) {
    let hookRuns = 0;
    const config = createConfig({
      hooks: {
        afterOAuthCallback: async (_ctx, payload) => {
          hookRuns += 1;
          payload.redirectTo = input.hookTarget;
        }
      }
    });
    (config.pluginRuntime!.socialOAuth as { providers: { google: { allowlistedReturnTo: string[] } } })
      .providers.google.allowlistedReturnTo.push('exampleapp://oauthsignin');
    const auth = createTestServer(config);
    const verifier = 'test-verifier-'.padEnd(64, 'v');
    const start = await auth.router.handle(new Request('https://account.example.com/auth/social/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: 'google',
        returnTo: 'exampleapp://oauthsignin',
        handoffMode: 'session-token',
        ...(input.handoffChallenge
          ? { handoffChallenge: createHash('sha256').update(verifier).digest('base64url') }
          : {})
      })
    }));
    expect(start.status).toBe(200);
    const callback = await completeGoogleSignIn(auth, start);
    return { callback, hookRuns };
  }

  it('checks the handoff policy again when afterOAuthCallback moves a session-token flow to a web target', async () => {
    const { callback, hookRuns } = await callbackWithHookTarget({
      hookTarget: 'https://app.example.com/post-auth'
    });
    expectRefusedAfterHook(callback, hookRuns, 'AUTHFN_VALIDATION_ERROR');
    expect(callback.headers.get('location')).not.toContain('token=');
  });

  it('checks the allowlist again when afterOAuthCallback moves a handoff-code flow', async () => {
    const { callback, hookRuns } = await callbackWithHookTarget({
      hookTarget: 'https://unlisted.example/steal',
      handoffChallenge: true
    });
    expectRefusedAfterHook(callback, hookRuns, 'AUTHFN_REDIRECT_URI_DISALLOWED');
    expect(callback.headers.get('location')).not.toContain('unlisted.example');
  });

  it('preserves code-only handoff when afterOAuthCallback moves a native flow to a web target', async () => {
    const { callback, hookRuns } = await callbackWithHookTarget({
      hookTarget: 'https://app.example.com/post-auth',
      handoffChallenge: true
    });
    expect(hookRuns).toBe(1);
    expect(callback.status).toBe(303);
    expect(callback.headers.get('location')).toMatch(/^https:\/\/app\.example\.com\/post-auth#token=shc_.*&handoff=code/);
    expect(callback.headers.getSetCookie()).toEqual([]);
  });

  it('links verified Google OAuth to an existing verified same-email user through account linking policy', async () => {
    const events: AuthFnEvent[] = [];
    const config = createConfig({
      accountLinking: {
        oauthByVerifiedEmail: {
          providers: ['google']
        }
      },
      observability: {
        events: {
          emit: (event) => events.push(event)
        }
      }
    });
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
          provider: 'google',
          callbackMode: 'json'
        })
      })
    );
    const callback = await completeGoogleSignIn(auth, start);

    expect(callback.status).toBe(200);
    const body = await callback.json();
    expect(body.data.session.actorId).toBe(user.id);
    expect(body.data.session.methods).toEqual(['oauth-google']);
    const linkedAccount = await config.database.findOne?.({
      model: 'oauth_accounts',
      where: [
        { field: 'provider', operator: 'eq', value: 'google' },
        { field: 'providerAccountId', operator: 'eq', value: 'google-user-01' }
      ],
      namespace: 'authfn'
    });
    expect(linkedAccount?.userId).toBe(user.id);
    expect(events.some((event) => event.type === 'authfn.account_linked')).toBe(true);
  });

  it('emits account-linking conflict when same-email OAuth is not verified enough to link', async () => {
    const events: AuthFnEvent[] = [];
    const config = createConfig({
      accountLinking: {
        oauthByVerifiedEmail: {
          providers: ['google']
        }
      },
      observability: {
        events: {
          emit: (event) => events.push(event)
        }
      }
    });
    const auth = createTestServer(config);
    await createUser(config, {
      primaryEmail: 'ada@example.com'
    });

    const start = await auth.router.handle(
      new Request('https://account.example.com/auth/social/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'google',
          callbackMode: 'json'
        })
      })
    );
    const callback = await completeGoogleSignIn(auth, start);

    const body = await callback.json();
    expect(body.error.code).toBe('AUTHFN_CONFLICT');
    expect(callback.status).toBe(409);
    expect(events.some((event) => event.type === 'authfn.account_linking.conflict')).toBe(true);
  });

  it('preserves existing fragment params when appending a web handoff code', async () => {
    const auth = createTestServer(createConfig());

    const start = await auth.router.handle(
      new Request('https://account.example.com/auth/social/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'google',
          returnTo: 'https://app.example.com/post-auth#tab=settings',
          handoffMode: 'session-token',
          handoffChallenge: createHash('sha256').update('test-verifier-'.padEnd(64, 'v')).digest('base64url')
        })
      })
    );
    const callback = await completeGoogleSignIn(auth, start);

    expect(callback.status).toBe(303);
    const location = callback.headers.get('location');
    expect(location).toBeTruthy();
    const redirectTarget = new URL(location!);
    const fragment = new URLSearchParams(redirectTarget.hash.slice(1));
    expect(fragment.get('tab')).toBe('settings');
    expect(fragment.get('token')).toMatch(/^shc_/);
    expect(fragment.get('sessionId')).toBeNull();
  });
});

/**
 * The callback reached afterOAuthCallback, then refused the hook's target:
 * the browser goes back to the original target with the given error code and
 * no session cookie.
 */
function expectRefusedAfterHook(callback: Response, hookRuns: number, errorCode: string): void {
  expect(hookRuns).toBe(1);
  expect(callback.status).toBe(303);
  const location = new URL(callback.headers.get('location')!);
  expect(`${location.protocol}//${location.host}`).toBe('exampleapp://oauthsignin');
  expect(location.searchParams.get('auth_error')).toBe('oauth_callback_failed');
  expect(location.searchParams.get('auth_error_code')).toBe(errorCode);
  expect(callback.headers.getSetCookie().some((cookie) => cookie.includes('session'))).toBe(false);
}
