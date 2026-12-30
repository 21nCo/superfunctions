import { describe, expect, it } from 'vitest';
import { memoryAdapter } from '@superfunctions/db/adapters';
import { OAUTH_DEVICE_CODE_GRANT_TYPE, type OAuthClientRegistrationConfig, type OAuthDynamicRedirectPolicy, type OAuthProviderClient } from '../index.js';
// The metadata documents these clients publish, as served on 2026-12-27.
import CLAUDE from './fixtures/client-documents/claude.json' with { type: 'json' };
import CLAUDE_CODE from './fixtures/client-documents/claude-code.json' with { type: 'json' };
import CODEX from './fixtures/client-documents/codex.json' with { type: 'json' };
// Codex also has a document per callback ID, served only for a real one: its recorded shape with a made-up ID.
import CODEX_CALLBACK from './fixtures/client-documents/codex-callback.json' with { type: 'json' };
import VSCODE from './fixtures/client-documents/vscode.json' with { type: 'json' };
import { createProviderApp, documentFetch, MEMOTRON, RESOURCES, RFC7636_VERIFIER, setupProvider } from './harness.js';

type Provider = Awaited<ReturnType<typeof setupProvider>>;
type Handle = (path: string, init?: RequestInit) => Promise<Response>;

const JWT_BEARER_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
const LOCALHOST_ON: Partial<OAuthClientRegistrationConfig> = { documentRedirectPolicy: { allowLocalhostLoopback: true } };
/** The switch off: absent, empty and explicitly false. */
const LOCALHOST_OFF: Partial<OAuthClientRegistrationConfig>[] = [
  {},
  { documentRedirectPolicy: {} },
  { documentRedirectPolicy: { allowLocalhostLoopback: false } }
];
const PUBLISHED = [CLAUDE, VSCODE, CLAUDE_CODE, CODEX, CODEX_CALLBACK];

const HOST_URL = 'https://mcp.example.com/oauth/client.json';

/** A document of a made-up host; `overrides` replace its fields. */
function hostDocument(overrides: Record<string, unknown>) {
  return { client_id: HOST_URL, redirect_uris: ['https://mcp.example.com/cb'], token_endpoint_auth_method: 'none', ...overrides };
}

/** Registration through the published documents, plus `extra` ones, which win. */
function documentRegistration(
  policy: Partial<OAuthClientRegistrationConfig>,
  ...extra: { client_id: string }[]
): OAuthClientRegistrationConfig {
  const documents = Object.fromEntries([...PUBLISHED, ...extra].map((document) => [document.client_id, document]));
  return { metadataDocuments: true, fetch: documentFetch(documents).impl, ...policy };
}

const setup = (policy: Partial<OAuthClientRegistrationConfig>, ...extra: { client_id: string }[]) =>
  setupProvider({ registration: documentRegistration(policy, ...extra) });

/** A redirect URI with userinfo, built at runtime: as a literal it would read as a URL with credentials. */
const withUserinfo = (userinfo: string, rest: string) => `http://${[userinfo, rest].join('@')}`;

function client(clientId: string, redirectUri: string): OAuthProviderClient {
  return { clientId, name: '', redirectUris: [redirectUri] };
}

async function authorizeCode(provider: Provider, clientId: string, redirectUri: string): Promise<string> {
  const redirected = await provider.authorize({}, client(clientId, redirectUri));
  // The code goes to exactly the requested URI, port included.
  expect(redirected.href.startsWith(`${redirectUri}?code=`), redirected.href).toBe(true);
  return redirected.searchParams.get('code')!;
}

function codeForm(clientId: string, code: string, redirectUri: string): Record<string, string> {
  return { grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: RFC7636_VERIFIER, client_id: clientId };
}

