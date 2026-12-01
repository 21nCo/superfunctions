import type {
  OAuthClientInformationMixed,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { generateStateId } from "@superfunctions/oauth-core";
import type { TokenCipher } from "@superfunctions/oauth-storage";

import { sha256Base64Url } from "./sha256.js";

export type McpFnOAuthCredentialScope =
  | "all"
  | "client"
  | "tokens"
  | "verifier"
  | "discovery"
  | "state";

/**
 * One pending authorization, created by `state()` and keyed by its `state`
 * value. The callback that presents the state takes it exactly once.
 */
export interface McpFnPendingAuthorization {
  state: string;
  codeVerifier?: string;
  /**
   * The client registration its authorization request named, bound with
   * the verifier: its callback exchanges the code with this registration,
   * whatever the session's registration is by then.
   */
  clientInformation?: OAuthClientInformationMixed;
  /** Epoch milliseconds. */
  createdAt: number;
  /** Epoch milliseconds; the callback is rejected at or after this time. */
  expiresAt: number;
  /**
   * Set by the store when the record is created: the session's
   * pending-authorization generation at that moment. Clearing the session's
   * pending authorizations starts a new generation, which retires every
   * record of an older one. It never changes afterwards.
   */
  generation?: string;
}

/** The outcome of binding a PKCE verifier to a pending authorization. */
export type McpFnPendingAuthorizationBinding =
  /** The verifier is bound (now, or by an identical earlier binding). */
  | "bound"
  /** A different verifier is already bound; the first binding is final. */
  | "conflict"
  /** No live pending authorization has this state (unknown, taken or retired). */
  | "missing";

export interface McpFnVersionedTokens {
  tokens: OAuthTokens | undefined;
  /**
   * Opaque version of the stored tokens. Every token write, including a
   * removal, makes a new one, so it is `undefined` only when the session never
   * stored tokens; writes of other session state keep it.
   */
  version: string | undefined;
  /**
   * Set while the tokens are removed because the authorization server
   * rejected the refresh token of this version. A refresh of that version
   * that the server accepted may still replace the removal.
   */
  rejectedVersion?: string;
  /**
   * The client registration that obtained these tokens, stored with them
   * (see `McpFnTokenWriteOptions.clientInformation`): a refresh presents
   * their refresh token with it, whatever the session's registration is now.
   */
  clientInformation?: OAuthClientInformationMixed;
}

export interface McpFnTokenWriteOptions {
  /** With a removal: the version whose refresh token was rejected. */
  rejectedVersion?: string;
  /**
   * Writes only while the session's pending-authorization generation is
   * still this one, atomically with the version check, so the tokens of a
   * callback whose authorization a clear retired never become stored.
   */
  pendingGeneration?: string;
  /**
   * The client registration that obtained `value`, stored with it in the
   * same write. A write of tokens without it stores none.
   */
  clientInformation?: OAuthClientInformationMixed;
}

/** The right to present the stored refresh token, held by one refresh at a time. */
export interface McpFnTokenRefreshClaim {
  /** Unique to one refresh attempt. */
  holder: string;
  /** Version of the stored tokens whose refresh token the holder presents. */
  tokenVersion: string;
  /**
   * Epoch milliseconds; afterwards another refresh may take the claim over,
   * unless the claim is `dispatched`.
   */
  expiresAt: number;
  /**
   * Set, by a conditional update of the holder's live claim, before the
   * holder's request leaves. The authorization server may then have consumed
   * the refresh token, so once such a claim expires no other refresh may
   * present it: `claimTokenRefresh()` resolves `"dispatched"` instead.
   */
  dispatched?: boolean;
}

/**
 * Records outlive the moment a pending authorization expires by this long, so
 * a late callback is reported as expired rather than unknown. A callback later
 * than this may be reported as unknown.
 */
export const MCPFN_PENDING_AUTHORIZATION_RETENTION_GRACE_MS = 24 * 60 * 60_000;

/** The pending-authorization generation of a session that was never cleared. */
const INITIAL_PENDING_GENERATION = "initial";

export interface McpFnOAuthSessionStore {
  readonly security: "memory" | "encrypted";
  /**
   * `"compare-and-set"` when `getTokenRecord()`, `compareAndSetTokens()` and
   * the refresh claim are atomic across every worker sharing the session.
   * Anything else is last-writer-wins: concurrent refreshes on different
   * workers can each present the refresh token and overwrite each other.
   */
  readonly consistency?: "compare-and-set" | "last-writer-wins";
  getClientInformation(): Promise<OAuthClientInformationMixed | undefined>;
  setClientInformation(value: OAuthClientInformationMixed): Promise<void>;
  getTokens(): Promise<OAuthTokens | undefined>;
  /** `options.clientInformation`: as for `compareAndSetTokens()`. */
  setTokens(value: OAuthTokens, options?: Pick<McpFnTokenWriteOptions, "clientInformation">): Promise<void>;
  /** Single-slot verifier, used only by stores without pending-authorization records. */
  getCodeVerifier(): Promise<string | undefined>;
  setCodeVerifier(value: string): Promise<void>;
  /** Single-slot state, used only by stores without pending-authorization records. */
  getState(): Promise<string | undefined>;
  setState(value: string): Promise<void>;
  /**
   * `"all"`, `"state"` and `"verifier"` also retire every pending
   * authorization of the session, on every worker: they first empty the
   * single `state`/`verifier` slots they cover, then start a new
   * pending-authorization generation. With `"all"`, the client registration
   * is removed before the new generation starts, and the new generation and
   * the token removal are one write. `"all"` and `"client"` also remove the
   * registration stored with the tokens (the tokens stay with `"client"`).
   */
  clear(scope: McpFnOAuthCredentialScope): Promise<void>;
  /**
   * Pending authorizations, one per `state` value. A store implements all of
   * `savePendingAuthorization`, `getPendingAuthorization`,
   * `bindPendingAuthorization`, `takePendingAuthorization`,
   * `deletePendingAuthorization` and `getPendingAuthorizationGeneration`, or
   * none of them: then it keeps a single pending authorization per session
   * (the `getState`/`getCodeVerifier` slot), without expiry.
   *
   * Creates the record and sets its `generation` to the current one. A store
   * with a bound on pending authorizations rejects a new record when it is
   * full of live ones; it never drops another state's live record to make
   * room.
   */
  savePendingAuthorization?(value: McpFnPendingAuthorization): Promise<void>;
  /** The record, unless it was taken or belongs to a retired generation. */
  getPendingAuthorization?(state: string): Promise<McpFnPendingAuthorization | undefined>;
  /**
   * Binds `codeVerifier`, and `clientInformation` when given, to the live
   * record in one write. The first binding is final: the write is
   * conditional on the record read, so it never recreates a taken record or
   * replaces a bound verifier or registration.
   */
  bindPendingAuthorization?(
    state: string,
    codeVerifier: string,
    clientInformation?: OAuthClientInformationMixed,
  ): Promise<McpFnPendingAuthorizationBinding>;
  /** Removes and returns the record; of concurrent callers, only one receives it. */
  takePendingAuthorization?(state: string): Promise<McpFnPendingAuthorization | undefined>;
  deletePendingAuthorization?(state: string): Promise<void>;
  /** The session's current pending-authorization generation. */
  getPendingAuthorizationGeneration?(): Promise<string>;
  /**
   * Takes, at most once, an authorization a version before 0.2.0 left in the
   * single `state`/`verifier` slots, when its state is `state`, and empties
   * both slots. Such a slot records no age: it stays acceptable only until
   * the session starts its next authorization (`savePendingAuthorization`
   * empties the `state` slot before it creates the record, and fails when it
   * cannot) or clears its pending authorizations.
   */
  takeLegacyPendingAuthorization?(state: string): Promise<{ codeVerifier: string } | undefined>;
  /** Required when `consistency` is `"compare-and-set"`. */
  getTokenRecord?(): Promise<McpFnVersionedTokens>;
  /**
   * Writes `value` (or removes the tokens when `value` is `undefined`) only
   * while the stored version is `expectedVersion` (`undefined`: tokens were
   * never stored). Resolves `false`, writing nothing, when another writer got
   * there first. Versions are never reused, and a removal is a write with its
   * own version. With `options.pendingGeneration`, it also writes only while
   * that is the session's pending-authorization generation. Required when
   * `consistency` is `"compare-and-set"`.
   */
  compareAndSetTokens?(
    value: OAuthTokens | undefined,
    expectedVersion: string | undefined,
    options?: McpFnTokenWriteOptions,
  ): Promise<boolean>;
  /**
   * The session has one refresh claim. Stores `claim` unless another
   * holder's claim, for any token version, is stored and has not expired at
   * `now` (resolves `false`), or another holder's expired claim for the same
   * `tokenVersion` is stored with `dispatched` set (resolves `"dispatched"`:
   * that refresh token may already be consumed and must not be presented
   * again). A claim for a different token version never replaces another
   * holder's expired dispatched claim while that claim's `tokenVersion` is
   * still the stored token version, or is the `rejectedVersion` of a stored
   * removal (which that holder's rotation may still replace): it resolves
   * `false` and writes nothing, judged against the store's current token
   * record. Resolves `true` when it stored `claim`. Atomic across every
   * worker. A store keeps a dispatched claim until it is released or
   * replaced, rather than evicting it when it expires. Required when
   * `consistency` is `"compare-and-set"`.
   */
  claimTokenRefresh?(claim: McpFnTokenRefreshClaim, now: number): Promise<boolean | "dispatched">;
  /**
   * Replaces the holder's claim with `claim` (a later `expiresAt`, or
   * `dispatched` set) only while the stored claim belongs to `claim.holder`
   * and has not expired at `now`; resolves whether it did. It never takes a
   * claim that lapsed or was released, and keeps every field of `claim`,
   * including `dispatched`. Required with `claimTokenRefresh`.
   */
  renewTokenRefresh?(claim: McpFnTokenRefreshClaim, now: number): Promise<boolean>;
  /**
   * Removes the claim if `holder` still holds it, expired or not. A write to
   * the claim that lands while the release runs (such as the same holder's
   * renewal) must not leave the claim in place: the release retries, or is
   * atomic, until the stored claim no longer names `holder`. It rejects only
   * when it could not remove the claim (for example a store error); the claim
   * then lapses at its `expiresAt`. Required with `claimTokenRefresh`.
   */
  releaseTokenRefresh?(holder: string): Promise<void>;
}

/**
 * Live pending authorizations a session holds at once, in the memory store and
 * in the encrypted session's index of its pending records.
 */
const PENDING_AUTHORIZATION_LIMIT = 64;

function pendingAuthorizationLimitError(session: string): Error {
  return Object.assign(
    new Error(
      `The ${session} McpFn OAuth session already holds ${PENDING_AUTHORIZATION_LIMIT} live pending authorizations; complete one or let one expire before starting another`,
    ),
    { code: "MCPFN_OAUTH_PENDING_AUTHORIZATION_LIMIT" },
  );
}

/**
 * A start whose state names a live pending authorization (or, in the
 * encrypted session, one whose record is still kept after it was completed,
 * cleared or expired) is refused, so the record and its verifier stay intact
 * and no cleanup of the earlier one can remove the new one.
 */
function pendingStateInUseError(session: string): Error {
  return Object.assign(
    new Error(
      `The ${session} McpFn OAuth session already holds a pending authorization with this state; each authorization needs a new state`,
    ),
    { code: "MCPFN_OAUTH_PENDING_STATE_IN_USE" },
  );
}

export interface MemoryMcpFnOAuthSessionStoreOptions {
  /**
   * `"compare-and-set"` makes providers sharing this store coordinate their
   * refreshes, which then requires `coordinateFetch()` for refreshes the SDK
   * sends. The default, `"last-writer-wins"`, keeps the 0.1.0 behaviour: the
   * SDK's refresh saves and `invalid_grant` removals apply as they arrive.
   */
  consistency?: "compare-and-set" | "last-writer-wins";
}

export class MemoryMcpFnOAuthSessionStore implements McpFnOAuthSessionStore {
  readonly security = "memory" as const;
  readonly consistency: "compare-and-set" | "last-writer-wins";
  private client?: OAuthClientInformationMixed;
  private tokenSet?: OAuthTokens;
  private tokenClient?: OAuthClientInformationMixed;
  private tokenVersion?: string;
  private rejectedVersion?: string;
  private tokenWrites = 0;
  private verifier?: string;
  private pendingState?: string;
  private readonly pending = new Map<string, McpFnPendingAuthorization>();
  private pendingGeneration = 0;
  private refreshClaim?: McpFnTokenRefreshClaim;

  constructor(options: MemoryMcpFnOAuthSessionStoreOptions = {}) {
    this.consistency = options.consistency ?? "last-writer-wins";
  }

  async getClientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    return this.client ? structuredClone(this.client) : undefined;
  }

  async setClientInformation(value: OAuthClientInformationMixed): Promise<void> {
    this.client = structuredClone(value);
  }

  async getTokens(): Promise<OAuthTokens | undefined> {
    return this.tokenSet ? structuredClone(this.tokenSet) : undefined;
  }

  async setTokens(value: OAuthTokens, options?: Pick<McpFnTokenWriteOptions, "clientInformation">): Promise<void> {
    this.writeTokens(value, undefined, options?.clientInformation);
  }

  async getTokenRecord(): Promise<McpFnVersionedTokens> {
    // Tokens and version are read in the same turn, so they always belong together.
    return {
      tokens: this.tokenSet ? structuredClone(this.tokenSet) : undefined,
      version: this.tokenVersion,
      ...(this.rejectedVersion === undefined ? {} : { rejectedVersion: this.rejectedVersion }),
      ...(this.tokenClient ? { clientInformation: structuredClone(this.tokenClient) } : {}),
    };
  }

  async compareAndSetTokens(
    value: OAuthTokens | undefined,
    expectedVersion: string | undefined,
    options?: McpFnTokenWriteOptions,
  ): Promise<boolean> {
    // The check and the write run in the same turn, so no other caller of this
    // store can interleave between them.
    if (this.tokenVersion !== expectedVersion) return false;
    if (
      options?.pendingGeneration !== undefined &&
      options.pendingGeneration !== String(this.pendingGeneration)
    ) {
      return false;
    }
    this.writeTokens(value, options?.rejectedVersion, options?.clientInformation);
    return true;
  }

  async claimTokenRefresh(claim: McpFnTokenRefreshClaim, now: number): Promise<boolean | "dispatched"> {
    if (isHeldByAnother(this.refreshClaim, claim.holder, now)) return false;
    if (isUnansweredDispatch(this.refreshClaim, claim)) return "dispatched";
    // Read in the same turn as the claim, so no token write interleaves.
    if (isOutstandingDispatchOfStoredVersion(this.refreshClaim, claim, {
      tokens: this.tokenSet,
      version: this.tokenVersion,
      rejectedVersion: this.rejectedVersion,
    })) {
      return false;
    }
    this.refreshClaim = { ...claim };
    return true;
  }

  async renewTokenRefresh(claim: McpFnTokenRefreshClaim, now: number): Promise<boolean> {
    if (!isHeldBy(this.refreshClaim, claim.holder, now)) return false;
    this.refreshClaim = { ...claim };
    return true;
  }

  async releaseTokenRefresh(holder: string): Promise<void> {
    if (this.refreshClaim?.holder === holder) this.refreshClaim = undefined;
  }

  async getCodeVerifier(): Promise<string | undefined> {
    return this.verifier;
  }

  async setCodeVerifier(value: string): Promise<void> {
    this.verifier = value;
  }

  async getState(): Promise<string | undefined> {
    return this.pendingState;
  }

  async setState(value: string): Promise<void> {
    this.pendingState = value;
  }

  async savePendingAuthorization(value: McpFnPendingAuthorization): Promise<void> {
    const record = {
      ...structuredClone(value),
      generation: String(this.pendingGeneration),
    };
    // Checked before anything changes: a refused start leaves every record,
    // including one of the same state, as it was.
    const same = this.currentPending(value.state);
    if (same && value.createdAt < same.expiresAt) {
      throw pendingStateInUseError("in-memory");
    }
    const replaced = this.pending.has(value.state) ? 1 : 0;
    if (this.pending.size - replaced >= PENDING_AUTHORIZATION_LIMIT) {
      // Abandoned authorizations would otherwise accumulate for the life of
      // the process. Only expired ones make room (they stay until then, so a
      // late callback is still reported as expired); a live sign-in is never
      // dropped for a newer one, which is refused instead.
      const expired = [...this.pending]
        .filter(([state, pending]) => state !== value.state && pending.expiresAt <= value.createdAt);
      if (this.pending.size - replaced - expired.length >= PENDING_AUTHORIZATION_LIMIT) {
        throw pendingAuthorizationLimitError("in-memory");
      }
      for (const [state] of expired) this.pending.delete(state);
    }
    // An expired or retired record of the same state is replaced.
    this.pending.delete(value.state);
    this.pending.set(value.state, record);
    // A newer authorization retires one a version before 0.2.0 left behind.
    this.pendingState = undefined;
  }

  async getPendingAuthorization(state: string): Promise<McpFnPendingAuthorization | undefined> {
    const value = this.currentPending(state);
    return value ? structuredClone(value) : undefined;
  }

  async bindPendingAuthorization(
    state: string,
    codeVerifier: string,
    clientInformation?: OAuthClientInformationMixed,
  ): Promise<McpFnPendingAuthorizationBinding> {
    const value = this.currentPending(state);
    if (!value) return "missing";
    if (value.codeVerifier) return sameBinding(value, codeVerifier, clientInformation) ? "bound" : "conflict";
    value.codeVerifier = codeVerifier;
    if (clientInformation) value.clientInformation = structuredClone(clientInformation);
    return "bound";
  }

  async takePendingAuthorization(state: string): Promise<McpFnPendingAuthorization | undefined> {
    const value = this.currentPending(state);
    this.pending.delete(state);
    return value;
  }

  async deletePendingAuthorization(state: string): Promise<void> {
    this.pending.delete(state);
  }

  async getPendingAuthorizationGeneration(): Promise<string> {
    return String(this.pendingGeneration);
  }

  async takeLegacyPendingAuthorization(state: string): Promise<{ codeVerifier: string } | undefined> {
    if (!this.pendingState || this.pendingState !== state) return undefined;
    const codeVerifier = this.verifier;
    this.pendingState = undefined;
    this.verifier = undefined;
    return codeVerifier ? { codeVerifier } : undefined;
  }

  async clear(scope: McpFnOAuthCredentialScope): Promise<void> {
    // Runs in one turn: no other caller of this store sees a partial clear.
    if (scope === "all" || scope === "verifier") this.verifier = undefined;
    if (scope === "all" || scope === "state") this.pendingState = undefined;
    if (scope === "all" || scope === "state" || scope === "verifier") {
      this.pending.clear();
      this.pendingGeneration += 1;
    }
    if (scope === "all" || scope === "tokens") this.writeTokens(undefined);
    if (scope === "all" || scope === "client") {
      // The registration stored with the tokens goes with the session's.
      this.client = undefined;
      this.tokenClient = undefined;
    }
  }

  private writeTokens(
    value: OAuthTokens | undefined,
    rejectedVersion?: string,
    client?: OAuthClientInformationMixed,
  ): void {
    this.tokenSet = value === undefined ? undefined : structuredClone(value);
    this.tokenClient = value === undefined || !client ? undefined : structuredClone(client);
    this.tokenWrites += 1;
    this.tokenVersion = String(this.tokenWrites);
    this.rejectedVersion = value === undefined ? rejectedVersion : undefined;
  }

  private currentPending(state: string): McpFnPendingAuthorization | undefined {
    const value = this.pending.get(state);
    return value?.generation === String(this.pendingGeneration) ? value : undefined;
  }
}

