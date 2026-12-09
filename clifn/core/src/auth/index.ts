import { createHash } from "node:crypto";
import type { CredentialProfile } from "../credentials.js";
import { browserGrant, openSystemBrowser } from "./browser.js";
import { deviceGrant, type DevicePrompt, type GrantOptions } from "./device.js";
import {
  CliAuthError, OAuthRequestError, clientForm, discover, includesCredential, isBearer, isScopes, postTokenForm,
  recognizableCredentials, revokeToken, tokenResponse, type OAuthClient, type OAuthEndpoints, type OAuthTokenExchange,
  type OAuthTokens,
} from "./oauth.js";
import {
  createSessionStore, KeychainAccessError, type CleanupBearer, type CleanupGrant, type CliAuthKeychain,
  type ReportCleanup, type Session,
} from "./session-store.js";

export { CliAuthError } from "./oauth.js";
export type { DevicePrompt } from "./device.js";
export type { CliAuthKeychain } from "./session-store.js";

/** Register this path on the OAuth public client as http://127.0.0.1/oauth/callback.
 * The CLI uses an ephemeral port. */
export { loopbackPath } from "./browser.js";

export interface CliAuthOptions {
  appName: string;
  /** Override the CLI-13 path inputs, for an isolated environment or tests. */
  paths?: { env?: NodeJS.ProcessEnv; homedir?: string };
  /** The OS keychain is the default. If it cannot be read before a new native write,
   * the session uses the private per-app file without attempting the write.
   * Pass false to disable keychain access. */
  keychain?: CliAuthKeychain | false;
  fetch?: typeof fetch;
  /** Defaults to writing the verification URI and user code to stderr. */
  promptDevice?: (prompt: DevicePrompt) => void;
  openBrowser?: (url: string) => void | Promise<void>;
  /** Report incomplete revocation or outstanding native keychain cleanup during login
   * or token retrieval. Outstanding grants (including unreadable keychain sessions)
   * and native keys are saved for retry. Login reports each distinct warning at most once.
   * Defaults to stderr. Logout reports failures by throwing. */
  onRevocationWarning?: (warning: CliAuthError) => void;
  /** Resolve account identity with the app's authenticated account API.
   * The login result uses null when no resolver is supplied. */
  resolveAccount?: (input: { issuer: string; accessToken: string; signal?: AbortSignal }) =>
    Promise<string | null>;
}

export interface CliLoginOptions extends OAuthClient {
  /** OAuth scope tokens, e.g. "memotron:read". */
  scopes: readonly string[];
  flow: "device" | "browser";
  signal?: AbortSignal;
}

export interface CliLoginResult {
  account: string | null;
  scopes: readonly string[];
}

export interface CliAuth {
  /** The result is safe to serialize for --json output. Cancellation before the
   * replacement commits leaves the previous session unchanged. */
  login(options: CliLoginOptions): Promise<CliLoginResult>;
  /** Keep the returned token private and use it only for authentication.
   * After a 401, supply the rejected token to refresh before one retry.
   * A token outside the current session's latest rotation yields session_changed. */
  getAccessToken(options?: { rejectedToken?: string }): Promise<string>;
  /** Revoke the grant and clear its saved credentials. Safe to call again.
   * Throws revocation_unavailable or revocation_unsupported for incomplete
   * revocation. An unreadable keychain keeps the profile so you can unlock it and retry.
   * A missing keychain entry is cleared. Retryable bearer revocation keeps the profile for cleanup only.
   * With revoke: false, only remove local credentials. Both modes retain outstanding native keys
   * for retry and report keychain_cleanup_incomplete or include it in the revocation error message. */
  logout(options?: { revoke?: boolean }): Promise<void>;
}

function loginRequired(): CliAuthError {
  return new CliAuthError("login_required", "Sign in again to use this CLI.");
}

function writeDevicePrompt({ verificationUri, userCode }: DevicePrompt): void {
  process.stderr.write(`Open ${verificationUri} and enter the code ${userCode}.\n`);
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}

function sameGrant(previous: Session, next: Session): boolean {
  if (previous.issuer !== next.issuer || previous.clientId !== next.clientId) return false;
  return previous.refreshToken !== undefined
    ? previous.refreshToken === next.refreshToken
    : previous.accessToken === next.accessToken;
}

