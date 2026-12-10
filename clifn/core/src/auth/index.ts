import { browserGrant, openSystemBrowser } from "./browser.js";
import { deviceGrant, type DevicePrompt, type GrantOptions } from "./device.js";
import {
  CliAuthError, OAuthRequestError, clientForm, discover, includesCredential, isBearer, isScopes, monotonicMilliseconds, postTokenForm,
  recognizableCredentials, revokeToken, tokenResponse, type OAuthClient, type OAuthEndpoints, type OAuthTokenExchange,
  type OAuthTokens,
} from "./oauth.js";
import { storeError } from "./session-lock.js";
import {
  createSessionStore, KeychainAccessError, tokenHash, type CleanupBearer, type CleanupGrant, type CliAuthKeychain,
  type ReportCleanup, type RetainedBearer, type Session,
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
   * or token retrieval. Saved outstanding grants and native keys are kept for retry.
   * Login reports each distinct warning at most once.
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
   * A missing keychain entry is cleared. Retryable failures keep the outstanding credentials for cleanup only.
   * Throws credential_store_error if revocation completed but journal cleanup could not be saved.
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

function sameGrant(previous: Session, next: Session): boolean {
  if (previous.issuer !== next.issuer || previous.clientId !== next.clientId) return false;
  return previous.refreshToken !== undefined
    ? previous.refreshToken === next.refreshToken
    : previous.accessToken === next.accessToken;
}

/** Longer login output is rejected rather than screened at unbounded cost. */
const maxScreenedText = 4096;

const revocationWarnings = {
  revocation_unavailable: "The issuer could not revoke all OAuth credentials. A bearer may stay valid until it expires.",
  revocation_unsupported: "The issuer does not support revocation for some OAuth credentials. A bearer may stay valid until it expires.",
};

type RevocationWarning = keyof typeof revocationWarnings;
type StagedCleanupGrant = { id: string; grant: CleanupGrant };
/** The installed grant, with the journaled identities of its retained bearers. */
type ProtectedGrant = CleanupGrant & { retained?: readonly RetainedBearer[] };
const unreadableSession = () => new CliAuthError(
  "revocation_unavailable", "The previous keychain session could not be read. Its OAuth grant may remain active.",
);

function sameBearer(a: CleanupBearer, b: CleanupBearer): boolean {
  return a.issuer === b.issuer && a.clientId === b.clientId && a.accessToken === b.accessToken;
}

/** A bearer's non-secret journal identity. */
function identity({ issuer, clientId, accessToken, accessExpiryTick }: CleanupBearer): RetainedBearer {
  return { issuer, clientId, hash: tokenHash(accessToken), length: accessToken.length, expiryTick: accessExpiryTick };
}

/** Whether text contains a journaled bearer, found by hash so no plaintext copy is needed. */
function echoesBearer(text: string, bearers: readonly RetainedBearer[]): boolean {
  if (!bearers.length) return false;
  if (text.length > maxScreenedText) return true;
  const hashes = new Set(bearers.map(({ hash }) => hash));
  return [...new Set(bearers.map(({ length }) => length))].some((length) => {
    for (let start = 0; start + length <= text.length; start++) {
      if (hashes.has(tokenHash(text.slice(start, start + length)))) return true;
    }
    return false;
  });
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

async function revokeGrant(
  fetcher: typeof fetch,
  grant: CleanupGrant,
  endpointsFor: (issuer: string) => Promise<OAuthEndpoints>,
  protectedGrant?: ProtectedGrant,
) {
  const { issuer, clientId, accessToken, accessExpiryTick, refreshToken, cleanupBearers = [] } = grant;
  const sharedRefreshToken = protectedGrant?.issuer === issuer && protectedGrant.clientId === clientId &&
    protectedGrant.refreshToken === refreshToken;
  const protectedBearers = [...(protectedGrant?.cleanupBearers ?? [])];
  if (protectedGrant?.accessToken) {
    const { issuer, clientId, accessToken } = protectedGrant;
    protectedBearers.push({ issuer, clientId, accessToken });
  }
  const isProtected = (bearer: CleanupBearer) => protectedBearers.some((saved) => sameBearer(saved, bearer)) ||
    (protectedGrant?.retained ?? []).some((saved) => saved.issuer === bearer.issuer && saved.clientId === bearer.clientId &&
      saved.hash === tokenHash(bearer.accessToken));
  /** Protected bearers this copy may outlive the other holders of: the caller records them before dropping it. */
  const retain: CleanupBearer[] = [];
  const skip = (bearer: CleanupBearer) => {
    if (!isProtected(bearer)) return false;
    const installed = protectedGrant?.accessToken !== undefined &&
      sameBearer(bearer, { ...protectedGrant, accessToken: protectedGrant.accessToken });
    // The installed session keeps its bearer only until its own deadline.
    const deadline = protectedGrant?.accessExpiryTick;
    if (!installed || (deadline !== undefined && (bearer.accessExpiryTick === undefined || bearer.accessExpiryTick > deadline))) {
      retain.push(bearer);
    }
    return true;
  };
  let warning: RevocationWarning | undefined;

  async function revoke(issuer: string, clientId: string, token: string, hint: "access_token" | "refresh_token") {
    let revokeEndpoint: URL | undefined;
    try {
      revokeEndpoint = (await endpointsFor(issuer)).revoke;
      await revokeToken(fetcher, revokeEndpoint, clientId, token, hint);
      return true;
    } catch (error) {
      if (revokeEndpoint && unsupportedRevocation(error)) {
        warning ??= "revocation_unsupported";
        return true;
      }
      warning = "revocation_unavailable";
      return false;
    }
  }

  const remaining: CleanupGrant = { issuer, clientId };
  if (refreshToken && !sharedRefreshToken && !await revoke(issuer, clientId, refreshToken, "refresh_token")) {
    remaining.refreshToken = refreshToken;
  }
  if (accessToken && !skip({ issuer, clientId, accessToken, accessExpiryTick }) &&
      !await revoke(issuer, clientId, accessToken, "access_token")) {
    remaining.accessToken = accessToken;
  }
  for (const bearer of cleanupBearers) {
    if (!skip(bearer) && !await revoke(bearer.issuer, bearer.clientId, bearer.accessToken, "access_token")) {
      (remaining.cleanupBearers ??= []).push(bearer);
    }
  }
  return { warning, remaining: warning === "revocation_unavailable" ? remaining : undefined, retain };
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
    previousRefreshToken?: string,
  ): Promise<{
    staged?: StagedCleanupGrant;
    session?: Session;
    error?: unknown;
    unstaged?: CleanupGrant;
  }> {
    let session: Session | undefined;
    let error: unknown;
    try {
      session = buildSession(tokenResponse(exchange, scopes, { previousRefreshToken }));
    } catch (invalidResponse) {
      error = invalidResponse;
    }
    // Keep the original issued grant even if login later updates session metadata.
    const grant = session ? { ...session } : {
      issuer: client.issuer, clientId: client.clientId, ...recognizableCredentials(exchange.data, previousRefreshToken),
    };
    if (!grant.accessToken && !grant.refreshToken) return { error };
    const write = async () => ({
      id: await store.stage(grant, {
        preserveBackend: previousRefreshToken !== undefined,
        bearer: grant.accessToken ? {
          ...identity({ ...grant, accessToken: grant.accessToken }),
          grant: grant.refreshToken ? tokenHash(grant.refreshToken) : undefined,
        } : undefined,
      }),
      grant,
    });
    try {
      return { staged: await write(), session, error };
    } catch (storageError) {
      try {
        return { staged: await write(), error: storageError };
      } catch {
        const { issuer, clientId, accessToken, refreshToken } = grant;
        const accessExpiryTick = session?.accessExpiryTick;
        return { error: storageError, unstaged: { issuer, clientId, accessToken, accessExpiryTick, refreshToken } };
      }
    }
  }

  function revocationEndpoints(known?: { issuer: string; endpoints: OAuthEndpoints }) {
    const discoveries = new Map<string, Promise<OAuthEndpoints>>();
    if (known) discoveries.set(known.issuer, Promise.resolve(known.endpoints));
    return (issuer: string) => {
      const existing = discoveries.get(issuer);
      if (existing) return existing;
      const endpoints = discover(fetcher, issuer);
      discoveries.set(issuer, endpoints);
      return endpoints;
    };
  }

  /** Journal a still-live superseded bearer for logout in its own entry, so the active
   * native value keeps its sign-in size. Never revoke it here: revoking a bearer can
   * revoke its whole grant (RFC 7009). The install write prunes expired records. */
  function retainSupersededBearer(previous: Session, nextAccessToken: string, preserveBackend = false) {
    const { issuer, clientId, accessToken, accessExpiryTick } = previous;
    if (accessToken === nextAccessToken || (accessExpiryTick !== undefined && accessExpiryTick <= monotonicMilliseconds())) return;
    return recordBearer({ issuer, clientId, accessToken, accessExpiryTick }, preserveBackend);
  }

  /** Commit a revocable record that lasts until the bearer's deadline (unknown: until logout),
   * unless a readable record already covers it. Returns the new record's ID. */
  async function recordBearer(bearer: CleanupBearer, preserveBackend = false) {
    const hash = tokenHash(bearer.accessToken);
    const deadline = bearer.accessExpiryTick;
    const shorter: string[] = [];
    for (const saved of store.retainedBearers()) {
      if (saved.issuer !== bearer.issuer || saved.clientId !== bearer.clientId || saved.hash !== hash) continue;
      // Only a record whose copy logout can still revoke counts.
      const copy = await store.readStaged(saved.id).catch(() => undefined);
      if (!copy?.cleanupBearers?.some((entry) => sameBearer(entry, bearer))) continue;
      if (saved.expiryTick === undefined || (deadline !== undefined && saved.expiryTick >= deadline)) return;
      shorter.push(saved.id);
    }
    const id = await stageRetained(bearer, preserveBackend);
    // The committed record replaces the readable shorter ones; if this write fails they only duplicate it.
    if (shorter.length) await store.dropRecords(shorter).catch(() => undefined);
    return id;
  }

  /** Record protected bearers before a cleanup drops their copy. False leaves the copy in place. */
  async function recordRetained(bearers: readonly CleanupBearer[]) {
    try {
      for (const bearer of bearers) await recordBearer(bearer);
      return true;
    } catch {
      return false;
    }
  }

  function stageRetained(bearer: CleanupBearer, preserveBackend = false) {
    const { issuer, clientId } = bearer;
    return store.stage({ issuer, clientId, cleanupBearers: [bearer] }, { preserveBackend, retained: identity(bearer) });
  }

  /** Protect the installed grant and its retained bearers, identified from the journal state.
   * An unreadable journal leaves the copies and identities this operation already read protected. */
  function protect(
    grant: CleanupGrant | undefined,
    copies?: ReadonlyMap<string, CleanupGrant>,
    scanned: readonly RetainedBearer[] = [],
  ): ProtectedGrant | undefined {
    if (!grant) return;
    const cleanupBearers = [grant, ...(copies?.values() ?? [])].flatMap((saved) => saved.cleanupBearers ?? []);
    const retained = [...scanned];
    try {
      retained.push(...store.retainedBearers());
    } catch {
      // Keep the in-memory protection.
    }
    return { ...grant, cleanupBearers, retained };
  }

  async function revokeStagedGrants({ protectedGrant, known, cachedGrant, sweep, scannedGrants }: {
    protectedGrant?: ProtectedGrant;
    known?: { issuer: string; endpoints: OAuthEndpoints };
    cachedGrant?: StagedCleanupGrant;
    /** Login sweeps cleanup entries only; retained bearers wait for logout or the end of their grant,
     * which sweeps the IDs it released. */
    sweep?: "all" | "cleanup" | readonly string[];
    /** Journal entries this operation already read, revoked from memory instead of a second read. */
    scannedGrants?: ReadonlyMap<string, CleanupGrant>;
  }) {
    const endpointsFor = revocationEndpoints(known);
    let warning: RevocationWarning | undefined;
    let journalWriteFailed = false;
    async function revoke(id: string, grant: CleanupGrant | undefined) {
      const outcome = grant
        ? await revokeGrant(fetcher, grant, endpointsFor, protectedGrant)
        : { warning: "revocation_unavailable" as const, remaining: undefined, retain: [] };
      if (outcome.warning === "revocation_unavailable") warning = outcome.warning;
      else warning ??= outcome.warning;
      // A protected bearer may outlive its other records: drop this copy only after recording it.
      if (grant && !await recordRetained(outcome.retain)) {
        warning = "revocation_unavailable";
        return;
      }
      try {
        await store.saveStaged(id, outcome.remaining);
      } catch {
        journalWriteFailed = true;
      }
    }

    // Revoke credentials already in memory before touching the journal.
    if (cachedGrant) await revoke(cachedGrant.id, cachedGrant.grant);
    if (sweep) {
      let pending: string[];
      try {
        pending = typeof sweep === "string" ? store.pendingIds(sweep) : [...sweep];
      } catch {
        // Still revoke the grants this operation already read; the journal keeps them for retry.
        for (const [id, grant] of scannedGrants ?? []) if (id !== cachedGrant?.id) await revoke(id, grant);
        return { warning: "revocation_unavailable" as const, journalWriteFailed };
      }
      for (const id of pending) {
        if (id === cachedGrant?.id) continue;
        try {
          await revoke(id, scannedGrants?.get(id) ?? await store.readStaged(id));
        } catch {
          warning = "revocation_unavailable";
        }
      }
    }
    return { warning, journalWriteFailed };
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
        // The flow acquires this lock for the exchange, after waiting for the user.
        // Keep a copy in case staging the response makes the active entry unreadable.
        const snapshot = await loadForSessionChange();
        let previousSession = snapshot?.session;
        let protectionUnreadable = snapshot?.keychainUnreadable;
        // Every failure path protects these, so read them before redeeming the grant.
        const retainedRecords = store.retainedBearers();
        checkCancellation(signal);
        const exchange = await send();
        const { staged, session, error, unstaged } = await stageExchange(exchange, client, [...grant.scopes],
          (tokens) => ({ ...client, ...tokens, account: null }));
        let previous: Awaited<ReturnType<typeof loadForSessionChange>> = undefined;
        let previousId: string | undefined;
        let retainedId: string | undefined;
        let shared = false;
        let released = false;
        let priorEndpoints: OAuthEndpoints | undefined;
        const scannedGrants = new Map<string, CleanupGrant>();
        const scannedRetained = new Map<string, CleanupGrant>();
        try {
          previous = await loadForSessionChange();
          previousSession = previous?.session ?? previousSession;
          protectionUnreadable = protectionUnreadable && previous?.keychainUnreadable;
          checkCancellation(signal);
          if (error || !session || !staged) throw error;
          const priorGrants: CleanupGrant[] = previousSession ? [previousSession] : [];
          const screened = store.retainedBearers({ all: true }).filter(({ id }) => id !== staged.id);
          const retainedIds = new Set(retainedRecords.map(({ id }) => id));
          for (const id of store.pendingIds()) {
            if (id === staged.id) continue;
            try {
              const grant = await store.readStaged(id);
              if (grant) {
                priorGrants.push(grant);
                (retainedIds.has(id) ? scannedRetained : scannedGrants).set(id, grant);
              }
            } catch {
              // Unreadable credentials stay in the journal for the cleanup sweep.
            }
            checkCancellation(signal);
          }
          const previousCredentials = priorGrants.flatMap((grant) => [grant, ...(grant.cleanupBearers ?? [])]);
          // Journaled bearers are screened by hash, so an unreadable native entry cannot leak.
          const echoesRetained = (text: string) => echoesBearer(text, screened);
          const scopeText = session.scopes.join(" ");
          if (echoesRetained(scopeText) || previousCredentials.some((credentials) => includesCredential(scopeText, credentials))) {
            throw new CliAuthError("invalid_response", "The OAuth token response is invalid.");
          }
          if (options.resolveAccount) {
            try {
              const account = await options.resolveAccount({ issuer, accessToken: session.accessToken, signal });
              if (account !== null && (typeof account !== "string" || echoesRetained(account) ||
                  [session, ...previousCredentials].some((credentials) => includesCredential(account, credentials)))) {
                throw new Error();
              }
              session.account = account;
            } catch {
              checkCancellation(signal);
              throw new CliAuthError("account_lookup_failed", "Could not resolve the CLI OAuth account.");
            }
            checkCancellation(signal);
          }
          shared = previousSession !== undefined && sameGrant(previousSession, session);
          if (previousSession && !shared && previousSession.issuer !== issuer) {
            priorEndpoints = await discover(fetcher, previousSession.issuer, signal).catch(() => undefined);
            checkCancellation(signal);
          }
          if (shared && previousSession?.cleanupBearers) session.cleanupBearers = previousSession.cleanupBearers;
          retainedId = shared && previousSession ? await retainSupersededBearer(previousSession, session.accessToken) : undefined;
          if (session.account !== null || session.cleanupBearers) await store.saveStaged(staged.id, session);
          checkCancellation(signal);
          const retainPrevious = previousSession ? !shared : previous?.keychainUnreadable;
          // A replaced grant's retained bearers become cleanup in the install write. An unreadable
          // previous session may share the grant, so its retained bearers stay protected.
          const reissued = previousSession?.accessToken === session.accessToken ||
            retainedRecords.some(({ hash }) => hash === tokenHash(session.accessToken));
          const release = !shared && !reissued && (previousSession !== undefined || previous === undefined);
          previousId = await store.install(staged.id, { retainPrevious, release, signal });
          released = release;
        } catch (loginError) {
          // The installed session still holds this bearer, so drop the entry without revoking it.
          if (retainedId) await store.saveStaged(retainedId, undefined).catch(() => undefined);
          if (staged || unstaged) {
            let warning: RevocationWarning | undefined;
            let remaining: CleanupGrant | undefined;
            const protectedGrant = protect(previousSession, scannedRetained, retainedRecords);
            if (protectionUnreadable) {
              warning = "revocation_unavailable";
              remaining = unstaged;
            } else if (staged) {
              ({ warning } = await revokeStagedGrants({
                protectedGrant,
                known: { issuer, endpoints },
                cachedGrant: staged,
              }));
            } else if (unstaged) {
              const outcome = await revokeGrant(fetcher, unstaged, async () => endpoints, protectedGrant);
              ({ warning, remaining } = outcome);
              if (!await recordRetained(outcome.retain)) {
                warning = "revocation_unavailable";
                remaining = unstaged;
              }
            }
            if (remaining) {
              // Try again if storage has recovered. Unfinished revocation is reported below.
              await store.stage(remaining).catch(() => undefined);
            }
            if (warning) reportCleanup(new CliAuthError(
              warning, "The issuer could not revoke all credentials from the unsuccessful OAuth login.",
            ));
          }
          throw unstaged ? error : loginError;
        }
        const { warning } = await revokeStagedGrants({
          protectedGrant: released ? protect(session) : protect(session, scannedRetained, retainedRecords),
          known: priorEndpoints && previousSession ? { issuer: previousSession.issuer, endpoints: priorEndpoints } : { issuer, endpoints },
          cachedGrant: previousId && previousSession ? { id: previousId, grant: previousSession } : undefined,
          sweep: "cleanup",
          scannedGrants: released ? new Map([...scannedGrants, ...scannedRetained]) : scannedGrants,
        });
        if (previous && !previousSession && !previous.keychainUnreadable) reportCleanup(unreadableSession());
        const cleanup = revocationError(warning);
        if (cleanup) reportCleanup(cleanup);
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
        async function clearUnrenewableSession(endpoints?: OAuthEndpoints): Promise<never> {
          const known = endpoints && { issuer: session.issuer, endpoints };
          // The grant cannot be renewed: before any revocation, one write turns its retained
          // bearers into cleanup that re-login retries. If it fails, the next install releases them.
          // Unrelated cleanup entries wait for login or logout, so the session lock is not held for them.
          let storeFailed = false;
          let released: string[] = [];
          try {
            const records = store.retainedBearers();
            const ending = session.refreshToken && tokenHash(session.refreshToken);
            // Staged exchanges of the ending grant and other copies of its retained bearers end with it.
            released = store.retainedBearers({ all: true }).filter((entry) => (ending && entry.grant === ending &&
              entry.issuer === session.issuer && entry.clientId === session.clientId) || records.some((saved) =>
              saved.hash === entry.hash && saved.issuer === entry.issuer && saved.clientId === entry.clientId)).map(({ id }) => id);
            await store.releaseRetained();
          } catch {
            storeFailed = true;
          }
          const { warning, remaining } = await revokeGrant(fetcher, session, revocationEndpoints(known));
          const retained = await revokeStagedGrants({ known, sweep: released });
          const cleanup = revocationError(warning === "revocation_unavailable" ? warning : retained.warning ?? warning);
          if (cleanup) reportCleanup(cleanup);
          storeFailed ||= retained.journalWriteFailed;
          try {
            if (remaining) {
              const id = await store.stageActive();
              if (id) await store.saveStaged(id, remaining);
            } else await store.clear();
          } catch {
            storeFailed = true;
          }
          if (storeFailed) reportCleanup(storeError());
          throw loginRequired();
        }
        if (!session.refreshToken) {
          await store.update(profile, { ...session, refreshPending: true });
          return clearUnrenewableSession();
        }
        const endpoints = await discover(fetcher, session.issuer);
        // Every failure path protects these, so read them before redeeming the grant.
        const retainedRecords = store.retainedBearers();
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
            if (error.code === "invalid_grant" && error.status === 400) return clearUnrenewableSession(endpoints);
            if (error.code === "temporarily_unavailable" ||
                (error.status >= 400 && error.status < 500 && error.code !== "http_error" && error.code !== "invalid_grant")) {
              await store.update(pendingProfile, session);
            }
          }
          throw error;
        }
        const { staged, session: replacement, error, unstaged } = await stageExchange({ data, requestedAt }, session, session.scopes,
          (tokens) => ({
            ...session, ...tokens,
            previousAccessTokenHash: tokens.accessToken === session.accessToken
              ? session.previousAccessTokenHash : tokenHash(session.accessToken),
          }), session.refreshToken);
        let retainedId: string | undefined;
        try {
          if (error || !staged || !replacement) throw error;
          retainedId = await retainSupersededBearer(session, replacement.accessToken, true);
          // Staged exchanges of this grant follow it to the rotated refresh token.
          const next = replacement.refreshToken;
          const rotation = next && next !== session.refreshToken ? { from: tokenHash(session.refreshToken), to: tokenHash(next) } : undefined;
          await store.install(staged.id, { rotation });
        } catch (refreshError) {
          // The saved session still holds the superseded bearer, so drop its entry without revoking it.
          if (retainedId) await store.saveStaged(retainedId, undefined).catch(() => undefined);
          let warning: RevocationWarning | undefined;
          if (staged) {
            // The saved, unusable session still owns the superseded bearer. Retained entries stay for logout.
            const { issuer, clientId, accessToken, cleanupBearers } = session;
            warning = (await revokeStagedGrants({
              protectedGrant: protect({
                issuer, clientId, cleanupBearers,
                accessToken: staged.grant.accessToken === accessToken ? undefined : accessToken,
              }, undefined, retainedRecords),
              known: { issuer, endpoints },
              cachedGrant: staged,
            })).warning;
          } else if (unstaged) {
            const outcome = await revokeGrant(fetcher, unstaged, async () => endpoints, protect(session, undefined, retainedRecords));
            warning = outcome.warning;
            const recorded = await recordRetained(outcome.retain);
            if (!recorded) warning = "revocation_unavailable";
            const remaining = recorded ? outcome.remaining : unstaged;
            if (remaining) await store.stage(remaining).catch(() => undefined);
          }
          const cleanup = revocationError(warning);
          if (cleanup) reportCleanup(cleanup);
          throw refreshError;
        }
        return replacement.accessToken;
      });
    },

    async logout({ revoke = true } = {}) {
      let cleanup: CliAuthError | undefined;
      try {
        await store.lock(async () => {
          if (revoke === false) return store.clear({ pending: true });
          const stored = await loadForSessionChange();
          const missing = stored && !stored.session && !stored.keychainUnreadable;
          let previousId: string | undefined;
          if (missing) await store.clear();
          else {
            // Disable token retrieval before the first remote revocation. Partial
            // outcomes can now keep only the remaining credentials in the journal.
            previousId = await store.stageActive();
          }
          const { warning, journalWriteFailed } = await revokeStagedGrants({
            cachedGrant: previousId && stored?.session ? { id: previousId, grant: stored.session } : undefined,
            sweep: "all",
          });
          const pending = revocationError(warning);
          if (stored?.keychainUnreadable && pending?.code === "revocation_unavailable") {
            throw new CliAuthError(
              pending.code,
              "The keychain session could not be read. Unlock the keychain and retry logout, or remove local credentials with logout({ revoke: false }).",
            );
          }
          if (missing) throw unreadableSession();
          if (pending) throw pending;
          if (journalWriteFailed) throw storeError();
        }, (warning) => { cleanup = warning; });
      } catch (error) {
        if (error instanceof CliAuthError) throw withCleanupError(error, cleanup);
        throw error;
      }
      if (cleanup) throw cleanup;
    },
  };
}
