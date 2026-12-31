import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { ConditionalKVStoreAdapter } from '@superfunctions/db';
import type { Middleware } from '@superfunctions/http';
import type {
  AuthFnIdentityPlacement,
  AuthFnIdentityPlacementDirectoryAdapter,
  AuthFnIdentityPlacementState,
  AuthFnMultiRegionRegionConfig,
  AuthFnRoutingCellConfig,
  AuthFnRoutingKeyring,
  AuthFnRoutingReplayStore,
  MultiRegionPluginRuntimeConfig
} from '../plugin-types.js';
import type { AuthFnEventInput, AuthFnRuntimeConfig, AuthFnSession } from '../types.js';
import {
  AuthFnConfigError,
  AuthFnError,
  AuthFnPlacementDirectoryUnavailableError,
  AuthFnPlacementMovingError,
  AuthFnRegionMismatchError,
  AuthFnRegionNotFoundError,
  AuthFnRoutingAssertionInvalidError,
  AuthFnRoutingCellUnavailableError,
  AuthFnUnauthenticatedError,
  AuthFnValidationError,
  toAuthFnError
} from './errors.js';
import { jsonError, resolveRequestId } from '../http/envelopes.js';
import {
  AUTHFN_BODY_READ_TIMEOUT_MS,
  AUTHFN_MAX_BODY_BYTES,
  assertAuthRequestBodyLimit,
  getOAuthBodyPolicy,
  readAuthRequestBody
} from '../http/body-limit.js';
import {
  matchOAuthCredentialEndpoint,
  readOAuthCredential,
  type OAuthCredentialEndpoint
} from './credential-placement.js';
import { emitAuthEvent, eventRequestId } from './observability.js';
import { createProtectedRouteHandler, type AuthFnGatewayProtectedRoutesOptions } from './gateway-protected-routes.js';

const ASSERTION_HEADER = 'x-authfn-routing-assertion';
const MISMATCH_HEADER = 'x-authfn-routing-mismatch';
/** Marks a cell's pre-execution "placement not active" rejection; stripped by the gateway. */
const INACTIVE_HEADER = 'x-authfn-routing-inactive';
const INTERNAL_HEADER_PREFIX = 'x-authfn-routing-';
/**
 * Reserved for the caller identity, key ID and scopes the gateway derives from a verified
 * request, for example `x-authfn-caller-key-id`. A client can never supply these fields.
 */
const CALLER_HEADER_PREFIX = 'x-authfn-caller-';
const CALLER_IDENTITY_HEADER = `${CALLER_HEADER_PREFIX}identity`;
const CALLER_KEY_ID_HEADER = `${CALLER_HEADER_PREFIX}key-id`;
const CALLER_SCOPES_HEADER = `${CALLER_HEADER_PREFIX}scopes`;
/** RFC 6749 section 3.3 `scope-token`: it has no space, so a scope can never read as two. */
const SCOPE_TOKEN_PATTERN = /^[\x21\x23-\x5B\x5D-\x7E]+$/;
const REFUSED_CREDENTIAL_CODES: ReadonlySet<string> = new Set([
  'AUTHFN_API_KEY_REVOKED',
  'AUTHFN_SESSION_EXPIRED',
  'AUTHFN_SESSION_REVOKED',
  'AUTHFN_UNAUTHENTICATED'
]);
const GATEWAY_OWNED_REQUEST_HEADER_PREFIXES = [INTERNAL_HEADER_PREFIX, CALLER_HEADER_PREFIX];
const PLACEMENT_KEY_PREFIX = 'authfn:placement:';
/** The gateway buffers routed bodies to sign their digest, so resource limits stay bounded. */
const MAX_RESOURCE_BODY_BYTES = 64 * 1024 * 1024;
const MAX_RESOURCE_LABEL_LENGTH = 64;
/**
 * Domain label of the keyed request binding. It derives the binding key from a routing key
 * and prefixes every binding message, so a binding can never be read as a signed payload.
 */
const KEYED_REQUEST_BINDING_LABEL = 'authfn-routing-request-binding-v2';
const KEYED_REQUEST_BINDING_VERSION = 2;
/** Requests the cell middleware verified, while their handler runs, and when it did. */
const verifiedRoutingAssertions = new WeakMap<Request, {
  assertion: RoutingAssertion;
  checkedAt: Date;
  claimedAt: Date;
}>();

export type AuthFnRouteScope = 'global' | 'identity';

export interface AuthFnRouteClassification {
  scope: AuthFnRouteScope;
  family:
    | 'discovery'
    | 'region-lookup'
    | 'otp'
    | 'session'
    | 'api-key'
    | 'oauth'
    | 'handoff'
    | 'account'
    | 'auth'
    | 'resource';
  /** Host resource label (for example `mcp`), present only for the `resource` family. */
  resource?: string;
}

export interface AuthFnGatewayIdentity {
  /** Stable, non-secret key such as a normalized email hash or user ID. */
  identityKey: string;
  preferredRegionId?: string;
  /** True only for a route explicitly allowed to create first-use placement. */
  allowInitialPlacement?: boolean;
  /**
   * The caller, only when the resolver verified the request's credential. The gateway sends it
   * as `x-authfn-caller-*` headers to the regions `callerIdentity` trusts. Omit it when nothing was verified: the request
   * is routed without those headers. Null means verification failed: the request is refused.
   */
  verifiedCaller?: AuthFnGatewayVerifiedCaller | null;
}

/**
 * A verified credential's caller. A placement lookup, such as
 * `createAuthFnBearerIdentityResolver`, verifies nothing and must not be turned into one.
 */
export interface AuthFnGatewayVerifiedCaller {
  /**
   * The routing key derived from the verified session, not from the request or a placement
   * index. The request is refused when it differs from the key the request is routed by.
   */
  identityKey: string;
  /** The verified session, such as the result of `authenticateApiKey`. */
  session: Pick<AuthFnSession, 'actorId' | 'credential' | 'scopes'>;
}

/** A routing identity with the caller headers fixed when the gateway accepted it. */
interface RoutedGatewayIdentity extends AuthFnGatewayIdentity {
  callerHeaders: CallerHeaders;
}

type CallerHeaders = readonly (readonly [name: string, value: string])[];

export interface AuthFnGatewayCell<TTarget> {
  regionId: string;
  audience: string;
  /**
   * Adapter-owned destination; never serialized into placement or public responses. The gateway
   * cannot copy it, so do not change a target after `resolveCell` returns it: the request would
   * reach a backend other than the one whose region was checked.
   */
  target: TTarget;
}

/** Which regions' backends receive the verified caller. */
export interface AuthFnGatewayCallerIdentityOptions {
  /**
   * Every region the gateway routes to, such as the `regions` given to
   * `authFnMultiRegionEnvironment`. A trusted region missing from this list is refused at
   * startup, so a misspelled name cannot go unnoticed. Listing a region here does not trust it,
   * and a region may be listed more than once, as for several product domains.
   */
  regions: readonly Pick<AuthFnMultiRegionRegionConfig, 'regionId'>[];
  /**
   * The regions whose backends receive the `x-authfn-caller-*` headers. It covers everything
   * `dispatch` can reach in the region. An empty list forwards the caller nowhere.
   */
  trustedRegionIds: readonly string[];
}

export interface AuthFnCanonicalGatewayOptions<TTarget> {
  publicAuthority: string;
  /** Public AuthFn route prefix. Defaults to `/auth`. */
  basePath?: string;
  placementDirectory: AuthFnIdentityPlacementDirectoryAdapter;
  keyring: AuthFnRoutingKeyring;
  resolveIdentity(
    request: Request,
    classification: AuthFnRouteClassification
  ): Promise<AuthFnGatewayIdentity | null> | AuthFnGatewayIdentity | null;
  selectInitialRegion(input: {
    identity: AuthFnGatewayIdentity;
    request: Request;
  }): Promise<string> | string;
  resolveCell(regionId: string): Promise<AuthFnGatewayCell<TTarget> | null> | AuthFnGatewayCell<TTarget> | null;
  /**
   * Sends the request to a cell. Every `x-authfn-routing-*` and `x-authfn-caller-*` header the
   * client sent has been removed, so a header with either prefix is one the gateway set. No
   * other client header is removed, including a host's own identity header, so a backend must
   * not trust one. `x-request-id` is replaced when it is missing or invalid.
   *
   * When the resolver returned a `verifiedCaller` and `callerIdentity.trustedRegionIds` names
   * the cell's region, the request carries:
   * - `x-authfn-caller-identity`: the session's `actorId`, percent-encoded (`encodeURIComponent`);
   * - `x-authfn-caller-key-id`: the API key ID, percent-encoded; absent without an API key;
   * - `x-authfn-caller-scopes`: the granted scopes separated by spaces; absent when there are none.
   *
   * The routing assertion carries a digest of these headers. A backend that can be reached
   * without passing through the gateway reads them with `createAuthFnVerifiedCallerReader`,
   * which refuses headers the gateway did not send with this request.
   *
   * A dispatch built on `fetch` must pass `redirect: 'manual'`: a followed redirect sends the
   * request's headers, the caller headers included, to wherever the backend points.
   */
  dispatch(target: TTarget, request: Request): Promise<Response>;
  /**
   * Names the regions whose backends may trust the verified caller. Without it, no backend
   * receives an `x-authfn-caller-*` header, whatever the resolver returns.
   */
  callerIdentity?: AuthFnGatewayCallerIdentityOptions;
  /**
   * Global discovery/lookup routes terminate at the gateway and never reveal placement. The
   * request has the same client headers removed as one passed to `dispatch`.
   */
  handleGlobal?: (
    request: Request,
    classification: AuthFnRouteClassification
  ) => Promise<Response> | Response;
  /**
   * Host resource routes (for example MCP or REST APIs) routed by a bearer
   * credential. These options apply only to requests they classify; AuthFn
   * routes keep their defaults.
   */
  resourceRoutes?: AuthFnGatewayResourceRoutes;
  /**
   * Host routes the gateway sends to a backend at a configured URL, only when `admit` admits the
   * request. They need no identity placement and carry no routing assertion or caller headers.
   * AuthFn's own routes come first, then these, then `resourceRoutes`.
   */
  protectedRoutes?: AuthFnGatewayProtectedRoutesOptions;
  /** OAuth provider operations served by the regional cells, for ingress error formatting. */
  oauthBodyErrorOperations?: readonly ('oauthRegister' | 'oauthDeviceAuthorization')[];
  /**
   * Answers OAuth token and revocation requests that have no region in the OAuth format instead
   * of the AuthFn envelope. Use it with `createAuthFnOAuthRequestIdentityResolver`; any grant but
   * `authorization_code` and `refresh_token` gets `unsupported_grant_type`. Defaults to false.
   */
  oauthCredentialErrors?: boolean;
  assertionTtlSeconds?: number;
  /**
   * How the routing assertion binds the forwarded method, path, query, and body.
   * - `'keyed'` (default): a keyed MAC, so the assertion carries no path, query, or body digest.
   * - `'legacy'`: the earlier clear path and query plus an unkeyed body digest. Only for a
   *   mixed-version deployment whose cells cannot yet verify the keyed binding; it exposes a
   *   digest of password-bearing bodies to anything that sees the assertion header.
   */
  requestBinding?: AuthFnRoutingRequestBinding;
  placementCacheTtlMs?: number;
  /** Maximum identities retained by the in-process placement cache. */
  placementCacheMaxEntries?: number;
  /** Allowed clock difference when verifying signed cell mismatch responses. */
  clockSkewSeconds?: number;
  now?: () => Date;
  onEvent?: (event: AuthFnEventInput) => Promise<void> | void;
}

