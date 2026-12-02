import { describe, expect, it } from 'vitest';
import { memoryAdapter } from '@superfunctions/db/adapters';
import type { OAuthClientRegistrationConfig, OAuthProviderClient } from '../index.js';
import { createProviderApp, RESOURCES, RFC7636_VERIFIER, setupProvider } from './harness.js';

type Provider = Awaited<ReturnType<typeof setupProvider>>;

const LOCALHOST_CALLBACK = 'http://localhost:8765/callback';
const NATIVE_CALLBACK = 'exampleapp://oauth/callback';
const REVERSE_DOMAIN_CALLBACK = 'com.example.app:/oauth/callback';
const HTTPS_CALLBACK = 'https://host.example.com/callback';
const POLICY: OAuthClientRegistrationConfig = {
  dynamic: true,
  redirectPolicy: { allowLocalhostLoopback: true, allowedNativeSchemes: ['exampleapp', 'com.example.app'] }
};

async function registerClient(provider: Provider, redirectUris: string[]): Promise<string> {
  const response = await provider.register({ redirect_uris: redirectUris, token_endpoint_auth_method: 'none' });
  expect(response.status, JSON.stringify(redirectUris)).toBe(201);
  const registered = await response.json() as { client_id: string; redirect_uris: string[] };
  expect(registered.redirect_uris).toEqual(redirectUris);
  return registered.client_id;
}

async function expectRegistrationRefused(provider: Provider, redirectUri: string): Promise<void> {
  const response = await provider.register({ redirect_uris: [redirectUri] });
  expect(response.status, redirectUri).toBe(400);
  expect(await response.json(), redirectUri).toMatchObject({ error: 'invalid_redirect_uri' });
}

function client(clientId: string, redirectUri: string): OAuthProviderClient {
  return { clientId, name: '', redirectUris: [redirectUri] };
}

function exchange(provider: Provider, clientId: string, code: string, redirectUri: string, verifier = RFC7636_VERIFIER) {
  return provider.token({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
    client_id: clientId
  });
}

/** Refused before any redirect: no `Location`, no consent page, nothing sent to the URI. */
async function expectRefusedAuthorization(provider: Provider, response: Response): Promise<void> {
  expect(response.status).toBe(400);
  expect(response.headers.get('location')).toBeNull();
  expect(await response.json()).toMatchObject({ error: 'invalid_request' });
}

async function expectInvalidGrant(response: Response): Promise<void> {
  expect(response.status).toBe(400);
  const body = await response.json() as Record<string, unknown>;
  expect(body).toMatchObject({ error: 'invalid_grant' });
  expect(body).not.toHaveProperty('access_token');
}

