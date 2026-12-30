import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from './test-server.js';
import { cookieHeaderFromSetCookies, createGoogleFetcher } from './social-test-fixtures.js';
import { memoryAdapter } from '../../../../packages/db/src/testing/index.js';
import { createMemoryAtomicKVStore } from '../../../../packages/db/src/adapters/memory/stores.js';
import { authFnEmailOtpPlugin } from '@authfn/email-otp';
import {
  authFnMultiRegionEnvironment,
  authFnMultiRegionPlugin,
  type AuthFnRegionLookupRecord
} from '@authfn/multi-region';
import { authFnPasswordPlugin } from '@authfn/password';
import { authFnSocialOAuthPlugin } from '@authfn/social-oauth';
import type { ConditionalKVStoreAdapter, KVStoreAdapter } from '@superfunctions/db';
import type { AuthFnDeliveryRequest, AuthFnPlugin, AuthFnRuntimeConfig } from '../index.js';
import { findUserByPrimaryEmail } from '../core/users.js';
import { buildLookupResult, lookupRegionByIdentifier, registerUserRegion, releaseRegisteredRegionLookup } from '../core/regions.js';
import { getLatestOtpChallenge } from '../core/verifications.js';
import { signUpWithPassword } from '../core/passwords.js';
import { AuthFnConflictError } from '../core/errors.js';
import { deleteAccountForUser } from '../core/account.js';

function createLookupStore(
  records: Map<string, AuthFnRegionLookupRecord>,
  lookupCalls?: string[]
): ConditionalKVStoreAdapter {
  return {
    async get(key) {
      const identifier = identifierFromLookupKey(key);
      lookupCalls?.push(key);
      const record = records.get(identifier);
      return record ? JSON.stringify(record) : null;
    },
    async set(input) {
      const record = JSON.parse(input.value) as AuthFnRegionLookupRecord;
      records.set(identifierFromLookupKey(input.key), record);
    },
    async setIfAbsent(input) {
      const identifier = identifierFromLookupKey(input.key);
      const existing = records.get(identifier);
      if (existing) {
        return { inserted: false, existing: JSON.stringify(existing) };
      }
      records.set(identifier, JSON.parse(input.value) as AuthFnRegionLookupRecord);
      return { inserted: true };
    },
    async delete(key) {
      records.delete(identifierFromLookupKey(key));
    }
  };
}

function identifierFromLookupKey(key: string): string {
  return key.replace(/^authfn:region:/, '');
}

