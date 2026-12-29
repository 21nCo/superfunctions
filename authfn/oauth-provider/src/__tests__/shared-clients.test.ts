import { createMemoryAtomicKVStore } from '@superfunctions/db/adapters';
import { authfn } from 'authfn';
import { describe, expect, it, vi } from 'vitest';
import {
  authFnOAuthProviderPlugin,
  createKVOAuthRegisteredClientStore,
  InvalidRegisteredClientError,
  type OAuthClientRegistrationConfig,
  type OAuthConsentInput,
  type OAuthProviderClient,
  type OAuthRegisteredClientStore
} from '../index.js';
import { ORIGIN, RFC7636_VERIFIER, setupProvider } from './harness.js';

type Provider = Awaited<ReturnType<typeof setupProvider>>;

const REDIRECT = 'https://client.example.com/callback';
const CLIENT_NAME = 'Example OAuth Client';
const CLIENT_ID = `ocd_${'0'.repeat(24)}`;
const RESOURCE = 'https://api.example.com/mcp';
const SCOPE = 'example:read';
const AUTHORIZE_URL = `${ORIGIN}/auth/oauth/authorize`;

function exampleReceiver(region: Provider, registration: OAuthClientRegistrationConfig) {
  const consents: OAuthConsentInput[] = [];
  const server = authfn({ scopes: { example: ['read'] }, plugins: [authFnOAuthProviderPlugin()] }).createServer({
    database: region.database,
    pluginRuntime: {
      oauthProvider: {
        clients: [],
        resources: [{ resource: RESOURCE, scopes: [SCOPE] }],
        registration,
        now: region.now,
        loginRequired: () => new Response('sign in', { status: 401 }),
        consent: (input) => {
          consents.push(input);
          return new Response('consent page');
        }
      }
    }
  });
  return {
    server,
    consents,
    authorize(client: OAuthProviderClient) {
      const query = region.authorizeQuery({ resource: RESOURCE, scope: SCOPE }, client);
      return server.router.handle(new Request(`${AUTHORIZE_URL}?${query}`, { headers: { cookie: region.cookie } }));
    }
  };
}

function clientKey(clientId: string): string {
  return `authfn:oauth-provider:registered-client:${clientId}`;
}

function clientFor(clientId: string, redirectUri = REDIRECT): OAuthProviderClient {
  return { clientId, name: CLIENT_NAME, redirectUris: [redirectUri] };
}

async function register(provider: Provider, redirectUri = REDIRECT): Promise<OAuthProviderClient> {
  const response = await provider.register({ client_name: CLIENT_NAME, redirect_uris: [redirectUri] });
  expect(response.status).toBe(201);
  const { client_id } = await response.json() as { client_id: string };
  return clientFor(client_id, redirectUri);
}

async function expectUnknown(response: Response): Promise<void> {
  expect(response.status).toBe(400);
  expect(response.headers.get('location')).toBeNull();
  expect(await response.json()).toMatchObject({ error: 'invalid_request', error_description: 'Unknown client_id' });
}

