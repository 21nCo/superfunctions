import { CredentialMinterError, ScopeNotGrantable } from '@plugfn/core/credentials';
import type { CredentialMinter, CredentialMinterErrorOptions, CredentialMintRequest, MintedCredential } from '@plugfn/core/credentials';
import type { ScopeViolation } from '@plugfn/core/scopes';
import {
  CLOUDFLARE_ID,
  CLOUDFLARE_TOKEN_MIN_LIFETIME_SECONDS,
  CLOUDFLARE_TOKENS_PROVIDER as PROVIDER,
  createCloudflareTokenScopeGrammar,
  type CloudflarePermissionCatalogue,
  type CloudflareTokenNormalizedScope,
  type CloudflareTokenScope,
  type CloudflareTokenScopeGrammar,
} from './grammar.js';
import { assertCreateTokenBody, buildCreateTokenBody, canonicalPolicies, parseCloudflareTime, toTokenPolicies } from './policies.js';

const DEFAULT_BASE_URL = 'https://api.cloudflare.com/client/v4';
const DEFAULT_NAME_PREFIX = 'plugfn:';
const NAME_PREFIX = /^[A-Za-z0-9._-]{1,32}:$/;
const SESSION_ID = /^[A-Za-z0-9._-]{1,64}$/;
/**
 * A parent token value: printable ASCII, safe in an `Authorization` header,
 * and at least {@link MIN_PARENT_TOKEN_LENGTH} characters, longer than every
 * fixed error name and code a transport cause can carry, so none of them can
 * equal or contain it. (Cloudflare's API tokens are 40 characters.)
 */
const MIN_PARENT_TOKEN_LENGTH = 20;
const TOKEN_VALUE = /^[\x21-\x7e]{20,4096}$/;
/**
 * A child token value the minter returns: Cloudflare's shape, 40 or more of
 * `A-Z a-z 0-9 _ -`. Every such value lies inside a {@link TOKEN_SHAPE} run
 * wherever it appears, so redaction covers it on every path, even where the
 * minter does not know it (a caller passing it back as input). Any other
 * value is refused, and its token deleted.
 */
const CHILD_VALUE = /^[\w-]{40,4096}$/;
/** Runs long enough to be an API token (Cloudflare's are 40 characters); IDs are 32 hex characters and survive. */
const TOKEN_SHAPE = /[\w-]{40,}/g;
/** The token statuses `list` reports as given; any other value is `unknown`. */
const LISTED_STATUSES = new Set(['active', 'disabled', 'expired']);
/** The grammar's dimensions, the only names a violation may keep. */
const DIMENSIONS = new Set(['account', 'permissionGroups', 'zones', 'workersScripts', 'lifetime']);
/** Transport error names a cause may keep: a fixed list, so no caller-chosen text gets through. */
const ERROR_NAMES = new Set(['Error', 'TypeError', 'AbortError', 'TimeoutError', 'NetworkError', 'RangeError', 'SyntaxError']);
/**
 * Node's errno and undici codes, such as `ECONNRESET` or `UND_ERR_SOCKET`, at
 * most 19 characters (shorter than {@link MIN_PARENT_TOKEN_LENGTH}); a longer
 * undici code, such as `UND_ERR_CONNECT_TIMEOUT`, is omitted.
 */
const ERROR_CODE = /^(?:E[A-Z]{2,15}|UND_ERR_[A-Z_]{1,11})$/;
/** The fixed message every unreadable option raises; it never quotes what a getter threw. */
const OPTIONS_UNREADABLE = 'Cloudflare token minter: options could not be read';
const MAX_MESSAGE_LENGTH = 200;
const MAX_BODY_BYTES = 1024 * 1024;
const MINT_REQUEST_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 10_000;
const BODY_READ_TIMEOUT_MS = 10_000;
const CLEANUP_ATTEMPTS = 3;
const DEFAULT_CLEANUP_RETRY_DELAY_MS = 250;
const LIST_PAGE_SIZE = 50;
const MAX_LIST_PAGES = 100;
/** How far Cloudflare's clock may be behind ours: a token is taken to be live this long past its `expires_on`. */
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
/** Distinct token IDs recorded from listings while mint POSTs are pending: two full scans of the largest account `list` reads. */
const MAX_LISTED_DURING_POSTS = 2 * MAX_LIST_PAGES * LIST_PAGE_SIZE;
/** How many confirmed deletes (the most recent) the index keeps; a state an issued handle holds stays reachable past that. */
const MAX_DELETED_TOKENS = 1000;

/** Where a child token is minted: the parent's account, and the session its name records. */
export interface CloudflareTokenInstallation {
  /** The account ID; it must be the parent scope's account. */
  readonly accountId: string;
  /** The session the child token serves (1 to 64 of `A-Z a-z 0-9 . _ -`); the token is named `<namePrefix><sessionId>`, so it must not contain the parent token or anything shaped like an API token. */
  readonly sessionId: string;
}

export interface CloudflareTokenMinterOptions {
  /** The parent account-owned API token, with permission to create and delete the account's API tokens. Never logged. */
  readonly apiToken: string;
  /** What the parent token holds, in the grammar's shape: every child scope must be a subset of it. */
  readonly parentScope: CloudflareTokenScope;
  /** The permission groups children may hold, each classified read or write and by the resources it applies to. */
  readonly permissionGroups: CloudflarePermissionCatalogue;
  /** The child-token name prefix, ending in `:` (`plugfn:` by default; `omr:` for OMR sessions). `list` finds tokens by it. */
  readonly namePrefix?: string;
  /** REST API root, `https://api.cloudflare.com/client/v4` by default. Must be `https:`. */
  readonly baseUrl?: string;
  /** The `fetch` to call Cloudflare with; the global `fetch` by default. */
  readonly fetch?: typeof fetch;
  /** Current time in milliseconds; `Date.now` by default. Sets `expires_on`. */
  readonly now?: () => number;
  /** Milliseconds before the second cleanup `DELETE` of a rejected token (the third waits twice as long); 250 by default. */
  readonly cleanupRetryDelayMs?: number;
}

const HANDLE_CONSTRUCTION = Symbol('CloudflareTokenRevokeHandle');

/** Deletes one child token. Holds only IDs and the name: never the token value. */
export class CloudflareTokenRevokeHandle {
  readonly accountId: string;
  readonly tokenId: string;
  readonly name: string;
  readonly #expiresAtMs: number | undefined;

  /** @internal Handles are created only by a Cloudflare token minter. */
  constructor(construction: symbol, accountId: string, tokenId: string, name: string, expiresAtMs: number | undefined) {
    if (construction !== HANDLE_CONSTRUCTION) throw new TypeError('CloudflareTokenRevokeHandle is created only by a Cloudflare token minter');
    this.accountId = accountId;
    this.tokenId = tokenId;
    this.name = name;
    this.#expiresAtMs = expiresAtMs;
    Object.freeze(this);
  }

  /** The token's `expires_on`, when known. */
  get expiresAt(): Date | undefined {
    return this.#expiresAtMs === undefined ? undefined : new Date(this.#expiresAtMs);
  }

  toJSON(): { provider: string; accountId: string; tokenId: string; name: string; expiresAt: string | undefined } {
    return { provider: PROVIDER, accountId: this.accountId, tokenId: this.tokenId, name: this.name, expiresAt: this.expiresAt?.toISOString() };
  }
}

