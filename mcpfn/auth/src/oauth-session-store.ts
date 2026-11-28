import type {
  OAuthClientInformationMixed,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { derivePkceS256Challenge } from "@superfunctions/oauth-core";
import type { TokenCipher } from "@superfunctions/oauth-storage";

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
  /** Epoch milliseconds. */
  createdAt: number;
  /** Epoch milliseconds; the callback is rejected at or after this time. */
  expiresAt: number;
  /**
   * Set by the store: the session's pending-authorization generation when the
   * record was first saved. Clearing the session's pending authorizations
   * starts a new generation, which retires every older record. Keep it when
   * saving a record again.
   */
  generation?: string;
}

export interface McpFnVersionedTokens {
  tokens: OAuthTokens | undefined;
  /** Opaque version of the stored token record; `undefined` when none is stored. */
  version: string | undefined;
}

/** The right to present the stored refresh token, held by one refresh at a time. */
export interface McpFnTokenRefreshClaim {
  /** Unique to one refresh attempt. */
  holder: string;
  /** Version of the stored tokens whose refresh token the holder presents. */
  tokenVersion: string;
  /** Epoch milliseconds; afterwards another refresh may take the claim over. */
  expiresAt: number;
}

/**
 * Records outlive the moment a pending authorization expires by this long, so
 * a late callback is reported as expired rather than unknown. A callback later
 * than this may be reported as unknown.
 */
export const MCPFN_PENDING_AUTHORIZATION_RETENTION_GRACE_MS = 24 * 60 * 60_000;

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
  setTokens(value: OAuthTokens): Promise<void>;
  /** Single-slot verifier, used only by stores without pending-authorization records. */
  getCodeVerifier(): Promise<string | undefined>;
  setCodeVerifier(value: string): Promise<void>;
  /** Single-slot state, used only by stores without pending-authorization records. */
  getState(): Promise<string | undefined>;
  setState(value: string): Promise<void>;
  /**
   * `"all"`, `"state"` and `"verifier"` also retire every pending
   * authorization of the session, on every worker.
   */
  clear(scope: McpFnOAuthCredentialScope): Promise<void>;
  /**
   * Pending authorizations, one per `state` value. A store that implements
   * none of these keeps a single pending authorization per session (the
   * `getState`/`getCodeVerifier` slot), without expiry.
   */
  savePendingAuthorization?(value: McpFnPendingAuthorization): Promise<void>;
  getPendingAuthorization?(state: string): Promise<McpFnPendingAuthorization | undefined>;
  /** Removes and returns the record; of concurrent callers, only one receives it. */
  takePendingAuthorization?(state: string): Promise<McpFnPendingAuthorization | undefined>;
  deletePendingAuthorization?(state: string): Promise<void>;
  /** Required when `consistency` is `"compare-and-set"`. */
  getTokenRecord?(): Promise<McpFnVersionedTokens>;
  /**
   * Writes `value` (or removes the tokens when `value` is `undefined`) only
   * while the stored version is `expectedVersion` (`undefined`: nothing is
   * stored). Resolves `false`, writing nothing, when another writer got there
   * first. Versions are never reused, so a removed and re-created record never
   * matches an older version. Required when `consistency` is `"compare-and-set"`.
   */
  compareAndSetTokens?(
    value: OAuthTokens | undefined,
    expectedVersion: string | undefined,
  ): Promise<boolean>;
  /**
   * Stores `claim` unless another holder's claim for the same token version is
   * stored and has not expired at `now`; resolves whether it was stored.
   * Required when `consistency` is `"compare-and-set"`.
   */
  claimTokenRefresh?(claim: McpFnTokenRefreshClaim, now: number): Promise<boolean>;
  /** Removes the claim if `holder` still holds it. Required with `claimTokenRefresh`. */
  releaseTokenRefresh?(holder: string): Promise<void>;
}

const MEMORY_PENDING_AUTHORIZATION_LIMIT = 64;

export class MemoryMcpFnOAuthSessionStore implements McpFnOAuthSessionStore {
  readonly security = "memory" as const;
  readonly consistency = "compare-and-set" as const;
  private client?: OAuthClientInformationMixed;
  private tokenSet?: OAuthTokens;
  private tokenVersion?: string;
  private tokenWrites = 0;
  private verifier?: string;
  private pendingState?: string;
  private readonly pending = new Map<string, McpFnPendingAuthorization>();
  private pendingGeneration = 0;
  private refreshClaim?: McpFnTokenRefreshClaim;

