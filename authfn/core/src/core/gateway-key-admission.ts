import {
  AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS,
  askInTime,
  assertOperationKey,
  assertRootApiKeyScope,
  cancelApiKeyUsage,
  commitApiKeyUsage,
  verifyApiKey,
  type ApiKeyAdmission,
  type ApiKeyPolicyCheck,
  type ApiKeyPolicyDecision,
  type ApiKeyPolicyDenial,
  type ApiKeyVerification,
  type RootApiKeyScope
} from './api-keys.js';
import {
  AuthFnApiKeyRevokedError,
  AuthFnConfigError,
  AuthFnConflictError,
  AuthFnError,
  AuthFnRateLimitedError,
  AuthFnUnauthenticatedError,
  AuthFnValidationError
} from './errors.js';
import {
  isGatewayRequestHeader,
  withoutHeaders,
  type AuthFnGatewayAdmission,
  type AuthFnGatewayAdmissionResult
} from './gateway-protected-routes.js';
import { eventRequestId } from './observability.js';
import type { AuthFnRuntimeConfig } from '../types.js';

/** Longest the whole evaluation of a request is awaited; past it the request is refused, and a late answer is ignored. */
export const AUTHFN_GATEWAY_KEY_ADMISSION_TIMEOUT_MS = 5_000;

/** The header with the client's name for its operation, without `operationKeyHeader`. */
export const AUTHFN_GATEWAY_OPERATION_KEY_HEADER = 'idempotency-key';

/** Stands where a root key's ID would, in events and for `apiKeyAdmission`. An ID that AuthFn makes starts with `key_`. */
export const AUTHFN_GATEWAY_VERIFIER_ID = 'gateway';

const HEADER_NAME = /^[a-z0-9-]+$/;
// A repeated header arrives joined with `, `: the space makes it malformed.
const KEY = /^[\x21-\x7e]{1,4096}$/;
const AUTHORIZATION = /^(?:bearer|api-key) +([^ ]+)$/i;

type VerifierConfig = Parameters<typeof verifyApiKey>[0];

/** What a gateway's policy decides about. */
export interface AuthFnGatewayKeyPolicyInput {
  /** The key, which may act now, and its scopes. */
  verification: ApiKeyPolicyCheck;
  /** The request as `admit` gets it, without the headers that can hold the key. */
  request: Request;
  /** The address of the connection, from `protectedRoutes.peerAddress`; null when it is unknown. */
  peerAddress: string | null;
  /** What the route declares; null for a route that declares no permission. */
  action: { permission: string; apiId: string } | null;
}

export interface AuthFnGatewayKeyAdmissionOptions {
  /**
   * The headers a client may present its key in; `['authorization']` by default. A request must
   * use exactly one of them. `authorization` takes `Bearer <key>` or `Api-Key <key>`, any other
   * header the key alone. None of them reaches the backend.
   */
  headers?: readonly string[];
  /** The keys the gateway accepts: the whole installation (the default), or one tenant's. */
  rootScope?: RootApiKeyScope;
  /**
   * The header a client may name its operation in, so that a retry is not charged twice; `idempotency-key` by
   * default. It holds an operation key as `verifyApiKey` takes it, without a comma. It is only read: the backend gets
   * the header as it came. `false`: none is read.
   */
  operationKeyHeader?: string | false;
  /**
   * Asked once about every request with a key that may act, on routes with and without a `permission`, before
   * `apiKeyAdmission`, so that a refused request is not counted and holds nothing. The client of a refused one gets
   * `AUTHFN_FORBIDDEN` (403), whatever the reason. A policy that fails, takes longer than 3 seconds or could not decide
   * refuses with `AUTHFN_INTERNAL_ERROR` (500). Without it, a route that declares a `permission` refuses every request.
   */
  policy?: (input: AuthFnGatewayKeyPolicyInput) => ApiKeyPolicyDecision | Promise<ApiKeyPolicyDecision>;
}

/**
 * An `admit` for `protectedRoutes` that lets a request through when `verifyApiKey` finds its API
 * key allowed. It verifies in this process, with the `config` of the server that issued the keys,
 * and runs `config.apiKeyAdmission` (such as the step `createApiKeyRateLimitAdmission` makes) as
 * part of that one verification. Without that step no limit is enforced. A failure or a late
 * answer refuses the request. Usage that the step of `createApiKeyQuotaAdmission` reserved is
 * counted when the backend answers with 2xx or 3xx, and when the client leaves after the gateway
 * has called the backend and before that answers or fails. It is given back when the backend
 * answers otherwise or fails, and when the backend was not called.
 */