export interface McpFnEncryptedSessionRecord {
  ciphertext: string;
  keyRef: string;
  /** Set by versioned stores: changes on every write and is never reused for a key. */
  version?: string;
}

export interface McpFnEncryptedSessionRecordPutOptions {
  /**
   * Versioned stores write only while the stored record has this version
   * (`null`: only while no record is stored) and resolve `false` otherwise.
   */
  expectedVersion?: string | null;
  /**
   * Epoch milliseconds after which the record is no longer needed; stores may
   * delete it then. Each `put()` replaces the record's retention hint: a put
   * without `retainUntil` means the record is kept until it is deleted, and
   * never inherits the hint of an earlier put. Pending authorizations are
   * retained `MCPFN_PENDING_AUTHORIZATION_RETENTION_GRACE_MS` past their
   * expiry. Every refresh-claim put carries an explicit hint, so a backend
   * that keeps an earlier hint when a put omits it still keeps a dispatched
   * claim (`MCPFN_DISPATCHED_REFRESH_CLAIM_RETENTION_MS` past its expiry).
   */
  retainUntil?: number;
}

export interface McpFnEncryptedSessionRecordStore {
  /**
   * `true` when `get()` returns each record's `version` and `put()` honours
   * `expectedVersion` atomically. Versions must change on every write and
   * never repeat for a key, even after `delete()`. Without it the encrypted
   * session is last-writer-wins.
   */
  readonly versioned?: boolean;
  get(key: string): Promise<McpFnEncryptedSessionRecord | null>;
  put(
    key: string,
    value: McpFnEncryptedSessionRecord,
    options?: McpFnEncryptedSessionRecordPutOptions,
  ): Promise<void | boolean>;
  delete(key: string): Promise<void>;
}

