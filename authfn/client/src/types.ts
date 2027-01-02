import type { AuthFnTransportAuthOptions } from './transport-auth.js';
import type { HttpTransportAuthProvider } from '@superfunctions/http';

export type AuthFnActorType = 'user' | 'api-key';
export type AuthFnSocialProviderId = 'google' | 'apple' | 'github';
export type AuthFnOtpPurpose = 'verify-email' | 'sign-in' | 'sign-up' | 'reset-password';
export type AuthFnAuthMethod =
  | 'password'
  | 'email-otp'
  | 'oauth-google'
  | 'oauth-apple'
  | 'oauth-github'
  | 'api-key'
  | 'two-factor';

export interface AuthFnSession {
  id: string;
  type: 'session' | 'api-key';
  subject: {
    actorId: string;
    actorType: AuthFnActorType;
    tenantId?: string;
    regionId?: string;
    email?: string;
    attributes?: Record<string, unknown>;
  };
  actorType: AuthFnActorType;
  actorId: string;
  tenantId?: string;
  regionId?: string;
  resourceIds: string[];
  methods: AuthFnAuthMethod[];
  /**
   * Scopes the session grants, as `requireScopes` checks them on the server.
   * The client only receives user sessions (`getSession` returns `null` for
   * an API-key credential), and authfn 0.6.0+ servers send them with
   * `['*']`. Servers before authfn 0.6.0 omit it.
   */
  scopes?: string[];
  primaryEmail?: string;
  expiresAt?: Date | string;
  metadata?: Record<string, unknown>;
}

export interface AuthFnSuccessEnvelope<TData = Record<string, unknown>> {
  ok: true;
  data: TData;
  requestId: string;
}

export interface AuthFnErrorEnvelope {
  ok: false;
  error: {
    code: string;
    message: string;
    retryable: boolean;
    details?: Record<string, unknown>;
  };
  requestId: string;
}

export interface AuthFnSessionEnvelope extends AuthFnSuccessEnvelope<{
  session: AuthFnSession | null;
  token?: string;
}> {}

export interface AuthFnListSessionsEnvelope extends AuthFnSuccessEnvelope<{
  sessions: AuthFnSession[];
  currentSessionId?: string;
}> {}

export interface AuthFnAccountOAuthAccount {
  id: string;
  provider: AuthFnSocialProviderId;
  email?: string;
  profile?: Record<string, unknown>;
  createdAt: Date | string;
  updatedAt: Date | string;
}

export interface AuthFnAccountDetails {
  user: {
    id: string;
    primaryEmail?: string;
    emailVerifiedAt?: Date | string | null;
    metadata?: Record<string, unknown>;
    createdAt: Date | string;
    updatedAt: Date | string;
  };
  hasPassword: boolean;
  twoFactorEnabled: boolean;
  oauthAccounts: AuthFnAccountOAuthAccount[];
  methods: {
    password: boolean;
    emailOtp: boolean;
    oauth: AuthFnSocialProviderId[];
    twoFactor: boolean;
  };
  regionId?: string;
}

export interface AuthFnAccountDetailsEnvelope extends AuthFnSuccessEnvelope<AuthFnAccountDetails> {}

export interface AuthFnDeleteAccountEnvelope extends AuthFnSuccessEnvelope<{
  deleted: true;
  userId: string;
  primaryEmail?: string;
  counts: Record<string, number>;
}> {}

export interface AuthFnOtpEnvelope extends AuthFnSuccessEnvelope<{
  challengeId?: string;
  sent: boolean;
}> {}

export interface AuthFnVerifyOtpEnvelope extends AuthFnSuccessEnvelope<{
  verified: true;
}> {}

export interface AuthFnApiKeyRecord {
  id: string;
  userId?: string | null;
  name?: string | null;
  externalIdentity?: string | null;
  role?: 'customer' | 'root';
  /** What a root key covers; null for a customer key. */
  rootScope?: { type: 'tenant'; userId: string | null; externalIdentity: string } | { type: 'installation' } | null;
  /** Leading characters of the secret, for telling keys apart; null on older keys. */
  displayPrefix?: string | null;
  enabled?: boolean;
  status?: 'active' | 'disabled' | 'expired' | 'revoked';
  /** The key this one replaces, after a rotation. */
  replacesKeyId?: string | null;
  /** The key that replaces this one, after a rotation. */
  replacedByKeyId?: string | null;
  scopes?: string[] | null;
  metadata?: Record<string, unknown> | null;
  expiresAt?: Date | string | null;
  revokedAt?: Date | string | null;
  lastUsedAt?: Date | string | null;
  createdAt?: Date | string;
  updatedAt?: Date | string;
}

