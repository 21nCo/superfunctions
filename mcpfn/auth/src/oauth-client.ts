import type {
  AddClientAuthentication,
  OAuthClientProvider,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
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
  type McpFnTokenRefreshClaim,
  type McpFnVersionedTokens,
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
  type McpFnTokenRefreshClaim,
  type McpFnVersionedTokens,
  MCPFN_PENDING_AUTHORIZATION_RETENTION_GRACE_MS,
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
  /** Base `fetch` for `coordinateFetch()`; defaults to the global `fetch`. */
  fetch?: FetchLike;
  /**
   * How long one worker's claim on a token refresh lasts, in milliseconds;
   * set it longer than a token request can take. Defaults to 30 seconds.
   */
  refreshClaimTtlMs?: number;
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

export const DEFAULT_MCPFN_PENDING_AUTHORIZATION_TTL_MS = 10 * 60_000;
export const DEFAULT_MCPFN_TOKEN_REFRESH_CLAIM_TTL_MS = 30_000;

const RECENT_VERIFIER_LIMIT = 8;
const TOKEN_MEMORY_LIMIT = 32;
const REFRESH_WAIT_FIRST_DELAY_MS = 10;
const REFRESH_WAIT_MAX_DELAY_MS = 250;

/** How a token request sent through `coordinateFetch()` ended, by the access token it delivered. */
type TokenOutcome =
  | "exchange"
  /** A coordinated refresh stored these tokens. */
  | "stored"
  /** Another refresh had already stored these tokens; they were handed back unchanged. */
  | "current"
  /** The stored tokens changed while this refresh was in flight; its tokens were not stored. */
  | "superseded";

interface TokenResponseSnapshot {
  status: number;
  statusText: string;
  headers: [string, string][];
  body: string;
}

interface HandedOutRefreshToken {
  version: string | undefined;
  issuer: unknown;
}

export class McpFnOAuthClientProvider implements OAuthClientProvider {
  readonly redirectUrl: string | URL;
  readonly clientMetadata: OAuthClientMetadata;
  readonly clientMetadataUrl?: string;
  readonly addClientAuthentication?: AddClientAuthentication;
  readonly validateResourceURL: McpFnOAuthClientProviderOptions["validateResourceURL"] | undefined;
  private readonly options: McpFnOAuthClientProviderOptions;
  private readonly store: McpFnOAuthSessionStore;
  private readonly pendingTtlMs: number;
  private readonly refreshClaimTtlMs: number;
  private readonly perFlow: boolean;
  private readonly versioned: boolean;
  /** Most recent state this instance issued whose authorization is not complete. */
  private lastIssuedState?: string;
  /** Verifiers saved by this instance; each request binds the one its challenge names. */
  private readonly recentVerifiers: string[] = [];
  /** The authorization whose callback this instance validated and is exchanging. */
  private activeAuthorization?: McpFnPendingAuthorization;
  private verifierHandedOut = false;
  /** Set once a token request went through `coordinateFetch()`. */
  private coordinated = false;
  /** Refresh tokens `tokens()` handed out, with the stored version they were read at. */
  private readonly handedOut = new Map<string, HandedOutRefreshToken>();
  private lastHandedOutVersion?: string;
  private readonly refreshFlights = new Map<string, Promise<TokenResponseSnapshot>>();
  private readonly tokenOutcomes = new Map<string, TokenOutcome>();
  /** Refresh tokens the authorization server rejected in a coordinated refresh. */
  private readonly rejectedRefreshTokens = new Set<string>();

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
    this.pendingTtlMs = positiveInteger(
      options.pendingAuthorizationTtlMs ?? DEFAULT_MCPFN_PENDING_AUTHORIZATION_TTL_MS,
      "pendingAuthorizationTtlMs",
    );
    this.refreshClaimTtlMs = positiveInteger(
      options.refreshClaimTtlMs ?? DEFAULT_MCPFN_TOKEN_REFRESH_CLAIM_TTL_MS,
      "refreshClaimTtlMs",
    );
    const store = this.store;
    this.perFlow = typeof store.savePendingAuthorization === "function" &&
      typeof store.getPendingAuthorization === "function" &&
      typeof store.takePendingAuthorization === "function" &&
      typeof store.deletePendingAuthorization === "function";
    this.versioned = store.consistency === "compare-and-set";
    if (
      this.versioned &&
      (
        typeof store.getTokenRecord !== "function" ||
        typeof store.compareAndSetTokens !== "function" ||
        typeof store.claimTokenRefresh !== "function" ||
        typeof store.releaseTokenRefresh !== "function"
      )
    ) {
      throw new Error(
        "A compare-and-set McpFn OAuth session store must implement getTokenRecord, compareAndSetTokens, claimTokenRefresh and releaseTokenRefresh",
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
    await this.store.savePendingAuthorization!({
      state: value,
      createdAt: now,
      expiresAt: now + this.pendingTtlMs,
    });
    this.lastIssuedState = value;
    this.verifierHandedOut = false;
    return value;
  }

  /**
   * Wraps `fetch` so token requests the MCP SDK sends through it are
   * coordinated: concurrent refreshes of one refresh token on this instance
   * share one request, and on a compare-and-set store only the worker holding
   * the session's refresh claim presents the refresh token while the others
   * wait for and reuse its result. `@mcpfn/client` targets use it
   * automatically; pass it as `fetchFn` when calling the SDK's `auth()`.
   * Other requests pass through unchanged.
   */
  coordinateFetch(fetchFn?: FetchLike): FetchLike {
    const send: FetchLike = fetchFn ?? this.options.fetch ?? ((url, init) => fetch(url, init));
    return async (url, init) => {
      const grant = tokenGrantOf(init);
      if (!grant) return send(url, init);
      this.coordinated = true;
      if (grant.type === "authorization_code") {
        return responseOf(await this.exchangeCode(() => send(url, init)));
      }
      let flight = this.refreshFlights.get(grant.refreshToken);
      if (!flight) {
        flight = this.refreshOnce(grant.refreshToken, () => send(url, init))
          .finally(() => this.refreshFlights.delete(grant.refreshToken));
        this.refreshFlights.set(grant.refreshToken, flight);
      }
      return responseOf(await flight);
    };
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
    const record = this.versioned
      ? await this.store.getTokenRecord!()
      : { tokens: await this.store.getTokens(), version: undefined };
    const tokens = record.tokens;
    // Tokens saved before the MCP SDK recorded the authorization server's
    // issuer cannot prove where their refresh token belongs. Withhold it, so a
    // malicious MCP server naming another authorization server cannot receive
    // it; the client authorizes again when the access token expires.
    if (tokens?.refresh_token && typeof (tokens as { issuer?: unknown }).issuer !== "string") {
      const { refresh_token: _withheld, ...rest } = tokens;
      return rest;
    }
    if (tokens?.refresh_token) {
      remember(this.handedOut, tokens.refresh_token, {
        version: record.version,
        issuer: (tokens as { issuer?: unknown }).issuer,
      });
      this.lastHandedOutVersion = record.version;
    }
    return tokens;
  }

  async saveTokens(value: OAuthTokens): Promise<void> {
    const outcome = this.tokenOutcomes.get(value.access_token);
    let phase: "token-exchange" | "token-refresh" = outcome === undefined || outcome === "exchange"
      ? "token-exchange"
      : "token-refresh";
    try {
      if (outcome !== undefined && outcome !== "exchange") {
        // A coordinated refresh already stored these tokens, or deliberately
        // did not: they are already current, or the session changed meanwhile.
        await this.emit(phase, "started", undefined, { storage: this.store.security });
        await this.emit(phase, "succeeded", outcome === "stored" ? undefined : "MCPFN_OAUTH_REFRESH_SUPERSEDED", {
          tokenType: value.token_type,
          hasRefreshToken: Boolean(value.refresh_token),
          storage: this.store.security,
          ...(outcome === "stored" ? {} : { superseded: true }),
        });
        return;
      }
      const exchange = outcome === "exchange" || await this.exchangeInProgress();
      const previous = await this.store.getTokens();
      // Without `coordinateFetch()` a refresh cannot be told apart from the
      // request it answers: it is bound to the tokens last handed out, and is
      // never stored over newer tokens or after the tokens were removed.
      const conditional = !exchange && this.versioned && this.lastHandedOutVersion !== undefined;
      phase = !exchange && (previous || conditional) ? "token-refresh" : "token-exchange";
      await this.emit(phase, "started", undefined, { storage: this.store.security });
      if (conditional) {
        if (!await this.store.compareAndSetTokens!(value, this.lastHandedOutVersion)) {
          await this.emit(phase, "succeeded", "MCPFN_OAUTH_REFRESH_SUPERSEDED", {
            superseded: true,
            storage: this.store.security,
          });
          return;
        }
      } else {
        await this.store.setTokens(value);
      }
      if (exchange) await this.finishAuthorization();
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
    // The authorization request that follows names this verifier by its
    // challenge; redirectToAuthorization() binds it to that request's state.
    this.recentVerifiers.push(value);
    if (this.recentVerifiers.length > RECENT_VERIFIER_LIMIT) this.recentVerifiers.shift();
  }

  async codeVerifier(): Promise<string> {
    let value: string | undefined;
    if (!this.perFlow) {
      value = await this.store.getCodeVerifier();
    } else if (this.activeAuthorization) {
      value = this.activeAuthorization.codeVerifier;
    } else if (this.lastIssuedState) {
      // No callback was validated on this instance (the SDK's own finishAuth):
      // use the authorization this instance started, or the verifier it
      // prepared for it when no request was bound yet.
      const pending = await this.store.getPendingAuthorization!(this.lastIssuedState);
      if (pending && this.now() < pending.expiresAt) {
        value = pending.codeVerifier ?? this.recentVerifiers.at(-1);
      }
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
      // The store retires every pending authorization of the session.
      this.forgetAuthorization();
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

  /** A coordinated authorization-code exchange: its tokens are recognised when saved. */
  private async exchangeCode(send: () => Promise<Response>): Promise<TokenResponseSnapshot> {
    const snapshot = await snapshotOf(await send());
    const accessToken = accessTokenOf(snapshot);
    if (accessToken) remember(this.tokenOutcomes, accessToken, "exchange");
    // A failed exchange leaves no exchange in progress, so later saves and
    // invalidations are treated as refreshes again.
    else this.verifierHandedOut = false;
    return snapshot;
  }

  /**
   * Presents `refreshToken` at most once per session: while another refresh
   * holds the claim this one waits, and when the stored refresh token has
   * moved on it answers with the stored tokens instead of presenting it.
   */
  private async refreshOnce(
    refreshToken: string,
    send: () => Promise<Response>,
  ): Promise<TokenResponseSnapshot> {
    // Long enough for an abandoned claim to expire and be taken over.
    const deadline = Date.now() + 2 * this.refreshClaimTtlMs;
    let delay = REFRESH_WAIT_FIRST_DELAY_MS;
    for (;;) {
      const current = await this.readTokenRecord();
      if (!current.tokens) {
        // The session's tokens were removed (sign-out, or a rejected refresh
        // elsewhere): do not spend the refresh token.
        return oauthErrorSnapshot("invalid_grant", "The OAuth session no longer holds these tokens");
      }
      if (current.tokens.refresh_token !== refreshToken) {
        return this.answerWithStored(refreshToken, current.tokens) ?? snapshotOf(await send());
      }
      if (!this.versioned) return this.presentRefreshToken(refreshToken, current, send);
      const claim: McpFnTokenRefreshClaim = {
        holder: generateStateId("mcpfn_refresh"),
        tokenVersion: current.version!,
        expiresAt: this.now() + this.refreshClaimTtlMs,
      };
      if (await this.store.claimTokenRefresh!(claim, this.now())) {
        try {
          const confirmed = await this.readTokenRecord();
          if (confirmed.version === current.version) {
            return await this.presentRefreshToken(refreshToken, confirmed, send);
          }
        } finally {
          await this.store.releaseTokenRefresh!(claim.holder).catch(() => undefined);
        }
        continue;
      }
      if (Date.now() >= deadline) {
        return oauthErrorSnapshot(
          "temporarily_unavailable",
          "Another worker is still refreshing these OAuth tokens",
        );
      }
      await sleep(delay);
      delay = Math.min(delay * 2, REFRESH_WAIT_MAX_DELAY_MS);
    }
  }

  /** Sends the refresh and stores its tokens only over the version it started from. */
  private async presentRefreshToken(
    refreshToken: string,
    startedFrom: McpFnVersionedTokens,
    send: () => Promise<Response>,
  ): Promise<TokenResponseSnapshot> {
    const snapshot = await snapshotOf(await send());
    const accessToken = accessTokenOf(snapshot);
    if (accessToken) {
      const issuer = (startedFrom.tokens as { issuer?: unknown } | undefined)?.issuer;
      const next = {
        refresh_token: refreshToken,
        ...(JSON.parse(snapshot.body) as OAuthTokens),
        ...(typeof issuer === "string" ? { issuer } : {}),
      } as OAuthTokens;
      let stored = true;
      if (this.versioned) stored = await this.store.compareAndSetTokens!(next, startedFrom.version);
      else await this.store.setTokens(next);
      remember(this.tokenOutcomes, accessToken, stored ? "stored" : "superseded");
      return snapshot;
    }
    if (oauthErrorOf(snapshot) === "invalid_grant") {
      // Rotated by a worker that did not take the claim: use its tokens.
      const after = await this.readTokenRecord();
      if (after.tokens && after.tokens.refresh_token !== refreshToken) {
        const answer = this.answerWithStored(refreshToken, after.tokens);
        if (answer) return answer;
      }
      this.rejectedRefreshTokens.add(refreshToken);
      if (this.rejectedRefreshTokens.size > TOKEN_MEMORY_LIMIT) {
        this.rejectedRefreshTokens.delete(this.rejectedRefreshTokens.values().next().value!);
      }
    }
    return snapshot;
  }

  /**
   * Answers a refresh of an already-rotated refresh token with the stored
   * tokens, when they belong to the same authorization server.
   */
  private answerWithStored(
    presented: string,
    stored: OAuthTokens,
  ): TokenResponseSnapshot | undefined {
    const handedOut = this.handedOut.get(presented);
    const issuer = (stored as { issuer?: unknown }).issuer;
    if (!handedOut || typeof issuer !== "string" || issuer !== handedOut.issuer) return undefined;
    const { issuer: _issuer, ...response } = stored as OAuthTokens & { issuer?: string };
    remember(this.tokenOutcomes, stored.access_token, "current");
    return {
      status: 200,
      statusText: "OK",
      headers: [["content-type", "application/json"], ["cache-control", "no-store"]],
      body: JSON.stringify(response),
    };
  }

  private async readTokenRecord(): Promise<McpFnVersionedTokens> {
    if (this.versioned) return this.store.getTokenRecord!();
    return { tokens: await this.store.getTokens(), version: undefined };
  }

  private async exchangeInProgress(): Promise<boolean> {
    if (this.perFlow) return this.activeAuthorization !== undefined || this.verifierHandedOut;
    const [verifier, pendingState] = await Promise.all([
      this.store.getCodeVerifier(),
      this.store.getState(),
    ]);
    return Boolean(verifier) && !pendingState;
  }

  /**
   * The SDK calls this after the authorization server answers `invalid_grant`.
   * The stored tokens are removed only when they are the ones it rejected;
   * tokens another refresh stored meanwhile are kept, and the SDK's retry
   * uses them.
   */
  private async invalidateTokens(): Promise<void> {
    // During a code exchange the rejected grant is the authorization code.
    if (this.activeAuthorization || this.verifierHandedOut) return;
    const current = await this.store.getTokenRecord!();
    if (current.version === undefined || !current.tokens) return;
    const refreshToken = current.tokens.refresh_token;
    // A coordinated refresh records the refresh token it saw rejected. Without
    // one, the rejected tokens are the ones this provider last handed out.
    const rejected = this.coordinated
      ? refreshToken !== undefined && this.rejectedRefreshTokens.has(refreshToken)
      : this.lastHandedOutVersion === undefined || current.version === this.lastHandedOutVersion;
    if (rejected && await this.store.compareAndSetTokens!(undefined, current.version)) {
      if (refreshToken) this.rejectedRefreshTokens.delete(refreshToken);
      return;
    }
    await this.emit("token-refresh", "failed", "MCPFN_OAUTH_REFRESH_SUPERSEDED", {
      superseded: true,
      storage: this.store.security,
    });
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
    const pkce = Boolean(challenge) && authorizationUrl.searchParams.get("code_challenge_method") === "S256";
    const verifier = pkce
      ? this.recentVerifiers.find((candidate) => derivePkceS256Challenge(candidate) === challenge)
      : this.recentVerifiers.at(-1);
    if (pending.codeVerifier && (pending.codeVerifier === verifier || !pkce)) return;
    if (!verifier) {
      if (!pkce) return;
      throw Object.assign(
        new Error("No PKCE verifier matches this MCP authorization request"),
        { code: "MCPFN_PKCE_VERIFIER_MISSING" },
      );
    }
    // Only this request's own state record is written, with the verifier its
    // own challenge names, so concurrent authorizations cannot cross.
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
    const issued = this.lastIssuedState;
    this.forgetAuthorization();
    if (issued) await this.store.deletePendingAuthorization!(issued);
  }

  private forgetAuthorization(): void {
    this.activeAuthorization = undefined;
    this.verifierHandedOut = false;
    this.lastIssuedState = undefined;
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

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`McpFn OAuth ${name} must be a positive integer`);
  }
  return value;
}

function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
  for (const oldest of map.keys()) {
    if (map.size <= TOKEN_MEMORY_LIMIT) break;
    map.delete(oldest);
  }
}

type TokenGrant =
  | { type: "authorization_code" }
  | { type: "refresh_token"; refreshToken: string };

/** Recognises the token requests the MCP SDK sends (a form-encoded POST body). */
function tokenGrantOf(init: RequestInit | undefined): TokenGrant | undefined {
  if (!init || (init.method ?? "GET").toUpperCase() !== "POST") return undefined;
  if (!(init.body instanceof URLSearchParams)) return undefined;
  const grantType = init.body.get("grant_type");
  if (grantType === "authorization_code") return { type: "authorization_code" };
  const refreshToken = init.body.get("refresh_token");
  if (grantType === "refresh_token" && refreshToken) return { type: "refresh_token", refreshToken };
  return undefined;
}

async function snapshotOf(response: Response): Promise<TokenResponseSnapshot> {
  return {
    status: response.status,
    statusText: response.statusText,
    headers: [...response.headers],
    body: await response.text(),
  };
}

function responseOf(snapshot: TokenResponseSnapshot): Response {
  return new Response(snapshot.body, {
    status: snapshot.status,
    statusText: snapshot.statusText,
    headers: snapshot.headers,
  });
}

function parseBody(snapshot: TokenResponseSnapshot): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(snapshot.body) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function accessTokenOf(snapshot: TokenResponseSnapshot): string | undefined {
  if (snapshot.status < 200 || snapshot.status > 299) return undefined;
  const value = parseBody(snapshot)?.access_token;
  return typeof value === "string" && value ? value : undefined;
}

function oauthErrorOf(snapshot: TokenResponseSnapshot): string | undefined {
  if (snapshot.status >= 200 && snapshot.status <= 299) return undefined;
  const value = parseBody(snapshot)?.error;
  return typeof value === "string" ? value : undefined;
}

function oauthErrorSnapshot(error: string, description: string): TokenResponseSnapshot {
  return {
    status: 400,
    statusText: "Bad Request",
    headers: [["content-type", "application/json"], ["cache-control", "no-store"]],
    body: JSON.stringify({ error, error_description: description }),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