const ENCRYPTED_SESSION_ENVELOPE_KIND = "mcpfn.oauth-session-envelope";

interface StoredPart<T> {
  value: T | undefined;
  version: string | undefined;
  present: boolean;
  /** Envelope fields kept beside the value (token records only). */
  meta: TokenRecordMeta;
}

/**
 * Fields a token record keeps beside the tokens. On a versioned store the
 * session's pending-authorization generation lives in the token record, so a
 * token write can be conditioned on it with one compare-and-set.
 */
interface TokenRecordMeta {
  rejectedVersion?: string;
  tokenVersion?: string;
  generation?: string;
  /** The client registration that obtained the tokens. */
  client?: OAuthClientInformationMixed;
}

interface TokenRecordState {
  stored: StoredPart<OAuthTokens>;
  tokens: OAuthTokens | undefined;
  version: string | undefined;
  rejectedVersion: string | undefined;
  generation: string;
  client: OAuthClientInformationMixed | undefined;
}

/** One write of the token record: the next tokens and the fields beside them. */
interface TokenRecordWrite {
  value: OAuthTokens | undefined;
  tokenVersion: string | undefined;
  rejectedVersion?: string;
  generation: string;
  /** The registration that obtained `value`. */
  client?: OAuthClientInformationMixed;
}