export interface AuthFnGatewayResourceRoutes {
  /**
   * Returns a non-secret resource label for a host resource route, or null
   * for any other request. Requests under the AuthFn base path and AuthFn
   * global routes (such as `GET /environment`, `GET /.well-known/*` and
   * `POST /regions/lookup`) are never offered, so AuthFn route
   * classification and the cell's routing checks cannot be bypassed.
   */
  classify(request: Request): string | null | undefined;
  /**
   * Resolves the routing identity for a resource request, such as
   * `createAuthFnBearerIdentityResolver`. It receives the request line and
   * headers without the body, and runs before the body is read. A resource
   * request never creates identity placement, whatever this returns.
   */
  resolveIdentity(
    request: Request,
    classification: AuthFnRouteClassification
  ): Promise<AuthFnGatewayIdentity | null> | AuthFnGatewayIdentity | null;
  /**
   * The host's 401 challenge, returned alike for a missing, malformed,
   * unknown, expired or retired credential and for an identity without an
   * active placement.
   */
  challenge(request: Request): Promise<Response> | Response;
  /** Body-size limit for resource routes. Defaults to the AuthFn limit (64 KiB). */
  maxBodyBytes?: number;
  /** Formats every other gateway error on resource routes. Defaults to the AuthFn JSON envelope. */
  formatError?(request: Request, error: AuthFnError): Promise<Response> | Response;
}

export interface AuthFnCanonicalGateway {
  handle(request: Request): Promise<Response>;
  invalidate(identityKey: string): void;
}

export type AuthFnRoutingRequestBinding = 'keyed' | 'legacy';

interface RoutingAssertionBase {
  kind: 'request';
  keyId: string;
  identityKey: string;
  regionId: string;
  epoch: number;
  requestId: string;
  method: string;
  audience: string;
  issuedAt: number;
  expiresAt: number;
  nonce: string;
  /**
   * Digest of the `x-authfn-caller-*` headers the gateway sent with the request. Absent when it
   * sent none. A cell from an earlier release ignores it.
   */
  callerSha256?: string;
}

/** Binds the request with a keyed MAC; carries no path, query, or body digest. */
interface KeyedRoutingAssertion extends RoutingAssertionBase {
  bindingVersion: typeof KEYED_REQUEST_BINDING_VERSION;
  requestMac: string;
}

/** The earlier binding: the clear path and query plus an unkeyed body digest. */
interface LegacyRoutingAssertion extends RoutingAssertionBase {
  path: string;
  bodySha256: string;
}

type RoutingAssertion = KeyedRoutingAssertion | LegacyRoutingAssertion;

interface RoutingMismatchAssertion {
  kind: 'mismatch';
  keyId: string;
  identityKey: string;
  requestId: string;
  receivedRegionId: string;
  receivedEpoch: number;
  expectedRegionId: string;
  expectedEpoch: number;
  executionStarted: false;
  issuedAt: number;
  expiresAt: number;
  nonce: string;
}

type SignedRoutingPayload = RoutingAssertion | RoutingMismatchAssertion;

type PlacementCacheMode = 'use' | 'active' | 'bypass';
type BoundedRead<T> = { settled: true; value: T } | { settled: false; reason: 'aborted' | 'deadline' };

class PlacementIdentityMismatchError extends AuthFnPlacementDirectoryUnavailableError {}

interface ResourceFailure {
  /** The request reached a cell, which may have executed it. */
  dispatched?: boolean;
  /** When the settling directory read gives up (epoch milliseconds). */
  deadline?: number;
}

/** The error behind a cell's marked pre-execution refusal of a verified request. */
function cellRefusalError(marker: string): AuthFnError {
  if (marker === 'absent') return new AuthFnRegionNotFoundError('Identity placement is not active');
  if (marker === 'moving') return new AuthFnPlacementMovingError(undefined, { executionStarted: false });
  if (marker === 'identity-mismatch') return new PlacementIdentityMismatchError();
  if (marker === 'unavailable') return new AuthFnPlacementDirectoryUnavailableError();
  return new AuthFnRoutingCellUnavailableError();
}

/** Matches the bounded body reader's response to a client that went away. */
function canceledBodyError(): AuthFnError {
  return new AuthFnError('AUTHFN_VALIDATION_ERROR', 'Request body was canceled', { status: 408 });
}

interface CachedPlacement {
  placement: AuthFnIdentityPlacement;
  expiresAt: number;
}

export function createInMemoryAuthFnPlacementDirectory(
  initial: AuthFnIdentityPlacement[] = []
): AuthFnIdentityPlacementDirectoryAdapter {
  for (const record of initial) validatePlacement(record);
  const records = new Map(initial.map((record) => [record.identityKey, clonePlacement(record)]));
  return {
    async get(identityKey) {
      const record = records.get(identityKey);
      return record ? clonePlacement(record) : null;
    },
    async putIfAbsent(placement) {
      validatePlacement(placement);
      const existing = records.get(placement.identityKey);
      if (existing) return { inserted: false, existing: clonePlacement(existing) };
      records.set(placement.identityKey, clonePlacement(placement));
      return { inserted: true };
    },
    async compareAndSet(input) {
      validatePlacement(input.placement);
      if (input.placement.identityKey !== input.identityKey) {
        throw new AuthFnValidationError('Placement identity key must match the compare-and-set key');
      }
      const existing = records.get(input.identityKey);
      if (
        !existing
        || existing.epoch !== input.expectedEpoch
        || existing.state !== input.expectedState
      ) {
        return { updated: false, existing: existing ? clonePlacement(existing) : undefined };
      }
      records.set(input.identityKey, clonePlacement(input.placement));
      return { updated: true };
    }
  };
}

/**
 * Composes placement semantics over any atomic KV adapter, including the
 * repository DynamoDB and Cloudflare Durable Object lookup-store adapters.
 */
export function createStoreBackedAuthFnPlacementDirectory(
  store: ConditionalKVStoreAdapter
): AuthFnIdentityPlacementDirectoryAdapter {
  if (!store.compareAndSet) {
    throw new AuthFnConfigError('AuthFn placement requires compareAndSet support');
  }
  return {
    async get(identityKey, { rejectUnreadable = false } = {}) {
      const raw = await store.get(placementKey(identityKey));
      const placement = parsePlacement(raw);
      if (rejectUnreadable && raw !== null && placement?.identityKey !== identityKey) {
        throw new AuthFnPlacementDirectoryUnavailableError();
      }
      return placement;
    },
    async putIfAbsent(placement) {
      validatePlacement(placement);
      const result = await store.setIfAbsent({
        key: placementKey(placement.identityKey),
        value: serializePlacement(placement)
      });
      return {
        inserted: result.inserted,
        existing: parsePlacement(result.existing) ?? undefined
      };
    },
    async compareAndSet(input) {
      validatePlacement(input.placement);
      if (input.placement.identityKey !== input.identityKey) {
        throw new AuthFnValidationError('Placement identity key must match the compare-and-set key');
      }
      const key = placementKey(input.identityKey);
      const existingRaw = await store.get(key);
      const existing = parsePlacement(existingRaw);
      if (
        !existingRaw
        || !existing
        || existing.epoch !== input.expectedEpoch
        || existing.state !== input.expectedState
      ) {
        return { updated: false, existing: existing ?? undefined };
      }
      const result = await store.compareAndSet!({
        key,
        expected: existingRaw,
        value: serializePlacement(input.placement)
      });
      return {
        updated: result.updated,
        existing: parsePlacement(result.existing) ?? undefined
      };
    }
  };
}

export function createInMemoryAuthFnRoutingReplayStore(
  now: () => Date = () => new Date()
): AuthFnRoutingReplayStore {
  const claims = new Map<string, number>();
  return {
    async claim(nonce, expiresAt) {
      const current = Math.floor(now().getTime() / 1000);
      for (const [key, expiry] of claims) {
        if (expiry < current) claims.delete(key);
      }
      if (claims.has(nonce)) return false;
      claims.set(nonce, expiresAt);
      return true;
    }
  };
}

export function classifyAuthFnRoute(request: Request, basePath = '/auth'): AuthFnRouteClassification {
  const path = stripBasePath(new URL(request.url).pathname, basePath);
  if (
    request.method === 'GET'
    && (
      path === '/environment'
      || path === '/discovery'
      || path === '/.well-known'
      || path.startsWith('/.well-known/')
    )
  ) {
    return { scope: 'global', family: 'discovery' };
  }
  if (request.method === 'POST' && path === '/regions/lookup') {
    return { scope: 'global', family: 'region-lookup' };
  }
  if (path.startsWith('/otp/') || path.includes('password/reset')) return { scope: 'identity', family: 'otp' };
  if (path.startsWith('/sessions') || path === '/session' || path === '/sign-out') {
    return { scope: 'identity', family: 'session' };
  }
  if (path.startsWith('/api-keys')) return { scope: 'identity', family: 'api-key' };
  if (path.startsWith('/oauth') || path.startsWith('/social')) return { scope: 'identity', family: 'oauth' };
  if (path.startsWith('/handoff')) return { scope: 'identity', family: 'handoff' };
  if (path.startsWith('/account')) return { scope: 'identity', family: 'account' };
  return { scope: 'identity', family: 'auth' };
}

