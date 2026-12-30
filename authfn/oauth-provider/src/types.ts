import type { AuthFnBundledPluginConfig } from 'authfn/plugin-types';
import type { OAuthDeviceAuthorizationConfig } from './device/types.js';

/** Access tokens live one hour. */
export const OAUTH_ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
/** Refresh tokens live 30 days; every use rotates them to a fresh 30-day token. */
export const OAUTH_REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
/** Authorization codes are single-use and live one minute. */
export const OAUTH_AUTHORIZATION_CODE_TTL_SECONDS = 60;

export type OAuthClientAuthMethod = 'none' | 'client_secret_basic' | 'client_secret_post';

/** A client registered with the authorization server ahead of time. */
export interface OAuthProviderClient {
  /** The `client_id` the client sends. */
  clientId: string;
  /** Shown on the consent page. */
  name: string;
  /**
   * Redirect URIs compared exactly, except that the port of an
   * `http://127.0.0.1` or `http://[::1]` loopback URI may vary (RFC 8252 7.3).
   */
  redirectUris: string[];
  /**
   * A trusted (first-party) client still needs the user's consent once per
   * resource; later authorizations within consented scopes skip the page. An
   * untrusted client shows the consent page on every authorization.
   */
  trusted?: boolean;
  /**
   * Required for `client_secret_basic` and `client_secret_post`. Omit for a
   * public client (`none`), which authenticates only with its `client_id` and
   * PKCE.
   */
  clientSecret?: string;
  /** Defaults to `none` without a secret and `client_secret_basic` with one. */
  tokenEndpointAuthMethod?: OAuthClientAuthMethod;
}

/** A protected resource that tokens can be issued for (RFC 8707). */
export interface OAuthProviderResource {
  /**
   * The resource indicator: an absolute URI without a fragment, compared
   * exactly. Tokens issued for it carry it as their audience.
   */
  resource: string;
  /**
   * Scopes a client may request for this resource, each a registered
   * `<owner>:<action>`, `<owner>:*` or `*` from the AuthFn scope registry.
   * A request without `scope` asks for all of them.
   */
  scopes: string[];
  /**
   * Secret the resource server sends as `Authorization: Bearer <secret>` to
   * the introspection endpoint. Introspection reports only tokens issued for
   * this resource as active. Omit to disable introspection for the resource.
   */
  introspectionSecret?: string;
}

export interface OAuthProviderUser {
  id: string;
  primaryEmail?: string;
}

/** The validated authorization request the consent page posts back. */
export interface OAuthAuthorizationRequestParams {
  response_type: 'code';
  client_id: string;
  redirect_uri: string;
  scope: string;
  state?: string;
  code_challenge: string;
  code_challenge_method: 'S256';
  resource: string;
}

export interface OAuthLoginRequiredInput {
  request: Request;
  /** The URL to return to after sign-in: the authorization request or the device verification page. */
  returnTo: string;
}

export interface OAuthConsentInput {
  request: Request;
  user: OAuthProviderUser;
  client: { clientId: string; name: string; trusted: boolean };
  resource: string;
  scopes: string[];
  /**
   * POST these parameters plus `decision: 'approve' | 'deny'` as JSON to
   * `decisionUrl` with the session cookie and the `x-authfn-csrf` header. The
   * response's `data.redirectTo` is where the browser goes next.
   */
  params: OAuthAuthorizationRequestParams;
  decisionUrl: string;
}

export interface OAuthProviderPluginConfig extends AuthFnBundledPluginConfig {
}

/** Registrations (or metadata document fetches) admitted per window. */
export interface OAuthClientRegistrationRateLimit {
  /** Per client IP, when the IP is known. Defaults to 20. */
  perIp?: number;
  /** Across all callers. Defaults to 200. */
  global?: number;
  /** Fixed window length. Defaults to 3600 (one hour). */
  windowSeconds?: number;
}

/**
 * Redirect URI forms that RFC 7591 dynamic registration accepts beyond its
 * default of `https` and `http://127.0.0.1[:port]`. Each is off unless set,
 * applies only to clients registered at `{basePath}/oauth/register` (never to
 * configured clients or Client ID Metadata Documents), and is read on every
 * authorization: turning a form off stops registered clients from using it.
 * A redirect URI admitted this way matches only byte for byte.
 */
export interface OAuthDynamicRedirectPolicy {
  /**
   * Accept `http://localhost[:port]` followed by a path or query, written
   * exactly so: lowercase, no trailing dot, userinfo or backslash. Its port
   * does not vary at authorization, unlike `http://127.0.0.1`.
   */
  allowLocalhostLoopback?: boolean;
  /**
   * Native app schemes to accept, each a lowercase RFC 3986 scheme name
   * without `:`, such as `com.example.app` or `exampleapp`. Browser, web and
   * other handler schemes (`http`, `https`, `javascript`, `data`, `file`,
   * `blob`, `chrome-extension`, `mailto`, ...) are refused at startup. A
   * redirect URI must then be `<scheme>:/path` or `<scheme>://host[/path]`
   * with a plain host name (no userinfo, port or IP literal), optionally
   * followed by a query.
   */
  allowedNativeSchemes?: string[];
}

/**
 * Redirect URI forms that a Client ID Metadata Document may list beyond the
 * default of `https` and `http://127.0.0.1[:port]`. Off unless set, and read
 * on every authorization and code exchange.
 */