  async getClientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    return this.client ? structuredClone(this.client) : undefined;
  }

  async setClientInformation(value: OAuthClientInformationMixed): Promise<void> {
    this.client = structuredClone(value);
  }

  async getTokens(): Promise<OAuthTokens | undefined> {
    return this.tokenSet ? structuredClone(this.tokenSet) : undefined;
  }

  async setTokens(value: OAuthTokens): Promise<void> {
    this.writeTokens(value);
  }

  async getTokenRecord(): Promise<McpFnVersionedTokens> {
    // Tokens and version are read in the same turn, so they always belong together.
    return {
      tokens: this.tokenSet ? structuredClone(this.tokenSet) : undefined,
      version: this.tokenVersion,
    };
  }

  async compareAndSetTokens(
    value: OAuthTokens | undefined,
    expectedVersion: string | undefined,
  ): Promise<boolean> {
    // The check and the write run in the same turn, so no other caller of this
    // store can interleave between them.
    if (this.tokenVersion !== expectedVersion) return false;
    this.writeTokens(value);
    return true;
  }

  async claimTokenRefresh(claim: McpFnTokenRefreshClaim, now: number): Promise<boolean> {
    const held = this.refreshClaim;
    if (
      held &&
      held.holder !== claim.holder &&
      held.tokenVersion === claim.tokenVersion &&
      held.expiresAt > now
    ) {
      return false;
    }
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
      generation: value.generation ?? String(this.pendingGeneration),
    };
    this.pending.delete(value.state);
    this.pending.set(value.state, record);
    // Abandoned authorizations would otherwise accumulate for the life of the
    // process; the oldest are dropped first.
    for (const state of this.pending.keys()) {
      if (this.pending.size <= MEMORY_PENDING_AUTHORIZATION_LIMIT) break;
      this.pending.delete(state);
    }
  }

  async getPendingAuthorization(state: string): Promise<McpFnPendingAuthorization | undefined> {
    const value = this.currentPending(state);
    return value ? structuredClone(value) : undefined;
  }

  async takePendingAuthorization(state: string): Promise<McpFnPendingAuthorization | undefined> {
    const value = this.currentPending(state);
    this.pending.delete(state);
    return value;
  }

  async deletePendingAuthorization(state: string): Promise<void> {
    this.pending.delete(state);
  }

  async clear(scope: McpFnOAuthCredentialScope): Promise<void> {
    if (scope === "all" || scope === "client") this.client = undefined;
    if (scope === "all" || scope === "tokens") this.writeTokens(undefined);
    if (scope === "all" || scope === "verifier") this.verifier = undefined;
    if (scope === "all" || scope === "state") this.pendingState = undefined;
    if (scope === "all" || scope === "state" || scope === "verifier") {
      this.pending.clear();
      this.pendingGeneration += 1;
    }
  }

  private writeTokens(value: OAuthTokens | undefined): void {
    this.tokenSet = value === undefined ? undefined : structuredClone(value);
    this.tokenWrites += 1;
    this.tokenVersion = value === undefined ? undefined : String(this.tokenWrites);
  }

  private currentPending(state: string): McpFnPendingAuthorization | undefined {
    const value = this.pending.get(state);
    return value && value.generation === String(this.pendingGeneration) ? value : undefined;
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
   * delete it then. Pending authorizations are retained
   * `MCPFN_PENDING_AUTHORIZATION_RETENTION_GRACE_MS` past their expiry.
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
}

