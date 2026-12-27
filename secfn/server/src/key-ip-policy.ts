import { createHash } from "node:crypto";
import {
  ipRangeContains,
  parseIpRange,
  SecFnConfigError,
  SecFnError,
  SecFnValidationError,
  type ClientAddressResult,
  type IpAddress,
  type IpRange,
} from "@secfn/core";
import type { KVStoreAdapter } from "@superfunctions/db";

/** What a policy covers: every request made with one key, or every request to one API whichever key it uses. */
export type KeyIpPolicyScope = "key" | "api";

/**
 * Names one policy. `owner` is the tenant or installation the key and API belong to. It must come from the verified
 * caller, never from a request field, because it is what keeps one owner's policies apart from another's.
 */
export interface KeyIpPolicyTarget {
  readonly owner: string;
  readonly scope: KeyIpPolicyScope;
  /** The ID of the key or the API, never the key itself. */
  readonly id: string;
}

/** Addresses and CIDR ranges, IPv4 or IPv6. At least one of the lists must have an entry. */
export interface KeyIpPolicyLists {
  /** Only these addresses may call. Leave it out to allow every address `deny` does not name; it cannot be empty. */
  readonly allow?: readonly string[];
  /** These addresses may never call, whatever any allow list says. */
  readonly deny?: readonly string[];
}

/** A stored policy, with its ranges in normalized form. Without `allow`, the policy does not restrict who may call. */
export interface KeyIpPolicy extends KeyIpPolicyTarget {
  readonly allow?: readonly string[];
  readonly deny: readonly string[];
}

export interface KeyIpPolicyCheck {
  /** The owner of both the key and the API, from the verified caller. */
  readonly owner: string;
  readonly keyId: string;
  readonly apiId: string;
  /** What `createClientAddressResolver` returned for the request, passed on also when it is a failure. */
  readonly client: ClientAddressResult;
}

/**
 * `client-unknown`: the client address could not be determined. `denied`: a deny list names it. `not-allowed`: an allow
 * list does not. The reason and scope describe a protected policy, so do not send them to the caller.
 */
export type KeyIpPolicyDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: "client-unknown" }
  | { readonly allowed: false; readonly reason: "denied" | "not-allowed"; readonly scope: KeyIpPolicyScope };

const MAX_ID_LENGTH = 256;
const MAX_RANGES = 1_000;
// The rule `@secfn/core` has for the owner of a permission grant.
const ID = /^[^\s*\p{C}]+$/u;

/**
 * Stores IP policies for keys and APIs and checks requests against them.
 *
 * A request is checked against the policy of its key and the policy of its API together:
 *
 * 1. An unknown client address is denied, also when neither has a policy.
 * 2. An address in either deny list is denied, whatever the allow lists say.
 * 3. Each allow list that is set must contain the address: one scope's list never widens the other's.
 * 4. Anything else is allowed.
 *
 * Policies are read from the store on every call. The store must be durable, never evict an entry and return the
 * latest write to every instance, because a policy it loses no longer denies anyone. If the store fails, every method
 * rejects with a `SecFnError` that leaves the store's own error out, since that can quote the policy.
 */
export class KeyIpPolicyService {
  constructor(private readonly store: KVStoreAdapter) {}

  /** Replaces the whole policy of one key or API and returns what was stored. The last of two writes wins. */
  async set(target: KeyIpPolicyTarget, lists: KeyIpPolicyLists): Promise<KeyIpPolicy> {
    const checked = readTarget(target);
    const allow = lists.allow === undefined ? undefined : readRanges("allow", lists.allow);
    const deny = lists.deny === undefined ? [] : readRanges("deny", lists.deny);
    if (allow?.length === 0) {
      throw invalid("allow", "cannot be empty; leave it out to allow every address that is not denied");
    }
    if (!allow && deny.length === 0) throw invalid("deny", "needs an entry when there is no allow list");
    const policy: KeyIpPolicy = { ...checked, ...(allow && { allow }), deny };
    await storeCall(() => this.store.set({ key: storeKey(checked), value: JSON.stringify(policy) }));
    return policy;
  }

  /** The owner's policy for one key or API. An ID that belongs to another owner reads the same as one with no policy. */
  async get(target: KeyIpPolicyTarget): Promise<KeyIpPolicy | undefined> {
    return (await this.load(readTarget(target)))?.policy;
  }

  /** Removes the policy of one key or API, so that scope no longer restricts any address. */
  async delete(target: KeyIpPolicyTarget): Promise<void> {
    const key = storeKey(readTarget(target));
    await storeCall(() => this.store.delete(key));
  }