/** One token `list` found. */
export interface CloudflareTokenListing {
  readonly id: string;
  readonly name: string;
  /** Cloudflare's status: `active`, `disabled` or `expired`, or `unknown` for anything else. */
  readonly status: string;
  readonly expiresAt: Date | undefined;
  readonly revokeHandle: CloudflareTokenRevokeHandle;
}

/** The snapshot `grammar.isSubset` returned (what a policy-checked caller passes), or the grammar's input shape. */
export type CloudflareTokenMintScope = CloudflareTokenNormalizedScope | CloudflareTokenScope;

export interface CloudflareTokenMinter
  extends CredentialMinter<CloudflareTokenInstallation, CloudflareTokenMintScope, CloudflareTokenRevokeHandle, CloudflareTokenScopeGrammar> {
  /**
   * Every token in the parent's account whose name starts with `namePrefix`
   * (which must start with the minter's own prefix): candidates for orphan
   * reconciliation. The match is a plain string prefix, so `omr:abc` also
   * matches `omr:abcd`; compare `name` exactly to find one session's token.
   * A listed token may belong to a live session: revoke only the ones the
   * caller has determined are orphans. Reads every page Cloudflare advertises,
   * or fails.
   */
  list(options: { readonly namePrefix: string }): Promise<CloudflareTokenListing[]>;
}

/**
 * The one way the minter builds an error: its message is redacted with the
 * known secrets (the parent token, and a child value when one was received)
 * and anything shaped like an API token.
 */
function fail(
  code: ConstructorParameters<typeof CredentialMinterError>[1],
  message: string,
  secrets: readonly string[],
  options?: CredentialMinterErrorOptions,
): CredentialMinterError {
  return new CredentialMinterError(PROVIDER, code, redact(message, secrets).slice(0, 2 * MAX_MESSAGE_LENGTH), options);
}

/** `ScopeNotGrantable`, with its message and violations redacted the same way. */
function notGrantable(message: string, secrets: readonly string[], options: { violations?: readonly ScopeViolation[]; status?: number } = {}): ScopeNotGrantable {
  const { violations, ...rest } = options;
  return new ScopeNotGrantable(PROVIDER, redact(message, secrets).slice(0, 2 * MAX_MESSAGE_LENGTH), {
    ...rest,
    ...(violations ? { violations: fixedViolations(violations) } : {}),
  });
}

/** `text` with each known secret replaced. */
function redactKnown(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) if (secret) out = out.split(secret).join('[redacted]');
  return out;
}

/** `text` with each known secret, and anything shaped like an API token, replaced. */
function redact(text: string, secrets: readonly string[]): string {
  return redactKnown(text, secrets).replace(TOKEN_SHAPE, '[redacted]');
}

const VIOLATION_TEXT: Record<string, string> = {
  malformed: 'does not fit the Cloudflare token grammar',
  not_in_envelope: 'names an item outside the parent token’s scope',
  exceeds_envelope: 'exceeds the parent token’s limit',
};

/**
 * Grammar violations with fixed text only: the code, side, dimension and
 * limit are kept, the offending item is dropped and the message is rebuilt
 * from the code. A caller's input is never quoted, since it may hold a
 * secret, such as a child value this minter returned passed back as a
 * script name.
 */
function fixedViolations(violations: readonly ScopeViolation[]): ScopeViolation[] {
  return violations.map((v) => {
    const dimension = typeof v.dimension === 'string' && DIMENSIONS.has(v.dimension) ? v.dimension : undefined;
    const code = Object.hasOwn(VIOLATION_TEXT, v.code) ? v.code : 'malformed';
    // A frozen null-prototype record, like every violation the engine returns.
    return Object.freeze(Object.assign(Object.create(null) as object, {
      code,
      side: v.side === 'envelope' ? 'envelope' : 'request',
      dimension,
      item: undefined,
      limit: typeof v.limit === 'number' ? v.limit : undefined,
      message: `The requested ${dimension ?? 'scope'} ${VIOLATION_TEXT[code]}`,
    }) as ScopeViolation);
  });
}

/**
 * A transport failure's cause: the thrown error's name and, on Node, its
 * `cause.code` (such as `ECONNRESET`), each only from a fixed vocabulary and
 * only when redaction with `secrets` would leave it unchanged, and a fixed
 * message. The thrown message is never kept: a `fetch` wrapper may put
 * anything in it, including a child value the minter does not know at that
 * point. Every read is guarded. The whole `name: message` header is checked
 * too, dropping the code and then the name until redaction leaves it
 * unchanged, and it is the cause's whole `stack`.
 */
function transportCause(error: unknown, secrets: readonly string[]): Error {
  let name = 'Error';
  let code = '';
  try {
    if (error instanceof Error) {
      const rawName: unknown = error.name;
      if (typeof rawName === 'string' && ERROR_NAMES.has(rawName) && redact(rawName, secrets) === rawName) name = rawName;
      const inner: unknown = error.cause;
      const rawCode: unknown = typeof inner === 'object' && inner !== null ? (inner as { code?: unknown }).code : undefined;
      if (typeof rawCode === 'string' && ERROR_CODE.test(rawCode) && redact(rawCode, secrets) === rawCode) code = ` (${rawCode})`;
    }
  } catch {
    // Unreadable: keep the defaults.
  }
  const candidates: [string, string][] = [[name, `the request failed${code}`], [name, 'the request failed'], ['Error', 'the request failed'], ['Error', '']];
  // The last candidate, `Error: `, is shorter than any parent token, so one always fits.
  const [shownName, message] = candidates.find(([n, m]) => redact(`${n}: ${m}`, secrets) === `${n}: ${m}`) ?? ['Error', ''];
  const cause = new Error(message);
  cause.name = shownName;
  cause.stack = `${shownName}: ${message}`;
  return cause;
}

const TIMED_OUT = Symbol('timed out');

async function within<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => (timer = setTimeout(() => resolve(TIMED_OUT), Math.max(0, ms))));
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Cancels a body left unread, ignoring every failure. */
function discard(response: unknown): void {
  try {
    const body: unknown = (response as { body?: unknown } | null)?.body;
    if (body instanceof ReadableStream) body.cancel().catch(() => undefined);
  } catch {
    // Nothing to cancel.
  }
}

/**
 * Reads a body within the read timeout and size limit; `undefined` when it
 * cannot be read whole, including when its reader cannot be acquired (a body
 * already locked or used by a `fetch` wrapper).
 */