export interface AuthFnRegionLookupResult {
  identifier: string;
  /** Sent only by servers that predate region lookups without user ids. */
  userId?: string;
  regionId: string;
  authority: string;
  domain?: string;
  continueLocally: boolean;
  /**
   * True when the identifier belongs to an account owned by another region
   * than the one answering. On a server with a configured region, an account
   * it serves gets the same answer as an unknown identifier, so this is not
   * set for one (the Python SDK also sets it for an account of its own region
   * stored under another authority, which it cannot sign in).
   */
  ownedElsewhere?: boolean;
  redirectTo?: string;
}

export type AuthFnEmailAuthFlow = 'sign-up' | 'sign-in' | 'password-reset';

export interface AuthFnRegionalEmailAuthPreparation {
  identifier: string;
  flow: AuthFnEmailAuthFlow;
  selectedRegionId: string;
  regionId: string;
  authority?: string;
  domain?: string;
  userId?: string;
  existingAccount: boolean;
  continueLocally: boolean;
  redirectTo?: string;
}

export interface AuthFnEnvironment {
  issuer: string;
  baseUrl: string;
  regionId: string | null;
  cookie: {
    prefix: string;
    domain: string | null;
    secure: boolean;
    sameSite: 'strict' | 'lax' | 'none';
    path: string;
    sessionCookieName: string;
    csrfCookieName: string;
  };
  oauth: Record<string, {
    clientId: string | null;
    hasClientSecret: boolean;
    hasClientSecretResolver: boolean;
    allowlistedRedirectUris: string[];
    allowlistedReturnTo: string[];
    scopes: string[];
  }>;
}

interface AuthFnAbortableRequestOptions {
  /** Prevents dispatch if aborted before sending. A request already sent may still apply. */
  signal?: AbortSignal;
}

