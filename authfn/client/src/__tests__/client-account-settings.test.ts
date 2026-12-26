import { describe, expect, it } from 'vitest';
import { createTestServer } from './test-server.js';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import { generateTotp } from '../../../core/src/__tests__/helpers.js';
import type { AuthFnRuntimeConfig } from 'authfn';
import { authFnApiKeyPlugin } from '@authfn/api-keys';
import { authFnMultiRegionEnvironment, authFnMultiRegionPlugin } from '@authfn/multi-region';
import { authFnPasswordPlugin } from '@authfn/password';
import { authFnTwoFactorPlugin } from '@authfn/two-factor';
import { createAuthFnClient } from '../index.js';

const TEST_NOW = new Date('2026-03-25T00:00:00.000Z');
const TEST_2FA_KEY = Buffer.alloc(32, 7);
const ACCOUNT_EMAIL = 'bea@example.com';
const ACCOUNT_PASSWORD = 'Sup3rSecurePassphrase!';

function createClock(start: Date = TEST_NOW) {
  let current = new Date(start);
  return {
    now: () => new Date(current),
    advanceSeconds: (seconds: number) => {
      current = new Date(current.getTime() + (seconds * 1000));
    }
  };
}

function createAccountSettingsConfig(now: () => Date = () => TEST_NOW): AuthFnRuntimeConfig {
  return {
    database: memoryAdapter({ debug: false }),
    namespace: 'authfn',
    // API keys may only carry registered scopes.
    scopes: { docs: ['read'] },
    plugins: [
      authFnPasswordPlugin(),
      authFnApiKeyPlugin(),
      authFnTwoFactorPlugin()
    ],
    pluginRuntime: {
      apiKey: {
        now
      },
      twoFactor: {
        issuer: 'authfn-client-tests',
        now,
        recoveryCodeCount: 3,
        encryptionKeyResolver: () => TEST_2FA_KEY
      }
    }
  };
}

function createMultiRegionConfig(): AuthFnRuntimeConfig {
  return {
    database: memoryAdapter({ debug: false }),
    namespace: 'authfn',
    environment: authFnMultiRegionEnvironment({
      regions: [
        {
          regionId: 'us-east-1',
          authority: 'https://us.account.example.com',
          hosts: ['us.account.example.com'],
          cookie: {
            prefix: 'authfn-us'
          },
          oauth: {
            google: {
              clientId: 'us-google-client',
              scopes: ['openid', 'email', 'profile']
            }
          }
        },
        {
          regionId: 'eu-west-1',
          authority: 'https://eu.account.example.com',
          hosts: ['eu.account.example.com'],
          domain: '.example.com',
          cookie: {
            prefix: 'authfn-eu',
            sameSite: 'none'
          },
          oauth: {
            google: {
              clientId: 'eu-google-client',
              scopes: ['openid', 'email', 'profile']
            }
          }
        }
      ],
      lookupStore: {
        async get(key) {
          if (key !== 'authfn:region:ada@example.com') {
            return null;
          }
          return JSON.stringify({
            identifier: 'ada@example.com',
            userId: 'user_ada',
            regionId: 'eu-west-1',
            authority: 'https://eu.account.example.com',
            domain: '.example.com',
            createdAt: TEST_NOW.toISOString(),
            updatedAt: TEST_NOW.toISOString()
          });
        },
        async set() {
        },
        async setIfAbsent() {
          return { inserted: true };
        },
        async delete() {
        }
      }
    }),
    plugins: [
      authFnPasswordPlugin(),
      authFnMultiRegionPlugin()
    ],
    pluginRuntime: {}
  };
}

function createCookieJar() {
  const values = new Map<string, string>();

  return {
    header(): string {
      return Array.from(values.entries())
        .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
        .join('; ');
    },
    applySetCookies(cookies: string[]): void {
      for (const cookie of cookies) {
        const [pair] = cookie.split(';');
        const separatorIndex = pair.indexOf('=');
        const name = pair.slice(0, separatorIndex);
        const value = decodeURIComponent(pair.slice(separatorIndex + 1));
        if (value === '') {
          values.delete(name);
        } else {
          values.set(name, value);
        }
      }
    }
  };
}