async function readBody(response: Response): Promise<string | undefined> {
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    const body = response.body;
    if (!body) return '';
    reader = body.getReader();
  } catch {
    return undefined;
  }
  const decoder = new TextDecoder();
  const deadline = Date.now() + BODY_READ_TIMEOUT_MS;
  let text = '';
  let size = 0;
  try {
    for (;;) {
      const chunk = await within(reader.read(), deadline - Date.now());
      if (chunk === TIMED_OUT) break;
      if (chunk.done) return text + decoder.decode();
      size += chunk.value.byteLength;
      if (size > MAX_BODY_BYTES) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
  } catch {
    // Unreadable: cancelled below.
  }
  try {
    reader.cancel().catch(() => undefined);
  } catch {
    // Already released.
  }
  return undefined;
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseJson(text: string | undefined): Record<string, unknown> | undefined {
  if (text === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Cloudflare's `errors` as `code: message; …` (or only the codes, with
 * `codesOnly`), redacted and truncated, or '' when the body has none. Every
 * answer from the tokens API (create, delete, list) uses `codesOnly`: an echo
 * of a child value of any shape in Cloudflare's prose cannot be redacted
 * reliably.
 */
function providerMessage(text: string | undefined, secrets: readonly string[], codesOnly = false): string {
  const errors = parseJson(text)?.errors;
  if (!Array.isArray(errors)) return '';
  const parts: string[] = [];
  for (const entry of errors as unknown[]) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { code, message } = entry as Record<string, unknown>;
    const shownCode = typeof code === 'number' ? code : '?';
    parts.push(codesOnly ? String(shownCode) : `${shownCode}: ${typeof message === 'string' ? message : ''}`);
  }
  const joined = redact(parts.join('; '), secrets).slice(0, MAX_MESSAGE_LENGTH);
  return joined ? ` — ${joined}` : '';
}

/** The failure a non-2xx status means. */
function statusFailure(status: number, action: string, detail: string, secrets: readonly string[], refusedScope = false): CredentialMinterError {
  const options = { status };
  if (status === 401) return fail('unauthorized', `Cloudflare rejected the parent API token (401) ${action}${detail}`, secrets, options);
  if (status === 403) return fail('forbidden', `The parent API token may not ${action} (403)${detail}`, secrets, options);
  if (status === 404) return fail('installation_not_found', `Cloudflare found no such account or token (404) ${action}${detail}`, secrets, options);
  if (refusedScope && (status === 400 || status === 422)) return notGrantable(`Cloudflare refused the child token's policies (${status})${detail}`, secrets, options);
  if (status === 429 || status >= 500) return fail('provider_unavailable', `Cloudflare is unavailable (${status}) ${action}${detail}`, secrets, { status, retryable: true });
  return fail('provider_error', `Cloudflare answered ${status} ${action}${detail}`, secrets, options);
}

function normalizeBaseUrl(baseUrl: unknown): string {
  if (baseUrl === undefined) return DEFAULT_BASE_URL;
  let url: URL;
  try {
    url = new URL(String(baseUrl));
  } catch {
    throw new TypeError('Cloudflare token minter: baseUrl must be an absolute https: URL');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new TypeError('Cloudflare token minter: baseUrl must be an https: URL without credentials, query or fragment');
  }
  return url.href.replace(/\/+$/, '');
}

function optionalFunction<T>(value: unknown, name: string): T | undefined {
  if (value !== undefined && typeof value !== 'function') throw new TypeError(`Cloudflare token minter: ${name} must be a function`);
  return value as T | undefined;
}

/**
 * What the minter knows about one token, shared by reference by every handle
 * and pending operation that names it, so a confirmed delete or a later
 * expiry reaches all of them at once. The minter keeps one state per ID: its
 * index stops keeping a state only once the token is inactive and no mint,
 * cleanup or revoke is using it, and a state a handle still holds stays
 * reachable by ID (weakly), so a later report reaches it and no second state
 * is made beside it. Only a confirmed delete is terminal:
 * no later report raises its expiry, and the index keeps the most recent
 * `MAX_DELETED_TOKENS` of them (one a handle holds stays reachable). A revoke or cleanup that judged the token past
 * its expiry holds until a later report raises that expiry (a later or no
 * `expires_on`), which reopens it.
 */
interface TokenState {
  readonly id: string;
  /** Wall-clock time until which the token may be live: the latest `expires_on` Cloudflare reported for it, `Infinity` when a report had none readable. */
  liveUntilMs: number;
  /** Whether a Cloudflare 2xx confirmed the delete of this ID. */
  deleted: boolean;
  /** Whether a revoke or cleanup resolved because the token was past its latest reported expiry plus skew; a later expiry clears it. */
  expired: boolean;
  /** When a revoke or cleanup last judged it expired, in the minter's order of judgements (0 if never), even if a later report reopened it. */
  judgedAt: number;
}

/**
 * A pending POST or scan, holding by ID the states the index stopped keeping while it ran: for a scan every one, for a
 * POST (whose ID no state knew before it, and whose listed expiries `listedDuringPosts` keeps) one ended or judged
 * expired after `since`, even if a later report reopened it. `overflow` once there were too many.
 */
interface Watch {
  readonly since: number;
  readonly scan: boolean;
  readonly forgotten: Map<string, TokenState>;
  overflow: boolean;
}

/** Whether the token is done: its delete was confirmed, or a revoke or cleanup judged it expired (until a later report reopens it). */
function ended(token: TokenState): boolean {
  return token.deleted || token.expired;
}

/** Whether no token can be live: its state is terminal, or its latest reported expiry plus skew has passed. */
function inactive(token: TokenState, nowMs: number): boolean {
  return ended(token) || nowMs >= token.liveUntilMs + MAX_CLOCK_SKEW_MS;
}

/**
 * One POST answer, whatever its status, read once before any status branch
 * decides what it means. `fields`: a readable result object. `issuance`: that
 * object is not empty, so a token may exist whatever the status says.
 * `secrets`: the parent token and any value the answer names, used by every
 * error and handle built from it. `detail` shows only Cloudflare's error
 * codes, whatever the shape.
 */
async function observeAnswer(response: Response, status: number, apiToken: string) {
  const text = await readBody(response);
  const record = parseJson(text);
  const result = record?.result;
  const fields = typeof result === 'object' && result !== null && !Array.isArray(result) ? (result as Record<string, unknown>) : undefined;
  const reported = parseCloudflareTime(fields?.expires_on);
  const id = fields?.id;
  const value = fields?.value;
  const secrets: readonly string[] = typeof value === 'string' && value ? [apiToken, value] : [apiToken];
  return {
    status, record, fields, secrets,
    issuance: fields !== undefined && Object.keys(fields).length > 0,
    detail: providerMessage(text, secrets, true),
    tokenId: typeof id === 'string' && CLOUDFLARE_ID.test(id) ? id : undefined,
    reportedExpiresAtMs: Number.isNaN(reported) ? undefined : reported,
  };
}

/** One token the account's token list returned. */
interface ListedToken {
  readonly id: string;
  readonly name: string;
  readonly status: unknown;
  readonly expiresAtMs: number | undefined;
}

/**
 * Creates a minter of short-lived child API tokens for a Cloudflare account,
 * from a parent account-owned API token.
 *
 * `mint({ installation: { accountId, sessionId }, scope, ttl })` checks the
 * scope against the parent scope, then calls `POST /accounts/{id}/tokens`
 * with exactly the scope's permission groups on its account, zones and
 * scripts, named `<namePrefix><sessionId>`, with `expires_on` at most `ttl`
 * seconds from now (rounded down to the second). A `ttl` above the scope's
 * `lifetime` is `ScopeNotGrantable`. The answer must echo the name,
 * `expires_on` and policies exactly; otherwise the token is deleted and the
 * mint fails. `revoke` calls `DELETE /accounts/{id}/tokens/{token_id}` and
 * resolves only when Cloudflare confirms the delete with a 2xx naming the
 * token, or the token is inactive by time (the latest `expires_on` Cloudflare
 * reported for it plus skew has passed). A 404 never proves a delete (until OMR-56 verifies
 * Cloudflare's token-not-found answer): before expiry it rejects retryably.
 * `list({ namePrefix })` pages through `GET /accounts/{id}/tokens` and keeps
 * the tokens with that name prefix (a name holding a secret is shown redacted).
 *
 * An `idempotencyKey` is refused with `invalid_request` before any request:
 * this minter does not yet hold keys (a follow-up adds them), so a caller that
 * retries mints without one and reconciles through `list`. A token named in
 * any non-2xx answer is deleted like any rejected token. Every handle for one
 * token shares what the minter knows about it: once a delete is confirmed or
 * the latest `expires_on` Cloudflare reported for it plus skew has passed,
 * `revoke` of any of them resolves without a request (or after a failed one).
 *
 * A POST that fails after it was sent (no answer within 30 seconds, a
 * connection failure, a 5xx naming no token, or an unreadable success) may
 * still have created a token: an unreadable success is `mint_outcome_unknown`,
 * the others a retryable `provider_unavailable`. That token expires at its
 * `expires_on`, and `list` finds it by name so a sweeper can delete it.
 *
 * A child value must have Cloudflare's shape (40 or more of
 * `A-Z a-z 0-9 _ -`) and must not contain the parent token; a token with any
 * other value is deleted and the mint fails. Neither the parent token nor a child token value is ever logged, and
 * no error message, field or cause contains them: scope violations never
 * quote the caller's input, Cloudflare answers show only their error codes,
 * and an unreadable request field is a fixed `invalid_request`. An option that
 * cannot be read is a `TypeError` with fixed text and no cause, and a `now`
 * that throws or answers a non-finite time is a fixed `invalid_configuration`
 * (after the POST, the issued token is deleted and never returned). A
 * confirmed delete is terminal: never extended by a later `list`, and
 * resolved before `now` is read. A revoke or cleanup that found the token
 * past its expiry resolves the same way until a later `list` reports a later
 * or no `expires_on` for it, which reopens it. A token any `list` (whatever its
 * prefix) reported with a later or no `expires_on` while its POST was in
 * flight is rejected, never returned.
 */
export function createCloudflareTokenMinter(options: CloudflareTokenMinterOptions): CloudflareTokenMinter {
  if (typeof options !== 'object' || options === null) throw new TypeError('Cloudflare token minter: options are required');
  // Each option is read once, and a throwing getter (or proxy) raises fixed text with no cause: what it threw may hold the parent token.
  let raw: { [K in keyof CloudflareTokenMinterOptions]-?: unknown };
  try {
    const { apiToken, parentScope, permissionGroups, namePrefix, baseUrl, fetch, now, cleanupRetryDelayMs } = options as { [K in keyof CloudflareTokenMinterOptions]: unknown };
    raw = { apiToken, parentScope, permissionGroups, namePrefix, baseUrl, fetch, now, cleanupRetryDelayMs };
  } catch {
    throw new TypeError(OPTIONS_UNREADABLE);
  }
  const apiTokenOption = raw.apiToken;
  if (typeof apiTokenOption !== 'string' || !TOKEN_VALUE.test(apiTokenOption)) {
    throw new TypeError(`Cloudflare token minter: apiToken must be the parent API token (${MIN_PARENT_TOKEN_LENGTH} or more printable ASCII characters)`);
  }
  const apiToken: string = apiTokenOption;
  const parentOnly: readonly string[] = [apiToken];
  let grammar: CloudflareTokenScopeGrammar;
  try {
    grammar = createCloudflareTokenScopeGrammar(raw.permissionGroups as CloudflarePermissionCatalogue);
  } catch {
    // The grammar's own messages are fixed, but a catalogue getter's would not be: neither is kept.
    throw new TypeError(
      'Cloudflare token minter: permissionGroups could not be read, or does not map 32-character hexadecimal IDs to { access: "read" | "write", resource: "account" | "zone" | "workersScript" }',
    );
  }
  let parent: ReturnType<CloudflareTokenScopeGrammar['normalize']>;
  try {
    parent = grammar.normalize(raw.parentScope as CloudflareTokenScope);
  } catch {
    throw new TypeError(OPTIONS_UNREADABLE);
  }
  if (!parent.ok) throw new TypeError('Cloudflare token minter: parentScope does not fit the Cloudflare token grammar');
  const parentScope = parent.scope;
  const parentAccount = parentScope.account[0]!;
  const namePrefix = raw.namePrefix ?? DEFAULT_NAME_PREFIX;
  if (typeof namePrefix !== 'string' || !NAME_PREFIX.test(namePrefix)) {
    throw new TypeError('Cloudflare token minter: namePrefix must be 1 to 32 of A-Z a-z 0-9 . _ - followed by ":"');
  }
  const baseUrl = normalizeBaseUrl(raw.baseUrl);
  const doFetch = optionalFunction<typeof fetch>(raw.fetch, 'fetch') ?? ((input, init) => fetch(input, init));
  const now = optionalFunction<() => number>(raw.now, 'now') ?? (() => Date.now());
  const retryDelayOption = raw.cleanupRetryDelayMs ?? DEFAULT_CLEANUP_RETRY_DELAY_MS;
  if (typeof retryDelayOption !== 'number' || !Number.isFinite(retryDelayOption) || retryDelayOption < 0) {
    throw new TypeError('Cloudflare token minter: cleanupRetryDelayMs must be a non-negative number');
  }
  const retryDelay: number = retryDelayOption;
  /** Every handle this minter returned, with the state of its token. */
  const issued = new WeakMap<CloudflareTokenRevokeHandle, TokenState>();
  /** Token states the minter keeps by ID (bounded: see `pruneTokens`), so new handles share the state older handles and pending operations hold. */
  const tokens = new Map<string, TokenState>();
  /** The last state made for each ID, held weakly: while a handle or operation still holds it, `find` returns it, so an ID never has two states. */
  const reachable = new Map<string, WeakRef<TokenState>>();
  /** Each pending mint POST and `list` scan, with the ended states the index stopped keeping while it ran (see `watched`). */
  const watches = new Set<Watch>();
  /** How many pending mints, cleanups and revokes use each state: a state in use is never forgotten. */
  const inUse = new Map<TokenState, number>();
  /** How many mint POSTs are pending; while any is, `list` records each ID it sees in `listedDuringPosts`. */
  let pendingPosts = 0;
  /** The latest expiry a list reported per ID while a mint POST was pending; cleared once none is. */
  const listedDuringPosts = new Map<string, number>();
  /** Whether `listedDuringPosts` passed its cap since no POST was pending: every pending mint is then rejected. */
  let listedOverflow = false;
  /** How many expiry judgements were made: a mint records it before its POST, and never returns a token judged after that. */
  let judgements = 0;

  /**
   * The current time from `now`. A `now` that throws or answers a non-finite
   * number raises a fixed `invalid_configuration`, never what it threw.
   */
  function clock(): number {
    let value: unknown;
    try {
      value = now();
    } catch {
      value = undefined;
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw fail('invalid_configuration', 'The minter’s now() failed or answered a time that is not a finite number', parentOnly);
    }
    return value;
  }

  /**
   * Takes a report that the token lives until `liveUntilMs` (and whether that
   * expiry was already judged passed) into `token`. A confirmed delete never
   * changes. A later expiry replaces the known one and its judgement, so newer
   * evidence of liveness reopens an inferred expiry; the same expiry keeps
   * either side's judgement; an earlier one changes nothing.
   */
  function observe(token: TokenState, liveUntilMs: number, expired: boolean): void {
    if (token.deleted) return;
    if (liveUntilMs > token.liveUntilMs) {
      token.liveUntilMs = liveUntilMs;
      token.expired = expired;
    } else if (liveUntilMs === token.liveUntilMs) token.expired ||= expired;
  }

  /** The shared state of a token, its known expiry raised (never lowered, never after a confirmed delete) to `liveUntilMs`. */
  function tokenState(id: string, liveUntilMs: number): TokenState {
    const known = find(id);
    if (known) {
      observe(known, liveUntilMs, false);
      // A confirmed delete a handle still holds stays reachable without the index, so it never pushes the index past its cap.
      if (!known.deleted && !tokens.has(id)) tokens.set(id, known);
      return known;
    }
    const created: TokenState = { id, liveUntilMs, deleted: false, expired: false, judgedAt: 0 };
    tokens.set(id, created);
    reachable.set(id, new WeakRef(created));
    return created;
  }

  /** The state for `id`: the one the index keeps, or else one an issued handle or pending operation still holds. */
  function find(id: string): TokenState | undefined {
    return tokens.get(id) ?? reachable.get(id)?.deref();
  }

  /**
   * The state a holder of `token` uses now: the index's state for its ID. A
   * state the index forgot (expired and unused) and a later `list` replaced
   * passes what it knew to the newer one: a confirmed delete on either side
   * makes the result terminal, and the later expiry (with its judgement) wins.
   */
  function current(token: TokenState): TokenState {
    const known = find(token.id);
    if (known === undefined || known === token) return token;
    known.deleted ||= token.deleted;
    observe(known, token.liveUntilMs, token.expired);
    known.judgedAt = Math.max(known.judgedAt, token.judgedAt);
    return known;
  }

  /** Records that a revoke or cleanup judged `token` past its expiry, kept in the index so a later `list` reaches it (and may reopen it). */
  function markExpired(token: TokenState): void {
    token.expired = true;
    token.judgedAt = ++judgements;
    if (!tokens.has(token.id)) tokens.set(token.id, token);
  }

  /**
   * Runs `use` with the one state for `held`'s ID kept in the index, so a
   * `list` meanwhile reaches the state `use` judges by: a state the index
   * holds for the ID is adopted through `current`, and one it forgot is put
   * back, never left aside for a `list` to build a second state beside.
   */
  async function pinned<T>(held: TokenState, use: (token: TokenState) => Promise<T>): Promise<T> {
    const token = current(held);
    if (!tokens.has(token.id)) tokens.set(token.id, token);
    inUse.set(token, (inUse.get(token) ?? 0) + 1);
    try {
      return await use(token);
    } finally {
      const left = inUse.get(token)! - 1;
      if (left > 0) inUse.set(token, left);
      else {
        inUse.delete(token);
        capDeleted();
      }
    }
  }

  /**
   * Stops keeping the states that nothing pending uses of tokens past their
   * latest reported expiry plus skew (judged expired or not), and of
   * confirmed deletes past the cap (`capDeleted`); a pending POST or scan
   * still gets the ones it needs through its watch (`forget`). A state with no
   * readable expiry is kept until its delete is confirmed. A state an issued
   * handle still holds stays reachable through `find`, so a later `list`
   * reaches it whatever its prefix, and the handle never gets a second state.
   */
  function pruneTokens(): void {
    const nowMs = clock();
    for (const [id, token] of tokens) {
      if (!token.deleted && !inUse.has(token) && nowMs >= token.liveUntilMs + MAX_CLOCK_SKEW_MS) forget(id, token);
    }
    for (const [id, ref] of reachable) if (ref.deref() === undefined) reachable.delete(id);
    capDeleted();
  }

  /**
   * Keeps at most the `MAX_DELETED_TOKENS` most recently confirmed deletes
   * (the index orders them by confirmation) that nothing pending uses; one in
   * use is not counted, so it never pushes a newer delete out. Runs whenever
   * a revoke or cleanup finishes, and before each mint, revoke and list.
   */
  function capDeleted(): void {
    let excess = -MAX_DELETED_TOKENS;
    for (const token of tokens.values()) if (token.deleted && !inUse.has(token)) excess++;
    for (const [id, token] of tokens) {
      if (excess <= 0) break;
      if (token.deleted && !inUse.has(token)) {
        forget(id, token);
        excess--;
      }
    }
  }

  /**
   * Stops keeping `token`, and records it for each pending POST and scan it
   * concerns (see `Watch`), which may already hold an answer naming its ID
   * read before what the state knows (a confirmed delete, a judged expiry, a
   * later reported expiry): that answer is judged by the state, never by a
   * fresh one. Past `MAX_LISTED_DURING_POSTS` distinct IDs a watch overflows,
   * and its POST is rejected or its scan fails, never trusted.
   */
  function forget(id: string, token: TokenState): void {
    tokens.delete(id);
    for (const watch of watches) {
      if (watch.overflow || !(watch.scan || ended(token) || token.judgedAt > watch.since)) continue;
      if (watch.forgotten.has(id) || watch.forgotten.size < MAX_LISTED_DURING_POSTS) watch.forgotten.set(id, token);
      else {
        watch.overflow = true;
        watch.forgotten.clear();
      }
    }
  }

  /**
   * Runs one POST or scan with a watch, holding each state forgotten
   * meanwhile for `recall`, and judges its answer with `settle` before the
   * watch is released, so nothing forgotten in between escapes it.
   */
  async function watched<T, R>(scan: boolean, run: () => Promise<T>, settle: (result: T, watch: Watch) => R): Promise<R> {
    const watch: Watch = { since: judgements, scan, forgotten: new Map(), overflow: false };
    watches.add(watch);
    try {
      return settle(await run(), watch);
    } finally {
      watches.delete(watch);
    }
  }

  /**
   * Keeps again the state `watch` held for `id` when nothing else reaches it,
   * so the POST or scan answer naming `id` is judged by it: an answer read
   * before a delete, judgement or later expiry never revives or undercuts it.
   */
  function recall(watch: Watch, id: string): void {
    const forgotten = watch.forgotten.get(id);
    if (forgotten === undefined || find(id) !== undefined) return;
    tokens.set(id, forgotten);
    reachable.set(id, new WeakRef(forgotten));
  }

  /**
   * Records the latest expiry a validated `list` scan reported for `id` while
   * a mint POST is pending, whatever the name (none readable counts as
   * latest). Past the cap the map is dropped and every pending mint treats its
   * token as listed with no known expiry, so it is rejected, never returned.
   */
  function observeListed(id: string, liveUntilMs: number): void {
    if (listedOverflow) return;
    const seen = listedDuringPosts.get(id);
    if (seen === undefined && listedDuringPosts.size >= MAX_LISTED_DURING_POSTS) {
      listedOverflow = true;
      listedDuringPosts.clear();
      return;
    }
    listedDuringPosts.set(id, Math.max(seen ?? Number.NEGATIVE_INFINITY, liveUntilMs));
  }

  function handle(token: TokenState, name: string, expiresAtMs: number | undefined): CloudflareTokenRevokeHandle {
    const created = new CloudflareTokenRevokeHandle(HANDLE_CONSTRUCTION, parentAccount, token.id, name, expiresAtMs);
    issued.set(created, token);
    return created;
  }

  /**
   * Sends one request; a transport failure or timeout becomes a redacted,
   * retryable `provider_unavailable`. The deadline holds even for a `fetch`
   * that ignores the abort signal: the request is raced against it. The
   * status is read once, guarded, and returned with the response.
   */
  async function send(method: string, path: string, body: string | undefined, timeoutMs: number, secrets: readonly string[]): Promise<{ response: Response; status: number }> {
    const controller = new AbortController();
    const fetched = new Promise<Response>((resolve) =>
      resolve(
        doFetch(`${baseUrl}${path}`, {
          method,
          headers: { accept: 'application/json', authorization: `Bearer ${apiToken}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
          body,
          signal: controller.signal,
          redirect: 'manual',
        }),
      ),
    );
    let outcome: Response | typeof TIMED_OUT;
    try {
      outcome = await within(fetched, timeoutMs);
    } catch (error) {
      throw fail('provider_unavailable', `Cloudflare could not be reached (${method} ${path})`, secrets, { retryable: true, cause: transportCause(error, secrets) });
    }
    if (outcome === TIMED_OUT) {
      controller.abort();
      // A late answer is discarded unread.
      fetched.then(discard, () => undefined);
      throw fail('provider_unavailable', `Cloudflare did not answer ${method} ${path} in time`, secrets, { retryable: true });
    }
    let status: unknown;
    try {
      status = (outcome as { status?: unknown } | null)?.status;
    } catch {
      status = undefined;
    }
    if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) {
      discard(outcome);
      throw fail('provider_unavailable', `The fetch for ${method} ${path} answered without a readable HTTP status`, secrets, { retryable: true });
    }
    return { response: outcome, status };
  }

  /**
   * Every token in the account, reading every page `total_pages` advertises,
   * or, when the answer has no `total_pages` (as Cloudflare documents it),
   * `total_count` divided by `per_page`, rounded up. Fails rather than return
   * a partial list: the page count and `total_count` are fixed by page 1, every later page must repeat them, and the scan must
   * end with exactly `total_count` distinct tokens. An offset scan of a list
   * that changes while it is read can still miss a token (one deleted and one
   * created between pages), so a list never proves a token absent.
   */
  async function listTokens(secrets: readonly string[]): Promise<ListedToken[]> {
    const tokens = new Map<string, ListedToken>();
    /** Fixed by page 1: every later page must agree, or the list may be partial. */
    let pages: number | undefined;
    let count: number | undefined;
    for (let page = 1; ; page++) {
      const { response, status } = await send('GET', `/accounts/${parentAccount}/tokens?page=${page}&per_page=${LIST_PAGE_SIZE}`, undefined, REQUEST_TIMEOUT_MS, secrets);
      const text = await readBody(response);
      if (status !== 200) throw statusFailure(status, 'listing tokens', providerMessage(text, secrets, true), secrets);
      const record = parseJson(text);
      const result = record?.result;
      const info = record?.result_info;
      const fields = typeof info === 'object' && info !== null ? (info as Record<string, unknown>) : undefined;
      const totalCount = fields?.total_count;
      const perPage = fields?.per_page;
      const totalPages =
        fields?.total_pages !== undefined ? fields.total_pages
        : isCount(totalCount) && isCount(perPage) && perPage > 0 ? Math.ceil(totalCount / perPage)
        : undefined;
      // Without a page count and total_count the minter cannot tell whether it saw every token, so a sweeper could miss an orphan.
      if (record?.success !== true || !Array.isArray(result) || !isCount(totalPages) || !isCount(totalCount)) {
        throw fail('provider_error', 'Cloudflare answered the token list with a body the minter cannot read', secrets, { status: 200 });
      }
      // Fixed diagnostics only: these fields are provider-controlled.
      if (fields!.page !== page) {
        throw fail('provider_error', `Cloudflare answered a different page of the token list than page ${page}`, secrets, { status: 200, retryable: true });
      }
      if (pages === undefined) {
        if (totalPages > MAX_LIST_PAGES) {
          throw fail('provider_error', `The account has more than ${MAX_LIST_PAGES * LIST_PAGE_SIZE} tokens; list stops there`, secrets, { status: 200 });
        }
        pages = totalPages;
        count = totalCount;
      } else if (totalPages !== pages || totalCount !== count) {
        throw fail('provider_error', 'The token list changed while it was read (total_pages or total_count)', secrets, { status: 200, retryable: true });
      }
      if (result.length > 0 && page > pages) {
        throw fail('provider_error', 'Cloudflare listed tokens on a page past total_pages', secrets, { status: 200, retryable: true });
      }
      for (const item of result as unknown[]) {
        const { id, name, status, expires_on: expiresOn } = (typeof item === 'object' && item !== null ? item : {}) as Record<string, unknown>;
        if (typeof id !== 'string' || !CLOUDFLARE_ID.test(id) || typeof name !== 'string') {
          throw fail('provider_error', 'Cloudflare listed a token without a readable id and name', secrets, { status: 200 });
        }
        const parsed = parseCloudflareTime(expiresOn);
        const expiresAtMs = Number.isNaN(parsed) ? undefined : parsed;
        const seen = tokens.get(id);
        // A token listed twice keeps its first name and the later of its expiries (none readable counts as latest).
        if (!seen) tokens.set(id, { id, name, status, expiresAtMs });
        else if (seen.expiresAtMs !== undefined && (expiresAtMs === undefined || expiresAtMs > seen.expiresAtMs)) tokens.set(id, { ...seen, expiresAtMs });
      }
      if (page >= pages) break;
    }
    if (tokens.size !== count) {
      throw fail('provider_error', 'The token list changed while it was read (it did not hold total_count tokens)', secrets, { status: 200, retryable: true });
    }
    return [...tokens.values()];
  }

  /**
   * Deletes a token, resolving only when the deletion is confirmed: a 2xx whose
   * body reports success for this token ID. A 404 is not proof (it may be a
   * wrong route, and a list read while tokens change can miss one): it rejects
   * retryably, and the caller decides by the token's expiry. A confirmed delete
   * reaches every handle and pending operation sharing `token`.
   */
  async function deleteToken(token: TokenState, secrets: readonly string[]): Promise<void> {
    const { response, status } = await send('DELETE', `/accounts/${parentAccount}/tokens/${token.id}`, undefined, REQUEST_TIMEOUT_MS, secrets);
    const text = await readBody(response);
    if (status >= 200 && status < 300) {
      const record = parseJson(text);
      const result = record?.result;
      const id = typeof result === 'object' && result !== null ? (result as Record<string, unknown>).id : undefined;
      if (record?.success !== true || id !== token.id) {
        throw fail('provider_error', `Cloudflare answered ${status} to deleting the token without confirming the delete${providerMessage(text, secrets, true)}`, secrets, {
          status,
          retryable: true,
        });
      }
    } else if (status === 404) {
      throw fail('provider_error', 'Cloudflare answered 404 to deleting the token; a 404 does not prove it deleted, so it may be live until its expires_on', secrets, {
        status,
        retryable: true,
      });
    } else {
      throw statusFailure(status, 'deleting the token', providerMessage(text, secrets, true), secrets);
    }
    token.deleted = true;
    // The index keeps the most recent confirmed deletes: move this one to the end.
    if (tokens.get(token.id) === token) {
      tokens.delete(token.id);
      tokens.set(token.id, token);
    }
  }

  /**
   * Whether `token` is inactive by the minter's clock now. A clock that fails
   * counts the token live unless its state is terminal, so cleanup still
   * asks Cloudflare.
   */
  function inactiveNow(token: TokenState): boolean {
    try {
      return inactive(token, clock());
    } catch {
      return ended(token);
    }
  }

  /**
   * Deletes a token for cleanup, retrying a retryable failure. Before each
   * attempt, including after each retry delay, it stops once the shared state
   * is inactive: deleted, or past its latest reported expiry plus skew.
   */
  async function deleteWithRetry(token: TokenState, secrets: readonly string[]): Promise<void> {
    for (let attempt = 0; attempt < CLEANUP_ATTEMPTS; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, retryDelay * 2 ** (attempt - 1)));
      if (inactiveNow(token)) return;
      try {
        return await deleteToken(token, secrets);
      } catch (error) {
        if (!(error instanceof CredentialMinterError) || !error.retryable) return;
      }
    }
  }

  /**
   * Deletes a token Cloudflare issued that the minter will not return, then
   * fails. `expiresAtMs` is the `expires_on` Cloudflare reported, if readable,
   * for the error's handle. The handle's name is redacted with the answer's
   * secrets, so a value Cloudflare echoed that matches the session ID stays
   * out of it. A token that is inactive (deleted, or past its latest reported
   * expiry plus skew) gets no DELETE and no handle: `provider_error`. A
   * failing clock counts the token live. The caller pins `token` for the cleanup.
   */
  async function rejectToken(token: TokenState, name: string, expiresAtMs: number | undefined, problem: string, status: number, secrets: readonly string[]): Promise<never> {
    await deleteWithRetry(token, secrets);
    // A concurrent revoke (of a handle `list` returned) may have confirmed the delete while this cleanup failed.
    if (token.deleted) throw fail('provider_error', `Cloudflare issued a token that ${problem}; it was deleted`, secrets, { status });
    // Past its latest reported expires_on plus skew, the token is no longer live, as revoke() judges it: no handle is needed.
    if (inactiveNow(token)) {
      markExpired(token);
      throw fail('provider_error', `Cloudflare issued a token that ${problem}; it is past its expires_on`, secrets, { status });
    }
    throw fail('rejected_credential_not_revoked', `Cloudflare issued a token that ${problem}, and deleting it failed; revoke the revokeHandle`, secrets, {
      status,
      revokeHandle: handle(token, redact(name, secrets), expiresAtMs),
    });
  }

  /** Why a token Cloudflare issued is unusable by the clock: expired, or the clock failed (the token is still rejected and deleted). */
  function clockAfterIssue(expiresOnMs: number): string | undefined {
    let nowMs: number;
    try {
      nowMs = clock();
    } catch {
      return 'could not be checked against the minter’s clock';
    }
    return nowMs >= expiresOnMs ? 'expired before its mint finished' : undefined;
  }

  /** Sends the POST and judges its answer, read once by `observeAnswer` before any status branch. */
  async function mintToken(body: ReturnType<typeof buildCreateTokenBody>, expiresOnMs: number): Promise<MintedCredential<CloudflareTokenRevokeHandle>> {
    // While the POST is pending, every validated list scan records what it saw of each ID, whatever the prefix.
    pendingPosts++;
    const since = judgements;
    let answer: Awaited<ReturnType<typeof observeAnswer>>;
    let issuedState: TokenState | undefined;
    try {
      ({ answer, issuedState } = await watched(
        false,
        async () => {
          const sent = await send('POST', `/accounts/${parentAccount}/tokens`, JSON.stringify(body), MINT_REQUEST_TIMEOUT_MS, parentOnly);
          return observeAnswer(sent.response, sent.status, apiToken);
        },
        (result, watch) => {
          const { tokenId, status, issuance, reportedExpiresAtMs: reported } = result;
          // A 4xx with no non-empty result object issued nothing: it is Cloudflare's refusal (thrown below).
          if (tokenId === undefined || (status >= 400 && status < 500 && !issuance)) return { answer: result, issuedState: undefined };
          recall(watch, tokenId);
          const listed = listedOverflow || watch.overflow ? Number.POSITIVE_INFINITY : listedDuringPosts.get(tokenId);
          // The token lives until the expiry Cloudflare reported for it, not the one requested; with none readable, until a confirmed
          // delete. A list during the POST that reported a later or no expires_on raises it, so the problem chain below rejects it.
          return { answer: result, issuedState: tokenState(tokenId, Math.max(reported ?? Number.POSITIVE_INFINITY, listed ?? Number.NEGATIVE_INFINITY)) };
        },
      ));
    } finally {
      if (--pendingPosts === 0) {
        listedDuringPosts.clear();
        listedOverflow = false;
      }
    }
    const { status, fields, secrets, detail, reportedExpiresAtMs: reported } = answer;
    const ok = status >= 200 && status < 300;
    if (status >= 400 && status < 500 && !answer.issuance) throw statusFailure(status, 'creating the token', detail, secrets, true);
    if (issuedState === undefined) {
      if (ok) throw fail('mint_outcome_unknown', `Cloudflare answered ${status} without a readable token; a token may exist until its expires_on, and list() finds it by name`, secrets, { status });
      throw statusFailure(status, 'creating the token', detail, secrets);
    }
    return pinned(issuedState, async (token) => {
      // list() found the token and a revoke deleted it while this answer was in flight: nothing from this POST is live.
      if (token.deleted) throw fail('provider_unavailable', 'The token was revoked before its mint finished; retry to mint a new one', secrets, { status, retryable: true });
      const value = fields!.value;
      const problem =
        !ok ? `came in a ${status} answer`
        : typeof value !== 'string' || !CHILD_VALUE.test(value) ? 'carries no usable value'
        : value.includes(apiToken) ? 'carries the parent token'
        : answer.record!.success !== true ? 'was not reported as a success'
        : fields!.name !== body.name ? 'has a different name'
        : reported !== expiresOnMs ? 'has a different expires_on'
        // A list() while the POST was in flight may have reported this ID with a later or no expires_on.
        : token.liveUntilMs > expiresOnMs ? 'was listed with a later or unknown expires_on'
        // A revoke of a listed handle for this ID resolved it as expired, even if this answer reopened that judgement for its
        // cleanup: it must not come back as a live credential.
        : token.expired || token.judgedAt > since ? 'was already judged past its expires_on'
        : fields!.status !== undefined && fields!.status !== 'active' ? 'is not active'
        : canonicalPolicies(fields!.policies) !== canonicalPolicies(body.policies) ? 'has different policies'
        : clockAfterIssue(expiresOnMs);
      if (problem !== undefined || typeof value !== 'string') return rejectToken(token, body.name, reported, problem ?? 'carries no usable value', status, secrets);
      return Object.freeze({ secret: value, expiresAt: new Date(expiresOnMs), revokeHandle: handle(token, body.name, expiresOnMs) });
    });
  }

  function approvedScope(scope: unknown): CloudflareTokenNormalizedScope {
    if (typeof scope === 'object' && scope !== null) {
      try {
        grammar.classifyScope(scope as CloudflareTokenNormalizedScope);
        return scope as CloudflareTokenNormalizedScope;
      } catch {
        // Not a snapshot of this grammar: normalise it as input below.
      }
    }
    const normalized = grammar.normalize(scope as CloudflareTokenScope);
    if (!normalized.ok) {
      throw notGrantable('The scope is not a valid Cloudflare token scope', parentOnly, { violations: normalized.violations });
    }
    return normalized.scope;
  }

  const minter: CloudflareTokenMinter = {
    provider: PROVIDER,
    grammar,

    async mint(request: CredentialMintRequest<CloudflareTokenInstallation, CloudflareTokenMintScope>): Promise<MintedCredential<CloudflareTokenRevokeHandle>> {
      if (typeof request !== 'object' || request === null) throw fail('invalid_request', 'mint needs { installation, scope, ttl }', parentOnly);
      // Read each field once (a getter could answer differently on a second read), and keep nothing a throwing getter said.
      let fields: { scope: unknown; ttl: unknown; idempotencyKey: unknown; accountId: unknown; sessionId: unknown };
      try {
        const { installation, scope, ttl, idempotencyKey } = request as { [K in keyof typeof request]: unknown };
        const known = typeof installation === 'object' && installation !== null ? (installation as Record<string, unknown>) : undefined;
        fields = { scope, ttl, idempotencyKey, accountId: known?.accountId, sessionId: known?.sessionId };
      } catch {
        throw fail('invalid_request', 'mint could not read its request', parentOnly);
      }
      const { scope, ttl, idempotencyKey, accountId, sessionId } = fields;
      if (accountId !== parentAccount) throw fail('invalid_request', 'installation.accountId must be the parent token’s account', parentOnly);
      if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) {
        throw fail('invalid_request', 'installation.sessionId must be 1 to 64 of A-Z a-z 0-9 . _ -', parentOnly);
      }
      // The token name is sent to Cloudflare and carried on revoke handles (including an error's), so it may hold
      // nothing redaction would remove: not the parent token, and no run shaped like an API token.
      if (redact(`${namePrefix}${sessionId}`, parentOnly) !== `${namePrefix}${sessionId}`) {
        throw fail('invalid_request', 'installation.sessionId must not contain the parent token or anything shaped like an API token', parentOnly);
      }
      if (typeof ttl !== 'number' || !Number.isSafeInteger(ttl) || ttl < CLOUDFLARE_TOKEN_MIN_LIFETIME_SECONDS) {
        throw fail('invalid_request', `ttl must be a whole number of seconds, at least ${CLOUDFLARE_TOKEN_MIN_LIFETIME_SECONDS}`, parentOnly);
      }
      // Keys are not held yet (a follow-up adds them): refuse one rather than mint as if it were honoured.
      if (idempotencyKey !== undefined) {
        throw fail('invalid_request', 'The Cloudflare token minter does not accept an idempotencyKey yet; mint without one and reconcile through list()', parentOnly);
      }
      const approved = approvedScope(scope);
      if (approved.account[0] !== accountId) throw notGrantable('The scope names a different account than the installation', parentOnly);
      const subset = grammar.isSubset(approved as unknown as CloudflareTokenScope, parentScope as unknown as CloudflareTokenScope);
      if (!subset.ok) {
        throw notGrantable('The scope is not a subset of the parent token’s scope', parentOnly, { violations: subset.violations });
      }
      // ttl is a checked integer; the lifetime is not quoted, since a snapshot's fields are caller-controlled.
      if (!(ttl <= approved.lifetime)) throw notGrantable(`ttl ${ttl} exceeds the scope's lifetime`, parentOnly);
      let policies;
      try {
        policies = toTokenPolicies(approved, grammar.permissionGroups);
      } catch (error) {
        throw notGrantable(error instanceof TypeError ? error.message : 'The scope cannot be a child token’s policies', parentOnly);
      }

      const name = `${namePrefix}${sessionId}`;
      const nowMs = clock();
      const body = buildCreateTokenBody(name, policies, nowMs + ttl * 1000);
      try {
        assertCreateTokenBody(body, nowMs, ttl);
      } catch (error) {
        throw fail('invalid_request', (error as Error).message, parentOnly);
      }
      pruneTokens();
      return mintToken(body, parseCloudflareTime(body.expires_on));
    },

    async revoke(revokeHandle: CloudflareTokenRevokeHandle): Promise<void> {
      const held = issued.get(revokeHandle);
      if (!held) throw new TypeError('revoke needs a revokeHandle this Cloudflare token minter returned');
      const token = current(held);
      if (token !== held) issued.set(revokeHandle, token);
      // A confirmed delete, or an earlier revoke or cleanup that found the token expired (with no later expiry reported
      // since), resolves before the clock is read, so a failing now() cannot turn it into an error.
      if (ended(token)) return;
      pruneTokens();
      // A token past its expiry needs no request, until a later listed expiry reopens it. A failed DELETE is checked again: a
      // concurrent revoke of another handle for this token may have confirmed the delete meanwhile, a list may have reported
      // a later expiry, or the token may have expired. The state stays indexed meanwhile, so a list reaches it.
      if (inactive(token, clock())) return markExpired(token);
      await pinned(token, async (state) => {
        if (state !== token) issued.set(revokeHandle, state);
        if (ended(state)) return;
        try {
          await deleteToken(state, parentOnly);
        } catch (error) {
          if (ended(state)) return;
          if (!inactive(state, clock())) throw error;
          markExpired(state);
        }
      });
    },

    async list(listOptions: { readonly namePrefix: string }): Promise<CloudflareTokenListing[]> {
      let prefix: unknown;
      try {
        prefix = typeof listOptions === 'object' && listOptions !== null ? listOptions.namePrefix : undefined;
      } catch {
        throw fail('invalid_request', 'list could not read its options', parentOnly);
      }
      if (typeof prefix !== 'string' || !prefix.startsWith(namePrefix)) {
        throw fail('invalid_request', `list needs a namePrefix that starts with ${JSON.stringify(namePrefix)}`, parentOnly);
      }
      // The rows are judged before the watch is released, so a state forgotten in between still reaches them.
      return watched(true, () => listTokens(parentOnly), (scanned, watch) => {
        // A state forgotten while the scan ran (a confirmed delete, a judged or a later expiry) still reaches its rows.
        for (const token of scanned) recall(watch, token.id);
        // The validated scan's expiry reaches every token the minter already tracks, whatever its name, before anything is
        // pruned: it extends that token's handles and pending operations. The prefix only chooses the listings returned.
        for (const token of scanned) if (find(token.id)) tokenState(token.id, token.expiresAtMs ?? Number.POSITIVE_INFINITY);
        // A mint whose POST is pending does not track its ID yet: record every ID the scan saw for it to check.
        if (pendingPosts > 0) for (const token of scanned) observeListed(token.id, token.expiresAtMs ?? Number.POSITIVE_INFINITY);
        // Past the watch's bound a forgotten state may be missing from the rows' judgement: the expiries above only raise what
        // is known, so they still apply, but no listing is returned.
        if (watch.overflow) throw fail('provider_error', 'The token list changed while it was read (too many tokens changed meanwhile)', parentOnly, { status: 200, retryable: true });
        pruneTokens();
        const found: CloudflareTokenListing[] = [];
        for (const token of scanned) {
          const liveUntilMs = token.expiresAtMs ?? Number.POSITIVE_INFINITY;
          if (!token.name.startsWith(prefix)) continue;
          // The prefix matches the raw name; a name holding the parent token or a run shaped like a token is shown redacted.
          const name = redact(token.name, parentOnly);
          found.push(Object.freeze({
            id: token.id,
            name,
            status: typeof token.status === 'string' && LISTED_STATUSES.has(token.status) ? token.status : 'unknown',
            expiresAt: token.expiresAtMs === undefined ? undefined : new Date(token.expiresAtMs),
            revokeHandle: handle(tokenState(token.id, liveUntilMs), name, token.expiresAtMs),
          }));
        }
        return found;
      });
    },
  };
  const frozen = Object.freeze(minter);
  keptStates.set(frozen, () => tokens.size);
  return frozen;
}

/** Each minter's count of token states it keeps, for `keptTokenStates`. */
const keptStates = new WeakMap<CloudflareTokenMinter, () => number>();

/** @internal Test-only (not exported by the package): how many token states `minter` keeps in its index. */
export function keptTokenStates(minter: CloudflareTokenMinter): number | undefined {
  return keptStates.get(minter)?.();
}
