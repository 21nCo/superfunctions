import { runInNewContext } from "node:vm";

import { parseErrorResponse } from "@modelcontextprotocol/sdk/client/auth.js";
import { ServerError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { describe, expect, it } from "vitest";

import {
  createMcpAuthorizationCompatibilityHandler,
  McpFnHostedAuthorizationError,
  normalizeMcpClientRegistration,
  type McpFnAuthorizationCompatibilityOptions,
  type McpFnHostedTokenAuthority,
} from "../src/index.js";

type DiagnosticEvent = Parameters<NonNullable<McpFnAuthorizationCompatibilityOptions["diagnostics"]>>[0];

const issuer = "https://login.example.com";
const redirectUri = "https://client.example.com/callback";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const genericDescription = "MCP authorization compatibility processing failed";
// Values a request carries, and text only the failing callback knows.
const requestValues = {
  code: "fake-authorization-code",
  refresh_token: "fake-refresh-credential",
  token: "fake-revoked-credential",
  client_secret: "fake-client-password",
  code_verifier: "fake-verifier-".padEnd(43, "v"),
};
const privateText = "fake-private-database-host";

class FakeAuthorityError extends Error {}

function setup(
  tokenAuthority: Partial<McpFnHostedTokenAuthority>,
  overrides: Partial<McpFnAuthorizationCompatibilityOptions> = {},
) {
  const events: DiagnosticEvent[] = [];
  const client = (clientId: string, method: "none" | "client_secret_post") => normalizeMcpClientRegistration({
    clientId,
    source: "pre-registered",
    metadata: {
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      token_endpoint_auth_method: method,
    },
  });
  const clients = [client("public-client", "none"), client("secret-client", "client_secret_post")];
  const handle = createMcpAuthorizationCompatibilityHandler({
    issuer,
    clients: { resolve: async (clientId) => clients.find((entry) => entry.clientId === clientId) ?? null },
    authorize: async () => Response.json({ ok: true }),
    capabilities: { tokenEndpointAuthMethods: ["none", "client_secret_post"] },
    tokenAuthority: {
      authenticateClient: async () => true,
      exchangeAuthorizationCode: async () => ({ access_token: "fake-access", token_type: "Bearer" }),
      refreshToken: async () => ({ access_token: "fake-access", token_type: "Bearer" }),
      revokeToken: async () => undefined,
      ...tokenAuthority,
    },
    diagnostics: (event) => { events.push(event); },
    ...overrides,
  });
  return { events, handle };
}

function formRequest(path: "token" | "revoke", fields: Record<string, string>): Request {
  return new Request(`${issuer}/${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: "public-client", ...fields }),
  });
}

function exchangeRequest(fields: Record<string, string> = {}): Request {
  return formRequest("token", {
    grant_type: "authorization_code",
    redirect_uri: redirectUri,
    code: requestValues.code,
    code_verifier: requestValues.code_verifier,
    ...fields,
  });
}

/** An authority method failing with an error that repeats everything it was given. */
async function failWithRequest(_input: unknown, request: Request): Promise<never> {
  const text = `${privateText} ${await request.text()}`;
  throw Object.assign(new FakeAuthorityError(text), { code: requestValues.code, query: text });
}

function expectNothingPrivate(value: unknown): void {
  const text = JSON.stringify(value);
  for (const secret of [...Object.values(requestValues), privateText, "fakeRequestValue", "FakeAuthorityError:", "hosted-error-correlation"]) {
    expect(text).not.toContain(secret);
  }
}

describe("hosted authorization error correlation", () => {
  it.each<{ name: string; phase: string; authority: Partial<McpFnHostedTokenAuthority>; request: () => Request }>([
    {
      name: "authorization-code exchange",
      phase: "token-exchange",
      authority: { exchangeAuthorizationCode: failWithRequest },
      request: () => exchangeRequest(),
    },
    {
      name: "client authentication",
      phase: "token-exchange",
      authority: { authenticateClient: failWithRequest },
      request: () => exchangeRequest({ client_id: "secret-client", client_secret: requestValues.client_secret }),
    },
    {
      name: "refresh",
      phase: "token-exchange",
      authority: { refreshToken: failWithRequest },
      request: () => formRequest("token", {
        grant_type: "refresh_token",
        refresh_token: requestValues.refresh_token,
      }),
    },
    {
      name: "revocation",
      phase: "token-revocation",
      authority: { revokeToken: failWithRequest },
      request: () => formRequest("revoke", { token: requestValues.token }),
    },
  ])("shares one ID between the client and the sink when $name fails", async ({ phase, authority, request }) => {
    const { events, handle } = setup(authority);
    const response = await handle(request());
    const body = await response.json() as { mcpfn_error_id: string };

    expect(response.status).toBe(500);
    expect(body).toEqual({
      error: "server_error",
      error_description: genericDescription,
      mcpfn_error_id: expect.stringMatching(uuid),
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ phase, outcome: "failed", code: "server_error" });
    expect(events[0].details).toEqual({
      message: genericDescription,
      errorId: body.mcpfn_error_id,
      cause: { name: "FakeAuthorityError" },
    });
    expectNothingPrivate([body, [...response.headers], events]);
  });

  it.each<{ name: string; diagnostics: () => void | Promise<void> }>([
    { name: "throws", diagnostics: () => { throw new Error(privateText); } },
    { name: "rejects", diagnostics: async () => { throw new Error(privateText); } },
  ])("keeps the response intact when the sink $name", async ({ diagnostics }) => {
    const { handle } = setup({ exchangeAuthorizationCode: failWithRequest }, { diagnostics });
    const response = await handle(exchangeRequest());
    expect(response.status).toBe(500);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json();
    expect(body).toEqual({
      error: "server_error",
      error_description: genericDescription,
      mcpfn_error_id: expect.stringMatching(uuid),
    });
    expectNothingPrivate(body);
  });

  it("gives concurrent failures their own IDs and causes", async () => {
    const failures = Array.from({ length: 8 }, (_, index) => {
      const name = `FakeFailure${index}`;
      return { name, type: { [name]: class extends Error {} }[name] };
    });
    let waiting = 0;
    let release!: () => void;
    const allWaiting = new Promise<void>((resolve) => { release = resolve; });
    const { events, handle } = setup({
      exchangeAuthorizationCode: async ({ code }) => {
        waiting += 1;
        if (waiting === failures.length) release();
        await allWaiting;
        throw new failures[Number(code)].type(privateText);
      },
    });

    const ids = await Promise.all(failures.map(async (_, index) => {
      const response = await handle(exchangeRequest({ code: String(index) }));
      return (await response.json() as { mcpfn_error_id: string }).mcpfn_error_id;
    }));

    expect(new Set(ids).size).toBe(failures.length);
    expect(new Map(events.map(({ details }) => [details?.errorId, details?.cause]))).toEqual(
      new Map(failures.map(({ name }, index) => [ids[index], { name }])),
    );
  });

  it.each<{ name: string; error: () => unknown; cause: Record<string, string> }>([
    {
      name: "a runtime code on the error's own cause",
      error: () => new TypeError(privateText, { cause: Object.assign(new Error(privateText), { code: "ECONNREFUSED" }) }),
      cause: { name: "TypeError", errorCode: "ECONNREFUSED" },
    },
    {
      name: "a timeout",
      error: () => new DOMException(privateText, "TimeoutError"),
      cause: { name: "TimeoutError" },
    },
    {
      name: "a name and code that repeat the request",
      error: () => Object.assign(new Error(privateText), { name: requestValues.code, code: requestValues.code }),
      cause: { name: "Error" },
    },
    { name: "a thrown string", error: () => requestValues.code, cause: { name: "UnknownError" } },
    { name: "a thrown undefined", error: () => undefined, cause: { name: "UnknownError" } },
    {
      name: "a getter that throws",
      error: () => Object.defineProperty(new RangeError(privateText), "code", {
        get() { throw new Error(privateText); },
      }),
      cause: { name: "RangeError" },
    },
    {
      name: "a name that changes between reads",
      error: () => {
        const names = ["AbortError"];
        return Object.defineProperty(new Error(privateText), "name", {
          get: () => names.pop() ?? requestValues.code,
        });
      },
      cause: { name: "AbortError" },
    },
    {
      name: "a look-alike constructor",
      error: () => Object.setPrototypeOf(
        new Error(privateText),
        Object.create(Error.prototype, { constructor: { value: { name: "fakeRequestValue" } } }),
      ),
      cause: { name: "Error" },
    },
    {
      name: "a proxied constructor",
      error: () => {
        const target = class extends Error {};
        const prototype = target.prototype;
        const constructor = new Proxy(target, {
          get: (_target, key) => key === "prototype" ? prototype : "fakeRequestValue",
          getOwnPropertyDescriptor: () => ({ configurable: true, value: "fakeRequestValue" }),
        });
        Object.defineProperty(prototype, "constructor", { value: constructor });
        return Object.setPrototypeOf(new Error(privateText), prototype);
      },
      cause: { name: "Error" },
    },
    {
      name: "a computed class name",
      error: () => new (class extends Error { static get name() { return "fakeRequestValue"; } })(privateText),
      cause: { name: "Error" },
    },
    {
      name: "an error from another realm",
      error: () => runInNewContext("Object.assign(new TypeError(text), { code: 'ECONNREFUSED' })", { text: privateText }),
      cause: { name: "TypeError", errorCode: "ECONNREFUSED" },
    },
    {
      name: "a known code whose cause cannot be read",
      error: () => Object.defineProperty(Object.assign(new Error(privateText), { code: "ECONNRESET" }), "cause", {
        get() { throw new Error(privateText); },
      }),
      cause: { name: "Error", errorCode: "ECONNRESET" },
    },
    {
      name: "a proxy whose prototype can be read only once",
      error: () => {
        const prototypes: object[] = [Error.prototype];
        return new Proxy(new Error(privateText), {
          getPrototypeOf() {
            const prototype = prototypes.pop();
            if (!prototype) throw new Error(privateText);
            return prototype;
          },
        });
      },
      cause: { name: "UnknownError" },
    },
  ])("describes $name without its text", async ({ error, cause }) => {
    const { events, handle } = setup({ exchangeAuthorizationCode: async () => { throw error(); } });
    const response = await handle(exchangeRequest());
    expect(response.status).toBe(500);
    expect(events[0].details?.cause).toEqual(cause);
    expectNothingPrivate([await response.json(), events]);
  });

  it("covers a client metadata document that cannot be fetched", async () => {
    const { events, handle } = setup({}, {
      clientMetadataDocuments: {
        enabled: true,
        allow: () => true,
        fetch: async () => {
          throw new TypeError(privateText, { cause: Object.assign(new Error(privateText), { code: "ENOTFOUND" }) });
        },
      },
    });
    const response = await handle(exchangeRequest({ client_id: "https://client.example.com/client.json" }));
    expect(response.status).toBe(500);
    const body = await response.json() as { mcpfn_error_id: string };
    expect(events[0].details).toMatchObject({
      errorId: body.mcpfn_error_id,
      cause: { name: "TypeError", errorCode: "ENOTFOUND" },
    });
    expectNothingPrivate([body, events]);
  });

  it("adds no ID to an error the host reports on purpose", async () => {
    const { events, handle } = setup({
      exchangeAuthorizationCode: async () => {
        throw new McpFnHostedAuthorizationError("invalid_grant", "The code was already used");
      },
    });
    const response = await handle(exchangeRequest());
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "invalid_grant",
      error_description: "The code was already used",
    });
    expect(events[0].details).toEqual({ message: "The code was already used" });
  });

  it("stays a well-formed OAuth error for the MCP SDK client", async () => {
    const { handle } = setup({ exchangeAuthorizationCode: failWithRequest });
    const response = await handle(exchangeRequest());
    expect(response.headers.get("content-type")).toMatch(/^application\/json\b/);
    const body = await response.clone().json() as Record<string, unknown>;
    // RFC 6749 section 5.2: every field is a string of these characters.
    for (const value of Object.values(body)) expect(value).toMatch(/^[\x20\x21\x23-\x5b\x5d-\x7e]+$/);
    const parsed = await parseErrorResponse(response);
    expect(parsed).toBeInstanceOf(ServerError);
    expect(parsed.message).toBe(genericDescription);
  });
});
