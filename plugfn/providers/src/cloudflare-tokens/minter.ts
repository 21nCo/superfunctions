import { CredentialMinterError, ScopeNotGrantable } from '@plugfn/core/credentials';
import type { CredentialMinter, CredentialMinterErrorOptions, CredentialMintRequest, MintedCredential } from '@plugfn/core/credentials';
import type { ScopeViolation } from '@plugfn/core/scopes';
import {
  CLOUDFLARE_ID,
  CLOUDFLARE_TOKEN_MAX_LIFETIME_SECONDS,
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
/** A parent token value: printable ASCII, safe in an `Authorization` header. */
const TOKEN_VALUE = /^[\x21-\x7e]{1,4096}$/;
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
/** The grammar's dimensions, the only names a violation may keep. */
const DIMENSIONS = new Set(['account', 'permissionGroups', 'zones', 'workersScripts', 'lifetime']);
/** Transport error names a cause may keep: a fixed list, so no caller-chosen text gets through. */
const ERROR_NAMES = new Set(['Error', 'TypeError', 'AbortError', 'TimeoutError', 'NetworkError', 'RangeError', 'SyntaxError']);
/** Node's errno and undici codes, such as `ECONNRESET` or `UND_ERR_SOCKET`. */
const ERROR_CODE = /^(?:E[A-Z]{2,15}|UND_ERR_[A-Z_]{1,24})$/;
const MAX_MESSAGE_LENGTH = 200;
const MAX_BODY_BYTES = 1024 * 1024;
const MINT_REQUEST_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 10_000;
const BODY_READ_TIMEOUT_MS = 10_000;
const CLEANUP_ATTEMPTS = 3;
const DEFAULT_CLEANUP_RETRY_DELAY_MS = 250;
const LIST_PAGE_SIZE = 50;
const MAX_LIST_PAGES = 100;
/** How far Cloudflare's clock may be behind ours: a key is held this long past its token's `expires_on`. */
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
const MAX_IDEMPOTENCY_KEY_LENGTH = 256;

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
  /**
   * Milliseconds on the clock idempotency-key holds are measured on;
   * `performance.now` by default (on Workers it follows `Date.now()`).
   */
  readonly monotonicNow?: () => number;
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
  /** Cloudflare's status: `active`, `disabled` or `expired`. */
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
 * `cause.code` (such as `ECONNRESET`), each only from a fixed vocabulary, and
 * a fixed message. The thrown message is never kept: a `fetch` wrapper may put
 * anything in it, including a child value the minter does not know at that
 * point. Every read is guarded.
 */
function transportCause(error: unknown): Error {
  let name = 'Error';
  let code = '';
  try {
    if (error instanceof Error) {
      const rawName: unknown = error.name;
      if (typeof rawName === 'string' && ERROR_NAMES.has(rawName)) name = rawName;
      const inner: unknown = error.cause;
      const rawCode: unknown = typeof inner === 'object' && inner !== null ? (inner as { code?: unknown }).code : undefined;
      if (typeof rawCode === 'string' && ERROR_CODE.test(rawCode)) code = ` (${rawCode})`;
    }
  } catch {
    // Unreadable: keep the defaults.
  }
  const cause = new Error(`the request failed${code}`);
  cause.name = name;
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
 * `codesOnly`), redacted and truncated, or '' when the body has none. Answers
 * about an existing child token (delete, list) use `codesOnly`: the minter
 * no longer knows the child's value there, so it cannot redact an echo of it.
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

interface KeyedMint {
  readonly fingerprint: string;
  /**
   * Hold-clock time after which no token from this key's POST can be live:
   * `expires_on` plus skew. Raised, before the mint settles, to any later
   * `expires_on` a POST answer reports (even one without a readable token
   * ID), and to `Infinity` for a rejected token with none, until a delete of
   * that token is confirmed.
   */
  holdUntil: number;
  /** Hold-clock time after which the credential is no longer returned again. */
  readonly reuseUntil: number;
  /** Hold-clock time after which a same-key caller stops waiting for the first mint. */
  readonly joinUntil: number;
  /** The hold-clock time for a token that expires at `expiresAtMs` on the wall clock, plus skew. */
  readonly holdFor: (expiresAtMs: number) => number;
  /** The requested `expires_on`, kept privately: the credential's `expiresAt` Date can be changed by a caller. */
  readonly expiresOnMs: number;
  readonly settled: Promise<void>;
  done: boolean;
  /** The token from this key's POST was confirmed deleted. */
  revoked: boolean;
  /** The token ID the POST answer named, recorded before any cleanup request. */
  tokenId: string | undefined;
  credential: MintedCredential<CloudflareTokenRevokeHandle> | undefined;
  error: unknown;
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
 * resolves only when Cloudflare confirms the delete, or answers 404 and both
 * `GET /accounts/{id}/tokens/{token_id}` answers 404 and a full token list no
 * longer has the token. `list({ namePrefix })` pages through
 * `GET /accounts/{id}/tokens` and keeps the tokens with that name prefix.
 *
 * A same-key mint waits for a pending one until that mint's own deadlines
 * (POST, body and three cleanup DELETEs) have passed; a cleanup that must
 * prove a 404 with extra reads can take longer, and the waiting caller then
 * rejects with `mint_outcome_unknown` while the key stays held, and a later
 * same-key mint returns the outcome the first one settled to.
 *
 * A POST that fails after it was sent (no answer within 30 seconds, a
 * connection failure, a 5xx, or a success whose body cannot be read) may
 * still have created a token. It expires at its `expires_on`, and `list`
 * finds it by name so a sweeper can delete it.
 *
 * A child value must have Cloudflare's shape (40 or more of
 * `A-Z a-z 0-9 _ -`); a token with any other value is deleted and the mint
 * fails. Neither the parent token nor a child token value is ever logged, and
 * no error message, field or cause contains them: scope violations never
 * quote the caller's input.
 */
export function createCloudflareTokenMinter(options: CloudflareTokenMinterOptions): CloudflareTokenMinter {
  if (typeof options !== 'object' || options === null) throw new TypeError('Cloudflare token minter: options are required');
  const apiTokenOption: unknown = options.apiToken;
  if (typeof apiTokenOption !== 'string' || !TOKEN_VALUE.test(apiTokenOption)) throw new TypeError('Cloudflare token minter: apiToken must be the parent API token');
  const apiToken: string = apiTokenOption;
  const parentOnly: readonly string[] = [apiToken];
  const grammar = createCloudflareTokenScopeGrammar(options.permissionGroups);
  const parent = grammar.normalize(options.parentScope);
  if (!parent.ok) throw new TypeError('Cloudflare token minter: parentScope does not fit the Cloudflare token grammar');
  const parentScope = parent.scope;
  const parentAccount = parentScope.account[0]!;
  const namePrefix = options.namePrefix ?? DEFAULT_NAME_PREFIX;
  if (typeof namePrefix !== 'string' || !NAME_PREFIX.test(namePrefix)) {
    throw new TypeError('Cloudflare token minter: namePrefix must be 1 to 32 of A-Z a-z 0-9 . _ - followed by ":"');
  }
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const doFetch = optionalFunction<typeof fetch>(options.fetch, 'fetch') ?? ((input, init) => fetch(input, init));
  const now = optionalFunction<() => number>(options.now, 'now') ?? (() => Date.now());
  const holdClock = optionalFunction<() => number>(options.monotonicNow, 'monotonicNow') ?? (() => performance.now());
  const retryDelay = options.cleanupRetryDelayMs ?? DEFAULT_CLEANUP_RETRY_DELAY_MS;
  if (typeof retryDelay !== 'number' || !Number.isFinite(retryDelay) || retryDelay < 0) {
    throw new TypeError('Cloudflare token minter: cleanupRetryDelayMs must be a non-negative number');
  }
  const joinWaitMs = MINT_REQUEST_TIMEOUT_MS + BODY_READ_TIMEOUT_MS + CLEANUP_ATTEMPTS * (REQUEST_TIMEOUT_MS + BODY_READ_TIMEOUT_MS + 4 * retryDelay);
  const issued = new WeakSet<CloudflareTokenRevokeHandle>();
  /** Handles whose token a revoke confirmed deleted; weak, so it never outgrows the handles callers keep. */
  const revokedHandles = new WeakSet<CloudflareTokenRevokeHandle>();
  /**
   * Token IDs a delete confirmed, shared by every handle and keyed mint for
   * that token, each kept until the hold-clock time after which the token
   * would have expired anyway (its `expires_on`, or the longest lifetime a
   * child can have, plus skew).
   */
  const deletedTokens = new Map<string, number>();
  const keyedMints = new Map<string, KeyedMint>();
  /** Errors after which no token from the POST can be live, so a key is freed at once. */
  const notIssued = new WeakSet<object>();

  function handle(tokenId: string, name: string, expiresAtMs: number | undefined): CloudflareTokenRevokeHandle {
    const created = new CloudflareTokenRevokeHandle(HANDLE_CONSTRUCTION, parentAccount, tokenId, name, expiresAtMs);
    issued.add(created);
    return created;
  }

  /**
   * A confirmed delete: records the token ID for every handle and keyed mint,
   * and frees every key whose POST issued that token, pending or finished.
   */
  function confirmDeleted(tokenId: string, expiresAtMs: number | undefined): void {
    const left = expiresAtMs === undefined ? CLOUDFLARE_TOKEN_MAX_LIFETIME_SECONDS * 1000 : Math.max(0, expiresAtMs - now());
    deletedTokens.set(tokenId, Math.max(deletedTokens.get(tokenId) ?? 0, holdClock() + left + MAX_CLOCK_SKEW_MS));
    releaseDeleted(tokenId);
  }

  /**
   * Frees every key whose POST issued `tokenId`, a token known to be deleted,
   * whether its mint finished or is still pending (its cleanup may never
   * settle, as when a Worker invocation ended). Only the entry the map holds
   * is removed, so a newer mint under the same key is never touched.
   */
  function releaseDeleted(tokenId: string): void {
    for (const [key, entry] of keyedMints) {
      if (entry.tokenId === tokenId) {
        entry.revoked = true;
        keyedMints.delete(key);
      }
    }
  }

  function isDeleted(tokenId: string): boolean {
    const until = deletedTokens.get(tokenId);
    if (until === undefined) return false;
    if (holdClock() < until) return true;
    deletedTokens.delete(tokenId);
    return false;
  }

  /**
   * Sends one request; a transport failure or timeout becomes a redacted,
   * retryable `provider_unavailable`. The deadline holds even for a `fetch`
   * that ignores the abort signal: the request is raced against it.
   */
  async function send(method: string, path: string, body: string | undefined, timeoutMs: number, secrets: readonly string[]): Promise<Response> {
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
      throw fail('provider_unavailable', `Cloudflare could not be reached (${method} ${path})`, secrets, { retryable: true, cause: transportCause(error) });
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
    return outcome;
  }

  /**
   * Every token in the account, reading every page `total_pages` advertises.
   * Fails rather than return a partial list: `total_pages` and `total_count`
   * are fixed by page 1, every later page must repeat them, and the scan must
   * end with exactly `total_count` distinct tokens. An offset scan of a list
   * that changes while it is read can still miss a token (one deleted and one
   * created between pages), so a list never proves a token absent on its own.
   */
  async function listTokens(secrets: readonly string[]): Promise<ListedToken[]> {
    const tokens = new Map<string, ListedToken>();
    /** Fixed by page 1: every later page must agree, or the list may be partial. */
    let pages: number | undefined;
    let count: number | undefined;
    for (let page = 1; ; page++) {
      const response = await send('GET', `/accounts/${parentAccount}/tokens?page=${page}&per_page=${LIST_PAGE_SIZE}`, undefined, REQUEST_TIMEOUT_MS, secrets);
      const text = await readBody(response);
      if (response.status !== 200) throw statusFailure(response.status, 'listing tokens', providerMessage(text, secrets, true), secrets);
      const record = parseJson(text);
      const result = record?.result;
      const info = record?.result_info;
      const fields = typeof info === 'object' && info !== null ? (info as Record<string, unknown>) : undefined;
      const totalPages = fields?.total_pages;
      const totalCount = fields?.total_count;
      // Without total_pages and total_count the minter cannot tell whether it saw every token, so a sweeper could miss an orphan.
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
        const expiresAtMs = parseCloudflareTime(expiresOn);
        if (!tokens.has(id)) tokens.set(id, { id, name, status, expiresAtMs: Number.isNaN(expiresAtMs) ? undefined : expiresAtMs });
      }
      if (page >= pages) break;
    }
    if (tokens.size !== count) {
      throw fail('provider_error', 'The token list changed while it was read (it did not hold total_count tokens)', secrets, { status: 200, retryable: true });
    }
    return [...tokens.values()];
  }

  /**
   * After a DELETE answered 404, proves the token gone: a direct
   * `GET /accounts/{id}/tokens/{token_id}` must answer 404 too (a 404 to the
   * DELETE alone may be a wrong route), and a full token list must not have
   * it. Anything else rejects, retryably when the token may still exist.
   */
  async function confirmAbsent(tokenId: string, secrets: readonly string[]): Promise<void> {
    const response = await send('GET', `/accounts/${parentAccount}/tokens/${tokenId}`, undefined, REQUEST_TIMEOUT_MS, secrets);
    const text = await readBody(response);
    if (response.status >= 200 && response.status < 300) {
      throw fail('provider_error', 'Cloudflare answered 404 to deleting a token it still returns', secrets, { status: response.status, retryable: true });
    }
    if (response.status !== 404) throw statusFailure(response.status, 'reading the token', providerMessage(text, secrets, true), secrets);
    if ((await listTokens(secrets)).some((token) => token.id === tokenId)) {
      throw fail('provider_error', 'Cloudflare answered 404 to deleting a token it still lists', secrets, { status: 404, retryable: true });
    }
  }

  /**
   * Deletes a token, resolving only when the deletion is confirmed: a 2xx whose
   * body reports success for this token ID, or a 404 that `confirmAbsent` proves.
   */
  async function deleteToken(tokenId: string, expiresAtMs: number | undefined, secrets: readonly string[]): Promise<void> {
    const response = await send('DELETE', `/accounts/${parentAccount}/tokens/${tokenId}`, undefined, REQUEST_TIMEOUT_MS, secrets);
    const text = await readBody(response);
    const { status } = response;
    if (status >= 200 && status < 300) {
      const record = parseJson(text);
      const result = record?.result;
      const id = typeof result === 'object' && result !== null ? (result as Record<string, unknown>).id : undefined;
      if (record?.success !== true || id !== tokenId) {
        throw fail('provider_error', `Cloudflare answered ${status} to deleting the token without confirming the delete${providerMessage(text, secrets, true)}`, secrets, {
          status,
          retryable: true,
        });
      }
    } else if (status === 404) {
      await confirmAbsent(tokenId, secrets);
    } else {
      throw statusFailure(status, 'deleting the token', providerMessage(text, secrets, true), secrets);
    }
    confirmDeleted(tokenId, expiresAtMs);
  }

  async function deleteWithRetry(tokenId: string, expiresAtMs: number | undefined, secrets: readonly string[]): Promise<boolean> {
    for (let attempt = 0; attempt < CLEANUP_ATTEMPTS; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, retryDelay * 2 ** (attempt - 1)));
      try {
        await deleteToken(tokenId, expiresAtMs, secrets);
        return true;
      } catch (error) {
        if (!(error instanceof CredentialMinterError) || !error.retryable) return false;
      }
    }
    return false;
  }

  /**
   * Deletes a token Cloudflare issued that the minter will not return, then
   * fails. `expiresAtMs` is the `expires_on` Cloudflare reported, if readable:
   * the token may be live until then, so before any cleanup request a keyed
   * mint's key is held that long plus skew (with none, until a confirmed
   * delete frees it).
   */
  async function rejectToken(
    tokenId: string,
    name: string,
    expiresAtMs: number | undefined,
    problem: string,
    status: number,
    secrets: readonly string[],
    entry: KeyedMint | undefined,
  ): Promise<never> {
    if (entry) entry.holdUntil = expiresAtMs === undefined ? Number.POSITIVE_INFINITY : Math.max(entry.holdUntil, entry.holdFor(expiresAtMs));
    // A concurrent revoke (of a handle `list` returned) may have confirmed the delete while this cleanup failed.
    if ((await deleteWithRetry(tokenId, expiresAtMs, secrets)) || isDeleted(tokenId)) {
      const error = fail('provider_error', `Cloudflare issued a token that ${problem}; it was deleted`, secrets, { status });
      notIssued.add(error);
      throw error;
    }
    throw fail('rejected_credential_not_revoked', `Cloudflare issued a token that ${problem}, and deleting it failed; revoke the revokeHandle`, secrets, {
      status,
      revokeHandle: handle(tokenId, name, expiresAtMs),
    });
  }

  async function mintToken(
    body: ReturnType<typeof buildCreateTokenBody>,
    expiresOnMs: number,
    entry: KeyedMint | undefined,
  ): Promise<MintedCredential<CloudflareTokenRevokeHandle>> {
    let response: Response;
    try {
      response = await send('POST', `/accounts/${parentAccount}/tokens`, JSON.stringify(body), MINT_REQUEST_TIMEOUT_MS, parentOnly);
    } catch (error) {
      if (!entry) throw error;
      throw fail('mint_outcome_unknown', 'The token request failed after it was sent; a token may exist until its expires_on, and list() finds it by name', parentOnly, {
        cause: (error as Error).cause,
      });
    }
    const { status } = response;
    if (status < 200 || status >= 300) {
      const text = await readBody(response);
      if (status >= 400 && status < 500) {
        const error = statusFailure(status, 'creating the token', providerMessage(text, parentOnly), parentOnly, true);
        notIssued.add(error);
        throw error;
      }
      if (entry) throw fail('mint_outcome_unknown', `Cloudflare answered ${status} to the token request; a token may exist until its expires_on`, parentOnly, { status });
      throw statusFailure(status, 'creating the token', providerMessage(text, parentOnly), parentOnly);
    }
    const record = parseJson(await readBody(response));
    const result = record?.result;
    const fields = typeof result === 'object' && result !== null && !Array.isArray(result) ? (result as Record<string, unknown>) : undefined;
    const reported = parseCloudflareTime(fields?.expires_on);
    const reportedExpiresAtMs = Number.isNaN(reported) ? undefined : reported;
    // A readable result object sets the hold before the mint settles, whatever the outcome: a token from this POST may be
    // live until the expiry it reports (raised, never lowered), and with none readable the requested one is not assumed,
    // so the key stays held until a confirmed delete. Only an answer with no readable result keeps the requested expiry.
    if (entry && fields) {
      entry.holdUntil = reportedExpiresAtMs === undefined ? Number.POSITIVE_INFINITY : Math.max(entry.holdUntil, entry.holdFor(reportedExpiresAtMs));
    }
    const tokenId = fields?.id;
    if (typeof tokenId !== 'string' || !CLOUDFLARE_ID.test(tokenId)) {
      throw fail('mint_outcome_unknown', `Cloudflare answered ${status} without a readable token; a token may exist until its expires_on, and list() finds it by name`, parentOnly, {
        status,
      });
    }
    // Recorded before any cleanup request, so a delete confirmed elsewhere frees the key even if this mint never settles.
    if (entry) entry.tokenId = tokenId;
    if (isDeleted(tokenId)) {
      // list() found the token and a revoke deleted it while this answer was in flight: nothing from this POST is live.
      const error = fail('provider_unavailable', 'The token was revoked before its mint finished; retry to mint a new one', parentOnly, { status, retryable: true });
      notIssued.add(error);
      throw error;
    }
    const value = fields!.value;
    if (typeof value !== 'string' || !CHILD_VALUE.test(value)) {
      const secrets = typeof value === 'string' && value ? [apiToken, value] : parentOnly;
      return rejectToken(tokenId, body.name, reportedExpiresAtMs, 'carries no usable value', status, secrets, entry);
    }
    const problem =
      record!.success !== true ? 'was not reported as a success'
      : fields!.name !== body.name ? 'has a different name'
      : reported !== expiresOnMs ? 'has a different expires_on'
      : fields!.status !== undefined && fields!.status !== 'active' ? 'is not active'
      : canonicalPolicies(fields!.policies) !== canonicalPolicies(body.policies) ? 'has different policies'
      : now() >= expiresOnMs ? 'expired before its mint finished'
      : undefined;
    if (problem) return rejectToken(tokenId, body.name, reportedExpiresAtMs, problem, status, [apiToken, value], entry);
    return Object.freeze({ secret: value, expiresAt: new Date(expiresOnMs), revokeHandle: handle(tokenId, body.name, expiresOnMs) });
  }

  /**
   * Frees held keys whose hold ended, and forgets deletion records past their
   * token's expiry. A key is held exactly while a token from its POST may be
   * live: until `holdUntil` (raised before any cleanup request), and while its
   * mint is pending, also until `joinUntil`. A pending mint past both is freed
   * too, so a key whose invocation ended without settling it (a Worker that
   * returned after the POST was sent) is not held forever.
   */
  function pruneHolds(): void {
    const at = holdClock();
    for (const [key, entry] of keyedMints) {
      if (at >= entry.holdUntil && (entry.done || at >= entry.joinUntil)) keyedMints.delete(key);
    }
    for (const [tokenId, until] of deletedTokens) if (at >= until) deletedTokens.delete(tokenId);
  }

  async function joinKeyed(entry: KeyedMint): Promise<MintedCredential<CloudflareTokenRevokeHandle>> {
    if (!entry.done && (await within(entry.settled, entry.joinUntil - holdClock())) === TIMED_OUT) {
      throw fail('mint_outcome_unknown', 'An earlier mint with this idempotencyKey has not finished; a token may exist until its expires_on', parentOnly);
    }
    if (!entry.credential) throw entry.error;
    if (entry.revoked || isDeleted(entry.credential.revokeHandle.tokenId) || now() >= entry.expiresOnMs || holdClock() >= entry.reuseUntil) {
      throw fail('provider_unavailable', 'The credential minted under this idempotencyKey was revoked or has expired; retry to mint a new one once the key is free', parentOnly, {
        retryable: true,
      });
    }
    return entry.credential;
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
      // Read each field once: a getter could answer differently on a second read.
      const { installation, scope, ttl, idempotencyKey } = request;
      const accountId: unknown = typeof installation === 'object' && installation !== null ? installation.accountId : undefined;
      const sessionId: unknown = typeof installation === 'object' && installation !== null ? installation.sessionId : undefined;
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
      if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || idempotencyKey.length === 0 || idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH)) {
        throw fail('invalid_request', `idempotencyKey must be a string of 1 to ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`, parentOnly);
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
      const fingerprint = JSON.stringify([name, policies, ttl]);
      pruneHolds();
      if (idempotencyKey !== undefined) {
        const existing = keyedMints.get(idempotencyKey);
        if (existing) {
          if (existing.fingerprint !== fingerprint) throw fail('invalid_request', 'This idempotencyKey is already in use for a different mint request', parentOnly);
          return joinKeyed(existing);
        }
      }

      const nowMs = now();
      const body = buildCreateTokenBody(name, policies, nowMs + ttl * 1000);
      try {
        assertCreateTokenBody(body, nowMs, ttl);
      } catch (error) {
        throw fail('invalid_request', (error as Error).message, parentOnly);
      }
      const expiresOnMs = parseCloudflareTime(body.expires_on);
      if (idempotencyKey === undefined) return mintToken(body, expiresOnMs, undefined);

      // Held from the POST until no token from it can be live (its expires_on
      // plus skew), unless a definite non-issuance or a confirmed delete frees it.
      const start = holdClock();
      const holdFor = (expiresAtMs: number): number => start + (expiresAtMs - nowMs) + MAX_CLOCK_SKEW_MS;
      let settle = (): void => undefined;
      const entry: KeyedMint = {
        fingerprint,
        holdUntil: holdFor(expiresOnMs),
        reuseUntil: start + (expiresOnMs - nowMs),
        joinUntil: start + joinWaitMs,
        holdFor,
        expiresOnMs,
        settled: new Promise<void>((resolve) => (settle = resolve)),
        done: false,
        revoked: false,
        tokenId: undefined,
        credential: undefined,
        error: undefined,
      };
      keyedMints.set(idempotencyKey, entry);
      try {
        entry.credential = await mintToken(body, expiresOnMs, entry);
        return entry.credential;
      } catch (error) {
        entry.error = error;
        if (typeof error === 'object' && error !== null && notIssued.has(error) && keyedMints.get(idempotencyKey) === entry) keyedMints.delete(idempotencyKey);
        throw error;
      } finally {
        entry.done = true;
        // A delete confirmed while this mint was pending frees its key now.
        if (entry.tokenId !== undefined && isDeleted(entry.tokenId)) releaseDeleted(entry.tokenId);
        settle();
      }
    },

    async revoke(revokeHandle: CloudflareTokenRevokeHandle): Promise<void> {
      if (!issued.has(revokeHandle)) throw new TypeError('revoke needs a revokeHandle this Cloudflare token minter returned');
      pruneHolds();
      // Revoking an already revoked credential resolves without asking again, and frees any key still held for it.
      if (revokedHandles.has(revokeHandle) || isDeleted(revokeHandle.tokenId)) {
        releaseDeleted(revokeHandle.tokenId);
        return;
      }
      try {
        await deleteToken(revokeHandle.tokenId, revokeHandle.expiresAt?.getTime(), parentOnly);
      } catch (error) {
        // A concurrent revoke of another handle for this token may have confirmed the delete meanwhile.
        if (!isDeleted(revokeHandle.tokenId)) throw error;
        releaseDeleted(revokeHandle.tokenId);
      }
      revokedHandles.add(revokeHandle);
    },

    async list(listOptions: { readonly namePrefix: string }): Promise<CloudflareTokenListing[]> {
      const prefix: unknown = typeof listOptions === 'object' && listOptions !== null ? listOptions.namePrefix : undefined;
      if (typeof prefix !== 'string' || !prefix.startsWith(namePrefix)) {
        throw fail('invalid_request', `list needs a namePrefix that starts with ${JSON.stringify(namePrefix)}`, parentOnly);
      }
      pruneHolds();
      const found: CloudflareTokenListing[] = [];
      for (const token of await listTokens(parentOnly)) {
        if (!token.name.startsWith(prefix)) continue;
        found.push(Object.freeze({
          id: token.id,
          name: token.name,
          status: typeof token.status === 'string' ? token.status : 'unknown',
          expiresAt: token.expiresAtMs === undefined ? undefined : new Date(token.expiresAtMs),
          revokeHandle: handle(token.id, token.name, token.expiresAtMs),
        }));
      }
      return found;
    },
  };
  return Object.freeze(minter);
}