/**
 * One pending-authorization record the encrypted session created, listed in
 * the session's index so it can be reclaimed even when the record store
 * ignores `retainUntil`: records are keyed by a hash of their state and cannot
 * be listed otherwise.
 */
interface PendingIndexEntry {
  /** The record's key part (`pending:<hash of the state>`). */
  part: string;
  /** The authorization's `expiresAt`. */
  expiresAt: number;
  /** The pending-authorization generation the record was created in. */
  generation: string;
  /**
   * Set once the record was reclaimed (cleared, retired, taken, deleted or
   * expired). The entry stays listed, and every later change of the index
   * deletes the record again, so a write of it that was still under way when
   * it was reclaimed (a start, or an unversioned binding, whose writer may
   * since have stopped) cannot leave a record nothing lists.
   */
  reclaimed?: true;
}

/**
 * The index's change. `entries` and `reclaim` are drawn from the live
 * entries; the reclaimed ones are handled by `updatePendingIndex`.
 */
interface PendingIndexChange {
  /** The live entries that stay live. */
  entries: PendingIndexEntry[];
  /** Live entries (or a just-written record) to reclaim now. */
  reclaim: PendingIndexEntry[];
  /**
   * A new authorization's entry, listed only while fewer than the bound of
   * entries are live or hold a record that could not be deleted; otherwise
   * the start is refused.
   */
  add?: PendingIndexEntry;
}

const PENDING_INDEX_PART = "pending-index";
/**
 * Reclaimed entries whose record was deleted that the index keeps listed;
 * the oldest goes, with a final delete, when a newer one would exceed this.
 */
const PENDING_INDEX_RECLAIMED_LIMIT = PENDING_AUTHORIZATION_LIMIT;

const TOKEN_RECORD_WRITE_ATTEMPTS = 16;
/** Conditional deletes a refresh-claim release tries before it reports failure. */
const REFRESH_CLAIM_RELEASE_ATTEMPTS = 8;

/**
 * Encrypts client registration, tokens, and pending authorizations at rest.
 * Each pending authorization is its own record, keyed by a hash of its state.
 * A per-session index lists those records, so expired, retired and abandoned
 * ones are deleted and at most 64 live ones exist at once, whether or not the
 * record store honours `retainUntil`. Reclaimed records stay listed for a
 * while and are deleted again by each change of the index (see
 * `updatePendingIndex`).
 */