export function createAuthFnCanonicalGateway<TTarget>(
  options: AuthFnCanonicalGatewayOptions<TTarget>
): AuthFnCanonicalGateway {
  validateKeyring(options.keyring);
  const publicAuthority = normalizeAuthority(options.publicAuthority);
  const basePath = normalizeBasePath(options.basePath ?? '/auth');
  const oauthBodyErrorOperations = new Set<string>(options.oauthBodyErrorOperations);
  const now = options.now ?? (() => new Date());
  const assertionTtlSeconds = options.assertionTtlSeconds ?? 20;
  const placementCacheTtlMs = options.placementCacheTtlMs ?? 5_000;
  const placementCacheMaxEntries = options.placementCacheMaxEntries ?? 10_000;
  const clockSkewSeconds = options.clockSkewSeconds ?? 5;
  const requestBinding = options.requestBinding ?? 'keyed';
  if (requestBinding !== 'keyed' && requestBinding !== 'legacy') {
    throw new AuthFnConfigError("AuthFn requestBinding must be 'keyed' or 'legacy'");
  }
  if (!Number.isSafeInteger(assertionTtlSeconds) || assertionTtlSeconds < 1 || assertionTtlSeconds > 300) {
    throw new AuthFnConfigError('AuthFn assertionTtlSeconds must be between 1 and 300');
  }
  if (!Number.isFinite(placementCacheTtlMs) || placementCacheTtlMs < 0) {
    throw new AuthFnConfigError('AuthFn placementCacheTtlMs must be non-negative');
  }
  if (!Number.isSafeInteger(placementCacheMaxEntries) || placementCacheMaxEntries < 1) {
    throw new AuthFnConfigError('AuthFn placementCacheMaxEntries must be a positive integer');
  }
  if (!Number.isSafeInteger(clockSkewSeconds) || clockSkewSeconds < 0 || clockSkewSeconds > 60) {
    throw new AuthFnConfigError('AuthFn clockSkewSeconds must be between 0 and 60');
  }
  const trustedCallerRegionIds = readTrustedCallerRegionIds(options.callerIdentity);
  const resourceRoutes = options.resourceRoutes;
  const resourceMaxBodyBytes = resourceRoutes?.maxBodyBytes ?? AUTHFN_MAX_BODY_BYTES;
  if (resourceRoutes) {
    if (basePath === '/') {
      throw new AuthFnConfigError('AuthFn resource routes require a basePath other than /');
    }
    validateMaxBodyBytes(resourceMaxBodyBytes, 'resource');
  }
  validateMaxBodyBytes(options.protectedRoutes?.maxBodyBytes ?? AUTHFN_MAX_BODY_BYTES, 'protected route');
  const handleProtected = options.protectedRoutes === undefined ? null : createProtectedRouteHandler(
    options.protectedRoutes,
    { basePath, publicAuthority, emit: (request, type, metadata) => emit(options, request, type, metadata) }
  );
  const cache = new Map<string, CachedPlacement>();

  function isAuthFnPath(request: Request, pathname: string): boolean {
    return pathname === basePath || pathname.startsWith(`${basePath}/`)
      // Global routes (discovery, region lookup) skip the cell's assertion checks, so they stay global.
      || classifyAuthFnRoute(request, basePath).scope === 'global';
  }

  function oauthEndpointOf(request: Request): OAuthCredentialEndpoint | null {
    return matchOAuthCredentialEndpoint(request, basePath);
  }

  function classifyResource(request: Request, pathname: string): AuthFnRouteClassification | null {
    if (!resourceRoutes || isAuthFnPath(request, pathname)) return null;
    const label = resourceRoutes.classify(request);
    if (typeof label !== 'string' || !label.trim()) return null;
    return { scope: 'identity', family: 'resource', resource: label.trim().slice(0, MAX_RESOURCE_LABEL_LENGTH) };
  }

  async function resourceError(request: Request, error: unknown): Promise<Response> {
    const authError = toAuthFnError(error);
    if (!resourceRoutes?.formatError) return jsonError(request, authError);
    try {
      return stripInternalResponseHeaders(await resourceRoutes.formatError(request, authError));
    } catch {
      return jsonError(request, authError);
    }
  }

  async function resourceChallenge(request: Request): Promise<Response> {
    try {
      return stripInternalResponseHeaders(await resourceRoutes!.challenge(request));
    } catch {
      return new Response(null, {
        status: 401,
        headers: { 'cache-control': 'no-store', 'www-authenticate': 'Bearer' }
      });
    }
  }

  function cachePlacement(identityKey: string, placement: AuthFnIdentityPlacement): void {
    const currentTime = now().getTime();
    cache.delete(identityKey);
    while (cache.size >= placementCacheMaxEntries) {
      const oldest = cache.keys().next().value as string | undefined;
      if (!oldest) break;
      cache.delete(oldest);
    }
    cache.set(identityKey, {
      placement: clonePlacement(placement),
      expiresAt: currentTime + placementCacheTtlMs
    });
  }

  /**
   * `active` trusts only a cached active placement, so any refusal comes from the directory.
   * `bypass` always reads the directory. A read whose caller has given up (`abandoned`) never
   * writes the cache, so a late answer cannot replace a newer entry.
   */
  async function loadPlacement(
    identityKey: string,
    cacheMode: PlacementCacheMode,
    abandoned?: AbortSignal,
    oauthDeadline?: number
  ): Promise<AuthFnIdentityPlacement | null> {
    const rejectUnreadable = oauthDeadline !== undefined;
    const cached = cache.get(identityKey);
    if (
      cacheMode !== 'bypass'
      && cached
      && cached.expiresAt > now().getTime()
      && (cacheMode === 'use' || cached.placement.state === 'active')
    ) {
      assertPlacementIdentity(identityKey, cached.placement);
      if (rejectUnreadable) validatePlacement(cached.placement, true);
      return cached.placement;
    }
    const placement = await readDirectoryPlacement(options.placementDirectory, identityKey, rejectUnreadable);
    if (abandoned?.aborted || (oauthDeadline !== undefined && Date.now() >= oauthDeadline)) return placement;
    if (placement) cachePlacement(identityKey, placement);
    else cache.delete(identityKey);
    return placement;
  }

  async function resolveOrClaimPlacement(
    identity: RoutedGatewayIdentity,
    request: Request,
    cacheMode: PlacementCacheMode,
    abandoned?: AbortSignal
  ): Promise<AuthFnIdentityPlacement> {
    const existing = oauthEndpointOf(request)
      ? await readOAuthRouting(request, (signal, deadline) => loadPlacement(identity.identityKey, cacheMode, signal, deadline))
      : await loadPlacement(identity.identityKey, cacheMode, abandoned);
    if (existing) return requireActivePlacement(existing);
    if (!identity.allowInitialPlacement) {
      throw new AuthFnRegionNotFoundError('Identity placement is not active');
    }
    let regionId: string;
    try {
      // The host gets a copy: the routing key and caller headers accepted together stay as they are.
      const { callerHeaders: _accepted, ...offered } = identity;
      regionId = await options.selectInitialRegion({ identity: offered, request });
    } catch {
      throw new AuthFnRoutingCellUnavailableError('Initial region selection failed');
    }
    if (!regionId) throw new AuthFnRoutingCellUnavailableError('Initial region selection returned no cell');
    const claimed: AuthFnIdentityPlacement = {
      identityKey: identity.identityKey,
      regionId,
      epoch: 1,
      state: 'active',
      updatedAt: now().toISOString()
    };
    let result: Awaited<ReturnType<AuthFnIdentityPlacementDirectoryAdapter['putIfAbsent']>>;
    try {
      result = await options.placementDirectory.putIfAbsent(claimed);
    } catch {
      throw new AuthFnPlacementDirectoryUnavailableError();
    }
    const record = result.inserted ? claimed : result.existing;
    if (!record) throw new AuthFnPlacementDirectoryUnavailableError('Placement claim returned no record');
    const placement = clonePlacement(record);
    assertPlacementIdentity(identity.identityKey, placement);
    cachePlacement(identity.identityKey, placement);
    await emit(options, request, result.inserted ? 'authfn.routing.placement_claimed' : 'authfn.routing.placement_lookup', {
      outcome: result.inserted ? 'success' : 'validated',
      regionId: placement.regionId,
      epoch: placement.epoch
    });
    return requireActivePlacement(placement);
  }

  /**
   * Answers a resource request whose credential-index or placement read lost to the client's
   * abort (408) or the body-read deadline (host-formatted directory outage). Nothing is
   * dispatched, and the client's unread body is released.
   */
  async function interruptedResourceRead(ingress: Request, reason: 'aborted' | 'deadline'): Promise<Response> {
    cancelBody(ingress.body);
    if (reason === 'aborted') return resourceError(ingress, canceledBodyError());
    await emit(options, ingress, 'authfn.routing.directory_unavailable', {
      errorType: 'AUTHFN_PLACEMENT_DIRECTORY_UNAVAILABLE',
      outcome: 'rejected'
    });
    return resourceError(ingress, new AuthFnPlacementDirectoryUnavailableError());
  }

  /**
   * The one exit for a resource request that failed after its identity was resolved (body
   * refused, cell unresolvable, dispatch failed, or the cell's routing checks refused the
   * request before any handler ran). A dispatch with an unknown outcome (`dispatched`) keeps
   * its original error in every directory state, so a request that may have executed is never
   * reported as unauthenticated or safe to repeat. Otherwise the response follows the
   * directory, never the gateway cache: no placement or a tombstone gets the host challenge, a
   * moving or deleting placement gets AUTHFN_PLACEMENT_MOVING, and an active placement keeps
   * the original error. When the directory cannot answer before the deadline or the client
   * aborts, the original error stands. The read never dispatches.
   */
  async function settleResourceFailure(
    ingress: Request,
    identityKey: string,
    error: unknown,
    { dispatched = false, deadline = Date.now() + AUTHFN_BODY_READ_TIMEOUT_MS }: ResourceFailure = {}
  ): Promise<Response> {
    // Nobody reads the client's body after a failure; release it without waiting.
    cancelBody(ingress.body);
    if (dispatched) {
      // The cell may have executed the request, so no directory state can turn this into a
      // challenge or a retryable refusal. The next request reads the directory again.
      cache.delete(identityKey);
      return resourceError(ingress, error);
    }
    if (error instanceof PlacementIdentityMismatchError) return resourceError(ingress, error);
    const read = await boundedPlacementRead(
      (abandoned) => loadPlacement(identityKey, 'bypass', abandoned).catch((failure: unknown) =>
        failure instanceof PlacementIdentityMismatchError ? failure : undefined),
      ingress.signal,
      deadline
    );
    const current = read.settled ? read.value : undefined;
    if (current instanceof PlacementIdentityMismatchError) return resourceError(ingress, current);
    let settled = error;
    if (current === null || current?.state === 'tombstoned') {
      settled = new AuthFnRegionNotFoundError('Identity placement is not active');
    } else if (current?.state === 'moving' || current?.state === 'deleting') {
      settled = new AuthFnPlacementMovingError(undefined, { executionStarted: false });
    }
    const code = readErrorCode(settled);
    if (code === 'AUTHFN_REGION_NOT_FOUND' || code === 'AUTHFN_PLACEMENT_MOVING') {
      await emit(options, ingress, 'authfn.routing.placement_lookup', { errorType: code, outcome: 'rejected' });
    }
    // An identity without an active placement looks like an unknown credential.
    if (code === 'AUTHFN_REGION_NOT_FOUND') return resourceChallenge(ingress);
    return resourceError(ingress, settled);
  }

  async function forward(
    request: Request,
    identity: RoutedGatewayIdentity,
    placement: AuthFnIdentityPlacement,
    attempt: 0 | 1,
    classification: AuthFnRouteClassification,
    fail: (error: unknown, dispatched?: boolean) => Promise<Response> | Response,
    ingress: Request
  ): Promise<Response> {
    // The host may own and later change both records. The copies keep the region that was
    // checked, the backend that gets the request and its caller headers together.
    placement = clonePlacement(placement);
    let cell: AuthFnGatewayCell<TTarget> | null;
    try {
      const resolved = await options.resolveCell(placement.regionId);
      cell = resolved && { regionId: resolved.regionId, audience: resolved.audience, target: resolved.target };
    } catch {
      cell = null;
    }
    if (!cell || cell.regionId !== placement.regionId) {
      await emit(options, request, 'authfn.routing.cell_unavailable', {
        outcome: 'rejected',
        regionId: placement.regionId,
        epoch: placement.epoch
      });
      return fail(new AuthFnRoutingCellUnavailableError());
    }
    // Decided for each dispatch: a stale-placement retry can reach a region that is not trusted.
    const callerHeaders = trustedCallerRegionIds.has(placement.regionId) ? identity.callerHeaders : [];
    const issuedAt = Math.floor(now().getTime() / 1000);
    const requestId = resolveRequestId(request);
    const assertion = await createRequestAssertion({
      kind: 'request',
      keyId: options.keyring.active.keyId,
      identityKey: identity.identityKey,
      regionId: placement.regionId,
      epoch: placement.epoch,
      requestId,
      method: request.method,
      audience: cell.audience,
      issuedAt,
      expiresAt: issuedAt + assertionTtlSeconds,
      nonce: randomBytes(16).toString('base64url'),
      ...(callerHeaders.length > 0 ? { callerSha256: callerHeadersDigest(callerHeaders) } : {})
    }, request, options.keyring.active.secret, requestBinding);
    const routedRequest = withRoutingAssertion(
      request,
      signPayload(assertion, options.keyring),
      requestId,
      callerHeaders
    );
    let response: Response;
    try {
      response = await options.dispatch(cell.target, routedRequest);
    } catch {
      await emit(options, request, 'authfn.routing.cell_unavailable', {
        outcome: 'unknown',
        regionId: placement.regionId,
        epoch: placement.epoch
      });
      // The cell may have executed the request.
      return fail(new AuthFnRoutingCellUnavailableError(), true);
    }
    await emit(options, request, 'authfn.routing.forwarded', {
      outcome: 'success',
      regionId: placement.regionId,
      epoch: placement.epoch,
      requestBinding,
      family: classification.family,
      ...(classification.resource ? { resource: classification.resource } : {}),
      attempt
    });

    const inactive = response.headers.get(INACTIVE_HEADER);
    if (inactive !== null) {
      // The cell refused the verified request before execution.
      if (inactive === 'absent' || inactive === 'moving') cache.delete(identity.identityKey);
      if (classification.family === 'resource') {
        cancelBody(response.body);
        // An unclaimed nonce (replayed, or the replay store failed) means this signed request
        // may have been delivered and run before.
        return inactive === 'unclaimed'
          ? fail(new AuthFnRoutingCellUnavailableError(), true)
          : fail(cellRefusalError(inactive));
      }
      // The directory decides whether a placement refused as absent has since become active.
      if (oauthEndpointOf(ingress) && ['absent', 'moving', 'unavailable', 'identity-mismatch'].includes(inactive)) {
        cancelBody(response.body);
        if (inactive === 'absent') {
          const current = await readOAuthRouting(ingress, (signal, deadline) => loadPlacement(identity.identityKey, 'bypass', signal, deadline));
          if (current) {
            requireActivePlacement(current);
            return fail(new AuthFnPlacementDirectoryUnavailableError());
          }
        }
        return fail(cellRefusalError(inactive));
      }
    }
    const mismatchToken = response.headers.get(MISMATCH_HEADER);
    const resourceFamily = classification.family === 'resource';
    if (mismatchToken && (attempt === 0 || resourceFamily)) {
      let mismatch: RoutingMismatchAssertion | null = null;
      try {
        const verified = verifyPayload(mismatchToken, options.keyring, now, clockSkewSeconds);
        mismatch = verified.kind === 'mismatch' ? verified : null;
      } catch {
        mismatch = null;
      }
      const preExecution = mismatch !== null
        && mismatch.executionStarted === false
        && mismatch.identityKey === identity.identityKey
        && mismatch.requestId === requestId
        && mismatch.receivedRegionId === placement.regionId
        && mismatch.receivedEpoch === placement.epoch;
      if (preExecution && attempt === 1) {
        // A second pre-execution mismatch on a resource route settles against the directory
        // and answers in the host's format, not the cell's envelope.
        cancelBody(response.body);
        return fail(new AuthFnRegionMismatchError('Gateway routing placement is stale', { executionStarted: false }));
      }
      if (mismatch && preExecution) {
        await emit(options, request, 'authfn.routing.mismatch', {
          outcome: 'pre-execution',
          receivedRegionId: mismatch.receivedRegionId,
          receivedEpoch: mismatch.receivedEpoch,
          expectedRegionId: mismatch.expectedRegionId,
          expectedEpoch: mismatch.expectedEpoch,
          executionStarted: false
        });
        cache.delete(identity.identityKey);
        let refreshed: AuthFnIdentityPlacement;
        if (resourceFamily) {
          cancelBody(response.body);
          // The retry's directory read has the body read's abort and time bounds.
          const read = await boundedPlacementRead(
            (abandoned) => resolveOrClaimPlacement(identity, request, 'bypass', abandoned),
            ingress.signal,
            Date.now() + AUTHFN_BODY_READ_TIMEOUT_MS
          );
          if (!read.settled) return interruptedResourceRead(ingress, read.reason);
          refreshed = read.value;
        } else {
          refreshed = await resolveOrClaimPlacement(identity, request, 'bypass');
        }
        await emit(options, request, 'authfn.routing.retry', {
          outcome: 'started',
          regionId: refreshed.regionId,
          epoch: refreshed.epoch,
          attempt: 1
        });
        return forward(request, identity, refreshed, 1, classification, fail, ingress);
      }
    }
    return stripInternalResponseHeaders(response);
  }

  return {
    async handle(request) {
      const url = new URL(request.url);
      if (url.origin !== publicAuthority) {
        return jsonError(request, new AuthFnValidationError('AuthFn gateway accepts only its public authority'));
      }
      if (handleProtected && !isAuthFnPath(request, url.pathname)) {
        const response = handleProtected(request, url.pathname);
        if (response) return response;
      }
      let resource: AuthFnRouteClassification | null;
      try {
        resource = classifyResource(request, url.pathname);
      } catch (error) {
        cancelBody(request.body);
        return jsonError(request, error);
      }
      const classification = resource ?? classifyAuthFnRoute(request, basePath);
      const oauthEndpoint = oauthEndpointOf(request);
      const oauthErrors = options.oauthCredentialErrors ? oauthEndpoint : null;
      let invalidGrant = 'Authorization code is invalid';
      try {
        let resourceIdentity: RoutedGatewayIdentity | null = null;
        let resourcePlacement: AuthFnIdentityPlacement | null = null;
        if (resource) {
          // The resolver sees only the request line and headers, so a request without a
          // recognized credential is challenged before its body is read.
          const headers = strippedGatewayHeaders(request.headers);
          headers.set('x-request-id', resolveRequestId(request));
          // The credential-index and placement lookups share the body read's abort and time
          // bounds, so a stalled store cannot hold the request or its unread body.
          const lookupDeadline = Date.now() + AUTHFN_BODY_READ_TIMEOUT_MS;
          const resolved = await boundedPlacementRead(
            async () => {
              try {
                return await resourceRoutes!.resolveIdentity(
                  new Request(request.url, { method: request.method, headers }),
                  resource
                );
              } catch (error) {
                // AuthFn verifiers throw for some refused credentials, such as a revoked key. Each
                // gets the same challenge as an unknown one.
                if (isRefusedCredential(error)) return null;
                throw error;
              }
            },
            request.signal,
            lookupDeadline
          );
          if (!resolved.settled) return await interruptedResourceRead(request, resolved.reason);
          const identity = resolved.value;
          const identityKey = typeof identity?.identityKey === 'string' ? identity.identityKey.trim() : '';
          const callerHeaders = identity && identityKey ? verifiedCallerHeaders(identity, identityKey) : null;
          if (!callerHeaders) {
            // A failed verification looks like an unknown credential.
            cancelBody(request.body);
            return await resourceChallenge(request);
          }
          // A resource request never creates identity placement, whatever the resolver returns.
          const routedIdentity = { ...identity, identityKey, allowInitialPlacement: false, callerHeaders };
          resourceIdentity = routedIdentity;
          // Placement is resolved before the body is read, so an identity without an active
          // placement gets the unknown-credential challenge whatever the body size. Only a
          // cached active placement is trusted; every refusal comes from the directory.
          const initial = await boundedPlacementRead(
            (abandoned) => resolveOrClaimPlacement(routedIdentity, request, 'active', abandoned),
            request.signal,
            lookupDeadline
          );
          if (!initial.settled) return await interruptedResourceRead(request, initial.reason);
          resourcePlacement = initial.value;
          const bodyDeadline = Date.now() + AUTHFN_BODY_READ_TIMEOUT_MS;
          try {
            // Resource limits never apply to AuthFn routes; the reader keeps its abort and timeout bounds.
            await assertAuthRequestBodyLimit(request, { maxBytes: resourceMaxBodyBytes });
          } catch (bodyError) {
            // The cached placement may be stale, so the directory decides the response within
            // the body-read bound. A body that timed out or was aborted used the whole bound.
            const interrupted = bodyError instanceof AuthFnError && bodyError.status === 408;
            return await settleResourceFailure(request, identityKey, bodyError, {
              deadline: interrupted ? 0 : bodyDeadline
            });
          }
        } else if (!oauthErrors) {
          const bodyError = await checkGatewayBody(request, url.pathname, basePath, oauthBodyErrorOperations);
          if (bodyError) return bodyError;
        }
        const sanitizedRequest = oauthErrors
          ? new Request(request, { body: await readAuthRequestBody(request), headers: strippedGatewayHeaders(request.headers) })
          : stripClientGatewayHeaders(request);
        sanitizedRequest.headers.set('x-request-id', resolveRequestId(request));
        if (classification.scope === 'global') {
          if (!options.handleGlobal) {
            return jsonError(request, new AuthFnRegionNotFoundError('Global AuthFn route is not configured'));
          }
          const response = await options.handleGlobal(sanitizedRequest, classification);
          return stripInternalResponseHeaders(response);
        }
        let normalizedIdentity: RoutedGatewayIdentity;
        if (resourceIdentity) {
          normalizedIdentity = resourceIdentity;
        } else {
          const resolve = async () => options.resolveIdentity(sanitizedRequest.clone(), classification);
          if (oauthErrors) {
            const { parameter } = await readOAuthCredential(sanitizedRequest.clone(), oauthErrors);
            if (parameter === 'refresh_token') invalidGrant = 'Refresh token is invalid';
          }
          const identity = oauthEndpoint ? await readOAuthRouting(request, resolve) : await resolve();
          if (!identity?.identityKey?.trim()) {
            if (oauthErrors) throw new AuthFnRegionNotFoundError('Credential has no region');
            return jsonError(request, new AuthFnValidationError('A trusted identity routing key is required'));
          }
          const identityKey = identity.identityKey.trim();
          const callerHeaders = verifiedCallerHeaders(identity, identityKey);
          if (!callerHeaders) return jsonError(request, new AuthFnUnauthenticatedError());
          normalizedIdentity = { ...identity, identityKey, callerHeaders };
        }
        const placement = resourcePlacement ?? await resolveOrClaimPlacement(
          normalizedIdentity,
          sanitizedRequest,
          'use'
        );
        const routedIdentityKey = normalizedIdentity.identityKey;
        // Failures answer with the client's request; resource failures settle against the directory.
        const fail = resource
          ? (error: unknown, dispatched?: boolean) => settleResourceFailure(request, routedIdentityKey, error, { dispatched })
          : (error: unknown) => oauthErrors
            ? oauthCredentialError(request, oauthErrors, invalidGrant, error)
            : jsonError(request, error);
        return await forward(sanitizedRequest, normalizedIdentity, placement, 0, classification, fail, request);
      } catch (error) {
        const code = readErrorCode(error);
        const eventType = code === 'AUTHFN_PLACEMENT_DIRECTORY_UNAVAILABLE'
          ? 'authfn.routing.directory_unavailable'
          : code === 'AUTHFN_ROUTING_CELL_UNAVAILABLE'
            ? 'authfn.routing.cell_unavailable'
            : code === 'AUTHFN_PLACEMENT_MOVING' || code === 'AUTHFN_REGION_NOT_FOUND'
              ? 'authfn.routing.placement_lookup'
              : null;
        if (eventType) {
          await emit(options, request, eventType, {
            errorType: code,
            outcome: 'rejected'
          });
        }
        // A rejected request's unread body is released; the bounded reader cancels its own.
        if (resource) cancelBody(request.body);
        // An identity without an active placement looks like an unknown credential.
        if (resource && code === 'AUTHFN_REGION_NOT_FOUND') return resourceChallenge(request);
        if (oauthErrors) return oauthCredentialError(request, oauthErrors, invalidGrant, error);
        return resource ? resourceError(request, error) : jsonError(request, error);
      }
    },
    invalidate(identityKey) {
      cache.delete(identityKey);
    }
  };
}

