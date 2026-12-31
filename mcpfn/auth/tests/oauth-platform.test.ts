import { describe, expect, it, vi } from "vitest";

import {
  MemoryMcpFnOAuthSessionStore,
  createAuthProviderMcpHandler,
  createEncryptedMcpFnOAuthSessionStore,
  createMcpAuthorizationCompatibilityHandler,
  createMcpFnOAuthClientProvider,
  matchMcpRedirectUri,
  McpFnHostedAuthorizationError,
  normalizeMcpClientRegistration,
} from "../src/index.js";

describe("McpFn OAuth client compatibility", () => {
  it("rejects registration/request drift before opening the browser", async () => {
    const openAuthorization = vi.fn();
    const diagnostics: unknown[] = [];
    const provider = createMcpFnOAuthClientProvider({
      redirectUrl: "https://app.example.com/oauth/callback",
      clientMetadata: {
        redirect_uris: ["https://registered.example.com/oauth/callback"],
        response_types: ["code"],
        grant_types: ["authorization_code", "refresh_token"],
        token_endpoint_auth_method: "none",
      },
      openAuthorization,
      diagnostics: (event) => { diagnostics.push(event); },
    });
    await provider.saveClientInformation({ client_id: "chatgpt-client" });
    const authorizationUrl = new URL("https://login.example.com/authorize");
    authorizationUrl.searchParams.set("client_id", "chatgpt-client");
    authorizationUrl.searchParams.set("redirect_uri", String(provider.redirectUrl));

    await expect(provider.redirectToAuthorization(authorizationUrl)).rejects.toMatchObject({
      code: "MCPFN_REDIRECT_MISMATCH",
    });
    expect(openAuthorization).not.toHaveBeenCalled();
    expect(JSON.stringify(diagnostics)).not.toContain("code_verifier");
  });

  it("accepts an explicitly variable RFC 8252 loopback port but not a fixed-port drift", () => {
    expect(matchMcpRedirectUri(
      "http://127.0.0.1:43123/callback",
      ["http://127.0.0.1/callback"],
    ).kind).toBe("loopback-dynamic-port");
    expect(() => matchMcpRedirectUri(
      "http://127.0.0.1:43123/callback",
      ["http://127.0.0.1:43124/callback"],
    )).toThrow(/not registered/);
    expect(matchMcpRedirectUri(
      "com.example.app:/callback",
      ["com.example.app:/callback"],
    ).kind).toBe("exact");
    expect(() => matchMcpRedirectUri(
      "com.example.app:/callback",
      ["com.example.app:/callback"],
      { privateUseSchemePolicy: "disabled" },
    )).toThrow(/not registered/);
    expect(matchMcpRedirectUri(
      "com.example.app:/callback",
      ["com.example.app:/callback"],
      { privateUseSchemePolicy: "rfc8252" },
    ).kind).toBe("exact");
    expect(matchMcpRedirectUri(
      "com.3m:/callback",
      ["com.3m:/callback"],
      { privateUseSchemePolicy: "rfc8252" },
    ).kind).toBe("exact");
    expect(() => matchMcpRedirectUri(
      "cursor://anysphere.cursor-mcp/oauth/callback",
      ["cursor://anysphere.cursor-mcp/oauth/callback"],
      { privateUseSchemePolicy: "rfc8252" },
    )).toThrow(/not registered/);
    expect(() => matchMcpRedirectUri(
      "cursor://anysphere.cursor-mcp/oauth/callback",
      ["cursor://anysphere.cursor-mcp/oauth/callback"],
      { privateUseSchemePolicy: "compatible" },
    )).toThrow(/not registered/);
    expect(matchMcpRedirectUri(
      "cursor://anysphere.cursor-mcp/oauth/callback",
      ["cursor://anysphere.cursor-mcp/oauth/callback"],
      {
        privateUseSchemePolicy: "compatible",
        compatiblePrivateUseSchemes: ["cursor"],
      },
    ).kind).toBe("exact");
    expect(() => matchMcpRedirectUri(
      "cursor://anysphere.cursor-mcp/oauth/other",
      ["cursor://anysphere.cursor-mcp/oauth/callback"],
      {
        privateUseSchemePolicy: "compatible",
        compatiblePrivateUseSchemes: ["cursor"],
      },
    )).toThrow(/not registered/);
    expect(() => matchMcpRedirectUri(
      "myapp:/callback",
      ["myapp:/callback"],
      { privateUseSchemePolicy: "rfc8252" },
    )).toThrow(/not registered/);
    expect(() => matchMcpRedirectUri(
      "com.example.app:/callback",
      ["com.example.app:/callback"],
      { allowPrivateUseSchemes: false },
    )).toThrow(/not registered/);
    expect(matchMcpRedirectUri(
      "com.example.app:/callback",
      ["com.example.app:/callback"],
      { allowPrivateUseSchemes: true },
    ).kind).toBe("exact");
    expect(matchMcpRedirectUri(
      "myapp:/callback",
      ["myapp:/callback"],
      {
        privateUseSchemePolicy: "compatible",
        compatiblePrivateUseSchemes: ["myapp"],
      },
    ).kind).toBe("exact");
    for (const unsafe of [
      "javascript:alert(1)",
      "data:text/plain,callback",
      "file:///tmp/callback",
      "intent://anysphere.cursor-mcp/oauth/callback",
      "android-app://anysphere.cursor-mcp/oauth/callback",
      "market://anysphere.cursor-mcp/oauth/callback",
      "ms-settings://privacy-webcam/",
      "ms-windows-store://home/",
      "gopher://anysphere.cursor-mcp/oauth/callback",
      "vbscript:msgbox(1)",
      "cursor://test-user:test-password@anysphere.cursor-mcp/oauth/callback",
      "cursor://anysphere.cursor-mcp/oauth/callback#fragment",
      "cursor:opaque-callback",
    ]) {
      expect(() => matchMcpRedirectUri(
        unsafe,
        [unsafe],
        {
          privateUseSchemePolicy: "compatible",
          compatiblePrivateUseSchemes: [
            "android-app",
            "cursor",
            "data",
            "file",
            "gopher",
            "intent",
            "javascript",
            "market",
            "ms-settings",
            "ms-windows-store",
            "vbscript",
          ],
        },
      )).toThrow(/not registered/);
    }
  });

  it("stores no credentials persistently unless an encrypted store is supplied", async () => {
    const store = new MemoryMcpFnOAuthSessionStore();
    const provider = createMcpFnOAuthClientProvider({
      redirectUrl: "https://app.example.com/callback",
      clientMetadata: {
        redirect_uris: ["https://app.example.com/callback"],
        response_types: ["code"],
        grant_types: ["authorization_code"],
      },
      store,
      openAuthorization: () => undefined,
    });
    await provider.saveTokens({ access_token: "secret", token_type: "Bearer" });
    await expect(provider.tokens()).resolves.toMatchObject({ access_token: "secret" });
    expect(store.security).toBe("memory");
  });

  it("accepts SDK discovery invalidation without clearing unrelated credentials", async () => {
    const store = new MemoryMcpFnOAuthSessionStore();
    const provider = createMcpFnOAuthClientProvider({
      redirectUrl: "https://app.example.com/callback",
      clientMetadata: { redirect_uris: ["https://app.example.com/callback"] },
      store,
      openAuthorization: () => undefined,
    });
    await provider.saveClientInformation({ client_id: "client-1" });
    await provider.saveTokens({ access_token: "secret", token_type: "Bearer" });

    await provider.invalidateCredentials("discovery");

    await expect(provider.clientInformation()).resolves.toMatchObject({ client_id: "client-1" });
    await expect(provider.tokens()).resolves.toMatchObject({ access_token: "secret" });
  });

  it("uses an unambiguous encrypted-session envelope", async () => {
    const records = new Map<string, { ciphertext: string; keyRef: string }>();
    records.set("oauth:tokens", {
      ciphertext: JSON.stringify({
        access_token: "legacy-token",
        token_type: "Bearer",
        formatVersion: 1,
        value: { access_token: "nested-token" },
      }),
      keyRef: "key-1",
    });
    records.set("oauth:verifier", {
      ciphertext: JSON.stringify({
        formatVersion: 1,
        value: "legacy-verifier",
      }),
      keyRef: "key-1",
    });
    const store = createEncryptedMcpFnOAuthSessionStore({
      namespace: "oauth",
      keyRef: "key-1",
      cipher: {
        encrypt: async (plaintext) => plaintext,
        decrypt: async (ciphertext) => ciphertext,
      },
      store: {
        get: async (key) => records.get(key) ?? null,
        put: async (key, value) => { records.set(key, value); },
        delete: async (key) => { records.delete(key); },
      },
    });

    await expect(store.getTokens()).resolves.toMatchObject({
      access_token: "legacy-token",
      value: { access_token: "nested-token" },
    });
    await expect(store.getCodeVerifier()).resolves.toBe("legacy-verifier");
    await store.setTokens({ access_token: "new-token", token_type: "Bearer" });
    expect(JSON.parse(records.get("oauth:tokens")!.ciphertext)).toMatchObject({
      kind: "mcpfn.oauth-session-envelope",
      formatVersion: 1,
      value: { access_token: "new-token" },
    });
  });

  it("correlates callback state and classifies later token saves as refreshes", async () => {
    const diagnostics: Array<{ phase: string }> = [];
    const provider = createMcpFnOAuthClientProvider({
      redirectUrl: "https://app.example.com/callback",
      clientMetadata: {
        redirect_uris: ["https://app.example.com/callback"],
        response_types: ["code"],
        grant_types: ["authorization_code", "refresh_token"],
      },
      openAuthorization: () => undefined,
      diagnostics: (event) => { diagnostics.push(event); },
    });
    const state = await provider.state();
    await expect(provider.validateAuthorizationState("wrong")).rejects.toThrow(/state/);
    await provider.validateAuthorizationState(state);
    await expect(provider.validateAuthorizationState(state)).rejects.toThrow(/state/);
    await provider.saveTokens({ access_token: "one", refresh_token: "refresh", token_type: "Bearer" });
    await provider.saveTokens({ access_token: "two", refresh_token: "refresh-2", token_type: "Bearer" });
    expect(diagnostics.map((event) => event.phase)).toContain("token-refresh");
  });

  it("covers IPv4, IPv6, localhost, native, query, and multiple-redirect policy", () => {
    expect(matchMcpRedirectUri(
      "http://[::1]:43123/callback",
      ["http://[::1]/callback"],
    ).kind).toBe("loopback-dynamic-port");
    expect(matchMcpRedirectUri(
      "http://localhost:43123/callback",
      ["http://localhost/callback"],
      { allowLocalhostLoopback: true },
    ).kind).toBe("loopback-dynamic-port");
    expect(matchMcpRedirectUri(
      "com.example.app:/oauth/callback",
      ["https://app.example.com/callback", "com.example.app:/oauth/callback"],
      { privateUseSchemePolicy: "rfc8252" },
    ).kind).toBe("exact");
    expect(() => matchMcpRedirectUri(
      "http://127.0.0.1:43123/callback?environment=prod",
      ["http://127.0.0.1/callback?environment=dev"],
    )).toThrow(/not registered/);
    expect(() => matchMcpRedirectUri(
      "http://localhost:43123/callback",
      ["http://localhost/callback"],
    )).toThrow(/not registered/);
    expect(() => matchMcpRedirectUri(
        "https://test-user:test-password@client.example.com/wrong?code=secret",
        ["https://client.example.com/callback"],
      )).toThrow(expect.objectContaining({
      requested: "https://client.example.com/wrong?redacted",
    }));
    expect(() => matchMcpRedirectUri(
      "not a URI",
      ["https://client.example.com/callback"],
    )).toThrow(/not registered/);
    try {
      matchMcpRedirectUri("not a URI", ["https://client.example.com/callback"]);
    } catch (error) {
      expect(error).toMatchObject({ requested: "[invalid redirect URI]" });
    }
  });

  it("isolates OAuth diagnostic observer failures", async () => {
    const provider = createMcpFnOAuthClientProvider({
      redirectUrl: "https://app.example.com/callback",
      clientMetadata: {
        redirect_uris: ["https://app.example.com/callback"],
        response_types: ["code"],
        grant_types: ["authorization_code"],
      },
      openAuthorization: () => undefined,
      diagnostics: async () => {
        throw new Error("observer failed");
      },
    });

    await expect(provider.saveClientInformation({ client_id: "client-1" })).resolves.toBeUndefined();
    await expect(provider.saveTokens({ access_token: "opaque", token_type: "Bearer" }))
      .resolves.toBeUndefined();
  });

  it("cleans pending callback material after exchange and diagnoses opener/revocation failures", async () => {
    const diagnostics: Array<{ phase: string; outcome: string; code?: string }> = [];
    const store = new MemoryMcpFnOAuthSessionStore();
    const provider = createMcpFnOAuthClientProvider({
      redirectUrl: "https://app.example.com/callback",
      clientMetadata: {
        redirect_uris: ["https://app.example.com/callback"],
        response_types: ["code"],
        grant_types: ["authorization_code"],
      },
      store,
      openAuthorization: async () => { throw new Error("browser unavailable"); },
      diagnostics: (event) => { diagnostics.push(event); },
    });
    await provider.saveClientInformation({ client_id: "client-1" });
    await provider.saveCodeVerifier("verifier");
    const state = await provider.state();
    await provider.validateAuthorizationState(state);
    await provider.saveTokens({ access_token: "access", token_type: "Bearer" });
    await expect(provider.codeVerifier()).rejects.toThrow(/No PKCE verifier/);
    await expect(provider.validateAuthorizationState("stale")).rejects.toThrow(/state/);

    const authorizationUrl = new URL("https://login.example.com/authorize");
    authorizationUrl.searchParams.set("client_id", "client-1");
    authorizationUrl.searchParams.set("redirect_uri", "https://app.example.com/callback");
    await expect(provider.redirectToAuthorization(authorizationUrl)).rejects.toThrow(
      "browser unavailable",
    );
    expect(diagnostics).toContainEqual(expect.objectContaining({
      phase: "authorization-request",
      outcome: "failed",
    }));
    await expect(provider.revoke()).rejects.toMatchObject({
      code: "MCPFN_REVOCATION_UNAVAILABLE",
    });
    await expect(provider.tokens()).resolves.toMatchObject({ access_token: "access" });
    expect(diagnostics).toContainEqual(expect.objectContaining({
      phase: "token-revocation",
      outcome: "failed",
      code: "MCPFN_REVOCATION_UNAVAILABLE",
    }));
  });

  it("preserves pending authorization during refresh and reports storage failures", async () => {
    const diagnostics: Array<{ phase: string; outcome: string; code?: string }> = [];
    const store = new MemoryMcpFnOAuthSessionStore();
    const provider = createMcpFnOAuthClientProvider({
      redirectUrl: "https://app.example.com/callback",
      clientMetadata: { redirect_uris: ["https://app.example.com/callback"] },
      store,
      openAuthorization: () => undefined,
      diagnostics: (event) => { diagnostics.push(event); },
    });
    await provider.saveTokens({ access_token: "old", token_type: "Bearer" });
    await provider.saveCodeVerifier("v".repeat(43));
    const pendingState = await provider.state();
    await provider.saveTokens({ access_token: "new", token_type: "Bearer" });
    expect(diagnostics.at(-1)).toMatchObject({
      phase: "token-refresh",
      outcome: "succeeded",
    });
    await expect(provider.codeVerifier()).resolves.toBe("v".repeat(43));
    await expect(provider.validateAuthorizationState(pendingState)).resolves.toBeUndefined();

    class FailingStore extends MemoryMcpFnOAuthSessionStore {
      override async setTokens(): Promise<void> {
        throw Object.assign(new Error("storage unavailable"), { code: "E_STORAGE" });
      }
    }
    const failedDiagnostics: typeof diagnostics = [];
    const failing = createMcpFnOAuthClientProvider({
      redirectUrl: "https://app.example.com/callback",
      clientMetadata: { redirect_uris: ["https://app.example.com/callback"] },
      store: new FailingStore(),
      openAuthorization: () => undefined,
      diagnostics: (event) => { failedDiagnostics.push(event); },
    });
    await expect(failing.saveTokens({ access_token: "new", token_type: "Bearer" }))
      .rejects.toThrow("storage unavailable");
    expect(failedDiagnostics.at(-1)).toMatchObject({
      phase: "token-exchange",
      outcome: "failed",
      code: "E_STORAGE",
    });
  });
});
describe("McpFn hosted authorization compatibility", () => {
  const issuer = "https://login.example.com";
  const resource = "https://mcp.example.com/mcp";
  const chatgpt = normalizeMcpClientRegistration({
    clientId: "chatgpt-client",
    source: "pre-registered",
    metadata: {
      redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
      response_types: ["code"],
      grant_types: ["authorization_code", "refresh_token"],
      token_endpoint_auth_method: "none",
    },
  });
  const claude = normalizeMcpClientRegistration({
    clientId: "https://claude.example.com/client.json",
    source: "client-metadata-document",
    metadata: {
      redirect_uris: ["https://claude.example.com/callback"],
      response_types: ["code"],
      grant_types: [
        "authorization_code",
        "refresh_token",
        "urn:ietf:params:oauth:grant-type:jwt-bearer",
      ],
      token_endpoint_auth_method: "none",
    },
  });

  function handler() {
    const clients = new Map([[chatgpt.clientId, chatgpt], [claude.clientId, claude]]);
    return createMcpAuthorizationCompatibilityHandler({
      issuer,
      clients: { resolve: async (clientId) => clients.get(clientId) ?? null },
      supportedScopes: ["mcp:read"],
      allowedResources: [resource],
      authorize: async (input) => Response.json({
        ok: true,
        clientId: input.client.clientId,
        redirectMatch: input.redirectMatch,
      }),
      tokenAuthority: {
        exchangeAuthorizationCode: async () => ({
          access_token: "opaque",
          token_type: "Bearer",
        }),
      },
    });
  }

  function authorizationUrl(clientId: string, redirectUri: string): URL {
    const url = new URL("/authorize", issuer);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("code_challenge", "c".repeat(43));
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("state", "state-1");
    url.searchParams.set("resource", resource);
    url.searchParams.set("scope", "mcp:read");
    return url;
  }

  it("accepts ChatGPT-shaped exact callbacks", async () => {
    const response = await handler()(new Request(authorizationUrl(
      chatgpt.clientId,
      chatgpt.redirectUris[0],
    )));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      clientId: "chatgpt-client",
      redirectMatch: "exact",
    });
  });

  it("rejects duplicated authorization parameters before handing off consent", async () => {
    for (const name of [
      "response_type",
      "client_id",
      "redirect_uri",
      "code_challenge",
      "code_challenge_method",
      "state",
      "resource",
      "scope",
    ]) {
      const url = authorizationUrl(chatgpt.clientId, chatgpt.redirectUris[0]);
      url.searchParams.append(name, url.searchParams.get(name)!);
      const response = await handler()(new Request(url));
      if (["client_id", "redirect_uri"].includes(name)) {
        expect(response.status, name).toBe(400);
        await expect(response.json()).resolves.toMatchObject({
          error: "invalid_request",
        });
      } else {
        expect(response.status, name).toBe(302);
        expect(
          new URL(response.headers.get("location")!).searchParams.get("error"),
        ).toBe("invalid_request");
      }
    }
  });

  it("redirects validation errors only after matching a registered callback", async () => {
    const trusted = authorizationUrl(chatgpt.clientId, chatgpt.redirectUris[0]);
    trusted.searchParams.set("code_challenge_method", "plain");
    const trustedResponse = await handler()(new Request(trusted));
    expect(trustedResponse.status).toBe(302);
    const location = new URL(trustedResponse.headers.get("location")!);
    expect(location.origin + location.pathname).toBe(chatgpt.redirectUris[0]);
    expect(location.searchParams.get("error")).toBe("invalid_request");
    expect(location.searchParams.get("state")).toBe("state-1");

    const untrusted = authorizationUrl(
      chatgpt.clientId,
      "https://attacker.example.com/callback",
    );
    untrusted.searchParams.set("code_challenge_method", "plain");
    const untrustedResponse = await handler()(new Request(untrusted));
    expect(untrustedResponse.status).toBe(400);
    expect(untrustedResponse.headers.get("location")).toBeNull();
  });

  it("accepts Claude-shaped extensible grants for the compatible code flow", async () => {
    const response = await handler()(new Request(authorizationUrl(
      claude.clientId,
      claude.redirectUris[0],
    )));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      clientId: claude.clientId,
    });
  });

  it("classifies an unregistered callback at the authorization-request phase", async () => {
    const response = await handler()(new Request(authorizationUrl(
      chatgpt.clientId,
      "https://chatgpt.com/wrong-callback",
    )));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: "invalid_request",
      error_description: expect.stringContaining("not registered"),
    });
  });

  it("returns invalid_target for a malformed authorization resource", async () => {
    const url = authorizationUrl(chatgpt.clientId, chatgpt.redirectUris[0]);
    url.searchParams.set("resource", "not-an-absolute-url");
    const response = await handler()(new Request(url));
    expect(response.status).toBe(302);
    expect(
      new URL(response.headers.get("location")!).searchParams.get("error"),
    ).toBe("invalid_target");
  });

  it("preserves issuer path prefixes in discovery and hosted routes", async () => {
    const prefixedIssuer = "https://login.example.com/tenant-a";
    const compatibility = createMcpAuthorizationCompatibilityHandler({
      issuer: prefixedIssuer,
      clients: {
        resolve: async (clientId) => clientId === chatgpt.clientId ? chatgpt : null,
      },
      authorize: async () => Response.json({ ok: true }),
      tokenAuthority: {
        exchangeAuthorizationCode: async () => ({ access_token: "opaque", token_type: "Bearer" }),
      },
    });
    const discovery = await compatibility(new Request(
      "https://login.example.com/.well-known/oauth-authorization-server/tenant-a",
    ));
    await expect(discovery.json()).resolves.toMatchObject({
      issuer: prefixedIssuer,
      authorization_endpoint: `${prefixedIssuer}/authorize`,
      token_endpoint: `${prefixedIssuer}/token`,
    });
    const url = authorizationUrl(chatgpt.clientId, chatgpt.redirectUris[0]);
    url.pathname = "/tenant-a/authorize";
    url.searchParams.delete("resource");
    expect((await compatibility(new Request(url))).status).toBe(200);
    url.pathname = "/authorize";
    expect((await compatibility(new Request(url))).status).toBe(404);
  });

  it("preserves a trailing-slash issuer in RFC 8414 discovery", async () => {
    const prefixedIssuer = "https://login.example.com/tenant-a/";
    const compatibility = createMcpAuthorizationCompatibilityHandler({
      issuer: prefixedIssuer,
      clients: {
        resolve: async (clientId) => clientId === chatgpt.clientId ? chatgpt : null,
      },
      authorize: async () => Response.json({ ok: true }),
      tokenAuthority: {
        exchangeAuthorizationCode: async () => ({ access_token: "opaque", token_type: "Bearer" }),
      },
    });
    for (const discoveryUrl of [
      "https://login.example.com/.well-known/oauth-authorization-server/tenant-a/",
      "https://login.example.com/tenant-a/.well-known/openid-configuration",
    ]) {
      const discovery = await compatibility(new Request(discoveryUrl));
      expect(discovery.status).toBe(200);
      await expect(discovery.json()).resolves.toMatchObject({
        issuer: prefixedIssuer,
        authorization_endpoint: `${prefixedIssuer}authorize`,
        token_endpoint: `${prefixedIssuer}token`,
      });
    }
    expect((await compatibility(new Request(
      "https://login.example.com/.well-known/oauth-authorization-server/tenant-a",
    ))).status).toBe(404);
  });

  it("supports hosted endpoints beneath a prefix without changing the issuer", async () => {
    const compatibility = createMcpAuthorizationCompatibilityHandler({
      issuer,
      endpointPrefix: "/auth/oauth",
      clients: {
        resolve: async (clientId) =>
          clientId === chatgpt.clientId ? chatgpt : null,
      },
      authorize: async () => Response.json({ ok: true }),
      tokenAuthority: {
        exchangeAuthorizationCode: async () => ({
          access_token: "opaque",
          token_type: "Bearer",
        }),
      },
    });
    const discovery = await compatibility(
      new Request(
        "https://login.example.com/.well-known/oauth-authorization-server",
      ),
    );
    await expect(discovery.json()).resolves.toMatchObject({
      issuer,
      authorization_endpoint: `${issuer}/auth/oauth/authorize`,
      token_endpoint: `${issuer}/auth/oauth/token`,
    });
    const url = authorizationUrl(chatgpt.clientId, chatgpt.redirectUris[0]);
    url.pathname = "/auth/oauth/authorize";
    url.searchParams.delete("resource");
    expect((await compatibility(new Request(url))).status).toBe(200);
    url.pathname = "/authorize";
    expect((await compatibility(new Request(url))).status).toBe(404);
  });

  it("keeps an explicitly empty endpoint prefix aligned with a path issuer", async () => {
    const prefixedIssuer = "https://login.example.com/tenant-a";
    const compatibility = createMcpAuthorizationCompatibilityHandler({
      issuer: prefixedIssuer,
      endpointPrefix: "",
      clients: {
        resolve: async (clientId) => clientId === chatgpt.clientId ? chatgpt : null,
      },
      authorize: async () => Response.json({ ok: true }),
      tokenAuthority: {
        exchangeAuthorizationCode: async () => ({ access_token: "opaque", token_type: "Bearer" }),
      },
    });
    const discovery = await compatibility(new Request(
      "https://login.example.com/.well-known/oauth-authorization-server/tenant-a",
    ));
    await expect(discovery.json()).resolves.toMatchObject({
      issuer: prefixedIssuer,
      authorization_endpoint: "https://login.example.com/authorize",
      token_endpoint: "https://login.example.com/token",
    });
    const oidcDiscovery = await compatibility(new Request(
      "https://login.example.com/tenant-a/.well-known/openid-configuration",
    ));
    expect(oidcDiscovery.status).toBe(200);
    await expect(oidcDiscovery.json()).resolves.toMatchObject({
      issuer: prefixedIssuer,
      authorization_endpoint: "https://login.example.com/authorize",
    });
    expect((await compatibility(new Request(
      "https://login.example.com/.well-known/openid-configuration",
    ))).status).toBe(404);
    const url = authorizationUrl(chatgpt.clientId, chatgpt.redirectUris[0]);
    url.pathname = "/authorize";
    url.searchParams.delete("resource");
    expect((await compatibility(new Request(url))).status).toBe(200);
  });

  it("rejects endpoint prefixes that URL parsing would canonicalize", () => {
    expect(() => createMcpAuthorizationCompatibilityHandler({
      issuer,
      endpointPrefix: "/oauth/../admin",
      clients: { resolve: async () => null },
      authorize: async () => Response.json({ ok: true }),
      tokenAuthority: {
        exchangeAuthorizationCode: async () => ({ access_token: "opaque", token_type: "Bearer" }),
      },
    })).toThrow(/canonical absolute path/);
    expect(() => createMcpAuthorizationCompatibilityHandler({
      issuer,
      endpointPrefix: "/oauth/%2e%2e/admin",
      clients: { resolve: async () => null },
      authorize: async () => Response.json({ ok: true }),
      tokenAuthority: {
        exchangeAuthorizationCode: async () => ({ access_token: "opaque", token_type: "Bearer" }),
      },
    })).toThrow(/canonical absolute path/);
  });

  it("requires HTTPS issuers unless literal-loopback HTTP is explicitly enabled", () => {
    const create = (issuer: string, allowInsecureLoopbackIssuer = false) =>
      createMcpAuthorizationCompatibilityHandler({
        issuer,
        allowInsecureLoopbackIssuer,
        clients: { resolve: async () => null },
        authorize: async () => Response.json({ ok: true }),
        tokenAuthority: {
          exchangeAuthorizationCode: async () => ({
            access_token: "opaque",
            token_type: "Bearer",
          }),
        },
      });
    expect(() => create("http://login.example.com")).toThrow(/must use HTTPS/);
    expect(() => create("http://localhost:8787", true)).not.toThrow();
    expect(() => create("http://127.0.0.1:8787", true)).not.toThrow();
    expect(() => create("https://login.example.com/tenant?")).toThrow(/must use HTTPS/);
    expect(() => create("https://login.example.com/tenant#")).toThrow(/must use HTTPS/);
    expect(() => create("https://login.example.com/tenant/")).not.toThrow();
  });

  it("rejects sparse registration arrays", () => {
    expect(() => normalizeMcpClientRegistration({
      clientId: "sparse-client",
      source: "pre-registered",
      metadata: { redirect_uris: new Array(1) },
    })).toThrow(/redirect_uris must be an array of strings/);
  });

  it("rejects unsafe redirects before persisting a dynamic registration", async () => {
    const register = vi.fn();
    const compatibility = createMcpAuthorizationCompatibilityHandler({
      issuer,
      clients: { resolve: async () => null, register },
      authorize: async () => Response.json({ ok: true }),
      tokenAuthority: {
        exchangeAuthorizationCode: async () => ({
          access_token: "opaque",
          token_type: "Bearer",
        }),
      },
    });
    const response = await compatibility(
      new Request(`${issuer}/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          redirect_uris: ["http://public.example.com/callback"],
        }),
      }),
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: "invalid_client_metadata",
    });
    expect(register).not.toHaveBeenCalled();
  });

  it("accepts the full Cursor-compatible registration set and audits compatibility use", async () => {
    const diagnostics: Array<{
      phase: string;
      outcome: string;
      details?: Record<string, unknown>;
    }> = [];
    const redirects = [
      "cursor://anysphere.cursor-mcp/oauth/callback",
      "https://www.cursor.com/agents/mcp/oauth/callback",
      "http://localhost:8787/callback",
    ];
    const redirectPolicy = {
      allowDynamicLoopbackPort: true,
      allowLocalhostLoopback: true,
      privateUseSchemePolicy: "compatible",
      compatiblePrivateUseSchemes: ["cursor"],
    } as const;
    let registeredClient: ReturnType<typeof normalizeMcpClientRegistration> | null = null;
    const compatibility = createMcpAuthorizationCompatibilityHandler({
      issuer,
      redirectPolicy,
      // This test covers private-use error redirect formatting, so it opts
      // dynamic clients back into error redirects.
      authorizationErrors: {
        redirectSources: ["pre-registered", "enterprise", "dynamic", "client-metadata-document"],
      },
      clients: {
        resolve: async (clientId) =>
          registeredClient?.clientId === clientId ? registeredClient : null,
        register: async (metadata) => {
          registeredClient = normalizeMcpClientRegistration({
            clientId: "cursor-compatible-client",
            source: "dynamic",
            metadata,
            redirectPolicy,
          });
          return registeredClient;
        },
      },
      authorize: async () => Response.json({ ok: true }),
      tokenAuthority: {
        exchangeAuthorizationCode: async () => ({
          access_token: "opaque",
          token_type: "Bearer",
        }),
      },
      diagnostics: (event) => {
        diagnostics.push(event);
      },
    });
    const response = await compatibility(new Request(`${issuer}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Cursor",
        redirect_uris: redirects,
        response_types: ["code"],
        grant_types: ["authorization_code", "refresh_token"],
        token_endpoint_auth_method: "none",
      }),
    }));

    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toMatchObject({
      client_id: "cursor-compatible-client",
      redirect_uris: [...redirects].sort(),
      token_endpoint_auth_method: "none",
    });
    expect(diagnostics).toContainEqual({
      phase: "client-registration",
      outcome: "succeeded",
      details: {
        clientId: "cursor-compatible-client",
        source: "dynamic",
        privateUseSchemePolicy: "compatible",
        compatibilityRedirectSchemes: ["cursor"],
        compatibilityRedirectCount: 1,
      },
    });

    const authorize = authorizationUrl("cursor-compatible-client", redirects[0]);
    authorize.searchParams.delete("resource");
    authorize.searchParams.delete("scope");
    expect((await compatibility(new Request(authorize))).status).toBe(200);

    const changedPath = new URL(authorize);
    changedPath.searchParams.set(
      "redirect_uri",
      "cursor://anysphere.cursor-mcp/oauth/other",
    );
    const changedPathResponse = await compatibility(new Request(changedPath));
    expect(changedPathResponse.status).toBe(400);
    expect(changedPathResponse.headers.get("location")).toBeNull();

    const plainPkce = new URL(authorize);
    plainPkce.searchParams.set("code_challenge_method", "plain");
    const plainPkceResponse = await compatibility(new Request(plainPkce));
    expect(plainPkceResponse.status).toBe(302);
    const errorRedirect = new URL(plainPkceResponse.headers.get("location")!);
    expect(errorRedirect.protocol).toBe("cursor:");
    expect(errorRedirect.searchParams.get("error")).toBe("invalid_request");
  });

  it("accepts the native and IPv4 loopback callbacks bundled by Grok Bot", () => {
    const redirectPolicy = {
      allowDynamicLoopbackPort: true,
      allowLocalhostLoopback: true,
      privateUseSchemePolicy: "compatible",
      compatiblePrivateUseSchemes: ["cursor"],
    } as const;

    expect(matchMcpRedirectUri(
      "cursor://anysphere.cursor-mcp/oauth/return",
      ["cursor://anysphere.cursor-mcp/oauth/return"],
      redirectPolicy,
    ).kind).toBe("exact");
    expect(matchMcpRedirectUri(
      "http://127.0.0.1:8787/callback",
      ["http://127.0.0.1:8787/callback"],
      redirectPolicy,
    ).kind).toBe("exact");
  });

  it("preserves the dynamic registration request body for host policy", async () => {
    let callbackBody: unknown;
    const compatibility = createMcpAuthorizationCompatibilityHandler({
      issuer,
      clients: {
        resolve: async () => null,
        register: async (metadata, request) => {
          callbackBody = await request.json();
          return normalizeMcpClientRegistration({
            clientId: "registered-client",
            source: "dynamic",
            metadata,
          });
        },
      },
      authorize: async () => Response.json({ ok: true }),
      tokenAuthority: {
        exchangeAuthorizationCode: async () => ({ access_token: "opaque", token_type: "Bearer" }),
      },
    });
    const metadata = {
      redirect_uris: ["https://client.example/callback"],
      token_endpoint_auth_method: "none",
    };

    const response = await compatibility(new Request(`${issuer}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(metadata),
    }));

    expect(response.status).toBe(201);
    expect(callbackBody).toEqual(metadata);
  });

  it("rejects incompatible dynamic-registration auth, response, grant, and scope metadata", async () => {
    const register = vi.fn();
    const compatibility = createMcpAuthorizationCompatibilityHandler({
      issuer,
      clients: { resolve: async () => null, register },
      authorize: async () => Response.json({ ok: true }),
      supportedScopes: ["mcp:read"],
      tokenAuthority: {
        exchangeAuthorizationCode: async () => ({
          access_token: "opaque",
          token_type: "Bearer",
        }),
      },
    });
    for (const metadata of [
      {
        redirect_uris: ["https://client.example/callback"],
        token_endpoint_auth_method: "client_secret_basic",
      },
      {
        redirect_uris: ["https://client.example/callback"],
        response_types: ["token"],
      },
      {
        redirect_uris: ["https://client.example/callback"],
        grant_types: ["password"],
      },
      {
        redirect_uris: ["https://client.example/callback"],
        response_types: ["code", 1],
      },
      {
        redirect_uris: ["https://client.example/callback"],
        grant_types: ["authorization_code", {}],
      },
      {
        redirect_uris: ["https://client.example/callback"],
        scope: "mcp:read admin:all",
      },
      {
        redirect_uris: ["https://client.example/callback"],
        scope: ["mcp:read"],
      },
    ]) {
      const response = await compatibility(
        new Request(`${issuer}/register`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(metadata),
        }),
      );
      expect(response.status).toBe(400);
    }
    expect(register).not.toHaveBeenCalled();
  });

  it("enforces a registered client scope ceiling for authorization and refresh", async () => {
    const limitedClient = normalizeMcpClientRegistration({
      clientId: "limited-client",
      source: "pre-registered",
      metadata: {
        redirect_uris: ["https://client.example.com/callback"],
        grant_types: ["authorization_code", "refresh_token"],
        token_endpoint_auth_method: "none",
        scope: "mcp:read",
      },
    });
    const refreshToken = vi.fn(async () => ({
      access_token: "access-2",
      token_type: "Bearer",
      refresh_token: "refresh-2",
    }));
    const compatibility = createMcpAuthorizationCompatibilityHandler({
      issuer,
      clients: {
        resolve: async (clientId) => clientId === limitedClient.clientId ? limitedClient : null,
      },
      supportedScopes: ["mcp:read", "mcp:write"],
      allowedResources: [resource],
      authorize: async () => Response.json({ ok: true }),
      tokenAuthority: {
        exchangeAuthorizationCode: async () => ({
          access_token: "access-1",
          token_type: "Bearer",
        }),
        refreshToken,
      },
    });
    const authorize = authorizationUrl(limitedClient.clientId, limitedClient.redirectUris[0]);
    authorize.searchParams.set("scope", "mcp:write");

    const authorizationResponse = await compatibility(new Request(authorize));
    expect(authorizationResponse.status).toBe(302);
    expect(new URL(authorizationResponse.headers.get("location")!).searchParams.get("error"))
      .toBe("invalid_scope");

    const refreshResponse = await compatibility(new Request(`${issuer}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: limitedClient.clientId,
        refresh_token: "refresh-1",
        scope: "mcp:write",
      }),
    }));
    expect(refreshResponse.status).toBe(400);
    await expect(refreshResponse.json()).resolves.toMatchObject({ error: "invalid_scope" });
    expect(refreshToken).not.toHaveBeenCalled();
  });

  it("revalidates client metadata after registration persistence transforms it", async () => {
    let persisted: ReturnType<typeof normalizeMcpClientRegistration> | null = null;
    const authorize = vi.fn(async () => Response.json({ ok: true }));
    const compatibility = createMcpAuthorizationCompatibilityHandler({
      issuer,
      clients: {
        resolve: async (clientId) =>
          persisted?.clientId === clientId ? persisted : null,
        register: async (metadata) => {
          persisted = normalizeMcpClientRegistration({
            clientId: "persisted-client",
            source: "dynamic",
            metadata: {
              ...metadata,
              token_endpoint_auth_method: "client_secret_basic",
            },
          });
          return persisted;
        },
      },
      authorize,
      tokenAuthority: {
        exchangeAuthorizationCode: async () => ({
          access_token: "opaque",
          token_type: "Bearer",
        }),
      },
    });
    const response = await compatibility(new Request(`${issuer}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["https://client.example/callback"] }),
    }));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: "invalid_client_metadata",
    });

    const resolved = await compatibility(new Request(authorizationUrl(
      "persisted-client",
      "https://client.example/callback",
    )));
    expect(resolved.status).toBe(400);
    await expect(resolved.json()).resolves.toMatchObject({ error: "invalid_client" });
    expect(authorize).not.toHaveBeenCalled();
  });

  it("re-authorizes every Client ID Metadata Document redirect before fetching it", async () => {
    const clientId = "https://clients.example.com/client.json";
    const redirected = "https://blocked.example.com/client.json";
    const allow = vi.fn(async (url: URL) => url.hostname === "clients.example.com");
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(null, {
      status: 302,
      headers: { location: redirected },
    }));
    const compatibility = createMcpAuthorizationCompatibilityHandler({
      issuer,
      clients: { resolve: async () => null },
      authorize: async () => Response.json({ ok: true }),
      tokenAuthority: {
        exchangeAuthorizationCode: async () => ({ access_token: "opaque", token_type: "Bearer" }),
      },
      clientMetadataDocuments: { enabled: true, allow, fetch },
    });

    const response = await compatibility(new Request(authorizationUrl(
      clientId,
      "https://client.example.com/callback",
    )));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: "invalid_client" });
    expect(allow.mock.calls.map(([url]) => url.toString())).toEqual([clientId, redirected]);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });
    expect(fetch.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("runs client lookup policy before external metadata fetches", async () => {
    const clientId = "https://clients.example.com/client.json";
    const fetch = vi.fn(async () => Response.json({
      client_id: clientId,
      redirect_uris: ["https://client.example.com/callback"],
    }));
    const observed: Array<{ endpoint: string; clientId: string; body: string }> = [];
    const compatibility = createMcpAuthorizationCompatibilityHandler({
      issuer,
      clients: { resolve: async () => null },
      beforeClientResolution: async ({ endpoint, clientId: requestedClientId, request }) => {
        observed.push({ endpoint, clientId: requestedClientId, body: await request.text() });
        throw new McpFnHostedAuthorizationError(
          "temporarily_unavailable",
          "Too many client lookup attempts",
          { status: 429, details: { retryAfterSeconds: 5 } },
        );
      },
      authorize: async () => Response.json({ ok: true }),
      tokenAuthority: {
        exchangeAuthorizationCode: async () => ({
          access_token: "opaque",
          token_type: "Bearer",
        }),
        revokeToken: async () => undefined,
      },
      clientMetadataDocuments: { enabled: true, allow: async () => true, fetch },
    });
    const authorization = new Request(authorizationUrl(
      clientId,
      "https://client.example.com/callback",
    ));
    const formRequest = (path: "token" | "revoke", body: URLSearchParams) =>
      new Request(`${issuer}/${path}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
      });
    const tokenBody = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      code: "code",
      redirect_uri: "https://client.example.com/callback",
      code_verifier: "v".repeat(43),
    });
    const revocationBody = new URLSearchParams({ client_id: clientId, token: "opaque" });

    for (const request of [
      authorization,
      formRequest("token", tokenBody),
      formRequest("revoke", revocationBody),
    ]) {
      const response = await compatibility(request);
      expect(response.status).toBe(429);
      expect(response.headers.get("retry-after")).toBe("5");
    }
    expect(observed.map(({ endpoint, clientId: observedClientId }) =>
      [endpoint, observedClientId])).toEqual([
      ["authorization", clientId],
      ["token", clientId],
      ["revocation", clientId],
    ]);
    expect(observed[1]?.body).toBe(tokenBody.toString());
    expect(observed[2]?.body).toBe(revocationBody.toString());
    expect(fetch).not.toHaveBeenCalled();
  });

  it("maps malformed Client ID Metadata Document redirects to invalid_client", async () => {
    const clientId = "https://clients.example.com/client.json";
    const compatibility = createMcpAuthorizationCompatibilityHandler({
      issuer,
      clients: { resolve: async () => null },
      authorize: async () => Response.json({ ok: true }),
      tokenAuthority: {
        exchangeAuthorizationCode: async () => ({ access_token: "opaque", token_type: "Bearer" }),
      },
      clientMetadataDocuments: {
        enabled: true,
        allow: async () => true,
        fetch: async () => new Response(null, {
          status: 302,
          headers: { location: "https://[invalid" },
        }),
      },
    });

    const response = await compatibility(new Request(authorizationUrl(
      clientId,
      "https://client.example.com/callback",
    )));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: "invalid_client" });
  });

  it("rejects incompatible Client ID Metadata Documents before authorization", async () => {
    const clientId = "https://clients.example.com/client.json";
    const authorize = vi.fn(async () => Response.json({ ok: true }));
    const fetch = vi.fn(async () => Response.json({
      client_id: clientId,
      redirect_uris: ["https://client.example.com/callback"],
      token_endpoint_auth_method: "client_secret_basic",
    }));
    const compatibility = createMcpAuthorizationCompatibilityHandler({
      issuer,
      clients: { resolve: async () => null },
      authorize,
      tokenAuthority: {
        exchangeAuthorizationCode: async () => ({ access_token: "opaque", token_type: "Bearer" }),
      },
      clientMetadataDocuments: {
        enabled: true,
        allow: async () => true,
        fetch,
      },
    });

    const response = await compatibility(new Request(authorizationUrl(
      clientId,
      "https://client.example.com/callback",
    )));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: "invalid_client_metadata",
    });
    expect(authorize).not.toHaveBeenCalled();
  });

  // Client ID Metadata Document draft, section 5: RFC 7591's default does not
  // apply; an omitted method is none, or follows the supported-methods list.
  it.each([
    ["omits the method", {}, 200],
    ["lists only none as supported", { token_endpoint_auth_methods_supported: ["none"] }, 200],
    ["lists only client_secret_basic as supported", { token_endpoint_auth_methods_supported: ["client_secret_basic"] }, 400],
    ["lists none after another method", { token_endpoint_auth_methods_supported: ["private_key_jwt", "none"] }, 200],
    ["lists a shared-secret method beside none", { token_endpoint_auth_methods_supported: ["client_secret_basic", "none"] }, 400],
    ["declares a shared-secret method its list allows with none", { token_endpoint_auth_method: "client_secret_post", token_endpoint_auth_methods_supported: ["client_secret_post", "none"] }, 400],
    ["declares a null method (treated as omitted)", { token_endpoint_auth_method: null }, 200],
    ["declares none, which its list includes", { token_endpoint_auth_method: "none", token_endpoint_auth_methods_supported: ["none"] }, 200],
    ["declares none, which its list leaves out", { token_endpoint_auth_method: "none", token_endpoint_auth_methods_supported: ["private_key_jwt"] }, 400],
    ["declares a non-string method", { token_endpoint_auth_method: ["none"] }, 400],
    ["declares private_key_jwt but also offers none", { token_endpoint_auth_method: "private_key_jwt", token_endpoint_auth_methods_supported: ["private_key_jwt", "none"] }, 200],
    ["declares private_key_jwt without a list", { token_endpoint_auth_method: "private_key_jwt" }, 400],
    ["lists a nested array", { token_endpoint_auth_methods_supported: [["none"]] }, 400],
    ["lists an object", { token_endpoint_auth_methods_supported: [{ toString: null }] }, 400],
    ["lists nothing", { token_endpoint_auth_methods_supported: [] }, 400],
    ["gives a string, not a list", { token_endpoint_auth_methods_supported: "none" }, 400],
  ] as const)("decides a Client ID Metadata Document that %s", async (_label, extra, status) => {
    const clientId = "https://clients.example.com/client.json";
    const authorize = vi.fn(async () => Response.json({ ok: true }));
    const compatibility = createMcpAuthorizationCompatibilityHandler({
      issuer,
      clients: { resolve: async () => null },
      authorize,
      tokenAuthority: {
        exchangeAuthorizationCode: async () => ({ access_token: "opaque", token_type: "Bearer" }),
      },
      allowedResources: [resource],
      clientMetadataDocuments: {
        enabled: true,
        allow: async () => true,
        fetch: async () => Response.json({
          client_id: clientId,
          redirect_uris: ["https://client.example.com/callback"],
          ...extra,
        }),
      },
    });
    const response = await compatibility(new Request(authorizationUrl(
      clientId,
      "https://client.example.com/callback",
    )));
    expect(response.status).toBe(status);
    if (status === 400) {
      await expect(response.json()).resolves.toMatchObject({ error: "invalid_client_metadata" });
      expect(authorize).not.toHaveBeenCalled();
    } else {
      expect(authorize).toHaveBeenCalledOnce();
    }
  });

  it("drops unsafe links from a stored self-registered client before authorization", async () => {
    const authorize = vi.fn(async () => Response.json({ ok: true }));
    const stored = normalizeMcpClientRegistration({
      clientId: "legacy-client",
      source: "dynamic",
      metadata: {
        redirect_uris: ["https://client.example.com/callback"],
        token_endpoint_auth_method: "none",
        logo_uri: "javascript:alert(1)",
        tos_uri: "https://client.example.com/terms",
      } as never,
    });
    const compatibility = createMcpAuthorizationCompatibilityHandler({
      issuer,
      clients: { resolve: async (id) => id === "legacy-client" ? stored : null },
      authorize,
      tokenAuthority: { exchangeAuthorizationCode: async () => ({ access_token: "opaque", token_type: "Bearer" }) },
      allowedResources: [resource],
    });
    const response = await compatibility(new Request(authorizationUrl("legacy-client", "https://client.example.com/callback")));
    expect(response.status).toBe(200);
    const input = (authorize.mock.calls as unknown as Array<[{ client: { metadata: Record<string, unknown> } }]>)[0]![0];
    expect(input.client.metadata).not.toHaveProperty("logo_uri");
    expect(input.client.metadata.tos_uri).toBe("https://client.example.com/terms");
  });

  // MCP-21 audit, MCP-SEC-09 and MCP-SEC-10.
  it.each([
    ["javascript:alert(1)"],
    ["http://client.example.com/logo.png"],
    ["https://test-user:test-password@client.example.com/"],
    ["https:terms.example.test"],
    [42],
  ])("rejects a dynamic registration whose logo_uri is %j", async (logoUri) => {
    const register = vi.fn();
    const compatibility = createMcpAuthorizationCompatibilityHandler({
      issuer,
      clients: { resolve: async () => null, register },
      authorize: async () => Response.json({ ok: true }),
      tokenAuthority: { exchangeAuthorizationCode: async () => ({ access_token: "opaque", token_type: "Bearer" }) },
    });
    const response = await compatibility(new Request(`${issuer}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        redirect_uris: ["https://client.example.com/callback"],
        token_endpoint_auth_method: "none",
        logo_uri: logoUri,
      }),
    }));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: "invalid_client_metadata" });
    expect(register).not.toHaveBeenCalled();
  });

  it("accepts a dynamic registration whose optional link fields are null", async () => {
    const register = vi.fn(async (metadata: unknown) => normalizeMcpClientRegistration({ clientId: "client-null-links", source: "dynamic", metadata: metadata as never }));
    const compatibility = createMcpAuthorizationCompatibilityHandler({
      issuer,
      clients: { resolve: async () => null, register },
      authorize: async () => Response.json({ ok: true }),
      tokenAuthority: { exchangeAuthorizationCode: async () => ({ access_token: "opaque", token_type: "Bearer" }) },
    });
    const response = await compatibility(new Request(`${issuer}/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        redirect_uris: ["https://client.example.com/callback"],
        token_endpoint_auth_method: "none",
        client_uri: null, logo_uri: null, tos_uri: null, policy_uri: null,
      }),
    }));
    expect(response.status).toBe(201);
    // Passed on (and echoed) as omitted fields, never as null.
    const registered = register.mock.calls[0]![0] as Record<string, unknown>;
    for (const field of ["client_uri", "logo_uri", "tos_uri", "policy_uri"]) expect(registered).not.toHaveProperty(field);
    const echoed = await response.json() as Record<string, unknown>;
    for (const field of ["client_uri", "logo_uri", "tos_uri", "policy_uri"]) expect(echoed).not.toHaveProperty(field);
  });

  it.each([
    ["without client_id", { redirect_uris: ["https://client.example.com/callback"], token_endpoint_auth_method: "none" }, "application/json"],
    ["with a secret auth method", { client_id: "https://clients.example.com/client.json", redirect_uris: ["https://client.example.com/callback"], token_endpoint_auth_method: "client_secret_post" }, "application/json"],
    ["served as another media type", { client_id: "https://clients.example.com/client.json", redirect_uris: ["https://client.example.com/callback"], token_endpoint_auth_method: "none" }, "text/plain; note=application/json"],
    ["served with conflicting media types", { client_id: "https://clients.example.com/client.json", redirect_uris: ["https://client.example.com/callback"], token_endpoint_auth_method: "none" }, "application/json; charset=utf-8, text/plain"],
    ["served with stray quotes hiding a second media type", { client_id: "https://clients.example.com/client.json", redirect_uris: ["https://client.example.com/callback"], token_endpoint_auth_method: "none" }, 'application/json; profile=alpha", text/plain; profile=beta"'],
    ["served with an unterminated quote hiding a second media type", { client_id: "https://clients.example.com/client.json", redirect_uris: ["https://client.example.com/callback"], token_endpoint_auth_method: "none" }, 'application/json; profile="unfinished, text/plain; profile="value"'],
    ["using private_key_jwt", { client_id: "https://clients.example.com/client.json", redirect_uris: ["https://client.example.com/callback"], token_endpoint_auth_method: "private_key_jwt" }, "application/json"],
  ])("rejects a Client ID Metadata Document %s", async (_label, document, contentType) => {
    const clientId = "https://clients.example.com/client.json";
    const authorize = vi.fn(async () => Response.json({ ok: true }));
    const compatibility = createMcpAuthorizationCompatibilityHandler({
      issuer,
      clients: { resolve: async () => null },
      authorize,
      tokenAuthority: { exchangeAuthorizationCode: async () => ({ access_token: "opaque", token_type: "Bearer" }) },
      clientMetadataDocuments: {
        enabled: true,
        allow: async () => true,
        fetch: async () => new Response(JSON.stringify(document), { headers: { "content-type": contentType } }),
      },
    });
    const response = await compatibility(new Request(authorizationUrl(clientId, "https://client.example.com/callback")));
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(authorize).not.toHaveBeenCalled();
  });

  it.each(["application/json; charset=utf-8", 'application/json; profile="alpha,beta"', "application/json;", "application/json; ; charset=utf-8"])("accepts a public Client ID Metadata Document served as %s", async (contentType) => {
    const clientId = "https://clients.example.com/client.json";
    const authorize = vi.fn(async () => Response.json({ ok: true }));
    const compatibility = createMcpAuthorizationCompatibilityHandler({
      issuer,
      clients: { resolve: async () => null },
      authorize,
      tokenAuthority: { exchangeAuthorizationCode: async () => ({ access_token: "opaque", token_type: "Bearer" }) },
      clientMetadataDocuments: {
        enabled: true,
        allow: async () => true,
        fetch: async () => new Response(JSON.stringify({ client_id: clientId, redirect_uris: ["https://client.example.com/callback"], token_endpoint_auth_method: "none" }), { headers: { "content-type": contentType } }),
      },
    });
    const response = await compatibility(new Request(authorizationUrl(clientId, "https://client.example.com/callback")));
    expect(response.status).toBe(200);
    expect(authorize).toHaveBeenCalledOnce();
  });

  it("checks a long malformed Content-Type in linear time", async () => {
    const clientId = "https://clients.example.com/client.json";
    const contentType = `application/json${"; ".repeat(5_000)}"`;
    const compatibility = createMcpAuthorizationCompatibilityHandler({
      issuer,
      clients: { resolve: async () => null },
      authorize: async () => Response.json({ ok: true }),
      tokenAuthority: { exchangeAuthorizationCode: async () => ({ access_token: "opaque", token_type: "Bearer" }) },
      clientMetadataDocuments: {
        enabled: true,
        allow: async () => true,
        fetch: async () => new Response(JSON.stringify({ client_id: clientId, redirect_uris: ["https://client.example.com/callback"], token_endpoint_auth_method: "none" }), { headers: { "content-type": contentType } }),
      },
    });
    const started = performance.now();
    const response = await compatibility(new Request(authorizationUrl(clientId, "https://client.example.com/callback")));
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("maps metadata document failures to invalid_client at credential endpoints", async () => {
    const clientId = "https://clients.example.com/client.json";
    const compatibility = createMcpAuthorizationCompatibilityHandler({
      issuer,
      clients: { resolve: async () => null },
      authorize: async () => Response.json({ ok: true }),
      tokenAuthority: {
        exchangeAuthorizationCode: async () => ({ access_token: "opaque", token_type: "Bearer" }),
        revokeToken: async () => undefined,
      },
      clientMetadataDocuments: {
        enabled: true,
        allow: async () => true,
        fetch: async () => Response.json({
          client_id: clientId,
          redirect_uris: ["https://client.example.com/callback"],
          token_endpoint_auth_method: "client_secret_basic",
        }),
      },
    });

    for (const [path, body] of [
      ["/token", { grant_type: "authorization_code", client_id: clientId }],
      ["/revoke", { token: "opaque", client_id: clientId }],
    ] as const) {
      const response = await compatibility(new Request(`${issuer}${path}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(body),
      }));
      expect(response.status).toBe(401);
      await expect(response.json()).resolves.toMatchObject({ error: "invalid_client" });
    }
  });

  it("enforces a streaming byte cap for metadata without content-length", async () => {
    const clientId = "https://clients.example.com/client.json";
    const fetch = vi.fn(async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("x".repeat(64)));
        controller.close();
      },
    }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }));
    const compatibility = createMcpAuthorizationCompatibilityHandler({
      issuer,
      clients: { resolve: async () => null },
      authorize: async () => Response.json({ ok: true }),
      tokenAuthority: {
        exchangeAuthorizationCode: async () => ({ access_token: "opaque", token_type: "Bearer" }),
      },
      clientMetadataDocuments: {
        enabled: true,
        allow: async () => true,
        fetch,
        maxBytes: 16,
      },
    });

    const response = await compatibility(new Request(authorizationUrl(
      clientId,
      "https://client.example.com/callback",
    )));

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({ error: "invalid_request" });
  });

  it("aborts metadata requests at the configured deadline", async () => {
    const clientId = "https://clients.example.com/client.json";
    const fetch = vi.fn(() => new Promise<Response>(() => undefined));
    const compatibility = createMcpAuthorizationCompatibilityHandler({
      issuer,
      clients: { resolve: async () => null },
      authorize: async () => Response.json({ ok: true }),
      tokenAuthority: {
        exchangeAuthorizationCode: async () => ({ access_token: "opaque", token_type: "Bearer" }),
      },
      clientMetadataDocuments: {
        enabled: true,
        allow: async () => true,
        fetch,
        timeoutMs: 5,
      },
    });

    const response = await compatibility(new Request(authorizationUrl(
      clientId,
      "https://client.example.com/callback",
    )));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: "invalid_client",
      error_description: expect.stringContaining("timed out"),
    });
  });

  it("derives hosted metadata and owns code, auth-method, refresh, and revocation policy", async () => {
    let activeRefreshes = 0;
    let maximumRefreshes = 0;
    let refreshCalls = 0;
    let releaseFirst!: () => void;
    const firstRefresh = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const exchangeAuthorizationCode = vi.fn(async () => ({
      access_token: "access-1",
      token_type: "Bearer",
      refresh_token: "refresh-1",
    }));
    const refreshToken = vi.fn(async () => {
      refreshCalls += 1;
      activeRefreshes += 1;
      maximumRefreshes = Math.max(maximumRefreshes, activeRefreshes);
      if (refreshCalls === 1) await firstRefresh;
      activeRefreshes -= 1;
      return {
        access_token: `access-${refreshCalls + 1}`,
        token_type: "Bearer",
        refresh_token: `refresh-${refreshCalls + 1}`,
      };
    });
    const revokeToken = vi.fn(async () => undefined);
    const compatibility = createMcpAuthorizationCompatibilityHandler({
      issuer,
      clients: { resolve: async (clientId) => clientId === chatgpt.clientId ? chatgpt : null },
      authorize: async () => Response.json({ ok: true }),
      allowedResources: [resource],
      supportedScopes: ["mcp:read"],
      tokenAuthority: { exchangeAuthorizationCode, refreshToken, revokeToken },
    });
    const post = (path: string, body: Record<string, string>) => compatibility(new Request(
      new URL(path, issuer),
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(body),
      },
    ));

    const discovery = await compatibility(new Request(
      new URL("/.well-known/oauth-authorization-server", issuer),
    )).then((response) => response.json());
    expect(discovery).toMatchObject({
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint: `${issuer}/revoke`,
    });
    const exchange = await post("/token", {
      grant_type: "authorization_code",
      client_id: chatgpt.clientId,
      code: "code-1",
      redirect_uri: chatgpt.redirectUris[0],
      code_verifier: "v".repeat(43),
      resource,
    });
    expect(exchange.status).toBe(200);
    expect(exchangeAuthorizationCode).toHaveBeenCalledWith(expect.objectContaining({
      method: "none",
      code: "code-1",
      codeVerifier: "v".repeat(43),
      resource,
    }), expect.any(Request));

    const refreshBody = {
      grant_type: "refresh_token",
      client_id: chatgpt.clientId,
      refresh_token: "refresh-1",
    };
    const refreshOne = post("/token", refreshBody);
    await vi.waitFor(() => expect(refreshToken).toHaveBeenCalledTimes(1));
    const refreshTwo = post("/token", refreshBody);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(refreshToken).toHaveBeenCalledTimes(1);
    releaseFirst();
    expect((await refreshOne).status).toBe(200);
    expect((await refreshTwo).status).toBe(200);
    expect(maximumRefreshes).toBe(1);

    expect((await post("/token", {
      grant_type: "password",
      client_id: chatgpt.clientId,
    })).status).toBe(400);
    expect((await post("/revoke", {
      client_id: chatgpt.clientId,
      token: "access-1",
      token_type_hint: "access_token",
    })).status).toBe(200);
    expect(revokeToken).toHaveBeenCalledWith(expect.objectContaining({
      token: "access-1",
      tokenTypeHint: "access_token",
    }), expect.any(Request));
  });

  it("negotiates secret client authentication and rejects method drift", async () => {
    const callbackBodies: string[] = [];
    const secretClient = normalizeMcpClientRegistration({
      clientId: "secret client",
      source: "pre-registered",
      metadata: {
        redirect_uris: ["https://client.example.com/callback"],
        grant_types: ["authorization_code", "refresh_token"],
        token_endpoint_auth_method: "client_secret_basic",
      },
    });
    const authenticateClient = vi.fn(async (input: {
      client: { clientId: string };
      clientSecret: string;
    }, request: Request) => {
      callbackBodies.push(await request.text());
      return input.client.clientId === "secret client" && input.clientSecret === "correct secret";
    });
    const compatibility = createMcpAuthorizationCompatibilityHandler({
      issuer,
      clients: { resolve: async (clientId) => clientId === secretClient.clientId ? secretClient : null },
      authorize: async () => Response.json({ ok: true }),
      capabilities: { tokenEndpointAuthMethods: ["client_secret_basic"] },
      tokenAuthority: {
        authenticateClient,
        exchangeAuthorizationCode: async (_input, request) => {
          callbackBodies.push(await request.text());
          return { access_token: "access", token_type: "Bearer", refresh_token: "refresh-1" };
        },
        refreshToken: async (_input, request) => {
          callbackBodies.push(await request.text());
          return { access_token: "access-2", token_type: "Bearer", refresh_token: "refresh-2" };
        },
        revokeToken: async (_input, request) => {
          callbackBodies.push(await request.text());
        },
      },
    });
    const authorization = `bAsIc ${btoa("secret+client:correct+secret")}`;
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code: "code",
      redirect_uri: secretClient.redirectUris[0],
      code_verifier: "v".repeat(43),
    });
    const accepted = await compatibility(new Request(`${issuer}/token`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization,
      },
      body,
    }));
    expect(accepted.status).toBe(200);
    expect(authenticateClient).toHaveBeenCalledOnce();
    expect(callbackBodies).toEqual([body.toString(), body.toString()]);
    const unknownClient = await compatibility(new Request(`${issuer}/token`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: `Basic ${btoa("unknown:incorrect")}`,
      },
      body,
    }));
    expect(unknownClient.status).toBe(401);
    expect(unknownClient.headers.get("www-authenticate"))
      .toBe('Basic realm="mcp-token"');
    await expect(unknownClient.json()).resolves.toMatchObject({ error: "invalid_client" });
    const unknownAuthorization = authorizationUrl("unknown", secretClient.redirectUris[0]);
    const rejectedAuthorization = await compatibility(new Request(unknownAuthorization, {
      headers: { authorization: `Basic ${btoa("unknown:incorrect")}` },
    }));
    expect(rejectedAuthorization.status).toBe(400);
    expect(rejectedAuthorization.headers.get("www-authenticate")).toBeNull();
    await expect(rejectedAuthorization.json()).resolves.toMatchObject({
      error: "invalid_client",
    });
    const drift = await compatibility(new Request(`${issuer}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...Object.fromEntries(body), client_id: "secret client" }),
    }));
    expect(drift.status).toBe(401);
    await expect(drift.json()).resolves.toMatchObject({ error: "invalid_client" });

    const refreshBody = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: "refresh-1",
    });
    expect((await compatibility(new Request(`${issuer}/token`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization,
      },
      body: refreshBody,
    }))).status).toBe(200);
    const revocationBody = new URLSearchParams({ token: "access-2" });
    expect((await compatibility(new Request(`${issuer}/revoke`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization,
      },
      body: revocationBody,
    }))).status).toBe(200);
    expect(callbackBodies).toEqual([
      body.toString(),
      body.toString(),
      refreshBody.toString(),
      refreshBody.toString(),
      revocationBody.toString(),
      revocationBody.toString(),
    ]);
  });

  it("isolates hosted authorization diagnostic observer failures", async () => {
    const compatibility = createMcpAuthorizationCompatibilityHandler({
      issuer,
      clients: { resolve: async (clientId) => clientId === chatgpt.clientId ? chatgpt : null },
      authorize: async () => Response.json({ ok: true }),
      tokenAuthority: {
        exchangeAuthorizationCode: async () => ({ access_token: "opaque", token_type: "Bearer" }),
      },
      diagnostics: async () => {
        throw new Error("observer failed");
      },
    });

    const response = await compatibility(new Request(authorizationUrl(
      chatgpt.clientId,
      chatgpt.redirectUris[0],
    )));

    expect(response.status).toBe(200);
  });
});