function createClient(config: AuthFnRuntimeConfig, baseUrl: string) {
  const auth = createTestServer(config);
  const cookieJar = createCookieJar();

  const client = createAuthFnClient({
    baseUrl,
    cookieAccessor: () => cookieJar.header(),
    fetch: async (input, init) => {
      const headers = new Headers(init?.headers);
      const cookieHeader = cookieJar.header();
      if (cookieHeader) {
        headers.set('cookie', cookieHeader);
      }

      const response = await auth.router.handle(
        new Request(typeof input === 'string' ? input : input.toString(), {
          method: init?.method,
          headers,
          body: init?.body
        })
      );
      cookieJar.applySetCookies(response.headers.getSetCookie());
      return response;
    }
  });

  return {
    auth,
    client
  };
}

async function signUpAndEnroll(client: ReturnType<typeof createClient>['client']) {
  const signUp = await client.signUpWithPassword({
    email: ACCOUNT_EMAIL,
    password: ACCOUNT_PASSWORD
  });
  if (!signUp.ok) {
    throw new Error('sign-up should have succeeded');
  }

  const enrollment = await client.enableTwoFactor();
  if (!enrollment.ok) {
    throw new Error('2fa enrollment should have succeeded');
  }

  const confirm = await client.confirmTwoFactor({
    code: generateTotp(enrollment.data.secret, TEST_NOW)
  });
  return { enrollment, confirm };
}