export function createAuthFnGatewayKeyAdmission(
  config: VerifierConfig & Pick<AuthFnRuntimeConfig, 'apiKeyRateLimit'>,
  options: AuthFnGatewayKeyAdmissionOptions = {}
): AuthFnGatewayAdmission {
  const hasScope = 'rootScope' in options;
  const { headers = ['authorization'], rootScope: given, operationKeyHeader = AUTHFN_GATEWAY_OPERATION_KEY_HEADER, policy, ...unknown } = options;
  if (Object.keys(unknown).length > 0) throw invalid('takes only headers, rootScope, operationKeyHeader and policy');
  if ('policy' in options && typeof policy !== 'function') throw invalid('needs policy to be left out or a function');
  if (typeof config?.database?.findOne !== 'function') throw invalid('needs the database that holds the keys');
  // Kept from here on, so that limits cannot stop applying while the gateway runs.
  const { apiKeyAdmission } = config;
  if (apiKeyAdmission !== undefined && typeof apiKeyAdmission !== 'function') {
    throw invalid('needs apiKeyAdmission to be a function');
  }
  const settle = apiKeyAdmission?.settle;
  if (settle !== undefined && typeof settle !== 'function') throw invalid('needs the settle of apiKeyAdmission to be a function');
  if (config.apiKeyRateLimit && !apiKeyAdmission) {
    throw invalid('needs the apiKeyAdmission step that enforces apiKeyRateLimit');
  }
  const names = Array.isArray(headers) ? headers.map((name) => String(name).toLowerCase()) : [];
  if (names.length === 0 || new Set(names).size < names.length || !names.every((name) => HEADER_NAME.test(name))) {
    throw invalid('needs headers to be a list of different header names');
  }
  // `x-request-id`, for one, is logged and sent back.
  if (names.some(isGatewayRequestHeader)) throw invalid('cannot read a key from a header the gateway sets or removes');
  const operationHeader = operationKeyHeader === false ? null : typeof operationKeyHeader === 'string' ? operationKeyHeader.toLowerCase() : '';
  if (operationHeader !== null && (!HEADER_NAME.test(operationHeader) || names.includes(operationHeader) || isGatewayRequestHeader(operationHeader))) {
    throw invalid('needs operationKeyHeader to be false or a header that holds no key and that the gateway neither sets nor removes');
  }
  // A tenant that was looked up and not found must not open the whole installation.
  if (given === undefined && hasScope) throw invalid('needs rootScope to be left out or set');
  let rootScope: RootApiKeyScope = { type: 'installation' };
  try {
    if (given !== undefined) {
      assertRootApiKeyScope(given);
      rootScope = { ...given };
      assertRootApiKeyScope(rootScope);
    }
  } catch {
    throw invalid('needs rootScope to be the installation or one tenant');
  }
  // Fixed here, so nothing in a request can choose whose keys are accepted.
  const verifier = { keyId: AUTHFN_GATEWAY_VERIFIER_ID, rootScope };

  return async ({ request, route, peerAddress }) => {
    // Nobody would check it. The gateway answers 500.
    if (!policy && route?.permission !== undefined) throw new Error('The route needs a policy');
    const key = readKey(request.headers, names);
    // The same answer as for an unknown key.
    if (key === null) throw new AuthFnUnauthenticatedError();
    const operationKey = operationHeader === null ? undefined : request.headers.get(operationHeader) ?? undefined;
    // Here, because `askInTime` hides what it was.
    assertOperationKey(operationKey);
    // Headers sent twice arrive joined with a comma, and the space after it is lost when the second one is empty.
    if (operationKey?.includes(',')) {
      throw new AuthFnValidationError('The header with the operation key must be sent once, without a comma', { field: 'operationKey' });
    }
    const start = performance.now();
    let stored: Pick<VerifierConfig, 'database' | 'namespace'>;
    const verification = await askInTime(() => {
      // Read by name: a spread would lose a namespace that the config inherits.
      const { database, namespace, scopes, observability, apiKeyVerificationCache } = config;
      stored = { database, namespace };
      const timed = {
        database, namespace, scopes, observability, apiKeyVerificationCache,
        // The step starts only while all of its own time still fits, so that it does not go on counting for a refused request.
        apiKeyAdmission: apiKeyAdmission && ((check: Parameters<typeof apiKeyAdmission>[0]) => {
          const left = AUTHFN_GATEWAY_KEY_ADMISSION_TIMEOUT_MS - (performance.now() - start);
          if (left <= AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS) throw new Error('Too late');
          return apiKeyAdmission(check);
        })
      } satisfies Record<keyof VerifierConfig, unknown>;
      const asked = {
        requestId: eventRequestId(request),
        operationKey,
        // Read right before the key is marked as used: by the deadline the request has been refused, so nothing may be written for it.
        now: () => {
          if (performance.now() - start >= AUTHFN_GATEWAY_KEY_ADMISSION_TIMEOUT_MS) throw new Error('Too late');
          return new Date();
        }
      };
      if (!policy) return verifyApiKey(timed, verifier, key, asked);
      const { method, url, headers: sent } = request;
      const { permission, apiId } = route;
      return verifyApiKey(timed, verifier, key, {
        ...asked,
        policy: (found) => policy({
          verification: found,
          request: new Request(url, { method, headers: withoutHeaders(sent, names) }),
          peerAddress: peerAddress ?? null,
          action: permission !== undefined && apiId !== undefined ? { permission, apiId } : null
        })
      });
    }, 'The API key could not be verified', AUTHFN_GATEWAY_KEY_ADMISSION_TIMEOUT_MS);
    if (verification.code !== 'allowed') throw refusalOf(verification);
    const { key: { keyId }, reservation } = verification;
    const admitted: AuthFnGatewayAdmissionResult = { admitted: true, dropHeaders: [...names] };
    if (!reservation) return admitted;
    return {
      ...admitted,
      onOutcome: async (outcome, deadline) => {
        // A client that hangs up is charged: otherwise it could have work done for nothing whenever it needs no answer.
        const counts = outcome.type === 'abandoned' || (outcome.type === 'answered' && outcome.status >= 200 && outcome.status < 400);
        const inTime: ApiKeyAdmission['settle'] = settle && ((action, key, id, until) =>
          // The gateway's own, when reading the key took most of the time. Without it this is no number, and the quota step fails.
          settle.call(apiKeyAdmission, action, key, id, Math.min(until, deadline)));
        const step = apiKeyAdmission && Object.assign(apiKeyAdmission.bind(null), { settle: inTime });
        const { code } = await (counts ? commitApiKeyUsage : cancelApiKeyUsage)(
          { ...stored, apiKeyAdmission: step }, verifier, { keyId, reservationId: reservation.id }
        );
        if (code !== (counts ? 'committed' : 'ended')) {
          throw Object.assign(new Error('The usage was not settled'), { code: `AUTHFN_USAGE_${code.toUpperCase()}` });
        }
      }
    };
  };
}

