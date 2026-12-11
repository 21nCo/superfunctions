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

interface TestGrant {
  refreshToken?: string;
  revoked: boolean;
}

export async function startAuthProvider() {
  const state = {
    now: () => Date.now(),
    polls: [] as number[],
    pollErrors: [] as string[],
    deviceLifetime: 40,
    refreshRequests: 0,
    resourceRequests: 0,
    refreshError: undefined as "expired" | "server_error" | "temporarily_unavailable" | "unknown" | undefined,
    beforeRefreshResponse: undefined as (() => Promise<void>) | undefined,
    loseRefreshResponse: false,
    failRevocation: false as boolean | string,
    unsupportedRevocationToken: undefined as string | undefined,
    accessRevocationError: undefined as "unsupported_token_type" | "temporarily_unavailable" | undefined,
    accessOnly: false,
    firstAccessToken: initialAccessToken,
    firstRefreshToken: initialRefreshToken,
    reuseLoginRefreshToken: false,
    responseScope: "memotron:read",
    loginResponseOverrides: {} as Record<string, unknown>,
    refreshResponseOverrides: {} as Record<string, unknown>,
    independentRevocation: false,
    /** Revoking an access token also revokes its refresh grant, as RFC 7009 permits. */
    cascadeAccessRevocation: false,
    rotateRefreshToken: true,
    revocationAttempts: [] as string[],
    revocations: [] as string[],
    codeExchanges: 0,
  };
  const accessGrants = new Map<string, { grant: TestGrant; expiresAt: number }>();
  const refreshGrants = new Map<string, TestGrant>();
  let logins = 0;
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
    const tokens = (accessToken: string, grant: TestGrant, includeRefreshToken = true, overrides: Record<string, unknown> = {}) => {
      const lifetime = "expires_in" in overrides ? overrides.expires_in : 60;
      const expiresAt = typeof lifetime === "number" && lifetime > 0 ? state.now() + lifetime * 1000 : Infinity;
      // A reissued bearer gets the new lifetime.
      const reissued = typeof overrides.access_token === "string" && accessGrants.has(overrides.access_token);
      accessGrants.set(reissued ? overrides.access_token as string : accessToken, { grant, expiresAt });
      if (grant.refreshToken) refreshGrants.set(grant.refreshToken, grant);
      json({
        access_token: accessToken, refresh_token: includeRefreshToken ? grant.refreshToken : undefined,
        expires_in: 60, token_type: "Bearer", scope: state.responseScope, ...overrides,
      });
    };
    const newGrant = () => {
      const number = logins++;
      const accessToken = number === 0 ? state.firstAccessToken : `test-login-access-token-${number}`;
      const refreshToken = number === 0 ? state.firstRefreshToken : `test-login-refresh-token-${number}`;
      const reused = state.reuseLoginRefreshToken ? refreshGrants.get(state.firstRefreshToken) : undefined;
      tokens(accessToken, reused ?? { refreshToken: state.accessOnly ? undefined : refreshToken, revoked: false }, true, state.loginResponseOverrides);
    };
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
      const token = request.headers.authorization?.replace(/^Bearer /u, "") ?? "";
      const access = accessGrants.get(token);
      response.writeHead(access && !access.grant.revoked && state.now() < access.expiresAt ? 204 : 401).end();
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
      const token = form.get("token") ?? "";
      state.revocationAttempts.push(token);
      if (state.unsupportedRevocationToken === token) {
        grantError("unsupported_token_type");
        return;
      }
      if (state.accessRevocationError && form.get("token_type_hint") === "access_token") {
        grantError(state.accessRevocationError, state.accessRevocationError === "unsupported_token_type" ? 400 : 503);
        return;
      }
      if (state.failRevocation === true || state.failRevocation === token) {
        grantError("temporarily_unavailable", 503);
        return;
      }
      state.revocations.push(token);
      const grant = refreshGrants.get(token);
      if (grant && state.independentRevocation) refreshGrants.delete(token);
      else if (grant) grant.revoked = true;
      else {
        if (state.cascadeAccessRevocation) {
          const access = accessGrants.get(token);
          if (access) access.grant.revoked = true;
        }
        accessGrants.delete(token);
      }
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
        else newGrant();
        return;
      }
      case "authorization_code": {
        state.codeExchanges++;
        const verifier = form.get("code_verifier") ?? "";
        if (form.get("code") !== authorizationCode || form.get("redirect_uri") !== redirectUri ||
            createHash("sha256").update(verifier).digest("base64url") !== challenge) {
          grantError();
        } else {
          newGrant();
        }
        return;
      }
      case "refresh_token": {
        state.refreshRequests++;
        const refreshToken = form.get("refresh_token") ?? "";
        const grant = refreshGrants.get(refreshToken);
        if (!grant || grant.revoked || state.refreshError === "expired" || refreshToken !== grant.refreshToken) {
          grantError();
          return;
        }
        if (state.refreshError) {
          grantError(state.refreshError, state.refreshError === "server_error" ? 500 : 503);
          return;
        }
        if (state.rotateRefreshToken) {
          if (state.independentRevocation) refreshGrants.delete(refreshToken);
          grant.refreshToken = `test-refresh-token-${state.refreshRequests}`;
        }
        await state.beforeRefreshResponse?.();
        if (state.loseRefreshResponse) response.destroy();
        else tokens(`test-access-token-${state.refreshRequests}`, grant, state.rotateRefreshToken, state.refreshResponseOverrides);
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
    hasActiveRefreshToken(refreshToken: string) {
      const grant = refreshGrants.get(refreshToken);
      return grant !== undefined && !grant.revoked && grant.refreshToken === refreshToken;
    },
    revokeGrant(accessToken: string) {
      const access = accessGrants.get(accessToken);
      if (!access) throw new Error("Fixture grant does not exist");
      access.grant.revoked = true;
    },
    async tokenStatus(accessToken: string) {
      const response = await fetch(`${issuer}/api`, { headers: { Authorization: `Bearer ${accessToken}` } });
      return response.status;
    },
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