export function createEncryptedMcpFnOAuthSessionStore(options: {
  namespace: string;
  keyRef: string;
  cipher: TokenCipher;
  store: McpFnEncryptedSessionRecordStore;
}): McpFnOAuthSessionStore {
  if (!options.namespace || !options.keyRef) {
    throw new Error("Encrypted McpFn OAuth storage requires namespace and keyRef");
  }
  const versioned = options.store.versioned === true;
  const key = (part: string) => `${options.namespace}:${part}`;
  // A digest names the record, so record keys never reveal a state value.
  const pendingPart = async (state: string) => `pending:${await sha256Base64Url(state)}`;
  const read = async <T>(part: string): Promise<StoredPart<T>> => {
    const record = await options.store.get(key(part));
    if (!record) return { value: undefined, version: undefined, present: false, meta: {} };
    if (versioned && typeof record.version !== "string") {
      throw new Error("A versioned McpFn OAuth record store returned a record without a version");
    }
    const parsed = JSON.parse(await options.cipher.decrypt(record.ciphertext, record.keyRef)) as unknown;
    return {
      value: unwrapEnvelope<T>(parsed),
      version: record.version,
      present: true,
      meta: tokenRecordMeta(parsed),
    };
  };
  const write = async (
    part: string,
    value: unknown,
    putOptions?: McpFnEncryptedSessionRecordPutOptions,
    meta: TokenRecordMeta = {},
  ): Promise<boolean> => {
    const written = await options.store.put(key(part), {
      ciphertext: await options.cipher.encrypt(JSON.stringify({
        kind: ENCRYPTED_SESSION_ENVELOPE_KIND,
        formatVersion: 1,
        // `null` marks a removed value: a record compare-and-set can replace.
        value: value ?? null,
        ...(value === undefined && meta.rejectedVersion !== undefined
          ? { rejectedVersion: meta.rejectedVersion }
          : {}),
        ...(meta.tokenVersion !== undefined ? { tokenVersion: meta.tokenVersion } : {}),
        ...(meta.generation !== undefined ? { generation: meta.generation } : {}),
        ...(meta.client !== undefined ? { client: meta.client } : {}),
      }), options.keyRef),
      keyRef: options.keyRef,
    }, putOptions);
    return written !== false;
  };
  const get = async <T>(part: string): Promise<T | undefined> => (await read<T>(part)).value;
  const conditionOf = (stored: StoredPart<unknown>) => (stored.present ? stored.version! : null);
  const readTokenRecord = async (): Promise<TokenRecordState> => {
    const stored = await read<OAuthTokens>("tokens");
    return {
      stored,
      tokens: stored.value,
      // Records written before token versions were kept use the record version.
      version: stored.present ? stored.meta.tokenVersion ?? `record:${stored.version}` : undefined,
      rejectedVersion: stored.value === undefined ? stored.meta.rejectedVersion : undefined,
      generation: stored.meta.generation ?? INITIAL_PENDING_GENERATION,
      client: stored.meta.client,
    };
  };
  /**
   * Versioned stores only: rewrites the token record from its current state,
   * conditional on the record read. Resolves `false` when `change` declines;
   * retries when another writer changed the record in between.
   */
  const updateTokenRecord = async (
    change: (current: TokenRecordState) => TokenRecordWrite | false,
  ): Promise<boolean> => {
    for (let attempt = 0; attempt < TOKEN_RECORD_WRITE_ATTEMPTS; attempt += 1) {
      const current = await readTokenRecord();
      const next = change(current);
      if (!next) return false;
      const written = await write("tokens", next.value, { expectedVersion: conditionOf(current.stored) }, {
        ...(next.rejectedVersion !== undefined ? { rejectedVersion: next.rejectedVersion } : {}),
        ...(next.tokenVersion !== undefined ? { tokenVersion: next.tokenVersion } : {}),
        generation: next.generation,
        ...(next.value === undefined || !next.client ? {} : { client: next.client }),
      });
      if (written) return true;
    }
    throw Object.assign(
      new Error("McpFn OAuth session record kept changing while it was being written"),
      { code: "MCPFN_OAUTH_STORAGE_CONFLICT" },
    );
  };
  const newTokenVersion = () => generateStateId("mcpfn_tokens");
  /** Without versioning: tokens with the registration that obtained them. */
  const writeUnversionedTokens = async (value: OAuthTokens, client?: OAuthClientInformationMixed) => {
    await write("tokens", value, undefined, client ? { client } : {});
  };
  const currentGeneration = async () => {
    if (versioned) return (await readTokenRecord()).generation;
    const value = await get<{ id?: unknown }>("pending-generation");
    return typeof value?.id === "string" ? value.id : INITIAL_PENDING_GENERATION;
  };
  const readPending = async (state: string) => {
    const part = await pendingPart(state);
    const [stored, generation] = await Promise.all([read(part), currentGeneration()]);
    const value = asPendingAuthorization(stored.value, state);
    return { part, stored, generation, value: value?.generation === generation ? value : undefined };
  };
  const retention = (value: McpFnPendingAuthorization) => ({
    retainUntil: value.expiresAt + MCPFN_PENDING_AUTHORIZATION_RETENTION_GRACE_MS,
  });
  /**
   * Rewrites the session's pending-record index. Each attempt reads the index
   * before the generation: an index entry of a newer generation was written
   * after that generation began, so `change` never sees an entry newer than
   * the generation it is given, and never reclaims a flow started after it.
   *
   * A reclaimed entry stays listed, marked `reclaimed`: no change drops an
   * entry whose record may still be written. Every change deletes the record
   * of each reclaimed entry, those it reclaims and those reclaimed earlier,
   * before it writes the index, and those it reclaims again after that, so a
   * write that lands after a reclaim (even one whose writer then stopped) is
   * removed by the next change. A reclaimed entry is dropped, with that
   * delete as its final one, only once its authorization is past
   * `expiresAt + MCPFN_PENDING_AUTHORIZATION_RETENTION_GRACE_MS` by `now`
   * (given by starts only) or once `PENDING_INDEX_RECLAIMED_LIMIT` newer
   * reclaimed entries are listed. One whose delete failed stays listed and
   * counts toward the bound of live authorizations, so a start is refused
   * instead of exceeding it.
   *
   * On a versioned store the write is conditional on the index read, so
   * concurrent changes from several workers all land; without versioning the
   * last writer wins and another worker's concurrent entry can be lost.
   * Resolves the generation `change` was given; throws
   * MCPFN_OAUTH_PENDING_AUTHORIZATION_LIMIT after writing the index when `add`
   * is refused.
   */
  /** Resolves whether the record is gone; never rejects. */
  const deleteRecord = async (part: string): Promise<boolean> => {
    try {
      await options.store.delete(key(part));
      return true;
    } catch {
      return false;
    }
  };
  const updatePendingIndex = async (
    change: (
      live: PendingIndexEntry[],
      generation: string,
      reclaimed: PendingIndexEntry[],
    ) => PendingIndexChange,
    now?: number,
  ): Promise<string> => {
    for (let attempt = 0; attempt < TOKEN_RECORD_WRITE_ATTEMPTS; attempt += 1) {
      const stored = await read<unknown>(PENDING_INDEX_PART);
      const generation = await currentGeneration();
      const entries = asPendingIndexEntries(stored.value);
      const live = entries.filter((entry) => !entry.reclaimed);
      const earlier = entries.filter((entry) => entry.reclaimed);
      const { entries: kept, reclaim, add } = change(live, generation, earlier);
      // A part listed live (or added) keeps its record; any older reclaimed
      // entry for the same state is replaced by it.
      const liveParts = new Set([...kept, ...(add ? [add] : [])].map((entry) => entry.part));
      const byPart = new Map<string, PendingIndexEntry>();
      for (const entry of [...earlier, ...reclaim]) {
        if (liveParts.has(entry.part)) continue;
        byPart.delete(entry.part);
        byPart.set(entry.part, { ...entry, reclaimed: true });
      }
      const reclaimed = [...byPart.values()];
      const outcomes = await Promise.all(reclaimed.map((entry) => deleteRecord(entry.part)));
      const failed = reclaimed.filter((_, index) => !outcomes[index]);
      const deleted = reclaimed.filter((_, index) => outcomes[index]);
      // A record still held after a failed delete keeps its entry. One that
      // was deleted keeps it until its retention passed or newer ones push it
      // out; this delete was then its last.
      const retained = new Set(deleted
        .filter((entry) => now === undefined ||
          entry.expiresAt + MCPFN_PENDING_AUTHORIZATION_RETENTION_GRACE_MS > now)
        .slice(-PENDING_INDEX_RECLAIMED_LIMIT));
      const next = [
        ...kept,
        ...reclaimed.filter((entry, index) => !outcomes[index] || retained.has(entry)),
      ];
      // Records that could not be deleted still exist, so they count.
      const admitted = add !== undefined && kept.length + failed.length < PENDING_AUTHORIZATION_LIMIT;
      if (admitted) next.splice(kept.length, 0, add);
      if (JSON.stringify(next) !== JSON.stringify(entries)) {
        const written = await write(PENDING_INDEX_PART, { entries: next }, {
          ...(versioned ? { expectedVersion: conditionOf(stored) } : {}),
        });
        if (!written) continue;
        const reclaimedNow = new Set(reclaim.map((entry) => entry.part));
        // A failure is ignored: the entry is still listed (or this was its final delete).
        await Promise.all(deleted
          .filter((entry) => reclaimedNow.has(entry.part))
          .map((entry) => deleteRecord(entry.part)));
      }
      if (add !== undefined && !admitted) throw pendingAuthorizationLimitError("encrypted");
      return generation;
    }
    throw Object.assign(
      new Error("McpFn OAuth pending-authorization index kept changing while it was being written"),
      { code: "MCPFN_OAUTH_STORAGE_CONFLICT" },
    );
  };
  /**
   * Reclaims a record's index entry once its record was deleted. The entry
   * stays listed as reclaimed, so a later change deletes the record again if
   * a delayed write (an unversioned binding) put it back. A failure only
   * leaves the entry live: it counts toward the bound until the
   * authorization expires and is reclaimed after that.
   */
  const forgetPendingRecord = async (part: string) => {
    try {
      await updatePendingIndex((live) => ({
        entries: live.filter((entry) => entry.part !== part),
        reclaim: live.filter((entry) => entry.part === part),
      }));
    } catch {
      // Bookkeeping only; see above.
    }
  };
  /**
   * Withdraws the entry a start added when the start fails before writing
   * its record: only that entry (a sibling listed for the same state stays),
   * and unlisted rather than reclaimed, as no record was written for it, so
   * the same state can be started again. A failure leaves the entry live
   * until the authorization expires and is reclaimed after that.
   */
  const withdrawPendingEntry = async (added: PendingIndexEntry) => {
    try {
      await updatePendingIndex((live) => ({
        entries: live.filter((entry) => entry.part !== added.part ||
          entry.expiresAt !== added.expiresAt || entry.generation !== added.generation),
        reclaim: [],
      }));
    } catch {
      // Bookkeeping only; see above.
    }
  };
  /**
   * Called after a pending record is written without a condition (a start,
   * or a binding on an unversioned store), so that no record outlives its
   * entry. The index and generation are read after the write. A record whose
   * generation was retired meanwhile is reclaimed: the clear that retired it
   * may have run wholly before the write. One whose entry was reclaimed is
   * deleted again (every change does that). One that is not listed at all
   * is reclaimed on a versioned store; without versioning its entry may have
   * been lost to a concurrent last-writer-wins index write, so it is listed
   * again. This is not what keeps a record reclaimable when the writer stops
   * before settling: the reclaimed entry the other change left listed is.
   */
  const settlePendingRecord = (written: PendingIndexEntry, now?: number) =>
    updatePendingIndex((live, generation, reclaimed) => {
      const listed = live.some((entry) => entry.part === written.part);
      const wasReclaimed = reclaimed.some((entry) => entry.part === written.part);
      if (generation !== written.generation || (!listed && !wasReclaimed && versioned)) {
        return {
          entries: live.filter((entry) => entry.part !== written.part),
          reclaim: [written],
        };
      }
      if (listed || wasReclaimed) return { entries: live, reclaim: [] };
      return { entries: [...live, written], reclaim: [] };
    }, now);
  return {
    security: "encrypted",
    consistency: versioned ? "compare-and-set" : "last-writer-wins",
    getClientInformation: () => get("client"),
    setClientInformation: async (value) => { await write("client", value); },
    getTokens: () => get("tokens"),
    async setTokens(value, setOptions) {
      if (!versioned) {
        await writeUnversionedTokens(value, setOptions?.clientInformation);
        return;
      }
      await updateTokenRecord((current) => ({
        value,
        tokenVersion: newTokenVersion(),
        generation: current.generation,
        ...(setOptions?.clientInformation ? { client: setOptions.clientInformation } : {}),
      }));
    },
    async getTokenRecord() {
      const current = await readTokenRecord();
      return {
        tokens: current.tokens,
        version: versioned ? current.version : undefined,
        ...(current.rejectedVersion !== undefined ? { rejectedVersion: current.rejectedVersion } : {}),
        ...(current.tokens && current.client ? { clientInformation: current.client } : {}),
      };
    },
    async compareAndSetTokens(value, expectedVersion, writeOptions) {
      if (!versioned) {
        if (value === undefined) await options.store.delete(key("tokens"));
        else await writeUnversionedTokens(value, writeOptions?.clientInformation);
        return true;
      }
      // The version and the pending-authorization generation are checked
      // against the same record the write is conditional on.
      return updateTokenRecord((current) => {
        if (current.version !== expectedVersion) return false;
        if (
          writeOptions?.pendingGeneration !== undefined &&
          current.generation !== writeOptions.pendingGeneration
        ) {
          return false;
        }
        return {
          value,
          tokenVersion: newTokenVersion(),
          ...(value === undefined && writeOptions?.rejectedVersion !== undefined
            ? { rejectedVersion: writeOptions.rejectedVersion }
            : {}),
          generation: current.generation,
          ...(writeOptions?.clientInformation ? { client: writeOptions.clientInformation } : {}),
        };
      });
    },
    async claimTokenRefresh(claim, now) {
      const stored = await read<McpFnTokenRefreshClaim>("refresh-claim");
      const current = asRefreshClaim(stored.value);
      if (isHeldByAnother(current, claim.holder, now)) return false;
      if (isUnansweredDispatch(current, claim)) return "dispatched";
      // Read after the claim: once a token version is neither stored nor the
      // rejected version of a stored removal it never becomes either again
      // (versions never repeat, and a removal names the version it replaces),
      // so the claim write below, conditional on the claim read, cannot drop
      // a dispatched claim whose version is still outstanding.
      if (current?.dispatched === true && current.tokenVersion !== claim.tokenVersion) {
        const record = await readTokenRecord();
        if (isOutstandingDispatchOfStoredVersion(current, claim, record)) return false;
      }
      // Conditional on the claim read, so of concurrent claimants one lands.
      return write("refresh-claim", claim, {
        expectedVersion: versioned ? conditionOf(stored) : undefined,
        ...claimRetention(claim),
      });
    },
    async renewTokenRefresh(claim, now) {
      const stored = await read<McpFnTokenRefreshClaim>("refresh-claim");
      if (!isHeldBy(asRefreshClaim(stored.value), claim.holder, now)) return false;
      return write("refresh-claim", claim, {
        expectedVersion: versioned ? conditionOf(stored) : undefined,
        ...claimRetention(claim),
      });
    },
    async releaseTokenRefresh(holder) {
      // Conditional on the claim read; a write that lands in between (the
      // holder's own renewal) is retried while the claim still names
      // `holder`, so the release is not lost to it.
      for (let attempt = 0; attempt < REFRESH_CLAIM_RELEASE_ATTEMPTS; attempt += 1) {
        const stored = await read<McpFnTokenRefreshClaim>("refresh-claim");
        if (asRefreshClaim(stored.value)?.holder !== holder) return;
        if (await write("refresh-claim", undefined, {
          expectedVersion: versioned ? conditionOf(stored) : undefined,
        })) {
          return;
        }
      }
      throw new Error("The McpFn OAuth refresh claim changed during every release attempt");
    },
    getCodeVerifier: () => get("verifier"),
    setCodeVerifier: async (value) => { await write("verifier", value); },
    getState: () => get("state"),
    setState: async (value) => { await write("state", value); },
    async savePendingAuthorization(value) {
      const part = await pendingPart(value.state);
      const now = value.createdAt;
      // The record is listed before it is written. A clear or reclaim that
      // runs before the write lands leaves the entry listed as reclaimed, so
      // the next change deletes the record even if this worker stops before
      // it settles. The generation is read before the record is written: a
      // clear that lands in between retires the new record.
      const generation = await updatePendingIndex((live, current, reclaimed) => {
        // A state still listed (live, or reclaimed within its retention) is
        // refused before anything changes; on a versioned store the index
        // write is conditional on this read. Cleanup of the earlier record,
        // which addresses it by its state, then never reaches a new one.
        if ([...live, ...reclaimed].some((entry) => entry.part === part &&
          entry.expiresAt + MCPFN_PENDING_AUTHORIZATION_RETENTION_GRACE_MS > now)) {
          throw pendingStateInUseError("encrypted");
        }
        const others = live.filter((entry) => entry.part !== part);
        // Retired records are refused, and records past their retention may
        // be reported as unknown: neither is kept.
        let kept = others.filter((entry) =>
          entry.generation === current &&
          entry.expiresAt + MCPFN_PENDING_AUTHORIZATION_RETENTION_GRACE_MS > now
        );
        const reclaim = others.filter((entry) => !kept.includes(entry));
        if (kept.length >= PENDING_AUTHORIZATION_LIMIT) {
          // As in the memory store: only expired records make room (they stay
          // until then, so a late callback is still reported as expired); a
          // live sign-in is never dropped for a newer one, which is refused,
          // as it is while records that could not be deleted fill the bound.
          reclaim.push(...kept.filter((entry) => entry.expiresAt <= now));
          kept = kept.filter((entry) => entry.expiresAt > now);
        }
        return {
          entries: kept,
          reclaim,
          add: { part, expiresAt: value.expiresAt, generation: current },
        };
      }, now);
      // A newer authorization retires one a version before 0.2.0 left behind:
      // once it is admitted (a refused start keeps it) and before its record
      // exists. A failure fails the start, so the legacy slot never outlives
      // a started authorization.
      try {
        await options.store.delete(key("state"));
      } catch (error) {
        await withdrawPendingEntry({ part, expiresAt: value.expiresAt, generation });
        throw error;
      }
      const { codeVerifier: _unbound, ...created } = value;
      // A failed write keeps its entry, live or reclaimed: the put may have
      // landed before it failed. A live entry is reclaimed once the
      // authorization expires; a reclaimed one is deleted by the next change.
      await write(part, { ...created, generation }, retention(value));
      await settlePendingRecord({ part, expiresAt: value.expiresAt, generation }, now);
    },
    async getPendingAuthorization(state) {
      return (await readPending(state)).value;
    },
    async bindPendingAuthorization(state, codeVerifier, clientInformation) {
      // Retried only when another writer changed the record in between.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const { part, stored, generation, value } = await readPending(state);
        if (!value) return "missing";
        if (value.codeVerifier) return sameBinding(value, codeVerifier, clientInformation) ? "bound" : "conflict";
        const bound = await write(part, { ...value, codeVerifier, ...(clientInformation ? { clientInformation } : {}) }, {
          ...(versioned ? { expectedVersion: stored.version! } : {}),
          ...retention(value),
        });
        if (!bound) continue;
        // Without versioning the write can recreate a record a clear, take
        // or reclaim deleted after the read. That change left its entry listed
        // as reclaimed, so the next change deletes it; settling does so now.
        if (!versioned) {
          await settlePendingRecord({ part, expiresAt: value.expiresAt, generation });
        }
        return "bound";
      }
      return "missing";
    },
    async takePendingAuthorization(state) {
      const { part, stored, value } = await readPending(state);
      if (!value) return undefined;
      if (versioned) {
        // Of concurrent callbacks presenting the same state, only the one whose
        // conditional write lands takes the authorization.
        const taken = await write(part, undefined, {
          expectedVersion: stored.version!,
          ...retention(value),
        });
        if (!taken) return undefined;
      }
      try {
        await options.store.delete(key(part));
      } catch (error) {
        // A versioned take already landed its removal marker; only cleanup
        // failed. The entry stays live, so a later change reclaims it.
        if (!versioned) throw error;
        return value;
      }
      await forgetPendingRecord(part);
      return value;
    },
    async deletePendingAuthorization(state) {
      const part = await pendingPart(state);
      await options.store.delete(key(part));
      await forgetPendingRecord(part);
    },
    getPendingAuthorizationGeneration: currentGeneration,
    async takeLegacyPendingAuthorization(state) {
      const stored = await read<string>("state");
      if (typeof stored.value !== "string" || stored.value !== state) return undefined;
      // The verifier is read before anything is written: a read that fails
      // leaves both slots as they were, so the callback can be retried.
      const verifier = await read<string>("verifier");
      const codeVerifier = typeof verifier.value === "string" && verifier.value
        ? { codeVerifier: verifier.value }
        : undefined;
      if (!versioned) {
        await options.store.delete(key("verifier"));
        await options.store.delete(key("state"));
        return codeVerifier;
      }
      // Conditional on the state read, which came before the verifier read:
      // when it lands, the state was the same throughout, so of concurrent
      // callbacks one takes it, and a flow a pre-0.2.0 worker started since
      // (which writes its state first) makes it fail.
      if (!await write("state", undefined, { expectedVersion: stored.version! })) return undefined;
      if (!verifier.present) return undefined;
      // Empties the verifier slot only while it still holds the verifier
      // read. Slots are never deleted outright here: that could remove a flow
      // a pre-0.2.0 worker started after the take.
      let unchanged: boolean;
      try {
        unchanged = await write("verifier", undefined, { expectedVersion: verifier.version! });
      } catch {
        // Only cleanup failed: the state was claimed with the verifier read.
        unchanged = true;
      }
      // A verifier written since the read may not belong to this state: it
      // is left for its own flow, and this callback gets none.
      return unchanged ? codeVerifier : undefined;
    },
    async clear(scope) {
      const retiresPending = scope === "all" || scope === "state" || scope === "verifier";
      const removesTokens = scope === "all" || scope === "tokens";
      const removesClient = scope === "all" || scope === "client";
      // The single slots a version before 0.2.0 used go first: a legacy
      // callback that takes one before then reads the generation this clear
      // retires, and one that comes later finds nothing to take.
      if (scope === "all" || scope === "verifier") await options.store.delete(key("verifier"));
      if (scope === "all" || scope === "state") await options.store.delete(key("state"));
      // The registration goes before the generation is retired: a flow that
      // another worker starts in the new generation keeps the registration it
      // saved for that flow.
      if (removesClient) await options.store.delete(key("client"));
      if (versioned && (retiresPending || removesTokens || removesClient)) {
        // Pending authorizations are keyed by state and cannot be listed: a
        // new generation retires all of them for every worker. It is written
        // in the token record, together with the token removal for "all", so
        // a token write conditioned on the old generation cannot land after it.
        const generation = retiresPending ? generateStateId("mcpfn_generation") : undefined;
        await updateTokenRecord((current) => (!retiresPending && !removesTokens && !current.client) ? false : {
          value: removesTokens ? undefined : current.tokens,
          tokenVersion: removesTokens ? newTokenVersion() : current.version,
          // The registration stored with the tokens goes with the session's.
          ...(!removesTokens && !removesClient && current.client ? { client: current.client } : {}),
          ...(!removesTokens && current.rejectedVersion !== undefined
            ? { rejectedVersion: current.rejectedVersion }
            : {}),
          generation: generation ?? current.generation,
        });
      } else {
        if (retiresPending) {
          await write("pending-generation", { id: generateStateId("mcpfn_generation") });
        }
        if (removesTokens) await options.store.delete(key("tokens"));
        else if (removesClient) {
          // Last-writer-wins, like the tokens: rewritten without their registration.
          const current = await readTokenRecord();
          if (current.tokens && current.client) await writeUnversionedTokens(current.tokens);
        }
      }
      if (retiresPending) {
        // The retired records are refused already; this deletes them and
        // keeps their entries listed as reclaimed, so a start whose record
        // write is still under way cannot leave it unlisted. A flow started
        // in the new generation, or a newer one, keeps its record.
        await updatePendingIndex((live, generation) => ({
          entries: live.filter((entry) => entry.generation === generation),
          reclaim: live.filter((entry) => entry.generation !== generation),
        }));
      }
    },
  };
}

