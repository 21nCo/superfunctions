import type {
  AddClientAuthentication,
  OAuthClientProvider,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  derivePkceS256Challenge,
  generateStateId,
  redactOAuthValue,
} from "@superfunctions/oauth-core";

import {
  MemoryMcpFnOAuthSessionStore,
  type McpFnOAuthCredentialScope,
  type McpFnOAuthSessionStore,
  type McpFnPendingAuthorization,
} from "./oauth-session-store.js";
import {
  matchMcpRedirectUri,
  type McpFnRedirectPolicy,
} from "./redirects.js";

export {
  MemoryMcpFnOAuthSessionStore,
  createEncryptedMcpFnOAuthSessionStore,
  type McpFnEncryptedSessionRecord,
  type McpFnEncryptedSessionRecordPutOptions,
  type McpFnEncryptedSessionRecordStore,
  type McpFnOAuthCredentialScope,
  type McpFnOAuthSessionStore,
  type McpFnPendingAuthorization,
  type McpFnVersionedTokens,
} from "./oauth-session-store.js";

export type McpFnOAuthClientPhase =
  | "client-registration"
  | "authorization-request"
  | "authorization-callback"
  | "token-exchange"
  | "token-refresh"
  | "token-revocation";

export interface McpFnOAuthClientDiagnostic {
  phase: McpFnOAuthClientPhase;
  outcome: "started" | "succeeded" | "failed";
  code?: string;
  at: string;
  details?: Record<string, unknown>;
}

export interface McpFnOAuthClientProviderOptions {
  redirectUrl: string | URL;
  clientMetadata: OAuthClientMetadata;
  clientMetadataUrl?: string;
  store?: McpFnOAuthSessionStore;
  redirectPolicy?: McpFnRedirectPolicy;
  openAuthorization(url: URL): void | Promise<void>;
  diagnostics?(event: McpFnOAuthClientDiagnostic): void | Promise<void>;
  state?: () => string | Promise<string>;
  /**
   * How long an authorization started by `state()` can be completed, in
   * milliseconds. Defaults to 10 minutes.
   */
  pendingAuthorizationTtlMs?: number;
  addClientAuthentication?: AddClientAuthentication;
  validateResourceURL?(serverUrl: string | URL, resource?: string): Promise<URL | undefined>;
  revoke?(tokens: OAuthTokens): void | Promise<void>;
  clock?: () => Date;
}

export type McpFnOAuthStateErrorCode = "MCPFN_STATE_UNKNOWN" | "MCPFN_STATE_EXPIRED";

/** A callback whose `state` names no pending authorization, or an expired one. */
export class McpFnOAuthStateError extends Error {
  readonly code: McpFnOAuthStateErrorCode;

  constructor(code: McpFnOAuthStateErrorCode, message: string) {
    super(message);
    this.name = "McpFnOAuthStateError";
    this.code = code;
  }
}

/**
 * The authorization server rejected a refresh because another worker already
 * rotated the refresh token. The stored tokens are the current ones and were
 * kept; retrying the request uses them.
 */
export class McpFnOAuthRefreshSupersededError extends Error {
  readonly code = "MCPFN_OAUTH_REFRESH_SUPERSEDED" as const;
  readonly retryable = true as const;

  constructor() {
    super(
      "Another worker refreshed these OAuth tokens first; the stored tokens were kept. Retry the request.",
    );
    this.name = "McpFnOAuthRefreshSupersededError";
  }
}

export const DEFAULT_MCPFN_PENDING_AUTHORIZATION_TTL_MS = 10 * 60_000;

// A refresh request still in flight when another refresh stores new tokens is
// expected to settle within this window; a rejection of tokens this provider
// first saw longer ago than this is attributed to those tokens.
const CONCURRENT_REFRESH_WINDOW_MS = 60_000;
const RECENT_VERIFIER_LIMIT = 8;
const SEEN_TOKEN_VERSION_LIMIT = 16;

