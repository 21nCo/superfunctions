import type { AuthProvider, AuthSession } from '@superfunctions/auth';
import type { DeliveryProvider, DeliveryResult, EmailDeliveryRequest } from '@superfunctions/delivery';
import type { Adapter, RuntimeStores, TableSchema } from '@superfunctions/db';
import type { Route, Router } from '@superfunctions/http';
import type { ObservationEvent, ObservabilityInput, SuperfunctionObservability } from '@superfunctions/observability';
import type { ApiKeyAdmission } from './core/api-keys.js';
import type { ApiKeyDecisionEvent } from './core/api-key-decision-events.js';
import type { ApiKeyRateLimitConfig } from './core/api-key-rate-limits.js';
import type { AuthFnErrorCode } from './core/errors.js';
import type { AuthFnScopeRegistry } from './core/scopes.js';
import type { AuthFnCredentialPlacementSource } from './core/credential-placement-lifecycle.js';
export {
  AuthFnAdminAmbiguousUserError,
  AuthFnAdminConfigError,
  AuthFnAdminUnauthorizedError,
  AuthFnApiKeyRevokedError,
  AuthFnConfigError,
  AuthFnConflictError,
  AuthFnCsrfInvalidError,
  AuthFnDeliveryFailedError,
  AuthFnEmailNotVerifiedError,
  AuthFnError,
  AuthFnInsufficientScopeError,
  AuthFnInternalError,
  AuthFnInvalidCredentialsError,
  AuthFnNotFoundError,
  AuthFnNotImplementedError,
  AuthFnOAuthCallbackInvalidError,
  AuthFnOAuthProviderUnsupportedError,
  AuthFnOAuthStateInvalidError,
  AuthFnOAuthStateReplayedError,
  AuthFnOtpExpiredError,
  AuthFnOtpInvalidError,
  AuthFnOtpReplayedError,
  AuthFnPlacementDirectoryUnavailableError,
  AuthFnPlacementMovingError,
  AuthFnPluginAbortedError,
  AuthFnRateLimitedError,
  AuthFnReauthenticationRequiredError,
  AuthFnRedirectUriDisallowedError,
  AuthFnRegionMismatchError,
  AuthFnRegionNotFoundError,
  AuthFnPlacementContextInvalidError,
  AuthFnRoutingAssertionInvalidError,
  AuthFnRoutingCellUnavailableError,
  AuthFnSessionExpiredError,
  AuthFnSessionRevokedError,
  AuthFnTwoFactorEnrollmentForbiddenError,
  AuthFnTwoFactorInvalidCodeError,
  AuthFnTwoFactorRequiredError,
  AuthFnUnauthenticatedError,
  AuthFnValidationError
} from './core/errors.js';

export interface AuthFnSchemaDefinition {
  version: number;
  schemas: TableSchema[];
}

export type AuthFnActorType = 'user' | 'api-key';
export type AuthFnAuthMethod =
  | 'password'
  | 'email-otp'
  | 'oauth-google'
  | 'oauth-apple'
  | 'oauth-github'
  | 'api-key'
  | 'two-factor';

export type AuthFnOtpPurpose = 'verify-email' | 'sign-in' | 'sign-up' | 'reset-password';
export type AuthFnSocialProviderId = 'google' | 'apple' | 'github';

/**
 * The credential that authenticated a non-interactive session. An API key owned
 * by a user acts as that user (`actorType: 'user'`, `actorId` = owner), so hosts
 * that must tell a key apart from an interactive sign-in check `type` or
 * `credential` rather than `actorType`.
 */
export interface AuthFnSessionCredential {
  type: 'api-key';
  /** The API key ID; never the secret. */
  id: string;
}

/**
 * Fields every AuthFn session carries. `AuthFnSession` narrows on `type` to
 * one of its two variants.
 */
