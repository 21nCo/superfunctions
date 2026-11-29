import { CredentialMinterError, ScopeNotGrantable } from '@plugfn/core/credentials';
import type { CredentialMinter, CredentialMinterErrorOptions, CredentialMintRequest, MintedCredential } from '@plugfn/core/credentials';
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
/** A token value Cloudflare returns: printable ASCII, safe in an `Authorization` header. */
const TOKEN_VALUE = /^[\x21-\x7e]{1,4096}$/;
/** Runs long enough to be an API token (Cloudflare's are 40 characters); IDs are 32 hex characters and survive. */
const TOKEN_SHAPE = /[\w-]{40,}/g;
const ERROR_NAME = /^[A-Za-z]\w{0,63}$/;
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
  /** The session the child token serves (1 to 64 of `A-Z a-z 0-9 . _ -`); the token is named `<namePrefix><sessionId>`. */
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
   * (which must start with the minter's own prefix), for orphan
   * reconciliation: pass each `revokeHandle` to `revoke`.
   */
  list(options: { readonly namePrefix: string }): Promise<CloudflareTokenListing[]>;
}

function fail(code: ConstructorParameters<typeof CredentialMinterError>[1], message: string, options?: CredentialMinterErrorOptions): CredentialMinterError {
  return new CredentialMinterError(PROVIDER, code, message, options);
}

function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) if (secret) out = out.split(secret).join('[redacted]');
  return out.replace(TOKEN_SHAPE, '[redacted]');
}