describe('dynamic registration redirect policy (AUTH-53)', () => {
  it('by default registers https and http://127.0.0.1 but not http://localhost or native schemes', async () => {
    for (const registration of [{ dynamic: true }, { dynamic: true, redirectPolicy: {} }]) {
      const provider = await setupProvider({ registration });
      await registerClient(provider, [HTTPS_CALLBACK, 'http://127.0.0.1:33418/callback']);
      for (const redirectUri of [LOCALHOST_CALLBACK, 'http://localhost/callback', NATIVE_CALLBACK, REVERSE_DOMAIN_CALLBACK]) {
        await expectRegistrationRefused(provider, redirectUri);
      }
    }
    // Each option admits only its own form.
    const localhostOnly = await setupProvider({ registration: { dynamic: true, redirectPolicy: { allowLocalhostLoopback: true } } });
    await registerClient(localhostOnly, [LOCALHOST_CALLBACK]);
    await expectRegistrationRefused(localhostOnly, NATIVE_CALLBACK);
    const nativeOnly = await setupProvider({ registration: { dynamic: true, redirectPolicy: { allowedNativeSchemes: ['exampleapp'] } } });
    await registerClient(nativeOnly, [NATIVE_CALLBACK]);
    await expectRegistrationRefused(nativeOnly, LOCALHOST_CALLBACK);
    await expectRegistrationRefused(nativeOnly, REVERSE_DOMAIN_CALLBACK);
  });

  it.each([LOCALHOST_CALLBACK, NATIVE_CALLBACK, REVERSE_DOMAIN_CALLBACK])(
    'with the policy on, a public client registers %s, authorizes with PKCE and redeems its code there',
    async (callback) => {
      const provider = await setupProvider({ registration: POLICY });
      const clientId = await registerClient(provider, [callback, HTTPS_CALLBACK]);

      const redirected = await provider.authorize({}, client(clientId, callback));
      expect(provider.consents[0].client).toMatchObject({ clientId, trusted: false });
      expect(redirected.href.startsWith(`${callback}?`)).toBe(true);
      const code = redirected.searchParams.get('code')!;

      // The code is bound to the URI it was authorized for and to the verifier.
      await expectInvalidGrant(await exchange(provider, clientId, code, HTTPS_CALLBACK));
      await expectInvalidGrant(await exchange(provider, clientId, code, callback, `${RFC7636_VERIFIER.slice(0, -1)}A`));
      const exchanged = await exchange(provider, clientId, code, callback);
      expect(exchanged.status).toBe(200);
      expect(await exchanged.json()).toMatchObject({ token_type: 'Bearer' });
    }
  );

  it('an opt-in callback matches only byte for byte: another port, path, case or scheme is refused without a redirect', async () => {
    const provider = await setupProvider({ registration: POLICY });
    const clientId = await registerClient(provider, [LOCALHOST_CALLBACK, NATIVE_CALLBACK]);
    for (const redirectUri of [
      'http://localhost:8766/callback',
      'http://localhost/callback',
      'http://localhost:8765/callback/other',
      'http://LOCALHOST:8765/callback',
      'http://127.0.0.1:8765/callback',
      'https://localhost:8765/callback',
      'exampleapp://oauth/callback/other',
      'exampleapp://OAUTH/callback',
      'com.example.app://oauth/callback',
      'exampleapp://oauth/callback?x=1'
    ]) {
      await expectRefusedAuthorization(provider, await provider.getAuthorize(provider.authorizeQuery({}, client(clientId, redirectUri))));
    }
    expect(provider.consents).toHaveLength(0);
  });

  it('cannot admit remote http, loopback lookalikes, unlisted or browser schemes, or malformed redirect URIs', async () => {
    const provider = await setupProvider({ registration: POLICY });
    for (const redirectUri of [
      // Plaintext beyond the exact loopback host.
      'http://host.example.com/callback',
      'http://localhost.example.com/callback',
      'http://localhost./callback',
      'http://LOCALHOST/callback',
      'http://Localhost:8765/callback',
      'http://localhost%2e/callback',
      'http://127.0.0.2/callback',
      'http://[::1]:8765/callback',
      'http://localhost:99999/callback',
      'http://localhost:/callback',
      'http:localhost/callback',
      'http:/localhost/callback',
      'http://user@localhost/callback',
      'http://localhost@host.example.com/callback',
      // Built at runtime: as a literal the port would read as a password.
      ['http://localhost:8765', 'host.example.com/callback'].join('@'),
      'http://localhost/callback/%ZZ',
      'http://localhost/callback?x=%2',
      'http://localhost/call|back',
      'http://localhost/callback{part}',
      'http://localhost/callback?x="y"',
      'http://localhost\\callback',
      'http://localhost/a\\b',
      'http://localhost/callback#fragment',
      'http://localhost/callback?code=injected',
      'http://localhost/callback?state=injected',
      // Native schemes the operator did not list, browser schemes and other cases.
      'otherapp://oauth/callback',
      'com.example.other:/oauth/callback',
      'ExampleApp://oauth/callback',
      'javascript:alert(1)',
      'data:text/html,hi',
      'file:///etc/passwd',
      'chrome-extension://abc/callback',
      // Malformed native redirect URIs.
      'exampleapp:callback',
      'exampleapp://',
      'exampleapp://?x=1',
      'exampleapp://user@oauth/callback',
      'exampleapp://oauth@host/callback',
      'exampleapp://oauth:8080/callback',
      'exampleapp://[::1]/callback',
      'exampleapp://127.0.0.1:80/callback',
      'exampleapp://127.0.0.1/callback',
      'exampleapp://oauth.10/callback',
      'exampleapp://0x7f000001/callback',
      'exampleapp://oauth-/callback',
      'exampleapp://oauth/callback/%ZZ',
      'exampleapp://oauth/callback?value=a|b',
      'exampleapp://oauth/callback{part}',
      'exampleapp://oauth/call^back',
      'exampleapp://oauth/[callback]',
      'exampleapp://oa%75th/callback',
      'exampleapp://-oauth/callback',
      'exampleapp://oauth..host/callback',
      'exampleapp://oauth\\callback',
      'exampleapp:\\\\oauth/callback',
      'exampleapp://oauth/a\\b',
      'exampleapp://oauth/callback#fragment',
      'exampleapp://oauth/callback?code=injected',
      'exampleapp://oauth/callback?error=injected',
      'exampleapp://oauth/call back',
      `exampleapp://oauth/${'x'.repeat(2048)}`
    ]) {
      await expectRegistrationRefused(provider, redirectUri);
    }
    // One refused URI refuses the whole registration.
    expect((await provider.register({ redirect_uris: [LOCALHOST_CALLBACK, 'http://localhost./callback'] })).status).toBe(400);
    expect(await provider.database.findMany({ model: 'oauth_provider_clients', namespace: 'authfn' })).toHaveLength(0);

    // Forms the policy admits besides those already covered.
    await registerClient(provider, [
      'http://localhost',
      'http://localhost/callback?client=cli',
      'http://localhost:80/callback',
      'exampleapp:///callback',
      'exampleapp://oauth-host.example/callback?client=desktop',
      'exampleapp://oauth--app.example/callback',
      'exampleapp://app2.example/callback/%2F',
      'com.example.app:/'
    ]);
  });

  it('turning the policy off stops registered clients from using the opt-in callbacks, even for a code already issued', async () => {
    const provider = await setupProvider({ registration: POLICY });
    const clientId = await registerClient(provider, [LOCALHOST_CALLBACK, NATIVE_CALLBACK, HTTPS_CALLBACK]);
    const issued = (await provider.authorize({}, client(clientId, LOCALHOST_CALLBACK))).searchParams.get('code')!;
    const spent = (await provider.authorize({}, client(clientId, NATIVE_CALLBACK))).searchParams.get('code')!;
    const spentTokens = await (await exchange(provider, clientId, spent, NATIVE_CALLBACK)).json() as { access_token: string };

    const off = provider.instance({ dynamic: true });
    const authorizeVia = (redirectUri: string) =>
      off(`/auth/oauth/authorize?${provider.authorizeQuery({}, client(clientId, redirectUri))}`, { headers: { cookie: provider.cookie } });
    for (const redirectUri of [LOCALHOST_CALLBACK, NATIVE_CALLBACK]) {
      const response = await authorizeVia(redirectUri);
      expect(response.status).toBe(400);
      expect(response.headers.get('location')).toBeNull();
    }
    // The client's https callback keeps working.
    expect((await authorizeVia(HTTPS_CALLBACK)).status).toBe(200);
    // New registrations of the forms are refused again.
    const reregistered = await off('/auth/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [NATIVE_CALLBACK] })
    });
    expect(await reregistered.json()).toMatchObject({ error: 'invalid_redirect_uri' });

    // A code issued to the localhost callback before the change is not redeemed.
    const redeemed = await off('/auth/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: issued,
        redirect_uri: LOCALHOST_CALLBACK,
        code_verifier: RFC7636_VERIFIER,
        client_id: clientId
      })
    });
    await expectInvalidGrant(redeemed);

    // Replaying the code already redeemed at the native callback still revokes its grant.
    const replayed = await off('/auth/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: spent,
        redirect_uri: NATIVE_CALLBACK,
        code_verifier: RFC7636_VERIFIER,
        client_id: clientId
      })
    });
    expect(await replayed.json()).toMatchObject({ error: 'invalid_grant', error_description: 'Authorization code has already been used' });
    expect((await provider.introspect(spentTokens.access_token)).body).toEqual({ active: false });

    // Turning only one form off keeps the other.
    const nativeOnly = provider.instance({ dynamic: true, redirectPolicy: { allowedNativeSchemes: ['exampleapp'] } });
    const native = await nativeOnly(`/auth/oauth/authorize?${provider.authorizeQuery({}, client(clientId, NATIVE_CALLBACK))}`, {
      headers: { cookie: provider.cookie }
    });
    expect(native.status).toBe(200);
    const localhost = await nativeOnly(`/auth/oauth/authorize?${provider.authorizeQuery({}, client(clientId, LOCALHOST_CALLBACK))}`, {
      headers: { cookie: provider.cookie }
    });
    expect(localhost.status).toBe(400);
  });

  it('applies only to dynamic registration: metadata documents and configured clients keep their rules', async () => {
    const documentUrl = 'https://mcp.example.com/oauth/client.json';
    const fetchDocument = (async () => Response.json({
      client_id: documentUrl,
      redirect_uris: [LOCALHOST_CALLBACK, NATIVE_CALLBACK]
    })) as unknown as typeof fetch;
    const provider = await setupProvider({ registration: { ...POLICY, metadataDocuments: true, fetch: fetchDocument } });
    await expectRefusedAuthorization(provider, await provider.getAuthorize(provider.authorizeQuery({}, client(documentUrl, LOCALHOST_CALLBACK))));

    const hooks = { loginRequired: () => new Response(null), consent: () => new Response(null) };
    const create = (redirectUri: string) => createProviderApp().createServer({
      database: memoryAdapter({ debug: false }),
      pluginRuntime: {
        oauthProvider: {
          clients: [{ clientId: 'native', name: 'Native', redirectUris: [redirectUri] }],
          resources: RESOURCES,
          registration: POLICY,
          ...hooks
        }
      }
    });
    const invalid = expect.objectContaining({ code: 'AUTHFN_CONFIG_INVALID' });
    // A configured native client's code is redeemed whatever the policy says,
    // even when its ID looks like a registered one.
    for (const clientId of ['configured-native', 'ocd_configured']) {
      const nativeClient: OAuthProviderClient = { clientId, name: 'Native', redirectUris: [REVERSE_DOMAIN_CALLBACK] };
      const configured = await setupProvider({ clients: [nativeClient], registration: { dynamic: true } });
      const code = (await configured.authorize({}, nativeClient)).searchParams.get('code')!;
      expect((await exchange(configured, clientId, code, REVERSE_DOMAIN_CALLBACK)).status, clientId).toBe(200);
    }

    expect(() => create(NATIVE_CALLBACK)).toThrow(invalid);
    expect(() => create(LOCALHOST_CALLBACK)).toThrow(invalid);
    expect(() => create(REVERSE_DOMAIN_CALLBACK)).not.toThrow();
  });

  it('refuses a redirect policy that is malformed or lists a browser scheme at startup', () => {
    const hooks = { loginRequired: () => new Response(null), consent: () => new Response(null) };
    const create = (redirectPolicy: unknown) => createProviderApp().createServer({
      database: memoryAdapter({ debug: false }),
      pluginRuntime: {
        oauthProvider: {
          clients: [],
          resources: RESOURCES,
          registration: { dynamic: true, redirectPolicy } as OAuthClientRegistrationConfig,
          ...hooks
        }
      }
    });
    const invalid = expect.objectContaining({ code: 'AUTHFN_CONFIG_INVALID' });
    for (const policy of [
      [],
      'localhost',
      { allowLocalhost: true },
      { allowLocalhostLoopback: 'yes' },
      { allowedNativeSchemes: 'exampleapp' },
      { allowedNativeSchemes: ['exampleapp:'] },
      { allowedNativeSchemes: ['ExampleApp'] },
      { allowedNativeSchemes: ['example app'] },
      { allowedNativeSchemes: ['1app'] },
      { allowedNativeSchemes: [''] },
      { allowedNativeSchemes: [42] },
      ...['http', 'https', 'javascript', 'data', 'file', 'blob', 'about', 'ws', 'chrome-extension', 'chrome-search',
        'chrome-error', 'chrome', 'moz-extension', 'microsoft-edge-holographic', 'safari-web-extension', 'isolated-app',
        'web+app', 'ext+app', 'intent', 'mailto']
        .map((scheme) => ({ allowedNativeSchemes: ['exampleapp', scheme] }))
    ]) {
      expect(() => create(policy), JSON.stringify(policy)).toThrow(invalid);
    }
    expect(() => create({ allowLocalhostLoopback: false, allowedNativeSchemes: [] })).not.toThrow();
    expect(() => create({ allowLocalhostLoopback: true, allowedNativeSchemes: ['exampleapp', 'com.example.app'] })).not.toThrow();
    // Only a browser family name or its `<name>-` prefix is refused.
    expect(() => create({ allowedNativeSchemes: ['chromatic', 'edgeapp', 'com.chrome.app'] })).not.toThrow();
  });
});
