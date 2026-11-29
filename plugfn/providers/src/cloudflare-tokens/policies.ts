import { CLOUDFLARE_ID, type CloudflarePermissionCatalogue, type CloudflarePermissionResource, type CloudflareTokenNormalizedScope } from './grammar.js';

/** One policy of an account-owned API token, as `POST /accounts/{id}/tokens` takes it. */
export interface CloudflareTokenPolicy {
  readonly effect: 'allow';
  readonly permission_groups: readonly { readonly id: string }[];
  readonly resources: Readonly<Record<string, '*'>>;
}

/**
 * The `POST /accounts/{id}/tokens` body. `expires_on` is required: a child
 * token without an expiry would live until someone deletes it.
 */
export interface CloudflareCreateTokenBody {
  readonly name: string;
  readonly policies: readonly CloudflareTokenPolicy[];
  /** RFC 3339 UTC time, to the second, after which Cloudflare refuses the token. */
  readonly expires_on: string;
}

type RequiredKeys<T> = { [K in keyof T]-?: object extends Pick<T, K> ? never : K }[keyof T];
/** Compile-time proof, checked by `tsc`, that a create body without `expires_on` does not type-check. */
const EXPIRES_ON_IS_REQUIRED: 'expires_on' extends RequiredKeys<CloudflareCreateTokenBody> ? true : never = true;
void EXPIRES_ON_IS_REQUIRED;

const EXPIRES_ON = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/;

/** Resource keys. The Workers script key is not yet checked against Cloudflare (live verification is OMR-56). */
export function accountResource(account: string): string {
  return `com.cloudflare.api.account.${account}`;
}
export function zoneResource(zone: string): string {
  return `com.cloudflare.api.account.zone.${zone}`;
}
export function workersScriptResource(account: string, script: string): string {
  return `com.cloudflare.edge.worker.script.${account}.${script}`;
}

/** UTF-16 code-unit order, independent of locale, so the canonical body is the same everywhere. */
function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

/** `expires_on` for a time in milliseconds: RFC 3339 UTC, rounded down to the second. */
export function formatExpiresOn(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
}

/** Milliseconds for a strict `YYYY-MM-DDTHH:MM:SS[.fff]Z` time, or `NaN` for anything else. */
export function parseCloudflareTime(value: unknown): number {
  if (typeof value !== 'string') return Number.NaN;
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/.exec(value);
  if (!match) return Number.NaN;
  const ms = Date.parse(`${match[1]}.${(match[2] ?? '').padEnd(3, '0').slice(0, 3)}Z`);
  // Reject a field Date.parse would carry over or refuse (month 13, hour 24).
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 19) === match[1] ? ms : Number.NaN;
}

/**
 * The policies for an exact child scope: one policy per resource kind that has
 * permission groups, each granting those groups on exactly the named account,
 * zones or scripts. Throws `TypeError` for a scope a child token cannot have:
 * no permission group, a glob, or resources and permission groups that do not
 * pair up (zones without zone groups, or zone groups without zones).
 */