function tokenRecordMeta(parsed: unknown): TokenRecordMeta {
  if (!parsed || typeof parsed !== "object") return {};
  const fields = parsed as Record<string, unknown>;
  const meta: TokenRecordMeta = {};
  if (typeof fields.rejectedVersion === "string") meta.rejectedVersion = fields.rejectedVersion;
  if (typeof fields.tokenVersion === "string") meta.tokenVersion = fields.tokenVersion;
  if (typeof fields.generation === "string") meta.generation = fields.generation;
  if (isClientInformation(fields.client)) meta.client = fields.client;
  return meta;
}

function isHeldBy(claim: McpFnTokenRefreshClaim | undefined, holder: string, now: number): boolean {
  return claim?.holder === holder && claim.expiresAt > now;
}

function isHeldByAnother(claim: McpFnTokenRefreshClaim | undefined, holder: string, now: number): boolean {
  return claim !== undefined && claim.holder !== holder && claim.expiresAt > now;
}

/**
 * Another holder's claim on the same token version whose request was sent and
 * never answered within the claim's lifetime. Only called once
 * `isHeldByAnother()` is false, so such a claim has expired.
 */
function isUnansweredDispatch(
  stored: McpFnTokenRefreshClaim | undefined,
  claim: McpFnTokenRefreshClaim,
): boolean {
  return stored?.dispatched === true &&
    stored.holder !== claim.holder &&
    stored.tokenVersion === claim.tokenVersion;
}