  /** Decides whether the client may use the key on the API. Rejects, and so allows nothing, if a policy is unreadable. */
  async check({ owner, keyId, apiId, client }: KeyIpPolicyCheck): Promise<KeyIpPolicyDecision> {
    const key = readTarget({ owner, scope: "key", id: keyId });
    const api = readTarget({ owner, scope: "api", id: apiId });
    if (!client.ok) return { allowed: false, reason: "client-unknown" };

    const { address } = client;
    // One after the other, and the key's again at the end: an entry that is moved between the two policies, added to
    // one before it is removed from the other, is then seen in at least one of them whichever way it moves.
    const policies: LoadedPolicy[] = [];
    for (const target of [key, api, key]) {
      const policy = await this.load(target);
      if (policy) policies.push(policy);
    }
    const denying = policies.find(({ deny }) => contains(deny, address));
    if (denying) return { allowed: false, reason: "denied", scope: denying.policy.scope };
    const excluding = policies.find(({ allow }) => allow && !contains(allow, address));
    if (excluding) return { allowed: false, reason: "not-allowed", scope: excluding.policy.scope };
    return { allowed: true };
  }

  private async load(target: KeyIpPolicyTarget): Promise<LoadedPolicy | undefined> {
    const value = await storeCall(() => this.store.get(storeKey(target)));
    if (value === null) return undefined;
    try {
      return parseStored(value, target);
    } catch {
      // The stored value may be another owner's, so the error carries nothing from it.
      throw new SecFnError("Stored key IP policy is unreadable", "SECFN_KEY_IP_POLICY_UNREADABLE");
    }
  }
}

interface LoadedPolicy {
  policy: KeyIpPolicy;
  allow?: IpRange[];
  deny: IpRange[];
}

function parseStored(value: string, target: KeyIpPolicyTarget): LoadedPolicy {
  const { owner, scope, id, allow, deny } = JSON.parse(value) as KeyIpPolicy;
  // Never use an entry that was written for another target.
  if (owner !== target.owner || scope !== target.scope || id !== target.id) throw new Error("wrong target");
  // The same rule as in `set`: a policy that lost its entries must not read as one without restrictions.
  if (!Array.isArray(deny) || !(allow === undefined ? deny.length > 0 : Array.isArray(allow) && allow.length > 0)) {
    throw new Error("wrong lists");
  }
  return {
    policy: { ...target, ...(allow && { allow }), deny },
    ...(allow && { allow: allow.map(parseIpRange) }),
    deny: deny.map(parseIpRange),
  };
}

function contains(ranges: readonly IpRange[], address: IpAddress): boolean {
  return ranges.some((range) => ipRangeContains(range, address));
}

/**
 * JSON keeps the parts apart whatever characters the IDs contain. The hash keeps the key short, and different for IDs
 * that a store ignoring case would take for the same.
 */
function storeKey({ owner, scope, id }: KeyIpPolicyTarget): string {
  return `secfn:key-ip-policy:${createHash("sha256").update(JSON.stringify([owner, scope, id])).digest("hex")}`;
}

async function storeCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch {
    throw new SecFnError("Key IP policy store failed", "SECFN_KEY_IP_POLICY_STORE_FAILED");
  }
}

function readTarget({ owner, scope, id }: KeyIpPolicyTarget): KeyIpPolicyTarget {
  if (scope !== "key" && scope !== "api") throw invalid("scope", 'must be "key" or "api"');
  return { owner: readId("owner", owner), scope, id: readId("id", id) };
}

export function readId(field: "owner" | "id", value: unknown): string {
  if (typeof value !== "string" || value.length > MAX_ID_LENGTH || !ID.test(value)) {
    throw invalid(field, `must be 1-${MAX_ID_LENGTH} printable characters without whitespace or "*"`);
  }
  return value;
}

/** Checks a list and returns its ranges in normalized form, each one once. */
function readRanges(field: "allow" | "deny", values: unknown): string[] {
  if (!Array.isArray(values) || values.length > MAX_RANGES) {
    throw invalid(field, `must be an array of at most ${MAX_RANGES} addresses or CIDR ranges`);
  }
  return [...new Set(Array.from(values, (value, index) => formatRange(readRange(field, value, index))))];
}

function readRange(field: "allow" | "deny", value: string, index: number): IpRange {
  try {
    return parseIpRange(value);
  } catch (error) {
    if (!(error instanceof SecFnConfigError)) throw error;
    throw invalid(field, "has an entry that is not an IP address or CIDR range without bits after its prefix", { index });
  }
}

function formatRange({ address, prefixLength }: IpRange): string {
  return prefixLength === address.bytes.length * 8 ? address.text : `${address.text}/${prefixLength}`;
}

// Names the field and the rule, never the value: a policy may be protected.
function invalid(field: string, rule: string, details?: Record<string, unknown>): SecFnValidationError {
  return new SecFnValidationError(`Key IP policy ${field} ${rule}`, { field, ...details });
}
