import {
  AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS,
  askInTime,
  assertRootApiKeyScope,
  verifyApiKey,
  type ApiKeyVerification,
  type RootApiKeyScope
} from './api-keys.js';
import {
  AuthFnApiKeyRevokedError,
  AuthFnConfigError,
  AuthFnConflictError,
  AuthFnError,
  AuthFnRateLimitedError,
  AuthFnUnauthenticatedError
} from './errors.js';
import { isGatewayRequestHeader, type AuthFnGatewayAdmission } from './gateway-protected-routes.js';
import { eventRequestId } from './observability.js';
import type { AuthFnRuntimeConfig } from '../types.js';

/** Longest the whole evaluation of a request is awaited; past it the request is refused, and a late answer is ignored. */
export const AUTHFN_GATEWAY_KEY_ADMISSION_TIMEOUT_MS = 5_000;

/** Stands where a root key's ID would, in events and for `apiKeyAdmission`. An ID that AuthFn makes starts with `key_`. */
export const AUTHFN_GATEWAY_VERIFIER_ID = 'gateway';

const HEADER_NAME = /^[a-z0-9-]+$/;
// A repeated header arrives joined with `, `: the space makes it malformed.
const KEY = /^[\x21-\x7e]{1,4096}$/;
const AUTHORIZATION = /^(?:bearer|api-key) +([^ ]+)$/i;

type VerifierConfig = Parameters<typeof verifyApiKey>[0];

export interface AuthFnGatewayKeyAdmissionOptions {
  /**
   * The headers a client may present its key in; `['authorization']` by default. A request must
   * use exactly one of them. `authorization` takes `Bearer <key>` or `Api-Key <key>`, any other
   * header the key alone. None of them reaches the backend.
   */
  headers?: readonly string[];
  /** The keys the gateway accepts: the whole installation (the default), or one tenant's. */
  rootScope?: RootApiKeyScope;
}

/**
 * An `admit` for `protectedRoutes` that lets a request through when `verifyApiKey` finds its API
 * key allowed. It verifies in this process, with the `config` of the server that issued the keys,
 * and runs `config.apiKeyAdmission` (such as the step `createApiKeyRateLimitAdmission` makes) as
 * part of that one verification. Without that step no limit is enforced. A failure or a late
 * answer refuses the request.
 */
export function createAuthFnGatewayKeyAdmission(
  config: VerifierConfig & Pick<AuthFnRuntimeConfig, 'apiKeyRateLimit'>,
  options: AuthFnGatewayKeyAdmissionOptions = {}
): AuthFnGatewayAdmission {
  const hasScope = 'rootScope' in options;
  const { headers = ['authorization'], rootScope: given, ...unknown } = options;
  if (Object.keys(unknown).length > 0) throw invalid('takes only headers and rootScope');
  if (typeof config?.database?.findOne !== 'function') throw invalid('needs the database that holds the keys');
  // Kept from here on, so that limits cannot stop applying while the gateway runs.
  const { apiKeyAdmission } = config;
  if (apiKeyAdmission !== undefined && typeof apiKeyAdmission !== 'function') {
    throw invalid('needs apiKeyAdmission to be a function');
  }
  if (config.apiKeyRateLimit && !apiKeyAdmission) {
    throw invalid('needs the apiKeyAdmission step that enforces apiKeyRateLimit');
  }
  const names = Array.isArray(headers) ? headers.map((name) => String(name).toLowerCase()) : [];
  if (names.length === 0 || new Set(names).size < names.length || !names.every((name) => HEADER_NAME.test(name))) {
    throw invalid('needs headers to be a list of different header names');
  }
  // `x-request-id`, for one, is logged and sent back.
  if (names.some(isGatewayRequestHeader)) throw invalid('cannot read a key from a header the gateway sets or removes');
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

  return async ({ request }) => {
    const key = readKey(request.headers, names);
    // The same answer as for an unknown key.
    if (key === null) throw new AuthFnUnauthenticatedError();
    const start = performance.now();
    const verification = await askInTime(() => {
      // Read by name: a spread would lose a namespace that the config inherits.
      const { database, namespace, scopes, observability, apiKeyVerificationCache } = config;
      const timed = {
        database, namespace, scopes, observability, apiKeyVerificationCache,
        // The step starts only while all of its own time still fits, so that it does not go on counting for a refused request.
        apiKeyAdmission: apiKeyAdmission && ((check: Parameters<typeof apiKeyAdmission>[0]) => {
          const left = AUTHFN_GATEWAY_KEY_ADMISSION_TIMEOUT_MS - (performance.now() - start);
          if (left <= AUTHFN_API_KEY_ADMISSION_TIMEOUT_MS) throw new Error('Too late');
          return apiKeyAdmission(check);
        })
      } satisfies Record<keyof VerifierConfig, unknown>;
      return verifyApiKey(timed, verifier, key, { requestId: eventRequestId(request) });
    }, 'The API key could not be verified', AUTHFN_GATEWAY_KEY_ADMISSION_TIMEOUT_MS);
    if (verification.code !== 'allowed') throw refusalOf(verification);
    return { admitted: true, dropHeaders: [...names] };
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
function refusalOf(verification: Exclude<ApiKeyVerification, { code: 'allowed' }>): AuthFnError {
  switch (verification.code) {
    case 'invalid':
      return new AuthFnUnauthenticatedError();
    case 'revoked':
      return new AuthFnApiKeyRevokedError();
    case 'disabled':
      return new AuthFnError('AUTHFN_API_KEY_DISABLED', 'API key is disabled', { status: 401 });
    case 'expired':
      return new AuthFnError('AUTHFN_API_KEY_EXPIRED', 'API key has expired', { status: 401 });
    case 'rate_limited': {
      const { retryAfterSeconds, rateLimit } = verification;
      return new AuthFnRateLimitedError(undefined, { retryAfterSeconds, rateLimit });
    }
    case 'usage_exceeded':
      return new AuthFnError('AUTHFN_USAGE_EXCEEDED', 'The usage allowed for this API key is used up', { status: 429 });
    // Only from a step of the host: the gateway passes no operation key.
    case 'operation_repeated':
      return new AuthFnConflictError('This operation was admitted before');
  }
}

function invalid(problem: string): AuthFnConfigError {
  return new AuthFnConfigError(`AuthFn gateway key admission ${problem}`);
}