/** The status of the authorization request, asserting that a refusal never redirects. */
async function authorizeStatus(provider: Provider, clientId: string, redirectUri: string, handle: Handle = provider.handle) {
  const response = await handle(`/auth/oauth/authorize?${provider.authorizeQuery({}, client(clientId, redirectUri))}`, {
    headers: { cookie: provider.cookie }
  });
  if (response.status !== 200) {
    expect(response.headers.get('location'), redirectUri).toBeNull();
    expect(await response.json(), redirectUri).toMatchObject({ error: 'invalid_request' });
  }
  return response.status;
}

/** A token request to another instance (see `Provider.instance`). */
const postToken = (handle: Handle, form: Record<string, string>) => handle('/auth/oauth/token', {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(form)
});

async function expectError(response: Response, error: string): Promise<void> {
  expect(response.status).toBe(400);
  const body = await response.json() as Record<string, unknown>;
  expect(body).toMatchObject({ error });
  expect(body).not.toHaveProperty('access_token');
}

const storedDocuments = (provider: Provider) =>
  provider.database.findMany<Record<string, unknown>>({ model: 'oauth_provider_document_clients', namespace: 'authfn' });

describe('metadata documents of published clients (AUTH-201)', () => {
  it.each([
    { document: CLAUDE, redirectUri: 'https://claude.ai/api/mcp/auth_callback', policy: {} },
    { document: VSCODE, redirectUri: 'http://127.0.0.1:33418/', policy: {} },
    { document: VSCODE, redirectUri: 'https://vscode.dev/redirect', policy: {} },
    { document: CLAUDE_CODE, redirectUri: 'http://localhost:54321/callback', policy: LOCALHOST_ON },
    { document: CLAUDE_CODE, redirectUri: 'http://127.0.0.1:54321/callback', policy: LOCALHOST_ON },
    { document: CODEX, redirectUri: 'http://127.0.0.1:49188/callback', policy: LOCALHOST_ON },
    { document: CODEX, redirectUri: 'http://localhost:49188/callback', policy: LOCALHOST_ON },
    { document: CODEX_CALLBACK, redirectUri: 'http://127.0.0.1:49188/callback/codex-test-client', policy: LOCALHOST_ON },
    { document: CODEX_CALLBACK, redirectUri: 'http://localhost:49188/callback/codex-test-client', policy: LOCALHOST_ON }
  ])('$document.client_name connects through $redirectUri: consent, PKCE code exchange and refresh', async ({ document, redirectUri, policy }) => {
    const provider = await setup(policy);
    const clientId = document.client_id;
    const code = await authorizeCode(provider, clientId, redirectUri);
    expect(provider.consents.map((consent) => consent.client)).toEqual([{ clientId, name: document.client_name, trusted: false }]);

    const exchanged = await provider.token(codeForm(clientId, code, redirectUri));
    expect(exchanged.status).toBe(200);
    const tokens = await exchanged.json() as { refresh_token: string };
    const refreshed = await provider.token({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId });
    expect(refreshed.status).toBe(200);
    expect(await refreshed.json()).toMatchObject({ token_type: 'Bearer', scope: 'memotron:read memotron:write' });
  });

  it('refuses the documents that list http://localhost while the switch is off, also at their other redirect URIs', async () => {
    for (const policy of [
      ...LOCALHOST_OFF,
      // The dynamic registration policy does not reach documents.
      { dynamic: true, redirectPolicy: { allowLocalhostLoopback: true } }
    ]) {
      const provider = await setup(policy);
      for (const document of [CLAUDE_CODE, CODEX, CODEX_CALLBACK]) {
        for (const redirectUri of document.redirect_uris) {
          expect(await authorizeStatus(provider, document.client_id, redirectUri), redirectUri).toBe(400);
        }
      }
      expect(await storedDocuments(provider)).toEqual([]);
    }
  });
});