export class McpFnOAuthClientProvider implements OAuthClientProvider {
  readonly redirectUrl: string | URL;
  readonly clientMetadata: OAuthClientMetadata;
  readonly clientMetadataUrl?: string;
  readonly addClientAuthentication?: AddClientAuthentication;
  readonly validateResourceURL: McpFnOAuthClientProviderOptions["validateResourceURL"] | undefined;
  private readonly options: McpFnOAuthClientProviderOptions;
  private readonly store: McpFnOAuthSessionStore;
  private readonly pendingTtlMs: number;
  private readonly perFlow: boolean;
  private readonly versioned: boolean;
  /** Most recent state this instance issued whose authorization is not complete. */
  private lastIssuedState?: string;
  private lastIssuedHasVerifier = false;
  /** A verifier saved before `state()`; the next issued state takes it. */
  private unboundVerifier?: string;
  private readonly recentVerifiers: string[] = [];
  /** The authorization whose callback this instance validated and is exchanging. */
  private activeAuthorization?: McpFnPendingAuthorization;
  private verifierHandedOut = false;
  private lastReadTokenVersion?: string;
  /** Token versions this instance has read or written, with when it first did. */
  private readonly seenTokenVersions = new Map<string, number>();

  constructor(options: McpFnOAuthClientProviderOptions) {
    this.options = options;
    this.redirectUrl = options.redirectUrl;
    this.clientMetadata = structuredClone(options.clientMetadata);
    this.clientMetadataUrl = options.clientMetadataUrl;
    this.store = options.store ?? new MemoryMcpFnOAuthSessionStore();
    this.addClientAuthentication = options.addClientAuthentication;
    this.validateResourceURL = options.validateResourceURL;
    if (!this.clientMetadata.redirect_uris?.length) {
      throw new Error("McpFn OAuth client metadata requires registered redirect_uris");
    }
    const ttl = options.pendingAuthorizationTtlMs ?? DEFAULT_MCPFN_PENDING_AUTHORIZATION_TTL_MS;
    if (!Number.isSafeInteger(ttl) || ttl <= 0) {
      throw new Error("McpFn OAuth pendingAuthorizationTtlMs must be a positive integer");
    }
    this.pendingTtlMs = ttl;
    const store = this.store;
    this.perFlow = typeof store.savePendingAuthorization === "function" &&
      typeof store.getPendingAuthorization === "function" &&
      typeof store.takePendingAuthorization === "function" &&
      typeof store.deletePendingAuthorization === "function";
    this.versioned = store.consistency === "compare-and-set";
    if (
      this.versioned &&
      (typeof store.getTokenRecord !== "function" || typeof store.compareAndSetTokens !== "function")
    ) {
      throw new Error(
        "A compare-and-set McpFn OAuth session store must implement getTokenRecord and compareAndSetTokens",
      );
    }
  }

  async state(): Promise<string> {
    const value = await (this.options.state?.() ?? generateStateId("mcpfn_state"));
    if (!this.perFlow) {
      await this.store.setState(value);
      return value;
    }
    const now = this.now();
    const verifier = this.unboundVerifier;
    await this.store.savePendingAuthorization!({
      state: value,
      createdAt: now,
      expiresAt: now + this.pendingTtlMs,
      ...(verifier ? { codeVerifier: verifier } : {}),
    });
    this.unboundVerifier = undefined;
    this.lastIssuedState = value;
    this.lastIssuedHasVerifier = Boolean(verifier);
    this.verifierHandedOut = false;
    return value;
  }

