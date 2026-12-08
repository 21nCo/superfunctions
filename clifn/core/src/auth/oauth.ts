const requestTimeoutMs = 15_000;

const providerErrors = new Set([
  "access_denied", "authorization_pending", "expired_token", "invalid_client",
  "invalid_grant", "invalid_request", "invalid_scope", "invalid_target", "server_error",
  "slow_down", "temporarily_unavailable", "unauthorized_client", "unsupported_grant_type",
]);

export class CliAuthError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "CliAuthError";
  }
}

export class OAuthRequestError extends CliAuthError {
  constructor(code: string, readonly status?: number, readonly retryAfterMs?: number) {
    super(code, `OAuth request failed (${code}).`);
  }
}

export function requireObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CliAuthError("invalid_response", "Expected an OAuth response object.");
  }
  return value as Record<string, unknown>;
}

export function oauthUrl(value: unknown, allowLoopbackHttp = true): URL {
  if (typeof value === "string" && /^https?:\/\/[^/?#@]+(?:[/?]|$)/iu.test(value) &&
      !/[\s\\\u0000-\u001f\u007f]/u.test(value)) {
    try {
      const url = new URL(value);
      const loopback = url.hostname === "127.0.0.1" || url.hostname === "[::1]";
      if ((url.protocol === "https:" || (allowLoopbackHttp && url.protocol === "http:" && loopback)) &&
          !url.username && !url.password && !value.includes("#")) {
        return url;
      }
    } catch {
      // Report a fixed message in case the value contained credentials.
    }
  }
  throw new CliAuthError("invalid_url", "OAuth URLs must use HTTPS or a literal loopback address.");
}

export interface OAuthClient {
  issuer: string;
  clientId: string;
  /** RFC 8707 resource identifier. Required by AuthFn providers. */
  resource?: string;
}

export interface OAuthEndpoints {
  token: URL;
  revoke: URL;
  authorize?: URL;
  device?: URL;
  responseIssuer: boolean;
}

export async function discover(fetcher: typeof fetch, issuer: string, signal?: AbortSignal): Promise<OAuthEndpoints> {
  const url = oauthUrl(issuer);
  if (issuer.includes("?")) {
    throw new CliAuthError("invalid_issuer", "The OAuth issuer must not contain a query.");
  }
  const path = url.pathname.replace(/\/$/u, "");
  const metadataUrl = new URL(`/.well-known/oauth-authorization-server${path}`, url);
  const data = await readJson(await request(fetcher, metadataUrl, undefined, signal));
  if (data.issuer !== issuer) {
    throw new CliAuthError("issuer_mismatch", "OAuth metadata belongs to a different issuer.");
  }
  const endpoint = (value: unknown) => oauthUrl(value, url.protocol === "http:");
  return {
    token: endpoint(data.token_endpoint),
    revoke: endpoint(data.revocation_endpoint),
    authorize: data.authorization_endpoint === undefined ? undefined : endpoint(data.authorization_endpoint),
    device: data.device_authorization_endpoint === undefined ? undefined : endpoint(data.device_authorization_endpoint),
    responseIssuer: data.authorization_response_iss_parameter_supported === true,
  };
}

function retryAfter(value: string | null): number | undefined {
  if (!value) return;
  const delay = /^\d+$/u.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(delay) && delay >= 0 ? delay : undefined;
}

async function request(fetcher: typeof fetch, url: URL, body?: URLSearchParams, signal?: AbortSignal): Promise<Response> {
  const timeout = AbortSignal.timeout(requestTimeoutMs);
  try {
    return await fetcher(url, {
      method: body ? "POST" : "GET",
      body,
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch {
    if (signal?.aborted) throw new CliAuthError("cancelled", "OAuth request cancelled.");
    throw new OAuthRequestError(timeout.aborted ? "request_timeout" : "network_error");
  }
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const data: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const error = data && typeof data === "object" && "error" in data ? data.error : undefined;
    const code = typeof error === "string" && providerErrors.has(error) ? error : "http_error";
    throw new OAuthRequestError(code, response.status, retryAfter(response.headers.get("retry-after")));
  }
  return requireObject(data);
}

export function postForm(
  fetcher: typeof fetch,
  url: URL,
  body: URLSearchParams,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  return request(fetcher, url, body, signal).then(readJson);
}

export interface OAuthTokens {
  accessToken: string;
  refreshToken?: string;
  refreshAfter: number;
  scopes: string[];
}

const bearerPattern = /^[A-Za-z0-9._~+/\-]+=*$/u;
const scopePattern = /^[\x21\x23-\x5b\x5d-\x7e]+$/u;

export function isBearer(value: unknown): value is string {
  return typeof value === "string" && bearerPattern.test(value);
}

export function isOpaqueCredential(value: unknown): value is string {
  return typeof value === "string" && /^[\x20-\x7e]+$/u.test(value);
}

export function isScopes(value: unknown): value is string[] {
  return Array.isArray(value) && [...value].every((scope) => typeof scope === "string" && scopePattern.test(scope));
}

export function tokenResponse(
  data: Record<string, unknown>,
  scopes: string[],
  requestedAt: number,
  previousRefreshToken?: string,
): OAuthTokens {
  const { access_token, refresh_token, token_type, expires_in, scope } = data;
  const grantedScopes = typeof scope === "string" ? scope.split(" ") : scopes;
  if (!isBearer(access_token) || (refresh_token !== undefined && !isOpaqueCredential(refresh_token)) ||
      typeof token_type !== "string" || token_type.toLowerCase() !== "bearer" ||
      typeof expires_in !== "number" || !Number.isSafeInteger(expires_in) || expires_in <= 0 ||
      expires_in > (Number.MAX_SAFE_INTEGER - requestedAt) / 1000 ||
      (scope !== undefined && typeof scope !== "string") || !isScopes(grantedScopes)) {
    throw new CliAuthError("invalid_response", "The OAuth token response is invalid.");
  }
  const lifetime = expires_in * 1000;
  return {
    accessToken: access_token,
    refreshToken: refresh_token ?? previousRefreshToken,
    refreshAfter: requestedAt + lifetime - Math.min(30_000, lifetime / 10),
    scopes: [...new Set(grantedScopes)],
  };
}

export function clientForm(client: OAuthClient, fields: Record<string, string>): URLSearchParams {
  const params = new URLSearchParams({ client_id: client.clientId, ...fields });
  if (client.resource !== undefined) params.set("resource", client.resource);
  return params;
}

export async function revokeToken(
  fetcher: typeof fetch,
  url: URL,
  clientId: string,
  token: string,
  hint: "refresh_token" | "access_token",
): Promise<void> {
  const response = await request(fetcher, url, new URLSearchParams({
    client_id: clientId, token, token_type_hint: hint,
  }));
  if (!response.ok) await readJson(response);
  else await response.body?.cancel().catch(() => undefined);
}