/** Copies the trusted regions, so a later change to the options cannot widen them. */
function readTrustedCallerRegionIds(
  callerIdentity: AuthFnGatewayCallerIdentityOptions | undefined
): ReadonlySet<string> {
  if (callerIdentity === undefined) return new Set();
  const { regions, trustedRegionIds } = callerIdentity ?? {};
  if (!Array.isArray(regions)) {
    throw new AuthFnConfigError('AuthFn callerIdentity.regions must be an array of regions');
  }
  if (!Array.isArray(trustedRegionIds)) {
    throw new AuthFnConfigError('AuthFn callerIdentity.trustedRegionIds must be an array of region IDs');
  }
  const known = new Set<string>();
  for (const region of regions) known.add(requireRegionId(region?.regionId, 'regions'));
  const trusted = new Set<string>();
  for (const value of trustedRegionIds) {
    const regionId = requireRegionId(value, 'trustedRegionIds');
    if (trusted.has(regionId) || !known.has(regionId)) {
      const problem = known.has(regionId) ? 'names a region twice' : 'names a region missing from callerIdentity.regions';
      throw new AuthFnConfigError(`AuthFn callerIdentity.trustedRegionIds ${problem}: ${JSON.stringify(regionId)}`);
    }
    trusted.add(regionId);
  }
  return trusted;
}

function requireRegionId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new AuthFnConfigError(`AuthFn callerIdentity.${field} must contain only non-empty region IDs`);
  }
  return value;
}

async function checkGatewayBody(
  request: Request,
  pathname: string,
  basePath: string,
  oauthBodyErrorOperations: ReadonlySet<string>
): Promise<Response | undefined> {
  try {
    // The gateway has no route table. Admit bodies against the global limit
    // and let the matched regional endpoint enforce its own smaller limit.
    await assertAuthRequestBodyLimit(request);
  } catch (error) {
    const path = stripBasePath(pathname, basePath).replace(/\/$/, '');
    const insideBase = basePath === '/' || pathname.startsWith(`${basePath}/`);
    const oauth = insideBase && request.method === 'POST' ? getOAuthBodyPolicy(path) : undefined;
    if (
      !oauth || !oauthBodyErrorOperations.has(oauth.operationId)
      || !(error instanceof AuthFnError) || (error.status !== 408 && error.status !== 413)
    ) {
      throw error;
    }
    return oauthErrorJson(request, 400, oauth.errorCode, error.status === 413 ? oauth.sizeError : error.message);
  }
  return undefined;
}