/**
 * Another holder's expired dispatched claim on a different token version that
 * is still stored, or was removed by a rejection that the holder's rotation
 * may still replace. Its refresh token may be consumed, so the marker stays
 * until that holder settles the outcome or the session moves on.
 */
function isOutstandingDispatchOfStoredVersion(
  stored: McpFnTokenRefreshClaim | undefined,
  claim: McpFnTokenRefreshClaim,
  record: { tokens?: OAuthTokens; version?: string; rejectedVersion?: string },
): boolean {
  if (stored?.dispatched !== true || stored.holder === claim.holder) return false;
  if (stored.tokenVersion === claim.tokenVersion) return false;
  return record.version === stored.tokenVersion ||
    (record.tokens === undefined && record.rejectedVersion === stored.tokenVersion);
}

/**
 * A dispatched claim outlives its expiry: it is kept until released or
 * replaced, and retained this long past its expiry in case it is neither.
 * The hint is explicit rather than omitted, so it does not depend on whether
 * a backend keeps an earlier put's hint when a later put omits it.
 */
export const MCPFN_DISPATCHED_REFRESH_CLAIM_RETENTION_MS = 24 * 60 * 60_000;

function claimRetention(claim: McpFnTokenRefreshClaim): McpFnEncryptedSessionRecordPutOptions {
  return {
    retainUntil: claim.dispatched
      ? claim.expiresAt + MCPFN_DISPATCHED_REFRESH_CLAIM_RETENTION_MS
      : claim.expiresAt,
  };
}