describe("generic auth provider composition", () => {
  it("maps trusted sessions into official MCP AuthInfo without tool arguments", async () => {
    const downstream = vi.fn(async (_request: Request, options?: { authInfo?: unknown }) =>
      Response.json(options?.authInfo));
    const handler = createAuthProviderMcpHandler(downstream, {
      resource: "https://mcp.example.com/mcp",
      provider: {
        authenticateBearer: async () => ({
          id: "client-1",
          type: "oauth",
          resourceIds: ["https://mcp.example.com/mcp"],
          subject: {
            actorId: "user-1",
            actorType: "user",
            tenantId: "workspace-1",
          },
          scopes: ["mcp:read"],
        }),
      },
    });
    const response = await handler(new Request("https://mcp.example.com/mcp", {
      headers: { authorization: "Bearer opaque-token" },
    }));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      clientId: "user:user-1",
      scopes: ["mcp:read"],
      extra: { subject: "user-1", tenantId: "workspace-1" },
    });
    expect(downstream).toHaveBeenCalledOnce();
  });

  it("binds provider authentication to the exact Bearer token", async () => {
    const authenticateBearer = vi.fn(async (token: string) => token === "trusted-token"
      ? {
          id: "client-1",
          type: "oauth",
          resourceIds: ["https://mcp.example.com/mcp"],
          subject: { actorId: "user-1", actorType: "user" },
        }
      : null);
    const downstream = vi.fn(async () => Response.json({ ok: true }));
    const handler = createAuthProviderMcpHandler(downstream, {
      resource: "https://mcp.example.com/mcp",
      provider: { authenticateBearer },
    });
    const response = await handler(new Request("https://mcp.example.com/mcp", {
      headers: {
        authorization: "Bearer attacker-token",
        cookie: "session=otherwise-valid",
      },
    }));
    expect(response.status).toBe(401);
    expect(authenticateBearer).toHaveBeenCalledWith("attacker-token", expect.any(Request));
    expect(downstream).not.toHaveBeenCalled();
  });

  it("isolates the exact Bearer token for a structural AuthFn provider", async () => {
    const authenticate = vi.fn(async (request: Request) => {
      expect(request.headers.get("authorization")).toBe("Bearer trusted-token");
      expect(request.headers.get("cookie")).toBeNull();
      expect(request.credentials).toBe("omit");
      return {
        id: "client-1",
        type: "oauth",
          resourceIds: ["https://mcp.example.com/mcp"],
        subject: { actorId: "user-1", actorType: "user" },
      };
    });
    const downstream = vi.fn(async () => Response.json({ ok: true }));
    const handler = createAuthProviderMcpHandler(downstream, {
      resource: "https://mcp.example.com/mcp",
      provider: { authenticate },
    });
    const response = await handler(new Request("https://mcp.example.com/mcp", {
      headers: {
        authorization: "Bearer trusted-token",
        cookie: "session=must-not-propagate",
      },
    }));

    expect(response.status).toBe(200);
    expect(authenticate).toHaveBeenCalledOnce();
    expect(downstream).toHaveBeenCalledOnce();
  });

  it("preserves provider resource authorization and fails closed on denial", async () => {
    const session = {
      id: "client-1",
      type: "oauth",
          resourceIds: ["https://mcp.example.com/mcp"],
      subject: { actorId: "user-1", actorType: "user" as const },
    };
    const authorize = vi.fn(async () => false);
    const downstream = vi.fn(async () => Response.json({ ok: true }));
    const handler = createAuthProviderMcpHandler(downstream, {
      resource: "https://mcp.example.com/mcp",
      provider: {
        authenticateBearer: async () => session,
        authorize,
      },
    });

    const response = await handler(new Request("https://mcp.example.com/mcp", {
      headers: { authorization: "Bearer opaque-token" },
    }));

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain(
      'resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"',
    );
    expect(authorize).toHaveBeenCalledWith(session, "https://mcp.example.com/mcp");
    expect(downstream).not.toHaveBeenCalled();
  });

  it("reports provider faults as unavailable instead of invalid_token", async () => {
    const handler = createAuthProviderMcpHandler(
      async () => Response.json({ ok: true }),
      {
        resource: "https://mcp.example.com/mcp",
        provider: {
          authenticateBearer: async () => { throw new Error("provider offline"); },
        },
      },
    );
    const response = await handler(new Request("https://mcp.example.com/mcp", {
      headers: { authorization: "Bearer opaque-token" },
    }));

    expect(response.status).toBe(503);
    expect(response.headers.get("www-authenticate")).toBeNull();
    await expect(response.json()).resolves.toMatchObject({ error: "temporarily_unavailable" });
  });

  it("rejects missing bearer credentials before invoking the provider", async () => {
    const authenticateBearer = vi.fn();
    const handler = createAuthProviderMcpHandler(
      async () => Response.json({ ok: true }),
      {
        resource: "https://mcp.example.com/mcp",
        provider: { authenticateBearer },
      },
    );

    const response = await handler(new Request("https://mcp.example.com/mcp"));

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toMatch(/^Bearer /);
    expect(authenticateBearer).not.toHaveBeenCalled();
  });

  it("returns an invalid-token challenge when the request body is already consumed", async () => {
    const authenticateBearer = vi.fn();
    const handler = createAuthProviderMcpHandler(
      async () => Response.json({ ok: true }),
      {
        resource: "https://mcp.example.com/mcp",
        provider: { authenticateBearer },
      },
    );
    const request = new Request("https://mcp.example.com/mcp", {
      method: "POST",
      headers: { authorization: "Bearer token" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "ping", id: 1 }),
    });
    await request.text();

    const response = await handler(request);

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toMatch(/^Bearer /);
    expect(authenticateBearer).not.toHaveBeenCalled();
  });

  it("rejects bearer credentials supplied through the query string", async () => {
    const authenticateBearer = vi.fn();
    const handler = createAuthProviderMcpHandler(
      async () => Response.json({ ok: true }),
      {
        resource: "https://mcp.example.com/mcp",
        provider: { authenticateBearer },
      },
    );
    const response = await handler(
      new Request(`https://mcp.example.com/mcp?${new URLSearchParams({ access_token: "test-token" })}`),
    );
    expect(response.status).toBe(401);
    expect(authenticateBearer).not.toHaveBeenCalled();
  });

  it("returns an insufficient-scope challenge before invoking MCP", async () => {
    const downstream = vi.fn(async () => Response.json({ ok: true }));
    const handler = createAuthProviderMcpHandler(downstream, {
      resource: "https://mcp.example.com/mcp",
      requiredScopes: ["mcp:read", "skills:read"],
      provider: {
        authenticateBearer: async () => ({
          id: "client-1",
          type: "oauth",
          resourceIds: ["https://mcp.example.com/mcp"],
          subject: { actorId: "user-1", actorType: "user" },
          scopes: ["mcp:read"],
        }),
      },
    });
    const response = await handler(
      new Request("https://mcp.example.com/mcp", {
        headers: { authorization: "Bearer opaque-token" },
      }),
    );
    expect(response.status).toBe(403);
    expect(response.headers.get("www-authenticate")).toContain(
      'error="insufficient_scope"',
    );
    expect(response.headers.get("www-authenticate")).toContain(
      'scope="mcp:read skills:read"',
    );
    expect(downstream).not.toHaveBeenCalled();
  });

  it("cancels unread authentication and scope clones before forwarding a stream", async () => {
    let authenticationCancel: ReturnType<typeof vi.spyOn> | undefined;
    let scopeCancel: ReturnType<typeof vi.spyOn> | undefined;
    const downstream = vi.fn(async (request: Request) => new Response(await request.text()));
    const handler = createAuthProviderMcpHandler(downstream, {
      resource: "https://mcp.example.com/mcp",
      provider: {
        authenticateBearer: async (_token, request) => {
          authenticationCancel = vi.spyOn(request.body!, "cancel");
          return {
            id: "client-1",
            type: "oauth",
            resourceIds: ["https://mcp.example.com/mcp"],
            subject: { actorId: "user-1", actorType: "user" },
          };
        },
      },
      requiredScopes: async ({ request }) => {
        scopeCancel = vi.spyOn(request.body!, "cancel");
        return [];
      },
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("bounded"));
        controller.close();
      },
    });
    const response = await handler(new Request("https://mcp.example.com/mcp", {
      method: "POST",
      headers: { authorization: "Bearer opaque-token" },
      body,
      duplex: "half",
    } as RequestInit & { duplex: "half" }));

    await expect(response.text()).resolves.toBe("bounded");
    expect(authenticationCancel).toHaveBeenCalledOnce();
    expect(scopeCancel).toHaveBeenCalledOnce();
    expect(downstream).toHaveBeenCalledOnce();
  });

  it("gives every auth callback an independent readable request clone", async () => {
    const observed: string[] = [];
    const read = async (phase: string, request: Request) => {
      observed.push(`${phase}:${await request.text()}`);
    };
    const downstream = vi.fn(async (request: Request) => new Response(await request.text()));
    const handler = createAuthProviderMcpHandler(downstream, {
      resource: "https://mcp.example.com/mcp",
      provider: {
        authenticateBearer: async (_token, request) => {
          await read("authenticate", request);
          return {
            id: "client-1",
            type: "oauth",
            resourceIds: ["https://mcp.example.com/mcp"],
            subject: { actorId: "user-1", actorType: "user" },
          };
        },
      },
      map: async (session, request) => {
        await read("map", request);
        return {
          subject: session.subject.actorId,
          clientId: session.id,
          scopes: [],
          resourceIds: ["https://mcp.example.com/mcp"],
        };
      },
      authorize: async ({ request }) => {
        await read("authorize", request);
        return true;
      },
    });
    const requestBody = JSON.stringify({ jsonrpc: "2.0", method: "ping", id: 1 });
    const response = await handler(new Request("https://mcp.example.com/mcp", {
      method: "POST",
      headers: { authorization: "Bearer opaque-token" },
      body: requestBody,
    }));

    await expect(response.text()).resolves.toBe(requestBody);
    expect(observed).toEqual([
      `authenticate:${requestBody}`,
      `map:${requestBody}`,
      `authorize:${requestBody}`,
    ]);
    expect(downstream).toHaveBeenCalledOnce();
  });

  it("does not let mapped extras replace trusted principal fields", async () => {
    const downstream = vi.fn(async (_request: Request, options?: { authInfo?: unknown }) =>
      Response.json(options?.authInfo));
    const handler = createAuthProviderMcpHandler(downstream, {
      resource: "https://mcp.example.com/mcp",
      provider: {
        authenticateBearer: async () => ({
          id: "client-1",
          type: "oauth",
          resourceIds: ["https://mcp.example.com/mcp"],
          subject: { actorId: "user-1", actorType: "user" },
        }),
      },
      map: async () => ({
        subject: "trusted-user",
        clientId: "trusted-client",
        scopes: ["mcp:read"],
        resourceIds: ["https://mcp.example.com/mcp"],
        tenantId: "trusted-tenant",
        extra: {
          subject: "attacker",
          resourceIds: ["attacker-resource"],
          tenantId: "attacker-tenant",
          visible: "retained",
        },
      }),
    });

    const response = await handler(new Request("https://mcp.example.com/mcp", {
      headers: { authorization: "Bearer opaque-token" },
    }));

    await expect(response.json()).resolves.toMatchObject({
      extra: {
        subject: "trusted-user",
        resourceIds: ["https://mcp.example.com/mcp"],
        tenantId: "trusted-tenant",
        visible: "retained",
      },
    });
  });
});
