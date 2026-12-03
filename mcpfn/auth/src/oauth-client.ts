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
import { sha256Base64Url } from "./sha256.js";

export {
  MemoryMcpFnOAuthSessionStore,
  createEncryptedMcpFnOAuthSessionStore,
  type McpFnEncryptedSessionRecord,
  type McpFnEncryptedSessionRecordPutOptions,
  type McpFnEncryptedSessionRecordStore,
  type MemoryMcpFnOAuthSessionStoreOptions,
  type McpFnOAuthCredentialScope,
  type McpFnOAuthSessionStore,
  type McpFnPendingAuthorization,
  type McpFnPendingAuthorizationBinding,
  type McpFnTokenRefreshClaim,
  type McpFnTokenWriteOptions,
  type McpFnVersionedTokens,
  MCPFN_DISPATCHED_REFRESH_CLAIM_RETENTION_MS,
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
   * outstanding; a sent request is never abandoned, and its response is
   * applied against the token version it started from. The claim records
   * that its request was sent: once such a claim expires unanswered, no
   * other worker presents that refresh token; one that finds it waits one
   * more claim lifetime for the holder's rotation, then reports
   * `MCPFN_OAUTH_REAUTHORIZATION_REQUIRED`. Defaults to 30 seconds.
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
/**
 * Registrations an instance remembers for the authorization requests that
 * name them: twice the bound on a session's live pending authorizations.
 */
const REGISTRATION_MEMORY_LIMIT = 128;
const TOKEN_MEMORY_LIMIT = 32;
const REFRESH_WAIT_FIRST_DELAY_MS = 10;
const REFRESH_WAIT_MAX_DELAY_MS = 250;
const TOKEN_WRITE_ATTEMPTS = 8;
/** The redirects the SDK's `fetchWithinOrigin()` follows for one request. */
const SDK_MAX_REDIRECTS = 5;
/** The global `fetch`, as one function, so requests sent through it are the same request. */
const globalFetch: FetchLike = (url, init) => fetch(url, init);

/** How a token request sent through `coordinateFetch()` ended, for the save that follows it. */
type CoordinatedOutcome =
  /** An authorization-code exchange succeeded; its save stores the tokens. */
  | "exchange"
  /** A refresh stored these tokens. */
  | "stored"
  /** The request was answered with the tokens the session already holds. */
  | "current";

/**
 * One code exchange: the authorization whose verifier it uses and the local
 * clear epoch it started in. It is carried with the attempt, so a clear or
 * another callback on this instance cannot turn its save into another one.
 */
interface ExchangeContext {
  authorization?: McpFnPendingAuthorization;
  epoch: number;
  /** The callback already took the authorization from the store. */
  taken: boolean;
  /** Its token request went through `coordinateFetch()`, which recognises its response. */
  coordinated?: boolean;
}

/** How the SDK's next `invalidateCredentials("tokens")` is to be read. */
type TokenRejection =
  | { kind: "exchange"; context?: ExchangeContext }
  /** `version`: the token version whose refresh token was rejected, if any is to be removed. */
  | { kind: "refresh"; version: string | undefined };

interface TokenResponseSnapshot {
  status: number;
  statusText: string;
  headers: [string, string][];
  body: string;
  /** The fetch itself followed a redirect to get this answer. */
  redirected?: boolean;
}

interface CoordinatedResult {
  snapshot: TokenResponseSnapshot;
  /** A redirect the SDK sends the refresh on along, under its kept claim. */
  redirect?: RedirectedRefresh;
  outcome?: CoordinatedOutcome;
  /** With an `"exchange"` outcome: the exchange its save completes. */
  exchange?: ExchangeContext;
  rejection?: TokenRejection;
}

interface RecordedOutcome {
  outcome: CoordinatedOutcome;
  remaining: number;
  exchange?: ExchangeContext;
}

/**
 * The outcomes recorded for one token response, one count per kind in
 * recording order: concurrent responses carrying the same tokens (a refresh
 * that stored them and one answered with them as the current tokens) each
 * keep their save.
 */
type RecordedOutcomes = RecordedOutcome[];

interface UnsavedFlight {
  key: string;
  flight: Promise<CoordinatedResult>;
  timer: ReturnType<typeof setTimeout>;
}

interface HandedOutRefreshToken {
  version: string | undefined;
  issuer: unknown;
}

/**
 * A dispatched refresh answered with a 307 or 308, which the SDK's
 * `fetchWithinOrigin()` sends on, within its origin, with the same request
 * body in a new request. Each request that received it may be sent on once
 * (see `RedirectBinding`), under the same kept claim and within the SDK's
 * redirect budget; any other request for the grant meets the dispatched claim.
 */
interface RedirectedRefresh {
  /** The URL whose request received it: a request is sent on only within its origin. */
  from: URL;
  refreshToken: string;
  /** The redirects followed once this one is. */
  followed: number;
  base: HandedOutRefreshToken;
  /** The kept claim, as last held. */
  claim: McpFnTokenRefreshClaim;
  /**
   * The request sent on, once one started: only the same request, to the
   * same URL through the same fetch, joins it, and only until it settles.
   */
  hop?: {
    flight: Promise<CoordinatedResult>;
    send: FetchLike;
    url: string;
    request: RedirectRequest;
    restore: Array<() => void>;
  };
  /** No further requests can join this hop. */
  settled?: boolean;
}

/**
 * The continuation of one request that received a redirect, consumed once.
 * Only a new request (the SDK spreads its init for every hop) carrying its
 * body to `expected`, the redirect resolved against the URL that received
 * it, is sent on; a caller re-sending an init that received one is not.
 */
interface RedirectBinding {
  expected: string;
  form: string;
  send: FetchLike;
  redirect: RedirectedRefresh;
}

interface RedirectedForm {
  version: string | undefined;
  bindings: RedirectBinding[];
}

type RedirectRequest = Omit<RequestInit, "signal" | "body" | "headers"> & {
  body: string;
  headers: [string, string][];
};

/**
 * Who still waits for one refresh flight. Its request is sent with `signal`,
 * which the flight owns: a caller's abort ends only that caller's wait.
 * Before the request leaves, the flight stops once every caller has left;
 * after, it is read and committed whoever stopped waiting, and is aborted
 * only one claim lifetime after the last caller left, so a request that
 * never answers cannot hold the claim forever.
 */
interface RefreshFlightControl {
  controller: AbortController;
  waiting: number;
  sent: boolean;
  timer?: ReturnType<typeof setTimeout>;
  /** Ends the flight's pre-dispatch life: later callers start a new flight. */
  stop(): void;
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
  /**
   * Registrations this instance read or saved, by `client_id`, latest last.
   * The authorization request naming one binds it to its pending
   * authorization, so the callback exchanges the code under the client the
   * request named, however the session's registration changed meanwhile.
   */
  private readonly registrations = new Map<string, OAuthClientInformationMixed>();
  /** Verifiers saved by this instance; each request binds the one its challenge names. */
  private readonly recentVerifiers: string[] = [];
  /** The authorization whose callback this instance validated and has not exchanged yet. */
  private activeAuthorization?: ExchangeContext;
  /**
   * Set when `codeVerifier()` hands out a verifier: a code exchange is under
   * way until its tokens are saved or it fails.
   */
  private exchange?: ExchangeContext;
  /**
   * Counts `invalidateCredentials("all" | "state" | "verifier")` calls on this
   * instance. An exchange started in an earlier epoch never stores tokens.
   */
  private clearEpoch = 0;
  /** Refresh tokens `tokens()` handed out, with the stored version they were last read at. */
  private readonly handedOut = new Map<string, HandedOutRefreshToken>();
  private readonly refreshFlights = new Map<string, Promise<CoordinatedResult>>();
  private readonly flightControls = new WeakMap<Promise<CoordinatedResult>, RefreshFlightControl>();
  /** A redirected form stays marked even after it has no usable continuations. */
  private readonly redirectedRequests = new WeakMap<URLSearchParams, RedirectedForm | null>();
  /** Refresh request inits that received a redirect: a request re-sending one is never sent on. */
  private readonly redirectedInits = new WeakSet<RequestInit>();
  /**
   * Continuations by refresh token, until their redirect settles. Until
   * then, a refresh of that token to a target that carries no continuation
   * (a follow whose form was rebuilt, or a new refresh sent there) cannot be
   * told from that redirect's follow, so it is refused unsent.
   */
  private readonly pendingFollows = new Map<string, Set<RedirectBinding>>();
  /**
   * On a store without compare-and-set: refresh flights whose rotation was
   * answered but not yet saved, by the token response the SDK will save.
   * Each stays in `refreshFlights` until that save, so a later refresh of
   * the same refresh token on this provider joins it instead of presenting
   * the rotated refresh token again.
   */
  private readonly unsavedFlights = new Map<string, UnsavedFlight>();
  /**
   * The exchange each verifier `codeVerifier()` handed out belongs to. A
   * coordinated token request names its exchange by its `code_verifier`, so
   * a later `state()`, callback or clear on this instance cannot replace it.
   */
  private readonly verifierExchanges = new Map<string, ExchangeContext>();
  /** Outcomes of coordinated token requests, by the token response the SDK will save. */
  private readonly outcomes = new Map<string, RecordedOutcomes>();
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
    // A store the provider created for itself has no other writer: its own
    // refreshes stay last-writer-wins, as before 0.2.0, with or without
    // coordinateFetch().
    this.versioned = options.store !== undefined && store.consistency === "compare-and-set";
    if (
      store.consistency === "compare-and-set" &&
      (
        typeof store.getTokenRecord !== "function" ||
        typeof store.compareAndSetTokens !== "function" ||
        typeof store.claimTokenRefresh !== "function" ||
        typeof store.renewTokenRefresh !== "function" ||
        typeof store.releaseTokenRefresh !== "function"
      )
    ) {
      throw new Error(
        "A compare-and-set McpFn OAuth session store must implement getTokenRecord, compareAndSetTokens, claimTokenRefresh, renewTokenRefresh and releaseTokenRefresh",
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
   * share one request (without compare-and-set, until its rotation is
   * saved); on a compare-and-set store only the worker holding
   * the session's refresh claim presents the refresh token, renewing the
   * claim while its request is outstanding, and the others reuse the tokens
   * it stores. Each outcome is bound to the token version its request
   * started from, and each code exchange to the authorization it completes.
   * The compare-and-set guarantees for refreshes hold only for requests sent
   * through it. `@mcpfn/client` targets use it automatically; pass it as
   * `fetchFn` when calling the SDK's `auth()`, or as the transport's
   * `fetch`. Other requests pass through unchanged.
   */
  coordinateFetch(fetchFn?: FetchLike): FetchLike {
    const send: FetchLike = fetchFn ?? this.options.fetch ?? globalFetch;
    return async (url, init) => {
      const grant = tokenGrantOf(init);
      const body = init?.body;
      const redirected = body instanceof URLSearchParams ? this.redirectedRequests.get(body) : undefined;
      if (redirected === null || (redirected && grant?.type !== "refresh_token") ||
          (grant?.type === "refresh_token" && this.redirectedInits.has(init!))) throw redirectNotShared();
      // A serialized refresh form carries no continuation marker and no token version.
      if (!grant && this.versioned && await serializedRefresh(init)) {
        throw uncoordinatedRefresh("its form was not sent as the SDK's URLSearchParams body, so it is not sent");
      }
      if (!grant) return send(url, init);
      let result: CoordinatedResult;
      let presented: string | undefined;
      if (grant.type === "authorization_code") {
        // A code exchange and its response body end when its signal aborts,
        // even when the fetch or the body ignores the abort: a response read
        // after that is never recorded or saved. (A refresh keeps reading: a
        // rotation the server accepted is committed, whoever stopped waiting.)
        const signal = init?.signal ?? undefined;
        result = await this.coordinatedExchange(
          grant.codeVerifier,
          async (context) => {
            // Aborted while the exchange was checked: its code is never sent.
            if (signal?.aborted) throw signal.reason;
            const named = presentedClientId(init!);
            const bound = usableClientInformation(context.authorization?.clientInformation);
            // A code bound to its flow's registration never goes out under
            // another client: a callback not run through
            // authorizationProvider(state) fails instead. (A request that
            // names no client, authenticated by an addClientAuthentication
            // hook, is the flow's own.)
            if (bound && named !== undefined && named !== bound.client_id) throw flowClientMismatch(named, bound.client_id);
            // A response that arrives after the abort is cancelled unread.
            return snapshotOf(await untilAborted(cancelLate(send(url, init), signal), signal), signal);
          },
        );
      } else {
        // A caller that already aborted starts or joins nothing, so nothing is sent for it.
        if (init?.signal?.aborted) throw init.signal.reason;
        presented = grant.refreshToken;
        // The SDK built the request with the session's registration. It goes out as built.
        const refreshForm = body as URLSearchParams;
        const sentTo = urlOf(url);
        if (!redirected && sentTo && this.followPending(grant.refreshToken, sentTo.href)) throw redirectNotShared();
        const manual = init!.redirect === "manual";
        result = redirected
          ? await this.sendRedirectedRefresh(grant.refreshToken, redirected.bindings, send, sentTo?.href, init!, refreshForm)
          : await this.sendRefresh(grant.refreshToken, send, url, init!);
        if (this.versioned && result.snapshot.status >= 300 && result.snapshot.status < 400) {
          this.redirectedInits.add(init!);
          this.rememberRedirect(refreshForm, send, manual ? sentTo : undefined, result);
        }
      }
      this.recordResult(result, presented);
      return responseOf(result.snapshot);
    };
  }

  private rememberRedirect(
    body: URLSearchParams,
    send: FetchLike,
    from: URL | undefined,
    result: CoordinatedResult,
  ): void {
    const redirect = result.redirect;
    // Resolve Location for this caller and keep it within the sending origin.
    const target = redirect && from ? sdkRedirectTarget(result.snapshot, from) : undefined;
    // Each receiving caller carries its own form, which the adapter may have edited in place.
    const binding = redirect && target && withinOrigin(redirect.from, target)
      ? { expected: target.href, form: body.toString(), send, redirect }
      : undefined;
    const prior = this.redirectedRequests.get(body);
    // A form reused across versions before the first redirect is ambiguous:
    // its follow is refused, and so is any request to its target that cannot be told from it.
    if (prior === null || (prior && redirect && prior.version !== redirect.base.version)) {
      this.redirectedRequests.set(body, null);
      if (binding) this.trackBinding([], binding, true);
      return;
    }
    const state = prior ?? { version: redirect?.base.version, bindings: [] };
    this.redirectedRequests.set(body, state);
    if (binding) this.trackBinding(state.bindings, binding, true);
  }

  /**
   * Adds a continuation to its form and its token's pending follows, or
   * consumes it from its form; it stays pending until its redirect settles.
   */
  private trackBinding(bindings: RedirectBinding[], binding: RedirectBinding, pending: boolean): void {
    if (!pending) {
      bindings.splice(bindings.indexOf(binding), 1);
      return;
    }
    bindings.unshift(binding);
    const { refreshToken } = binding.redirect;
    remember(this.pendingFollows, refreshToken, (this.pendingFollows.get(refreshToken) ?? new Set()).add(binding));
  }

  /** Whether a redirect of this refresh token to `target` may still be followed: it has not settled. */
  private followPending(refreshToken: string, target: string): boolean {
    const follows = this.pendingFollows.get(refreshToken);
    for (const binding of follows ?? []) {
      if (binding.redirect.settled) follows!.delete(binding);
      else if (binding.expected === target) return true;
    }
    return false;
  }

  /**
   * Starts a refresh flight whose request `send` sends to `url` with the
   * flight's own signal (see `RefreshFlightControl`). `detach` ends its
   * pre-dispatch life synchronously, before the flight is aborted, so a
   * later caller starts a new flight rather than joining the aborted one.
   */
  private startFlight(
    send: FetchLike,
    url: string | URL,
    init: RequestInit,
    run: (signal: AbortSignal, sendOnce: () => Promise<TokenResponseSnapshot>) => Promise<CoordinatedResult>,
    detach: (flight: Promise<CoordinatedResult>) => void,
    expected?: RedirectRequest,
  ): Promise<CoordinatedResult> {
    const control: RefreshFlightControl = {
      controller: new AbortController(),
      waiting: 0,
      sent: false,
      stop: () => detach(started),
    };
    const signal = control.controller.signal;
    const body = init.body as URLSearchParams;
    const sendOnce = async () => {
      // Every caller left before it was sent: its claim is released.
      if (signal.aborted) throw new RefreshNotSent(signal.reason);
      // A request sent on goes out as captured, with the caller's own headers object.
      if (expected && !sameRequest(expected, captureRequest(init), true)) throw new RefreshNotSent(redirectNotShared());
      control.sent = true;
      // Bounded by the flight's signal even when the fetch ignores it.
      // A response that arrives after the flight stopped is cancelled unread.
      return snapshotOf(await untilAborted(cancelLate(send(url, { ...init, body, signal }), signal), signal), signal);
    };
    const started = run(signal, sendOnce);
    this.flightControls.set(started, control);
    void started.catch(() => undefined).finally(() => clearTimeout(control.timer));
    return started;
  }

  /** A refresh not sent on along a redirect: concurrent ones from one token version share one flight. */
  private sendRefresh(
    refreshToken: string,
    send: FetchLike,
    url: string | URL,
    init: RequestInit,
  ): Promise<CoordinatedResult> {
    const handed = this.handedOut.get(refreshToken);
    const key = handed?.version === undefined ? `token:${refreshToken}` : `version:${handed.version}`;
    let flight = this.refreshFlights.get(key);
    if (!flight) {
      // Sent to the URL as it is now: a redirect is judged against that URL.
      const sentTo = urlOf(url);
      const started = this.startFlight(
        send,
        sentTo?.href ?? url,
        init,
        (signal, sendOnce) => this.coordinatedRefresh(refreshToken, handed, signal, sendOnce, sentTo),
        (stopped) => this.releaseFlight(key, stopped),
      );
      this.refreshFlights.set(key, started);
      started.then(
        (settled) => this.settleFlight(key, started, settled, refreshToken),
        () => this.releaseFlight(key, started),
      );
      flight = started;
    }
    return this.awaitFlight(flight, init.signal ?? undefined);
  }

  /**
   * The SDK sending a redirected refresh on, to `url`, the target the
   * redirect named for the URL that received it, as validated (a later
   * change to the caller's URL object never moves it): it goes out under the kept
   * claim, through this request's own fetch. Once sent, it is never sent
   * again. Only the same request through the same fetch joins it, until it
   * settles; any other request sent on for the same redirect is refused,
   * nothing is sent and the claim stays kept.
   */
  private sendRedirectedRefresh(
    refreshToken: string,
    bindings: RedirectBinding[],
    send: FetchLike,
    url: string | undefined,
    init: RequestInit,
    body: URLSearchParams,
  ): Promise<CoordinatedResult> {
    if (init.redirect !== "manual") throw redirectNotShared();
    const form = body.toString();
    const version = this.handedOut.get(refreshToken)?.version;
    const index = bindings.findIndex(({ expected, form: received, send: receiver, redirect }) =>
      !redirect.settled && expected === url && receiver === send &&
      redirect.refreshToken === refreshToken && received === form &&
      (version === undefined || redirect.base.version === version),
    );
    if (index === -1) throw redirectNotShared();
    const signal = init.signal;
    const request = captureRequest(init);
    const binding = bindings[index]!;
    const { redirect, expected } = binding;
    const hop = redirect.hop;
    if (hop && (hop.send !== send || hop.url !== expected || !sameRequest(hop.request, request))) {
      throw redirectNotShared();
    }
    this.trackBinding(bindings, binding, false);
    const restoreBinding = () => this.trackBinding(bindings, binding, true);
    if (hop) {
      hop.restore.push(restoreBinding);
      return this.awaitFlight(hop.flight, signal ?? undefined);
    }
    const restore = [restoreBinding];
    const detach = (flight: Promise<CoordinatedResult>) => {
      if (redirect.hop?.flight !== flight) return;
      redirect.hop = undefined;
      for (const restoreBinding of restore) restoreBinding();
    };
    // Sent with the caller's live headers, so an adapter's in-place edit
    // reaches the SDK's next hop; joiners match the request as captured here.
    const started = this.startFlight(
      send,
      expected,
      init,
      (signal, sendOnce) => this.continueRedirectedRefresh(refreshToken, redirect, signal, sendOnce, new URL(expected)),
      detach,
      request,
    );
    redirect.hop = { flight: started, send, url: expected, request, restore };
    const settle = () => {
      if (redirect.hop?.flight !== started) return;
      redirect.settled = true;
      redirect.hop = undefined;
    };
    started.then(
      settle,
      () => {
        if (this.flightControls.get(started)?.sent) settle();
        else detach(started);
      },
    );
    return this.awaitFlight(started, signal ?? undefined);
  }

  /**
   * Waits for a refresh flight until it settles or `signal` aborts. An abort
   * rejects only this caller's wait, with its own reason; the flight stops
   * only once every caller has left (see `RefreshFlightControl`).
   */
  private awaitFlight(flight: Promise<CoordinatedResult>, signal: AbortSignal | undefined): Promise<CoordinatedResult> {
    const control = this.flightControls.get(flight);
    if (!control) return flight;
    clearTimeout(control.timer);
    control.waiting += 1;
    if (!signal) return flight;
    const leave = () => {
      control.waiting -= 1;
      if (control.waiting > 0 || control.controller.signal.aborted) return;
      if (!control.sent) {
        control.stop();
        control.controller.abort(signal.reason);
        return;
      }
      control.timer = setTimeout(() => control.controller.abort(signal.reason), this.refreshClaimTtlMs);
      (control.timer as { unref?: () => void }).unref?.();
    };
    if (signal.aborted) {
      leave();
      return untilAborted(flight, signal);
    }
    signal.addEventListener("abort", leave, { once: true });
    const waited = untilAborted(flight, signal);
    void waited.catch(() => undefined).finally(() => signal.removeEventListener("abort", leave));
    return waited;
  }

  /**
   * The session's registration: starts and refreshes present it. A
   * callback exchanges its code through `authorizationProvider()` instead.
   */
  async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    const information = usableClientInformation(await this.store.getClientInformation());
    if (information) this.rememberRegistration(information);
    return information;
  }

  /**
   * The provider a callback validated with `validateAuthorizationState(state)`
   * completes its code exchange through: pass it to the SDK's `auth()` (or
   * as the transport's auth provider) for that exchange. Its
   * `clientInformation()` answers the registration the flow's authorization
   * request bound, so the SDK checks its issuer, chooses its client
   * authentication method and exchanges the code with it, however the
   * session's registration changed meanwhile (replaced, for another issuer
   * too, or cleared). Everything else is this
   * provider's. `undefined` when no validated callback of `state` is in
   * progress or its flow bound no registration: the callback then uses this
   * provider, and so the session's registration. A callback whose flow bound
   * a registration must exchange through this view: an exchange presenting
   * another client is never sent (`MCPFN_OAUTH_FLOW_CLIENT_MISMATCH`).
   */
  authorizationProvider(state?: string): OAuthClientProvider | undefined {
    const context = this.activeAuthorization;
    let bound = usableClientInformation(context?.authorization?.clientInformation);
    if (!context || !bound || (state !== undefined && context.authorization?.state !== state)) return undefined;
    const clientInformation = async () => {
      if (this.activeAuthorization !== context) return this.clientInformation();
      return structuredClone(bound);
    };
    const saveClientInformation = async (value: OAuthClientInformationMixed) => {
      // The SDK stamps a registration saved before it recorded issuers: the flow's own.
      if (this.activeAuthorization === context && value.client_id === bound!.client_id) {
        bound = value;
        return;
      }
      await this.saveClientInformation(value);
    };
    return new Proxy(this, {
      get: (target, property) => {
        if (property === "clientInformation") return clientInformation;
        if (property === "saveClientInformation") return saveClientInformation;
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  async saveClientInformation(value: OAuthClientInformationMixed): Promise<void> {
    await this.emit("client-registration", "started", undefined, {
      storage: this.store.security,
    });
    try {
      // A save replaces the session's registration. A sign-in in progress
      // does not depend on it: its request bound the registration it named.
      await this.store.setClientInformation(value);
      // A replacement supersedes what this instance remembered for its client_id.
      this.registrations.delete(value.client_id);
      const usable = usableClientInformation(value);
      if (usable) this.rememberRegistration(usable);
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

  private rememberRegistration(value: OAuthClientInformationMixed): void {
    this.registrations.delete(value.client_id);
    this.registrations.set(value.client_id, structuredClone(value));
    for (const oldest of this.registrations.keys()) {
      if (this.registrations.size <= REGISTRATION_MEMORY_LIMIT) break;
      this.registrations.delete(oldest);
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
    if (tokens?.refresh_token) {
      this.recordHandOut(tokens.refresh_token, record.version, issuerOf(tokens));
    }
    return tokens;
  }

  async saveTokens(value: OAuthTokens): Promise<void> {
    await this.storeSavedTokens(value);
    // The rotation is stored: a refresh flight kept for it can end.
    this.releaseUnsavedFlight(value);
  }

  private async storeSavedTokens(value: OAuthTokens): Promise<void> {
    const recorded = this.takeOutcome(value);
    const outcome = recorded?.outcome;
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
    const exchange = outcome === "exchange" ? recorded!.exchange! : await this.uncoordinatedExchange(value);
    if (exchange) {
      await this.saveExchange(value, exchange);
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
      const stored = await this.store.getClientInformation();
      const named = authorizationUrl.searchParams.get("client_id");
      // The registration this request names: its callback exchanges the code with it.
      const namedClient = named === null
        ? undefined
        : this.registrations.get(named) ?? (stored?.client_id === named ? usableClientInformation(stored) : undefined);
      const uris = ((namedClient ?? stored) as { redirect_uris?: unknown } | undefined)?.redirect_uris;
      const registered = Array.isArray(uris) ? uris as string[] : this.clientMetadata.redirect_uris;
      const match = matchMcpRedirectUri(requested, registered, this.options.redirectPolicy);
      await this.bindRequestedAuthorization(authorizationUrl, namedClient);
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
    let context: ExchangeContext = { epoch: this.clearEpoch, taken: false };
    if (!this.perFlow) {
      value = await this.store.getCodeVerifier();
    } else if (this.activeAuthorization) {
      context = this.activeAuthorization;
      if (!await this.isExchangeCurrent(context)) {
        // The session's pending authorizations were cleared after this
        // callback took its own: it does not exchange its code.
        this.abandon(context);
        throw invalidatedAuthorization("before its code was exchanged");
      }
      value = context.authorization?.codeVerifier;
    } else if (this.lastIssuedState) {
      // No callback was validated on this instance (the SDK's own finishAuth):
      // use the authorization this instance started, or the verifier it
      // prepared for it when no request was bound yet.
      const pending = await this.store.getPendingAuthorization!(this.lastIssuedState);
      if (pending && this.now() < pending.expiresAt) {
        context = { authorization: pending, epoch: context.epoch, taken: false };
        value = pending.codeVerifier ?? this.recentVerifiers.at(-1);
      }
    }
    if (!value) throw new Error("No PKCE verifier is available for this MCP authorization session");
    this.exchange = context;
    remember(this.verifierExchanges, value, context);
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
    const epoch = this.clearEpoch;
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
    if (epoch !== this.clearEpoch || !await this.isCurrentGeneration(pending!)) {
      // Taken while the session's pending authorizations were being cleared.
      await this.rejectState(new McpFnOAuthStateError(
        "MCPFN_STATE_UNKNOWN",
        "MCP authorization callback state belongs to an invalidated authorization",
      ));
    }
    if (this.lastIssuedState === value) this.lastIssuedState = undefined;
    this.activeAuthorization = { authorization: pending!, epoch, taken: true };
    this.exchange = undefined;
    await this.emit("authorization-callback", "succeeded");
  }

  async invalidateCredentials(scope: McpFnOAuthCredentialScope): Promise<void> {
    // A refresh answered before the tokens were removed is not shared with
    // a later refresh: its save would bring the removed session back.
    if (scope === "tokens" || scope === "all") this.releaseUnsavedFlights();
    if (scope === "tokens") return this.invalidateTokens();
    // Recorded rejections are kept: each removes only the token version it
    // was rejected at, so one older than this clear removes nothing newer.
    if (scope === "all" || scope === "verifier" || scope === "state") {
      // The store retires every pending authorization of the session. An
      // exchange this instance started keeps its context, so its late
      // response is recognised and refused rather than stored.
      this.clearEpoch += 1;
      this.lastIssuedState = undefined;
    }
    // A cleared registration is never bound to a later request from memory.
    if (scope === "all" || scope === "client") this.registrations.clear();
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
    const active = this.activeAuthorization;
    if (state !== undefined && active?.authorization?.state !== state) return;
    // Only that authorization is abandoned; other pending authorizations of
    // the session stay valid.
    if (active) this.abandon(active);
    else this.abandon();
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
      this.releaseUnsavedFlights();
      await this.store.clear("tokens");
      await this.emit("token-revocation", "succeeded");
    } catch (error) {
      await this.emit("token-revocation", "failed", readCode(error), {
        message: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  /**
   * A coordinated authorization-code exchange: its response carries the
   * exchange it belongs to, so its save completes that exchange and no other.
   * The exchange is the one `codeVerifier()` handed `codeVerifier` out for,
   * whatever this instance started, validated or cleared since. It is
   * checked again right before the request leaves: an exchange whose
   * authorization was cleared or retired meanwhile sends nothing.
   */
  private async coordinatedExchange(
    codeVerifier: string | undefined,
    send: (context: ExchangeContext) => Promise<TokenResponseSnapshot>,
  ): Promise<CoordinatedResult> {
    const context = (codeVerifier === undefined ? undefined : this.verifierExchanges.get(codeVerifier)) ??
      this.exchange ??
      { epoch: this.clearEpoch, taken: false };
    context.coordinated = true;
    if (!await this.isExchangeCurrent(context)) {
      this.abandon(context);
      throw invalidatedAuthorization("before its code was exchanged");
    }
    let snapshot: TokenResponseSnapshot;
    try {
      snapshot = await send(context);
    } catch (error) {
      this.abandon(context);
      throw error;
    }
    if (parseTokenResponse(snapshot)) return { snapshot, outcome: "exchange", exchange: context };
    // A failed exchange leaves no exchange in progress: later saves and
    // invalidations are read as refreshes again.
    this.abandon(context);
    return oauthErrorOf(snapshot) === "invalid_grant"
      ? { snapshot, rejection: { kind: "exchange", context } }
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
    signal: AbortSignal,
    send: () => Promise<TokenResponseSnapshot>,
    from?: URL,
  ): Promise<CoordinatedResult> {
    // Without compare-and-set only this instance's refreshes are shared; the
    // SDK saves the response last-writer-wins.
    if (!this.versioned) {
      // A refresh stopped before it was sent rejects with the last caller's reason.
      const snapshot = await send().catch((error: unknown) => { throw error instanceof RefreshNotSent ? error.reason : error; });
      return { snapshot };
    }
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
    // Set once an expired claim is found whose holder sent this refresh
    // token and never stored an answer.
    let unansweredSince: number | undefined;
    let delay = REFRESH_WAIT_FIRST_DELAY_MS;
    for (;;) {
      // Every caller left while it waited: no claim is taken.
      if (signal.aborted) throw signal.reason;
      const current = await this.store.getTokenRecord!();
      // Removed because a worker outside the claim had this version's refresh
      // token rejected: a refresh of it still under way may restore it.
      const rejectedHere = !current.tokens && current.rejectedVersion === version;
      if (current.version !== version && !rejectedHere) return this.answerWithCurrent(base, current);
      if (unansweredSince !== undefined) {
        if (this.now() >= unansweredSince + this.refreshClaimTtlMs) {
          return this.reauthorizationRequired(version);
        }
      } else if (this.now() >= deadline) {
        return {
          snapshot: oauthErrorSnapshot(
            "temporarily_unavailable",
            "Another worker is still refreshing these OAuth tokens",
          ),
        };
      }
      const claim: McpFnTokenRefreshClaim = {
        holder: generateStateId("mcpfn_refresh"),
        tokenVersion: version,
        expiresAt: this.now() + this.refreshClaimTtlMs,
      };
      const claimed = await this.store.claimTokenRefresh!(claim, this.now());
      if (claimed === "dispatched") {
        // The server may have consumed this refresh token: never present it
        // again. Wait for the holder's late rotation, re-reading the tokens.
        unansweredSince ??= this.now();
      } else if (claimed) {
        if (rejectedHere) {
          // No refresh of this version is under way now. The holder that was
          // may have restored its rotation over the removal and released the
          // claim since the read above, so answer from a read made under the
          // claim.
          let settled: McpFnVersionedTokens;
          try {
            settled = await this.store.getTokenRecord!();
          } finally {
            await this.store.releaseTokenRefresh!(claim.holder).catch(() => undefined);
          }
          return this.answerWithCurrent(base, settled);
        }
        const result = await this.refreshUnderClaim(refreshToken, base, claim, signal, send, from);
        if (result) return result;
      }
      await untilAborted(sleep(delay), signal);
      delay = Math.min(delay * 2, REFRESH_WAIT_MAX_DELAY_MS);
    }
  }

  /**
   * A refresh of `version` was sent under a claim that expired without its
   * answer being stored, and none arrived within one more claim lifetime.
   * Its refresh token is not presented again: the session needs a new
   * authorization. The SDK's invalidation that follows removes `version`
   * only while it is still stored; the holder's rotation, should it still
   * arrive, is stored over that removal.
   */
  private async reauthorizationRequired(version: string): Promise<CoordinatedResult> {
    await this.emit("token-refresh", "failed", "MCPFN_OAUTH_REAUTHORIZATION_REQUIRED", {
      storage: this.store.security,
    });
    return {
      snapshot: oauthErrorSnapshot(
        "invalid_grant",
        "Another worker sent this refresh token and its result never arrived; authorize again",
      ),
      rejection: { kind: "refresh", version },
    };
  }

  /**
   * Sends the refresh while holding the claim, and binds its outcome to the
   * version it started from. Resolves `undefined`, sending nothing, when the
   * session moved on before the claim landed, the claim is no longer
   * certainly held when the request would leave, or the claim could not be
   * marked dispatched first.
   *
   * Once sent, the request is never abandoned: the authorization server may
   * already have consumed the refresh token, so only its response can carry
   * the rotation. The claim is renewed while it is outstanding, and the
   * response is applied against the start version even if the claim lapsed.
   */
  private async refreshUnderClaim(
    refreshToken: string,
    base: HandedOutRefreshToken,
    claim: McpFnTokenRefreshClaim,
    signal: AbortSignal,
    send: () => Promise<TokenResponseSnapshot>,
    from?: URL,
  ): Promise<CoordinatedResult | undefined> {
    const version = base.version!;
    // Every caller left while the claim was taken: it is released, never renewed.
    if (signal.aborted) {
      await this.store.releaseTokenRefresh!(claim.holder).catch(() => undefined);
      throw signal.reason;
    }
    const lease = this.holdClaim(claim);
    // Every caller left (or the sent request outlived its bound): the claim is no longer renewed.
    const stop = () => lease.stop();
    signal.addEventListener("abort", stop, { once: true });
    try {
      const confirmed = await untilAborted(this.store.getTokenRecord!(), signal);
      if (confirmed.version !== version) return undefined;
      if (signal.aborted) throw new RefreshNotSent(signal.reason);
      // A claim acknowledged late may already have lapsed, and another worker
      // may have taken it: send only while it is held with a margin to spare.
      if (!lease.usable()) return undefined;
      // Recorded in the claim before the request leaves, so a worker that
      // finds this claim expired never presents the refresh token again.
      if (!await lease.dispatch()) return undefined;
      let snapshot: TokenResponseSnapshot;
      try {
        snapshot = await send();
      } catch (error) {
        // Sent, but its outcome is unknown: the server may have consumed the
        // refresh token. The dispatched claim is kept, so no worker presents
        // it again; they wait for a late rotation or authorize again.
        if (!(error instanceof RefreshNotSent)) lease.keep();
        throw error instanceof RefreshNotSent ? error.reason : error;
      }
      return await this.applyDispatched(snapshot, 0, refreshToken, base, lease, from);
    } finally {
      signal.removeEventListener("abort", stop);
      await lease.release();
    }
  }

  /**
   * Sends a refresh on to the redirect target the SDK follows, under the
   * claim its earlier request kept: no new claim is taken, so the request
   * never waits on its own dispatched claim, and the SDK's redirect budget
   * alone bounds the chain. It is sent only while the version it started
   * from is still stored and the claim is held; the claim is kept whatever
   * the answer, unless it carries a rotation that is stored.
   */
  private async continueRedirectedRefresh(
    refreshToken: string,
    redirect: RedirectedRefresh,
    signal: AbortSignal,
    send: () => Promise<TokenResponseSnapshot>,
    from: URL,
  ): Promise<CoordinatedResult> {
    const { base } = redirect;
    const lease = this.holdClaim(redirect.claim);
    const stop = () => lease.stop();
    signal.addEventListener("abort", stop, { once: true });
    try {
      let snapshot: TokenResponseSnapshot;
      try {
        if (signal.aborted) throw new RefreshNotSent(signal.reason);
        const current = await untilAborted(this.store.getTokenRecord!(), signal);
        // A clear or a newer version stops the stale grant.
        if (current.version !== base.version) {
          lease.keep();
          const answer = this.answerWithCurrent(base, current);
          if (answer.outcome === "current") return answer;
          throw redirectNotShared();
        }
        if (!lease.usable()) {
          lease.keep();
          return {
            snapshot: oauthErrorSnapshot(
              "temporarily_unavailable",
              "The refresh claim lapsed before its redirect was followed; its refresh token is not presented again",
            ),
          };
        }
        snapshot = await send();
      } catch (error) {
        // An earlier request of this refresh was sent: the claim stays dispatched.
        lease.keep();
        throw error instanceof RefreshNotSent ? error.reason : error;
      }
      return await this.applyDispatched(snapshot, redirect.followed, refreshToken, base, lease, from);
    } finally {
      signal.removeEventListener("abort", stop);
      await lease.release();
    }
  }

  /**
   * Applies the answer to a refresh sent under `lease`, after `followed`
   * redirects: an earlier request of a redirected refresh may have consumed
   * the refresh token.
   */
  private async applyDispatched(
    snapshot: TokenResponseSnapshot,
    followed: number,
    refreshToken: string,
    base: HandedOutRefreshToken,
    lease: { keep(): void; heldUntil(): number; claim(): McpFnTokenRefreshClaim },
    from?: URL,
  ): Promise<CoordinatedResult> {
    const version = base.version!;
    // A redirect the fetch itself followed counts as well.
    const redirected = followed > 0 || snapshot.redirected === true;
    const parsed = parseTokenResponse(snapshot);
    if (parsed) {
      const next = {
        refresh_token: refreshToken,
        ...parsed,
        ...(typeof base.issuer === "string" ? { issuer: base.issuer } : {}),
      } as OAuthTokens;
      if (await this.storeAccepted(next, version, lease)) return { snapshot, outcome: "stored" };
      // The session changed while the request was outstanding (sign-out or
      // a new authorization): its tokens win over this response.
      return this.answerWithCurrent(base, await this.store.getTokenRecord!());
    }
    if (!redirected && oauthErrorOf(snapshot) === "invalid_grant" && definiteOAuthError(snapshot)) {
      const after = await this.store.getTokenRecord!();
      if (after.version !== version && after.tokens) return this.answerWithCurrent(base, after);
      return { snapshot, rejection: { kind: "refresh", version } };
    }
    // Any other answer leaves the stored tokens unchanged; the SDK reports
    // it. Only a well-formed OAuth error from the token endpoint, to a
    // request no redirect led to, releases the claim: after any other (a
    // redirect, a malformed body, or a gateway's error, JSON or not), the
    // server may have consumed the refresh token, so the dispatched claim
    // is kept and no worker presents it again.
    if (!redirected && definiteOAuthError(snapshot)) return { snapshot };
    lease.keep();
    // A 307 or 308 within the origin of the URL that received it, which the
    // SDK sends on while its budget lasts: each caller resolves its target
    // against its own URL, and its request sent on goes out under this claim.
    const sentOn = from && followed < SDK_MAX_REDIRECTS && sdkRedirectTarget(snapshot, from) !== undefined;
    return {
      snapshot: withoutClearingError(snapshot),
      ...(sentOn ? { redirect: { from, followed: followed + 1, base, claim: lease.claim(), refreshToken } } : {}),
    };
  }

  /**
   * Stores a rotation the authorization server accepted. A failed write is
   * retried, with capped backoff and no attempt limit, until the claim
   * deadline: one claim lifetime after the response arrived, or earlier when
   * the claim's renewals failed and it lapses sooner (its renewed held-until
   * is re-read before every retry). Renewal continues meanwhile, and the
   * claim is kept rather than released, because releasing it would let
   * another worker present the refresh token the server has already
   * consumed. If the write still fails at the deadline, the claim is left to
   * expire and the error is surfaced.
   */
  private async storeAccepted(
    next: OAuthTokens,
    version: string,
    lease: { keep(): void; heldUntil(): number },
  ): Promise<boolean> {
    const acceptedUntil = this.now() + this.refreshClaimTtlMs;
    let delay = REFRESH_WAIT_FIRST_DELAY_MS;
    for (;;) {
      try {
        return await this.storeRefresh(next, version);
      } catch (error) {
        const remaining = Math.min(acceptedUntil, lease.heldUntil()) - this.now();
        if (remaining <= 0) {
          lease.keep();
          throw error;
        }
        await sleep(Math.min(delay, remaining));
        delay = Math.min(delay * 2, REFRESH_WAIT_MAX_DELAY_MS);
      }
    }
  }

  /**
   * Keeps `claim` while a token request is outstanding: renews it every
   * quarter of its lifetime while this holder still owns it and its token
   * version is still stored (or was removed by a rejection of that version,
   * which this refresh may still restore). Renewal stops once the claim is
   * lost or the session moved on; the outstanding request is never aborted.
   */
  private holdClaim(claim: McpFnTokenRefreshClaim) {
    const ttl = this.refreshClaimTtlMs;
    const margin = Math.max(1, Math.floor(ttl / 4));
    let held = claim;
    let heldUntil = claim.expiresAt;
    let renewing = true;
    let kept = false;
    let renewal: Promise<void> | undefined;
    const renew = async () => {
      const current = await this.store.getTokenRecord!();
      const rejectedHere = !current.tokens && current.rejectedVersion === claim.tokenVersion;
      if (current.version !== claim.tokenVersion && !rejectedHere) {
        renewing = false;
        return;
      }
      const renewed = { ...held, expiresAt: this.now() + ttl };
      if (await this.store.renewTokenRefresh!(renewed, this.now())) heldUntil = renewed.expiresAt;
      else renewing = false;
    };
    const timer = setInterval(() => {
      if (!renewing || renewal) return;
      renewal = renew().catch(() => undefined).finally(() => { renewal = undefined; });
    }, margin);
    (timer as { unref?: () => void }).unref?.();
    return {
      /** Held, by this worker's clock, for longer than the renewal margin. */
      usable: () => renewing && this.now() < heldUntil - margin,
      /**
       * Marks the live claim dispatched, with a conditional update that waits
       * for any renewal in flight; resolves whether it landed with the claim
       * still usable. A failed or uncertain write sends nothing.
       */
      dispatch: async (): Promise<boolean> => {
        if (renewal) await renewal;
        if (!renewing) return false;
        const marked = { ...held, dispatched: true, expiresAt: this.now() + ttl };
        const marking = this.store.renewTokenRefresh!(marked, this.now()).catch(() => false);
        // Keeps the timer from starting a renewal that would race the mark.
        renewal = marking.then(() => undefined);
        const landed = await marking;
        renewal = undefined;
        if (!landed) {
          renewing = false;
          return false;
        }
        held = marked;
        heldUntil = marked.expiresAt;
        return this.now() < heldUntil - margin;
      },
      /** When the claim lapses, by this worker's clock, unless renewed again. */
      heldUntil: () => heldUntil,
      /** The claim as last held. */
      claim: (): McpFnTokenRefreshClaim => ({ ...held, expiresAt: heldUntil }),
      /** Leaves the claim to expire on its own instead of releasing it. */
      keep: () => { kept = true; },
      /** Stops renewing the claim, so it lapses unless released first. */
      stop: () => {
        renewing = false;
        clearInterval(timer);
      },
      /**
       * Removes the claim. A renewal (or dispatch mark) of this holder still
       * in flight is awaited first, so its conditional write cannot land
       * between the release's read and its delete and leave the claim live;
       * the wait ends at the claim's held-until, after which the claim lapses
       * anyway, so a stalled store cannot hold the release longer. A renewal
       * that lands after the release never recreates the claim.
       */
      release: async () => {
        clearInterval(timer);
        renewing = false;
        if (kept) return;
        const inFlight = renewal;
        if (inFlight) {
          const bound = Math.max(0, heldUntil - this.now());
          let timeout: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            inFlight,
            new Promise<void>((resolve) => { timeout = setTimeout(resolve, bound); }),
          ]);
          clearTimeout(timeout);
        }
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

  /**
   * A refresh flight settled. With compare-and-set, the rotation is already
   * stored and the flight ends. Without it the SDK stores the rotation only
   * when it saves the response, so a flight answered with tokens stays
   * joinable until that save, a clear of the tokens, or one claim lifetime,
   * whichever comes first; any other answer ends it now.
   */
  private settleFlight(
    key: string,
    flight: Promise<CoordinatedResult>,
    result: CoordinatedResult,
    presented: string,
  ): void {
    const parsed = this.versioned ? undefined : parseTokenResponse(result.snapshot);
    if (!parsed) {
      this.releaseFlight(key, flight);
      return;
    }
    const saved = tokenResponseKey({ refresh_token: presented, ...parsed });
    const earlier = this.unsavedFlights.get(saved);
    if (earlier) {
      clearTimeout(earlier.timer);
      this.releaseFlight(earlier.key, earlier.flight);
    }
    const timer = setTimeout(() => {
      if (this.unsavedFlights.get(saved)?.flight === flight) this.unsavedFlights.delete(saved);
      this.releaseFlight(key, flight);
    }, this.refreshClaimTtlMs);
    (timer as { unref?: () => void }).unref?.();
    this.unsavedFlights.set(saved, { key, flight, timer });
  }

  private releaseFlight(key: string, flight: Promise<CoordinatedResult>): void {
    if (this.refreshFlights.get(key) === flight) this.refreshFlights.delete(key);
  }

  /** Ends the refresh flight kept until `value` was saved, if any. */
  private releaseUnsavedFlight(value: OAuthTokens): void {
    if (this.unsavedFlights.size === 0) return;
    const { issuer: _issuer, ...response } = value as OAuthTokens & { issuer?: unknown };
    const saved = tokenResponseKey(response);
    const unsaved = this.unsavedFlights.get(saved);
    if (!unsaved) return;
    this.unsavedFlights.delete(saved);
    clearTimeout(unsaved.timer);
    this.releaseFlight(unsaved.key, unsaved.flight);
  }

  private releaseUnsavedFlights(): void {
    for (const unsaved of this.unsavedFlights.values()) {
      clearTimeout(unsaved.timer);
      this.releaseFlight(unsaved.key, unsaved.flight);
    }
    this.unsavedFlights.clear();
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
    // Recording an outcome never discards another response's pending outcome
    // for the same tokens: each kind keeps its own count.
    const recorded = this.outcomes.get(key) ?? [];
    const same = recorded.find((entry) => entry.outcome === result.outcome);
    const entry: RecordedOutcome = {
      outcome: result.outcome,
      remaining: (same?.remaining ?? 0) + 1,
      ...(result.exchange ? { exchange: result.exchange } : {}),
    };
    remember(
      this.outcomes,
      key,
      same ? recorded.map((existing) => (existing === same ? entry : existing)) : [...recorded, entry],
    );
  }

  private takeOutcome(value: OAuthTokens): RecordedOutcome | undefined {
    const { issuer: _issuer, ...response } = value as OAuthTokens & { issuer?: unknown };
    const key = tokenResponseKey(response);
    const recorded = this.outcomes.get(key);
    const first = recorded?.[0];
    if (!recorded || !first) return undefined;
    if (first.remaining > 1) {
      recorded[0] = { ...first, remaining: first.remaining - 1 };
    } else if (recorded.length > 1) {
      recorded.shift();
    } else {
      this.outcomes.delete(key);
    }
    return first;
  }

  private recordHandOut(
    refreshToken: string,
    version: string | undefined,
    issuer: unknown,
  ): void {
    remember(this.handedOut, refreshToken, { version, issuer });
  }

  /**
   * The code exchange a save without a coordinated outcome completes, if any.
   * Only an exchange whose verifier was handed out and whose request did not
   * go through `coordinateFetch()` (which recognises its own response) can
   * be completed this way; a response keeping a refresh token this instance
   * handed out is a refresh.
   */
  private async uncoordinatedExchange(value: OAuthTokens): Promise<ExchangeContext | undefined> {
    if (value.refresh_token !== undefined && this.handedOut.has(value.refresh_token)) return undefined;
    return this.exchangeUnderWay();
  }

  /** An exchange whose verifier was handed out and whose request bypassed `coordinateFetch()`. */
  private async exchangeUnderWay(): Promise<ExchangeContext | undefined> {
    if (this.exchange) return this.exchange.coordinated ? undefined : this.exchange;
    if (this.perFlow) return undefined;
    // The single-slot store: a verifier whose state a callback already consumed.
    const [verifier, pendingState] = await Promise.all([
      this.store.getCodeVerifier(),
      this.store.getState(),
    ]);
    return verifier && !pendingState ? { epoch: this.clearEpoch, taken: false } : undefined;
  }

  /** Stores the tokens of a code exchange, unless its authorization was invalidated meanwhile. */
  private async saveExchange(value: OAuthTokens, context: ExchangeContext): Promise<void> {
    await this.emit("token-exchange", "started", undefined, { storage: this.store.security });
    try {
      await this.writeExchangeTokens(value, context);
      await this.finishAuthorization(context);
      await this.emit("token-exchange", "succeeded", undefined, {
        tokenType: value.token_type,
        hasRefreshToken: Boolean(value.refresh_token),
        storage: this.store.security,
      });
    } catch (error) {
      if (error instanceof McpFnOAuthStateError) this.abandon(context);
      await this.emit("token-exchange", "failed", readCode(error) ?? "MCPFN_OAUTH_STORAGE_FAILED", {
        message: error instanceof Error ? error.message : String(error),
        storage: this.store.security,
      });
      throw error;
    }
  }

  /**
   * A refresh response the SDK received without `coordinateFetch()`. Nothing
   * tells which token version its request started from, so on a
   * compare-and-set store it is not stored: the stored tokens are kept and
   * the save fails, rather than overwriting tokens another refresh stored or
   * reporting tokens that were never stored as authorized. Without
   * compare-and-set it is last-writer-wins.
   */
  private async saveRefresh(value: OAuthTokens): Promise<void> {
    if (!this.versioned || this.handedOut.size === 0) {
      // Last-writer-wins, or tokens this provider never handed out for a
      // refresh (saved directly by the application).
      await this.saveDirectly(value);
      return;
    }
    await this.emit("token-refresh", "started", undefined, { storage: this.store.security });
    const error = uncoordinatedRefresh("this refresh response was not stored");
    await this.emit("token-refresh", "failed", error.code, {
      message: error.message,
      superseded: true,
      uncoordinated: true,
      storage: this.store.security,
    });
    throw error;
  }

  private async saveDirectly(value: OAuthTokens): Promise<void> {
    let phase: "token-exchange" | "token-refresh" = "token-exchange";
    try {
      const stored = await this.readTokenRecord();
      if (stored.tokens) phase = "token-refresh";
      await this.emit(phase, "started", undefined, { storage: this.store.security });
      await this.store.setTokens(value);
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
   * Writes the tokens of an exchange over whatever is stored while its
   * authorization is current. On a compare-and-set store the write is
   * conditioned on the authorization's pending generation, atomically with
   * the version check, so once a clear has retired the authorization its
   * tokens can no longer land on any worker.
   */
  private async writeExchangeTokens(tokens: OAuthTokens, context: ExchangeContext): Promise<void> {
    const current = () => this.isExchangeCurrent(context);
    if (!this.versioned) {
      if (!await current()) throw invalidatedAuthorization("before its tokens were stored");
      await this.store.setTokens(tokens);
      if (await current()) return;
      // A clear committed while the tokens were written. It may have removed
      // tokens before this write landed, so nothing is put back in their
      // place: only this exchange's own tokens are removed, if still stored.
      if (sameTokens(await this.store.getTokens(), tokens)) await this.store.clear("tokens");
      throw invalidatedAuthorization("while its tokens were stored");
    }
    const generation = this.perFlow ? context.authorization?.generation : undefined;
    for (let attempt = 0; attempt < TOKEN_WRITE_ATTEMPTS; attempt += 1) {
      const before = await this.store.getTokenRecord!();
      if (!await current()) throw invalidatedAuthorization("before its tokens were stored");
      if (await this.store.compareAndSetTokens!(
        tokens,
        before.version,
        generation === undefined ? undefined : { pendingGeneration: generation },
      )) {
        return;
      }
    }
    // A write refused only because of a clear is reported as the invalidation it is.
    if (!await current()) throw invalidatedAuthorization("before its tokens were stored");
    throw storageConflict();
  }

  /** The exchange started in this instance's current epoch and its authorization was not retired. */
  private async isExchangeCurrent(context: ExchangeContext): Promise<boolean> {
    if (context.epoch !== this.clearEpoch) return false;
    if (!this.perFlow || !context.authorization) return true;
    return this.isCurrentGeneration(context.authorization);
  }

  private async isCurrentGeneration(authorization: McpFnPendingAuthorization): Promise<boolean> {
    if (authorization.generation === undefined) return true;
    return authorization.generation === await this.store.getPendingAuthorizationGeneration!();
  }

  private async takeLegacyAuthorization(state: string): Promise<McpFnPendingAuthorization | undefined> {
    if (!this.store.takeLegacyPendingAuthorization) return undefined;
    // An authorization started before per-flow records, completed once after
    // an upgrade. The generation is read before the take, so a clear that
    // lands in between retires it like any other pending authorization.
    const generation = await this.store.getPendingAuthorizationGeneration!();
    const legacy = await this.store.takeLegacyPendingAuthorization(state);
    if (!legacy) return undefined;
    // Its slot records no start time; it is bounded by the session's next
    // authorization start instead, which empties the slot.
    const now = this.now();
    return {
      state,
      codeVerifier: legacy.codeVerifier,
      createdAt: now,
      expiresAt: now + this.pendingTtlMs,
      generation,
    };
  }

  private async readTokenRecord(): Promise<McpFnVersionedTokens> {
    if (this.versioned) return this.store.getTokenRecord!();
    return { tokens: await this.store.getTokens(), version: undefined };
  }

  /**
   * The SDK calls this after the authorization server answers
   * `invalid_grant`. After a coordinated refresh, the tokens are removed only
   * when they are still the version whose refresh was rejected; tokens
   * another refresh stored meanwhile are kept, and the SDK's retry uses them.
   * After a rejected code exchange nothing is removed. Without
   * compare-and-set the stored tokens are removed. On a compare-and-set store
   * a call that no coordinated rejection accounts for (a refresh sent without
   * `coordinateFetch()`, or a direct call) removes nothing: which version it
   * is about cannot be told, and removing the current one could discard a
   * rotation another worker stored. The removal records the version it
   * removed, so a coordinated refresh of that version the server accepted
   * can still store its tokens; `invalidateCredentials("all")`, `revoke()`
   * and the store's `clear("tokens")` always win.
   */
  private async invalidateTokens(): Promise<void> {
    // The SDK invalidates right after the rejected request: the latest
    // rejection is the one it reports.
    const rejection = this.rejections.pop();
    if (rejection?.kind === "exchange") {
      this.abandon(rejection.context);
      return;
    }
    if (!rejection) {
      // Only an uncoordinated exchange this instance itself handed a verifier
      // to (codeVerifier()) accounts for the rejection. A verifier or state
      // left in the store by another or an earlier process (an interrupted
      // callback) never does: the rejected grant is then the stored refresh
      // token, and keeping it would stop auth() from re-authorizing.
      const exchange = this.exchange && !this.exchange.coordinated ? this.exchange : undefined;
      if (exchange) {
        // The rejected grant was this instance's authorization code, not the stored tokens.
        this.abandon(exchange);
        return;
      }
    }
    if (!this.versioned) return this.store.clear("tokens");
    if (rejection?.kind === "refresh" && rejection.version === undefined) return;
    const current = await this.store.getTokenRecord!();
    if (!current.tokens) return;
    if (
      rejection &&
      current.version === rejection.version &&
      await this.store.compareAndSetTokens!(undefined, rejection.version, { rejectedVersion: rejection.version })
    ) {
      return;
    }
    await this.emit("token-refresh", "failed", "MCPFN_OAUTH_REFRESH_SUPERSEDED", {
      superseded: true,
      ...(rejection ? {} : { uncoordinated: true }),
      storage: this.store.security,
    });
  }

  /**
   * Binds the PKCE verifier whose challenge this request carries, and the
   * client registration it names (when known), to its state, once.
   */
  private async bindRequestedAuthorization(
    authorizationUrl: URL,
    client: OAuthClientInformationMixed | undefined,
  ): Promise<void> {
    const state = authorizationUrl.searchParams.get("state");
    if (!this.perFlow || !state) return;
    const challenge = authorizationUrl.searchParams.get("code_challenge");
    const pkce = Boolean(challenge) && authorizationUrl.searchParams.get("code_challenge_method") === "S256";
    // Digests first: nothing waits between reading the record and binding it.
    const candidates = [...this.recentVerifiers];
    const challenges = pkce ? await Promise.all(candidates.map(sha256Base64Url)) : [];
    const pending = await this.store.getPendingAuthorization!(state);
    if (!pending) throw unknownRequestState();
    const verifier = pkce ? candidates[challenges.indexOf(challenge!)] : candidates.at(-1);
    if (!verifier) {
      if (!pkce) return;
      throw Object.assign(
        new Error("No PKCE verifier matches this MCP authorization request"),
        { code: "MCPFN_PKCE_VERIFIER_MISSING" },
      );
    }
    const binding = await this.store.bindPendingAuthorization!(state, verifier, client);
    if (binding === "missing") throw unknownRequestState();
    if (binding === "conflict" && pkce) {
      throw Object.assign(
        new Error("This MCP authorization is already bound to another PKCE challenge or client registration"),
        { code: "MCPFN_PKCE_VERIFIER_CONFLICT" },
      );
    }
  }

  private async finishAuthorization(context: ExchangeContext): Promise<void> {
    this.abandon(context);
    if (!this.perFlow) {
      await this.store.clear("verifier");
      return;
    }
    // A callback already took its pending authorization from the store.
    const authorization = context.authorization;
    if (context.taken || !authorization) return;
    if (this.lastIssuedState === authorization.state) this.lastIssuedState = undefined;
    await this.store.deletePendingAuthorization!(authorization.state);
  }

  /** Drops `context` (any exchange, when omitted) from this instance's in-progress exchange. */
  private abandon(context?: ExchangeContext): void {
    if (!context || this.activeAuthorization === context) this.activeAuthorization = undefined;
    if (!context || this.exchange === context) this.exchange = undefined;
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

/**
 * Client information saved before the MCP SDK recorded the authorization
 * server's issuer cannot prove where its client secret belongs: the SDK would
 * present it to whichever server an MCP server names first. Such a
 * confidential registration is dropped so the client registers again; store
 * pre-registered confidential clients with their `issuer`.
 */
/** The client_id a token request authenticates as (HTTP Basic or the body), if any. */
function presentedClientId(init: RequestInit): string | undefined {
  const basic = /^Basic\s+(\S+)$/i.exec(new Headers(init.headers).get("authorization") ?? "")?.[1];
  try {
    if (basic) return atob(basic).split(":")[0];
  } catch {
    return undefined;
  }
  return init.body instanceof URLSearchParams ? init.body.get("client_id") ?? undefined : undefined;
}

function usableClientInformation(
  information: OAuthClientInformationMixed | undefined,
): OAuthClientInformationMixed | undefined {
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

function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key);
  map.set(key, value);
  for (const oldest of map.keys()) {
    if (map.size <= TOKEN_MEMORY_LIMIT) break;
    map.delete(oldest);
  }
}

type TokenGrant =
  | { type: "authorization_code"; codeVerifier?: string }
  | { type: "refresh_token"; refreshToken: string };

/** Recognises the token requests the MCP SDK sends (a form-encoded POST body). */
/** A refresh whose caller aborted before it was sent: nothing reached the server. */
class RefreshNotSent extends Error {
  constructor(readonly reason: unknown) {
    super("The refresh was aborted before it was sent");
  }
}

function tokenGrantOf(init: RequestInit | undefined): TokenGrant | undefined {
  if (!init || (init.method ?? "GET").toUpperCase() !== "POST") return undefined;
  if (!(init.body instanceof URLSearchParams)) return undefined;
  const grantType = init.body.get("grant_type");
  if (grantType === "authorization_code") {
    const codeVerifier = init.body.get("code_verifier");
    return codeVerifier ? { type: "authorization_code", codeVerifier } : { type: "authorization_code" };
  }
  const refreshToken = init.body.get("refresh_token");
  if (grantType === "refresh_token" && refreshToken) return { type: "refresh_token", refreshToken };
  return undefined;
}

async function snapshotOf(response: Response, signal: AbortSignal | undefined): Promise<TokenResponseSnapshot> {
  return {
    status: response.status,
    statusText: response.statusText,
    headers: [...response.headers],
    body: await bodyText(response, signal),
    ...(response.redirected ? { redirected: true } : {}),
  };
}

function urlOf(url: string | URL): URL | undefined {
  try {
    return new URL(url);
  } catch {
    return undefined;
  }
}

/**
 * `snapshot` with an OAuth error the SDK answers by clearing every
 * credential (`invalid_client`, `unauthorized_client`) reported as a
 * `server_error` instead, status and headers kept: the refresh's outcome is
 * unknown, so the session keeps its tokens and pending authorizations.
 */
function withoutClearingError(snapshot: TokenResponseSnapshot): TokenResponseSnapshot {
  const error = oauthErrorOf(snapshot);
  if (error !== "invalid_client" && error !== "unauthorized_client") return snapshot;
  return {
    ...snapshot,
    headers: [
      ...snapshot.headers.filter(([name]) => !["content-type", "content-length"].includes(name.toLowerCase())),
      ["content-type", "application/json"],
    ],
    body: JSON.stringify({
      error: "server_error",
      error_description: `The token endpoint answered ${error} to a refresh whose outcome is unknown; its refresh token may be consumed, so the session's credentials are kept`,
    }),
  };
}

/** Reads `response`'s body as text; once `signal` aborts the read rejects and the body is cancelled. */
async function bodyText(response: Response, signal: AbortSignal | undefined): Promise<string> {
  if (!signal || !response.body) return response.text();
  const reader = response.body.getReader();
  const cancel = () => { reader.cancel(signal.reason).catch(() => undefined); };
  const text = (async () => {
    const decoder = new TextDecoder();
    let out = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return out + decoder.decode();
      out += decoder.decode(value, { stream: true });
    }
  })();
  if (signal.aborted) cancel();
  else signal.addEventListener("abort", cancel, { once: true });
  try {
    return await untilAborted(text, signal);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

/**
 * The 307 or 308 target within `from`'s origin that the SDK's token request
 * (sent with redirect "manual") sends its grant to again, as its
 * `fetchWithinOrigin()` decides; `undefined` for any other answer.
 */
function sdkRedirectTarget(snapshot: TokenResponseSnapshot, from: URL): URL | undefined {
  const location = snapshot.headers.find(([name]) => name.toLowerCase() === "location")?.[1];
  if ((snapshot.status !== 307 && snapshot.status !== 308) || !location) return undefined;
  let target: URL;
  try {
    target = new URL(location, from);
  } catch {
    return undefined;
  }
  return withinOrigin(from, target) ? target : undefined;
}

/** Whether the SDK's `fetchWithinOrigin()` follows a redirect from `from` to `target`. */
function withinOrigin(from: URL, target: URL): boolean {
  const sameOrigin = from.protocol === target.protocol && from.hostname === target.hostname && from.port === target.port;
  const upgraded = from.hostname === target.hostname && from.protocol === "http:" && from.port === "" &&
    target.protocol === "https:" && target.port === "";
  const addsUserinfo = (target.username || target.password) &&
    (target.username !== from.username || target.password !== from.password);
  return !addsUserinfo && (sameOrigin || upgraded);
}

/** Cancels the body of a response that arrives after `signal` aborted: it is never read. */
function cancelLate(sent: Promise<Response>, signal: AbortSignal | undefined): Promise<Response> {
  return sent.then((response) => {
    if (signal?.aborted) response.body?.cancel(signal.reason).catch(() => undefined);
    return response;
  });
}

/** Settles as `promise` does, or rejects with `signal`'s reason once it aborts (already aborted included). */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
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
      // Code-unit order, which every runtime gives alike.
      .sort((a, b) => (a < b ? -1 : Number(a > b)))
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

function invalidatedAuthorization(when: string): McpFnOAuthStateError {
  return new McpFnOAuthStateError("MCPFN_STATE_UNKNOWN", `MCP authorization was invalidated ${when}`);
}

/** A callback's code exchange presenting another client than the registration its flow bound. */
function flowClientMismatch(presented: string | undefined, bound: string): Error & { code: string } {
  return Object.assign(
    new Error(
      `This authorization's code is bound to client ${bound}, but its token request presents ${presented ?? "no client"}; nothing was sent. Complete a validated callback through provider.authorizationProvider(state).`,
    ),
    { code: "MCPFN_OAUTH_FLOW_CLIENT_MISMATCH" },
  );
}

function redirectNotShared(): Error & { code: string } {
  return Object.assign(
    new Error(
      "This redirected refresh has no matching continuation under its original claim",
    ),
    { code: "MCPFN_OAUTH_REFRESH_REDIRECT_NOT_SHARED" },
  );
}

/** An immutable copy of a refresh request: its form, normalized headers and other options but its signal. */
function captureRequest(init: RequestInit): RedirectRequest {
  const options: RequestInit = { ...init };
  delete options.signal;
  return { ...options, body: String(init.body), headers: [...new Headers(init.headers)] };
}

/**
 * Whether two captured requests have the same form, normalized headers and
 * fetch options. An object option matches only when `sameObjects` allows the
 * very same object (a request checked against its own capture).
 */
function sameRequest(sent: RedirectRequest, request: RedirectRequest, sameObjects = false): boolean {
  if (sent.body !== request.body || JSON.stringify(sent.headers) !== JSON.stringify(request.headers)) return false;
  const options = new Set([...Reflect.ownKeys(sent), ...Reflect.ownKeys(request)]);
  for (const option of options) {
    if (option === "body" || option === "headers") continue;
    const value = (sent as Record<PropertyKey, unknown>)[option];
    const other = (request as Record<PropertyKey, unknown>)[option];
    // Fetch extensions can carry mutable or opaque options, such as a dispatcher.
    if (value !== null && (typeof value === "object" || typeof value === "function") && !(sameObjects && value === other)) {
      return false;
    }
    if (!Object.is(value, other)) return false;
  }
  return true;
}

/**
 * Whether a POST may carry a refresh grant in a form other than the SDK's
 * URLSearchParams. A stream declared as a URL-encoded form cannot be read
 * without consuming it, so it counts as one unread.
 */
async function serializedRefresh(init: RequestInit | undefined): Promise<boolean> {
  const body = init?.body;
  if (!init || (init.method ?? "GET").toUpperCase() !== "POST" || body == null || body instanceof URLSearchParams) return false;
  if (body instanceof FormData) return body.get("grant_type") === "refresh_token";
  const urlEncoded = (type: string | null) => /application\/x-www-form-urlencoded/i.test(type ?? "");
  const declared = urlEncoded(new Headers(init.headers).get("content-type"));
  let text: string;
  if (typeof body === "string") text = body;
  else if (ArrayBuffer.isView(body) || body instanceof ArrayBuffer) text = new TextDecoder().decode(body);
  else if (body instanceof Blob) {
    if (!declared && !urlEncoded(body.type)) return false;
    text = await body.text();
  } else return declared;
  return new URLSearchParams(text).get("grant_type") === "refresh_token";
}

function uncoordinatedRefresh(what: string): Error & { code: string } {
  return Object.assign(
    new Error(
      `A token refresh sent without coordinateFetch(), or not as the SDK built it, cannot be bound to a token version on a compare-and-set session store; ${what}. Send token requests through provider.coordinateFetch().`,
    ),
    { code: "MCPFN_OAUTH_REFRESH_SUPERSEDED" },
  );
}

function storageConflict(): Error {
  return Object.assign(
    new Error("McpFn OAuth tokens kept changing while they were being stored"),
    { code: "MCPFN_OAUTH_STORAGE_CONFLICT" },
  );
}

function sameTokens(stored: OAuthTokens | undefined, tokens: OAuthTokens): boolean {
  return stored !== undefined &&
    tokenResponseKey(stored as unknown as Record<string, unknown>) ===
      tokenResponseKey(tokens as unknown as Record<string, unknown>);
}

function unknownRequestState(): McpFnOAuthStateError {
  return new McpFnOAuthStateError(
    "MCPFN_STATE_UNKNOWN",
    "MCP authorization request state does not match a pending authorization",
  );
}

function oauthErrorOf(snapshot: TokenResponseSnapshot): string | undefined {
  if (snapshot.status >= 200 && snapshot.status <= 299) return undefined;
  const value = parseBody(snapshot)?.error;
  return typeof value === "string" ? value : undefined;
}

/**
 * A well-formed OAuth error response from the token endpoint (RFC 6749
 * section 5.2: status 400, or 401 with `invalid_client`): the server refused
 * the request. A redirect, a gateway's error or another 401 is not one,
 * whatever its body.
 */
function definiteOAuthError(snapshot: TokenResponseSnapshot): boolean {
  const error = oauthErrorOf(snapshot);
  if (error === undefined || !(snapshot.status === 400 || (snapshot.status === 401 && error === "invalid_client"))) return false;
  const body = parseBody(snapshot)!;
  return [body.error_description, body.error_uri].every((value) => value === undefined || typeof value === "string");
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