/** Null unless exactly one of the headers is there, with one well-formed key. */
function readKey(headers: Headers, names: readonly string[]): string | null {
  const present = names.filter((name) => headers.has(name));
  if (present.length !== 1) return null;
  const value = headers.get(present[0]!)!;
  const key = present[0] === 'authorization' ? AUTHORIZATION.exec(value)?.[1] : value;
  return key !== undefined && KEY.test(key) ? key : null;
}

/** What the client is told. Only the holder of a key's secret gets past `invalid`, and no answer names the key or its owner. */
function refusalOf(verification: Exclude<ApiKeyVerification, { code: 'allowed' }> | ApiKeyPolicyDenial): AuthFnError {
  switch (verification.code) {
    case 'invalid':
      return new AuthFnUnauthenticatedError();
    case 'revoked':
      return new AuthFnApiKeyRevokedError();
    case 'disabled':
      return new AuthFnError('AUTHFN_API_KEY_DISABLED', 'API key is disabled', { status: 401 });
    case 'expired':
      return new AuthFnError('AUTHFN_API_KEY_EXPIRED', 'API key has expired', { status: 401 });
    case 'policy_denied':
      return new AuthFnError('AUTHFN_FORBIDDEN', 'This request is not allowed', { status: 403 });
    case 'rate_limited': {
      const { retryAfterSeconds, rateLimit } = verification;
      return new AuthFnRateLimitedError(undefined, { retryAfterSeconds, rateLimit });
    }
    case 'usage_exceeded':
      return new AuthFnError('AUTHFN_USAGE_EXCEEDED', 'The usage allowed for this API key is used up', { status: 429 });
    case 'operation_repeated':
      return new AuthFnConflictError('This operation was admitted before', { state: verification.state });
  }
}

function invalid(problem: string): AuthFnConfigError {
  return new AuthFnConfigError(`AuthFn gateway key admission ${problem}`);
}