/**
 * Runs a placement read bounded by the client's abort signal and a deadline. When the bound
 * wins, the read is abandoned: it keeps running but never writes the cache.
 */
async function boundedPlacementRead<T>(
  read: (abandoned: AbortSignal) => Promise<T>,
  signal: AbortSignal,
  deadline: number
): Promise<BoundedRead<T>> {
  if (signal.aborted) return { settled: false, reason: 'aborted' };
  const remaining = deadline - Date.now();
  if (remaining <= 0) return { settled: false, reason: 'deadline' };
  const abandon = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const interrupted = new Promise<BoundedRead<T>>((resolve) => {
    // The read is abandoned the moment the bound fires, so a read settling in the same turn
    // cannot write the cache.
    onAbort = () => {
      abandon.abort();
      resolve({ settled: false, reason: 'aborted' });
    };
    signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      abandon.abort();
      resolve({ settled: false, reason: 'deadline' });
    }, remaining);
  });
  try {
    const result = await Promise.race([
      read(abandon.signal).then((value): BoundedRead<T> => ({ settled: true, value })),
      interrupted
    ]);
    if (!result.settled) abandon.abort();
    return result;
  } catch (error) {
    abandon.abort();
    throw error;
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

async function readOAuthRouting<T>(
  request: Request,
  read: (abandoned: AbortSignal, deadline: number) => Promise<T>
): Promise<T> {
  const deadline = Date.now() + AUTHFN_BODY_READ_TIMEOUT_MS;
  const result = await boundedPlacementRead(async (abandoned) => {
    try {
      return await read(abandoned, deadline);
    } finally {
      // A synchronous lookup can settle before the queued timeout callback runs.
      if (Date.now() >= deadline) throw new AuthFnPlacementDirectoryUnavailableError();
    }
  }, request.signal, deadline);
  if (!result.settled) {
    throw result.reason === 'aborted' ? canceledBodyError() : new AuthFnPlacementDirectoryUnavailableError();
  }
  return result.value;
}

function oauthErrorJson(request: Request, status: number, error: string, description: string): Response {
  const headers = { 'cache-control': 'no-store', pragma: 'no-cache', 'x-request-id': resolveRequestId(request) };
  return Response.json({ error, error_description: description }, { status, headers });
}

/**
 * The OAuth answer (RFC 6749 5.2, RFC 7009 2.2) to a token or revocation request that ran in no
 * region. Any other failure, such as an unreachable cell, keeps the AuthFn envelope.
 */
function oauthCredentialError(
  request: Request,
  endpoint: OAuthCredentialEndpoint,
  invalidGrant: string,
  error: unknown
): Response {
  const { code, message, details } = toAuthFnError(error);
  if (code === 'AUTHFN_REGION_NOT_FOUND') {
    if (endpoint === '/oauth/token') return oauthErrorJson(request, 400, 'invalid_grant', invalidGrant);
    const headers = { 'cache-control': 'no-store', 'x-request-id': resolveRequestId(request) };
    return new Response(null, { status: 200, headers });
  }
  if (code === 'AUTHFN_VALIDATION_ERROR') {
    const unsupported = details?.reason === 'unsupported_grant_type';
    return oauthErrorJson(request, 400, unsupported ? 'unsupported_grant_type' : 'invalid_request', message);
  }
  if (code === 'AUTHFN_PLACEMENT_DIRECTORY_UNAVAILABLE' || code === 'AUTHFN_PLACEMENT_MOVING') {
    const description = 'The authorization server is temporarily unavailable; try again later';
    return oauthErrorJson(request, 503, 'temporarily_unavailable', description);
  }
  return jsonError(request, error);
}

export interface AuthFnCellPlacementMiddlewareOptions {
  /**
   * Which unsigned requests on an AuthFn global path (discovery, region lookup) skip the
   * routing checks.
   * - `'authfn'` (default): all of them, for middleware in front of AuthFn route handlers only.
   * - `'none'`: none. Use it in front of a host's resource handlers, so they never run without
   *   a verified routing identity, whatever their path.
   * - a function: only those it accepts. AuthFn's router accepts only requests matched to a
   *   handler declared global with `createAuthFnRouteMeta(..., { scope: 'global' })`, never
   *   another plugin route or a route a host adds to it.
   */
  unsignedGlobalRoutes?: 'authfn' | 'none' | ((request: Request) => boolean);
}

/**
 * Runs before rate limiting and every AuthFn route handler in a regional cell. In front of a
 * host's resource handlers, pass `{ unsignedGlobalRoutes: 'none' }`.
 */
export function createAuthFnCellPlacementMiddleware(
  config: Pick<AuthFnRuntimeConfig, 'basePath' | 'observability'>,
  pluginConfig: MultiRegionPluginRuntimeConfig,
  { unsignedGlobalRoutes = 'authfn' }: AuthFnCellPlacementMiddlewareOptions = {}
): Middleware | null {
  const exempt = typeof unsignedGlobalRoutes === 'function'
    ? unsignedGlobalRoutes
    : () => unsignedGlobalRoutes !== 'none';
  const isUnroutedGlobalRequest = (request: Request) =>
    isUnroutedAuthFnGlobalRequest(request, config.basePath) && exempt(request);
  const routing = pluginConfig.routing;
  if (routing?.mode !== 'gateway') return null;
  const directory = routing.placementDirectory;
  if (!directory) {
    throw new AuthFnConfigError('Gateway-mode AuthFn requires placementDirectory configuration');
  }
  const cell = routing.cell;
  if (!cell) {
    return async (request, _context, next) => isUnroutedGlobalRequest(request)
      ? next()
      : jsonError(request, new AuthFnRoutingCellUnavailableError());
  }
  const { skew, acceptLegacyRequestBinding } = readCellSettings(cell);
  return async (request, _context, next) => {
    if (isUnroutedGlobalRequest(request)) return next();
    // Set once the assertion is verified and its nonce claimed; every later refusal is marked
    // as pre-execution until a handler is called, after which nothing is marked. A nonce that
    // could not be claimed (replayed, the store failed, or an authentic request assertion that
    // arrived outside its validity window, such as a late redelivery) is marked as possibly
    // executed.
    let verified = false;
    let unclaimed = false;
    let handlerStarted = false;
    try {
      const token = request.headers.get(ASSERTION_HEADER);
      if (!token) throw new AuthFnRoutingAssertionInvalidError('Gateway routing assertion is required');
      let assertion: SignedRoutingPayload;
      let signingKey: AuthFnRoutingKeyring['active'];
      const checkedAt = new Date();
      try {
        ({ payload: assertion, key: signingKey } = verifyPayloadAndKey(token, cell.keyring, () => checkedAt, skew));
      } catch (error) {
        unclaimed = error instanceof RoutingAssertionOutsideWindowError && error.kind === 'request';
        throw error;
      }
      if (assertion.kind !== 'request') throw new AuthFnRoutingAssertionInvalidError();
      await validateRequestAssertion(assertion, request, cell.audience, signingKey, acceptLegacyRequestBinding);
      unclaimed = true;
      const claimedAt = await claimAssertion(assertion, cell.replayStore, skew);
      unclaimed = false;
      verified = true;
      const placement = matchOAuthCredentialEndpoint(request, config.basePath)
        ? await readOAuthRouting(request, () => readDirectoryPlacement(directory, assertion.identityKey, true))
        : await readDirectoryPlacement(directory, assertion.identityKey);
      if (!placement || placement.state === 'tombstoned') {
        throw new AuthFnRegionNotFoundError('Identity placement is not active');
      }
      if (placement.state === 'moving' || placement.state === 'deleting') {
        throw new AuthFnPlacementMovingError(undefined, { executionStarted: false });
      }
      if (
        placement.regionId !== cell.regionId
        || assertion.regionId !== cell.regionId
        || assertion.epoch !== placement.epoch
      ) {
        const mismatch = createMismatchAssertion(assertion, placement, cell.keyring, () => new Date());
        const response = jsonError(request, new AuthFnRegionMismatchError(
          'Gateway routing placement is stale',
          { executionStarted: false }
        ));
        const headers = new Headers(response.headers);
        headers.set(MISMATCH_HEADER, signPayload(mismatch, cell.keyring));
        await emitAuthEvent(config, {
          type: 'authfn.routing.mismatch',
          requestId: eventRequestId(request),
          regionId: cell.regionId,
          outcome: 'pre-execution',
          metadata: {
            receivedEpoch: assertion.epoch,
            expectedEpoch: placement.epoch,
            executionStarted: false
          }
        });
        return new Response(response.body, { status: response.status, headers });
      }
      await emitAuthEvent(config, {
        type: 'authfn.routing.placement_lookup',
        requestId: eventRequestId(request),
        regionId: cell.regionId,
        outcome: 'validated',
        metadata: { epoch: placement.epoch, requestBinding: requestBindingOf(assertion) }
      });
      verifiedRoutingAssertions.set(request, { assertion, checkedAt, claimedAt });
      handlerStarted = true;
      return next()
        .then(withoutInactiveMarker)
        .finally(() => verifiedRoutingAssertions.delete(request));
    } catch (error) {
      verifiedRoutingAssertions.delete(request);
      const code = readErrorCode(error);
      await emitAuthEvent(config, {
        type: code === 'AUTHFN_ROUTING_ASSERTION_INVALID'
          ? 'authfn.routing.assertion_rejected'
          : code === 'AUTHFN_PLACEMENT_DIRECTORY_UNAVAILABLE'
            ? 'authfn.routing.directory_unavailable'
            : 'authfn.routing.placement_lookup',
        requestId: eventRequestId(request),
        regionId: cell.regionId,
        outcome: 'rejected',
        metadata: { errorType: code }
      });
      const response = jsonError(request, error);
      if (!(verified || unclaimed) || handlerStarted) return response;
      // Marks a refusal of a verified request, made before any handler ran, so the gateway
      // settles it against the directory, or an unclaimed nonce, which the gateway never
      // reports as unexecuted. The gateway strips the marker.
      const inactive = unclaimed ? 'unclaimed' : error instanceof PlacementIdentityMismatchError ? 'identity-mismatch'
        : code === 'AUTHFN_REGION_NOT_FOUND'
        ? 'absent'
        : code === 'AUTHFN_PLACEMENT_MOVING'
          ? 'moving'
          : code === 'AUTHFN_PLACEMENT_DIRECTORY_UNAVAILABLE' ? 'unavailable' : 'refused';
      const headers = new Headers(response.headers);
      headers.set(INACTIVE_HEADER, inactive);
      return new Response(response.body, { status: response.status, headers });
    }
  };
}

function validateMaxBodyBytes(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_RESOURCE_BODY_BYTES) {
    throw new AuthFnConfigError(`AuthFn ${label} maxBodyBytes must be between 1 and ${MAX_RESOURCE_BODY_BYTES}`);
  }
}

function readCellSettings(cell: AuthFnRoutingCellConfig): { skew: number; acceptLegacyRequestBinding: boolean } {
  validateKeyring(cell.keyring);
  if (!cell.regionId.trim() || !cell.audience.trim()) {
    throw new AuthFnConfigError('Gateway-mode AuthFn cells require regionId and audience');
  }
  const skew = cell.clockSkewSeconds ?? 5;
  if (!Number.isSafeInteger(skew) || skew < 0 || skew > 60) {
    throw new AuthFnConfigError('AuthFn cell clockSkewSeconds must be between 0 and 60');
  }
  // Only an omitted setting defaults to accepting; null or any other non-boolean is refused.
  const acceptLegacyRequestBinding = cell.acceptLegacyRequestBinding === undefined
    ? true
    : cell.acceptLegacyRequestBinding;
  if (typeof acceptLegacyRequestBinding !== 'boolean') {
    throw new AuthFnConfigError('AuthFn cell acceptLegacyRequestBinding must be a boolean');
  }
  return { skew, acceptLegacyRequestBinding };
}