describe('authfn multi-region plugin', () => {
  it('rejects oversized user IDs before registering a region profile', async () => {
    const database = memoryAdapter({ debug: false });
    await expect(registerUserRegion(
      { database, namespace: 'authfn' },
      { regions: [] },
      {
        user: { id: 'u'.repeat(256), primaryEmail: 'ada@example.com' },
        environment: {
          issuer: 'https://account.example.com',
          baseUrl: 'https://account.example.com',
          regionId: 'us-east-1'
        }
      }
    )).rejects.toMatchObject({
      code: 'AUTHFN_VALIDATION_ERROR',
      details: { fieldName: 'userId', maxLength: 255 }
    });
    await expect(database.count({
      model: 'region_profiles',
      namespace: 'authfn'
    })).resolves.toBe(0);
  });

  it('registers a region profile for a persisted legacy user ID', async () => {
    const database = memoryAdapter({ debug: false });
    const legacyUserId = 'u'.repeat(300);
    const now = new Date();
    await database.create({
      model: 'users',
      namespace: 'authfn',
      data: {
        id: legacyUserId,
        primaryEmail: 'legacy@example.com',
        emailVerifiedAt: null,
        metadata: null,
        createdAt: now,
        updatedAt: now
      }
    });

    await expect(registerUserRegion(
      { database, namespace: 'authfn' },
      { regions: [] },
      {
        user: { id: legacyUserId, primaryEmail: 'legacy@example.com' },
        environment: {
          issuer: 'https://account.example.com',
          baseUrl: 'https://account.example.com',
          regionId: 'us-east-1'
        }
      }
    )).resolves.toMatchObject({ userId: legacyUserId });
  });

  it('rejects oversized region identifiers returned by custom environment resolvers', async () => {
    await expect(registerUserRegion(
      { database: memoryAdapter({ debug: false }), namespace: 'authfn' },
      { regions: [] },
      {
        user: { id: 'user_1', primaryEmail: 'ada@example.com' },
        environment: {
          issuer: 'https://account.example.com',
          baseUrl: 'https://account.example.com',
          regionId: 'r'.repeat(256)
        }
      }
    )).rejects.toMatchObject({ code: 'AUTHFN_VALIDATION_ERROR' });
  });

  it('projects new gateway users to the configured cell despite a canonical host match', async () => {
    let createdProfile: Record<string, unknown> | undefined;
    const database = {
      findOne: async () => null,
      create: async (input: { data: Record<string, unknown> }) => {
        createdProfile = input.data;
        return input.data;
      }
    } as never;
    const directory = {
      get: async () => null,
      putIfAbsent: async () => ({ inserted: true }),
      compareAndSet: async () => ({ updated: true })
    };
    const pluginConfig = {
      regions: [
        {
          regionId: 'eu-west-1',
          authority: 'https://eu.internal.example.com',
          hosts: ['account.example.com']
        },
        {
          regionId: 'us-east-1',
          authority: 'https://us.internal.example.com'
        }
      ],
      routing: {
        mode: 'gateway' as const,
        publicAuthority: 'https://account.example.com',
        placementDirectory: directory,
        identityKeyForIdentifier: (identifier: string) => `email:${identifier}`,
        identityKeyForUserId: (userId: string) => `user:${userId}`,
        cell: {
          regionId: 'us-east-1',
          audience: 'cell:us-east-1',
          keyring: {
            active: {
              keyId: 'routing-2026-08',
              secret: 'routing-test-secret-with-enough-entropy'
            }
          },
          replayStore: { claim: async () => true }
        }
      }
    };

    const record = await registerUserRegion(
      { database, namespace: 'authfn' },
      pluginConfig,
      {
        user: { id: 'user_1', primaryEmail: 'ada@example.com' },
        environment: {
          issuer: 'https://account.example.com',
          baseUrl: 'https://account.example.com',
          regionId: 'us-east-1'
        },
        request: new Request('https://account.example.com/auth/sign-up/password')
      }
    );

    expect(record).toMatchObject({
      regionId: 'us-east-1',
      authority: 'https://us.internal.example.com'
    });
    expect(createdProfile).toMatchObject({
      regionId: 'us-east-1',
      authority: 'https://us.internal.example.com'
    });
  });

  it('lazily migrates legacy bare-key lookup records', async () => {
    const legacyRecord: AuthFnRegionLookupRecord = {
      identifier: 'legacy@example.com',
      userId: 'user:legacy',
      regionId: 'eu-west-1',
      authority: 'https://eu.account.example.com',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z'
    };
    const values = new Map<string, string>([
      ['legacy@example.com', JSON.stringify(legacyRecord)]
    ]);
    const lookupStore: ConditionalKVStoreAdapter = {
      async get(key) {
        return values.get(key) ?? null;
      },
      async set(input) {
        values.set(input.key, input.value);
      },
      async setIfAbsent(input) {
        const existing = values.get(input.key);
        if (existing !== undefined) {
          return { inserted: false, existing };
        }
        values.set(input.key, input.value);
        return { inserted: true };
      },
      async delete(key) {
        values.delete(key);
      }
    };

    const lookup = await lookupRegionByIdentifier(
      {
        database: memoryAdapter({ debug: false }),
        namespace: 'authfn',
        stores: undefined,
        plugins: []
      },
      {
        regions: [],
        lookupStore
      },
      {
        identifier: 'Legacy@Example.com',
        environment: { baseUrl: 'https://us.account.example.com' }
      }
    );

    expect(lookup).toMatchObject({
      userId: 'user:legacy',
      regionId: 'eu-west-1',
      authority: 'https://eu.account.example.com'
    });
    expect(values.get('authfn:region:legacy@example.com')).toBe(
      JSON.stringify(legacyRecord)
    );
  });

  it('returns deterministic lookup guidance, exposes runtime overrides, and rejects cross-region sign-in completion', async () => {
    const otpCodes = new Map<string, string>();
    const otpDelivery = {
      async send(input: AuthFnDeliveryRequest) {
        otpCodes.set(`${input.purpose}:${input.email}`, input.code);
        return {
          sent: true
        };
      }
    };
    const config: AuthFnRuntimeConfig = {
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
        ]
      }),
      plugins: [
        authFnPasswordPlugin(),
        authFnEmailOtpPlugin(),
        authFnMultiRegionPlugin()
      ],
      pluginRuntime: {
        emailOtp: {
          delivery: otpDelivery,
          codeGenerator: () => '731942'
        }
      }
    };
    const auth = createTestServer(config);

    const signUp = await auth.router.handle(
      new Request('https://eu.account.example.com/auth/sign-up/password', {
        method: 'POST',
        headers: {
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          email: 'ada@example.com',
          password: 'Sup3rSecurePassphrase!'
        })
      })
    );
    expect(signUp.status).toBe(200);
    const signUpBody = await signUp.json();
    expect(signUpBody.data.session.regionId).toBe('eu-west-1');
    expect(signUp.headers.getSetCookie().some((cookie) => cookie.startsWith('__Secure-authfn-eu.session='))).toBe(true);

    const runtime = await auth.router.handle(
      new Request('https://eu.account.example.com/auth/environment')
    );
    expect(runtime.status).toBe(200);
    expect(await runtime.json()).toEqual({
      ok: true,
      data: {
        issuer: 'https://eu.account.example.com',
        baseUrl: 'https://eu.account.example.com',
        regionId: 'eu-west-1',
        cookie: {
          prefix: 'authfn-eu',
          domain: '.example.com',
          secure: true,
          sameSite: 'none',
          path: '/',
          sessionCookieName: '__Secure-authfn-eu.session',
          csrfCookieName: 'authfn-eu.csrf'
        },
        oauth: {
          google: {
            clientId: 'eu-google-client',
            hasClientSecret: false,
            hasClientSecretResolver: false,
            allowlistedRedirectUris: [],
            allowlistedReturnTo: [],
            scopes: ['openid', 'email', 'profile']
          }
        }
      },
      requestId: expect.any(String)
    });

    const lookup = await auth.router.handle(
      new Request('https://us.account.example.com/auth/regions/lookup', {
        method: 'POST',
        headers: {
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          identifier: 'ada@example.com'
        })
      })
    );
    expect(lookup.status).toBe(200);
    expect(await lookup.json()).toEqual({
      ok: true,
      data: {
        identifier: 'ada@example.com',
        regionId: 'eu-west-1',
        authority: 'https://eu.account.example.com',
        domain: '.example.com',
        continueLocally: false,
        ownedElsewhere: true,
        redirectTo: 'https://eu.account.example.com'
      },
      requestId: expect.any(String)
    });

    const crossRegionSignUp = await auth.router.handle(
      new Request('https://us.account.example.com/auth/sign-up/password', {
        method: 'POST',
        headers: {
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          email: 'ada@example.com',
          password: 'Sup3rSecurePassphrase!'
        })
      })
    );
    expect(crossRegionSignUp.status).toBe(409);
    expect(await crossRegionSignUp.json()).toEqual({
      ok: false,
      error: {
        code: 'AUTHFN_REGION_MISMATCH',
        message: 'Request must continue on a different region authority',
        retryable: false,
        details: {
          identifier: 'ada@example.com',
          regionId: 'eu-west-1',
          authority: 'https://eu.account.example.com',
          redirectTo: 'https://eu.account.example.com',
          continueLocally: false
        }
      },
      requestId: expect.any(String)
    });

    const crossRegionOtpSend = await auth.router.handle(
      new Request('https://us.account.example.com/auth/otp/send', {
        method: 'POST',
        headers: {
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          email: 'ada@example.com',
          purpose: 'sign-up'
        })
      })
    );
    expect(crossRegionOtpSend.status).toBe(200);

    const crossRegionOtpSignUp = await auth.router.handle(
      new Request('https://us.account.example.com/auth/otp/verify', {
        method: 'POST',
        headers: {
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          email: 'ada@example.com',
          purpose: 'sign-up',
          code: otpCodes.get('sign-up:ada@example.com'),
          sessionMode: 'hybrid'
        })
      })
    );
    expect(crossRegionOtpSignUp.status).toBe(409);
    expect(await crossRegionOtpSignUp.json()).toEqual({
      ok: false,
      error: {
        code: 'AUTHFN_REGION_MISMATCH',
        message: 'Request must continue on a different region authority',
        retryable: false,
        details: {
          identifier: 'ada@example.com',
          regionId: 'eu-west-1',
          authority: 'https://eu.account.example.com',
          redirectTo: 'https://eu.account.example.com',
          continueLocally: false
        }
      },
      requestId: expect.any(String)
    });
    const crossRegionOtpChallenge = await getLatestOtpChallenge(config, 'sign-up', 'ada@example.com');
    expect(crossRegionOtpChallenge?.consumedAt).toBeNull();

    const mismatch = await auth.router.handle(
      new Request('https://us.account.example.com/auth/sign-in/password', {
        method: 'POST',
        headers: {
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          email: 'ada@example.com',
          password: 'Sup3rSecurePassphrase!'
        })
      })
    );
    expect(mismatch.status).toBe(409);
    expect(await mismatch.json()).toEqual({
      ok: false,
      error: {
        code: 'AUTHFN_REGION_MISMATCH',
        message: 'Request must continue on a different region authority',
        retryable: false,
        details: {
          regionId: 'eu-west-1',
          authority: 'https://eu.account.example.com',
          redirectTo: 'https://eu.account.example.com',
          continueLocally: false
        }
      },
      requestId: expect.any(String)
    });
  });

  it('uses lookupStore with plugin-owned normalization and cache acceleration', async () => {
    const records = new Map<string, AuthFnRegionLookupRecord>();
    const lookupCalls: string[] = [];
    const cacheWrites: string[] = [];
    const cache = new Map<string, string>();
    const config: AuthFnRuntimeConfig = {
      database: memoryAdapter({ debug: false }),
      stores: {
        kv: {
          async get(key) {
            return cache.get(key) ?? null;
          },
          async set(input) {
            cacheWrites.push(input.key);
            cache.set(input.key, input.value);
          },
          async delete(key) {
            cache.delete(key);
          }
        }
      },
      namespace: 'nucleus',
      environment: authFnMultiRegionEnvironment({
        regions: [
          {
            regionId: 'us-east-1',
            authority: 'https://us.account.example.com',
            hosts: ['us.account.example.com']
          },
          {
            regionId: 'eu-west-1',
            authority: 'https://eu.account.example.com',
            hosts: ['eu.account.example.com']
          }
        ],
        lookupStore: createLookupStore(records, lookupCalls)
      }),
      plugins: [
        authFnPasswordPlugin(),
        authFnMultiRegionPlugin()
      ],
      pluginRuntime: {}
    };
    const auth = createTestServer(config);

    const signUp = await auth.router.handle(
      new Request('https://eu.account.example.com/auth/sign-up/password', {
        method: 'POST',
        headers: {
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          email: 'Ada@Example.COM',
          password: 'Sup3rSecurePassphrase!'
        })
      })
    );
    expect(signUp.status).toBe(200);
    expect(records.get('ada@example.com')).toMatchObject({
      identifier: 'ada@example.com',
      regionId: 'eu-west-1',
      authority: 'https://eu.account.example.com'
    });
    expect(lookupCalls.slice(0, 2)).toEqual([
      'authfn:region:ada@example.com',
      'ada@example.com',
    ]);
    const callsAfterSignUp = lookupCalls.length;
    expect(cacheWrites.some((key) => key.startsWith('authfn:nucleus:region:'))).toBe(true);

    const lookup = await auth.router.handle(
      new Request('https://us.account.example.com/auth/regions/lookup', {
        method: 'POST',
        headers: {
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          identifier: 'ADA@example.com'
        })
      })
    );
    expect(lookup.status).toBe(200);
    expect(await lookup.json()).toMatchObject({
      ok: true,
      data: {
        identifier: 'ada@example.com',
        regionId: 'eu-west-1',
        continueLocally: false,
        redirectTo: 'https://eu.account.example.com'
      }
    });
    expect(lookupCalls).toHaveLength(callsAfterSignUp);

    const mismatch = await auth.router.handle(
      new Request('https://us.account.example.com/auth/sign-up/password', {
        method: 'POST',
        headers: {
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          email: 'ada@example.com',
          password: 'Sup3rSecurePassphrase!'
        })
      })
    );
    expect(mismatch.status).toBe(409);
    expect((await mismatch.json()).error.details).toMatchObject({
      identifier: 'ada@example.com',
      regionId: 'eu-west-1',
      authority: 'https://eu.account.example.com'
    });

    const miss = await auth.router.handle(
      new Request('https://us.account.example.com/auth/regions/lookup', {
        method: 'POST',
        headers: {
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          identifier: 'grace@example.com'
        })
      })
    );
    expect(miss.status).toBe(200);
    expect(await miss.json()).toMatchObject({
      ok: true,
      data: {
        identifier: 'grace@example.com',
        continueLocally: true
      }
    });
    records.set('grace@example.com', {
      identifier: 'grace@example.com',
      userId: 'user_external',
      regionId: 'eu-west-1',
      authority: 'https://eu.account.example.com',
      createdAt: '2026-04-24T00:00:00.000Z',
      updatedAt: '2026-04-24T00:00:00.000Z'
    });

    const staleMissMismatch = await auth.router.handle(
      new Request('https://us.account.example.com/auth/sign-up/password', {
        method: 'POST',
        headers: {
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          email: 'grace@example.com',
          password: 'Sup3rSecurePassphrase!'
        })
      })
    );
    expect(staleMissMismatch.status).toBe(409);
    expect((await staleMissMismatch.json()).error.details).toMatchObject({
      identifier: 'grace@example.com',
      regionId: 'eu-west-1',
      authority: 'https://eu.account.example.com'
    });
    expect(lookupCalls.filter((key) => key === 'authfn:region:grace@example.com')).toHaveLength(2);
    expect(lookupCalls.filter((key) => key === 'grace@example.com')).toHaveLength(1);
    await expect(findUserByPrimaryEmail(config, 'grace@example.com')).resolves.toBeNull();
  });

  it('fails password sign-up and rolls back local records when global lookup conflicts after user creation', async () => {
    const config: AuthFnRuntimeConfig = {
      database: memoryAdapter({ debug: false }),
      namespace: 'authfn',
      environment: authFnMultiRegionEnvironment({
        regions: [
          {
            regionId: 'us-east-1',
            authority: 'https://us.account.example.com',
            hosts: ['us.account.example.com']
          },
          {
            regionId: 'eu-west-1',
            authority: 'https://eu.account.example.com',
            hosts: ['eu.account.example.com']
          }
        ],
        lookupStore: {
          async get() {
            return null;
          },
          async set() {
          },
          async setIfAbsent(input) {
            const record = JSON.parse(input.value) as AuthFnRegionLookupRecord;
            return {
              inserted: false,
              existing: JSON.stringify({
                ...record,
                userId: 'user_external',
                regionId: 'eu-west-1',
                authority: 'https://eu.account.example.com'
              })
            };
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
    const auth = createTestServer(config);

    const response = await auth.router.handle(
      new Request('https://us.account.example.com/auth/sign-up/password', {
        method: 'POST',
        headers: {
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          email: 'race@example.com',
          password: 'Sup3rSecurePassphrase!'
        })
      })
    );

    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatchObject({
      code: 'AUTHFN_REGION_MISMATCH',
      details: {
        identifier: 'race@example.com',
        regionId: 'eu-west-1',
        authority: 'https://eu.account.example.com'
      }
    });
    await expect(findUserByPrimaryEmail(config, 'race@example.com')).resolves.toBeNull();
    await expect(config.database.findMany({
      model: 'password_credentials',
      where: [],
      namespace: 'authfn'
    })).resolves.toHaveLength(0);
    await expect(config.database.findMany({
      model: 'region_profiles',
      where: [],
      namespace: 'authfn'
    })).resolves.toHaveLength(0);
  });

  it('does not use shared cookie domains as routable region hosts', async () => {
    const sharedDomain = '.nucleum.app';
    const config: AuthFnRuntimeConfig = {
      database: memoryAdapter({ debug: false }),
      namespace: 'authfn',
      environment: authFnMultiRegionEnvironment({
        regions: [
          {
            regionId: 'insouth',
            authority: 'https://account-insouth-dev.nucleum.app',
            hosts: ['account-insouth-dev.nucleum.app'],
            domain: sharedDomain
          },
          {
            regionId: 'useast',
            authority: 'https://account-useast-dev.nucleum.app',
            hosts: ['account-useast-dev.nucleum.app'],
            domain: sharedDomain
          },
          {
            regionId: 'euwest',
            authority: 'https://account-euwest-dev.nucleum.app',
            hosts: ['account-euwest-dev.nucleum.app'],
            domain: sharedDomain
          }
        ]
      }),
      plugins: [
        authFnPasswordPlugin(),
        authFnMultiRegionPlugin()
      ],
      pluginRuntime: {}
    };
    const auth = createTestServer(config);

    const runtime = await auth.router.handle(
      new Request('https://account-euwest-dev.nucleum.app/auth/environment')
    );

    expect(runtime.status).toBe(200);
    expect(await runtime.json()).toMatchObject({
      ok: true,
      data: {
        issuer: 'https://account-euwest-dev.nucleum.app',
        baseUrl: 'https://account-euwest-dev.nucleum.app',
        regionId: 'euwest',
        cookie: {
          domain: sharedDomain
        }
      }
    });

    const signUp = await auth.router.handle(
      new Request('https://account-euwest-dev.nucleum.app/auth/sign-up/password', {
        method: 'POST',
        headers: {
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          email: 'euwest-user@nucleum.app',
          password: 'Sup3rSecurePassphrase!'
        })
      })
    );
    expect(signUp.status).toBe(200);
    expect(await signUp.json()).toMatchObject({
      ok: true,
      data: {
        session: {
          regionId: 'euwest'
        }
      }
    });
  });

  it('treats product-specific account aliases for the same region as locally aligned', async () => {
    const records = new Map<string, AuthFnRegionLookupRecord>();
    const config: AuthFnRuntimeConfig = {
      database: memoryAdapter({ debug: false }),
      namespace: 'authfn',
      environment: authFnMultiRegionEnvironment({
        regions: [
          {
            regionId: 'insouth',
            authority: 'https://account-insouth-dev.nucleum.app',
            hosts: ['account-insouth-dev.nucleum.app'],
            domain: '.nucleum.app'
          },
          {
            regionId: 'useast',
            authority: 'https://account-useast-dev.nucleum.app',
            hosts: ['account-useast-dev.nucleum.app'],
            domain: '.nucleum.app'
          },
          {
            regionId: 'insouth',
            authority: 'https://account-insouth-dev.memotron.app',
            hosts: ['account-insouth-dev.memotron.app'],
            domain: '.memotron.app'
          },
          {
            regionId: 'useast',
            authority: 'https://account-useast-dev.memotron.app',
            hosts: ['account-useast-dev.memotron.app'],
            domain: '.memotron.app'
          }
        ],
        lookupStore: createLookupStore(records)
      }),
      plugins: [
        authFnPasswordPlugin(),
        authFnMultiRegionPlugin()
      ],
      pluginRuntime: {}
    };
    const auth = createTestServer(config);

    const signUp = await auth.router.handle(
      new Request('https://account-insouth-dev.nucleum.app/auth/sign-up/password', {
        method: 'POST',
        headers: {
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          email: 'shared@example.com',
          password: 'Sup3rSecurePassphrase!'
        })
      })
    );
    expect(signUp.status).toBe(200);
    expect(records.get('shared@example.com')).toMatchObject({
      regionId: 'insouth',
      authority: 'https://account-insouth-dev.nucleum.app'
    });

    const memotronSameRegionLookup = await auth.router.handle(
      new Request('https://account-insouth-dev.memotron.app/auth/regions/lookup', {
        method: 'POST',
        headers: {
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          identifier: 'shared@example.com'
        })
      })
    );
    expect(memotronSameRegionLookup.status).toBe(200);
    expect(await memotronSameRegionLookup.json()).toMatchObject({
      ok: true,
      data: {
        regionId: 'insouth',
        authority: 'https://account-insouth-dev.memotron.app',
        continueLocally: true
      }
    });

    const memotronCrossRegionLookup = await auth.router.handle(
      new Request('https://account-useast-dev.memotron.app/auth/regions/lookup', {
        method: 'POST',
        headers: {
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          identifier: 'shared@example.com'
        })
      })
    );
    expect(memotronCrossRegionLookup.status).toBe(200);
    expect(await memotronCrossRegionLookup.json()).toMatchObject({
      ok: true,
      data: {
        regionId: 'insouth',
        authority: 'https://account-insouth-dev.memotron.app',
        redirectTo: 'https://account-insouth-dev.memotron.app',
        continueLocally: false
      }
    });

    const memotronSignIn = await auth.router.handle(
      new Request('https://account-insouth-dev.memotron.app/auth/sign-in/password', {
        method: 'POST',
        headers: {
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          email: 'shared@example.com',
          password: 'Sup3rSecurePassphrase!'
        })
      })
    );
    expect(memotronSignIn.status).toBe(200);
    expect(memotronSignIn.headers.getSetCookie().some((cookie) => cookie.includes('Domain=.memotron.app'))).toBe(true);
  });

  it('keeps built-in plugins on the normal hook contract with before* fail-closed, after* fail-open, and deterministic ordering', async () => {
    const hookOrder: string[] = [];
    const customBeforePlugin: AuthFnPlugin = {
      name: 'customBefore',
      hooks: {
        beforeUserCreate: async (_ctx, input) => {
          hookOrder.push('customBefore:beforeUserCreate');
          return {
            ...input,
            metadata: {
              stage: 'transformed'
            }
          };
        }
      }
    };
    const abortingPlugin: AuthFnPlugin = {
      name: 'abortingPlugin',
      hooks: {
        beforeUserCreate: async () => {
          hookOrder.push('abortingPlugin:beforeUserCreate');
          throw new Error('stop sign-up');
        }
      }
    };

    const failingBeforeConfig: AuthFnRuntimeConfig = {
      database: memoryAdapter({ debug: false }),
      namespace: 'authfn',
      environment: authFnMultiRegionEnvironment({
        regions: [
          {
            regionId: 'us-east-1',
            authority: 'https://us.account.example.com',
            hosts: ['us.account.example.com']
          }
        ],
        lookupStore: {
          async get() {
            return null;
          },
          async set() {
          },
          async setIfAbsent(input) {
            hookOrder.push('multiRegion:afterUserCreate');
            return { inserted: true };
          },
          async delete() {
          }
        }
      }),
      plugins: [
        authFnPasswordPlugin(),
        authFnMultiRegionPlugin(),
        customBeforePlugin,
        abortingPlugin
      ]
    };
    const failingBeforeAuth = createTestServer(failingBeforeConfig);
    const aborted = await failingBeforeAuth.router.handle(
      new Request('https://us.account.example.com/auth/sign-up/password', {
        method: 'POST',
        headers: {
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          email: 'bea@example.com',
          password: 'Sup3rSecurePassphrase!'
        })
      })
    );
    expect(aborted.status).toBe(500);
    expect((await aborted.json()).error.code).toBe('AUTHFN_PLUGIN_ABORTED');
    expect(hookOrder).toEqual([
      'customBefore:beforeUserCreate',
      'abortingPlugin:beforeUserCreate'
    ]);
    await expect(findUserByPrimaryEmail(failingBeforeConfig, 'bea@example.com')).resolves.toBeNull();

    hookOrder.length = 0;
    const afterAuditPlugin: AuthFnPlugin = {
      name: 'afterAudit',
      hooks: {
        afterUserCreate: async () => {
          hookOrder.push('afterAudit:afterUserCreate');
          throw new Error('observe only');
        }
      }
    };

    const successConfig: AuthFnRuntimeConfig = {
      database: memoryAdapter({ debug: false }),
      namespace: 'authfn',
      environment: authFnMultiRegionEnvironment({
        regions: [
          {
            regionId: 'us-east-1',
            authority: 'https://us.account.example.com',
            hosts: ['us.account.example.com']
          }
        ],
        lookupStore: {
          async get() {
            return null;
          },
          async set() {
          },
          async setIfAbsent() {
            hookOrder.push('multiRegion:afterUserCreate');
            return { inserted: true };
          },
          async delete() {
          }
        }
      }),
      plugins: [
        authFnPasswordPlugin(),
        authFnMultiRegionPlugin(),
        afterAuditPlugin
      ],
      pluginRuntime: {}
    };
    const successAuth = createTestServer(successConfig);
    const success = await successAuth.router.handle(
      new Request('https://us.account.example.com/auth/sign-up/password', {
        method: 'POST',
        headers: {
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          email: 'cy@example.com',
          password: 'Sup3rSecurePassphrase!'
        })
      })
    );
    expect(success.status).toBe(200);
    expect(hookOrder).toEqual([
      'multiRegion:afterUserCreate',
      'afterAudit:afterUserCreate'
    ]);
    await expect(findUserByPrimaryEmail(successConfig, 'cy@example.com')).resolves.toMatchObject({
      primaryEmail: 'cy@example.com'
    });
    const regionProfile = await successConfig.database.findOne({
      model: 'region_profiles',
      where: [{ field: 'userId', operator: 'eq', value: (await findUserByPrimaryEmail(successConfig, 'cy@example.com'))!.id }],
      namespace: 'authfn'
    });
    expect(regionProfile?.regionId).toBe('us-east-1');
  });
});

