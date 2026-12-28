import {
  SecFnConfigError,
  SecFnValidationError,
  type ClientAddressRequest,
  type ClientAddressResolver,
} from "@secfn/core";
import { readId, type KeyIpPolicyScope, type KeyIpPolicyService } from "./key-ip-policy.js";

/** What this evaluation reads of an AuthFn `ApiKeyVerification`, which satisfies it as it is. */
export type KeyPolicyVerification =
  | { readonly code: "allowed"; readonly key: { readonly keyId: string }; readonly scopes: readonly string[] }
  | {
      readonly code: "disabled" | "expired" | "revoked" | "rate_limited" | "usage_exceeded" | "operation_repeated";
      readonly key: { readonly keyId: string };
    }
  | { readonly code: "invalid" };

/** The sources of everything a decision rests on. They are connected once, so a call cannot bring its own values. */
export interface KeyPolicyEvaluatorConfig<TRequest> {
  /**
   * The one owner of every IP policy this evaluator reads, for keys and APIs alike: a fixed ID of this installation,
   * the `owner` its policies were stored under. An API's policy so applies to the keys of every tenant.
   */
  readonly installation: string;
  /**
   * Reads the key from the request and returns what AuthFn's `verifyApiKey` found, unchanged. Authenticate the root key
   * here too, on every call: `verifyApiKey` does not check whether it may still act.
   */
  readonly verify: (request: TRequest) => Promise<KeyPolicyVerification>;
  /** AuthFn's `hasScopes`: whether the scopes of a key cover a needed one. */
  readonly hasScopes: (granted: { scopes: string[] }, needed: string) => boolean;
  /** What `createClientAddressResolver` returned. */
  readonly clientAddress: ClientAddressResolver;
  /** The address of the request's connection, as the transport reports it, and its headers. */
  readonly connection: (request: TRequest) => ClientAddressRequest;
  readonly ipPolicies: Pick<KeyIpPolicyService, "check">;
  /** Where to report each decision. Without it nothing is reported. */
  readonly events?: KeyPolicyEvents<TRequest>;
}

export interface KeyPolicyEvents<TRequest> {
  /** The service's own ID for the request, which LogFn requires. Not a header the client sent. */
  readonly requestId: (request: TRequest) => string;
  /**
   * Gets one event for each decision. It is not awaited, and its failure is ignored, so it cannot change the decision.
   * What it does before it returns still runs inside the evaluation.
   */
  readonly emit: (event: KeyPolicyEvent) => unknown;
}

/** What the request wants to do. Both are the service's own names for it, not values the client sends. */
export interface KeyPolicyAction {
  /** One concrete AuthFn scope, `<owner>:<action>`. */
  readonly permission: string;
  readonly apiId: string;
}

/**
 * Every category of a denial, with the stage that made it. The stages, and the categories LogFn's key-decision event
 * names as well, have the same spelling there.
 */
export const KEY_POLICY_DENIAL_STAGES = Object.freeze({
  invalid_key: "verify",
  disabled_key: "verify",
  expired_key: "verify",
  revoked_key: "verify",
  /** AuthFn's `apiKeyAdmission` step refused the request: too many of them, or a used-up quota (`usage_exceeded`). */
  rate_limited: "request_limit",
  quota_exceeded: "quota",
  /** An earlier request of the same client operation holds its units or was counted. */
  operation_repeated: "quota",
  /** The verification failed or returned something else than AuthFn does. */
  verification_unavailable: "verify",
  /** The key's scopes do not cover the permission, or are not a list of scopes. */
  permission_denied: "permission",
  /** The scope check failed, as AuthFn's does for a permission that is not `<owner>:<action>`. */
  permission_unavailable: "permission",
  client_address_unknown: "ip",
  /** A deny list names the address, or an allow list does not. */
  ip_denied: "ip",
  /** An IP policy could not be read. */
  policy_unavailable: "ip",
} as const);

export type KeyPolicyDenialCategory = keyof typeof KEY_POLICY_DENIAL_STAGES;
export type KeyPolicyStage = (typeof KEY_POLICY_DENIAL_STAGES)[KeyPolicyDenialCategory];

/** A denial for the service's own telemetry. It describes a protected policy: answer with `describeKeyPolicyDenial`. */
export interface KeyPolicyDenial {
  readonly allowed: false;
  readonly stage: KeyPolicyStage;
  readonly category: KeyPolicyDenialCategory;
  /** The key, unless the verification named none. */
  readonly keyId?: string;
  /** For `ip_denied`, whose policy denied. */
  readonly scope?: KeyIpPolicyScope;
}