export interface AuthFnClient {
  createTransportAuth(input?: AuthFnTransportAuthOptions): HttpTransportAuthProvider;
  /**
   * `signal` aborts the request; an aborted request, while its bearer token
   * resolves or before or after the response headers arrived, settles as a
   * retryable `AUTHFN_NETWORK_ERROR` without waiting further. With
   * `sessionReuse`, aborting while waiting for a shared check leaves it running
   * for its existing callers. Later calls skip it while it is still pending.
   * Without a signal, a caller waits as long as its check takes.
   * `fresh: true` sends a new request, and `invalidateSession()` makes the next
   * call start a new check.
   */
  getSession(input?: { signal?: AbortSignal; fresh?: boolean }): Promise<AuthFnSessionEnvelope | AuthFnErrorEnvelope>;
  getAccountDetails(): Promise<AuthFnAccountDetailsEnvelope | AuthFnErrorEnvelope>;
  deleteAccount(): Promise<AuthFnDeleteAccountEnvelope | AuthFnErrorEnvelope>;
  signUpWithPassword(input: {
    email: string;
    password: string;
    profile?: Record<string, unknown>;
    sessionMode?: 'cookie' | 'bearer' | 'hybrid';
  }): Promise<AuthFnSessionEnvelope | AuthFnErrorEnvelope>;
  signInWithPassword(input: {
    email: string;
    password: string;
    sessionMode?: 'cookie' | 'bearer' | 'hybrid';
  }): Promise<AuthFnSessionEnvelope | AuthFnErrorEnvelope>;
  signOut(input?: { allSessions?: boolean }): Promise<AuthFnSuccessEnvelope<{ revoked: boolean; allSessions: boolean; }> | AuthFnErrorEnvelope>;
  listSessions(): Promise<AuthFnListSessionsEnvelope | AuthFnErrorEnvelope>;
  revokeSession(input: { sessionId: string }): Promise<AuthFnSuccessEnvelope<{ revoked: boolean; sessionId: string; }> | AuthFnErrorEnvelope>;
  sendOtp(input: {
    purpose: AuthFnOtpPurpose;
    email: string;
    metadata?: Record<string, unknown>;
  }): Promise<AuthFnOtpEnvelope | AuthFnErrorEnvelope>;
  startPasswordReset(input: {
    email: string;
  }, options?: AuthFnAbortableRequestOptions): Promise<AuthFnOtpEnvelope | AuthFnErrorEnvelope>;
  verifyOtp(input: {
    purpose: AuthFnOtpPurpose;
    email: string;
    code: string;
    profile?: Record<string, unknown>;
    sessionMode?: 'cookie' | 'bearer' | 'hybrid';
    /**
     * For `verify-email`: set it when the signed-in holder verifies their own
     * address. The server then refuses the request, leaving the code unused,
     * unless it comes from the account's own live session, so an expired
     * session cannot turn it into a mailbox claim that removes the
     * account's earlier setup.
     */
    requireAccountHolder?: boolean;
  }): Promise<AuthFnSessionEnvelope | AuthFnVerifyOtpEnvelope | AuthFnErrorEnvelope>;
  /** For the built-in client, the signal prevents dispatch. Once sent, the request runs to settlement. */
  completePasswordReset(input: {
    email: string;
    code: string;
    newPassword: string;
  }, options?: AuthFnAbortableRequestOptions): Promise<AuthFnSuccessEnvelope<{ passwordUpdated: true; }> | AuthFnErrorEnvelope>;
  /**
   * Changes the password of the signed-in account. The account's other
   * sessions end; this one stays.
   *
   * No text of the server's error is passed on, since it could repeat a
   * password: tell errors apart by `code`, for example
   * `AUTHFN_INVALID_CREDENTIALS` (the current password is wrong),
   * `AUTHFN_SESSION_EXPIRED`, `AUTHFN_VALIDATION_ERROR` (the new password was
   * refused; `details` can hold `field`, `minLength`, `maxBytes` and
   * `exposureCount`) or `AUTHFN_NOT_IMPLEMENTED` (not available on the
   * server's database). It carries no web address: `AUTHFN_REGION_MISMATCH`
   * names the region at most. After an `AUTHFN_NETWORK_ERROR`, or with
   * `details.passwordMayHaveChanged`, the new password may already be active.
   * For the built-in client, the signal prevents dispatch. Once sent, the
   * request runs to settlement.
   */
  changePassword?(input: {
    currentPassword: string;
    newPassword: string;
  }, options?: AuthFnAbortableRequestOptions): Promise<AuthFnSuccessEnvelope<{ passwordUpdated: true; }> | AuthFnErrorEnvelope>;
  startSocialSignIn(input: {
    provider: AuthFnSocialProviderId;
    returnTo?: string;
    callbackMode?: 'redirect' | 'json';
    handoffMode?: 'none' | 'session-token';
    /** Base64url SHA-256 of a verifier the client keeps; the callback then returns a one-time code. */
    handoffChallenge?: string;
  }): Promise<AuthFnSuccessEnvelope<{
    provider: AuthFnSocialProviderId;
    redirectTo: string;
    stateId: string;
    expiresAt: string;
  }> | AuthFnErrorEnvelope>;
  disconnectSocialAccount(input: {
    provider: AuthFnSocialProviderId;
  }): Promise<AuthFnSuccessEnvelope<{
    disconnected: boolean;
    provider: AuthFnSocialProviderId;
  }> | AuthFnErrorEnvelope>;
  /** Exchanges a one-time social sign-in handoff code and its verifier for a bearer session. */
  exchangeSocialHandoff?(input: {
    code: string;
    verifier: string;
  }): Promise<AuthFnSuccessEnvelope<{
    session: AuthFnSession;
    handoff: {
      type: 'session-token';
      token: string;
      sessionId: string;
      regionId: string | null;
      expiresAt: string | null;
    };
  }> | AuthFnErrorEnvelope>;
  startNativeHandoff(): Promise<AuthFnSuccessEnvelope<{
    code: string;
    regionId: string;
    expiresAt: string;
  }> | AuthFnErrorEnvelope>;
  startWebHandoff(input?: {
    returnTo?: string;
    /**
     * Base64url SHA-256 of a verifier the app keeps; the app must then load
     * the consume URL with the verifier in the `x-authfn-handoff-verifier` header.
     */
    verifierChallenge?: string;
  }): Promise<AuthFnSuccessEnvelope<{
    consumeUrl: string;
    code: string;
    expiresAt: string;
  }> | AuthFnErrorEnvelope>;
  createApiKey(input: {
    name?: string;
    scopes?: string[];
    metadata?: Record<string, unknown>;
    expiresAt?: string;
  }): Promise<AuthFnSuccessEnvelope<{
    keyId: string;
    secret: string;
    secretReturnedOnce: true;
  }> | AuthFnErrorEnvelope>;
  /** One page of the user's keys, oldest first: at most 100, also when `limit` is higher. */
  listApiKeys(input?: {
    limit?: number;
    /** The previous page's `nextCursor`. */
    cursor?: string;
  }): Promise<AuthFnSuccessEnvelope<{
    keys: AuthFnApiKeyRecord[];
    /** Null on the last page; absent on servers that return every key at once. */
    nextCursor?: string | null;
  }> | AuthFnErrorEnvelope>;
  revokeApiKey(input: {
    keyId: string;
  }): Promise<AuthFnSuccessEnvelope<{
    revoked: boolean;
    keyId: string;
  }> | AuthFnErrorEnvelope>;
  enableTwoFactor(): Promise<AuthFnSuccessEnvelope<{
    enrollmentId: string;
    secret: string;
    otpauthUri: string;
    recoveryCodes: string[];
  }> | AuthFnErrorEnvelope>;
  confirmTwoFactor(input: { code: string }): Promise<AuthFnSuccessEnvelope | AuthFnErrorEnvelope>;
  completeTwoFactorChallenge(input: {
    challengeId: string;
    code: string;
  }): Promise<AuthFnSuccessEnvelope<{
    twoFactorSatisfied: true;
    session: AuthFnSession;
  }> | AuthFnErrorEnvelope>;
  disableTwoFactor(input: {
    code: string;
  }): Promise<AuthFnSuccessEnvelope<{
    disabled: true;
  }> | AuthFnErrorEnvelope>;
  lookupRegion(input: {
    identifier: string;
  }, options?: AuthFnAbortableRequestOptions): Promise<AuthFnSuccessEnvelope<AuthFnRegionLookupResult> | AuthFnErrorEnvelope>;
  getEnvironment(): Promise<AuthFnSuccessEnvelope<AuthFnEnvironment> | AuthFnErrorEnvelope>;
}

