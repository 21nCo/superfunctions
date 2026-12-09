const requestTimeoutMs = 15_000;

const providerErrors = new Set([
  "access_denied", "authorization_pending", "expired_token", "invalid_client",
  "invalid_grant", "invalid_request", "invalid_scope", "invalid_target", "server_error",
  "slow_down", "temporarily_unavailable", "unauthorized_client", "unsupported_grant_type", "unsupported_token_type",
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
  const data = await request(fetcher, metadataUrl, readJson, undefined, signal);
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

/** Compose deadlines and caller cancellation on all supported Node 20 versions. */
export function composeAbortSignal(signal: AbortSignal | undefined, deadline: AbortSignal) {
  if (!signal) return { signal: deadline, dispose: () => {} };
  const controller = new AbortController();
  const abort = () => controller.abort(signal.aborted ? signal.reason : deadline.reason);
  const dispose = () => {
    signal.removeEventListener("abort", abort);
    deadline.removeEventListener("abort", abort);
  };
  if (signal.aborted || deadline.aborted) abort();
  else {
    signal.addEventListener("abort", abort, { once: true });
    deadline.addEventListener("abort", abort, { once: true });
  }
  return { signal: controller.signal, dispose };
}

async function request<T>(
  fetcher: typeof fetch,
  url: URL,
  read: (response: Response) => Promise<T>,
  body?: URLSearchParams,
  signal?: AbortSignal,
  keepResponseOnAbort = false,
): Promise<T> {
  const timeout = AbortSignal.timeout(requestTimeoutMs);
  const pending = composeAbortSignal(signal, timeout);
  try {
    pending.signal.throwIfAborted();
    let response: Response;
    try {
      response = await fetcher(url, {
        method: body ? "POST" : "GET", body, redirect: "error", signal: pending.signal,
      });
    } catch {
      throw new OAuthRequestError("network_error");
    }
    const result = await read(response);
    if (!keepResponseOnAbort) pending.signal.throwIfAborted();
    return result;
  } catch (error) {
    if (signal?.aborted) throw new CliAuthError("cancelled", "OAuth request cancelled.");
    if (timeout.aborted) throw new OAuthRequestError("request_timeout");
    throw error;
  } finally {
    pending.dispose();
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
  return request(fetcher, url, readJson, body, signal);
}

export function postTokenForm(
  fetcher: typeof fetch, url: URL, body: URLSearchParams, signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  return request(fetcher, url, readJson, body, signal, true);
}

export interface OAuthCredentials {
  accessToken: string;
  refreshToken?: string;
}

export interface OAuthTokens extends OAuthCredentials {
  refreshAfter: number;
  accessExpiryTick?: number;
  scopes: string[];
}

export interface OAuthTokenExchange {
  data: Record<string, unknown>;
  requestedAt: number;
}

export type HandleTokenExchange<Result> = (send: () => Promise<OAuthTokenExchange>) => Promise<Result>;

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

export function includesCredential(value: string, { accessToken, refreshToken }: Partial<OAuthCredentials>): boolean {
  return (accessToken !== undefined && value.includes(accessToken)) ||
    (refreshToken !== undefined && value.includes(refreshToken));
}

export function monotonicMilliseconds(): number {
  return Number(process.hrtime.bigint() / 1_000_000n);
}

export function recognizableCredentials({ access_token, refresh_token }: Record<string, unknown>, previousRefreshToken?: string): Partial<OAuthCredentials> {
  return {
    accessToken: isBearer(access_token) ? access_token : undefined,
    refreshToken: refresh_token === undefined ? previousRefreshToken : isOpaqueCredential(refresh_token) ? refresh_token : undefined,
  };
}

export function tokenResponse(
  { data, requestedAt }: OAuthTokenExchange,
  scopes: string[],
  { previousRefreshToken }: {
    previousRefreshToken?: string;
  } = {},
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
  const credentials = { accessToken: access_token, refreshToken: refresh_token ?? previousRefreshToken };
  if ((typeof scope === "string" && includesCredential(scope, credentials)) ||
      grantedScopes.some((granted) => includesCredential(granted, credentials))) {
    throw new CliAuthError("invalid_response", "The OAuth token response is invalid.");
  }
  const lifetime = expires_in * 1000;
  return {
    ...credentials,
    refreshAfter: requestedAt + lifetime - Math.min(30_000, lifetime / 10),
    // Measure the deadline from receipt on the host's monotonic clock. Rounding
    // up prevents dropping the bearer before the full issuer lifetime elapses.
    accessExpiryTick: Math.min(monotonicMilliseconds() + lifetime + 1, Number.MAX_SAFE_INTEGER),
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
  await request(fetcher, url, async (response) => {
    if (!response.ok) await readJson(response);
    else await response.body?.cancel().catch(() => undefined);
  }, new URLSearchParams({
    client_id: clientId, token, token_type_hint: hint,
  }));
}