interface AuthFnSessionBase extends AuthSession {
  id: string;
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
  methods: AuthFnAuthMethod[];
  /**
   * Scopes this session grants, checked with `requireScopes`. Cookie and
   * bearer user sessions carry `['*']`; API-key sessions carry the key's
   * stored scopes that the host registry can grant (`[]` when none).
   */
  scopes: string[];
  primaryEmail?: string;
  expiresAt?: Date;
  metadata?: Record<string, unknown>;
}

/** An interactive session: a cookie or bearer session token for a user. */
export interface AuthFnUserSession extends AuthFnSessionBase {
  type: 'session';
  /** Never set: only an API-key session carries a credential. */
  credential?: undefined;
}

/**
 * A session authenticated by an API key. A user-owned key acts as its owner
 * (`actorType: 'user'`, `actorId` = owner); an unowned service key keeps
 * `actorType: 'api-key'` with the key ID as `actorId`.
 */
export interface AuthFnApiKeySession extends AuthFnSessionBase {
  type: 'api-key';
  /** The API key that authenticated the request. */
  credential: AuthFnSessionCredential;
}

/**
 * The session AuthFn authenticates. Checking `session.type === 'api-key'`
 * narrows `credential` to a required `AuthFnSessionCredential`, and
 * `session.type === 'session'` narrows it to `undefined`.
 */
export type AuthFnSession = AuthFnUserSession | AuthFnApiKeySession;