const revocationWarnings = {
  revocation_unavailable: "The issuer could not complete access token revocation. The bearer may stay valid until it expires.",
  revocation_unsupported: "The issuer does not support access token revocation. The bearer may stay valid until it expires.",
};

type RevocationWarning = keyof typeof revocationWarnings;
const unreadableSession = () => new CliAuthError(
  "revocation_unavailable", "The previous keychain session could not be read. Its OAuth grant may remain active.",
);

function sameBearer(a: CleanupBearer, b: CleanupBearer): boolean {
  return a.issuer === b.issuer && a.clientId === b.clientId && a.accessToken === b.accessToken;
}

function revocationError(warning?: RevocationWarning): CliAuthError | undefined {
  if (warning) return new CliAuthError(warning, revocationWarnings[warning]);
}

function checkCancellation(signal?: AbortSignal): void {
  if (signal?.aborted) throw new CliAuthError("cancelled", "OAuth login cancelled.");
}

function unsupportedRevocation(error: unknown): boolean {
  return error instanceof OAuthRequestError && error.status === 400 && error.code === "unsupported_token_type";
}

async function revokeBearers(
  fetcher: typeof fetch,
  endpoints: OAuthEndpoints,
  grant: CleanupGrant,
  throwActiveFailure = false,
) {
  const { issuer, clientId, accessToken, cleanupBearers = [] } = grant;
  const active = accessToken === undefined ? undefined : { issuer, clientId, accessToken };
  const bearers = active ? [active, ...cleanupBearers] : cleanupBearers;
  const failedBearers: CleanupBearer[] = [];
  let warning: RevocationWarning | undefined;
  for (const bearer of bearers) {
    let revokeEndpoint: URL | undefined;
    try {
      const resolved = bearer.issuer === issuer ? endpoints : await discover(fetcher, bearer.issuer);
      revokeEndpoint = resolved.revoke;
      await revokeToken(fetcher, revokeEndpoint, bearer.clientId, bearer.accessToken, "access_token");
    } catch (error) {
      if (revokeEndpoint && unsupportedRevocation(error)) {
        warning ??= "revocation_unsupported";
      } else {
        if (bearer === active && throwActiveFailure) throw error;
        failedBearers.push(bearer);
        warning = "revocation_unavailable";
      }
    }
  }
  return { warning, failedBearers };
}

async function revokeSession(
  fetcher: typeof fetch,
  endpoints: OAuthEndpoints,
  session: Session,
) {
  if (session.refreshToken) {
    await revokeToken(fetcher, endpoints.revoke, session.clientId, session.refreshToken, "refresh_token");
  }
  return revokeBearers(fetcher, endpoints, session, !session.refreshToken && !session.refreshPending);
}

function keepFailedBearers(pending: Session, failedBearers: CleanupBearer[]): Session {
  return {
    ...pending,
    refreshToken: undefined,
    cleanupBearers: failedBearers.filter((bearer) => !sameBearer(bearer, pending)),
  };
}

function reportWarning(warning: CliAuthError, report?: CliAuthOptions["onRevocationWarning"]): void {
  if (report) {
    try {
      report(warning);
      return;
    } catch {
      // Report the warning on stderr if the caller's reporter fails.
    }
  }
  process.stderr.write(`${warning.message}\n`);
}

function withCleanupError(error: CliAuthError, cleanup?: CliAuthError): CliAuthError {
  return cleanup ? new CliAuthError(error.code, `${error.message} ${cleanup.message}`) : error;
}

/**
 * Create the OAuth client for one app. Processes sharing its CLI-13
 * credential path serialize operations that could spend its refresh token.
 *
 * @example
 * const auth = createCliAuth({ appName: "my-app" });
 * const result = await auth.login({
 *   issuer: "https://auth.example.com",
 *   clientId: "my-app-cli",
 *   resource: "https://api.example.com",
 *   scopes: ["memotron:read"],
 *   flow: "device",
 * });
 * // Return result from a JSON login command. Keep getAccessToken() private.
 */