export interface AuthFnCachedRegion {
  identifier: string;
  regionId: string;
  authority: string;
  domain?: string;
  cachedAt: number;
  expiresAt: number;
}

export interface AuthFnRegionStorage {
  get(identifier: string): Promise<AuthFnCachedRegion | null>;
  set(identifier: string, value: AuthFnCachedRegion): Promise<void>;
  delete(identifier: string): Promise<void>;
}

export interface AuthFnRegionalClientOptions {
  defaultRegionId: string;
  resolveBaseUrl(regionId: string): string;
  storage?: AuthFnRegionStorage;
  cacheTtlMs?: number;
  onRegionChanged?(event: {
    identifier: string;
    fromRegionId?: string;
    toRegionId: string;
    authority: string;
  }): void;
  clientOptions?: Omit<AuthFnClientOptions, 'baseUrl'>;
}

/** The built-in clients always provide the social handoff exchange. */
export interface AuthFnSocialHandoffClient {
  exchangeSocialHandoff: NonNullable<AuthFnClient['exchangeSocialHandoff']>;
}

/** The built-in clients always provide the signed-in password change. */
export interface AuthFnPasswordChangeClient {
  changePassword: NonNullable<AuthFnClient['changePassword']>;
}

/**
 * The built-in clients always provide `invalidateSession`. With `sessionReuse`
 * it drops the kept answer and detaches the check in flight, so later
 * `getSession` calls ask the server again. Without the option it does nothing.
 */
export interface AuthFnSessionReuseClient {
  invalidateSession(): void;
}

export interface AuthFnRegionalClient extends AuthFnClient {
  prepareEmailAuth(input: {
    email: string;
    flow: AuthFnEmailAuthFlow;
    preferredRegionId?: string;
  }): Promise<AuthFnSuccessEnvelope<AuthFnRegionalEmailAuthPreparation> | AuthFnErrorEnvelope>;
  resolveRegion(input: { identifier: string; forceRefresh?: boolean }): Promise<AuthFnCachedRegion | null>;
  clearRegion(input: { identifier: string }): Promise<void>;
  getCurrentRegionId(): string;
  setCurrentRegionId(regionId: string): void;
}

export interface AuthFnClientRequestMetric {
  method: string;
  path: string;
  url: string;
  status?: number;
  ok: boolean;
  durationMs: number;
  requestId?: string;
  serverTiming?: string;
  dbDurationMs?: string;
  dbCallCount?: string;
  cacheDurationMs?: string;
  cacheCallCount?: string;
  lookupDurationMs?: string;
  lookupCallCount?: string;
  workerColo?: string;
  accountRegion?: string;
  error?: {
    name?: string;
    message: string;
  };
}

export interface AuthFnSessionReuseOptions {
  /**
   * How long, in milliseconds from the start of its request, a signed-in
   * `getSession` answer is used again. A finite number of 0 or more; with 0
   * only checks in flight are shared.
   */
  maxAgeMs: number;
}

export interface AuthFnClientOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  bearerToken?: string | (() => string | undefined | null | Promise<string | undefined | null>);
  cookieAccessor?: () => string | undefined;
  cookiePrefix?: string;
  credentials?: RequestCredentials;
  /**
   * Lets `getSession` calls share one request and use a recent signed-in
   * answer again. Off by default.
   */
  sessionReuse?: AuthFnSessionReuseOptions;
  onRequestMetric?(metric: AuthFnClientRequestMetric): void;
}

export type {
  AuthFnTransportAuthOptions
} from './transport-auth.js';
export type { AuthFnBearerTokenProvider } from './transport-auth-internal.js';
