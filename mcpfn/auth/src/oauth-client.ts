import type {
  AddClientAuthentication,
  OAuthClientProvider,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  OAuthTokensSchema,
  type OAuthClientInformationMixed,
  type OAuthClientMetadata,
  type OAuthTokens,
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
  type McpFnPendingAuthorizationBinding,
  type McpFnTokenRefreshClaim,
  type McpFnTokenWriteOptions,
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
   * How long one worker's claim on a token refresh lasts without renewal, in
   * milliseconds. The holder renews it while its token request is
   * outstanding and abandons the request if it can no longer renew it.
   * Defaults to 30 seconds.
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

/** A token endpoint response as the MCP SDK parses it: `issuer` is added only when stored. */
const TokenResponseSchema = OAuthTokensSchema.omit({ issuer: true });

const RECENT_VERIFIER_LIMIT = 8;
const TOKEN_MEMORY_LIMIT = 32;
const REFRESH_WAIT_FIRST_DELAY_MS = 10;
const REFRESH_WAIT_MAX_DELAY_MS = 250;
const TOKEN_WRITE_ATTEMPTS = 8;

/** How a token request sent through `coordinateFetch()` ended, for the save that follows it. */
type CoordinatedOutcome =
  /** An authorization-code exchange succeeded; its save stores the tokens. */
  | "exchange"
  /** A refresh stored these tokens. */
  | "stored"
  /** The request was answered with the tokens the session already holds. */
  | "current";

/** How the SDK's next `invalidateCredentials("tokens")` is to be read. */
type TokenRejection =
  | { kind: "exchange" }
  /** `version`: the token version whose refresh token was rejected, if any is to be removed. */
  | { kind: "refresh"; version: string | undefined };

interface TokenResponseSnapshot {
  status: number;
  statusText: string;
  headers: [string, string][];
  body: string;
}

interface CoordinatedResult {
  snapshot: TokenResponseSnapshot;
  outcome?: CoordinatedOutcome;
  rejection?: TokenRejection;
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
  /**
   * Set when `codeVerifier()` hands out a verifier: a code exchange is under
   * way until its tokens are saved or it fails.
   */
  private exchange?: { authorization?: McpFnPendingAuthorization };
  /** Refresh tokens `tokens()` handed out, with the stored version they were read at. */
  private readonly handedOut = new Map<string, HandedOutRefreshToken>();
  /**
   * Token versions whose refresh token `tokens()` handed out and that no
   * refresh outcome has settled yet, oldest first: the versions a refresh not
   * sent through `coordinateFetch()` can have started from.
   */
  private unsettled: string[] = [];
  private refreshTokenHandedOut = false;
  private readonly refreshFlights = new Map<string, Promise<CoordinatedResult>>();
  /** Outcomes of coordinated token requests, by the token response the SDK will save. */
  private readonly outcomes = new Map<string, { outcome: CoordinatedOutcome; remaining: number }>();
  /** Coordinated requests the authorization server rejected, latest last. */
  private readonly rejections: TokenRejection[] = [];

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
      typeof store.bindPendingAuthorization === "function" &&
      typeof store.takePendingAuthorization === "function" &&
      typeof store.deletePendingAuthorization === "function" &&
      typeof store.getPendingAuthorizationGeneration === "function";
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
    // A new authorization starts: an exchange this instance left unfinished is over.
    if (!this.activeAuthorization) this.exchange = undefined;
    return value;
  }

  /**
   * Wraps `fetch` so token requests the MCP SDK sends through it are
   * coordinated. Concurrent refreshes from one token version on this instance
   * share one request; on a compare-and-set store only the worker holding
   * the session's refresh claim presents the refresh token, renewing the
   * claim while its request is outstanding, and the others reuse the tokens
   * it stores. Each outcome is bound to the token version its request
   * started from. `@mcpfn/client` targets use it automatically; pass it as
   * `fetchFn` when calling the SDK's `auth()`, or as the transport's
   * `fetch`. Other requests pass through unchanged.
   */
  coordinateFetch(fetchFn?: FetchLike): FetchLike {
    const send: FetchLike = fetchFn ?? this.options.fetch ?? ((url, init) => fetch(url, init));
    return async (url, init) => {
      const grant = tokenGrantOf(init);
      if (!grant) return send(url, init);
      let result: CoordinatedResult;
      let presented: string | undefined;
      if (grant.type === "authorization_code") {
        result = await this.coordinatedExchange(() => send(url, init));
      } else {
        presented = grant.refreshToken;
        const handed = this.handedOut.get(grant.refreshToken);
        const key = handed?.version === undefined ? `token:${grant.refreshToken}` : `version:${handed.version}`;
        let flight = this.refreshFlights.get(key);
        if (!flight) {
          flight = this.coordinatedRefresh(
            grant.refreshToken,
            handed,
            (signal) => send(url, withSignal(init, signal)),
          ).finally(() => this.refreshFlights.delete(key));
          this.refreshFlights.set(key, flight);
        }
        result = await flight;
      }
      this.recordResult(result, presented);
      return responseOf(result.snapshot);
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
    const record = await this.readTokenRecord();
    const tokens = record.tokens;
    // Tokens saved before the MCP SDK recorded the authorization server's
    // issuer cannot prove where their refresh token belongs. Withhold it, so a
    // malicious MCP server naming another authorization server cannot receive
    // it; the client authorizes again when the access token expires.
    if (tokens?.refresh_token && typeof issuerOf(tokens) !== "string") {
      const { refresh_token: _withheld, ...rest } = tokens;
      return rest;
    }
    if (tokens?.refresh_token) this.recordHandOut(tokens.refresh_token, record.version, issuerOf(tokens));
    return tokens;
  }

  async saveTokens(value: OAuthTokens): Promise<void> {
    const outcome = this.takeOutcome(value);
    if (outcome === "stored" || outcome === "current") {
      // A coordinated refresh already stored these tokens, or answered with
      // the tokens the session holds: nothing is left to store.
      await this.emit("token-refresh", "started", undefined, { storage: this.store.security });
      await this.emit("token-refresh", "succeeded", outcome === "stored" ? undefined : "MCPFN_OAUTH_REFRESH_SUPERSEDED", {
        tokenType: value.token_type,
        hasRefreshToken: Boolean(value.refresh_token),
        storage: this.store.security,
        ...(outcome === "stored" ? {} : { superseded: true }),
      });
      return;
    }
    const refreshesHandedOut = value.refresh_token !== undefined && this.handedOut.has(value.refresh_token);
    if (outcome === "exchange" || (!refreshesHandedOut && await this.exchangeInProgress())) {
      await this.saveExchange(value);
      return;
    }
    await this.saveRefresh(value);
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
    let authorization: McpFnPendingAuthorization | undefined;
    if (!this.perFlow) {
      value = await this.store.getCodeVerifier();
    } else if (this.activeAuthorization) {
      authorization = this.activeAuthorization;
      if (!await this.isCurrentGeneration(authorization)) {
        // The session's pending authorizations were cleared after this
        // callback took its own: it does not exchange its code.
        this.abandonExchange();
        throw new McpFnOAuthStateError(
          "MCPFN_STATE_UNKNOWN",
          "MCP authorization was invalidated before its code was exchanged",
        );
      }
      value = authorization.codeVerifier;
    } else if (this.lastIssuedState) {
      // No callback was validated on this instance (the SDK's own finishAuth):
      // use the authorization this instance started, or the verifier it
      // prepared for it when no request was bound yet.
      const pending = await this.store.getPendingAuthorization!(this.lastIssuedState);
      if (pending && this.now() < pending.expiresAt) {
        authorization = pending;
        value = pending.codeVerifier ?? this.recentVerifiers.at(-1);
      }
    }
    if (!value) throw new Error("No PKCE verifier is available for this MCP authorization session");
    this.exchange = { authorization };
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
    const pending = value
      ? await this.store.takePendingAuthorization!(value) ?? await this.takeLegacyAuthorization(value)
      : undefined;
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
    if (!await this.isCurrentGeneration(pending!)) {
      // Taken while the session's pending authorizations were being cleared.
      await this.rejectState(new McpFnOAuthStateError(
        "MCPFN_STATE_UNKNOWN",
        "MCP authorization callback state belongs to an invalidated authorization",
      ));
    }
    if (this.lastIssuedState === value) this.lastIssuedState = undefined;
    this.activeAuthorization = pending;
    this.exchange = undefined;
    await this.emit("authorization-callback", "succeeded");
  }

  async invalidateCredentials(scope: McpFnOAuthCredentialScope): Promise<void> {
    if (scope === "tokens") return this.invalidateTokens();
    if (scope === "all") {
      this.unsettled = [];
      this.rejections.length = 0;
    }
    if (scope === "all" || scope === "verifier" || scope === "state") {
      // The store retires every pending authorization of the session.
      this.forgetAuthorization();
    }
    return this.store.clear(scope);
  }

  /**
   * Abandons the authorization this instance's callback took for `state`
   * (any, when omitted). Another callback's authorization is left alone.
   */
  async invalidatePendingAuthorization(state?: string): Promise<void> {
    if (!this.perFlow) {
      this.exchange = undefined;
      await Promise.all([
        this.store.clear("verifier"),
        this.store.clear("state"),
      ]);
      return;
    }
    if (state !== undefined && this.activeAuthorization?.state !== state) return;
    // Only that authorization is abandoned; other pending authorizations of
    // the session stay valid.
    this.abandonExchange();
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

  /** A coordinated authorization-code exchange: its outcome is recognised when saved. */
  private async coordinatedExchange(send: () => Promise<Response>): Promise<CoordinatedResult> {
    let snapshot: TokenResponseSnapshot;
    try {
      snapshot = await snapshotOf(await send());
    } catch (error) {
      this.abandonExchange();
      throw error;
    }
    if (parseTokenResponse(snapshot)) return { snapshot, outcome: "exchange" };
    // A failed exchange leaves no exchange in progress: later saves and
    // invalidations are read as refreshes again.
    this.abandonExchange();
    return oauthErrorOf(snapshot) === "invalid_grant"
      ? { snapshot, rejection: { kind: "exchange" } }
      : { snapshot };
  }

  /**
   * Presents `refreshToken` at most once per token version across the
   * session: while another refresh holds the claim this one waits, and once
   * the version it was handed out at has moved on it answers with the stored
   * tokens instead of presenting it.
   */
  private async coordinatedRefresh(
    refreshToken: string,
    handed: HandedOutRefreshToken | undefined,
    send: (signal?: AbortSignal) => Promise<Response>,
  ): Promise<CoordinatedResult> {
    // Without compare-and-set only this instance's refreshes are shared; the
    // SDK saves the response last-writer-wins.
    if (!this.versioned) return { snapshot: await snapshotOf(await send()) };
    let base = handed;
    if (base?.version === undefined) {
      const current = await this.store.getTokenRecord!();
      if (current.tokens?.refresh_token !== refreshToken) {
        return notHeldResult("The OAuth session no longer holds this refresh token");
      }
      base = { version: current.version, issuer: issuerOf(current.tokens) };
    }
    const version = base.version!;
    const deadline = this.now() + 2 * this.refreshClaimTtlMs;
    let delay = REFRESH_WAIT_FIRST_DELAY_MS;
    for (;;) {
      const current = await this.store.getTokenRecord!();
      if (current.version !== version) return this.answerWithCurrent(base, current);
      const claim: McpFnTokenRefreshClaim = {
        holder: generateStateId("mcpfn_refresh"),
        tokenVersion: version,
        expiresAt: this.now() + this.refreshClaimTtlMs,
      };
      if (await this.store.claimTokenRefresh!(claim, this.now())) {
        const result = await this.refreshUnderClaim(refreshToken, base, claim, send);
        if (result) return result;
        continue;
      }
      if (this.now() >= deadline) {
        return {
          snapshot: oauthErrorSnapshot(
            "temporarily_unavailable",
            "Another worker is still refreshing these OAuth tokens",
          ),
        };
      }
      await sleep(delay);
      delay = Math.min(delay * 2, REFRESH_WAIT_MAX_DELAY_MS);
    }
  }

  /**
   * Sends the refresh while holding the claim, and binds its outcome to the
   * version it started from. Resolves `undefined` when the session moved on
   * before the claim landed.
   */
  private async refreshUnderClaim(
    refreshToken: string,
    base: HandedOutRefreshToken,
    claim: McpFnTokenRefreshClaim,
    send: (signal?: AbortSignal) => Promise<Response>,
  ): Promise<CoordinatedResult | undefined> {
    const version = base.version!;
    const lease = this.holdClaim(claim);
    try {
      const confirmed = await this.store.getTokenRecord!();
      if (confirmed.version !== version) return undefined;
      let snapshot: TokenResponseSnapshot;
      try {
        snapshot = await snapshotOf(await send(lease.signal));
      } catch (error) {
        if (!lease.lost) throw error;
        // The claim could no longer be renewed: another worker may take it
        // over, so this request was abandoned.
        return {
          snapshot: oauthErrorSnapshot(
            "temporarily_unavailable",
            "The OAuth token refresh was abandoned when its claim could not be renewed",
          ),
        };
      }
      const parsed = parseTokenResponse(snapshot);
      if (parsed) {
        const next = {
          refresh_token: refreshToken,
          ...parsed,
          ...(typeof base.issuer === "string" ? { issuer: base.issuer } : {}),
        } as OAuthTokens;
        if (await this.storeRefresh(next, version)) {
          this.settleThrough(version);
          return { snapshot, outcome: "stored" };
        }
        // The session changed while the request was outstanding (sign-out or
        // a new authorization): its tokens win over this response.
        return this.answerWithCurrent(base, await this.store.getTokenRecord!());
      }
      if (oauthErrorOf(snapshot) === "invalid_grant") {
        const after = await this.store.getTokenRecord!();
        if (after.version !== version && after.tokens) return this.answerWithCurrent(base, after);
        return { snapshot, rejection: { kind: "refresh", version } };
      }
      // Any other answer, including a malformed success, leaves the stored
      // tokens unchanged; the SDK reports it.
      return { snapshot };
    } finally {
      await lease.release();
    }
  }

  /**
   * Keeps `claim` while a token request is outstanding: renews it every
   * quarter of its lifetime, and aborts the request before the claim could
   * expire without a renewal, or once another holder has it.
   */
  private holdClaim(claim: McpFnTokenRefreshClaim) {
    const controller = new AbortController();
    const ttl = this.refreshClaimTtlMs;
    const period = Math.max(1, Math.floor(ttl / 4));
    let heldUntil = claim.expiresAt;
    let lost = false;
    let renewal: Promise<void> | undefined;
    const abandon = () => {
      lost = true;
      controller.abort(new Error("McpFn OAuth refresh claim could not be renewed"));
    };
    const timer = setInterval(() => {
      if (lost) return;
      if (this.now() >= heldUntil - period) {
        abandon();
        return;
      }
      if (renewal) return;
      const renewed = { ...claim, expiresAt: this.now() + ttl };
      renewal = this.store.claimTokenRefresh!(renewed, this.now()).then(
        (held) => {
          if (held) heldUntil = renewed.expiresAt;
          else abandon();
        },
        () => undefined,
      ).finally(() => { renewal = undefined; });
    }, period);
    (timer as { unref?: () => void }).unref?.();
    return {
      signal: controller.signal,
      get lost() { return lost; },
      release: async () => {
        clearInterval(timer);
        await renewal;
        await this.store.releaseTokenRefresh!(claim.holder).catch(() => undefined);
      },
    };
  }

  /**
   * Stores a refresh response over the version it started from, or over the
   * removal that the rejection of that same version caused elsewhere: the
   * authorization server accepted this refresh, so its tokens are current.
   */
  private async storeRefresh(next: OAuthTokens, version: string): Promise<boolean> {
    if (await this.store.compareAndSetTokens!(next, version)) return true;
    const current = await this.store.getTokenRecord!();
    return !current.tokens &&
      current.rejectedVersion === version &&
      current.version !== undefined &&
      this.store.compareAndSetTokens!(next, current.version);
  }

  /**
   * Answers a refresh whose token version has moved on with the stored
   * tokens when they come from the same authorization server; otherwise the
   * session no longer holds tokens this refresh can stand for.
   */
  private answerWithCurrent(base: HandedOutRefreshToken, current: McpFnVersionedTokens): CoordinatedResult {
    const issuer = current.tokens ? issuerOf(current.tokens) : undefined;
    if (!current.tokens || typeof issuer !== "string" || issuer !== base.issuer) {
      return notHeldResult("The OAuth session no longer holds the tokens this refresh started from");
    }
    if (current.tokens.refresh_token) {
      this.recordHandOut(current.tokens.refresh_token, current.version, issuer);
    }
    const { issuer: _issuer, ...response } = current.tokens as OAuthTokens & { issuer?: string };
    return {
      snapshot: {
        status: 200,
        statusText: "OK",
        headers: [["content-type", "application/json"], ["cache-control", "no-store"]],
        body: JSON.stringify(response),
      },
      outcome: "current",
    };
  }

  private recordResult(result: CoordinatedResult, presented: string | undefined): void {
    if (result.rejection) {
      this.rejections.push(result.rejection);
      if (this.rejections.length > TOKEN_MEMORY_LIMIT) this.rejections.shift();
    }
    if (!result.outcome) return;
    const parsed = parseTokenResponse(result.snapshot);
    if (!parsed) return;
    // The SDK keeps the presented refresh token when a refresh response has none.
    const key = tokenResponseKey(presented === undefined ? parsed : { refresh_token: presented, ...parsed });
    const recorded = this.outcomes.get(key);
    remember(this.outcomes, key, {
      outcome: result.outcome,
      remaining: (recorded?.outcome === result.outcome ? recorded.remaining : 0) + 1,
    });
  }

  private takeOutcome(value: OAuthTokens): CoordinatedOutcome | undefined {
    const { issuer: _issuer, ...response } = value as OAuthTokens & { issuer?: unknown };
    const key = tokenResponseKey(response);
    const recorded = this.outcomes.get(key);
    if (!recorded) return undefined;
    if (recorded.remaining <= 1) this.outcomes.delete(key);
    else recorded.remaining -= 1;
    return recorded.outcome;
  }

  private recordHandOut(refreshToken: string, version: string | undefined, issuer: unknown): void {
    remember(this.handedOut, refreshToken, { version, issuer });
    this.refreshTokenHandedOut = true;
    if (!this.versioned || version === undefined || this.unsettled.includes(version)) return;
    this.unsettled.push(version);
    // Keep the oldest: dropping it could let a late response pass as current.
    if (this.unsettled.length > TOKEN_MEMORY_LIMIT) this.unsettled.splice(1, 1);
  }

  /** A refresh from `version` has its outcome: it and older hand-outs are settled. */
  private settleThrough(version: string): void {
    const index = this.unsettled.indexOf(version);
    if (index >= 0) this.unsettled.splice(0, index + 1);
  }

  /** Stores the tokens of a code exchange, unless its authorization was invalidated meanwhile. */
  private async saveExchange(value: OAuthTokens): Promise<void> {
    await this.emit("token-exchange", "started", undefined, { storage: this.store.security });
    try {
      await this.writeTokensWhile(value, () => this.assertExchangeCurrent());
      await this.finishAuthorization();
      await this.emit("token-exchange", "succeeded", undefined, {
        tokenType: value.token_type,
        hasRefreshToken: Boolean(value.refresh_token),
        storage: this.store.security,
      });
    } catch (error) {
      await this.emit("token-exchange", "failed", readCode(error) ?? "MCPFN_OAUTH_STORAGE_FAILED", {
        message: error instanceof Error ? error.message : String(error),
        storage: this.store.security,
      });
      throw error;
    }
  }

  /**
   * Stores a refresh response the SDK received without `coordinateFetch()`.
   * On a compare-and-set store it is bound to the version its request
   * started from: the version its unrotated refresh token was handed out at,
   * or the only unsettled version handed out. When several versions could
   * be its start (the session moved on while it was outstanding), or the
   * session moved on, it is not stored.
   */
  private async saveRefresh(value: OAuthTokens): Promise<void> {
    if (!this.versioned || !this.refreshTokenHandedOut) {
      // Last-writer-wins, or tokens this provider never handed out for a
      // refresh (saved directly by the application).
      await this.saveDirectly(value);
      return;
    }
    await this.emit("token-refresh", "started", undefined, { storage: this.store.security });
    try {
      const handed = value.refresh_token ? this.handedOut.get(value.refresh_token) : undefined;
      const base = handed?.version ?? (this.unsettled.length === 1 ? this.unsettled[0] : undefined);
      const stored = base !== undefined && await this.storeRefresh(value, base);
      if (base !== undefined) this.settleThrough(base);
      // Of several candidates, the oldest is the likeliest to be over.
      else this.unsettled.shift();
      if (stored) {
        await this.emitRefreshStored(value);
        return;
      }
      const current = await this.store.getTokenRecord!();
      if (!current.tokens) {
        // The session was signed out or its tokens were rejected meanwhile:
        // the SDK must not report these tokens as authorized.
        throw Object.assign(
          new Error("The OAuth session no longer holds tokens; this refresh response was not stored"),
          { code: "MCPFN_OAUTH_REFRESH_SUPERSEDED" },
        );
      }
      await this.emit("token-refresh", "succeeded", base === undefined
        ? "MCPFN_OAUTH_REFRESH_UNATTRIBUTED"
        : "MCPFN_OAUTH_REFRESH_SUPERSEDED", {
        superseded: true,
        storage: this.store.security,
      });
    } catch (error) {
      await this.emit("token-refresh", "failed", readCode(error) ?? "MCPFN_OAUTH_STORAGE_FAILED", {
        message: error instanceof Error ? error.message : String(error),
        storage: this.store.security,
      });
      throw error;
    }
  }

  private async saveDirectly(value: OAuthTokens): Promise<void> {
    let phase: "token-exchange" | "token-refresh" = "token-exchange";
    try {
      if (await this.store.getTokens()) phase = "token-refresh";
      await this.emit(phase, "started", undefined, { storage: this.store.security });
      await this.store.setTokens(value);
      this.unsettled = [];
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

  private async emitRefreshStored(value: OAuthTokens): Promise<void> {
    await this.emit("token-refresh", "succeeded", undefined, {
      tokenType: value.token_type,
      hasRefreshToken: Boolean(value.refresh_token),
      storage: this.store.security,
    });
  }

  /**
   * Writes tokens over whatever is stored, checking `precondition` against
   * each version it replaces.
   */
  private async writeTokensWhile(
    tokens: OAuthTokens,
    precondition: () => Promise<void>,
  ): Promise<void> {
    if (!this.versioned) {
      await precondition();
      await this.store.setTokens(tokens);
      this.unsettled = [];
      return;
    }
    for (let attempt = 0; attempt < TOKEN_WRITE_ATTEMPTS; attempt += 1) {
      // The version is read before the precondition, so a clear('all') that
      // passes the precondition still changes the version and fails the write.
      const current = await this.store.getTokenRecord!();
      await precondition();
      if (await this.store.compareAndSetTokens!(tokens, current.version)) {
        this.unsettled = [];
        return;
      }
    }
    throw Object.assign(
      new Error("McpFn OAuth tokens kept changing while they were being stored"),
      { code: "MCPFN_OAUTH_STORAGE_CONFLICT" },
    );
  }

  private async assertExchangeCurrent(): Promise<void> {
    const authorization = this.exchange?.authorization ?? this.activeAuthorization;
    if (!this.perFlow || !authorization) return;
    if (await this.isCurrentGeneration(authorization)) return;
    this.abandonExchange();
    throw new McpFnOAuthStateError(
      "MCPFN_STATE_UNKNOWN",
      "MCP authorization was invalidated before its tokens were stored",
    );
  }

  private async isCurrentGeneration(authorization: McpFnPendingAuthorization): Promise<boolean> {
    if (authorization.generation === undefined) return true;
    return authorization.generation === await this.store.getPendingAuthorizationGeneration!();
  }

  private async takeLegacyAuthorization(state: string): Promise<McpFnPendingAuthorization | undefined> {
    // An authorization started before per-flow records, completed once after an upgrade.
    const legacy = await this.store.takeLegacyPendingAuthorization?.(state);
    if (!legacy) return undefined;
    const now = this.now();
    return {
      state,
      codeVerifier: legacy.codeVerifier,
      createdAt: now,
      expiresAt: now + this.pendingTtlMs,
      generation: await this.store.getPendingAuthorizationGeneration!(),
    };
  }

  /** A code exchange this instance started (or a callback it validated) has not finished. */
  private async exchangeInProgress(): Promise<boolean> {
    if (this.exchange || this.activeAuthorization) return true;
    if (this.perFlow) return false;
    // The single-slot store: a verifier whose state a callback already consumed.
    const [verifier, pendingState] = await Promise.all([
      this.store.getCodeVerifier(),
      this.store.getState(),
    ]);
    return Boolean(verifier) && !pendingState;
  }

  private async readTokenRecord(): Promise<McpFnVersionedTokens> {
    if (this.versioned) return this.store.getTokenRecord!();
    return { tokens: await this.store.getTokens(), version: undefined };
  }

  /**
   * The SDK calls this after the authorization server answers
   * `invalid_grant`. The stored tokens are removed only when they are the
   * ones whose refresh was rejected; tokens another refresh stored meanwhile
   * are kept, and the SDK's retry uses them. Called directly, it removes the
   * tokens this provider handed out, or the stored tokens when it handed out
   * none since its last write.
   */
  private async invalidateTokens(): Promise<void> {
    // The SDK invalidates right after the rejected request: the latest
    // rejection is the one it reports.
    const rejection = this.rejections.pop();
    if (rejection?.kind === "exchange" || (!rejection && await this.exchangeInProgress())) {
      // The rejected grant was an authorization code, not the stored tokens.
      this.abandonExchange();
      return;
    }
    if (!this.versioned) {
      this.unsettled = [];
      return this.store.clear("tokens");
    }
    if (!rejection && this.unsettled.length === 0) {
      // No refresh token is outstanding: a plain removal of the stored tokens.
      for (let attempt = 0; attempt < TOKEN_WRITE_ATTEMPTS; attempt += 1) {
        const current = await this.store.getTokenRecord!();
        if (!current.tokens) return;
        if (await this.store.compareAndSetTokens!(undefined, current.version)) return;
      }
      return;
    }
    // A coordinated rejection names its version. Otherwise the rejected
    // tokens are the only unsettled version handed out; with several, which
    // one was rejected cannot be told and nothing is removed.
    let target: string | undefined;
    if (rejection) target = rejection.version;
    else if (this.unsettled.length === 1) target = this.unsettled[0];
    if (target !== undefined) this.settleThrough(target);
    else if (!rejection) this.unsettled.shift();
    const current = await this.store.getTokenRecord!();
    if (!current.tokens) return;
    if (
      target !== undefined &&
      current.version === target &&
      await this.store.compareAndSetTokens!(undefined, target, { rejectedVersion: target })
    ) {
      return;
    }
    await this.emit("token-refresh", "failed", "MCPFN_OAUTH_REFRESH_SUPERSEDED", {
      superseded: true,
      storage: this.store.security,
    });
  }

  /** Binds the PKCE verifier whose challenge this request carries to its state, once. */
  private async bindRequestedAuthorization(authorizationUrl: URL): Promise<void> {
    const state = authorizationUrl.searchParams.get("state");
    if (!this.perFlow || !state) return;
    const pending = await this.store.getPendingAuthorization!(state);
    if (!pending) throw unknownRequestState();
    const challenge = authorizationUrl.searchParams.get("code_challenge");
    const pkce = Boolean(challenge) && authorizationUrl.searchParams.get("code_challenge_method") === "S256";
    const verifier = pkce
      ? this.recentVerifiers.find((candidate) => derivePkceS256Challenge(candidate) === challenge)
      : this.recentVerifiers.at(-1);
    if (!verifier) {
      if (!pkce) return;
      throw Object.assign(
        new Error("No PKCE verifier matches this MCP authorization request"),
        { code: "MCPFN_PKCE_VERIFIER_MISSING" },
      );
    }
    const binding = await this.store.bindPendingAuthorization!(state, verifier);
    if (binding === "missing") throw unknownRequestState();
    if (binding === "conflict" && pkce) {
      throw Object.assign(
        new Error("This MCP authorization is already bound to another PKCE challenge"),
        { code: "MCPFN_PKCE_VERIFIER_CONFLICT" },
      );
    }
  }

  private async finishAuthorization(): Promise<void> {
    const authorization = this.exchange?.authorization;
    this.exchange = undefined;
    if (!this.perFlow) {
      await this.store.clear("verifier");
      return;
    }
    if (this.activeAuthorization) {
      // The callback already took its pending authorization from the store.
      this.activeAuthorization = undefined;
      return;
    }
    if (authorization && this.lastIssuedState === authorization.state) this.lastIssuedState = undefined;
    if (authorization) await this.store.deletePendingAuthorization!(authorization.state);
  }

  private abandonExchange(): void {
    this.activeAuthorization = undefined;
    this.exchange = undefined;
  }

  private forgetAuthorization(): void {
    this.abandonExchange();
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

/** A successful token response the MCP SDK would accept, parsed as it parses it. */
function parseTokenResponse(snapshot: TokenResponseSnapshot): OAuthTokens | undefined {
  if (snapshot.status < 200 || snapshot.status > 299) return undefined;
  const parsed = TokenResponseSchema.safeParse(parseBody(snapshot));
  return parsed.success ? parsed.data as OAuthTokens : undefined;
}

/** Identifies one token response: the same fields and values give the same key. */
function tokenResponseKey(tokens: Record<string, unknown>): string {
  return JSON.stringify(
    Object.keys(tokens)
      .filter((name) => tokens[name] !== undefined)
      .sort()
      .map((name) => [name, tokens[name]]),
  );
}

function issuerOf(tokens: OAuthTokens): unknown {
  return (tokens as { issuer?: unknown }).issuer;
}

/** Nothing is stored for this refresh, and the SDK's invalidation that follows removes nothing. */
function notHeldResult(description: string): CoordinatedResult {
  return {
    snapshot: oauthErrorSnapshot("invalid_grant", description),
    rejection: { kind: "refresh", version: undefined },
  };
}

function unknownRequestState(): McpFnOAuthStateError {
  return new McpFnOAuthStateError(
    "MCPFN_STATE_UNKNOWN",
    "MCP authorization request state does not match a pending authorization",
  );
}

/** `init` with `signal` added; either signal aborts the request. */
function withSignal(init: RequestInit | undefined, signal: AbortSignal | undefined): RequestInit | undefined {
  if (!signal) return init;
  const outer = init?.signal;
  if (!outer) return { ...init, signal };
  const controller = new AbortController();
  const forward = (source: AbortSignal) => {
    if (!controller.signal.aborted) controller.abort(source.reason);
  };
  for (const source of [outer, signal]) {
    if (source.aborted) forward(source);
    else source.addEventListener("abort", () => forward(source), { once: true });
  }
  return { ...init, signal: controller.signal };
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