describe('grant types of a metadata document (AUTH-201)', () => {
  it('ignores the ones this server does not offer: not stored, not advertised, and refused at the token endpoint', async () => {
    const provider = await setup({});
    await authorizeCode(provider, CLAUDE.client_id, CLAUDE.redirect_uris[0]);
    await authorizeCode(provider, VSCODE.client_id, VSCODE.redirect_uris[0]);
    const stored = await storedDocuments(provider);
    expect(stored).toHaveLength(2);
    for (const row of stored) {
      expect(Object.keys(row).sort()).toEqual(['claimId', 'fetchedAt', 'id', 'name', 'redirectUris']);
      expect(JSON.stringify(row)).not.toContain('grant-type');
    }
    const advertised = await (await provider.handle('/auth/.well-known/oauth-authorization-server')).json();
    expect(advertised).toMatchObject({ grant_types_supported: ['authorization_code', 'refresh_token'] });
    await expectError(
      await provider.token({ grant_type: JWT_BEARER_GRANT_TYPE, assertion: 'test-assertion', client_id: CLAUDE.client_id }),
      'unsupported_grant_type'
    );
    await expectError(
      await provider.token({ grant_type: OAUTH_DEVICE_CODE_GRANT_TYPE, device_code: 'test-device-code', client_id: VSCODE.client_id }),
      'unsupported_grant_type'
    );
  });

  it('naming the device grant does not admit a document client to it while it is on', async () => {
    const provider = await setupProvider({ registration: documentRegistration({}), device: {} });
    await expectError(await provider.handle('/auth/oauth/device_authorization', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: VSCODE.client_id, resource: MEMOTRON })
    }), 'unauthorized_client');
    expect(await provider.database.findMany({ model: 'oauth_provider_device_codes', namespace: 'authfn' })).toEqual([]);
    await expectError(
      await provider.token({ grant_type: OAUTH_DEVICE_CODE_GRANT_TYPE, device_code: 'test-device-code', client_id: VSCODE.client_id }),
      'invalid_grant'
    );
  });

  it.each([
    ['only grants this server does not offer', { grant_types: [JWT_BEARER_GRANT_TYPE, OAUTH_DEVICE_CODE_GRANT_TYPE] }],
    ['no authorization_code', { grant_types: ['refresh_token', JWT_BEARER_GRANT_TYPE] }],
    ['another spelling of authorization_code', { grant_types: ['Authorization_Code'] }],
    ['an empty list', { grant_types: [] }],
    ['a string instead of a list', { grant_types: 'authorization_code' }],
    ['a list that is not only strings', { grant_types: ['authorization_code', 1] }],
    ['null', { grant_types: null }],
    ['a client secret', { grant_types: CLAUDE.grant_types, client_secret: 'test-client-secret' }],
    ['another token endpoint auth method', { grant_types: CLAUDE.grant_types, token_endpoint_auth_method: 'private_key_jwt' }],
    ['a secret auth method', { grant_types: CLAUDE.grant_types, token_endpoint_auth_method: 'client_secret_post' }],
    ['only another supported auth method', { token_endpoint_auth_method: undefined, token_endpoint_auth_methods_supported: ['private_key_jwt'] }],
    ['none only as its single auth method', { token_endpoint_auth_methods_supported: ['private_key_jwt'] }],
    ['supported auth methods that are not a list', { token_endpoint_auth_methods_supported: 'none' }],
    ['another response type', { grant_types: CLAUDE.grant_types, response_types: ['code', 'token'] }]
  ])('still refuses a document with %s', async (_, overrides) => {
    const provider = await setup(LOCALHOST_ON, hostDocument(overrides));
    expect(await authorizeStatus(provider, HOST_URL, 'https://mcp.example.com/cb')).toBe(400);
    expect(await storedDocuments(provider)).toEqual([]);
  });

  it('redeems a device code only for a client that is configured at that moment', async () => {
    const configured = { ...client(HOST_URL, 'https://mcp.example.com/cb'), clientSecret: 'test-client-secret' };
    const registration = documentRegistration({}, hostDocument({ grant_types: VSCODE.grant_types }));
    const provider = await setupProvider({ registration, clients: [configured], device: {} });
    const authorization = `Basic ${btoa(`${encodeURIComponent(HOST_URL)}:test-client-secret`)}`;
    const started = await provider.handle('/auth/oauth/device_authorization', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', authorization },
      body: new URLSearchParams({ resource: MEMOTRON })
    });
    const device = await started.json() as { device_code: string; user_code: string };
    const decided = await provider.handle('/auth/oauth/device', {
      method: 'POST',
      headers: { cookie: provider.cookie, 'content-type': 'application/json', 'x-authfn-csrf': provider.session.csrfToken },
      body: JSON.stringify({ user_code: device.user_code, decision: 'approve' })
    });
    expect(decided.status).toBe(200);
    const form = { grant_type: OAUTH_DEVICE_CODE_GRANT_TYPE, device_code: device.device_code };
    await expectError(await postToken(provider.instance(registration, []), { ...form, client_id: HOST_URL }), 'unauthorized_client');
    // The refusal does not spend the code.
    expect((await provider.token(form, { authorization })).status).toBe(200);
  });

  it('dynamic registration still refuses a grant this server does not offer', async () => {
    const provider = await setup({ ...LOCALHOST_ON, dynamic: true });
    for (const document of [CLAUDE, VSCODE]) {
      await expectError(await provider.register({ redirect_uris: document.redirect_uris, grant_types: document.grant_types }), 'invalid_client_metadata');
    }
  });
});

