import { defineScopeGrammar, ScopeError } from '@plugfn/core/scopes';
import type { NormalizedScope, ScopeCallbackGrammar, ScopeItem, ScopeRisk } from '@plugfn/core/scopes';

export const CLOUDFLARE_TOKENS_PROVIDER = 'cloudflare';

/** Shortest child-token lifetime the grammar accepts, in seconds. */
export const CLOUDFLARE_TOKEN_MIN_LIFETIME_SECONDS = 60;
/** Longest child-token lifetime the grammar accepts, in seconds: one day. */
export const CLOUDFLARE_TOKEN_MAX_LIFETIME_SECONDS = 86_400;

/** What a permission group lets a token do: only read, or also change. */
export type CloudflarePermissionAccess = 'read' | 'write';

/**
 * Which resources a permission group applies to: the account itself, the
 * account's zones, or its Workers scripts.
 */
export type CloudflarePermissionResource = 'account' | 'zone' | 'workersScript';

/** One permission group the grammar knows, by its Cloudflare permission-group ID. */
export interface CloudflarePermissionGroup {
  readonly access: CloudflarePermissionAccess;
  readonly resource: CloudflarePermissionResource;
}

/**
 * The permission groups a grammar accepts, by Cloudflare permission-group ID
 * (32 lower-case hexadecimal characters, as `GET /accounts/{id}/tokens/permission_groups`
 * lists them). An ID outside the catalogue never normalises.
 */
export type CloudflarePermissionCatalogue = Readonly<Record<string, CloudflarePermissionGroup>>;

/**
 * A Cloudflare account-owned API token scope. As a request it is what a child
 * token gets; as an envelope it is what the parent token holds.
 *
 * - `account`: the one account ID the token belongs to.
 * - `permissionGroups`: permission-group IDs from the catalogue.
 * - `zones`: zone IDs the zone permission groups apply to.
 * - `workersScripts`: Workers script names the script permission groups apply to.
 * - `lifetime`: the longest lifetime in seconds.
 *
 * Zones and scripts may be prefix globs with one trailing `*` (`*` alone is
 * every zone or script) in an envelope; a child token names exact ones.
 */
export interface CloudflareTokenScope {
  readonly account: string | readonly string[];
  readonly permissionGroups?: readonly string[];
  readonly zones?: readonly string[];
  readonly workersScripts?: readonly string[];
  readonly lifetime: number;
}

export type CloudflareTokenScopeDimensions = {
  readonly account: { readonly kind: 'exactSet' };
  readonly permissionGroups: { readonly kind: 'exactSet'; readonly values: readonly string[] };
  readonly zones: { readonly kind: 'prefixGlobSet' };
  readonly workersScripts: { readonly kind: 'prefixGlobSet' };
  readonly lifetime: { readonly kind: 'ttlMax'; readonly minSeconds: number; readonly maxSeconds: number };
};

export type CloudflareTokenNormalizedScope = NormalizedScope<CloudflareTokenScopeDimensions>;

export type CloudflareTokenScopeGrammar = ScopeCallbackGrammar<CloudflareTokenScopeDimensions, CloudflareTokenScope> & {
  /** The permission-group catalogue the grammar was created with (a frozen copy). */
  readonly permissionGroups: CloudflarePermissionCatalogue;
};