  async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    const information = await this.store.getClientInformation();
    // Client information saved before the MCP SDK recorded the authorization
    // server's issuer cannot prove where its client secret belongs: the SDK
    // would present it to whichever server an MCP server names first. Drop
    // such a confidential registration so the client registers again; store
    // pre-registered confidential clients with their `issuer`.
    if (!information || typeof (information as { issuer?: unknown }).issuer === "string") return information;
    const secret = (information as { client_secret?: unknown }).client_secret;
    if (secret === "") {
      // An empty secret is no secret: keep the public registration without it.
      const { client_secret: _empty, ...rest } = information as { client_secret?: string };
      return rest as OAuthClientInformationMixed;
    }
    if (typeof secret === "string") return undefined;
    return information;
  }

  async saveClientInformation(value: OAuthClientInformationMixed): Promise<void> {
    await this.emit("client-registration", "started", undefined, {
      storage: this.store.security,
    });
    try {
      await this.store.setClientInformation(value);
      await this.emit("client-registration", "succeeded", undefined, {
        clientId: value.client_id,
        storage: this.store.security,
      });
    } catch (error) {
      await this.emit("client-registration", "failed", readCode(error) ?? "MCPFN_OAUTH_STORAGE_FAILED", {
        message: error instanceof Error ? error.message : String(error),
        storage: this.store.security,
      });
      throw error;
    }
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    const tokens = await this.readTokens();
    // Tokens saved before the MCP SDK recorded the authorization server's
    // issuer cannot prove where their refresh token belongs. Withhold it, so a
    // malicious MCP server naming another authorization server cannot receive
    // it; the client authorizes again when the access token expires.
    if (tokens?.refresh_token && typeof (tokens as { issuer?: unknown }).issuer !== "string") {
      const { refresh_token: _withheld, ...rest } = tokens;
      return rest;
    }
    return tokens;
  }

  async saveTokens(value: OAuthTokens): Promise<void> {
    let phase: "token-exchange" | "token-refresh" = "token-exchange";
    try {
      let completesAuthorizationCodeExchange: boolean;
      let previous: OAuthTokens | undefined;
      let previousVersion: string | undefined;
      if (this.versioned) {
        const record = await this.store.getTokenRecord!();
        previous = record.tokens;
        previousVersion = record.version;
      } else {
        previous = await this.store.getTokens();
      }
      if (this.perFlow) {
        completesAuthorizationCodeExchange = this.activeAuthorization !== undefined || this.verifierHandedOut;
      } else {
        const [verifier, pendingState] = await Promise.all([
          this.store.getCodeVerifier(),
          this.store.getState(),
        ]);
        completesAuthorizationCodeExchange = Boolean(verifier) && !pendingState;
      }
      phase = previous && !completesAuthorizationCodeExchange
        ? "token-refresh"
        : "token-exchange";
      await this.emit(phase, "started", undefined, { storage: this.store.security });
      if (phase === "token-refresh" && this.versioned) {
        // Replace only the tokens this refresh started from. When another
        // worker stored newer tokens first, keep theirs and read them back.
        const expected = this.lastReadTokenVersion ?? previousVersion;
        if (!await this.store.compareAndSetTokens!(value, expected)) {
          await this.readTokens();
          await this.emit(phase, "succeeded", "MCPFN_OAUTH_REFRESH_SUPERSEDED", {
            superseded: true,
            storage: this.store.security,
          });
          return;
        }
      } else {
        await this.store.setTokens(value);
      }
      if (this.versioned) await this.readTokens();
      if (completesAuthorizationCodeExchange) await this.finishAuthorization();
      await this.emit(phase, "succeeded", undefined, {
        tokenType: value.token_type,
        hasRefreshToken: Boolean(value.refresh_token),
        storage: this.store.security,
      });
    } catch (error) {
      await this.emit(phase, "failed", readCode(error) ?? "MCPFN_OAUTH_STORAGE_FAILED", {
        message: error instanceof Error ? error.message : String(error),
        storage: this.store.security,
      });
      throw error;
    }
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    await this.emit("authorization-request", "started");
    const requested = authorizationUrl.searchParams.get("redirect_uri");
    if (!requested) {
      await this.emit("authorization-request", "failed", "MCPFN_REDIRECT_MISSING");
      throw new Error("MCP authorization request is missing redirect_uri");
    }
    try {
      const client = await this.store.getClientInformation();
      const registered = "redirect_uris" in (client ?? {}) &&
          Array.isArray((client as { redirect_uris?: unknown }).redirect_uris)
        ? (client as { redirect_uris: string[] }).redirect_uris
        : this.clientMetadata.redirect_uris;
      const match = matchMcpRedirectUri(requested, registered, this.options.redirectPolicy);
      await this.bindRequestedAuthorization(authorizationUrl);
      await this.options.openAuthorization(authorizationUrl);
      await this.emit("authorization-request", "succeeded", undefined, {
        redirect: match,
        clientId: authorizationUrl.searchParams.get("client_id"),
      });
    } catch (error) {
      await this.emit("authorization-request", "failed", readCode(error), {
        redirectOrigin: safeOrigin(requested),
        message: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  async saveCodeVerifier(value: string): Promise<void> {
    if (!this.perFlow) return this.store.setCodeVerifier(value);
    this.recentVerifiers.push(value);
    if (this.recentVerifiers.length > RECENT_VERIFIER_LIMIT) this.recentVerifiers.shift();
    if (this.lastIssuedState && !this.lastIssuedHasVerifier) {
      const pending = await this.store.getPendingAuthorization!(this.lastIssuedState);
      if (pending) {
        await this.store.savePendingAuthorization!({ ...pending, codeVerifier: value });
        this.lastIssuedHasVerifier = true;
        return;
      }
    }
    this.unboundVerifier = value;
  }

  async codeVerifier(): Promise<string> {
    let value: string | undefined;
    if (!this.perFlow) {
      value = await this.store.getCodeVerifier();
    } else if (this.activeAuthorization) {
      value = this.activeAuthorization.codeVerifier;
    } else {
      // No callback was validated on this instance (the SDK's own finishAuth):
      // use the authorization this instance started.
      if (this.lastIssuedState) {
        const pending = await this.store.getPendingAuthorization!(this.lastIssuedState);
        if (pending && this.now() < pending.expiresAt) value = pending.codeVerifier;
      }
      value ??= this.unboundVerifier;
    }
    if (!value) throw new Error("No PKCE verifier is available for this MCP authorization session");
    this.verifierHandedOut = true;
    return value;
  }

  /**
   * Takes the pending authorization the callback's `state` names. Each one is
   * accepted once and only before it expires; any worker sharing the store
   * can complete it.
   */
  async validateAuthorizationState(value: string | undefined): Promise<void> {
    if (!this.perFlow) {
      const expected = await this.store.getState();
      if (!expected || !value || expected !== value) {
        await this.rejectState(new McpFnOAuthStateError(
          "MCPFN_STATE_UNKNOWN",
          "MCP authorization callback state does not match the pending session",
        ));
      }
      await this.store.clear("state");
      await this.emit("authorization-callback", "succeeded");
      return;
    }
    const pending = value ? await this.store.takePendingAuthorization!(value) : undefined;
    if (!pending || pending.state !== value) {
      await this.rejectState(new McpFnOAuthStateError(
        "MCPFN_STATE_UNKNOWN",
        "MCP authorization callback state does not match a pending authorization",
      ));
    }
    if (this.now() >= pending!.expiresAt) {
      await this.rejectState(new McpFnOAuthStateError(
        "MCPFN_STATE_EXPIRED",
        "MCP authorization callback state belongs to an expired authorization",
      ));
    }
    if (this.lastIssuedState === value) this.lastIssuedState = undefined;
    this.activeAuthorization = pending;
    this.verifierHandedOut = false;
    await this.emit("authorization-callback", "succeeded");
  }

  async invalidateCredentials(scope: McpFnOAuthCredentialScope): Promise<void> {
    if (scope === "tokens" && this.versioned) return this.invalidateTokens();
    if (this.perFlow && (scope === "all" || scope === "verifier" || scope === "state")) {
      await this.forgetAuthorization(true);
    }
    return this.store.clear(scope);
  }

  async invalidatePendingAuthorization(): Promise<void> {
    if (!this.perFlow) {
      await Promise.all([
        this.store.clear("verifier"),
        this.store.clear("state"),
      ]);
      return;
    }
    // Only the authorization this callback was completing is abandoned; other
    // pending authorizations of the session stay valid.
    this.activeAuthorization = undefined;
    this.verifierHandedOut = false;
  }

  async revoke(): Promise<void> {
    const tokens = await this.store.getTokens();
    if (!tokens) {
      await this.emit("token-revocation", "succeeded", "MCPFN_NO_LOCAL_TOKEN", {
        remote: false,
      });
      return;
    }
    await this.emit("token-revocation", "started");
    try {
      if (!this.options.revoke) {
        const error = Object.assign(
          new Error("Remote token revocation is not configured; local credentials were retained"),
          { code: "MCPFN_REVOCATION_UNAVAILABLE" },
        );
        throw error;
      }
      await this.options.revoke(tokens);
      await this.store.clear("tokens");
      await this.emit("token-revocation", "succeeded");
    } catch (error) {
      await this.emit("token-revocation", "failed", readCode(error), {
        message: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  private async readTokens(): Promise<OAuthTokens | undefined> {
    if (!this.versioned) return this.store.getTokens();
    const record = await this.store.getTokenRecord!();
    this.lastReadTokenVersion = record.version;
    if (record.version !== undefined && !this.seenTokenVersions.has(record.version)) {
      this.seenTokenVersions.set(record.version, this.now());
      for (const version of this.seenTokenVersions.keys()) {
        if (this.seenTokenVersions.size <= SEEN_TOKEN_VERSION_LIMIT) break;
        this.seenTokenVersions.delete(version);
      }
    }
    return record.tokens;
  }

  /**
   * The SDK calls this after the authorization server answers `invalid_grant`.
   * Remove the stored tokens only when they can be the ones it rejected; tokens
   * another refresh stored meanwhile are kept.
   */
  private async invalidateTokens(): Promise<void> {
    // During a code exchange the rejected grant is the authorization code.
    if (this.activeAuthorization || this.verifierHandedOut) return;
    const neverRead = this.seenTokenVersions.size === 0;
    const current = await this.store.getTokenRecord!();
    if (current.version === undefined) return;
    const firstSeen = this.seenTokenVersions.get(current.version);
    const sawOlder = [...this.seenTokenVersions].some(([version, at]) =>
      version !== current.version && at <= (firstSeen ?? Number.POSITIVE_INFINITY));
    const rotatedElsewhere = !neverRead && (
      firstSeen === undefined ||
      (sawOlder && this.now() - firstSeen < CONCURRENT_REFRESH_WINDOW_MS)
    );
    if (rotatedElsewhere || !await this.store.compareAndSetTokens!(undefined, current.version)) {
      await this.readTokens();
      const error = new McpFnOAuthRefreshSupersededError();
      await this.emit("token-refresh", "failed", error.code, {
        superseded: true,
        storage: this.store.security,
      });
      throw error;
    }
    this.lastReadTokenVersion = undefined;
  }

  /** Binds the PKCE verifier whose challenge this request carries to its state. */
  private async bindRequestedAuthorization(authorizationUrl: URL): Promise<void> {
    const state = authorizationUrl.searchParams.get("state");
    if (!this.perFlow || !state) return;
    const pending = await this.store.getPendingAuthorization!(state);
    if (!pending) {
      throw new McpFnOAuthStateError(
        "MCPFN_STATE_UNKNOWN",
        "MCP authorization request state does not match a pending authorization",
      );
    }
    const challenge = authorizationUrl.searchParams.get("code_challenge");
    if (!challenge || authorizationUrl.searchParams.get("code_challenge_method") !== "S256") return;
    if (pending.codeVerifier && derivePkceS256Challenge(pending.codeVerifier) === challenge) return;
    // Concurrent authorizations on one instance can pair a verifier with the
    // wrong state; the challenge in the request identifies the right one.
    const verifier = this.recentVerifiers.find((candidate) =>
      derivePkceS256Challenge(candidate) === challenge);
    if (!verifier) {
      throw Object.assign(
        new Error("No PKCE verifier matches this MCP authorization request"),
        { code: "MCPFN_PKCE_VERIFIER_MISSING" },
      );
    }
    await this.store.savePendingAuthorization!({ ...pending, codeVerifier: verifier });
  }

  private async finishAuthorization(): Promise<void> {
    if (!this.perFlow) {
      await this.store.clear("verifier");
      return;
    }
    if (this.activeAuthorization) {
      // The callback already took its pending authorization from the store.
      this.activeAuthorization = undefined;
      this.verifierHandedOut = false;
      return;
    }
    await this.forgetAuthorization(true);
  }

  private async forgetAuthorization(deleteIssued: boolean): Promise<void> {
    const issued = this.lastIssuedState;
    this.activeAuthorization = undefined;
    this.verifierHandedOut = false;
    this.unboundVerifier = undefined;
    this.lastIssuedState = undefined;
    this.lastIssuedHasVerifier = false;
    if (deleteIssued && issued) await this.store.deletePendingAuthorization!(issued);
  }

  private async rejectState(error: McpFnOAuthStateError): Promise<never> {
    await this.emit("authorization-callback", "failed", error.code);
    throw error;
  }

  private now(): number {
    return (this.options.clock?.() ?? new Date()).getTime();
  }

  private async emit(
    phase: McpFnOAuthClientPhase,
    outcome: McpFnOAuthClientDiagnostic["outcome"],
    code?: string,
    details?: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.options.diagnostics?.(redactOAuthValue({
        phase,
        outcome,
        ...(code ? { code } : {}),
        at: (this.options.clock?.() ?? new Date()).toISOString(),
        ...(details ? { details } : {}),
      }) as unknown as McpFnOAuthClientDiagnostic);
    } catch {
      // Diagnostics are observational and must never change OAuth semantics.
    }
  }
}

export function createMcpFnOAuthClientProvider(
  options: McpFnOAuthClientProviderOptions,
): McpFnOAuthClientProvider {
  return new McpFnOAuthClientProvider(options);
}

function readCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const value = (error as { code?: unknown }).code;
  return typeof value === "string" || typeof value === "number" ? String(value) : undefined;
}

function safeOrigin(value: string): string {
  try {
    return new URL(value).origin;
  } catch {
    return "invalid";
  }
}
