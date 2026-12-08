import { createHash } from "node:crypto";
import type { CredentialProfile } from "../credentials.js";
import { browserGrant, openSystemBrowser } from "./browser.js";
import { deviceGrant, type DevicePrompt, type GrantOptions } from "./device.js";
import {
  CliAuthError, OAuthRequestError, clientForm, discover, includesCredential, isBearer, isScopes, postForm,
  revokeToken, tokenResponse, type OAuthClient, type OAuthCredentials, type OAuthEndpoints,
} from "./oauth.js";
import {
  createSessionStore, KeychainAccessError, type CleanupBearer, type CliAuthKeychain, type ReportCleanup, type Session,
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
  /** The OS keychain is the default. Pass false to use the per-app file. */
  keychain?: CliAuthKeychain | false;
  fetch?: typeof fetch;
  /** Defaults to writing the verification URI and user code to stderr. */
  promptDevice?: (prompt: DevicePrompt) => void;
  openBrowser?: (url: string) => void | Promise<void>;
  /** Report incomplete revocation or native keychain cleanup during login or refresh.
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
  /** The result is safe to serialize for --json output. */
  login(options: CliLoginOptions): Promise<CliLoginResult>;
  /** Keep the returned token private and use it only for authentication.
   * After a 401, supply the rejected token to refresh before one retry.
   * A token outside the current session's latest rotation yields session_changed. */
  getAccessToken(options?: { rejectedToken?: string }): Promise<string>;
  /** Revoke the grant and clear its saved credentials. Safe to call again.
   * Throws revocation_unavailable or revocation_unsupported for incomplete
   * revocation. An unreadable keychain keeps the profile so you can unlock it and retry.
   * A missing keychain entry is cleared. Retryable bearer revocation keeps the profile for cleanup only.
   * With revoke: false, only remove local credentials. Both modes report a failed native delete as
   * keychain_cleanup_incomplete, or include it in the revocation error message. */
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

function bearerFor({ issuer, clientId, accessToken }: Session, token = accessToken): CleanupBearer {
  return { issuer, clientId, accessToken: token };
}

function sameBearer(a: CleanupBearer, b: CleanupBearer): boolean {
  return a.issuer === b.issuer && a.clientId === b.clientId && a.accessToken === b.accessToken;
}

function revocationError(warning?: RevocationWarning): CliAuthError | undefined {
  if (warning) return new CliAuthError(warning, revocationWarnings[warning]);
}

async function revokeBearers(
  fetcher: typeof fetch,
  endpoints: OAuthEndpoints,
  session: Session,
  includeActive: boolean,
) {
  const active = bearerFor(session);
  const retained = session.cleanupBearers ?? [];
  const bearers = includeActive ? [active, ...retained] : retained;
  const failedBearers: CleanupBearer[] = [];
  let warning: RevocationWarning | undefined;
  for (const bearer of bearers) {
    let revokeEndpoint: URL | undefined;
    try {
      const resolved = bearer.issuer === session.issuer ? endpoints : await discover(fetcher, bearer.issuer);
      revokeEndpoint = resolved.revoke;
      await revokeToken(fetcher, revokeEndpoint, bearer.clientId, bearer.accessToken, "access_token");
    } catch (error) {
      if (revokeEndpoint && error instanceof OAuthRequestError && error.status === 400 && error.code === "unsupported_token_type") {
        warning ??= "revocation_unsupported";
      } else {
        if (bearer === active && !session.refreshToken && !session.refreshPending) throw error;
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
  return revokeBearers(fetcher, endpoints, session, true);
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

  async function revokeExchangedCredentials(
    endpoints: OAuthEndpoints, clientId: string, { accessToken, refreshToken }: Partial<OAuthCredentials>,
  ): Promise<Partial<OAuthCredentials>> {
    const failed: Partial<OAuthCredentials> = {};
    if (refreshToken) {
      await revokeToken(fetcher, endpoints.revoke, clientId, refreshToken, "refresh_token")
        .catch(() => { failed.refreshToken = refreshToken; });
    }
    if (accessToken) {
      await revokeToken(fetcher, endpoints.revoke, clientId, accessToken, "access_token")
        .catch(() => { failed.accessToken = accessToken; });
    }
    return failed;
  }

  async function withSessionWarnings<T>(operation: (reportCleanup: ReportCleanup) => Promise<T>): Promise<T> {
    const warnings: CliAuthError[] = [];
    try {
      return await store.lock(() => operation((warning) => {
        if (warning) warnings.push(warning);
      }));
    } finally {
      for (const warning of warnings) reportWarning(warning, options.onRevocationWarning);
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
    reportCleanup: ReportCleanup,
  ) {
    const pending: Session = { ...session, refreshPending: true };
    // Persist before revocation so an interrupted logout or replacement cannot return a revoked bearer.
    const pendingProfile = session.refreshPending ? profile : await store.update(profile, pending, reportCleanup);
    const outcome = await revokeSession(fetcher, endpoints, session);
    if (outcome.warning === "revocation_unavailable" && (session.refreshToken || session.cleanupBearers?.length)) {
      await store.update(pendingProfile, keepFailedBearers(pending, outcome.failedBearers), reportCleanup);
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
      const exchange = flow === "device" ? await deviceGrant(grant, options.promptDevice ?? writeDevicePrompt) :
        await browserGrant(grant, options.openBrowser ?? openSystemBrowser);
      // Clean up grants that cannot be installed without hiding the login error.
      const revokeInvalidGrant = async (credentials: Partial<OAuthCredentials>) => {
        const failed = await revokeExchangedCredentials(endpoints, clientId, credentials);
        if (failed.accessToken || failed.refreshToken) {
          reportWarning(new CliAuthError(
            "revocation_unavailable", "The issuer could not revoke all credentials from the unsuccessful OAuth login.",
          ), options.onRevocationWarning);
        }
      };
      const tokens = await tokenResponse(exchange, grant.scopes, { revokeInvalidGrant });
      const session: Session = { ...client, ...tokens, account: null };
      let revocation: CliAuthError | undefined;
      try {
        if (options.resolveAccount) {
          try {
            const account = await options.resolveAccount({ issuer, accessToken: tokens.accessToken, signal });
            if (account !== null && (typeof account !== "string" || includesCredential(account, tokens))) {
              throw new Error();
            }
            session.account = account;
          } catch {
            throw new CliAuthError("account_lookup_failed", "Could not resolve the CLI OAuth account.");
          }
        }
        await withSessionWarnings(async (reportCleanup) => {
          if (signal?.aborted) throw new CliAuthError("cancelled", "OAuth login cancelled.");
          const previous = await loadForSessionChange();
          const previousSession = previous?.session;
          if (previous && !previousSession) revocation = unreadableSession();
          if (previous?.profile && previousSession) {
            const previousEndpoints = previousSession.issuer === issuer
              ? endpoints : await discover(fetcher, previousSession.issuer, signal);
            const { warning, failedBearers } = sameGrant(previousSession, session)
              ? await revokeBearers(fetcher, previousEndpoints, previousSession, false)
              : await revokeSavedSession({ profile: previous.profile, session: previousSession }, previousEndpoints, reportCleanup);
            revocation = revocationError(warning);
            if (failedBearers.length) session.cleanupBearers = failedBearers;
          }
          await store.replace(session, reportCleanup, { forceFile: previous?.keychainUnreadable });
        });
      } catch (error) {
        await revokeInvalidGrant(tokens);
        throw error;
      }
      if (revocation) {
        reportWarning(revocation, options.onRevocationWarning);
      }
      return { account: session.account, scopes: session.scopes };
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
          const pendingProfile = await store.update(currentProfile, pending, reportCleanup);
          let outcome: Awaited<ReturnType<typeof revokeSession>>;
          try {
            const resolved = endpoints ?? await discover(fetcher, session.issuer);
            outcome = await revokeSession(fetcher, resolved, pending);
          } catch {
            throw loginRequired();
          }
          if (outcome.warning !== "revocation_unavailable") {
            reportCleanup(await store.clear());
          } else if (pending.cleanupBearers?.length) {
            // The earlier write already preserved the pending session for another attempt.
            await store.update(pendingProfile, keepFailedBearers(pending, outcome.failedBearers), reportCleanup)
              .catch(() => undefined);
          }
          throw loginRequired();
        }
        if (!session.refreshToken) return clearUnrenewableSession(profile);
        const endpoints = await discover(fetcher, session.issuer);
        // Losing a rotation response is ambiguous. Record that fact before
        // sending the request so a later process cannot replay the old token.
        const pendingProfile = await store.update(profile, { ...session, refreshPending: true }, reportCleanup);
        const requestedAt = Date.now();
        let data: Record<string, unknown>;
        try {
          data = await postForm(fetcher, endpoints.token, clientForm(session, {
            grant_type: "refresh_token",
            refresh_token: session.refreshToken,
          }));
        } catch (error) {
          if (error instanceof OAuthRequestError && error.status !== undefined) {
            if (error.code === "invalid_grant" && error.status === 400) return clearUnrenewableSession(pendingProfile, endpoints);
            if (error.code === "temporarily_unavailable" ||
                (error.status >= 400 && error.status < 500 && error.code !== "http_error" && error.code !== "invalid_grant")) {
              await store.update(pendingProfile, session, reportCleanup);
            }
          }
          throw error;
        }
        async function cleanUpRotation(credentials: Partial<OAuthCredentials>) {
          const failed = await revokeExchangedCredentials(endpoints, session.clientId, credentials);
          if (!failed.accessToken && !failed.refreshToken) return;
          // Retain the old bearer as well: some issuers revoke only the token they were given.
          const cleanupBearers = [...(session.cleanupBearers ?? [])];
          if (failed.accessToken && failed.accessToken !== session.accessToken) {
            const bearer = bearerFor(session, failed.accessToken);
            if (!cleanupBearers.some((existing) => sameBearer(existing, bearer))) cleanupBearers.push(bearer);
          }
          try {
            await store.update(pendingProfile, {
              ...session, refreshPending: true,
              refreshToken: failed.refreshToken ?? session.refreshToken,
              cleanupBearers,
            }, reportCleanup);
          } catch {
            reportCleanup(new CliAuthError("revocation_unavailable", "The issuer could not revoke the rotated credentials, and they could not be saved for retry."));
          }
        }
        const tokens = await tokenResponse({ data, requestedAt }, session.scopes, {
          previousRefreshToken: session.refreshToken,
          revokeInvalidGrant: cleanUpRotation,
        });
        const previousAccessTokenHash = tokens.accessToken === session.accessToken
          ? session.previousAccessTokenHash : tokenHash(session.accessToken);
        try {
          // Stage a new keychain entry so a failed final write leaves the pending one readable.
          await store.replace({ ...session, ...tokens, previousAccessTokenHash }, reportCleanup, { preserveBackend: true });
        } catch (error) {
          await cleanUpRotation(tokens);
          throw error;
        }
        return tokens.accessToken;
      });
    },

    logout({ revoke = true } = {}) {
      return store.lock(async () => {
        let warning: CliAuthError | undefined;
        let cleanup: CliAuthError | undefined;
        const reportCleanup: ReportCleanup = (next) => { cleanup ??= next; };
        if (revoke !== false) {
          const stored = await loadForSessionChange();
          if (stored === undefined) return;
          if (stored.session) {
            const { session } = stored;
            const endpoints = await discover(fetcher, session.issuer);
            try {
              const outcome = await revokeSavedSession(stored, endpoints, reportCleanup);
              warning = revocationError(outcome.warning);
            } catch (error) {
              if (error instanceof CliAuthError) throw withCleanupError(error, cleanup);
              throw error;
            }
            if (warning?.code === "revocation_unavailable") {
              throw withCleanupError(warning, cleanup);
            }
          } else if (stored.keychainUnreadable) {
            throw new CliAuthError(
              "revocation_unavailable",
              "The keychain session could not be read. Unlock the keychain and retry logout, or remove local credentials with logout({ revoke: false }).",
            );
          } else {
            warning = unreadableSession();
          }
        }
        reportCleanup(await store.clear());
        if (warning) {
          const message = `The local OAuth profile was removed. ${warning.message}`;
          throw withCleanupError(new CliAuthError(warning.code, message), cleanup);
        }
        if (cleanup) throw cleanup;
      });
    },
  };
}