/** A cause with the original error's redacted message and plain-identifier name only; every read is guarded. */
function redactedCause(error: unknown, secrets: readonly string[]): Error {
  let name = 'Error';
  let message = 'non-Error value';
  try {
    if (error instanceof Error) {
      const rawName: unknown = error.name;
      const rawMessage: unknown = error.message;
      if (typeof rawName === 'string' && ERROR_NAME.test(redact(rawName, secrets))) name = rawName;
      message = typeof rawMessage === 'string' ? rawMessage : '';
    }
  } catch {
    message = 'unreadable error';
  }
  const cause = new Error(redact(message, secrets).slice(0, MAX_MESSAGE_LENGTH));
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

/** Reads a body within the read timeout and size limit; `undefined` when it cannot be read whole. */
async function readBody(response: Response): Promise<string | undefined> {
  const body = response.body;
  if (!body) return '';
  const reader = body.getReader();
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
  reader.cancel().catch(() => undefined);
  return undefined;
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

/** Cloudflare's `errors` as `code: message; …`, redacted and truncated, or '' when the body has none. */
function providerMessage(text: string | undefined, secrets: readonly string[]): string {
  const errors = parseJson(text)?.errors;
  if (!Array.isArray(errors)) return '';
  const parts: string[] = [];
  for (const entry of errors as unknown[]) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { code, message } = entry as Record<string, unknown>;
    parts.push(`${typeof code === 'number' ? code : '?'}: ${typeof message === 'string' ? message : ''}`);
  }
  const joined = redact(parts.join('; '), secrets).slice(0, MAX_MESSAGE_LENGTH);
  return joined ? ` — ${joined}` : '';
}

/** The failure a non-2xx status means. */
function statusFailure(status: number, action: string, detail: string, refusedScope = false): CredentialMinterError {
  const options = { status };
  if (status === 401) return fail('unauthorized', `Cloudflare rejected the parent API token (401) ${action}${detail}`, options);
  if (status === 403) return fail('forbidden', `The parent API token may not ${action} (403)${detail}`, options);
  if (status === 404) return fail('installation_not_found', `Cloudflare found no such account or token (404) ${action}${detail}`, options);
  if (refusedScope && (status === 400 || status === 422)) {
    return new ScopeNotGrantable(PROVIDER, `Cloudflare refused the child token's policies (${status})${detail}`, options);
  }
  if (status === 429 || status >= 500) return fail('provider_unavailable', `Cloudflare is unavailable (${status}) ${action}${detail}`, { status, retryable: true });
  return fail('provider_error', `Cloudflare answered ${status} ${action}${detail}`, options);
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
  /** Hold-clock time after which no token from this key's POST can be live: `expires_on` plus skew. */
  readonly holdUntil: number;
  /** Hold-clock time after which the credential is no longer returned again. */
  readonly reuseUntil: number;
  /** Hold-clock time after which a same-key caller stops waiting for the first mint. */
  readonly joinUntil: number;
  readonly settled: Promise<void>;
  done: boolean;
  credential: MintedCredential<CloudflareTokenRevokeHandle> | undefined;
  error: unknown;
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
 * mint fails. `revoke` calls `DELETE /accounts/{id}/tokens/{token_id}`; a 404
 * (already deleted) resolves. `list({ namePrefix })` pages through
 * `GET /accounts/{id}/tokens` and keeps the tokens with that name prefix.
 *
 * A POST that fails after it was sent (no answer within 30 seconds, a
 * connection failure, a 5xx, or a success whose body cannot be read) may
 * still have created a token. It expires at its `expires_on`, and `list`
 * finds it by name so a sweeper can delete it.
 *
 * Neither the parent token nor a child token value is ever logged, and no
 * error message, field or cause contains them.
 */
export function createCloudflareTokenMinter(options: CloudflareTokenMinterOptions): CloudflareTokenMinter {
  if (typeof options !== 'object' || options === null) throw new TypeError('Cloudflare token minter: options are required');
  const apiToken: unknown = options.apiToken;
  if (typeof apiToken !== 'string' || !TOKEN_VALUE.test(apiToken)) throw new TypeError('Cloudflare token minter: apiToken must be the parent API token');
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
  const revokedTokens = new Set<string>();
  const keyedMints = new Map<string, KeyedMint>();
  /** Errors after which no token from the POST can be live, so a key is freed at once. */
  const notIssued = new WeakSet<object>();

  function handle(tokenId: string, name: string, expiresAtMs: number | undefined): CloudflareTokenRevokeHandle {
    const created = new CloudflareTokenRevokeHandle(HANDLE_CONSTRUCTION, parentAccount, tokenId, name, expiresAtMs);
    issued.add(created);
    return created;
  }

  function isRevoked(h: unknown): boolean {
    return h instanceof CloudflareTokenRevokeHandle && revokedTokens.has(h.tokenId);
  }

  /** Sends one request; a transport failure or timeout becomes a redacted, retryable `provider_unavailable`. */
  async function send(method: string, path: string, body: string | undefined, timeoutMs: number): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await doFetch(`${baseUrl}${path}`, {
        method,
        headers: { accept: 'application/json', authorization: `Bearer ${apiToken}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body,
        signal: controller.signal,
        redirect: 'manual',
      });
    } catch (error) {
      const timedOut = controller.signal.aborted;
      throw fail('provider_unavailable', timedOut ? `Cloudflare did not answer ${method} ${path} in time` : `Cloudflare could not be reached (${method} ${path})`, {
        retryable: true,
        cause: redactedCause(error, [apiToken as string]),
      });
    } finally {
      clearTimeout(timer);
    }
  }

  /** Deletes a token: resolves on 2xx or 404 (already deleted) and records it revoked. */
  async function deleteToken(tokenId: string): Promise<void> {
    const response = await send('DELETE', `/accounts/${parentAccount}/tokens/${tokenId}`, undefined, REQUEST_TIMEOUT_MS);
    const text = await readBody(response);
    if ((response.status >= 200 && response.status < 300) || response.status === 404) {
      revokedTokens.add(tokenId);
      return;
    }
    throw statusFailure(response.status, 'deleting the token', providerMessage(text, [apiToken as string]));
  }

  async function deleteWithRetry(tokenId: string): Promise<boolean> {
    for (let attempt = 0; attempt < CLEANUP_ATTEMPTS; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, retryDelay * 2 ** (attempt - 1)));
      try {
        await deleteToken(tokenId);
        return true;
      } catch (error) {
        if (!(error instanceof CredentialMinterError) || !error.retryable) return false;
      }
    }
    return false;
  }

  /** Deletes a token Cloudflare issued that the minter will not return, then fails. */
  async function rejectToken(tokenId: string, name: string, expiresAtMs: number, problem: string, status: number): Promise<never> {
    if (await deleteWithRetry(tokenId)) {
      const error = fail('provider_error', `Cloudflare issued a token that ${problem}; it was deleted`, { status });
      notIssued.add(error);
      throw error;
    }
    throw fail('rejected_credential_not_revoked', `Cloudflare issued a token that ${problem}, and deleting it failed; revoke the revokeHandle`, {
      status,
      revokeHandle: handle(tokenId, name, expiresAtMs),
    });
  }

  async function mintToken(body: ReturnType<typeof buildCreateTokenBody>, expiresOnMs: number, keyed: boolean): Promise<MintedCredential<CloudflareTokenRevokeHandle>> {
    const secrets = [apiToken as string];
    let response: Response;
    try {
      response = await send('POST', `/accounts/${parentAccount}/tokens`, JSON.stringify(body), MINT_REQUEST_TIMEOUT_MS);
    } catch (error) {
      if (!keyed) throw error;
      throw fail('mint_outcome_unknown', 'The token request failed after it was sent; a token may exist until its expires_on, and list() finds it by name', {
        cause: (error as Error).cause,
      });
    }
    const { status } = response;
    if (status < 200 || status >= 300) {
      const text = await readBody(response);
      if (status >= 400 && status < 500) {
        const error = statusFailure(status, 'creating the token', providerMessage(text, secrets), true);
        notIssued.add(error);
        throw error;
      }
      if (keyed) throw fail('mint_outcome_unknown', `Cloudflare answered ${status} to the token request; a token may exist until its expires_on`, { status });
      throw statusFailure(status, 'creating the token', providerMessage(text, secrets));
    }
    const record = parseJson(await readBody(response));
    const result = record?.result;
    const fields = typeof result === 'object' && result !== null && !Array.isArray(result) ? (result as Record<string, unknown>) : undefined;
    const tokenId = fields?.id;
    if (typeof tokenId !== 'string' || !CLOUDFLARE_ID.test(tokenId)) {
      throw fail('mint_outcome_unknown', `Cloudflare answered ${status} without a readable token; a token may exist until its expires_on, and list() finds it by name`, { status });
    }
    const value = fields!.value;
    if (typeof value !== 'string' || !TOKEN_VALUE.test(value)) return rejectToken(tokenId, body.name, expiresOnMs, 'carries no usable value', status);
    const problem =
      record!.success !== true ? 'was not reported as a success'
      : fields!.name !== body.name ? 'has a different name'
      : parseCloudflareTime(fields!.expires_on) !== expiresOnMs ? 'has a different expires_on'
      : fields!.status !== undefined && fields!.status !== 'active' ? 'is not active'
      : canonicalPolicies(fields!.policies) !== canonicalPolicies(body.policies) ? 'has different policies'
      : undefined;
    if (problem) return rejectToken(tokenId, body.name, expiresOnMs, problem, status);
    return Object.freeze({ secret: value, expiresAt: new Date(expiresOnMs), revokeHandle: handle(tokenId, body.name, expiresOnMs) });
  }

  function pruneKeyedMints(): void {
    const at = holdClock();
    for (const [key, entry] of keyedMints) {
      const h = entry.credential?.revokeHandle ?? (entry.error instanceof CredentialMinterError ? entry.error.revokeHandle : undefined);
      if (at >= entry.holdUntil || (entry.done && isRevoked(h))) keyedMints.delete(key);
    }
  }

  async function joinKeyed(entry: KeyedMint): Promise<MintedCredential<CloudflareTokenRevokeHandle>> {
    if (!entry.done && (await within(entry.settled, entry.joinUntil - holdClock())) === TIMED_OUT) {
      throw fail('mint_outcome_unknown', 'An earlier mint with this idempotencyKey has not finished; a token may exist until its expires_on');
    }
    if (!entry.credential) throw entry.error;
    const credential = entry.credential;
    if (isRevoked(credential.revokeHandle) || now() >= credential.expiresAt.getTime() || holdClock() >= entry.reuseUntil) {
      throw fail('provider_unavailable', 'The credential minted under this idempotencyKey was revoked or has expired; retry to mint a new one once the key is free', {
        retryable: true,
      });
    }
    return credential;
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
    if (!normalized.ok) throw new ScopeNotGrantable(PROVIDER, 'The scope is not a valid Cloudflare token scope', { violations: normalized.violations });
    return normalized.scope;
  }

  const minter: CloudflareTokenMinter = {
    provider: PROVIDER,
    grammar,

    async mint(request: CredentialMintRequest<CloudflareTokenInstallation, CloudflareTokenMintScope>): Promise<MintedCredential<CloudflareTokenRevokeHandle>> {
      if (typeof request !== 'object' || request === null) throw fail('invalid_request', 'mint needs { installation, scope, ttl }');
      // Read each field once: a getter could answer differently on a second read.
      const { installation, scope, ttl, idempotencyKey } = request;
      const accountId: unknown = typeof installation === 'object' && installation !== null ? installation.accountId : undefined;
      const sessionId: unknown = typeof installation === 'object' && installation !== null ? installation.sessionId : undefined;
      if (accountId !== parentAccount) throw fail('invalid_request', 'installation.accountId must be the parent token’s account');
      if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) {
        throw fail('invalid_request', 'installation.sessionId must be 1 to 64 of A-Z a-z 0-9 . _ -');
      }
      if (typeof ttl !== 'number' || !Number.isSafeInteger(ttl) || ttl < CLOUDFLARE_TOKEN_MIN_LIFETIME_SECONDS) {
        throw fail('invalid_request', `ttl must be a whole number of seconds, at least ${CLOUDFLARE_TOKEN_MIN_LIFETIME_SECONDS}`);
      }
      if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || idempotencyKey.length === 0 || idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH)) {
        throw fail('invalid_request', `idempotencyKey must be a string of 1 to ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`);
      }
      const approved = approvedScope(scope);
      if (approved.account[0] !== accountId) throw new ScopeNotGrantable(PROVIDER, 'The scope names a different account than the installation');
      const subset = grammar.isSubset(approved as unknown as CloudflareTokenScope, parentScope as unknown as CloudflareTokenScope);
      if (!subset.ok) throw new ScopeNotGrantable(PROVIDER, 'The scope is not a subset of the parent token’s scope', { violations: subset.violations });
      if (ttl > approved.lifetime) throw new ScopeNotGrantable(PROVIDER, `ttl ${ttl} exceeds the scope's lifetime of ${approved.lifetime} seconds`);
      let policies;
      try {
        policies = toTokenPolicies(approved, grammar.permissionGroups);
      } catch (error) {
        throw new ScopeNotGrantable(PROVIDER, (error as Error).message);
      }

      const name = `${namePrefix}${sessionId}`;
      const fingerprint = JSON.stringify([name, policies, ttl]);
      if (idempotencyKey !== undefined) {
        pruneKeyedMints();
        const existing = keyedMints.get(idempotencyKey);
        if (existing) {
          if (existing.fingerprint !== fingerprint) throw fail('invalid_request', 'This idempotencyKey is already in use for a different mint request');
          return joinKeyed(existing);
        }
      }

      const nowMs = now();
      const body = buildCreateTokenBody(name, policies, nowMs + ttl * 1000);
      try {
        assertCreateTokenBody(body, nowMs, ttl);
      } catch (error) {
        throw fail('invalid_request', (error as Error).message);
      }
      const expiresOnMs = parseCloudflareTime(body.expires_on);
      if (idempotencyKey === undefined) return mintToken(body, expiresOnMs, false);

      // Held from the POST until no token from it can be live (its expires_on
      // plus skew), unless a definite non-issuance or a confirmed delete frees it.
      const start = holdClock();
      let settle = (): void => undefined;
      const entry: KeyedMint = {
        fingerprint,
        holdUntil: start + (expiresOnMs - nowMs) + MAX_CLOCK_SKEW_MS,
        reuseUntil: start + (expiresOnMs - nowMs),
        joinUntil: start + joinWaitMs,
        settled: new Promise<void>((resolve) => (settle = resolve)),
        done: false,
        credential: undefined,
        error: undefined,
      };
      keyedMints.set(idempotencyKey, entry);
      try {
        entry.credential = await mintToken(body, expiresOnMs, true);
        return entry.credential;
      } catch (error) {
        entry.error = error;
        if (typeof error === 'object' && error !== null && notIssued.has(error) && keyedMints.get(idempotencyKey) === entry) keyedMints.delete(idempotencyKey);
        throw error;
      } finally {
        entry.done = true;
        settle();
      }
    },

    async revoke(revokeHandle: CloudflareTokenRevokeHandle): Promise<void> {
      if (!issued.has(revokeHandle)) throw new TypeError('revoke needs a revokeHandle this Cloudflare token minter returned');
      // Always ask Cloudflare: a 404 means the token is already gone.
      await deleteToken(revokeHandle.tokenId);
    },

    async list(listOptions: { readonly namePrefix: string }): Promise<CloudflareTokenListing[]> {
      const prefix: unknown = typeof listOptions === 'object' && listOptions !== null ? listOptions.namePrefix : undefined;
      if (typeof prefix !== 'string' || !prefix.startsWith(namePrefix)) {
        throw fail('invalid_request', `list needs a namePrefix that starts with ${JSON.stringify(namePrefix)}`);
      }
      const found = new Map<string, CloudflareTokenListing>();
      for (let page = 1; ; page++) {
        const response = await send('GET', `/accounts/${parentAccount}/tokens?page=${page}&per_page=${LIST_PAGE_SIZE}`, undefined, REQUEST_TIMEOUT_MS);
        const text = await readBody(response);
        if (response.status !== 200) throw statusFailure(response.status, 'listing tokens', providerMessage(text, [apiToken]));
        const record = parseJson(text);
        const result = record?.result;
        const info = record?.result_info as Record<string, unknown> | undefined;
        const totalPages = typeof info === 'object' && info !== null ? info.total_pages : undefined;
        // Without total_pages the minter cannot tell whether it saw every token, so a sweeper could miss an orphan.
        if (record?.success !== true || !Array.isArray(result) || typeof totalPages !== 'number' || !Number.isSafeInteger(totalPages)) {
          throw fail('provider_error', 'Cloudflare answered the token list with a body the minter cannot read', { status: 200 });
        }
        for (const item of result as unknown[]) {
          const { id, name, status, expires_on: expiresOn } = (typeof item === 'object' && item !== null ? item : {}) as Record<string, unknown>;
          if (typeof id !== 'string' || !CLOUDFLARE_ID.test(id) || typeof name !== 'string') {
            throw fail('provider_error', 'Cloudflare listed a token without a readable id and name', { status: 200 });
          }
          if (!name.startsWith(prefix) || found.has(id)) continue;
          const expiresAtMs = parseCloudflareTime(expiresOn);
          const expires = Number.isNaN(expiresAtMs) ? undefined : expiresAtMs;
          found.set(id, Object.freeze({
            id,
            name,
            status: typeof status === 'string' ? status : 'unknown',
            expiresAt: expires === undefined ? undefined : new Date(expires),
            revokeHandle: handle(id, name, expires),
          }));
        }
        if (result.length === 0 || page >= totalPages) break;
        if (page >= MAX_LIST_PAGES) throw fail('provider_error', `The account has more than ${MAX_LIST_PAGES * LIST_PAGE_SIZE} tokens; list stops there`, { status: 200 });
      }
      return [...found.values()];
    },
  };
  return Object.freeze(minter);
}