/** Cloudflare account, zone, token and permission-group IDs. */
export const CLOUDFLARE_ID = /^[0-9a-f]{32}$/;
/** Workers script names: lower-case letters, digits, `-` and `_`, at most 63 characters. */
const SCRIPT_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const ZONE_GLOB_PREFIX = /^[0-9a-f]{0,31}$/;
const SCRIPT_GLOB_PREFIX = /^(?:[a-z0-9][a-z0-9_-]{0,61})?$/;
const SCOPE_KEYS: ReadonlySet<string> = new Set(['account', 'permissionGroups', 'zones', 'workersScripts', 'lifetime']);
const ACCESS: ReadonlySet<unknown> = new Set(['read', 'write']);
const RESOURCES: ReadonlySet<unknown> = new Set(['account', 'zone', 'workersScript']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Copies an optional array of strings, each accepted by `valid`, reading own indexes only. */
function strings(value: unknown, name: string, valid: (item: string) => boolean, hint: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new TypeError(`${name} must be an array of ${hint}`);
  const out: string[] = [];
  for (let i = 0; i < value.length; i++) { // NOSONAR: deliberate own-index loop over caller input
    const item: unknown = value[i];
    if (typeof item !== 'string' || !valid(item)) throw new TypeError(`${name} must be an array of ${hint}`);
    out[out.length] = item;
  }
  return out;
}

function globOr(literal: RegExp, prefix: RegExp): (item: string) => boolean {
  return (item) => (item.endsWith('*') ? prefix.test(item.slice(0, -1)) : literal.test(item));
}

const validZone = globOr(CLOUDFLARE_ID, ZONE_GLOB_PREFIX);
const validScript = globOr(SCRIPT_NAME, SCRIPT_GLOB_PREFIX);

function normalizeCloudflareTokenScope(input: CloudflareTokenScope): {
  account: string[];
  permissionGroups: string[];
  zones: string[];
  workersScripts: string[];
  lifetime: number;
} {
  if (!isRecord(input)) throw new TypeError('A Cloudflare token scope must be an object');
  const keys = Object.keys(input);
  for (let i = 0; i < keys.length; i++) { // NOSONAR: deliberate own-index loop
    // An unknown key would otherwise be dropped, and the token not narrowed the way the caller meant.
    // The message never quotes the key: caller input may hold a secret.
    if (!SCOPE_KEYS.has(keys[i]!)) throw new TypeError('A Cloudflare token scope has a field the grammar does not know');
  }
  const rawAccount: unknown = input.account;
  const account = strings(typeof rawAccount === 'string' ? [rawAccount] : rawAccount, 'account', (id) => CLOUDFLARE_ID.test(id), 'one account ID');
  if (account.length !== 1) throw new TypeError('A Cloudflare token scope names exactly one account ID');
  return {
    account,
    permissionGroups: strings(input.permissionGroups, 'permissionGroups', (id) => CLOUDFLARE_ID.test(id), 'permission-group IDs'),
    zones: strings(input.zones, 'zones', validZone, 'zone IDs or prefix globs'),
    workersScripts: strings(input.workersScripts, 'workersScripts', validScript, 'Workers script names or prefix globs'),
    lifetime: input.lifetime,
  };
}

const INVALID_CATALOGUE =
  'permissionGroups must map 32-character hexadecimal IDs to { access: "read" | "write", resource: "account" | "zone" | "workersScript" }';
const NOT_A_CATALOGUE = 'permissionGroups must map permission-group IDs to { access, resource }';
const EMPTY_CATALOGUE = 'permissionGroups must list at least one permission group';
const CATALOGUE_MESSAGES: ReadonlySet<unknown> = new Set([INVALID_CATALOGUE, NOT_A_CATALOGUE, EMPTY_CATALOGUE]);

/** The own data `message` of an `Error`, or `undefined`: never runs a getter or proxy trap of what was thrown. */
function ownMessage(error: unknown): unknown {
  try {
    if (!(error instanceof Error)) return undefined;
    return Object.getOwnPropertyDescriptor(error, 'message')?.value;
  } catch {
    return undefined;
  }
}

/**
 * Copies the catalogue. Whatever is thrown while it is read becomes a new
 * `TypeError` with no cause, never the thrown object: its message is the
 * thrown one only when that is exactly one of the fixed catalogue messages,
 * otherwise the invalid-catalogue text. A getter, proxy trap or rethrown
 * error object may hold a secret.
 */
function readCatalogue(catalogue: unknown): CloudflarePermissionCatalogue {
  try {
    return readCatalogueFields(catalogue);
  } catch (error) {
    const message = ownMessage(error);
    throw new TypeError(CATALOGUE_MESSAGES.has(message) ? (message as string) : INVALID_CATALOGUE);
  }
}

function readCatalogueFields(catalogue: unknown): CloudflarePermissionCatalogue {
  if (!isRecord(catalogue)) throw new TypeError(NOT_A_CATALOGUE);
  const copy: Record<string, CloudflarePermissionGroup> = Object.create(null);
  for (const id of Object.keys(catalogue)) {
    const entry: unknown = catalogue[id];
    const access: unknown = isRecord(entry) ? entry.access : undefined;
    const resource: unknown = isRecord(entry) ? entry.resource : undefined;
    if (!CLOUDFLARE_ID.test(id) || !ACCESS.has(access) || !RESOURCES.has(resource)) {
      // The message never quotes the key: caller input may hold a secret.
      throw new TypeError(INVALID_CATALOGUE);
    }
    copy[id] = Object.freeze({ access, resource } as CloudflarePermissionGroup);
  }
  if (Object.keys(copy).length === 0) throw new TypeError(EMPTY_CATALOGUE);
  return Object.freeze(copy);
}

/**
 * Creates the scope grammar for Cloudflare account-owned API tokens, with the
 * permission groups a deployment allows. Each permission group is classified
 * by its catalogue entry: `read` groups are `read`, `write` groups are
 * `write`. Accounts, zones, scripts and the lifetime carry no risk of their own.
 */
export function createCloudflareTokenScopeGrammar(permissionGroups: CloudflarePermissionCatalogue): CloudflareTokenScopeGrammar {
  const catalogue = readCatalogue(permissionGroups);
  const riskOf = (item: ScopeItem<CloudflareTokenScopeDimensions>): ScopeRisk => {
    if (item.dimension !== 'permissionGroups') return 'read';
    const group = catalogue[String(item.value)];
    if (!group) throw new TypeError('Unknown Cloudflare permission group');
    return group.access;
  };
  const grammar = defineScopeGrammar<CloudflareTokenScopeDimensions, CloudflareTokenScope>({
    provider: CLOUDFLARE_TOKENS_PROVIDER,
    dimensions: {
      account: { kind: 'exactSet' },
      permissionGroups: { kind: 'exactSet', values: Object.keys(catalogue) },
      zones: { kind: 'prefixGlobSet' },
      workersScripts: { kind: 'prefixGlobSet' },
      lifetime: { kind: 'ttlMax', minSeconds: CLOUDFLARE_TOKEN_MIN_LIFETIME_SECONDS, maxSeconds: CLOUDFLARE_TOKEN_MAX_LIFETIME_SECONDS },
    },
    normalize: normalizeCloudflareTokenScope,
    riskOf,
  });
  return Object.freeze({
    ...grammar,
    classifyRisk: (request: CloudflareTokenScope) => guarded(() => grammar.classifyRisk(request)),
    classifyScope: (scope: CloudflareTokenNormalizedScope) => guarded(() => grammar.classifyScope(scope)),
    permissionGroups: catalogue,
  });
}

/** Every message core's callback grammar gives a `ScopeError` it throws from `classifyRisk` or `classifyScope` for this grammar. */
const SCOPE_ERROR_MESSAGES: ReadonlySet<unknown> = new Set([
  `Scope request for "${CLOUDFLARE_TOKENS_PROVIDER}" does not fit the grammar`,
  `Scope grammar "${CLOUDFLARE_TOKENS_PROVIDER}": classifyScope accepts only a scope this grammar returned`,
  ...[...SCOPE_KEYS].flatMap((dimension) => [
    `Scope grammar "${CLOUDFLARE_TOKENS_PROVIDER}": riskOf failed for dimension "${dimension}"`,
    `Scope grammar "${CLOUDFLARE_TOKENS_PROVIDER}": riskOf returned an unknown risk for dimension "${dimension}"`,
  ]),
]);
const UNCLASSIFIED = 'A Cloudflare token scope could not be classified';

/**
 * Runs a core classification. Core keeps what an input getter, `normalize` or
 * `riskOf` threw as the `ScopeError`'s `cause`, and that may hold a secret, so
 * a `ScopeError` becomes a new one with the same fixed message and violations
 * and no cause; anything else becomes a fixed `TypeError` with no cause.
 */
function guarded(classify: () => ScopeRisk): ScopeRisk {
  try {
    return classify();
  } catch (error) {
    if (!(error instanceof ScopeError)) throw new TypeError(UNCLASSIFIED);
    const message = ownMessage(error);
    if (!SCOPE_ERROR_MESSAGES.has(message)) throw new TypeError(UNCLASSIFIED);
    let violations: unknown;
    try {
      violations = Object.getOwnPropertyDescriptor(error, 'violations')?.value;
    } catch {
      violations = undefined;
    }
    throw new ScopeError(message as string, Array.isArray(violations) && Object.isFrozen(violations) ? violations : []);
  }
}
