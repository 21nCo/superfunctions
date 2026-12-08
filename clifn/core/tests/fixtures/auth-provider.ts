import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

export const clientId = "test-cli";
export const resource = "https://api.example.test";
export const userCode = "TEST-CODE";
export const initialAccessToken = "test-access-token-0";
export const initialRefreshToken = "test-refresh-token-0";
const deviceCode = "test-device-grant";
const authorizationCode = "test-authorization-code";

export async function startAuthProvider() {
  const state = {
    polls: [] as number[],
    pollErrors: [] as string[],
    deviceLifetime: 40,
    refreshRequests: 0,
    resourceRequests: 0,
    refreshError: undefined as "expired" | "revoked" | undefined,
    beforeRefreshResponse: undefined as (() => Promise<void>) | undefined,
    loseRefreshResponse: false,
    failRevocation: false,
    accessToken: initialAccessToken,
    refreshToken: initialRefreshToken,
    revocations: [] as string[],
    grantRevoked: false,
    codeExchanges: 0,
  };
  let issuer = "";
  let redirectUri: string | null = null;
  let challenge: string | null = null;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", issuer);
    const json = (data: object, status = 200) => {
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
    };
    const grantError = (error = "invalid_grant", status = 400) => {
      json({ error, error_description: initialRefreshToken }, status);
    };
    const tokens = () => json({
      access_token: state.accessToken, refresh_token: state.refreshToken,
      expires_in: 60, token_type: "Bearer", scope: "memotron:read",
    });
    if (url.pathname === "/.well-known/oauth-authorization-server/tenant") {
      json({
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        device_authorization_endpoint: `${issuer}/device`,
        token_endpoint: `${issuer}/token`,
        revocation_endpoint: `${issuer}/revoke`,
        authorization_response_iss_parameter_supported: true,
      });
      return;
    }
    if (url.pathname === "/tenant/api") {
      state.resourceRequests++;
      const active = !state.grantRevoked && request.headers.authorization === `Bearer ${state.accessToken}`;
      response.writeHead(active ? 204 : 401).end();
      return;
    }
    if (url.pathname === "/tenant/authorize") {
      redirectUri = url.searchParams.get("redirect_uri");
      challenge = url.searchParams.get("code_challenge");
      if (!redirectUri || !challenge || url.searchParams.get("code_challenge_method") !== "S256" ||
          url.searchParams.get("client_id") !== clientId || url.searchParams.get("resource") !== resource) {
        grantError("invalid_request");
        return;
      }
      const redirect = new URL(redirectUri);
      redirect.search = new URLSearchParams({
        code: authorizationCode, iss: issuer, state: url.searchParams.get("state") ?? "",
      }).toString();
      response.writeHead(302, { location: redirect.href }).end();
      return;
    }
    const body: Buffer[] = [];
    for await (const chunk of request) body.push(chunk);
    const form = new URLSearchParams(Buffer.concat(body).toString("utf8"));
    if (request.method !== "POST" || form.get("client_id") !== clientId) {
      grantError("invalid_client");
      return;
    }
    if (url.pathname === "/tenant/revoke") {
      if (state.failRevocation) {
        grantError("temporarily_unavailable", 503);
        return;
      }
      const token = form.get("token") ?? "";
      state.revocations.push(token);
      if (token === state.refreshToken || token === initialRefreshToken) state.grantRevoked = true;
      response.writeHead(200).end();
      return;
    }
    if (form.get("resource") !== resource) {
      grantError("invalid_target");
      return;
    }
    if (url.pathname === "/tenant/device") {
      json({
        device_code: deviceCode, user_code: userCode,
        verification_uri: `${issuer}/verify`, interval: 1, expires_in: state.deviceLifetime,
      });
      return;
    }
    if (url.pathname !== "/tenant/token") {
      response.writeHead(404).end();
      return;
    }
    switch (form.get("grant_type")) {
      case "urn:ietf:params:oauth:grant-type:device_code": {
        state.polls.push(performance.now());
        const error = state.pollErrors.shift();
        if (form.get("device_code") !== deviceCode || error) grantError(error);
        else tokens();
        return;
      }
      case "authorization_code": {
        state.codeExchanges++;
        const verifier = form.get("code_verifier") ?? "";
        if (form.get("code") !== authorizationCode || form.get("redirect_uri") !== redirectUri ||
            createHash("sha256").update(verifier).digest("base64url") !== challenge) {
          grantError();
        } else {
          tokens();
        }
        return;
      }
      case "refresh_token": {
        state.refreshRequests++;
        if (state.grantRevoked || state.refreshError || form.get("refresh_token") !== state.refreshToken) {
          grantError();
          return;
        }
        state.accessToken = `test-access-token-${state.refreshRequests}`;
        state.refreshToken = `test-refresh-token-${state.refreshRequests}`;
        await state.beforeRefreshResponse?.();
        if (state.loseRefreshResponse) response.destroy();
        else tokens();
        return;
      }
      default:
        grantError("unsupported_grant_type");
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture did not start");
  issuer = `http://127.0.0.1:${address.port}/tenant`;

  return {
    issuer,
    state,
    async callbackFor(authorizationUrl: string): Promise<URL> {
      const response = await fetch(authorizationUrl, { redirect: "manual" });
      if (response.status !== 302) throw new Error("Fixture authorization request failed");
      return new URL(response.headers.get("location") ?? "");
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    },
  };
}