/** Claims a verified assertion's nonce, so the assertion is accepted once. Returns when it was claimed. */
async function claimAssertion(
  assertion: RoutingAssertion,
  replayStore: AuthFnRoutingReplayStore,
  skew: number
): Promise<Date> {
  // Retain the claim one second past the last second the cell accepts this assertion, so a
  // store that expires a claim at its expiry second still fences every accepted redelivery.
  if (!await replayStore.claim(assertion.nonce, assertion.expiresAt + skew + 1)) {
    throw new AuthFnRoutingAssertionInvalidError('Gateway routing assertion was replayed');
  }
  // The window can close while the body is validated; a claim made after it closed cannot
  // prove an earlier delivery's claim never existed, so the nonce stays unclaimed.
  const claimedAt = new Date();
  assertUnexpired(assertion, skew, claimedAt);
  return claimedAt;
}

function assertUnexpired(assertion: RoutingAssertion, skew: number, at: Date): void {
  if (assertion.expiresAt + skew < Math.floor(at.getTime() / 1000)) {
    throw new RoutingAssertionOutsideWindowError('request');
  }
}

/** A handler or proxied upstream cannot claim a pre-execution routing refusal. */
function withoutInactiveMarker(response: Response): Response {
  if (!response.headers.has(INACTIVE_HEADER)) return response;
  const headers = new Headers(response.headers);
  headers.delete(INACTIVE_HEADER);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

/**
 * A global route skips the cell's routing checks only without a routing
 * assertion. A request that carries one was routed by a gateway (whose base
 * path may differ from the cell's) and is always fully verified.
 */
function isUnroutedAuthFnGlobalRequest(request: Request, basePath: string | undefined): boolean {
  return !request.headers.has(ASSERTION_HEADER) && classifyAuthFnRoute(request, basePath).scope === 'global';
}

/** Returns the identity key cryptographically bound to this routed request. */
export function authFnVerifiedRoutingIdentityKey(request?: Request): string | null {
  return request ? verifiedRoutingAssertions.get(request)?.assertion.identityKey ?? null : null;
}

/** Why a request's caller is refused. */
export type AuthFnCallerRefusal =
  /** No routing assertion: the request did not come through the gateway. */
  | 'assertion-missing'
  /** The assertion is forged, expired, replayed, or belongs to another request or cell. */
  | 'assertion-invalid'
  /** The caller headers are not the ones the gateway sent with this request. */
  | 'caller-mismatch'
  /**
   * The check could not finish: the replay store failed, or the body was already read, is over
   * `maxBodyBytes` or did not arrive in time.
   */
  | 'unavailable';

export interface AuthFnVerifiedCallerReaderOptions {
  /**
   * Body-size limit for a request the cell middleware did not verify. Defaults to the AuthFn
   * limit (64 KiB); match the gateway's `resourceRoutes.maxBodyBytes` when that is higher.
   */
  maxBodyBytes?: number;
}

export type AuthFnVerifiedCallerResult =
  /** The gateway verified this caller. */
  | { status: 'verified'; caller: AuthFnGatewayVerifiedCaller }
  /** The request came through the gateway, which sent no caller. */
  | { status: 'none' }
  /** Nothing about the caller can be trusted. */
  | { status: 'refused'; reason: AuthFnCallerRefusal };

/**
 * Creates the function a backend uses to read the caller from a request that may not have come
 * through the gateway. It checks the routing assertion as the cell does, then that the
 * `x-authfn-caller-*` headers are the ones the gateway signed. It never throws for a request.
 *
 * Behind `createAuthFnCellPlacementMiddleware`, pass the `Request` the middleware passed on: its
 * assertion is already verified, so its caller can be read again until the handler finishes. Any
 * other request has its assertion claimed in `replayStore`, so read the caller once, before the
 * body. That check does not read the placement directory.
 */
export function createAuthFnVerifiedCallerReader(
  cell: AuthFnRoutingCellConfig,
  { maxBodyBytes = AUTHFN_MAX_BODY_BYTES }: AuthFnVerifiedCallerReaderOptions = {}
): (request: Request) => Promise<AuthFnVerifiedCallerResult> {
  const { skew, acceptLegacyRequestBinding } = readCellSettings(cell);
  validateMaxBodyBytes(maxBodyBytes, 'verified caller reader');
  if (typeof cell.replayStore?.claim !== 'function') {
    throw new AuthFnConfigError('AuthFn verified caller reader requires a replayStore');
  }
  return async (request) => {
    try {
      const token = request.headers.get(ASSERTION_HEADER);
      if (!token) return { status: 'refused', reason: 'assertion-missing' };
      const callerHeaders = readCallerHeaders(request.headers);
      const routed = verifiedRoutingAssertions.get(request);
      // Always checked with this reader's own keys and skew, which can differ from the
      // middleware's. The handler may run past the window, so the times are the middleware's.
      const { payload: assertion, key } = verifyPayloadAndKey(
        token,
        cell.keyring,
        () => routed?.checkedAt ?? new Date(),
        skew
      );
      if (
        assertion.kind !== 'request'
        || assertion.audience !== cell.audience
        || assertion.regionId !== cell.regionId
        || (requestBindingOf(assertion) === 'legacy' && !acceptLegacyRequestBinding)
      ) {
        return { status: 'refused', reason: 'assertion-invalid' };
      }
      // The middleware already checked this request's body and claimed this nonce.
      const claimed = routed?.assertion.nonce === assertion.nonce;
      if (claimed) {
        assertUnexpired(assertion, skew, routed.claimedAt);
      } else {
        await assertAuthRequestBodyLimit(request, { maxBytes: maxBodyBytes });
        await validateRequestAssertion(assertion, request, cell.audience, key, acceptLegacyRequestBinding);
      }
      const signed = assertion.callerSha256;
      const caller = callerHeaders.length > 0 && signed === callerHeadersDigest(callerHeaders)
        ? decodeCallerHeaders(callerHeaders, assertion.identityKey)
        : null;
      // Refused before the claim, so an altered copy cannot use up the genuine request.
      if (!caller && (callerHeaders.length > 0 || signed !== undefined)) {
        return { status: 'refused', reason: 'caller-mismatch' };
      }
      if (!claimed) await claimAssertion(assertion, cell.replayStore, skew);
      return caller ? { status: 'verified', caller } : { status: 'none' };
    } catch (error) {
      return {
        status: 'refused',
        reason: error instanceof AuthFnRoutingAssertionInvalidError ? 'assertion-invalid' : 'unavailable'
      };
    }
  };
}

export interface AuthFnIdentityMoveCallbacks {
  quiesceSource(): Promise<void>;
  drainSource(): Promise<void>;
  copyToTarget(): Promise<void>;
  validateTarget(): Promise<void>;
  warmTarget(): Promise<void>;
  resumeTarget(): Promise<void>;
  resumeSource?(): Promise<void>;
}

/** Fences an identity with increasing epochs while migration side effects run. */
export async function moveAuthFnIdentityPlacement(
  directory: AuthFnIdentityPlacementDirectoryAdapter,
  input: {
    identityKey: string;
    sourceRegionId: string;
    targetRegionId: string;
    callbacks: AuthFnIdentityMoveCallbacks;
    now?: () => Date;
  }
): Promise<AuthFnIdentityPlacement> {
  const now = input.now ?? (() => new Date());
  const current = await directory.get(input.identityKey);
  if (!current || current.state !== 'active' || current.regionId !== input.sourceRegionId) {
    throw new AuthFnRegionMismatchError('Identity is not active in the migration source');
  }
  const moving: AuthFnIdentityPlacement = {
    ...current,
    epoch: current.epoch + 1,
    state: 'moving',
    movingToRegionId: input.targetRegionId,
    previousRegionId: input.sourceRegionId,
    updatedAt: now().toISOString()
  };
  const fenced = await directory.compareAndSet({
    identityKey: input.identityKey,
    expectedEpoch: current.epoch,
    expectedState: 'active',
    placement: moving
  });
  if (!fenced.updated) throw new AuthFnRegionMismatchError('Identity placement changed during migration');
  let targetResumeStarted = false;
  try {
    await input.callbacks.quiesceSource();
    await input.callbacks.drainSource();
    await input.callbacks.copyToTarget();
    await input.callbacks.validateTarget();
    await input.callbacks.warmTarget();
    targetResumeStarted = true;
    await input.callbacks.resumeTarget();
    const active: AuthFnIdentityPlacement = {
      identityKey: input.identityKey,
      regionId: input.targetRegionId,
      epoch: moving.epoch + 1,
      state: 'active',
      previousRegionId: input.sourceRegionId,
      updatedAt: now().toISOString()
    };
    const activationResult = await directory.compareAndSet({
      identityKey: input.identityKey,
      expectedEpoch: moving.epoch,
      expectedState: 'moving',
      placement: active
    });
    if (!activationResult.updated) throw new AuthFnRegionMismatchError('Identity placement changed before activation');
    return active;
  } catch (error) {
    if (targetResumeStarted) throw error;
    if (!input.callbacks.resumeSource) throw error;
    await input.callbacks.resumeSource();
    const rollback: AuthFnIdentityPlacement = {
      identityKey: input.identityKey,
      regionId: input.sourceRegionId,
      epoch: moving.epoch + 1,
      state: 'active',
      previousRegionId: input.targetRegionId,
      updatedAt: now().toISOString()
    };
    const rolledBack = await directory.compareAndSet({
      identityKey: input.identityKey,
      expectedEpoch: moving.epoch,
      expectedState: 'moving',
      placement: rollback
    });
    if (!rolledBack.updated) {
      throw new AuthFnRegionMismatchError('Identity placement rollback lost its compare-and-set race');
    }
    throw error;
  }
}

export async function tombstoneAuthFnIdentityPlacement(
  directory: AuthFnIdentityPlacementDirectoryAdapter,
  identityKey: string,
  now: () => Date = () => new Date()
): Promise<AuthFnIdentityPlacement | null> {
  const current = await directory.get(identityKey);
  if (!current || current.state === 'tombstoned') return current;
  const tombstoned: AuthFnIdentityPlacement = {
    ...current,
    epoch: current.epoch + 1,
    state: 'tombstoned',
    movingToRegionId: undefined,
    updatedAt: now().toISOString()
  };
  const result = await directory.compareAndSet({
    identityKey,
    expectedEpoch: current.epoch,
    expectedState: current.state,
    placement: tombstoned
  });
  if (!result.updated) throw new AuthFnRegionMismatchError('Identity placement changed before tombstoning');
  return tombstoned;
}

/** Fences an identity before destructive account deletion begins. */
export async function fenceAuthFnIdentityDeletion(
  directory: AuthFnIdentityPlacementDirectoryAdapter,
  identityKey: string,
  now: () => Date = () => new Date()
): Promise<AuthFnIdentityPlacement> {
  const current = await directory.get(identityKey);
  if (current?.state === 'deleting') {
    throw new AuthFnRegionMismatchError(
      'Identity placement is already fenced for account deletion',
      { deletionFenceAcquired: false }
    );
  }
  if (!current || current.state !== 'active') {
    throw new AuthFnRegionMismatchError(
      'Identity placement is not active before account deletion',
      { deletionFenceAcquired: false }
    );
  }
  const deleting: AuthFnIdentityPlacement = {
    ...current,
    epoch: current.epoch + 1,
    state: 'deleting',
    movingToRegionId: undefined,
    updatedAt: now().toISOString()
  };
  const result = await directory.compareAndSet({
    identityKey,
    expectedEpoch: current.epoch,
    expectedState: 'active',
    placement: deleting
  });
  if (!result.updated) {
    throw new AuthFnRegionMismatchError(
      'Identity placement changed while fencing account deletion',
      { deletionFenceAcquired: false }
    );
  }
  return deleting;
}

/** Finalizes a durable deletion fence after the account cascade succeeds. */
export async function finalizeAuthFnIdentityDeletion(
  directory: AuthFnIdentityPlacementDirectoryAdapter,
  identityKey: string,
  now: () => Date = () => new Date(),
  expectedFenceEpoch?: number
): Promise<AuthFnIdentityPlacement> {
  const current = await directory.get(identityKey);
  if (
    expectedFenceEpoch !== undefined
    && (current?.state !== 'deleting' || current.epoch !== expectedFenceEpoch)
  ) {
    throw new AuthFnRegionMismatchError('Owned deletion fence changed before finalization');
  }
  if (current?.state === 'tombstoned') return current;
  if (!current || current.state !== 'deleting') {
    throw new AuthFnRegionMismatchError('Identity placement is not fenced for account deletion');
  }
  const tombstoned: AuthFnIdentityPlacement = {
    ...current,
    epoch: current.epoch + 1,
    state: 'tombstoned',
    movingToRegionId: undefined,
    updatedAt: now().toISOString()
  };
  const result = await directory.compareAndSet({
    identityKey,
    expectedEpoch: current.epoch,
    expectedState: 'deleting',
    placement: tombstoned
  });
  if (!result.updated) {
    throw new AuthFnRegionMismatchError('Identity placement changed before deletion finalization');
  }
  return tombstoned;
}

/** Restores ownership when destructive account deletion aborts. */
export async function restoreAuthFnIdentityDeletion(
  directory: AuthFnIdentityPlacementDirectoryAdapter,
  identityKey: string,
  now: () => Date = () => new Date(),
  expectedFenceEpoch?: number
): Promise<AuthFnIdentityPlacement> {
  const current = await directory.get(identityKey);
  if (
    expectedFenceEpoch !== undefined
    && (current?.state !== 'deleting' || current.epoch !== expectedFenceEpoch)
  ) {
    throw new AuthFnRegionMismatchError('Owned deletion fence changed before rollback');
  }
  if (current?.state === 'active') return current;
  if (!current || current.state !== 'deleting') {
    throw new AuthFnRegionMismatchError('Identity placement is not fenced for account deletion');
  }
  const active: AuthFnIdentityPlacement = {
    ...current,
    epoch: current.epoch + 1,
    state: 'active',
    movingToRegionId: undefined,
    updatedAt: now().toISOString()
  };
  const result = await directory.compareAndSet({
    identityKey,
    expectedEpoch: current.epoch,
    expectedState: 'deleting',
    placement: active
  });
  if (!result.updated) {
    throw new AuthFnRegionMismatchError('Identity placement changed before deletion rollback');
  }
  return active;
}

function createMismatchAssertion(
  assertion: RoutingAssertion,
  placement: AuthFnIdentityPlacement,
  keyring: AuthFnRoutingKeyring,
  now: () => Date
): RoutingMismatchAssertion {
  const issuedAt = Math.floor(now().getTime() / 1000);
  return {
    kind: 'mismatch',
    keyId: keyring.active.keyId,
    identityKey: assertion.identityKey,
    requestId: assertion.requestId,
    receivedRegionId: assertion.regionId,
    receivedEpoch: assertion.epoch,
    expectedRegionId: placement.regionId,
    expectedEpoch: placement.epoch,
    executionStarted: false,
    issuedAt,
    expiresAt: issuedAt + 20,
    nonce: randomBytes(16).toString('base64url')
  };
}

async function createRequestAssertion(
  base: RoutingAssertionBase,
  request: Request,
  secret: string | Uint8Array,
  binding: AuthFnRoutingRequestBinding
): Promise<RoutingAssertion> {
  const bodyDigest = await requestBodyDigest(request);
  if (binding === 'legacy') {
    return {
      ...base,
      path: requestPathAndQuery(request),
      bodySha256: Buffer.from(bodyDigest).toString('base64url')
    };
  }
  return {
    ...base,
    bindingVersion: KEYED_REQUEST_BINDING_VERSION,
    requestMac: keyedRequestBinding(secret, {
      nonce: base.nonce,
      method: base.method,
      pathAndQuery: requestPathAndQuery(request),
      bodyDigest
    }).toString('base64url')
  };
}

function requestBindingOf(assertion: RoutingAssertion): AuthFnRoutingRequestBinding {
  return 'bindingVersion' in assertion ? 'keyed' : 'legacy';
}

/**
 * Verifies the audience, request ID, method, and the binding of path, query, and body. A legacy
 * assertion is accepted only while the cell still allows legacy gateways.
 */
async function validateRequestAssertion(
  assertion: RoutingAssertion,
  request: Request,
  audience: string,
  signingKey: AuthFnRoutingKeyring['active'],
  acceptLegacyRequestBinding: boolean
): Promise<void> {
  if (!('bindingVersion' in assertion) && !acceptLegacyRequestBinding) {
    throw new AuthFnRoutingAssertionInvalidError('Gateway routing assertion uses a retired request binding');
  }
  if (
    assertion.audience !== audience
    || assertion.requestId !== resolveRequestId(request)
    || assertion.method !== request.method
  ) {
    throw new AuthFnRoutingAssertionInvalidError('Gateway routing assertion does not match the request');
  }
  // The secret that verified the signature, copied before the body is read, so a keyring
  // changed or rotated in place meanwhile cannot drop or replace it.
  const secret = typeof signingKey.secret === 'string' ? signingKey.secret : Uint8Array.from(signingKey.secret);
  const bodyDigest = await requestBodyDigest(request);
  let matches: boolean;
  if ('bindingVersion' in assertion) {
    const expected = keyedRequestBinding(secret, {
      nonce: assertion.nonce,
      method: request.method,
      pathAndQuery: requestPathAndQuery(request),
      bodyDigest
    });
    const actual = Buffer.from(assertion.requestMac, 'base64url');
    matches = actual.length === expected.length && timingSafeEqual(actual, expected);
  } else {
    matches = assertion.path === requestPathAndQuery(request)
      && assertion.bodySha256 === Buffer.from(bodyDigest).toString('base64url');
  }
  if (!matches) {
    throw new AuthFnRoutingAssertionInvalidError('Gateway routing assertion does not match the request');
  }
}

/**
 * The keyed request binding: HMAC-SHA256 under a key derived from the routing key, over the
 * assertion nonce, method, path and query, and body digest. Without the routing key it reveals
 * nothing about the path, query, or body, and the nonce makes every binding distinct, so equal
 * requests cannot be linked. The TypeScript and Python packages compute it identically.
 */
function keyedRequestBinding(
  secret: string | Uint8Array,
  input: { nonce: string; method: string; pathAndQuery: string; bodyDigest: Uint8Array }
): Buffer {
  const bindingKey = createHmac('sha256', secret).update(KEYED_REQUEST_BINDING_LABEL).digest();
  const mac = createHmac('sha256', bindingKey).update(KEYED_REQUEST_BINDING_LABEL).update(Buffer.from([0]));
  for (const field of [input.nonce, input.method, input.pathAndQuery]) {
    mac.update(lengthPrefixed(Buffer.from(field, 'utf8')));
  }
  return mac.update(lengthPrefixed(Buffer.from(input.bodyDigest))).digest();
}

function lengthPrefixed(value: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(value.length);
  return Buffer.concat([length, value]);
}

function signPayload(payload: SignedRoutingPayload, keyring: AuthFnRoutingKeyring): string {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = createHmac('sha256', keyring.active.secret).update(encoded).digest('base64url');
  return `${encoded}.${signature}`;
}

function verifyPayload(
  token: string,
  keyring: AuthFnRoutingKeyring,
  now: () => Date,
  clockSkewSeconds = 0
): SignedRoutingPayload {
  return verifyPayloadAndKey(token, keyring, now, clockSkewSeconds).payload;
}

/** Verifies a signed routing payload and returns it with the keyring entry that signed it. */
function verifyPayloadAndKey(
  token: string,
  keyring: AuthFnRoutingKeyring,
  now: () => Date,
  clockSkewSeconds = 0
): { payload: SignedRoutingPayload; key: AuthFnRoutingKeyring['active'] } {
  const [encoded, signature, extra] = token.split('.');
  if (!encoded || !signature || extra) throw new AuthFnRoutingAssertionInvalidError();
  let payload: SignedRoutingPayload;
  try {
    payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SignedRoutingPayload;
  } catch {
    throw new AuthFnRoutingAssertionInvalidError();
  }
  if (!isSignedRoutingPayload(payload)) throw new AuthFnRoutingAssertionInvalidError();
  const key = [keyring.active, ...(keyring.previous ?? [])].find((candidate) => candidate.keyId === payload.keyId);
  if (!key) throw new AuthFnRoutingAssertionInvalidError('Gateway routing assertion key is unknown');
  const expected = createHmac('sha256', key.secret).update(encoded).digest();
  const actual = Buffer.from(signature, 'base64url');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new AuthFnRoutingAssertionInvalidError();
  }
  const current = Math.floor(now().getTime() / 1000);
  if (payload.issuedAt > current + clockSkewSeconds || payload.expiresAt < current - clockSkewSeconds) {
    throw new RoutingAssertionOutsideWindowError(payload.kind);
  }
  return { payload, key };
}