describe('region lookup answers name no user (AF-10)', () => {
  const environment = { issuer: 'https://us.account.example.com', baseUrl: 'https://us.account.example.com', regionId: 'us-east-1' };
  const lookupConfig = (): AuthFnRuntimeConfig => ({
    database: memoryAdapter({ debug: false }),
    namespace: 'authfn',
    plugins: [authFnPasswordPlugin()]
  });
  const record = (identifier: string, userId: string, regionId: string): AuthFnRegionLookupRecord => ({
    identifier,
    userId,
    regionId,
    authority: 'https://us.account.example.com',
    domain: '.example.com',
    createdAt: '2026-11-21T00:00:00.000Z',
    updatedAt: '2026-11-21T00:00:00.000Z'
  });

  it('answers a region lookup for a local account like one for an unknown identifier', async () => {
    const config = lookupConfig();
    const lookupStore = createLookupStore(new Map([['ada@example.com', record('ada@example.com', 'user_test_local', 'us-east-1')]]));
    const pluginConfig = { lookupStore } as never;
    const known = await buildLookupResult(config, pluginConfig, { identifier: 'ada@example.com', environment });
    const unknown = await buildLookupResult(config, pluginConfig, { identifier: 'nobody@example.com', environment });
    // The user id is kept for the lookup event only; the route drops it.
    expect({ ...known, identifier: undefined, userId: undefined }).toEqual({ ...unknown, identifier: undefined, userId: undefined });
  });

  it('flags an account owned by another region, and only that one', async () => {
    const config = lookupConfig();
    const lookupStore = createLookupStore(new Map([
      ['ada@example.com', record('ada@example.com', 'user_test_local', 'us-east-1')],
      ['eve@example.com', record('eve@example.com', 'user_test_remote', 'eu-west-1')]
    ]));
    const pluginConfig = { lookupStore } as never;
    const lookup = (identifier: string) => buildLookupResult(config, pluginConfig, { identifier, environment });
    // Same authority, other region: still reported, so the client can refuse
    // a duplicate sign-up.
    expect(await lookup('eve@example.com')).toMatchObject({ regionId: 'eu-west-1', continueLocally: true, ownedElsewhere: true });
    expect((await lookup('ada@example.com')).ownedElsewhere).toBeUndefined();
    expect((await lookup('nobody@example.com')).ownedElsewhere).toBeUndefined();
  });

  it('flags a same-authority account as owned elsewhere when no region is configured', async () => {
    // The account exists, so the client must refuse a duplicate sign-up.
    const config = lookupConfig();
    const lookupStore = createLookupStore(new Map([['eve@example.com', record('eve@example.com', 'user_test_remote', 'eu-west-1')]]));
    const noRegion = { issuer: environment.issuer, baseUrl: environment.baseUrl };
    const answer = await buildLookupResult(config, { lookupStore } as never, { identifier: 'eve@example.com', environment: noRegion });
    expect(answer).toMatchObject({ regionId: 'eu-west-1', continueLocally: true, ownedElsewhere: true });
  });

  it('keeps the redirect for a default-region account on another authority', async () => {
    // Only a default region is configured, so alignment matches by authority
    // and would refuse this account here: the lookup must not mask it.
    const config = lookupConfig();
    const lookupStore = createLookupStore(new Map([['eve@example.com', {
      ...record('eve@example.com', 'user_test_remote', 'eu-west-1'),
      authority: 'https://eu.account.example.com'
    }]]));
    const noRegion = { issuer: environment.issuer, baseUrl: environment.baseUrl };
    const answer = await buildLookupResult(config, { lookupStore, defaultRegionId: 'eu-west-1' } as never, { identifier: 'eve@example.com', environment: noRegion });
    expect(answer).toMatchObject({
      regionId: 'eu-west-1',
      authority: 'https://eu.account.example.com',
      continueLocally: false,
      ownedElsewhere: true,
      redirectTo: 'https://eu.account.example.com'
    });
  });
});