export interface OAuthDocumentRedirectPolicy {
  /**
   * Accept `http://localhost[:port]` followed by a path or query, written
   * exactly so: lowercase, no trailing dot, userinfo or backslash. Such a URI
   * matches on any port at authorization, like a loopback IP (RFC 8252 7.3),
   * and in everything else only byte for byte. A document that lists one is
   * refused as a whole while this is off. Applies to every metadata document
   * client of the server.
   */
  allowLocalhostLoopback?: boolean;
}

/** A dynamically registered public client. */
export interface OAuthRegisteredClient {
  clientId: string;
  name?: string;
  redirectUris: string[];
  createdAt: Date;
}

/** A shared store whose reads see completed writes immediately. */
export interface OAuthRegisteredClientStore {
  /** Creates the client and throws if its ID is already taken. */
  create(client: OAuthRegisteredClient): Promise<void>;
  /**
   * Returns null only when the client is absent, allowing a lookup in the local database.
   * Throw `InvalidRegisteredClientError` for a present but damaged record. The provider
   * treats that client ID as unknown. Other errors indicate a store failure and produce a retryable response.
   */
  find(clientId: string): Promise<OAuthRegisteredClient | null>;
}

/**
 * Self-registration for public clients such as MCP hosts. Every client
 * registered this way is public (`token_endpoint_auth_method: none`), never
 * trusted, and may only use `https` or `http://127.0.0.1[:port]` redirect URIs
 * unless `redirectPolicy` (dynamic registration) or `documentRedirectPolicy`
 * (metadata documents) allows more.
 */
export interface OAuthClientRegistrationConfig {
  /** Accept RFC 7591 dynamic client registration at `{basePath}/oauth/register`. */
  dynamic?: boolean;
  /** Share dynamic registrations across regions. Defaults to the local database. */
  clientStore?: OAuthRegisteredClientStore;
  /**
   * Accept an `https` URL as `client_id` that serves the client's metadata
   * (a Client ID Metadata Document). It is fetched with a 5-second timeout
   * and a 64 KB cap.
   */
  metadataDocuments?: boolean;
  /** Extra redirect URI forms for dynamic registration; none unless set. */
  redirectPolicy?: OAuthDynamicRedirectPolicy;
  /** Extra redirect URI forms for metadata documents; none unless set. */
  documentRedirectPolicy?: OAuthDocumentRedirectPolicy;
  rateLimit?: OAuthClientRegistrationRateLimit;
  /**
   * The caller's IP for the per-IP limit. Defaults to AuthFn's
   * `rateLimit.resolveClientIp`; without either only the global limit applies.
   * Read only an address your ingress sets, never a header callers can send.
   */
  resolveClientIp?: (request: Request) => string | null | undefined | Promise<string | null | undefined>;
  /**
   * Fetches metadata documents; required with `metadataDocuments`. It must
   * not reach private or internal addresses: hosts that are IP literals,
   * `localhost` or single-label names are refused before any fetch, but a
   * public name can still resolve to a private address.
   */
  fetch?: typeof fetch;
}

export interface OAuthProviderPluginRuntimeConfig {
  clients: OAuthProviderClient[];
  /** Client self-registration; off unless configured. */
  registration?: OAuthClientRegistrationConfig;
  /** The device authorization grant (RFC 8628) for CLIs; off unless configured. */
  deviceAuthorization?: OAuthDeviceAuthorizationConfig;
  resources: OAuthProviderResource[];
  /** Renders the sign-in step when the authorization request has no session. */
  loginRequired: (input: OAuthLoginRequiredInput) => Response | Promise<Response>;
  /** Renders the consent page. */
  consent: (input: OAuthConsentInput) => Response | Promise<Response>;
  /** Clock for token, code and consent timestamps; primarily useful for tests. */
  now?: () => Date;
}

export interface OAuthGrantRecord {
  id: string;
  clientId: string;
  userId: string;
  resource: string;
  scopes: string[];
  revokedAt?: Date | null;
  revokedReason?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface OAuthAuthorizationCodeRecord {
  id: string;
  codeHash: string;
  grantId: string;
  clientId: string;
  userId: string;
  resource: string;
  scopes: string[];
  redirectUri: string;
  codeChallenge: string;
  expiresAt: Date;
  consumedAt?: Date | null;
  createdAt: Date;
}

export type OAuthTokenKind = 'access' | 'refresh';

export interface OAuthTokenRecord {
  id: string;
  kind: OAuthTokenKind;
  tokenHash: string;
  grantId: string;
  clientId: string;
  userId: string;
  resource: string;
  scopes: string[];
  expiresAt: Date;
  /** A refresh token is rotated (spent) once it has been exchanged. */
  rotatedAt?: Date | null;
  revokedAt?: Date | null;
  /** The `indexId` of the index that confirmed a rotated refresh token's retirement there. */
  placementRetiredIndexId?: string | null;
  /** The code or refresh token exchanged for this token. */
  sourceId: string;
  /** The claim on `sourceId` that commits this token; valid only once stored there. */
  issuingClaimId: string;
  createdAt: Date;
}

export interface OAuthConsentRecord {
  id: string;
  userId: string;
  clientId: string;
  resource: string;
  scopes: string[];
  /** The disconnect generation of the user, client and resource at this approval. */
  generation: string;
  createdAt: Date;
}

/**
 * An active access token as `verifyOAuthAccessToken` reports it. The
 * introspection endpoint answers with RFC 7662 fields instead.
 */
export interface OAuthAccessTokenInfo {
  tokenId: string;
  grantId: string;
  clientId: string;
  /** The user the token acts for. */
  userId: string;
  /** The resource (audience) the token is bound to. */
  resource: string;
  /** Granted scopes; pass the object to `requireScopes` from `authfn`. */
  scopes: string[];
  issuedAt: Date;
  expiresAt: Date;
}
