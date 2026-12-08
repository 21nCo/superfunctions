import { createHash } from "node:crypto";
import { browserGrant, openSystemBrowser } from "./browser.js";
import { deviceGrant, type DevicePrompt, type GrantOptions } from "./device.js";
import {
  CliAuthError, OAuthRequestError, clientForm, discover, includesCredential, isBearer, isScopes, postForm,
  revokeToken, tokenResponse, type OAuthClient, type OAuthCredentials, type OAuthEndpoints,
} from "./oauth.js";
import { createSessionStore, KeychainAccessError, type CliAuthKeychain, type Session } from "./session-store.js";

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
  /** Report incomplete revocation or keychain cleanup after replacing a session. Defaults to stderr. */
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
   * Throws revocation_unavailable or revocation_unsupported after removing the
   * profile for an inaccessible or unsupported session. With revoke: false,
   * only remove local credentials. Both modes report a failed native delete as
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
  revocation_unavailable: "The previous keychain session could not be read. Its OAuth grant may remain active.",
  revocation_unsupported: "The issuer could not revoke the previous access-only OAuth grant. It may remain active.",
};

type RevocationWarning = keyof typeof revocationWarnings;

async function revokeSession(
  fetcher: typeof fetch,
  endpoints: OAuthEndpoints,
  session: OAuthCredentials & Pick<OAuthClient, "clientId">,
): Promise<"revocation_unsupported" | undefined> {
  if (session.refreshToken) {
    await revokeToken(fetcher, endpoints.revoke, session.clientId, session.refreshToken, "refresh_token");
  }
  try {
    await revokeToken(fetcher, endpoints.revoke, session.clientId, session.accessToken, "access_token");
  } catch (error) {
    // Access-token cleanup is best effort once refresh has been revoked.
    if (session.refreshToken) return;
    if (error instanceof OAuthRequestError && error.status === 400 && error.code === "unsupported_token_type") {
      return "revocation_unsupported";
    }
    throw error;
  }
}

function reportLoginWarning(warning: CliAuthError, report?: CliAuthOptions["onRevocationWarning"]): void {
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

  async function loadForSessionChange() {
    try {
      const stored = await store.load();
      if (stored) return { session: stored.session, forceFile: false };
    } catch (error) {
      if (!(error instanceof KeychainAccessError)) throw error;
      // A readable keychain can still hold a replacement for a missing entry.
      return { session: undefined, forceFile: !error.entryMissing };
    }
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
      const revokeInvalidGrant = (credentials: OAuthCredentials) =>
        revokeSession(fetcher, endpoints, { clientId, ...credentials }).catch(() => undefined);
      const tokens = await tokenResponse(exchange, grant.scopes, { revokeInvalidGrant });
      const session: Session = { ...client, ...tokens, account: null };
      let warnings: { revocation: RevocationWarning | undefined; cleanup: CliAuthError | undefined };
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
        warnings = await store.lock(async () => {
          if (signal?.aborted) throw new CliAuthError("cancelled", "OAuth login cancelled.");
          const previous = await loadForSessionChange();
          const previousSession = previous?.session;
          let revocation: RevocationWarning | undefined;
          if (previous && !previousSession) revocation = "revocation_unavailable";
          if (previousSession && !sameGrant(previousSession, session)) {
            const previousEndpoints = previousSession.issuer === issuer
              ? endpoints : await discover(fetcher, previousSession.issuer, signal);
            revocation = await revokeSession(fetcher, previousEndpoints, previousSession);
          }
          const cleanup = await store.replace(session, { forceFile: previous?.forceFile });
          return { revocation, cleanup };
        });
      } catch (error) {
        await revokeInvalidGrant(tokens);
        throw error;
      }
      const { revocation, cleanup } = warnings;
      if (revocation) {
        reportLoginWarning(new CliAuthError(revocation, revocationWarnings[revocation]), options.onRevocationWarning);
      }
      if (cleanup) reportLoginWarning(cleanup, options.onRevocationWarning);
      return { account: session.account, scopes: session.scopes };
    },

    getAccessToken({ rejectedToken } = {}) {
      return store.lock(async () => {
        const stored = await store.load();
        if (!stored || stored.session.refreshPending) throw loginRequired();
        const { session, profile } = stored;
        if (rejectedToken !== undefined && rejectedToken !== session.accessToken &&
            (!isBearer(rejectedToken) || tokenHash(rejectedToken) !== session.previousAccessTokenHash)) {
          throw new CliAuthError("session_changed", "The rejected token no longer matches the saved OAuth session.");
        }
        if (Date.now() < session.refreshAfter && session.accessToken !== rejectedToken) return session.accessToken;
        if (!session.refreshToken) {
          await store.clear();
          throw loginRequired();
        }
        const endpoints = await discover(fetcher, session.issuer);
        // Losing a rotation response is ambiguous. Record that fact before
        // sending the request so a later process cannot replay the old token.
        const pendingProfile = await store.update(profile, { ...session, refreshPending: true });
        const requestedAt = Date.now();
        let data: Record<string, unknown>;
        try {
          data = await postForm(fetcher, endpoints.token, clientForm(session, {
            grant_type: "refresh_token",
            refresh_token: session.refreshToken,
          }));
        } catch (error) {
          if (error instanceof OAuthRequestError && error.code === "invalid_grant" && error.status === 400) {
            await store.clear();
            throw loginRequired();
          }
          throw error;
        }
        const tokens = await tokenResponse({ data, requestedAt }, session.scopes, { previousRefreshToken: session.refreshToken });
        const previousAccessTokenHash = tokens.accessToken === session.accessToken
          ? session.previousAccessTokenHash : tokenHash(session.accessToken);
        await store.update(pendingProfile, { ...session, ...tokens, previousAccessTokenHash });
        return tokens.accessToken;
      });
    },

    logout({ revoke = true } = {}) {
      return store.lock(async () => {
        let warning: RevocationWarning | undefined;
        if (revoke !== false) {
          const stored = await loadForSessionChange();
          if (stored === undefined) return;
          if (stored.session) {
            const { session } = stored;
            const endpoints = await discover(fetcher, session.issuer);
            warning = await revokeSession(fetcher, endpoints, session);
          } else {
            warning = "revocation_unavailable";
          }
        }
        const cleanup = await store.clear();
        if (warning) {
          const message = `The local OAuth profile was removed. ${revocationWarnings[warning]}`;
          throw new CliAuthError(warning, cleanup ? `${message} ${cleanup.message}` : message);
        }
        if (cleanup) throw cleanup;
      });
    },
  };
}