export interface AuthFnUserRecord {
  id: string;
  primaryEmail?: string;
  emailVerifiedAt?: Date | null;
  metadata?: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

export interface AuthFnSessionRecord {
  id: string;
  userId: string;
  tokenHash: string;
  csrfHash?: string;
  methods: AuthFnAuthMethod[];
  metadata?: Record<string, unknown>;
  expiresAt: Date;
  revokedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
  lastAuthenticatedAt?: Date | null;
}

export interface AuthFnApiKeyRecord {
  id: string;
  userId?: string | null;
  /**
   * The customer, organization or tenant the key was issued for, as the host
   * names it. Scoped to `userId`: the same value under two owners is two
   * identities. Several keys may share one.
   */
  externalIdentity?: string | null;
  secretHash: string;
  /** Leading characters of the secret, for display only; never a credential. */
  displayPrefix?: string | null;
  /** A key without a stored value (created before schema v5) is enabled. */
  enabled?: boolean | null;
  /** The key's own request limit; it counts only together with `rateLimitWindowSeconds`. */
  rateLimit?: number | null;
  rateLimitWindowSeconds?: number | null;
  name?: string;
  scopes?: string[];
  metadata?: Record<string, unknown>;
  expiresAt?: Date | null;
  revokedAt?: Date | null;
  lastUsedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface AuthFnTwoFactorEnrollmentRecord {
  id: string;
  userId: string;
  secretEncrypted: string;
  lastUsedCounter?: number | null;
  /**
   * TOTP checks counted against the failed-attempt limit. Only ever increases:
   * every `maxFailedAttempts`-th check locks TOTP, and an accepted code moves
   * it to the end of the current run.
   */
  failedAttemptCount?: number | null;
  /** While in the future, TOTP codes are refused; recovery codes still work. */
  lockedUntil?: Date | null;
  confirmedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface AuthFnTwoFactorRecoveryCodeRecord {
  id: string;
  enrollmentId: string;
  codeHash: string;
  usedAt?: Date | null;
  createdAt: Date;
}

export interface AuthFnTwoFactorChallengeRecord {
  id: string;
  userId: string;
  primaryMethod: Exclude<AuthFnAuthMethod, 'two-factor' | 'api-key'>;
  expiresAt: Date;
  consumedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type AuthFnPasswordHashCost = 'current' | 'legacy';

export interface AuthFnPasswordCredentialRecord {
  id: string;
  userId: string;
  passwordHash: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface AuthFnRegionProfileRecord {
  id: string;
  userId: string;
  regionId: string;
  authority: string;
  domain?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface AuthFnNativeHandoffCodeRecord {
  id: string;
  codeHash: string;
  sourceSessionId: string;
  target: string;
  regionId: string;
  userId: string;
  expiresAt: Date;
  consumedAt?: Date | null;
  createdAt: Date;
  metadata?: Record<string, unknown>;
}

export interface AuthFnOtpChallengeRecord {
  id: string;
  purpose: AuthFnOtpPurpose;
  email: string;
  codeHash: string;
  attemptCount: number;
  deliveryMetadata?: Record<string, unknown>;
  expiresAt: Date;
  consumedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface AuthFnAccountDeletionResult {
  deleted: true;
  userId: string;
  primaryEmail?: string;
  delegated: boolean;
  counts: Record<string, number>;
}

export interface AuthFnAccountDeletionFailure {
  userId: string;
  primaryEmail?: string;
  sessionId?: string;
  delegated: boolean;
  error: unknown;
}

export interface AuthFnOtpChallengeLifecycleEvent {
  type: 'authfn.otp.sent' | 'authfn.otp.verified';
  challengeId: string;
  purpose: AuthFnOtpPurpose;
  email: string;
  outcome: 'sent' | 'verified';
  requestId?: string;
  metadata?: Record<string, unknown>;
}

export type AuthFnEventType =
  | 'authfn.user.created'
  | 'authfn.account_linked'
  | 'authfn.account_linking.conflict'
  | 'authfn.account.deleted'
  | 'authfn.password.signup.rollback_failed'
  | 'authfn.password.hash_invalid'
  | 'authfn.password.hash_upgrade_failed'
  | 'authfn.session.issued'
  | 'authfn.session.revoked'
  | 'authfn.otp.sent'
  | 'authfn.otp.verified'
  | 'authfn.otp.signup.rollback_failed'
  | 'authfn.oauth.started'
  | 'authfn.oauth.completed'
  | 'authfn.oauth.failed'
  | 'authfn.oauth.token_exchange'
  | 'authfn.api_key.created'
  | 'authfn.api_key.updated'
  | 'authfn.api_key.disabled'
  | 'authfn.api_key.enabled'
  | 'authfn.api_key.rotated'
  | 'authfn.api_key.revoked'
  | 'authfn.api_key.verified'
  | 'authfn.api_key.last_used_failed'
  | 'authfn.api_key.rate_limit_updated'
  | 'authfn.2fa.enabled'
  | 'authfn.2fa.challenged'
  | 'authfn.region.lookup'
  | 'authfn.region.lookup.conflict'
  | 'authfn.routing.placement_lookup'
  | 'authfn.routing.placement_claimed'
  | 'authfn.routing.forwarded'
  | 'authfn.routing.mismatch'
  | 'authfn.routing.retry'
  | 'authfn.routing.assertion_rejected'
  | 'authfn.routing.directory_unavailable'
  | 'authfn.routing.cell_unavailable'
  | 'authfn.routing.backend_unavailable'
  | 'authfn.routing.outcome_failed'
  | 'authfn.placement_context.issued'
  | 'authfn.placement_context.rejected'
  | 'authfn.placement_context.verified'
  | 'authfn.placement_context.verification_failed'
  | 'authfn.handoff.started'
  | 'authfn.handoff.exchanged'
  | 'authfn.handoff.failed'
  | 'authfn.rate_limited'
  | 'authfn.request.failed'
  | 'authfn.plugin.failed';

export type AuthFnEvent = ObservationEvent<'authfn', AuthFnEventType> & {
  requestId: string;
  actorId?: string;
  sessionId?: string;
  userId?: string;
  regionId?: string;
  provider?: AuthFnSocialProviderId;
  pluginName?: string;
  hookName?: keyof AuthFnHooks | string;
  outcome?: string;
  metadata?: Record<string, unknown>;
};

export type AuthFnEventInput = Omit<AuthFnEvent, 'domain'> & {
  domain?: 'authfn';
};

export interface AuthFnDeliveryRequest extends EmailDeliveryRequest {
  channel: 'email';
  kind: 'authfn.otp';
  challengeId: string;
  purpose: AuthFnOtpPurpose;
  email: string;
  code: string;
}

export interface AuthFnDeliveryResult extends DeliveryResult {
}

export type AuthFnDeliveryMessage = Partial<
  Pick<
    EmailDeliveryRequest,
    'subject' | 'html' | 'text' | 'cc' | 'bcc' | 'attachments' | 'tags' | 'metadata'
  >
>;

export type AuthFnDeliveryMessageResolver = (
  input: AuthFnDeliveryRequest
) => Promise<AuthFnDeliveryMessage | undefined> | AuthFnDeliveryMessage | undefined;

export type AuthFnDeliveryProvider = DeliveryProvider<
  AuthFnDeliveryRequest,
  AuthFnDeliveryResult,
  AuthFnOtpChallengeLifecycleEvent
>;

export interface AuthFnSocialProfile {
  providerAccountId: string;
  email?: string;
  emailVerified?: boolean;
  name?: string;
  profile?: Record<string, unknown>;
}

export interface AuthFnPasswordCompromiseCheckInput {
  password: string;
  email?: string;
  purpose: 'sign-up' | 'reset-password' | 'update-password';
  request?: Request;
  environment?: AuthFnEnvironment;
}

export type AuthFnPasswordCompromiseCheckResult =
  | boolean
  | {
      compromised: boolean;
      count?: number;
    };

export type AuthFnPasswordCompromiseChecker = (
  input: AuthFnPasswordCompromiseCheckInput
) => Promise<AuthFnPasswordCompromiseCheckResult> | AuthFnPasswordCompromiseCheckResult;

export interface AuthFnAccountLinkingConfig {
  /**
   * Link an OAuth identity to an existing AuthFn user when both sides prove the
   * same verified email address. Provider-level linkByVerifiedEmail overrides
   * this global policy.
   */
  oauthByVerifiedEmail?: boolean | {
    providers?: AuthFnSocialProviderId[];
    requireExistingEmailVerified?: boolean;
    requireProviderEmailVerified?: boolean;
  };
  /**
   * Treat OTP sign-up for an already registered email as sign-in/linking.
   * The OTP itself proves control of the email address.
   */
  otpSignUpExistingUser?: boolean;
  /**
   * Allow an already authenticated user to add a password credential for their
   * own email through the password sign-up endpoint when no password exists.
   */
  passwordForAuthenticatedUser?: boolean | {
    requireExistingEmailVerified?: boolean;
  };
}

export interface AuthFnSuccessEnvelope<TData = Record<string, unknown>> {
  ok: true;
  data: TData;
  requestId: string;
}

export interface AuthFnErrorEnvelope {
  ok: false;
  error: {
    code: AuthFnErrorCode;
    message: string;
    retryable: boolean;
    details?: Record<string, unknown>;
  };
  requestId: string;
}

export interface AuthFnCookieConfig {
  prefix?: string;
  domain?: string | ((input: { request: Request; regionId?: string }) => string | undefined);
  secure?: boolean | ((request: Request) => boolean);
  sameSite?: 'lax' | 'strict' | 'none';
  path?: string;
  sessionMaxAgeSeconds?: number;
  csrfMaxAgeSeconds?: number;
}

export interface AuthFnEnvironment {
  issuer: string;
  baseUrl: string;
  regionId?: string;
  cookie?: Partial<AuthFnCookieConfig>;
  oauth?: Record<string, unknown>;
}

export interface AuthFnRegionLookup {
  userId?: string;
  regionId: string;
  authority: string;
  domain?: string;
}

export interface AuthFnRegionLookupResult extends AuthFnRegionLookup {
  identifier: string;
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

export interface AuthFnEnvironmentResolver {
  resolve(request: Request): Promise<AuthFnEnvironment> | AuthFnEnvironment;
}

export interface AuthFnHookContext {
  config?: AuthFnRuntimeConfig;
  request?: Request;
  environment?: AuthFnEnvironment;
  pluginName?: string;
  session?: AuthFnSession;
  actorId?: string;
  /** Mutable state scoped to one hook-driven operation. */
  operationState?: Map<symbol, unknown>;
}

export interface AuthFnHooks {
  beforeUserCreate(
    ctx: AuthFnHookContext,
    input: Record<string, unknown>
  ): Promise<Record<string, unknown> | void> | Record<string, unknown> | void;
  afterUserCreate(
    ctx: AuthFnHookContext,
    user: Record<string, unknown>
  ): Promise<void> | void;
  beforeSessionIssue(
    ctx: AuthFnHookContext,
    input: Record<string, unknown>
  ): Promise<Record<string, unknown> | void> | Record<string, unknown> | void;
  afterSessionIssue(
    ctx: AuthFnHookContext,
    session: AuthFnSession
  ): Promise<void> | void;
  beforeChallengeSend(
    ctx: AuthFnHookContext,
    input: Record<string, unknown>
  ): Promise<Record<string, unknown> | void> | Record<string, unknown> | void;
  afterChallengeSend(
    ctx: AuthFnHookContext,
    result: Record<string, unknown>
  ): Promise<void> | void;
  beforeOAuthStart(
    ctx: AuthFnHookContext,
    input: Record<string, unknown>
  ): Promise<Record<string, unknown> | void> | Record<string, unknown> | void;
  afterOAuthCallback(
    ctx: AuthFnHookContext,
    result: Record<string, unknown>
  ): Promise<void> | void;
  beforeAccountDelete(
    ctx: AuthFnHookContext,
    input: Record<string, unknown>
  ): Promise<Record<string, unknown> | void> | Record<string, unknown> | void;
  afterAccountDelete(
    ctx: AuthFnHookContext,
    result: AuthFnAccountDeletionResult
  ): Promise<void> | void;
  afterAccountDeleteFailure(
    ctx: AuthFnHookContext,
    failure: AuthFnAccountDeletionFailure
  ): Promise<void> | void;
}

export type AuthFnHookFailurePolicy = 'observe' | 'fail';

export interface AuthFnPluginRuntimeContext {
  config: AuthFnRuntimeConfig;
  namespace: string;
  basePath: string;
  hooks: Partial<AuthFnHooks>;
  environment?: AuthFnEnvironmentResolver;
}

export interface AuthFnPlugin<
  TName extends string = string,
  TRuntimeConfig extends object = never,
  TRuntimeRequired extends boolean = false
> {
  name: TName;
  readonly __runtimeConfig?: TRuntimeConfig;
  readonly __runtimeRequired?: TRuntimeRequired;
  schema?: (config: AuthFnConfig) => AuthFnSchemaDefinition['schemas'];
  routes?: (ctx: AuthFnPluginRuntimeContext) => Route[];
  hooks?: Partial<AuthFnHooks>;
  hookFailurePolicy?: Partial<Record<keyof AuthFnHooks, AuthFnHookFailurePolicy>>;
  validateConfig?: (config: AuthFnRuntimeConfig) => void;
  /** The bearer credentials this plugin stores, read by `backfillAuthFnCredentialPlacements`. */
  credentialPlacementSource?: (config: AuthFnRuntimeConfig) => AuthFnCredentialPlacementSource;
  /**
   * Deletes up to `input.limit` of this plugin's expired records that were
   * created before `input.createdBefore`, for `pruneExpiredAuthRecords`.
   */
  pruneExpired?: (
    ctx: AuthFnPluginRuntimeContext,
    input: AuthFnPruneExpiredInput
  ) => Promise<AuthFnPruneExpiredResult>;
}

export type AuthFnAnyPlugin = AuthFnPlugin<string, object, boolean>;

export type AuthFnPluginList = readonly AuthFnAnyPlugin[];

type AuthFnPluginRuntimeEntry<TPlugin> =
  TPlugin extends AuthFnPlugin<infer TName, infer TRuntimeConfig, infer TRuntimeRequired>
    ? [TRuntimeConfig] extends [never]
      ? {}
      : TRuntimeRequired extends true
      ? { [TKey in TName]: TRuntimeConfig }
      : { [TKey in TName]?: TRuntimeConfig }
    : {};

type UnionToIntersection<TUnion> = (
  TUnion extends unknown ? (input: TUnion) => void : never
) extends (input: infer TIntersection) => void
  ? TIntersection
  : never;

type Simplify<TValue> = {
  [TKey in keyof TValue]: TValue[TKey];
} & {};

export type AuthFnPluginRuntimeConfigFor<TPlugins extends AuthFnPluginList> = Simplify<
  UnionToIntersection<AuthFnPluginRuntimeEntry<TPlugins[number]>>
>;

type RequiredRuntimeKeys<TPlugins extends AuthFnPluginList> = {
  [TKey in keyof AuthFnPluginRuntimeConfigFor<TPlugins>]-?: undefined extends AuthFnPluginRuntimeConfigFor<TPlugins>[TKey]
    ? never
    : TKey;
}[keyof AuthFnPluginRuntimeConfigFor<TPlugins>];

type AuthFnNoPluginRuntimeConfigInput = {
  /**
   * Runtime configuration for AuthFn plugins declared on the app.
   * Apps with no runtime-configurable plugins must omit this property.
   */
  pluginRuntime?: never;
};

type AuthFnOptionalPluginRuntimeConfigInput<TPlugins extends AuthFnPluginList> = {
  /**
   * Runtime configuration for AuthFn plugins declared on the app.
   * Keys are plugin names and values are the runtime dependencies or policy overrides each plugin consumes.
   */
  pluginRuntime?: AuthFnPluginRuntimeConfigFor<TPlugins>;
};

type AuthFnRequiredPluginRuntimeConfigInput<TPlugins extends AuthFnPluginList> = {
  /**
   * Runtime configuration for AuthFn plugins declared on the app.
   * Required plugin entries must be provided before the server can handle requests.
   */
  pluginRuntime: AuthFnPluginRuntimeConfigFor<TPlugins>;
};

type AuthFnPluginRuntimeConfigInput<TPlugins extends AuthFnPluginList> =
  keyof AuthFnPluginRuntimeConfigFor<TPlugins> extends never
    ? AuthFnNoPluginRuntimeConfigInput
    : RequiredRuntimeKeys<TPlugins> extends never
      ? AuthFnOptionalPluginRuntimeConfigInput<TPlugins>
      : AuthFnRequiredPluginRuntimeConfigInput<TPlugins>;

export interface AuthFnConfig<TPlugins extends AuthFnPluginList = AuthFnPluginList> {
  namespace?: string;
  basePath?: string;
  cookie?: AuthFnCookieConfig;
  accountLinking?: AuthFnAccountLinkingConfig;
  plugins: TPlugins;
  openApi?: boolean | { title: string; version: string };
  /**
   * Scope registry: each owner maps to its actions, so `{ memotron: ['read', 'write'] }`
   * registers `memotron:read` and `memotron:write`. API-key creation rejects any
   * scope outside it other than `*` and `<owner>:*` for a registered owner.
   * Omit to allow only `*`.
   */
  scopes?: AuthFnScopeRegistry;
  /**
   * Lets a repeated `verifyApiKey` call for one key and root scope ask for the
   * key and its owner at once and write nothing. All checks of a key, requests
   * made with it included, mark it as used at most about once every 60
   * seconds, and a failure to mark it does not fail the check. `lastUsedAt` and `updatedAt`
   * can then be up to 60 seconds behind. Every call reads the stored key, so a
   * revocation applies to the next call. With read replicas or a query cache,
   * such as Hyperdrive's default one, a revocation can arrive late while this
   * is on: leave it off there. Off by default.
   */
  apiKeyVerificationCache?: boolean;
}

export type AuthFnRateLimitMode = 'strict' | 'best-effort' | 'local';

export interface AuthFnRateLimitCategory {
  ipLimit: number;
  identifierLimit?: number;
  windowSeconds: number;
}

export interface AuthFnRateLimitConfig {
  /** Enables request rate limiting for AuthFn HTTP routes. */
  enabled: boolean;
  /**
   * Resolves the client IP from trusted platform or proxy context.
   * Forwarding headers are ignored unless this explicit trust boundary reads them.
   */
  resolveClientIp?: (request: Request) => string | undefined | Promise<string | undefined>;
  /**
   * Storage consistency used for counters.
   * Use strict with an atomic store, best-effort with a shared cache, or local for process-local protection.
   */
  mode?: AuthFnRateLimitMode;
  /**
   * Per-category limits for password, OTP, OAuth, handoff, two-factor, region lookup, and account routes.
   * The two-factor identifier limit counts attempts per sign-in challenge.
   */
  policies?: Partial<Record<
    | 'password'
    | 'otp-send'
    | 'otp-verify'
    | 'password-reset'
    | 'social-start'
    | 'handoff'
    | 'two-factor'
    | 'region-lookup'
    | 'account',
    AuthFnRateLimitCategory
  >>;
}

export interface AuthFnServerConfig {
  /** Database adapter used to persist AuthFn users, sessions, credentials, OAuth accounts, OTPs, and plugin tables. */
  database: Adapter;
  /** Runtime stores used for caching, atomic coordination, rate limiting, and plugin-specific shared state. */
  stores?: RuntimeStores;
  /** Rate-limit policy for AuthFn routes; omit to disable rate limiting. */
  rateLimit?: AuthFnRateLimitConfig;
  /**
   * Admits or refuses each request with a key that `verifyApiKey` found allowed,
   * such as by a per-key rate limit or a quota. It runs on every such check,
   * also with `apiKeyVerificationCache`, and before the key is marked as used.
   * The check fails when it throws or its answer is still pending after 3 seconds.
   */
  apiKeyAdmission?: ApiKeyAdmission;
  /**
   * Bounds and defaults of the request limit that a key's owner, or the holder
   * of a root key, can set per key. AuthFn stores and resolves the limits;
   * they are enforced by the `apiKeyAdmission` step that
   * `createApiKeyRateLimitAdmission` of `authfn/core/api-key-limit-admission`
   * makes. Without it, a key has no limit and none can be set.
   */
  apiKeyRateLimit?: ApiKeyRateLimitConfig;
  /**
   * Gets one event for each answer of `verifyApiKey` with this config, so also
   * of `POST /auth/api-keys/verify`, in the shape of LogFn's key-decision
   * event. A gateway's key check takes its own in its config. It is called last, is not awaited, and its failure is
   * ignored, so it cannot change the answer; what it does before it returns
   * still runs inside the check.
   */
  onApiKeyDecision?: (event: ApiKeyDecisionEvent) => unknown;
  /** Resolves request-specific authority, base URL, region, cookie, and OAuth environment values. */
  environment?: AuthFnEnvironmentResolver;
  /** Lifecycle hooks for overriding or observing core AuthFn user, session, account, and plugin behavior. */
  hooks?: Partial<AuthFnHooks>;
  /** Runtime dependencies and options for AuthFn plugins when the app is used without typed plugin inference. */
  pluginRuntime?: AuthFnPluginRuntimeConfigMap;
  /** Observability sink for AuthFn request, session, OAuth, OTP, 2FA, rate-limit, and plugin events. */
  observability?: ObservabilityInput<AuthFnEvent>;
}

export type AuthFnTypedServerConfig<TPlugins extends AuthFnPluginList> = Omit<AuthFnServerConfig, 'pluginRuntime'>
  & AuthFnPluginRuntimeConfigInput<TPlugins>;

export interface AuthFnRuntimeConfig extends Omit<AuthFnConfig<AuthFnPluginList>, 'plugins'>, Omit<AuthFnServerConfig, 'observability'> {
  plugins: AuthFnAnyPlugin[];
  observability?: SuperfunctionObservability<AuthFnEvent>;
}

export type AuthFnPluginRuntimeConfigMap = Record<string, unknown>;

/** Input of `server.pruneExpiredAuthRecords`. */
export interface AuthFnPruneExpiredAuthRecordsInput {
  /**
   * Retention cutoff: only records created strictly before this time are
   * deleted, and only once they have also expired.
   */
  createdBefore: Date;
  /** Time used for the expiry check; defaults to the current time and is never later than it. */
  now?: Date;
  /** Most records deleted per kind of record in one call, 1 to 1000; defaults to 100. */
  limit?: number;
}

/** Normalized input handed to a plugin's `pruneExpired`. */
export interface AuthFnPruneExpiredInput {
  createdBefore: Date;
  now: Date;
  limit: number;
}

export interface AuthFnPruneExpiredResult {
  /**
   * Records the adapter confirmed deleted by this call. Zero can also mean the
   * adapter did not report a count.
   */
  deleted: number;
  /** True when more eligible records were found than `limit`; call again. */
  hasMore: boolean;
}

export interface AuthFnPruneExpiredAuthRecordsResult {
  /**
   * Records the adapter confirmed deleted across all kinds. Zero can also mean
   * the adapter did not report a count.
   */
  deleted: number;
  /** True when any kind may have more eligible records. */
  hasMore: boolean;
  sessions: AuthFnPruneExpiredResult;
  /** One entry per enabled plugin that stores expiring records, keyed by plugin name. */
  plugins: Partial<Record<string, AuthFnPruneExpiredResult>>;
}

export interface AuthFnServer {
  router: Router;
  provider: AuthProvider<AuthFnSession>;
  /**
   * Authenticates an unsafe request and enforces AuthFn's CSRF contract when
   * cookie credentials are present. Bearer/API-key requests do not require
   * CSRF, and an invalid cookie can never downgrade to another credential.
   */
  authorizeMutation(request: Request): Promise<AuthFnSession>;
  /** Revoke one AuthFn session through the instance's resolved schema/config. */
  revokeSession(sessionId: string, options?: { userId?: string }): Promise<void>;
  /** Resolve the active runtime/cookie policy through the instance schema. */
  cookieNamesForRequest(request: Request): Promise<{
    sessionCookieName: string;
    csrfCookieName: string;
  }>;
  /**
   * Deletes one bounded batch of expired browser sessions and expired records
   * of enabled plugins (Email OTP challenges), for an app-run cleanup job.
   * See `AuthFnPruneExpiredAuthRecordsInput` for the retention contract.
   */
  pruneExpiredAuthRecords(
    input: AuthFnPruneExpiredAuthRecordsInput
  ): Promise<AuthFnPruneExpiredAuthRecordsResult>;
  getSchema(): AuthFnSchemaDefinition;
  openApi?(): Record<string, unknown>;
}

/**
 * Side-effect-free AuthFn app object that can expose schema or create runtime auth.
 */
export interface AuthFnApp<TPlugins extends AuthFnPluginList = AuthFnPluginList> {
  readonly config: AuthFnConfig<TPlugins>;
  getSchema(): AuthFnSchemaDefinition;
  /**
   * Creates an AuthFn server runtime from the side-effect-free app declaration.
   * The server config supplies persistence, stores, environment resolution, hooks, observability, and plugin runtime dependencies.
   */
  createServer(server: AuthFnTypedServerConfig<TPlugins>): AuthFnServer;
}