describe('http://localhost in a metadata document (AUTH-201)', () => {
  it.each([
    'http://mcp.example.com/cb',
    'http://localhost.example.com/callback',
    'http://sub.localhost/callback',
    'http://localhost./callback',
    'http://localhost.:8765/callback',
    'http://localhost%2e/callback',
    'http://LOCALHOST/callback',
    'http://Localhost:8765/callback',
    'HTTP://localhost/callback',
    'http://%6cocalhost/callback',
    'http:localhost/callback',
    'http:/localhost/callback',
    'http://localhost:/callback',
    'http://localhost:99999/callback',
    withUserinfo('user', 'localhost/callback'),
    withUserinfo('localhost', 'example.com/cb'),
    withUserinfo('localhost:8765', 'example.com/cb'),
    'http://localhost\\callback',
    withUserinfo('localhost\\', 'example.com/cb'),
    'http://localhost/a\\b',
    'http://localhost/callback#fragment',
    'http://localhost/callback?code=injected',
    'http://10.0.0.1/callback',
    'http://192.168.1.10/callback',
    'http://169.254.169.254/callback',
    'http://127.0.0.2/callback',
    'http://0.0.0.0/callback',
    'http://[::1]/callback',
    'http://[::1]:8765/callback',
    'com.example.app:/callback'
  ])('refuses a document that lists %s with the switch on or off', async (redirectUri) => {
    for (const policy of [LOCALHOST_ON, ...LOCALHOST_OFF]) {
      const provider = await setup(policy, hostDocument({ redirect_uris: ['https://mcp.example.com/cb', redirectUri] }));
      expect(await authorizeStatus(provider, HOST_URL, redirectUri)).toBe(400);
      expect(await authorizeStatus(provider, HOST_URL, 'https://mcp.example.com/cb')).toBe(400);
      expect(await storedDocuments(provider)).toEqual([]);
    }
  });

  it('matches a requested localhost URI in everything but the port, byte for byte', async () => {
    const provider = await setup(LOCALHOST_ON, hostDocument({ redirect_uris: ['http://localhost:8765/callback?client=cli'] }));
    for (const redirectUri of ['http://localhost:8765/callback?client=cli', 'http://localhost/callback?client=cli', 'http://localhost:1/callback?client=cli']) {
      expect(await authorizeStatus(provider, HOST_URL, redirectUri), redirectUri).toBe(200);
    }
    const admitted = provider.consents.length;
    for (const redirectUri of [
      'http://localhost:8765/callback',
      'http://localhost:8765/callback?client=other',
      'http://localhost:8765/callback?client=cli&x=1',
      'http://localhost:8765/callback/?client=cli',
      'http://localhost:8765/x/../callback?client=cli',
      'http://localhost:8765/%63allback?client=cli',
      'http://localhost:8765/callback?client=cli#',
      'http://localhost:/callback?client=cli',
      'http://localhost:99999/callback?client=cli',
      'http://localhost:000001/callback?client=cli',
      'http://localhost:+1/callback?client=cli',
      'http://localhost:87\t65/callback?client=cli',
      'http://localhost.:8765/callback?client=cli',
      'http://LOCALHOST:8765/callback?client=cli',
      'HTTP://localhost:8765/callback?client=cli',
      'https://localhost:8765/callback?client=cli',
      withUserinfo('user', 'localhost:8765/callback?client=cli'),
      withUserinfo('localhost:8765', 'example.com/callback?client=cli'),
      'http://localhost\\callback?client=cli',
      'http://localhost.example.com:8765/callback?client=cli',
      'http://sub.localhost:8765/callback?client=cli',
      // Loopback addresses are other hosts than the name.
      'http://127.0.0.1:8765/callback?client=cli',
      'http://[::1]:8765/callback?client=cli'
    ]) {
      expect(await authorizeStatus(provider, HOST_URL, redirectUri), redirectUri).toBe(400);
    }
    expect(provider.consents).toHaveLength(admitted);
  });

  it('localhost is not admitted by a document that lists only 127.0.0.1', async () => {
    const provider = await setup(LOCALHOST_ON, hostDocument({ redirect_uris: ['http://127.0.0.1/callback'] }));
    expect(await authorizeStatus(provider, HOST_URL, 'http://127.0.0.1:8765/callback')).toBe(200);
    expect(await authorizeStatus(provider, HOST_URL, 'http://localhost:8765/callback')).toBe(400);
  });

  it('binds the code to the redirect URI of its authorization request, port included', async () => {
    const provider = await setup(LOCALHOST_ON);
    const clientId = CLAUDE_CODE.client_id;
    const redirectUri = 'http://localhost:54321/callback';
    const code = await authorizeCode(provider, clientId, redirectUri);
    for (const other of ['http://localhost:54322/callback', 'http://localhost/callback', 'http://127.0.0.1:54321/callback']) {
      await expectError(await provider.token(codeForm(clientId, code, other)), 'invalid_grant');
    }
    expect((await provider.token(codeForm(clientId, code, redirectUri))).status).toBe(200);
  });

  it.each(LOCALHOST_OFF)('turning the switch off (%o) stops a stored localhost URI and a code already issued to one', async (off) => {
    const provider = await setup(LOCALHOST_ON);
    const clientId = CLAUDE_CODE.client_id;
    const localhost = 'http://localhost:54321/callback';
    const loopback = 'http://127.0.0.1:54321/callback';
    const issued = await authorizeCode(provider, clientId, localhost);
    const spent = await authorizeCode(provider, clientId, localhost);
    const spentTokens = await (await provider.token(codeForm(clientId, spent, localhost))).json() as { access_token: string };
    const other = await authorizeCode(provider, clientId, loopback);

    const handle = provider.instance(documentRegistration(off));
    const exchange = (code: string, redirectUri: string) => handle('/auth/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(codeForm(clientId, code, redirectUri))
    });
    for (const redirectUri of [localhost, 'http://localhost/callback']) {
      expect(await authorizeStatus(provider, clientId, redirectUri, handle)).toBe(400);
    }
    await expectError(await exchange(issued, localhost), 'invalid_grant');
    // Replaying a spent code still revokes its grant.
    expect((await provider.introspect(spentTokens.access_token)).body).toMatchObject({ active: true });
    await expectError(await exchange(spent, localhost), 'invalid_grant');
    expect((await provider.introspect(spentTokens.access_token)).body).toEqual({ active: false });
    // Its other redirect URI follows the default rules while the stored document is current.
    expect(await authorizeStatus(provider, clientId, loopback, handle)).toBe(200);
    expect((await exchange(other, loopback)).status).toBe(200);

    // The next refetch refuses the whole document, as for a new client.
    provider.advance(5 * 60 + 1);
    expect(await authorizeStatus(provider, clientId, loopback, handle)).toBe(400);
    expect(await storedDocuments(provider)).toEqual([]);
  });

  it.each([
    ['its document is gone', null, LOCALHOST_ON],
    ['the switch is off', undefined, {}]
  ])('a spent code presented again revokes its grant also when %s', async (_, gone, policy) => {
    const provider = await setup(LOCALHOST_ON);
    const clientId = CLAUDE_CODE.client_id;
    const redirectUri = 'http://localhost:54321/callback';
    const form = codeForm(clientId, await authorizeCode(provider, clientId, redirectUri), redirectUri);
    const unspent = codeForm(clientId, await authorizeCode(provider, clientId, redirectUri), redirectUri);
    const tokens = await (await provider.token(form)).json() as { access_token: string };
    const active = async () => (await provider.introspect(tokens.access_token)).body.active;

    provider.advance(5 * 60 + 1);
    const registration = documentRegistration(policy);
    const handle = provider.instance(gone === null ? { ...registration, fetch: documentFetch({}).impl } : registration);
    // Only the holder of everything the code is bound to revokes.
    for (const wrong of [
      { ...form, redirect_uri: 'http://localhost:54322/callback' },
      { ...form, code_verifier: `${RFC7636_VERIFIER.slice(0, -1)}A` },
      { ...form, client_id: CODEX.client_id },
      { ...form, client_secret: 'test-client-secret' },
      unspent
    ]) {
      await expectError(await postToken(handle, wrong), 'invalid_client');
      expect(await active()).toBe(true);
    }
    await expectError(await postToken(handle, form), 'invalid_client');
    expect(await active()).toBe(false);
  });

  it('checks the switch for a localhost code also when its client is configured by the time of the exchange', async () => {
    const provider = await setup(LOCALHOST_ON);
    const clientId = CLAUDE_CODE.client_id;
    const redirectUri = 'http://localhost:54321/callback';
    const loopback = 'http://127.0.0.1:54321/callback';
    const code = await authorizeCode(provider, clientId, redirectUri);
    const other = await authorizeCode(provider, clientId, loopback);
    const exchangeAt = (registration: OAuthClientRegistrationConfig, form: Record<string, string>) =>
      provider.instance(registration, [client(clientId, 'http://127.0.0.1/callback')])('/auth/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(form)
      });
    await expectError(await exchangeAt(documentRegistration({}), codeForm(clientId, code, redirectUri)), 'invalid_grant');
    expect((await exchangeAt(documentRegistration({}), codeForm(clientId, other, loopback))).status).toBe(200);
    expect((await exchangeAt(documentRegistration(LOCALHOST_ON), codeForm(clientId, code, redirectUri))).status).toBe(200);
  });

  it('reads the switch on every request of a running server', async () => {
    const documentRedirectPolicy = { allowLocalhostLoopback: true };
    const provider = await setup({ documentRedirectPolicy });
    const clientId = CLAUDE_CODE.client_id;
    const redirectUri = 'http://localhost:54321/callback';
    const code = await authorizeCode(provider, clientId, redirectUri);
    documentRedirectPolicy.allowLocalhostLoopback = false;
    expect(await authorizeStatus(provider, clientId, redirectUri)).toBe(400);
    await expectError(await provider.token(codeForm(clientId, code, redirectUri)), 'invalid_grant');
  });

  it('takes only the localhost switch from a policy replaced on a running server, never native schemes', async () => {
    const documentRedirectPolicy: OAuthDynamicRedirectPolicy = { allowLocalhostLoopback: true };
    const native = 'exampleapp:/callback';
    const provider = await setup({ documentRedirectPolicy }, hostDocument({ redirect_uris: [native, 'http://localhost/callback'] }));
    documentRedirectPolicy.allowedNativeSchemes = ['exampleapp'];
    for (const redirectUri of [native, 'http://localhost/callback']) {
      expect(await authorizeStatus(provider, HOST_URL, redirectUri), redirectUri).toBe(400);
    }
    expect(await storedDocuments(provider)).toEqual([]);
  });

  it('issues no code for a localhost URI that its port makes longer than 2048 characters', async () => {
    const registered = `http://localhost/${'x'.repeat(2048 - 'http://localhost/'.length)}`;
    const withPort = (uri: string) => uri.replace('localhost', 'localhost:54321');
    const provider = await setup(LOCALHOST_ON, hostDocument({ redirect_uris: [registered, registered.slice(0, -6)] }));
    expect(await authorizeStatus(provider, HOST_URL, withPort(registered))).toBe(400);
    // The longest one admitted is also redeemed.
    const longest = withPort(registered.slice(0, -6));
    expect(longest).toHaveLength(2048);
    const code = await authorizeCode(provider, HOST_URL, longest);
    expect((await provider.token(codeForm(HOST_URL, code, longest))).status).toBe(200);
  });

  it('a changed document that drops its localhost URI no longer authorizes there', async () => {
    const document = hostDocument({ redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback'] });
    const provider = await setup(LOCALHOST_ON, document);
    expect(await authorizeStatus(provider, HOST_URL, 'http://localhost:8765/callback')).toBe(200);
    document.redirect_uris = ['http://127.0.0.1/callback'];
    provider.advance(5 * 60 + 1);
    expect(await authorizeStatus(provider, HOST_URL, 'http://localhost:8765/callback')).toBe(400);
    expect(await authorizeStatus(provider, HOST_URL, 'http://127.0.0.1:8765/callback')).toBe(200);
  });

  it('leaves dynamic registration alone: its own policy decides, and its localhost port does not vary', async () => {
    const provider = await setup({ ...LOCALHOST_ON, dynamic: true });
    await expectError(await provider.register({ redirect_uris: ['http://localhost:8765/callback'] }), 'invalid_redirect_uri');

    const both = await setup({ ...LOCALHOST_ON, dynamic: true, redirectPolicy: { allowLocalhostLoopback: true } });
    const registered = await both.register({ redirect_uris: ['http://localhost:8765/callback'] });
    const { client_id: clientId } = await registered.json() as { client_id: string };
    expect(await authorizeStatus(both, clientId, 'http://localhost:8765/callback')).toBe(200);
    expect(await authorizeStatus(both, clientId, 'http://localhost:8766/callback')).toBe(400);
    expect(await authorizeStatus(both, clientId, 'http://localhost/callback')).toBe(400);
  });

  it('refuses a malformed documentRedirectPolicy at startup', () => {
    const create = (documentRedirectPolicy: unknown) => () => createProviderApp().createServer({
      database: memoryAdapter({ debug: false }),
      pluginRuntime: {
        oauthProvider: {
          clients: [],
          resources: RESOURCES,
          registration: { documentRedirectPolicy } as OAuthClientRegistrationConfig,
          loginRequired: () => new Response(null),
          consent: () => new Response(null)
        }
      }
    });
    for (const policy of [
      null, [], true, 'localhost',
      { allowLocalhost: true },
      { allowLocalhostLoopback: 'yes' },
      // Native schemes are an option of dynamic registration only.
      { allowLocalhostLoopback: true, allowedNativeSchemes: ['exampleapp'] }
    ]) {
      expect(create(policy), JSON.stringify(policy)).toThrow(expect.objectContaining({ code: 'AUTHFN_CONFIG_INVALID' }));
    }
    expect(create({ allowLocalhostLoopback: true })).not.toThrow();
    expect(create({})).not.toThrow();
  });
});