/** An authentic routing payload used outside its validity window. */
class RoutingAssertionOutsideWindowError extends AuthFnRoutingAssertionInvalidError {
  constructor(readonly kind: SignedRoutingPayload['kind']) {
    super('Gateway routing assertion is expired');
  }
}

/**
 * The headers that carry a verified caller to the cell: none when the resolver verified nothing,
 * and null when verification failed, the caller belongs to another routing identity, or a value
 * is missing or cannot be sent faithfully. A null refuses the request, so a partial caller is
 * never sent.
 */
function verifiedCallerHeaders(identity: AuthFnGatewayIdentity, identityKey: string): CallerHeaders | null {
  const caller = identity.verifiedCaller;
  if (caller === undefined) return [];
  if (!caller?.session || caller.identityKey !== identityKey) return null;
  const { actorId, credential, scopes } = caller.session;
  const encodedActorId = encodeCallerId(actorId);
  if (!encodedActorId) return null;
  const headers: [string, string][] = [[CALLER_IDENTITY_HEADER, encodedActorId]];
  if (credential !== undefined) {
    const encodedKeyId = credential?.type === 'api-key' ? encodeCallerId(credential.id) : null;
    if (!encodedKeyId) return null;
    headers.push([CALLER_KEY_ID_HEADER, encodedKeyId]);
  }
  if (!Array.isArray(scopes)) return null;
  // `for...of` also visits the holes of a sparse array, which `every` skips. Only the checked
  // values are sent.
  const sentScopes: string[] = [];
  for (const scope of scopes) {
    if (typeof scope !== 'string' || !SCOPE_TOKEN_PATTERN.test(scope)) return null;
    sentScopes.push(scope);
  }
  if (sentScopes.length > 0) headers.push([CALLER_SCOPES_HEADER, sentScopes.join(' ')]);
  return headers;
}

/** Every header under the caller prefix, in any spelling a backend could read as one of them. */
function readCallerHeaders(input: Headers): CallerHeaders {
  const headers: [string, string][] = [];
  input.forEach((value, key) => {
    if (gatewayHeaderName(key).startsWith(CALLER_HEADER_PREFIX)) headers.push([key.toLowerCase(), value]);
  });
  return headers;
}

/** SHA-256 over each caller header's name and value, length-prefixed, in name order. */
function callerHeadersDigest(callerHeaders: CallerHeaders): string {
  const digest = createHash('sha256');
  for (const header of [...callerHeaders].sort(([a], [b]) => (a < b ? -1 : 1))) {
    for (const field of header) digest.update(lengthPrefixed(Buffer.from(field, 'utf8')));
  }
  return digest.digest('base64url');
}