describe('shared dynamic client registration', () => {
  it.each(['shared', 'regional'] as const)('uses %s registration storage across two regional databases', async (storage) => {
    const clientStore = storage === 'shared' ? createKVOAuthRegisteredClientStore(createMemoryAtomicKVStore()) : undefined;
    const registration = { dynamic: true, clientStore, rateLimit: { global: 1 } };
    const first = await setupProvider({ registration });
    const second = await setupProvider({ registration });
    const client = await register(first);
    expect(first.database).not.toBe(second.database);
    const localClients = await first.database.findMany({ model: 'oauth_provider_clients', namespace: 'authfn' });
    expect(localClients).toHaveLength(storage === 'shared' ? 0 : 1);

    const { server, consents, authorize } = exampleReceiver(second, registration);
    if (storage === 'regional') {
      await expectUnknown(await authorize(client));
      return;
    }
    const consent = await authorize(client);
    expect(consent.status).toBe(200);
    expect(consents[0].client).toEqual({ clientId: client.clientId, name: CLIENT_NAME, trusted: false });
    const approved = await server.router.handle(new Request(AUTHORIZE_URL, {
      method: 'POST',
      headers: { cookie: second.cookie, 'content-type': 'application/json', 'x-authfn-csrf': second.session.csrfToken },
      body: JSON.stringify({ ...consents[0].params, decision: 'approve' })
    }));
    expect(approved.status).toBe(200);
    const { data } = await approved.json() as { data: { redirectTo: string } };
    const code = new URL(data.redirectTo).searchParams.get('code');
    expect(code).toBeTruthy();
    const exchanged = await server.router.handle(new Request(`${ORIGIN}/auth/oauth/token`, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: code!,
        client_id: client.clientId,
        redirect_uri: REDIRECT,
        code_verifier: RFC7636_VERIFIER
      })
    }));
    expect(exchanged.status).toBe(200);
    expect(await exchanged.json()).toMatchObject({ token_type: 'Bearer', scope: SCOPE });
    expect((await second.register({ redirect_uris: [REDIRECT] })).status).toBe(201);
    expect((await first.register({ redirect_uris: [REDIRECT] })).status).toBe(429);
  });

  it('falls back to the local database for a previously registered client', async () => {
    const region = await setupProvider({ registration: { dynamic: true } });
    const client = await register(region);
    const clientStore = createKVOAuthRegisteredClientStore(createMemoryAtomicKVStore());
    const receiver = exampleReceiver(region, { clientStore });
    const response = await receiver.authorize(client);
    expect(response.status).toBe(200);
    expect(receiver.consents[0].client.clientId).toBe(client.clientId);

    const withDamagedRecord = exampleReceiver(region, {
      clientStore: {
        ...clientStore,
        async find() { throw new InvalidRegisteredClientError('test record could not be decoded'); }
      }
    });
    await expectUnknown(await withDamagedRecord.authorize(client));
    expect(withDamagedRecord.consents).toHaveLength(0);

    const withUnavailableStore = exampleReceiver(region, {
      clientStore: createKVOAuthRegisteredClientStore({
        ...createMemoryAtomicKVStore(),
        async get() { throw new Error('test store unavailable'); }
      })
    });
    const failed = await withUnavailableStore.authorize(client);
    expect(failed.status).toBe(503);
    expect(await failed.json()).toMatchObject({ error: 'temporarily_unavailable' });
  });

  it.each(['rejects', 'hangs', 'throws'] as const)('returns a retryable error when a shared-store operation %s', async (mode) => {
    const unavailable = <T>(): Promise<T> => {
      if (mode === 'hangs') return new Promise<T>(() => {});
      const error = new Error('test store unavailable');
      if (mode === 'throws') throw error;
      return Promise.reject(error);
    };
    const clientStore: OAuthRegisteredClientStore = { create: unavailable, find: unavailable };
    const provider = await setupProvider({ registration: { dynamic: true, clientStore }, device: {} });
    const responses = await Promise.all([
      provider.register({ redirect_uris: [REDIRECT] }),
      provider.getAuthorize(provider.authorizeQuery({}, clientFor(CLIENT_ID))),
      provider.token({ grant_type: 'authorization_code', client_id: CLIENT_ID }),
      provider.handle('/auth/oauth/device_authorization', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: CLIENT_ID })
      })
    ]);
    for (const response of responses) {
      expect(response.status).toBe(503);
      expect(response.headers.get('location')).toBeNull();
      expect(await response.json()).toMatchObject({ error: 'temporarily_unavailable' });
    }
    expect(provider.consents).toHaveLength(0);
  }, 8_000);

  it('stores registrations atomically and without expiry, and restores the date', async () => {
    const kv = createMemoryAtomicKVStore();
    const setIfAbsent = vi.spyOn(kv, 'setIfAbsent');
    const store = createKVOAuthRegisteredClientStore(kv);
    const client = { ...clientFor(CLIENT_ID), createdAt: new Date('2026-01-01T00:00:00Z') };
    await store.create(client);
    expect(setIfAbsent).toHaveBeenCalledWith({ key: clientKey(CLIENT_ID), value: JSON.stringify(client) });
    await expect(store.create({ ...client, name: 'Another Client' })).rejects.toThrow('already registered');
    expect(await store.find(CLIENT_ID)).toEqual(client);
  });

  it.each([
    { description: 'invalid JSON' },
    { description: 'a different client ID', overrides: { clientId: CLIENT_ID } },
    { description: 'an invalid date', overrides: { createdAt: 'bad date' } },
    { description: 'a forbidden redirect URI', overrides: { redirectUris: ['http://client.example.com/callback'] } }
  ])('rejects a shared entry with $description even when a legacy record exists', async ({ overrides }) => {
    const region = await setupProvider({ registration: { dynamic: true } });
    const client = await register(region);
    const kv = createMemoryAtomicKVStore();
    const value = overrides ? JSON.stringify({ ...client, createdAt: region.now(), ...overrides }) : '{';
    await kv.set({ key: clientKey(client.clientId), value });
    const withSharedStore = region.instance({ clientStore: createKVOAuthRegisteredClientStore(kv) });
    await expectUnknown(await withSharedStore(`/auth/oauth/authorize?${region.authorizeQuery({}, client)}`, {
      headers: { cookie: region.cookie }
    }));
    expect(region.consents).toHaveLength(0);
  });

  it.each([
    { description: 'a mismatched ID', client: clientFor(`ocd_${'1'.repeat(24)}`) },
    { description: 'a missing redirect URI entry', client: { ...clientFor(CLIENT_ID), redirectUris: Array<string>(1) } }
  ])('rejects a custom store record with $description', async ({ client }) => {
    const clientStore: OAuthRegisteredClientStore = {
      async create() {},
      async find() {
        return { ...client, createdAt: new Date() };
      }
    };
    const provider = await setupProvider({ registration: { clientStore } });
    await expectUnknown(await provider.getAuthorize(provider.authorizeQuery({}, clientFor(CLIENT_ID))));
  });

  it('rejects a malformed client ID without querying shared storage', async () => {
    const kv = createMemoryAtomicKVStore();
    const get = vi.spyOn(kv, 'get');
    const provider = await setupProvider({ registration: { clientStore: createKVOAuthRegisteredClientStore(kv) } });
    const client = clientFor('ocd_not-a-generated-id');
    await expectUnknown(await provider.getAuthorize(provider.authorizeQuery({}, client)));
    expect(get).not.toHaveBeenCalled();
  });

  it('uses the receiving region’s redirect policy for an existing shared registration', async () => {
    const clientStore = createKVOAuthRegisteredClientStore(createMemoryAtomicKVStore());
    const first = await setupProvider({ registration: { dynamic: true, clientStore, redirectPolicy: { allowLocalhostLoopback: true } } });
    const client = await register(first, 'http://localhost:7123/callback');
    const second = await setupProvider({ registration: { clientStore } });
    const response = await second.getAuthorize(second.authorizeQuery({}, client));
    expect(response.status).toBe(400);
    expect(response.headers.get('location')).toBeNull();
    expect(await response.json()).toMatchObject({ error_description: 'redirect_uri is missing or not registered for this client' });
    expect(second.consents).toHaveLength(0);
  });
});