describe('@authfn/client account-settings flows', () => {
  it('covers 2fa challenge/disable and the api key lifecycle via typed methods', async () => {
    const clock = createClock();
    const { auth, client } = createClient(
      createAccountSettingsConfig(clock.now),
      'https://account.example.com/auth'
    );

    const { enrollment, confirm } = await signUpAndEnroll(client);
    expect(confirm.ok).toBe(true);

    const signOut = await client.signOut();
    expect(signOut.ok).toBe(true);

    const gated = await client.signInWithPassword({
      email: ACCOUNT_EMAIL,
      password: ACCOUNT_PASSWORD
    });
    expect(gated.ok).toBe(false);
    if (gated.ok) {
      throw new Error('2fa-enabled sign-in should be gated');
    }
    expect(gated.error.code).toBe('AUTHFN_2FA_REQUIRED');

    clock.advanceSeconds(30);
    const challenge = await client.completeTwoFactorChallenge({
      challengeId: String(gated.error.details?.challengeId),
      code: generateTotp(enrollment.data.secret, clock.now())
    });
    expect(challenge.ok).toBe(true);
    if (challenge.ok) {
      expect(challenge.data.session.methods).toEqual(['password', 'two-factor']);
    }

    const createdKey = await client.createApiKey({
      name: 'playwright',
      scopes: ['docs:read']
    });
    expect(createdKey.ok).toBe(true);
    if (!createdKey.ok) {
      throw new Error('api key creation should have succeeded');
    }
    expect(createdKey.data.secret).toMatch(/^ak_/);

    const listedKeys = await client.listApiKeys();
    expect(listedKeys.ok).toBe(true);
    if (listedKeys.ok) {
      expect(listedKeys.data.keys).toEqual([
        expect.objectContaining({
          id: createdKey.data.keyId,
          displayPrefix: createdKey.data.secret.slice(0, 9),
          enabled: true,
          externalIdentity: null,
          status: 'active',
          scopes: ['docs:read']
        })
      ]);
      expect(listedKeys.data.nextCursor).toBeNull();
    }
    const secondKey = await client.createApiKey({ name: 'second' });
    const firstPage = await client.listApiKeys({ limit: 1 });
    if (!secondKey.ok || !firstPage.ok) {
      throw new Error('api key paging should have succeeded');
    }
    const secondPage = await client.listApiKeys({ limit: 1, cursor: firstPage.data.nextCursor ?? undefined });
    if (!secondPage.ok) {
      throw new Error('the second api key page should have succeeded');
    }
    expect([...firstPage.data.keys, ...secondPage.data.keys].map(({ id }) => id).sort())
      .toEqual([createdKey.data.keyId, secondKey.data.keyId].sort());
    expect(secondPage.data.nextCursor).toBeNull();

    const authenticated = await auth.provider.authenticate(
      new Request('https://account.example.com/demo/protected', {
        headers: {
          authorization: `Bearer ${createdKey.data.secret}`
        }
      })
    );
    expect(authenticated?.type).toBe('api-key');

    const revokedKey = await client.revokeApiKey({
      keyId: createdKey.data.keyId
    });
    expect(revokedKey.ok).toBe(true);

    clock.advanceSeconds(30);
    const disabled = await client.disableTwoFactor({
      code: generateTotp(enrollment.data.secret, clock.now())
    });
    expect(disabled.ok).toBe(true);
    if (disabled.ok) {
      expect(disabled.data.disabled).toBe(true);
    }
  });

  it('returns typed runtime and region lookup envelopes for multi-region routes', async () => {
    const { client } = createClient(createMultiRegionConfig(), 'https://us.account.example.com/auth');

    const runtime = await client.getEnvironment();
    expect(runtime.ok).toBe(true);
    if (runtime.ok) {
      expect(runtime.data.regionId).toBe('us-east-1');
      expect(runtime.data.cookie.prefix).toBe('authfn-us');
      expect(runtime.data.oauth.google?.clientId).toBe('us-google-client');
    }

    const lookup = await client.lookupRegion({
      identifier: 'ada@example.com'
    });
    expect(lookup.ok).toBe(true);
    if (lookup.ok) {
      expect(lookup.data.regionId).toBe('eu-west-1');
      expect(lookup.data.redirectTo).toBe('https://eu.account.example.com');
      expect(lookup.data.continueLocally).toBe(false);
    }
  });

  it('returns canonical failure envelopes for 2fa disable and social disconnect', async () => {
    const { client } = createClient(createAccountSettingsConfig(), 'https://account.example.com/auth');

    const { confirm } = await signUpAndEnroll(client);
    expect(confirm.ok).toBe(true);

    const disable = await client.disableTwoFactor({
      code: '000000'
    });
    expect(disable.ok).toBe(false);
    if (!disable.ok) {
      expect(disable.error.code).toBe('AUTHFN_2FA_INVALID_CODE');
    }

    const disconnectClient = createAuthFnClient({
      baseUrl: 'https://account.example.com/auth',
      fetch: async (input, init) => {
        expect(typeof input === 'string' ? input : input.toString()).toBe(
          'https://account.example.com/auth/social/disconnect/google'
        );
        expect(init?.method).toBe('POST');
        return new Response(
          JSON.stringify({
            ok: false,
            error: {
              code: 'AUTHFN_NOT_FOUND',
              message: 'Linked social account not found',
              retryable: false
            },
            requestId: 'req_disconnect'
          }),
          {
            status: 404,
            headers: {
              'content-type': 'application/json'
            }
          }
        );
      }
    });

    const disconnect = await disconnectClient.disconnectSocialAccount({
      provider: 'google'
    });
    expect(disconnect.ok).toBe(false);
    if (!disconnect.ok) {
      expect(disconnect.error.code).toBe('AUTHFN_NOT_FOUND');
    }
  });

  it('deletes the signed-in account via the typed client method', async () => {
    const { client } = createClient(createAccountSettingsConfig(), 'https://account.example.com/auth');

    const signUp = await client.signUpWithPassword({
      email: ACCOUNT_EMAIL,
      password: ACCOUNT_PASSWORD
    });
    expect(signUp.ok).toBe(true);

    const deletion = await client.deleteAccount();
    expect(deletion.ok).toBe(true);
    if (deletion.ok) {
      expect(deletion.data.deleted).toBe(true);
      expect(deletion.data.primaryEmail).toBe(ACCOUNT_EMAIL);
      expect(deletion.data.counts.users).toBe(1);
    }

    const session = await client.getSession();
    expect(session.ok).toBe(true);
    if (session.ok) {
      expect(session.data.session).toBeNull();
    }
  });
});