/**
 * Encrypts client registration, tokens, and pending authorizations at rest.
 * Each pending authorization is its own record, keyed by a hash of its state.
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
  const pendingPart = (state: string) => `pending:${derivePkceS256Challenge(state)}`;
  const read = async <T>(part: string): Promise<StoredPart<T>> => {
    const record = await options.store.get(key(part));
    if (!record) return { value: undefined, version: undefined, present: false };
    if (versioned && typeof record.version !== "string") {
      throw new Error("A versioned McpFn OAuth record store returned a record without a version");
    }
    const parsed = JSON.parse(await options.cipher.decrypt(record.ciphertext, record.keyRef)) as unknown;
    return { value: unwrapEnvelope<T>(parsed), version: record.version, present: true };
  };
  const write = async (
    part: string,
    value: unknown,
    putOptions?: McpFnEncryptedSessionRecordPutOptions,
  ): Promise<boolean> => {
    const written = await options.store.put(key(part), {
      ciphertext: await options.cipher.encrypt(JSON.stringify({
        kind: ENCRYPTED_SESSION_ENVELOPE_KIND,
        formatVersion: 1,
        // `null` marks a removed value: a record compare-and-set can replace.
        value: value ?? null,
      }), options.keyRef),
      keyRef: options.keyRef,
    }, putOptions);
    return written !== false;
  };
  const get = async <T>(part: string): Promise<T | undefined> => (await read<T>(part)).value;
  const conditionOf = (stored: StoredPart<unknown>) => (stored.present ? stored.version! : null);
  const currentGeneration = async () => {
    const value = await get<{ id?: unknown }>("pending-generation");
    return typeof value?.id === "string" ? value.id : undefined;
  };
  const readPending = async (state: string) => {
    const part = pendingPart(state);
    const [stored, generation] = await Promise.all([read(part), currentGeneration()]);
    const value = asPendingAuthorization(stored.value, state);
    return { part, stored, value: value && value.generation === generation ? value : undefined };
  };
  return {
    security: "encrypted",
    consistency: versioned ? "compare-and-set" : "last-writer-wins",
    getClientInformation: () => get("client"),
    setClientInformation: async (value) => { await write("client", value); },
    getTokens: () => get("tokens"),
    setTokens: async (value) => { await write("tokens", value); },
    async getTokenRecord() {
      const stored = await read<OAuthTokens>("tokens");
      return {
        tokens: stored.value,
        version: stored.present && stored.value !== undefined ? stored.version : undefined,
      };
    },
    async compareAndSetTokens(value, expectedVersion) {
      if (!versioned) {
        if (value === undefined) await options.store.delete(key("tokens"));
        else await write("tokens", value);
        return true;
      }
      const stored = await read<OAuthTokens>("tokens");
      const current = stored.present && stored.value !== undefined ? stored.version : undefined;
      if (current !== expectedVersion) return false;
      // Removal writes a marker rather than deleting, so it is conditional too.
      return write("tokens", value, { expectedVersion: conditionOf(stored) });
    },
    async claimTokenRefresh(claim, now) {
      const stored = await read<McpFnTokenRefreshClaim>("refresh-claim");
      const held = asRefreshClaim(stored.value);
      if (
        held &&
        held.holder !== claim.holder &&
        held.tokenVersion === claim.tokenVersion &&
        held.expiresAt > now
      ) {
        return false;
      }
      return write("refresh-claim", claim, {
        expectedVersion: versioned ? conditionOf(stored) : undefined,
        retainUntil: claim.expiresAt,
      });
    },
    async releaseTokenRefresh(holder) {
      const stored = await read<McpFnTokenRefreshClaim>("refresh-claim");
      if (asRefreshClaim(stored.value)?.holder !== holder) return;
      await write("refresh-claim", undefined, {
        expectedVersion: versioned ? conditionOf(stored) : undefined,
      });
    },
    getCodeVerifier: () => get("verifier"),
    setCodeVerifier: async (value) => { await write("verifier", value); },
    getState: () => get("state"),
    setState: async (value) => { await write("state", value); },
    async savePendingAuthorization(value) {
      const generation = value.generation ?? await currentGeneration();
      await write(pendingPart(value.state), {
        ...value,
        ...(generation === undefined ? {} : { generation }),
      }, { retainUntil: value.expiresAt + MCPFN_PENDING_AUTHORIZATION_RETENTION_GRACE_MS });
    },
    async getPendingAuthorization(state) {
      return (await readPending(state)).value;
    },
    async takePendingAuthorization(state) {
      const { part, stored, value } = await readPending(state);
      if (!value) return undefined;
      if (versioned) {
        // Of concurrent callbacks presenting the same state, only the one whose
        // conditional write lands takes the authorization.
        const taken = await write(part, undefined, {
          expectedVersion: stored.version!,
          retainUntil: value.expiresAt + MCPFN_PENDING_AUTHORIZATION_RETENTION_GRACE_MS,
        });
        if (!taken) return undefined;
      }
      try {
        await options.store.delete(key(part));
      } catch (error) {
        // A versioned take already landed its removal marker; only cleanup failed.
        if (!versioned) throw error;
      }
      return value;
    },
    async deletePendingAuthorization(state) {
      await options.store.delete(key(pendingPart(state)));
    },
    async clear(scope) {
      if (scope === "all" || scope === "client") await options.store.delete(key("client"));
      if (scope === "all" || scope === "tokens") {
        // A versioned store keeps a removal marker so token versions never repeat.
        if (versioned) await write("tokens", undefined);
        else await options.store.delete(key("tokens"));
      }
      if (scope === "all" || scope === "verifier") await options.store.delete(key("verifier"));
      if (scope === "all" || scope === "state") await options.store.delete(key("state"));
      if (scope === "all" || scope === "state" || scope === "verifier") {
        // Pending authorizations are keyed by state and cannot be listed:
        // starting a new generation retires all of them for every worker.
        await write("pending-generation", { id: randomGenerationId() });
      }
    },
  };
}

function randomGenerationId(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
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
  return { holder: claim.holder, tokenVersion: claim.tokenVersion, expiresAt: claim.expiresAt };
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
    ...(record.generation === undefined ? {} : { generation: record.generation }),
  };
}