/** The caller `verifiedCallerHeaders` encoded; null when a value is not exactly its encoding. */
function decodeCallerHeaders(callerHeaders: CallerHeaders, identityKey: string): AuthFnGatewayVerifiedCaller | null {
  const values = new Map(callerHeaders);
  const keyId = values.get(CALLER_KEY_ID_HEADER);
  const scopes = values.get(CALLER_SCOPES_HEADER);
  try {
    const caller: AuthFnGatewayVerifiedCaller = {
      identityKey,
      session: {
        actorId: decodeURIComponent(values.get(CALLER_IDENTITY_HEADER) ?? ''),
        ...(keyId === undefined ? {} : { credential: { type: 'api-key', id: decodeURIComponent(keyId) } }),
        scopes: scopes === undefined ? [] : scopes.split(' ')
      }
    };
    const encoded = verifiedCallerHeaders({ identityKey, verifiedCaller: caller }, identityKey);
    return encoded && callerHeadersDigest(encoded) === callerHeadersDigest(callerHeaders) ? caller : null;
  } catch {
    // Not percent-encoded text.
    return null;
  }
}

/**
 * Whether AuthFn threw because it refused the credential, not because it could not check it.
 * Matched by code, so a verifier using another installed copy of the package counts too.
 */
function isRefusedCredential(error: unknown): boolean {
  return REFUSED_CREDENTIAL_CODES.has(readErrorCode(error));
}

/** Percent-encodes an ID so any text survives as a header value; null when it is not sendable text. */
function encodeCallerId(id: unknown): string | null {
  if (typeof id !== 'string' || !id.trim()) return null;
  try {
    return encodeURIComponent(id);
  } catch {
    // A lone surrogate has no encoding.
    return null;
  }
}

function withRoutingAssertion(
  request: Request,
  assertion: string,
  requestId: string,
  callerHeaders: CallerHeaders
): Request {
  const headers = strippedGatewayHeaders(request.headers);
  for (const [name, value] of callerHeaders) headers.set(name, value);
  headers.set(ASSERTION_HEADER, assertion);
  headers.set('x-request-id', requestId);
  return new Request(request.clone(), { headers });
}

function stripClientGatewayHeaders(request: Request): Request {
  return new Request(request.clone(), { headers: strippedGatewayHeaders(request.headers) });
}

/** Removes every header only the gateway may set: its routing fields and the caller identity. */
function strippedGatewayHeaders(input: Headers): Headers {
  const headers = new Headers(input);
  const keys: string[] = [];
  headers.forEach((_value, key) => keys.push(key));
  for (const key of keys) {
    const name = gatewayHeaderName(key);
    if (GATEWAY_OWNED_REQUEST_HEADER_PREFIXES.some((prefix) => name.startsWith(prefix))) headers.delete(key);
  }
  return headers;
}

/** CGI and WSGI backends read `_` and `-` in a header name as the same character. */
function gatewayHeaderName(key: string): string {
  return key.toLowerCase().replace(/_/g, '-');
}

/** Releases a body nobody will read, without waiting on the stream's cancel handler. */
function cancelBody(body: ReadableStream<Uint8Array> | null): void {
  if (!body || body.locked) return;
  void body.cancel().catch(() => undefined);
}

function stripInternalResponseHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  const keys: string[] = [];
  headers.forEach((_value, key) => keys.push(key));
  for (const key of keys) {
    if (key.toLowerCase().startsWith(INTERNAL_HEADER_PREFIX)) headers.delete(key);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

/** The raw SHA-256 of the request body; GET and HEAD bind an empty body. Never sent unkeyed by default. */
async function requestBodyDigest(request: Request): Promise<Buffer> {
  const body = request.method === 'GET' || request.method === 'HEAD'
    ? new Uint8Array()
    : new Uint8Array(await request.clone().arrayBuffer());
  return createHash('sha256').update(body).digest();
}

/**
 * The path and query the keyed binding covers: exactly the WHATWG serialization a Fetch request
 * holds and the router matches. A Python gateway forwards the same form.
 */
function requestPathAndQuery(request: Request): string {
  const url = new URL(request.url);
  return `${url.pathname}${url.search}`;
}

async function readDirectoryPlacement(
  directory: AuthFnIdentityPlacementDirectoryAdapter,
  identityKey: string,
  rejectUnreadable = false
): Promise<AuthFnIdentityPlacement | null> {
  let placement: AuthFnIdentityPlacement | null;
  try {
    const record = rejectUnreadable ? await directory.get(identityKey, { rejectUnreadable }) : await directory.get(identityKey);
    if (rejectUnreadable && record != null && !record) throw new AuthFnPlacementDirectoryUnavailableError();
    placement = record ? clonePlacement(record) : null;
  } catch {
    throw new AuthFnPlacementDirectoryUnavailableError();
  }
  assertPlacementIdentity(identityKey, placement);
  if (placement && rejectUnreadable) validatePlacement(placement, true);
  return placement;
}

function assertPlacementIdentity(identityKey: string, placement: AuthFnIdentityPlacement | null): void {
  if (placement && placement.identityKey !== identityKey) throw new PlacementIdentityMismatchError();
}

function requireActivePlacement(placement: AuthFnIdentityPlacement): AuthFnIdentityPlacement {
  if (placement.state === 'moving' || placement.state === 'deleting') {
    throw new AuthFnPlacementMovingError(undefined, { executionStarted: false });
  }
  if (placement.state !== 'active') throw new AuthFnRegionNotFoundError('Identity placement is not active');
  return placement;
}

function validatePlacement(placement: AuthFnIdentityPlacement, rejectUnreadable = false): void {
  if (
    typeof placement.identityKey !== 'string' || !placement.identityKey.trim()
    || typeof placement.regionId !== 'string' || !placement.regionId.trim()
    || !Number.isSafeInteger(placement.epoch)
    || placement.epoch < 1
    || !isPlacementState(placement.state)
    || (typeof placement.updatedAt !== 'string' && !(placement.updatedAt instanceof Date))
  ) {
    if (rejectUnreadable) throw new AuthFnPlacementDirectoryUnavailableError();
    throw new AuthFnValidationError('Identity placement is invalid');
  }
}

/**
 * Copies each field by name: object spread would drop one that a record's prototype provides.
 * The `satisfies` check fails to compile when the placement gains a field this does not copy.
 */
function clonePlacement(placement: AuthFnIdentityPlacement): AuthFnIdentityPlacement {
  const { movingToRegionId, previousRegionId, ...copy } = {
    identityKey: placement.identityKey,
    regionId: placement.regionId,
    epoch: placement.epoch,
    state: placement.state,
    movingToRegionId: placement.movingToRegionId,
    previousRegionId: placement.previousRegionId,
    updatedAt: placement.updatedAt
  } satisfies Record<keyof AuthFnIdentityPlacement, unknown>;
  return {
    ...copy,
    ...(movingToRegionId === undefined ? {} : { movingToRegionId }),
    ...(previousRegionId === undefined ? {} : { previousRegionId })
  };
}

function placementKey(identityKey: string): string {
  return `${PLACEMENT_KEY_PREFIX}${encodeURIComponent(identityKey)}`;
}

function serializePlacement(placement: AuthFnIdentityPlacement): string {
  return JSON.stringify(placement);
}

function parsePlacement(value: string | null | undefined): AuthFnIdentityPlacement | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<AuthFnIdentityPlacement>;
    if (
      typeof parsed.identityKey !== 'string'
      || typeof parsed.regionId !== 'string'
      || !Number.isSafeInteger(parsed.epoch)
      || !isPlacementState(parsed.state)
      || (typeof parsed.updatedAt !== 'string' && !(parsed.updatedAt instanceof Date))
    ) return null;
    const placement = parsed as AuthFnIdentityPlacement;
    validatePlacement(placement);
    return placement;
  } catch {
    return null;
  }
}

function isPlacementState(value: unknown): value is AuthFnIdentityPlacementState {
  return value === 'active' || value === 'moving' || value === 'deleting' || value === 'tombstoned';
}

function isSignedRoutingPayload(value: unknown): value is SignedRoutingPayload {
  if (!value || typeof value !== 'object') return false;
  const payload = value as Record<string, unknown>;
  if (
    typeof payload.keyId !== 'string'
    || typeof payload.issuedAt !== 'number'
    || !Number.isSafeInteger(payload.issuedAt)
    || typeof payload.expiresAt !== 'number'
    || !Number.isSafeInteger(payload.expiresAt)
    || typeof payload.nonce !== 'string'
    || payload.nonce.length < 16
    || (payload.expiresAt as number) < (payload.issuedAt as number)
    || (payload.expiresAt as number) - (payload.issuedAt as number) > 300
  ) return false;
  if (payload.kind === 'request') {
    const common = typeof payload.identityKey === 'string'
      && typeof payload.regionId === 'string'
      && typeof payload.epoch === 'number'
      && Number.isSafeInteger(payload.epoch)
      && (payload.epoch as number) >= 1
      && typeof payload.requestId === 'string'
      && typeof payload.method === 'string'
      && typeof payload.audience === 'string'
      && (payload.callerSha256 === undefined || typeof payload.callerSha256 === 'string');
    if (!common) return false;
    // Exactly one binding: a keyed assertion carries no clear path or body digest, and a
    // legacy one carries no binding version.
    if ('bindingVersion' in payload) {
      return payload.bindingVersion === KEYED_REQUEST_BINDING_VERSION
        && typeof payload.requestMac === 'string'
        && !('path' in payload)
        && !('bodySha256' in payload);
    }
    return !('requestMac' in payload)
      && typeof payload.path === 'string'
      && typeof payload.bodySha256 === 'string';
  }
  if (payload.kind === 'mismatch') {
    return typeof payload.identityKey === 'string'
      && typeof payload.requestId === 'string'
      && typeof payload.receivedRegionId === 'string'
      && typeof payload.receivedEpoch === 'number'
      && Number.isSafeInteger(payload.receivedEpoch)
      && typeof payload.expectedRegionId === 'string'
      && typeof payload.expectedEpoch === 'number'
      && Number.isSafeInteger(payload.expectedEpoch)
      && payload.executionStarted === false;
  }
  return false;
}

function stripBasePath(path: string, basePath: string): string {
  const normalizedBase = normalizeBasePath(basePath);
  if (normalizedBase === '/') return path;
  return path === normalizedBase || path.startsWith(`${normalizedBase}/`)
    ? path.slice(normalizedBase.length) || '/'
    : path;
}

function normalizeBasePath(basePath: string): string {
  const normalized = basePath.length > 1 && basePath.endsWith('/')
    ? basePath.slice(0, -1)
    : basePath;
  if (!normalized.startsWith('/') || normalized.includes('?') || normalized.includes('#')) {
    throw new AuthFnConfigError('AuthFn basePath must be an absolute URL path');
  }
  return normalized;
}

function normalizeAuthority(authority: string): string {
  try {
    return new URL(authority).origin;
  } catch {
    throw new AuthFnConfigError('AuthFn publicAuthority must be a valid origin');
  }
}

function validateKeyring(keyring: AuthFnRoutingKeyring): void {
  const keys = [keyring.active, ...(keyring.previous ?? [])];
  const ids = new Set<string>();
  for (const key of keys) {
    const byteLength = typeof key.secret === 'string'
      ? Buffer.byteLength(key.secret)
      : key.secret.byteLength;
    if (!key.keyId.trim() || byteLength < 32) {
      throw new AuthFnConfigError('AuthFn routing keys require a keyId and at least 32 bytes of secret material');
    }
    if (ids.has(key.keyId)) {
      throw new AuthFnConfigError('AuthFn routing key IDs must be unique');
    }
    ids.add(key.keyId);
  }
}

async function emit<TTarget>(
  options: AuthFnCanonicalGatewayOptions<TTarget>,
  request: Request,
  type: AuthFnEventInput['type'],
  metadata: Record<string, unknown>
): Promise<void> {
  try {
    const { outcome, ...eventMetadata } = metadata;
    await options.onEvent?.({
      type,
      requestId: resolveRequestId(request),
      outcome: typeof outcome === 'string' ? outcome : undefined,
      metadata: eventMetadata
    });
  } catch {
    // Routing correctness must not depend on telemetry availability.
  }
}

function readErrorCode(error: unknown): string {
  if (!error || typeof error !== 'object') return 'AUTHFN_INTERNAL_ERROR';
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : 'AUTHFN_INTERNAL_ERROR';
}