export type KeyPolicyDecision = { readonly allowed: true; readonly keyId: string } | KeyPolicyDenial;

/**
 * A decision as LogFn's key-decision event, version 1. It holds no address, policy content, scope or error, and no
 * secret unless one is used as an ID.
 */
export interface KeyPolicyEvent {
  version: "1";
  eventType: "logfn.key_decision";
  /** The stage that denied, or `ip`, the last one, for a request that passed them all. */
  stage: KeyPolicyStage;
  decision: "allow" | "deny";
  category: KeyPolicyDenialCategory | "allowed";
  /** UTC time, such as `2026-01-01T00:00:00.000Z` */
  timestamp: string;
  /** Empty when `requestId` failed or returned something else than a string. LogFn refuses such an event. */
  correlation: { requestId: string };
  /** `keyId` is left out when the verification named no key. */
  identity: { keyId?: string; apiId: string };
}

export interface KeyPolicyDenialView {
  readonly allowed: false;
  readonly code: "denied";
  /** Only for a reader who may read the policy. */
  readonly category?: KeyPolicyDenialCategory;
  readonly scope?: KeyIpPolicyScope;
}

const DENIED: KeyPolicyDenialView = Object.freeze({ allowed: false, code: "denied" });

/**
 * What to tell somebody about a denial. By default the same object for every denial. Set `mayReadPolicy` only when the
 * service's own admin check has said that this reader may read the policies involved; the refused key never proves that.
 * Even then the view names no list entry and no address.
 */
export function describeKeyPolicyDenial(
  { category, scope }: KeyPolicyDenial,
  { mayReadPolicy = false }: { mayReadPolicy?: boolean } = {},
): KeyPolicyDenialView {
  // Compared exactly, so that the promise of a check nobody awaited is not taken for a yes.
  return mayReadPolicy === true ? { ...DENIED, category, ...(scope && { scope }) } : DENIED;
}

/**
 * Creates the function that decides whether a request may use its key for an action. It asks, in this order, AuthFn
 * whether the key is good, AuthFn's scope rule whether the key's scopes cover the permission, and the IP policies of the
 * key and the API whether the client may call. The first refusal ends it.
 *
 * Nothing is remembered between calls. A source that fails denies with its own category, and its error is left out
 * because it can quote a policy or a credential; log it in the source. Only an `apiId` or `permission` the service got
 * wrong rejects, with a `SecFnValidationError`.
 */
export function createKeyPolicyEvaluator<TRequest>(
  config: KeyPolicyEvaluatorConfig<TRequest>,
): (request: TRequest, action: KeyPolicyAction) => Promise<KeyPolicyDecision> {
  // Copied, so that a later change to the object cannot replace a source.
  const { verify, hasScopes, clientAddress, connection, ipPolicies, events } = config;
  const installation = readId("owner", config.installation);
  for (const [name, source] of Object.entries({ verify, hasScopes, clientAddress, connection })) {
    if (typeof source !== "function") throw new SecFnConfigError(`Key policy evaluator needs the function ${name}`);
  }
  if (typeof ipPolicies?.check !== "function") throw new SecFnConfigError("Key policy evaluator needs ipPolicies");
  const checkIp = ipPolicies.check.bind(ipPolicies);
  const report = events && createReporter(events);

  const evaluate = async (request: TRequest, action: KeyPolicyAction): Promise<KeyPolicyDecision> => {
    const { permission } = action;
    const apiId = readId("id", action.apiId);
    if (typeof permission !== "string") throw new SecFnValidationError("Key policy permission must be a string");

    const verified = await attempt(async () => readVerification(await verify(request)));
    if (!verified) return deny("verification_unavailable");
    const { refused, keyId, scopes } = verified;
    if (refused) return deny(refused, keyId);

    if (!scopes) return deny("permission_denied", keyId);
    const covered = await attempt(async () => {
      const answer: unknown = hasScopes({ scopes }, permission);
      // Only `true` itself is a yes, not a promise of it. Awaited all the same, so that no rejection goes unhandled.
      await answer;
      return { yes: answer === true };
    });
    if (!covered) return deny("permission_unavailable", keyId);
    if (!covered.yes) return deny("permission_denied", keyId);

    const client = await attempt(() => clientAddress(connection(request)));
    if (client?.ok !== true) return deny("client_address_unknown", keyId);
    const ip = await attempt(() => checkIp({ owner: installation, keyId, apiId, client }));
    if (ip?.allowed === true) return { allowed: true, keyId };
    if (ip?.allowed !== false) return deny("policy_unavailable", keyId);
    if (ip.reason === "client-unknown") return deny("client_address_unknown", keyId);
    return deny("ip_denied", keyId, ip.scope);
  };
  if (!report) return evaluate;

  return async (request, { permission, apiId }) => {
    const decision = await evaluate(request, { permission, apiId });
    report(request, apiId, decision);
    return decision;
  };
}

