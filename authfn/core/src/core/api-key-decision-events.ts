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
 * key, and holds no secret, hash, operation key or reservation.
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
   * The request's ID when it is hexadecimal or a UUID, with or without `req_` before it; otherwise `req_` and a hash of
   * it, also for one that shares 8 digits in a row with the key or the operation key. A new ID for one that repeats it.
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
 * A client can choose the ID of its request. LogFn refuses an event with an ID that has other characters or looks like
 * a credential, so a client could hide its refusals that way. The hash is not that of the bare ID: a key's stored hash
 * is, and an ID can be a key.
 */
function correlationId(requestId: string, presented: readonly unknown[]): string {
  // An ID that is passed on has only hexadecimal digits to tell, so no other spelling of the same ones gets through.
  const digits = (text: string) => text.toLowerCase().replace(/^req_/, '').replace(/[^0-9a-z]/g, '');
  const id = digits(requestId);
  const others = presented.flatMap((text) => typeof text === 'string' ? [digits(text)] : []);
  if (others.includes(id)) return createRequestId();
  // The form comes first: nothing limits the length of an ID that a host passes on from its own endpoint.
  return /^(?:req_)?[0-9a-f-]{8,36}$/.test(requestId) && !others.some((other) => shareDigits(id, other))
    ? requestId
    : `req_${createHash('sha256').update(`authfn:request-id:${requestId}`).digest('hex').slice(0, 32)}`;
}

/** Whether 8 characters in a row of one are in the other, or all of a shorter one. */
function shareDigits(id: string, other: string): boolean {
  const length = Math.min(8, id.length, other.length);
  for (let start = 0; length > 0 && start + length <= id.length; start += 1) {
    if (other.includes(id.slice(start, start + length))) return true;
  }
  return false;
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