export function toTokenPolicies(scope: CloudflareTokenNormalizedScope, catalogue: CloudflarePermissionCatalogue): CloudflareTokenPolicy[] {
  const account = scope.account[0]!;
  const groups: Record<CloudflarePermissionResource, string[]> = { account: [], zone: [], workersScript: [] };
  for (let i = 0; i < scope.permissionGroups.length; i++) { // NOSONAR: deliberate own-index loop over the frozen snapshot
    const id = scope.permissionGroups[i]!;
    const group = catalogue[id];
    if (!group) throw new TypeError(`Unknown Cloudflare permission group ${id}`);
    groups[group.resource].push(id);
  }
  const resources: Record<CloudflarePermissionResource, string[]> = { account: [accountResource(account)], zone: [], workersScript: [] };
  for (let i = 0; i < scope.zones.length; i++) resources.zone.push(zoneResource(exact(scope.zones[i]!, 'zones'))); // NOSONAR: own-index loop
  for (let i = 0; i < scope.workersScripts.length; i++) { // NOSONAR: own-index loop
    resources.workersScript.push(workersScriptResource(account, exact(scope.workersScripts[i]!, 'workersScripts')));
  }
  if (groups.account.length + groups.zone.length + groups.workersScript.length === 0) {
    throw new TypeError('A child token needs at least one permission group');
  }
  const policies: CloudflareTokenPolicy[] = [];
  for (const kind of ['account', 'zone', 'workersScript'] as const) {
    const ids = groups[kind].sort(compareCodeUnits);
    const keys = resources[kind].sort(compareCodeUnits);
    if (kind !== 'account' && (ids.length === 0) !== (keys.length === 0)) {
      const noun = kind === 'zone' ? 'zones' : 'Workers scripts';
      throw new TypeError(ids.length === 0 ? `${noun} were named without a permission group for them` : `${noun} permission groups need at least one of the ${noun}`);
    }
    if (ids.length === 0) continue;
    const granted: Record<string, '*'> = {};
    for (const key of keys) granted[key] = '*';
    policies.push({ effect: 'allow', permission_groups: ids.map((id) => ({ id })), resources: granted });
  }
  return policies;
}

function exact(item: string, dimension: string): string {
  if (item.endsWith('*')) throw new TypeError(`A child token names exact ${dimension}, not the prefix glob ${JSON.stringify(item)}`);
  return item;
}

/** The create body: every field is required, `expires_on` included. */
export function buildCreateTokenBody(name: string, policies: readonly CloudflareTokenPolicy[], expiresOnMs: number): CloudflareCreateTokenBody {
  return { name, policies, expires_on: formatExpiresOn(expiresOnMs) };
}

/**
 * Runtime check of a create body before it is sent: a name, at least one
 * policy, and an `expires_on` after `nowMs` and no later than `nowMs + ttl`
 * seconds. Throws `TypeError` otherwise.
 */
export function assertCreateTokenBody(body: CloudflareCreateTokenBody, nowMs: number, ttlSeconds: number): void {
  const value = (body as unknown as Record<string, unknown> | null | undefined)?.expires_on;
  if (typeof value !== 'string' || !EXPIRES_ON.test(value)) throw new TypeError('A child token request needs expires_on, an RFC 3339 UTC time to the second');
  const expiresOnMs = parseCloudflareTime(value);
  if (!(expiresOnMs > nowMs) || expiresOnMs > nowMs + ttlSeconds * 1000) {
    throw new TypeError('expires_on must be in the future and no later than the requested lifetime');
  }
  if (typeof body.name !== 'string' || body.name.length === 0) throw new TypeError('A child token request needs a name');
  if (!Array.isArray(body.policies) || body.policies.length === 0) throw new TypeError('A child token request needs at least one policy');
}

/**
 * A canonical string for policies, as sent or as Cloudflare echoes them
 * (`permission_groups` entries may carry a `name`, policies an `id`); `undefined`
 * when they are not in that shape.
 */
export function canonicalPolicies(policies: unknown): string | undefined {
  if (!Array.isArray(policies)) return undefined;
  const out: string[] = [];
  for (const policy of policies as unknown[]) {
    if (typeof policy !== 'object' || policy === null) return undefined;
    const { effect, permission_groups: groups, resources } = policy as Record<string, unknown>;
    if (effect !== 'allow' || !Array.isArray(groups) || typeof resources !== 'object' || resources === null || Array.isArray(resources)) return undefined;
    const ids: string[] = [];
    for (const group of groups as unknown[]) {
      const id = typeof group === 'object' && group !== null ? (group as Record<string, unknown>).id : undefined;
      if (typeof id !== 'string' || !CLOUDFLARE_ID.test(id)) return undefined;
      ids.push(id);
    }
    const keys = Object.keys(resources);
    for (const key of keys) if ((resources as Record<string, unknown>)[key] !== '*') return undefined;
    out.push(JSON.stringify([ids.sort(compareCodeUnits), keys.sort(compareCodeUnits)]));
  }
  return JSON.stringify(out.sort(compareCodeUnits));
}