/** Returns the function that hands a decision to the host's two functions. It never throws, and handles a rejection of what they return. */
function createReporter<TRequest>(events: KeyPolicyEvents<TRequest>) {
  if (typeof events.requestId !== "function" || typeof events.emit !== "function") {
    throw new SecFnConfigError("Key policy events need the functions requestId and emit");
  }
  const requestId = events.requestId.bind(events);
  const emit = events.emit.bind(events);

  // Each promise is watched once: a sink may return the same one every time, and it may never settle.
  const watched = new WeakSet<object>();
  const contain = (call: () => unknown): unknown => {
    try {
      const result = call();
      if (((typeof result === "object" && result) || typeof result === "function") && !watched.has(result)) {
        watched.add(result);
        void attempt(() => result);
      }
      return result;
    } catch {
      return undefined;
    }
  };

  return (request: TRequest, apiId: string, decision: KeyPolicyDecision): void => {
    const id = contain(() => requestId(request));
    const { keyId } = decision;
    const event: KeyPolicyEvent = {
      version: "1",
      eventType: "logfn.key_decision",
      stage: decision.allowed ? "ip" : decision.stage,
      decision: decision.allowed ? "allow" : "deny",
      category: decision.allowed ? "allowed" : decision.category,
      timestamp: new Date().toISOString(),
      correlation: { requestId: typeof id === "string" ? id : "" },
      identity: { ...(keyId !== undefined && { keyId }), apiId },
    };
    contain(() => emit(event));
  };
}

/** What a source answered, or undefined when it failed. */
async function attempt<T>(ask: () => T | Promise<T>): Promise<T | undefined> {
  try {
    return await ask();
  } catch {
    return undefined;
  }
}

/** AuthFn's codes for a refused key, by the category LogFn has for each. */
const REFUSED = {
  invalid: "invalid_key",
  disabled: "disabled_key",
  expired: "expired_key",
  revoked: "revoked_key",
  rate_limited: "rate_limited",
  // LogFn's name for a used-up quota differs from AuthFn's.
  usage_exceeded: "quota_exceeded",
  operation_repeated: "operation_repeated",
} as const;

type ReadVerification =
  | { refused: "invalid_key"; keyId?: undefined; scopes?: undefined }
  | { refused: (typeof REFUSED)[keyof typeof REFUSED]; keyId: string; scopes?: undefined }
  /** `scopes` is left out for a list that is missing, empty or malformed, which allows nothing. */
  | { refused?: undefined; keyId: string; scopes?: string[] };

/** Throws for anything AuthFn does not return. */
function readVerification({ code, ...rest }: KeyPolicyVerification): ReadVerification {
  if (code === "invalid") return { refused: "invalid_key" };
  const { key, scopes } = rest as { key: { keyId: unknown }; scopes?: unknown };
  const keyId = readId("id", key.keyId);
  if (code !== "allowed") {
    if (!Object.hasOwn(REFUSED, code)) throw new Error("unknown code");
    return { refused: REFUSED[code], keyId };
  }
  // `Array.from` also visits the holes of a sparse array, which `every` skips.
  const list: unknown[] = Array.isArray(scopes) ? Array.from(scopes) : [];
  const valid = list.length > 0 && list.every((scope) => typeof scope === "string");
  return { keyId, ...(valid && { scopes: list as string[] }) };
}

function deny(category: KeyPolicyDenialCategory, keyId?: string, scope?: KeyIpPolicyScope): KeyPolicyDenial {
  return {
    allowed: false,
    stage: KEY_POLICY_DENIAL_STAGES[category],
    category,
    ...(keyId !== undefined && { keyId }),
    ...(scope && { scope }),
  };
}
