import { createHash } from "node:crypto";
import { browserGrant, openSystemBrowser } from "./browser.js";
import { deviceGrant, type DevicePrompt, type GrantOptions } from "./device.js";
import {
  CliAuthError, OAuthRequestError, clientForm, discover, isBearer, isScopes, postForm, revokeToken, tokenResponse,
  type OAuthClient, type OAuthEndpoints,
} from "./oauth.js";
import { createSessionStore, type CliAuthKeychain, type Session } from "./session-store.js";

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
   * Pass revoke: false to clear local credentials when the issuer is unavailable. */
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

async function revokeSession(fetcher: typeof fetch, endpoints: OAuthEndpoints, session: Session): Promise<void> {
  if (session.refreshToken) {
    await revokeToken(fetcher, endpoints.revoke, session.clientId, session.refreshToken, "refresh_token");
  }
  try {
    await revokeToken(fetcher, endpoints.revoke, session.clientId, session.accessToken, "access_token");
  } catch (error) {
    if (session.refreshToken ||
        (error instanceof OAuthRequestError && error.status === 400 && error.code === "unsupported_token_type")) {
      // Access-token cleanup is best effort once refresh has been revoked.
      return;
    }
    throw error;
  }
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
      return await store.load();
    } catch (error) {
      // null marks a keychain session whose grant cannot be revoked.
      if (error instanceof CliAuthError && error.code === "keychain_error") return null;
      throw error;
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
      const tokens = flow === "device" ? await deviceGrant(grant, options.promptDevice ?? writeDevicePrompt) :
        await browserGrant(grant, options.openBrowser ?? openSystemBrowser);
      const session: Session = { ...client, ...tokens, account: null };
      try {
        if (options.resolveAccount) {
          try {
            const account = await options.resolveAccount({ issuer, accessToken: tokens.accessToken, signal });
            if ((account !== null && typeof account !== "string") ||
                account === tokens.accessToken || account === tokens.refreshToken) throw new Error();
            session.account = account;
          } catch {
            throw new CliAuthError("account_lookup_failed", "Could not resolve the CLI OAuth account.");
          }
        }
        await store.lock(async () => {
          if (signal?.aborted) throw new CliAuthError("cancelled", "OAuth login cancelled.");
          const previous = await loadForSessionChange();
          if (previous && !sameGrant(previous.session, session)) {
            const previousEndpoints = previous.session.issuer === issuer
              ? endpoints : await discover(fetcher, previous.session.issuer, signal);
            await revokeSession(fetcher, previousEndpoints, previous.session);
          }
          await store.replace(session, { forceFile: previous === null });
        });
      } catch (error) {
        // A grant whose credentials could not be installed should not stay active.
        await revokeSession(fetcher, endpoints, session).catch(() => undefined);
        throw error;
      }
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
        const tokens = tokenResponse(data, session.scopes, requestedAt, session.refreshToken);
        const previousAccessTokenHash = tokens.accessToken === session.accessToken
          ? session.previousAccessTokenHash : tokenHash(session.accessToken);
        await store.update(pendingProfile, { ...session, ...tokens, previousAccessTokenHash });
        return tokens.accessToken;
      });
    },

    logout({ revoke = true } = {}) {
      return store.lock(async () => {
        if (revoke === false) return store.clear();
        const stored = await loadForSessionChange();
        if (stored === null) {
          await store.clear();
          throw new CliAuthError("revocation_unavailable",
            "Local OAuth credentials were cleared. The inaccessible keychain session could not be revoked.");
        }
        if (!stored) return;
        const { session } = stored;
        const endpoints = await discover(fetcher, session.issuer);
        await revokeSession(fetcher, endpoints, session);
        await store.clear();
      });
    },
  };
}