describe('direct sign-up directory claims (AUTH-98)', () => {
  const email = 'race@example.com';
  const password = 'test-password-for-region-rollback';
  const key = `authfn:region:${email}`;
  const regions = ['us', 'eu'].map((id) => ({
    regionId: id,
    authority: `https://${id}.account.example.com`,
    hosts: [`${id}.account.example.com`]
  }));
  const ownerlessEntry = JSON.stringify({
    identifier: email,
    regionId: 'us',
    authority: regions[0].authority,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  });

  /** One directory shared by every region, keeping the exact stored strings. */
  function createSharedDirectory(keepExpiring = false): { values: Map<string, string>; store: Required<ConditionalKVStoreAdapter> } {
    const values = new Map<string, string>();
    const store = {
      get: async (id: string) => values.get(id) ?? null,
      set: async (input: { key: string; value: string }) => {
        values.set(input.key, input.value);
      },
      setIfAbsent: async (input: { key: string; value: string }) => {
        const existing = values.get(input.key);
        if (existing !== undefined) return { inserted: false, existing };
        values.set(input.key, input.value);
        return { inserted: true };
      },
      compareAndSet: async (input: { key: string; expected: string | null; value: string; ttlSeconds?: number }) => {
        const existing = values.get(input.key);
        if ((existing ?? null) !== input.expected) return { updated: false, existing };
        // A value whose lifetime is over, or as good as over, is gone at once.
        if (input.ttlSeconds === undefined || input.ttlSeconds >= 1 || keepExpiring) values.set(input.key, input.value);
        else values.delete(input.key);
        return { updated: true };
      },
      delete: async (id: string) => {
        values.delete(id);
      }
    };
    return { values, store: store as unknown as Required<ConditionalKVStoreAdapter> };
  }

  /** A region with its own database. `failProfileWrites` fails that many profile inserts. */
  function createRegion(regionId: 'us' | 'eu', lookupStore: ConditionalKVStoreAdapter, failProfileWrites = 0, kv?: KVStoreAdapter, overrides: Partial<AuthFnRuntimeConfig> = {}) {
    const database = memoryAdapter({ debug: false });
    const create = database.create.bind(database);
    database.create = (async (input: Parameters<typeof create>[0]) => {
      if (input.model === 'region_profiles' && failProfileWrites > 0) {
        failProfileWrites -= 1;
        throw new Error('profile write failed');
      }
      return create(input);
    }) as typeof database.create;
    const config: AuthFnRuntimeConfig = {
      database,
      namespace: 'authfn',
      environment: authFnMultiRegionEnvironment({ regions, lookupStore }),
      plugins: [authFnPasswordPlugin(), authFnSocialOAuthPlugin(), authFnMultiRegionPlugin()],
      pluginRuntime: {
        socialOAuth: {
          fetcher: createGoogleFetcher(),
          providers: { google: { clientId: 'google-client-id', clientSecret: 'google-client-secret' } }
        }
      },
      ...(kv ? { stores: { kv } } : {}),
      ...overrides
    };
    const auth = createTestServer(config);
    return {
      config,
      signUp: () => auth.router.handle(new Request(`https://${regionId}.account.example.com/auth/sign-up/password`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password })
      })),
      signUpWithGoogle: async () => {
        const start = await auth.router.handle(new Request(`https://${regionId}.account.example.com/auth/social/start`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ provider: 'google', callbackMode: 'json' })
        }));
        const { data: { stateId } } = await start.clone().json();
        return auth.router.handle(new Request(
          `https://${regionId}.account.example.com/auth/social/callback/google?code=abc123&state=${encodeURIComponent(stateId)}`,
          { headers: { cookie: cookieHeaderFromSetCookies(start.headers.getSetCookie()) } }
        ));
      },
      rowCounts: () => Promise.all(['users', 'password_credentials', 'region_profiles'].map(
        (model) => database.count({ model, namespace: 'authfn' })
      ))
    };
  }

  it.each([
    { loss: 'names the winner', omitExisting: false, staleReads: false, status: 409, code: 'AUTHFN_REGION_MISMATCH' },
    { loss: 'omits a readable winner', omitExisting: true, staleReads: false, status: 409, code: 'AUTHFN_REGION_MISMATCH' },
    { loss: 'cannot show the winner', omitExisting: true, staleReads: true, status: 503, code: 'AUTHFN_REGION_LOOKUP_UNAVAILABLE' }
  ])('keeps the winning entry when the losing claim $loss', async ({ omitExisting, staleReads, status, code }) => {
    const { values, store } = createSharedDirectory();
    const eu = createRegion('eu', store);
    let raced = false;
    let winningEntry: string | undefined;
    const us = createRegion('us', {
      ...store,
      get: async (id) => (staleReads && raced && id === key ? null : store.get(id)),
      setIfAbsent: async (input) => {
        // Both regions have passed the initial check; the other one commits first.
        raced = true;
        expect((await eu.signUp()).status).toBe(200);
        winningEntry = values.get(key);
        const result = await store.setIfAbsent(input);
        return omitExisting ? { inserted: result.inserted } : result;
      }
    });

    const lost = await us.signUp();
    expect(lost.status).toBe(status);
    expect((await lost.json()).error).toMatchObject({ code, retryable: status === 503 });
    expect(winningEntry).toBeDefined();
    expect([...values]).toEqual([[key, winningEntry]]);
    await expect(us.rowCounts()).resolves.toEqual([0, 0, 0]);
    await expect(eu.rowCounts()).resolves.toEqual([1, 1, 1]);

    // Once the entry is readable, a retry is sent to the winner.
    raced = false;
    const retry = await us.signUp();
    expect(retry.status).toBe(409);
    expect((await retry.json()).error.details).toMatchObject({ regionId: 'eu' });
    expect(values.get(key)).toBe(winningEntry);
  });

  it.each([
    { entry: 'no entry', before: undefined },
    { entry: 'an entry without a user id', before: ownerlessEntry }
  ])('restores $entry after a failed profile write and converges on retry', async ({ before }) => {
    const { values, store } = createSharedDirectory();
    if (before) values.set(key, before);
    const us = createRegion('us', store, 1);

    expect((await us.signUp()).status).toBe(500);
    expect(values.get(key)).toBe(before);
    await expect(us.rowCounts()).resolves.toEqual([0, 0, 0]);

    expect((await us.signUp()).status).toBe(200);
    await expect(us.rowCounts()).resolves.toEqual([1, 1, 1]);
    const user = await findUserByPrimaryEmail(us.config, email);
    expect(JSON.parse(values.get(key) ?? '{}')).toMatchObject({ userId: user?.id, regionId: 'us' });
  });

  it('refuses a sign-up over an entry without a user id when the store cannot swap', async () => {
    const { values, store } = createSharedDirectory();
    values.set(key, ownerlessEntry);
    const us = createRegion('us', { ...store, compareAndSet: undefined });

    const refused = await us.signUp();
    expect(refused.status).toBe(503);
    expect((await refused.json()).error).toMatchObject({ code: 'AUTHFN_REGION_LOOKUP_UNAVAILABLE', retryable: true });
    await expect(us.rowCounts()).resolves.toEqual([0, 0, 0]);
    expect(values.get(key)).toBe(ownerlessEntry);
  });

  it('keeps the entry of the same owner when a repeated registration fails, then completes it', async () => {
    const { values, store } = createSharedDirectory();
    const { config } = createRegion('us', store, 1);
    const entry = JSON.stringify({ ...JSON.parse(ownerlessEntry), userId: 'user_owner' });
    values.set(key, entry);
    const register = () => registerOwner(config, store);

    await expect(register()).rejects.toThrow('profile write failed');
    expect(values.get(key)).toBe(entry);
    await expect(register()).resolves.toMatchObject({ userId: 'user_owner', regionId: 'us' });
    expect(values.get(key)).toBe(entry);
  });

  it('completes a sign-up whose claim landed although the store reported an error', async () => {
    const { values, store } = createSharedDirectory();
    const us = createRegion('us', {
      ...store,
      setIfAbsent: async (input) => {
        await store.setIfAbsent(input);
        throw new Error('response lost');
      }
    });

    expect((await us.signUp()).status).toBe(200);
    const user = await findUserByPrimaryEmail(us.config, email);
    expect(JSON.parse(values.get(key) ?? '{}')).toMatchObject({ userId: user?.id });
  });

  it.each([
    { mode: 'direct', passState: true, conditional: true, plugin: 'with a store', claims: 1 },
    { mode: 'direct', passState: true, conditional: true, plugin: 'with a store', claims: 2 },
    { mode: 'direct', passState: true, conditional: true, plugin: 'without a store', claims: 1 },
    { mode: 'direct', passState: true, conditional: true, plugin: 'absent', claims: 1 },
    { mode: 'direct', passState: false, conditional: true, plugin: 'with a store', claims: 1 },
    { mode: 'direct', passState: false, conditional: false, plugin: 'with a store', claims: 1 },
    { mode: 'gateway', passState: true, conditional: true, plugin: 'with a store', claims: 1 }
  ] as const)('undoes its own $mode entry when a later critical step fails (hook passes state: $passState, swap: $conditional, plugin: $plugin, claims: $claims)', async ({ mode, passState, conditional, plugin, claims }) => {
    const { values, store } = createSharedDirectory();
    const pluginConfig = {
      regions,
      lookupStore: { ...store, compareAndSet: conditional ? store.compareAndSet : undefined },
      ...(mode === 'gateway' ? {
        routing: { mode, publicAuthority: 'https://account.example.com', cell: { regionId: 'us' } }
      } : {})
    } as unknown as Parameters<typeof registerUserRegion>[1];
    const config: AuthFnRuntimeConfig = {
      ...createRegion('us', store).config,
      environment: authFnMultiRegionEnvironment(plugin === 'without a store' ? { regions } : pluginConfig),
      ...(plugin === 'absent' ? { plugins: [authFnPasswordPlugin()] } : {})
    };

    await expect(signUpWithPassword(config, {
      afterUserCreate: async (ctx, user) => {
        for (let claim = 0; claim < claims; claim += 1) {
          const before = values.get(key);
          await registerUserRegion(config, pluginConfig, {
            user: { id: String(user.id), primaryEmail: email },
            environment: { issuer: regions[0].authority, baseUrl: regions[0].authority, regionId: 'us' },
            ...(passState ? { operationState: ctx.operationState } : {})
          });
          expect(values.get(key)).not.toBe(before);
        }
        throw new AuthFnConflictError('later step failed');
      }
    }, { email, password })).rejects.toThrow('later step failed');

    // Without a swap the claim stays, as this region's reservation.
    expect(values.size).toBe(conditional ? 0 : 1);
    await expect(findUserByPrimaryEmail(config, email)).resolves.toBeNull();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const registerOwner = (config: AuthFnRuntimeConfig, lookupStore: ConditionalKVStoreAdapter) =>
    registerUserRegion(config, { regions, lookupStore }, {
      user: { id: 'user_owner', primaryEmail: email },
      environment: { issuer: regions[0].authority, baseUrl: regions[0].authority, regionId: 'us' },
      operationState: new Map()
    });

  it('returns a retryable error when the claim confirmation read fails', async () => {
    const { values, store } = createSharedDirectory();
    const { config } = createRegion('us', store);
    const cause = new Error('test directory read failure');
    values.set(key, ownerlessEntry);
    const get = vi.spyOn(store, 'get').mockResolvedValueOnce(ownerlessEntry).mockRejectedValueOnce(cause);

    await expect(registerOwner(config, store)).rejects.toMatchObject({
      code: 'AUTHFN_REGION_LOOKUP_UNAVAILABLE', status: 503, retryable: true, cause
    });
    expect(get).toHaveBeenNthCalledWith(2, key);
    expect(values.get(key)).toBe(ownerlessEntry);
    await expect(config.database.count({ model: 'region_profiles', namespace: 'authfn' })).resolves.toBe(0);
  });

  it('returns a retryable error when reading the entry again after a lost legacy migration fails', async () => {
    const { values, store } = createSharedDirectory();
    const { config } = createRegion('us', store);
    const cause = new Error('test migration read failure');
    values.set(email, ownerlessEntry);
    let migrationLost = false;
    const migrating: ConditionalKVStoreAdapter = {
      ...store,
      // As the DynamoDB store does: a lost insert reads the holder, which can fail.
      setIfAbsent: async (input) => {
        values.set(input.key, ownerlessEntry);
        expect((await store.setIfAbsent(input)).inserted).toBe(false);
        migrationLost = true;
        throw cause;
      }
    };

    await expect(registerOwner(config, migrating)).rejects.toMatchObject({
      code: 'AUTHFN_REGION_LOOKUP_UNAVAILABLE', status: 503, retryable: true, cause
    });
    expect(migrationLost).toBe(true);
    expect(values.get(key)).toBe(ownerlessEntry);
    await expect(config.database.count({ model: 'region_profiles', namespace: 'authfn' })).resolves.toBe(0);
  });

  it('returns a retryable error when it cannot read whether the old owner is gone', async () => {
    const { values, store } = createSharedDirectory();
    const us = createRegion('us', store);
    const cause = new Error('test owner read failure');
    const entry = JSON.stringify({
      ...JSON.parse(ownerlessEntry), userId: 'user_gone', namespace: 'authfn', claimId: 'claim_test_gone'
    });
    values.set(key, entry);
    const { database } = us.config;
    const findOne = database.findOne.bind(database);
    database.findOne = async <T>(query: Parameters<typeof findOne>[0]) => {
      if (query.model === 'users' && query.where.some(({ value }) => value === 'user_gone')) throw cause;
      return findOne<T>(query);
    };

    await expect(registerOwner(us.config, store)).rejects.toMatchObject({
      code: 'AUTHFN_REGION_LOOKUP_UNAVAILABLE', status: 503, retryable: true, cause
    });
    const refused = await us.signUp();
    expect(refused.status).toBe(503);
    expect((await refused.json()).error).toMatchObject({ code: 'AUTHFN_REGION_LOOKUP_UNAVAILABLE', retryable: true });
    expect(values.get(key)).toBe(entry);
    await expect(us.rowCounts()).resolves.toEqual([0, 0, 0]);
  });

  it('undoes an older claim also when undoing the newest one fails', async () => {
    const { values, store } = createSharedDirectory();
    const { config } = createRegion('us', store);
    const operationState = new Map<symbol, unknown>();
    const newest = 'newest@example.com';
    const lookupStore: ConditionalKVStoreAdapter = {
      ...store,
      compareAndSet: async (input) => {
        if (input.key.endsWith(newest)) throw new Error('test undo failure');
        return store.compareAndSet(input);
      }
    };
    for (const primaryEmail of [email, newest]) {
      await registerUserRegion(config, { regions, lookupStore }, {
        user: { id: 'user_owner', primaryEmail },
        environment: { issuer: regions[0].authority, baseUrl: regions[0].authority, regionId: 'us' },
        operationState
      });
    }

    await expect(releaseRegisteredRegionLookup(operationState)).rejects.toThrow('test undo failure');
    expect([...values.keys()]).toEqual([`authfn:region:${newest}`]);
  });

  /** A region whose server-wide hook, which only observes, registers the user instead of the plugin. */
  function createHookRegion(lookupStore: ConditionalKVStoreAdapter, afterRegistration?: () => void) {
    return createRegion('us', lookupStore, 0, undefined, {
      plugins: [authFnPasswordPlugin()],
      hooks: {
        afterUserCreate: async (ctx, user) => {
          if (!ctx.config || !ctx.environment) throw new Error('Expected the sign-up context');
          await registerUserRegion(ctx.config, { regions, lookupStore }, {
            user: { id: String(user.id), primaryEmail: email },
            environment: ctx.environment,
            request: ctx.request,
            operationState: ctx.operationState
          });
          afterRegistration?.();
        }
      }
    });
  }

  it.each([
    { loss: 'names the winner', unreadable: false, status: 409, code: 'AUTHFN_REGION_MISMATCH' },
    { loss: 'cannot show the winner', unreadable: true, status: 503, code: 'AUTHFN_REGION_LOOKUP_UNAVAILABLE' }
  ])('fails the sign-up when a claim lost in a server-wide hook $loss', async ({ unreadable, status, code }) => {
    const { values, store } = createSharedDirectory();
    const eu = createRegion('eu', store);
    let winningEntry: string | undefined;
    const us = createHookRegion({
      ...store,
      get: async (id) => (unreadable ? null : store.get(id)),
      setIfAbsent: async (input) => {
        expect((await eu.signUp()).status).toBe(200);
        winningEntry = values.get(key);
        const result = await store.setIfAbsent(input);
        return unreadable ? { inserted: result.inserted } : result;
      }
    });

    const lost = await us.signUp();
    expect(lost.status).toBe(status);
    expect((await lost.json()).error).toMatchObject({ code, retryable: status === 503 });
    await expect(us.rowCounts()).resolves.toEqual([0, 0, 0]);
    expect(winningEntry).toBeDefined();
    expect([...values]).toEqual([[key, winningEntry]]);
  });

  it('keeps the sign-up when a server-wide hook fails for another reason', async () => {
    const { values, store } = createSharedDirectory();
    const afterRegistration = vi.fn(() => { throw new AuthFnConflictError('unrelated hook failure'); });
    const us = createHookRegion(store, afterRegistration);

    expect((await us.signUp()).status).toBe(200);
    expect(afterRegistration).toHaveBeenCalledOnce();
    await expect(us.rowCounts()).resolves.toEqual([1, 1, 1]);
    const user = await findUserByPrimaryEmail(us.config, email);
    expect(JSON.parse(values.get(key) ?? '{}')).toMatchObject({ userId: user?.id, regionId: 'us' });
  });

  it.each(['loses', 'wins'] as const)('keeps the entry when a registration that %s the claim fails after its twin committed', async (outcome) => {
    // Both registrations of the same user carry the same timestamps.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01T00:00:00.000Z') });
    const { values, store } = createSharedDirectory();
    const { config } = createRegion('us', store);
    const failing = createRegion('us', store, 1).config.database;
    failing.findOne = config.database.findOne.bind(config.database);
    let twinRan = false;
    let committed: string | undefined;

    await expect(registerOwner({ ...config, database: failing }, {
      ...store,
      setIfAbsent: async (input) => {
        const early = outcome === 'wins' ? await store.setIfAbsent(input) : undefined;
        if (!twinRan) {
          twinRan = true;
          await registerOwner(config, store);
          committed = values.get(key);
        }
        return early ?? store.setIfAbsent(input);
      }
    })).rejects.toThrow('profile write failed');

    // The failing one may have replaced its twin's claim, never the owner.
    const { claimId: _claimId, ...entry } = JSON.parse(committed ?? '{}');
    expect(entry).toMatchObject({ userId: 'user_owner', regionId: 'us' });
    expect(JSON.parse(values.get(key) ?? '{}')).toMatchObject(entry);
    if (outcome === 'wins') expect(values.get(key)).toBe(committed);
  });

  it.each([
    { released: 'before its second read', atRead: 2, completes: true },
    { released: 'after its second read', atRead: 3, completes: false }
  ])('never completes over the claim of a twin that was released $released', async ({ atRead, completes }) => {
    const { values, store } = createSharedDirectory();
    const { config } = createRegion('us', store);
    // The twin has claimed the entry and can still undo it.
    values.set(key, JSON.stringify({
      ...JSON.parse(ownerlessEntry), userId: 'user_owner', namespace: 'authfn', claimId: 'claim_test_twin'
    }));
    let reads = 0;
    const release = () => {
      reads += 1;
      if (reads === atRead) values.delete(key);
    };
    const register = () => registerOwner(config, {
      ...store,
      get: async (id) => {
        release();
        return store.get(id);
      },
      compareAndSet: async (input) => {
        release();
        return store.compareAndSet(input);
      }
    });

    if (!completes) {
      await expect(register()).rejects.toMatchObject({ code: 'AUTHFN_REGION_LOOKUP_UNAVAILABLE', retryable: true });
      await expect(config.database.count({ model: 'region_profiles', namespace: 'authfn' })).resolves.toBe(0);
    }
    await expect(register()).resolves.toMatchObject({ userId: 'user_owner', regionId: 'us' });
    expect(JSON.parse(values.get(key) ?? '{}')).toMatchObject({ userId: 'user_owner', regionId: 'us' });
  });

  it('restores the claim of a twin that it replaced when its own profile write fails', async () => {
    const { values, store } = createSharedDirectory();
    const twin = JSON.stringify({
      ...JSON.parse(ownerlessEntry), userId: 'user_owner', namespace: 'authfn', claimId: 'claim_test_twin'
    });
    values.set(key, twin);

    await expect(registerOwner(createRegion('us', store, 1).config, store)).rejects.toThrow('profile write failed');
    expect(values.get(key)).toBe(twin);
  });

  it.each([
    { namespace: 'other', authority: regions[0].authority },
    { namespace: 'authfn', authority: 'https://other.example.com' }
  ])('leaves a same-user claim from namespace $namespace at $authority intact', async ({ namespace, authority }) => {
    const { values, store } = createSharedDirectory();
    const entry = JSON.stringify({
      ...JSON.parse(ownerlessEntry), userId: 'user_owner', namespace, authority, claimId: 'claim_test_existing'
    });
    values.set(key, entry);

    await expect(registerOwner(createRegion('us', store).config, store)).resolves.toMatchObject({ userId: 'user_owner' });
    expect(values.get(key)).toBe(entry);
  });

  it.each([
    { undo: 'works', swapDown: false },
    { undo: 'is unavailable too', swapDown: true }
  ])('converges on retry after an unseen claim landed and its undo $undo', async ({ swapDown }) => {
    const { values, store } = createSharedDirectory();
    let down = false;
    let recovered = false;
    const us = createRegion('us', {
      ...store,
      get: async (id) => {
        if (down) throw new Error('store unavailable');
        return store.get(id);
      },
      setIfAbsent: async (input) => {
        const result = await store.setIfAbsent(input);
        if (!recovered) {
          down = true;
          throw new Error('response lost');
        }
        return result;
      },
      compareAndSet: async (input) => {
        if (down && swapDown) throw new Error('store unavailable');
        return store.compareAndSet(input);
      }
    });

    const failed = await us.signUp();
    expect(failed.status).toBe(503);
    expect((await failed.json()).error).toMatchObject({ code: 'AUTHFN_REGION_LOOKUP_UNAVAILABLE', retryable: true });
    expect(values.has(key)).toBe(swapDown);
    await expect(us.rowCounts()).resolves.toEqual([0, 0, 0]);

    down = false;
    recovered = true;
    expect((await us.signUp()).status).toBe(200);
    const user = await findUserByPrimaryEmail(us.config, email);
    expect(JSON.parse(values.get(key) ?? '{}')).toMatchObject({ userId: user?.id, regionId: 'us' });
  });

  it.each([
    { failure: 'an unseen claim landed', unseen: true, status: 503 },
    { failure: 'the profile write failed', unseen: false, status: 500 }
  ])('never deletes, or signs up over, an unproven entry without a swap after $failure', async ({ unseen, status }) => {
    const { values, store } = createSharedDirectory();
    let down = false;
    const conditionalOnly = {
      ...store,
      compareAndSet: undefined,
      delete: vi.fn(async () => {
        throw new Error('a delete could remove a later owner');
      }),
      set: vi.fn(async () => {
        throw new Error('a plain write could replace a later owner');
      })
    };
    const us = createRegion('us', {
      ...conditionalOnly,
      get: async (id) => (down ? null : store.get(id)),
      setIfAbsent: async (input) => {
        const result = await store.setIfAbsent(input);
        if (!unseen) return result;
        down = true;
        throw new Error('response lost');
      }
    }, unseen ? 0 : 1);

    expect((await us.signUp()).status).toBe(status);
    const reservation = values.get(key);
    expect(JSON.parse(reservation ?? '{}')).toMatchObject({ regionId: 'us' });
    await expect(us.rowCounts()).resolves.toEqual([0, 0, 0]);

    down = false;
    // Another region is sent to the one that holds the reservation.
    expect((await createRegion('eu', conditionalOnly).signUp()).status).toBe(409);
    // The entry names a user that is gone, and nothing can replace it safely.
    const retry = await us.signUp();
    expect(retry.status).toBe(503);
    expect((await retry.json()).error).toMatchObject({ code: 'AUTHFN_REGION_LOOKUP_UNAVAILABLE', retryable: true });
    expect(values.get(key)).toBe(reservation);
    await expect(us.rowCounts()).resolves.toEqual([0, 0, 0]);
    expect(conditionalOnly.delete).not.toHaveBeenCalled();
    expect(conditionalOnly.set).not.toHaveBeenCalled();
  });

  it('keeps social registration when its losing claim names nobody and redirects at session issuance', async () => {
    const { values, store } = createSharedDirectory();
    const socialKey = 'authfn:region:ada@example.com';
    const eu = createRegion('eu', store);
    let winningEntry: string | undefined;
    const us = createRegion('us', {
      ...store,
      setIfAbsent: async (input) => {
        expect((await eu.signUpWithGoogle()).status).toBe(200);
        winningEntry = values.get(socialKey);
        const { inserted } = await store.setIfAbsent(input);
        return { inserted };
      }
    });

    const response = await us.signUpWithGoogle();
    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatchObject({
      code: 'AUTHFN_REGION_MISMATCH', details: { regionId: 'eu' }
    });
    expect(winningEntry).toBeDefined();
    expect([...values]).toEqual([[socialKey, winningEntry]]);
    await expect(us.rowCounts()).resolves.toEqual([1, 0, 1]);
    await expect(eu.rowCounts()).resolves.toEqual([1, 0, 1]);
  });

  it.each([
    { entry: 'a legacy entry', before: ownerlessEntry, failProfileWrites: 0 },
    { entry: 'an empty directory', before: undefined, failProfileWrites: 1 }
  ])('preserves registration without operation state over $entry', async ({ before, failProfileWrites }) => {
    const { values, store } = createSharedDirectory();
    if (before) values.set(key, before);
    const lookupStore = { ...store, compareAndSet: undefined };
    const { config } = createRegion('us', lookupStore, failProfileWrites);
    const registration = registerUserRegion(config, { regions, lookupStore }, {
      user: { id: 'user_owner', primaryEmail: email },
      environment: { issuer: regions[0].authority, baseUrl: regions[0].authority, regionId: 'us' }
    });

    if (failProfileWrites) {
      await expect(registration).rejects.toThrow('profile write failed');
      expect(values.size).toBe(0);
    } else {
      await expect(registration).resolves.toMatchObject({ userId: 'user_owner' });
      expect(JSON.parse(values.get(key) ?? '{}')).toMatchObject({ userId: 'user_owner' });
    }
  });

  it('removes both directory keys on account deletion with empty hooks', async () => {
    const { values, store } = createSharedDirectory();
    const us = createRegion('us', store);
    expect((await us.signUp()).status).toBe(200);
    const user = await findUserByPrimaryEmail(us.config, email);
    const entry = values.get(key);
    if (!user || !entry) throw new Error('Expected the registered user and lookup');
    values.set(email, entry);
    const { database } = us.config;
    const findOne = database.findOne.bind(database);
    const failOwnershipRead = vi.fn(() => { throw new Error('test ownership check failed'); });
    database.findOne = async <T>(query: Parameters<typeof findOne>[0]) => {
      if (query.model === 'region_profiles') failOwnershipRead();
      return findOne<T>(query);
    };

    await expect(deleteAccountForUser(us.config, {}, { user }))
      .resolves.toMatchObject({ deleted: true, counts: { passwordCredentials: 1, users: 1 } });

    expect(failOwnershipRead).not.toHaveBeenCalled();
    expect(values.size).toBe(0);
    await expect(us.rowCounts()).resolves.toEqual([0, 0, 0]);
  });

  it.each([false, true])('keeps a replacement safe from an older region (ignores TTL: %s)', async (ignoreTtl) => {
    const { values, store } = createSharedDirectory(ignoreTtl);
    expect((await createRegion('us', store, 1).signUp()).status).toBe(500);

    // What a region on the version before claims does: read, then insert into an
    // empty key, or write plainly over an entry of its own region without a user.
    const seen = await store.get(key);
    const oldValue = JSON.stringify({ ...JSON.parse(ownerlessEntry), userId: 'user_old_version' });
    const refresh = vi.spyOn(store, 'set');
    const finishOlderWrite = async () => {
      if (seen === null) return store.setIfAbsent({ key, value: oldValue });
      if (!JSON.parse(seen).userId) return store.set({ key, value: oldValue });
    };

    const region = ignoreTtl ? 'us' : 'eu';
    expect((await createRegion(region, store).signUp()).status).toBe(200);
    const replacement = values.get(key);
    await finishOlderWrite();
    expect(refresh).not.toHaveBeenCalled();
    expect(JSON.parse(replacement ?? '{}')).toMatchObject({ regionId: region });
    expect(values.get(key)).toBe(replacement);
  });

  it('releases an entry at once in a store that ignores a lifetime that is not positive', async () => {
    const store = createMemoryAtomicKVStore();
    expect((await createRegion('us', store, 1).signUp()).status).toBe(500);
    await vi.waitFor(async () => expect(await store.get(key)).toBeNull());
    expect((await createRegion('eu', store).signUp()).status).toBe(200);
  });

  it.each([
    { entry: 'of another namespace', extra: { namespace: 'other', claimId: 'claim_test' }, authority: regions[0].authority },
    { entry: 'written without a claim', extra: {}, authority: regions[0].authority },
    { entry: 'of another authority', extra: { namespace: 'authfn', claimId: 'claim_test' }, authority: 'https://other.example.com' }
  ])('never takes over an entry $entry', async ({ extra, authority }) => {
    const { values, store } = createSharedDirectory();
    const entry = JSON.stringify({ ...JSON.parse(ownerlessEntry), userId: 'user_elsewhere', authority, ...extra });
    values.set(key, entry);
    const us = createRegion('us', store);

    expect((await us.signUp()).status).toBe(409);
    expect(values.get(key)).toBe(entry);
    await expect(us.rowCounts()).resolves.toEqual([0, 0, 0]);
  });

  it('never takes over the entry of a user that this region still has', async () => {
    const { values, store } = createSharedDirectory();
    const us = createRegion('us', store);
    expect((await us.signUp()).status).toBe(200);
    const entry = values.get(key);
    // The owner changed the email, so the address is free in the database only.
    const owner = await findUserByPrimaryEmail(us.config, email);
    await us.config.database.update({
      model: 'users',
      where: [{ field: 'id', operator: 'eq', value: owner?.id }],
      data: { primaryEmail: 'renamed@example.com' },
      namespace: 'authfn'
    });

    expect((await us.signUp()).status).toBe(409);
    expect(values.get(key)).toBe(entry);
  });

  it.each([
    { failure: 'the swap reports an error', failing: 'store' },
    { failure: 'the cache cannot be cleared', failing: 'cache' }
  ])('keeps an entry claimed by another region right after the undo when $failure', async ({ failing }) => {
    const { values, store } = createSharedDirectory();
    const eu = createRegion('eu', store);
    let winningEntry: string | undefined;
    // The undo has landed. The other region takes the address, then the step fails.
    const claimElsewhereAndFail = async () => {
      if (!winningEntry && !values.has(key)) {
        expect((await eu.signUp()).status).toBe(200);
        winningEntry = values.get(key);
      }
      throw new Error('response lost');
    };
    const kv: KVStoreAdapter = {
      get: async () => null,
      set: async () => undefined,
      delete: claimElsewhereAndFail
    };
    const us = createRegion('us', {
      ...store,
      compareAndSet: async (input) => {
        const result = await store.compareAndSet(input);
        if (failing === 'store') await claimElsewhereAndFail();
        return result;
      }
    }, 1, failing === 'cache' ? kv : undefined);

    expect((await us.signUp()).status).toBe(500);
    expect(winningEntry).toBeDefined();
    expect(values.get(key)).toBe(winningEntry);
    await expect(us.rowCounts()).resolves.toEqual([0, 0, 0]);
  });

  it('keeps a named claim when a store ignores expiry and lets only its upgraded region take it over', async () => {
    const { values, store } = createSharedDirectory(true);
    const insert = vi.spyOn(store, 'setIfAbsent');
    expect((await createRegion('us', store, 1).signUp()).status).toBe(500);
    const claim = values.get(key);
    expect(claim).toBe(insert.mock.calls.find(([input]) => input.key === key)?.[0].value);
    const olderRegionRead = JSON.parse(claim ?? '{}');
    // An older region refreshes only entries with no user id.
    expect(olderRegionRead).toMatchObject({
      identifier: email,
      regionId: 'us',
      authority: regions[0].authority,
      userId: expect.any(String),
      claimId: expect.any(String)
    });
    const eu = createRegion('eu', store);
    const conflict = await eu.signUp();
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).error).toMatchObject({ code: 'AUTHFN_REGION_MISMATCH' });
    expect(values.get(key)).toBe(claim);
    await expect(eu.rowCounts()).resolves.toEqual([0, 0, 0]);

    const us = createRegion('us', store);
    expect((await us.signUp()).status).toBe(200);
    const user = await findUserByPrimaryEmail(us.config, email);
    expect(user?.id).not.toBe(olderRegionRead.userId);
    expect(JSON.parse(values.get(key) ?? '{}')).toMatchObject({ userId: user?.id, regionId: 'us' });
  });
});