export function createCliAuth(options: CliAuthOptions): CliAuth {
  const store = createSessionStore(options.appName, options.paths, options.keychain);
  const fetcher = options.fetch ?? globalThis.fetch;

  async function stageExchange(
    exchange: OAuthTokenExchange,
    client: OAuthClient,
    scopes: string[],
    buildSession: (tokens: OAuthTokens) => Session,
    reportCleanup: ReportCleanup,
    previousRefreshToken?: string,
  ): Promise<{ id?: string; session?: Session; error?: unknown }> {
    let session: Session | undefined;
    let error: unknown;
    try {
      session = buildSession(tokenResponse(exchange, scopes, { previousRefreshToken }));
    } catch (invalidResponse) {
      error = invalidResponse;
    }
    const grant = session ?? { issuer: client.issuer, clientId: client.clientId, ...recognizableCredentials(exchange.data, previousRefreshToken) };
    if (!grant.accessToken && !grant.refreshToken) return { error };
    const write = () => store.stage(grant, { preserveBackend: previousRefreshToken !== undefined });
    try {
      return { id: await write(), session, error };
    } catch (storageError) {
      try {
        return { id: await write(), error: storageError };
      } catch {
        reportCleanup(new CliAuthError("revocation_unavailable", "The exchanged OAuth credentials could not be saved for cleanup."));
        return { error: storageError };
      }
    }
  }

  async function revokeStagedGrants(ids: string[], active?: Session, known?: { issuer: string; endpoints: OAuthEndpoints }) {
    let warning: RevocationWarning | undefined;
    for (const id of ids) {
      try {
        const grant = await store.readStaged(id);
        if (!grant) {
          await store.saveStaged(id);
          continue;
        }
        const { issuer, clientId } = grant;
        if (active?.issuer === issuer && active.clientId === clientId) {
          if (grant.refreshToken === active.refreshToken) grant.refreshToken = undefined;
        }
        if (active) {
          const protectedBearers = [active, ...(active.cleanupBearers ?? [])];
          const isProtected = (bearer: CleanupBearer) => protectedBearers.some((saved) => sameBearer(saved, bearer));
          if (grant.accessToken && isProtected({ issuer, clientId, accessToken: grant.accessToken })) grant.accessToken = undefined;
          grant.cleanupBearers = grant.cleanupBearers?.filter((bearer) => !isProtected(bearer));
        }
        let refreshToken = grant.refreshToken;
        if (!refreshToken && !grant.accessToken && !grant.cleanupBearers?.length) {
          await store.saveStaged(id);
          continue;
        }
        const endpoints = known?.issuer === issuer ? known.endpoints : await discover(fetcher, issuer);
        if (refreshToken) {
          try {
            await revokeToken(fetcher, endpoints.revoke, clientId, refreshToken, "refresh_token");
            refreshToken = undefined;
          } catch (error) {
            if (unsupportedRevocation(error)) {
              refreshToken = undefined;
              warning ??= "revocation_unsupported";
            } else warning = "revocation_unavailable";
          }
        }
        const outcome = await revokeBearers(fetcher, endpoints, grant);
        if (outcome.warning === "revocation_unavailable") warning = outcome.warning;
        else warning ??= outcome.warning;
        await store.saveStaged(id, refreshToken || outcome.failedBearers.length ? {
          issuer, clientId, refreshToken, cleanupBearers: outcome.failedBearers,
        } : undefined, true);
      } catch {
        warning = "revocation_unavailable";
      }
    }
    return warning;
  }

  async function withSessionWarnings<T>(
    operation: (reportCleanup: ReportCleanup) => Promise<T>,
    reported?: Set<string>,
  ): Promise<T> {
    const warnings: CliAuthError[] = [];
    const reportCleanup: ReportCleanup = (warning) => { warnings.push(warning); };
    try {
      return await store.lock(() => operation(reportCleanup), reportCleanup);
    } finally {
      for (const warning of warnings) {
        const key = `${warning.code}:${warning.message}`;
        if (reported?.has(key)) continue;
        reported?.add(key);
        reportWarning(warning, options.onRevocationWarning);
      }
    }
  }

  async function loadForSessionChange() {
    try {
      const stored = await store.load();
      if (stored) return { ...stored, keychainUnreadable: false };
    } catch (error) {
      if (!(error instanceof KeychainAccessError)) throw error;
      // A readable keychain can still hold a replacement for a missing entry.
      return { session: undefined, profile: undefined, keychainUnreadable: !error.entryMissing };
    }
  }

  async function revokeSavedSession(
    { profile, session }: { profile: CredentialProfile; session: Session },
    endpoints: OAuthEndpoints,
  ) {
    const pending: Session = { ...session, refreshPending: true };
    // Persist before revocation so an interrupted logout or replacement cannot return a revoked bearer.
    const pendingProfile = session.refreshPending ? profile : await store.update(profile, pending);
    const outcome = await revokeSession(fetcher, endpoints, session);
    if (outcome.warning === "revocation_unavailable" && (session.refreshToken || session.cleanupBearers?.length)) {
      await store.update(pendingProfile, keepFailedBearers(pending, outcome.failedBearers));
    }
    return outcome;
  }

  return {
    async login({ issuer, clientId, resource, scopes, flow, signal }) {
      if (typeof clientId !== "string" || !clientId.trim() || /[\u0000-\u001f\u007f]/u.test(clientId) ||
          (resource !== undefined && (typeof resource !== "string" || /[\s#]/u.test(resource) || !URL.canParse(resource))) ||
          !isScopes(scopes) || !scopes.length || (flow !== "device" && flow !== "browser")) {
        throw new CliAuthError("invalid_login_options", "Invalid OAuth login options.");
      }
      store.checkProfile();
      const client = { issuer, clientId, resource };
      const endpoints = await discover(fetcher, issuer, signal);
      const grant: GrantOptions = { client, scopes: [...new Set(scopes)], fetcher, endpoints, signal };
      const reported = new Set<string>();
      const handleExchange = (send: () => Promise<OAuthTokenExchange>) => withSessionWarnings(async (reportCleanup) => {
        const exchange = await send();
        const { id, session, error } = await stageExchange(exchange, client, [...grant.scopes],
          (tokens) => ({ ...client, ...tokens, account: null }), reportCleanup);
        let previous: Awaited<ReturnType<typeof loadForSessionChange>> = undefined;
        let previousRead = false;
        let priorEndpoints: OAuthEndpoints | undefined;
        try {
          previous = await loadForSessionChange();
          previousRead = true;
          checkCancellation(signal);
          if (error || !session || !id) throw error;
          if (options.resolveAccount) {
            try {
              const account = await options.resolveAccount({ issuer, accessToken: session.accessToken, signal });
              if (account !== null && (typeof account !== "string" || includesCredential(account, session))) throw new Error();
              session.account = account;
            } catch {
              checkCancellation(signal);
              throw new CliAuthError("account_lookup_failed", "Could not resolve the CLI OAuth account.");
            }
            checkCancellation(signal);
          }
          const previousSession = previous?.session;
          const shared = previousSession !== undefined && sameGrant(previousSession, session);
          if (previousSession && !shared && previousSession.issuer !== issuer) {
            priorEndpoints = await discover(fetcher, previousSession.issuer, signal).catch(() => undefined);
            checkCancellation(signal);
          }
          if (previousSession?.cleanupBearers) session.cleanupBearers = [...previousSession.cleanupBearers];
          if (shared) {
            const { issuer, clientId, accessToken } = previousSession;
            session.cleanupBearers ??= [];
            const superseded = { issuer, clientId, accessToken };
            if (accessToken !== session.accessToken && !session.cleanupBearers.some((bearer) => sameBearer(bearer, superseded))) {
              session.cleanupBearers.push(superseded);
            }
          }
          if (session.account !== null || session.cleanupBearers) await store.saveStaged(id, session);
          checkCancellation(signal);
          const retainPrevious = previous?.keychainUnreadable || (previousSession !== undefined && !shared);
          await store.install(id, { retainPrevious, signal });
        } catch (loginError) {
          if (id) {
            const warning = !previousRead || previous?.keychainUnreadable ? "revocation_unavailable" :
              await revokeStagedGrants([id], previous?.session, { issuer, endpoints });
            if (warning) reportCleanup(new CliAuthError(
              warning, "The issuer could not revoke all credentials from the unsuccessful OAuth login.",
            ));
          }
          throw loginError;
        }
        const warning = revocationError(await revokeStagedGrants(store.pendingIds(), session,
          priorEndpoints && previous?.session ? { issuer: previous.session.issuer, endpoints: priorEndpoints } : { issuer, endpoints }));
        if (previous && !previous.session && !previous.keychainUnreadable) reportCleanup(unreadableSession());
        if (warning) reportCleanup(warning);
        return { account: session.account, scopes: session.scopes };
      }, reported);
      return flow === "device" ? deviceGrant(grant, options.promptDevice ?? writeDevicePrompt, handleExchange) :
        browserGrant(grant, options.openBrowser ?? openSystemBrowser, handleExchange);
    },

    getAccessToken({ rejectedToken } = {}) {
      return withSessionWarnings(async (reportCleanup) => {
        const stored = await store.load();
        if (!stored || stored.session.refreshPending) throw loginRequired();
        const { session, profile } = stored;
        if (rejectedToken !== undefined && rejectedToken !== session.accessToken &&
            (!isBearer(rejectedToken) || tokenHash(rejectedToken) !== session.previousAccessTokenHash)) {
          throw new CliAuthError("session_changed", "The rejected token no longer matches the saved OAuth session.");
        }
        if (Date.now() < session.refreshAfter && session.accessToken !== rejectedToken) return session.accessToken;
        async function clearUnrenewableSession(currentProfile: CredentialProfile, endpoints?: OAuthEndpoints): Promise<never> {
          const pending: Session = { ...session, refreshToken: undefined, refreshPending: true };
          await store.update(currentProfile, pending);
          let outcome: Awaited<ReturnType<typeof revokeSession>>;
          try {
            const resolved = endpoints ?? await discover(fetcher, session.issuer);
            outcome = await revokeSession(fetcher, resolved, { ...pending, cleanupBearers: undefined });
          } catch {
            throw loginRequired();
          }
          if (outcome.warning !== "revocation_unavailable" && !pending.cleanupBearers?.length) {
            await store.clear();
          }
          throw loginRequired();
        }
        if (!session.refreshToken) return clearUnrenewableSession(profile);
        const endpoints = await discover(fetcher, session.issuer);
        // Losing a rotation response is ambiguous. Record that fact before
        // sending the request so a later process cannot replay the old token.
        const pendingProfile = await store.update(profile, { ...session, refreshPending: true });
        const requestedAt = Date.now();
        let data: Record<string, unknown>;
        try {
          data = await postTokenForm(fetcher, endpoints.token, clientForm(session, {
            grant_type: "refresh_token",
            refresh_token: session.refreshToken,
          }));
        } catch (error) {
          if (error instanceof OAuthRequestError && error.status !== undefined) {
            if (error.code === "invalid_grant" && error.status === 400) return clearUnrenewableSession(pendingProfile, endpoints);
            if (error.code === "temporarily_unavailable" ||
                (error.status >= 400 && error.status < 500 && error.code !== "http_error" && error.code !== "invalid_grant")) {
              await store.update(pendingProfile, session);
            }
          }
          throw error;
        }
        const { id, session: replacement, error } = await stageExchange({ data, requestedAt }, session, session.scopes,
          (tokens) => ({
            ...session, ...tokens,
            previousAccessTokenHash: tokens.accessToken === session.accessToken
              ? session.previousAccessTokenHash : tokenHash(session.accessToken),
          }), reportCleanup, session.refreshToken);
        try {
          if (error || !id || !replacement) throw error;
          await store.install(id);
        } catch (refreshError) {
          if (id) {
            const warning = revocationError(await revokeStagedGrants([id], undefined, { issuer: session.issuer, endpoints }));
            if (warning) reportCleanup(warning);
          }
          throw refreshError;
        }
        return replacement.accessToken;
      });
    },

    async logout({ revoke = true } = {}) {
      let cleanup: CliAuthError | undefined;
      try {
        await store.lock(async () => {
          let warning: CliAuthError | undefined;
          if (revoke !== false) {
            const stored = await loadForSessionChange();
            if (stored?.session) {
              const endpoints = await discover(fetcher, stored.session.issuer);
              const outcome = await revokeSavedSession(stored, endpoints);
              warning = revocationError(outcome.warning);
              if (warning?.code === "revocation_unavailable") throw warning;
            } else if (stored?.keychainUnreadable) {
              throw new CliAuthError(
                "revocation_unavailable",
                "The keychain session could not be read. Unlock the keychain and retry logout, or remove local credentials with logout({ revoke: false }).",
              );
            } else if (stored) {
              warning = unreadableSession();
            }
            const pending = revocationError(await revokeStagedGrants(store.pendingIds(), stored?.session));
            if (pending?.code === "revocation_unavailable") {
              await store.clear();
              throw pending;
            }
            warning ??= pending;
          }
          await store.clear({ pending: revoke === false });
          if (warning) throw new CliAuthError(warning.code, `The local OAuth session was cleared. ${warning.message}`);
        }, (warning) => { cleanup = warning; });
      } catch (error) {
        if (error instanceof CliAuthError) throw withCleanupError(error, cleanup);
        throw error;
      }
      if (cleanup) throw cleanup;
    },
  };
}