function asRefreshClaim(value: unknown): McpFnTokenRefreshClaim | undefined {
  if (!value || typeof value !== "object") return undefined;
  const claim = value as Partial<McpFnTokenRefreshClaim>;
  if (
    typeof claim.holder !== "string" ||
    typeof claim.tokenVersion !== "string" ||
    typeof claim.expiresAt !== "number"
  ) {
    return undefined;
  }
  return {
    holder: claim.holder,
    tokenVersion: claim.tokenVersion,
    expiresAt: claim.expiresAt,
    ...(claim.dispatched === true ? { dispatched: true } : {}),
  };
}

function unwrapEnvelope<T>(parsed: unknown): T | undefined {
  if (
    parsed &&
    typeof parsed === "object" &&
    (parsed as { formatVersion?: unknown }).formatVersion === 1 &&
    Object.hasOwn(parsed, "value") &&
    (
      (parsed as { kind?: unknown }).kind === ENCRYPTED_SESSION_ENVELOPE_KIND ||
      isLegacyEncryptedSessionEnvelope(parsed)
    )
  ) {
    const value = (parsed as { value: T | null }).value;
    return value === null ? undefined : value;
  }
  return parsed as T;
}

function isLegacyEncryptedSessionEnvelope(value: object): boolean {
  const keys = Object.keys(value);
  return keys.length === 2 && keys.includes("formatVersion") && keys.includes("value");
}

function asPendingIndexEntries(value: unknown): PendingIndexEntry[] {
  const entries = (value as { entries?: unknown } | undefined)?.entries;
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((entry: unknown) => {
    const fields = entry as Partial<PendingIndexEntry> | null;
    if (
      typeof fields?.part !== "string" ||
      typeof fields.expiresAt !== "number" ||
      typeof fields.generation !== "string"
    ) {
      return [];
    }
    return [{
      part: fields.part,
      expiresAt: fields.expiresAt,
      generation: fields.generation,
      ...(fields.reclaimed === true ? { reclaimed: true as const } : {}),
    }];
  });
}

function asPendingAuthorization(
  value: unknown,
  state: string,
): McpFnPendingAuthorization | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Partial<McpFnPendingAuthorization>;
  if (
    record.state !== state ||
    typeof record.createdAt !== "number" ||
    typeof record.expiresAt !== "number" ||
    (record.codeVerifier !== undefined && typeof record.codeVerifier !== "string") ||
    (record.generation !== undefined && typeof record.generation !== "string")
  ) {
    return undefined;
  }
  return {
    state: record.state,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    ...(record.codeVerifier ? { codeVerifier: record.codeVerifier } : {}),
    ...(isClientInformation(record.clientInformation) ? { clientInformation: record.clientInformation } : {}),
    generation: record.generation ?? INITIAL_PENDING_GENERATION,
  };
}

function isClientInformation(value: unknown): value is OAuthClientInformationMixed {
  return Boolean(value) && typeof value === "object" &&
    typeof (value as { client_id?: unknown }).client_id === "string";
}

/** A repeated binding is the first one only when it names the same verifier and client. */
function sameBinding(
  value: McpFnPendingAuthorization,
  codeVerifier: string,
  clientInformation: OAuthClientInformationMixed | undefined,
): boolean {
  return value.codeVerifier === codeVerifier &&
    value.clientInformation?.client_id === clientInformation?.client_id;
}
