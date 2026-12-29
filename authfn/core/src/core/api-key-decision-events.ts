import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { createRequestId } from '../http/envelopes.js';
import type { AuthFnRuntimeConfig } from '../types.js';
import type { ApiKeyVerification } from './api-keys.js';
import { AuthFnConfigError } from './errors.js';

/** The part of a check that decided. For an allowed key, the last one that AuthFn knows to have passed. */
export type ApiKeyDecisionStage = 'verify' | 'request_limit' | 'quota';

type ApiKeyRefusal = Exclude<ApiKeyVerification['code'], 'allowed'>;

/** The stage and category of each refusal. LogFn's name for a used-up quota differs from AuthFn's. */
const REFUSALS = {
  invalid: ['verify', 'invalid_key'],
  disabled: ['verify', 'disabled_key'],
  expired: ['verify', 'expired_key'],
  revoked: ['verify', 'revoked_key'],
  rate_limited: ['request_limit', 'rate_limited'],
  usage_exceeded: ['quota', 'quota_exceeded'],
  operation_repeated: ['quota', 'operation_repeated']
} as const satisfies Record<ApiKeyRefusal, readonly [ApiKeyDecisionStage, string]>;

/**
 * The answer of one `verifyApiKey` call as LogFn's key-decision event, version 1. It names no owner, tenant or root
 * key, and holds no secret, hash of a key, operation key or reservation.
 */
export interface ApiKeyDecisionEvent {
  version: '1';
  eventType: 'logfn.key_decision';
  stage: ApiKeyDecisionStage;
  decision: 'allow' | 'deny';
  category: 'allowed' | typeof REFUSALS[ApiKeyRefusal][1];
  /** As `toISOString` writes it. */
  timestamp: string;
  /**
   * `req_` and a hash of the request's ID, never that ID itself. A new ID for one that repeats the key or the operation key.
   */
  correlation: { requestId: string };
  /** `keyId` is left out for `invalid_key`. */
  identity: { keyId?: string };
}

type Listener = NonNullable<AuthFnRuntimeConfig['onApiKeyDecision']>;

/**
 * Marks the `admitted` of AuthFn's rate limit step, so that the event can name that stage. A step that passes the
 * answer on, or a spread of it, keeps it.
 * @internal
 */
export const WITHIN_LIMIT = Symbol.for('authfn.apiKeyAdmission.withinLimit');

/** @internal */
export function readApiKeyDecisionListener({ onApiKeyDecision }: Pick<AuthFnRuntimeConfig, 'onApiKeyDecision'>): Listener | undefined {
  if (onApiKeyDecision === undefined || typeof onApiKeyDecision === 'function') return onApiKeyDecision;
  throw new AuthFnConfigError('onApiKeyDecision must be a function', { option: 'onApiKeyDecision' });
}

/**
 * The last stage that an answer of the admission step is known to have passed. It holds usage, or says that the key has
 * no quota, only when the quota was asked. The answer can be the host's own, so nothing here runs its code: a proxy is
 * not asked, and of any other object only an own property.
 * @internal
 */
export function readPassedStage(answer: object, askedQuota: boolean): ApiKeyDecisionStage {
  if (askedQuota) return 'quota';
  const marked = !types.isProxy(answer) && Object.prototype.hasOwnProperty.call(answer, WITHIN_LIMIT);
  return marked ? 'request_limit' : 'verify';
}

/** @internal */
export function describeApiKeyDecision(
  verification: ApiKeyVerification,
  passed: ApiKeyDecisionStage,
  requestId: string,
  /** What the client presented and no event may hold. */
  presented: readonly unknown[]
): ApiKeyDecisionEvent {
  const { code } = verification;
  const [stage, category] = code === 'allowed' ? [passed, code] as const : REFUSALS[code];
  return {
    version: '1',
    eventType: 'logfn.key_decision',
    stage,
    decision: code === 'allowed' ? 'allow' : 'deny',
    category,
    timestamp: new Date().toISOString(),
    correlation: { requestId: correlationId(requestId, presented) },
    identity: verification.code === 'invalid' ? {} : { keyId: verification.key.keyId }
  };
}

/**
 * A client can choose the ID of its request, and can write a key or an operation key into it in any form. So the event
 * holds only a hash of it, which LogFn accepts whatever the ID is. It is not that of the bare ID: a key's stored hash is,
 * and an ID can be a key. One that repeats what the client presented gets a new ID, because a short operation key could
 * be guessed from its hash.
 */
function correlationId(requestId: string, presented: readonly unknown[]): string {
  const bare = (text: string) => text.toLowerCase().replace(/^req_/, '');
  const letters = (text: string) => bare(text).replace(/[^0-9a-z]/g, '');
  const id = letters(requestId);
  const repeats = presented.some((text) => typeof text === 'string'
    && (bare(text) === bare(requestId) || (id !== '' && letters(text) === id)));
  return repeats
    ? createRequestId()
    : `req_${createHash('sha256').update(`authfn:request-id:${requestId}`).digest('hex').slice(0, 32)}`;
}

// Each promise is watched once: a listener may return the same one every time, and it may never settle. Another object
// with a `then` can stand for other work each time.
const watched = new WeakSet<Promise<unknown>>();

/**
 * Hands a decision to the host. It never throws and waits for nothing, and a promise that the host's function returns
 * may reject.
 * @internal
 */
export function reportApiKeyDecision(listener: Listener, describe: () => ApiKeyDecisionEvent): void {
  try {
    const result: unknown = listener(describe());
    if (result instanceof Promise) {
      if (watched.has(result)) return;
      watched.add(result);
    }
    void settle(result);
  } catch {
    // The decision stands.
  }
}

async function settle(result: unknown): Promise<void> {
  try {
    await result;
  } catch {
    // The decision stands.
  }
}
