import type {
  AuthFnAuthMethod,
  AuthFnClient,
  AuthFnErrorEnvelope,
  AuthFnListSessionsEnvelope,
  AuthFnSession
} from './types.js';

/**
 * The sessions endpoints accept only a cookie session. A client that signs in
 * with a bearer token alone is answered as signed out.
 */
export type AuthFnSessionsClient = Pick<AuthFnClient, 'listSessions' | 'revokeSession'>;

/** Device details to show for a session. AuthFn servers send none of their own. */
export interface AuthFnSessionDevice {
  name?: string;
  location?: string;
}

export interface AuthFnSessionView {
  id: string;
  /** The session this device is signed in with, as the server reported it. */
  current: boolean;
  methods: AuthFnAuthMethod[];
  expiresAt: Date | null;
  /** Set only when `describeDevice` returned something for the session. */
  device?: AuthFnSessionDevice;
  /** A confirmed revocation of this session is waiting for the server. */
  revoking: boolean;
}

export interface AuthFnSessionsScreenState {
  /** A refresh is in flight. The last loaded sessions stay visible meanwhile. */
  loading: boolean;
  /** The server has answered at least once, so an empty `sessions` means there are none. */
  loaded: boolean;
  /** The current session first, then the others in server order. */
  sessions: AuthFnSessionView[];
  /** The session whose revocation waits for the user's confirmation. */
  confirming: AuthFnSessionView | null;
  /** The server's answer to the newest refresh was that this device has no valid cookie session. */
  signedOut: boolean;
  refreshError: AuthFnErrorEnvelope['error'] | null;
  revokeError: { sessionId: string; error: AuthFnErrorEnvelope['error'] } | null;
}

export interface AuthFnSessionsScreenOptions {
  /** Supplies optional device details, for example from data the app keeps per session. */
  describeDevice?(session: AuthFnSession): AuthFnSessionDevice | undefined;
}

export interface AuthFnSessionsScreen {
  getState(): AuthFnSessionsScreenState;
  /** Calls `listener` after every change; returns the unsubscribe function. */
  subscribe(listener: (state: AuthFnSessionsScreenState) => void): () => void;
  refresh(): Promise<void>;
  /** Asks for confirmation; nothing is sent until `confirmRevoke`. */
  requestRevoke(sessionId: string): void;
  cancelRevoke(): void;
  /**
   * Revokes the session being confirmed, then reloads the list, which also
   * tells whether this device is still signed in. Resolves to whether the
   * server revoked the session.
   */
  confirmRevoke(): Promise<boolean>;
}

/** Codes a server answers with when this device's own session is not valid. */
export const SIGNED_OUT_CODES: ReadonlySet<string> = new Set([
  'AUTHFN_UNAUTHENTICATED',
  'AUTHFN_SESSION_EXPIRED',
  'AUTHFN_SESSION_REVOKED'
]);

/** Framework-neutral state and actions for a sessions and devices screen. */
export function createAuthFnSessionsScreen(
  client: AuthFnSessionsClient,
  options: AuthFnSessionsScreenOptions = {}
): AuthFnSessionsScreen {
  const listeners = new Set<(state: AuthFnSessionsScreenState) => void>();
  const revoking = new Set<string>();
  let sessions: AuthFnSession[] = [];
  let currentSessionId: string | undefined;
  let confirmingId: string | null = null;
  let loading = false;
  let loaded = false;
  let signedOut = false;
  let refreshError: AuthFnSessionsScreenState['refreshError'] = null;
  let revokeError: AuthFnSessionsScreenState['revokeError'] = null;
  // Only the newest refresh may write its result.
  let refreshVersion = 0;
  // Revocations that fail after a later sign-out must not touch the state after it.
  let signOutVersion = 0;
  let state = buildState();

  function buildState(): AuthFnSessionsScreenState {
    const views = sessions.map(toView);
    return {
      loading,
      loaded,
      sessions: [...views.filter((view) => view.current), ...views.filter((view) => !view.current)],
      confirming: views.find((view) => view.id === confirmingId) ?? null,
      signedOut,
      refreshError,
      revokeError
    };
  }

  function toView(session: AuthFnSession): AuthFnSessionView {
    const device = options.describeDevice?.(session);
    return {
      id: session.id,
      current: session.id === currentSessionId,
      methods: [...session.methods],
      expiresAt: toDate(session.expiresAt),
      ...(device ? { device } : {}),
      revoking: revoking.has(session.id)
    };
  }

  function publish(): void {
    state = buildState();
    for (const listener of [...listeners]) {
      listener(state);
    }
  }

  function markSignedOut(): void {
    signOutVersion += 1;
    sessions = [];
    currentSessionId = undefined;
    confirmingId = null;
    revoking.clear();
    loading = false;
    loaded = true;
    signedOut = true;
    refreshError = null;
    revokeError = null;
    publish();
  }

  async function refresh(): Promise<void> {
    const version = ++refreshVersion;
    loading = true;
    refreshError = null;
    publish();

    const result = checkList(await settle(() => client.listSessions()));
    if (version !== refreshVersion) {
      return;
    }
    if (!result.ok && SIGNED_OUT_CODES.has(result.error.code)) {
      markSignedOut();
      return;
    }

    loading = false;
    if (result.ok) {
      sessions = result.data.sessions;
      currentSessionId = result.data.currentSessionId;
      loaded = true;
      signedOut = false;
      if (!sessions.some((session) => session.id === confirmingId)) {
        confirmingId = null;
      }
      if (!sessions.some((session) => session.id === revokeError?.sessionId)) {
        revokeError = null;
      }
    } else {
      refreshError = result.error;
    }
    publish();
  }

  async function confirmRevoke(): Promise<boolean> {
    const sessionId = confirmingId;
    if (sessionId === null) {
      return false;
    }
    const version = signOutVersion;
    confirmingId = null;
    revoking.add(sessionId);
    publish();

    const result = await settle(() => client.revokeSession({ sessionId }));
    const revoked = result.ok && result.data?.revoked === true && result.data.sessionId === sessionId;
    // After a sign-out only a success still matters, and only when a newer
    // sign-in has loaded, or is loading, a list that may contain the session.
    if (version !== signOutVersion && !(revoked && (!signedOut || loading))) {
      return revoked;
    }

    revoking.delete(sessionId);
    if (revoked) {
      sessions = sessions.filter((session) => session.id !== sessionId);
      if (confirmingId === sessionId) {
        confirmingId = null;
      }
    }
    if (!result.ok && sessions.some((session) => session.id === sessionId)) {
      revokeError = { sessionId, error: result.error };
    }
    if (result.ok || result.error.code === 'AUTHFN_NOT_FOUND' || SIGNED_OUT_CODES.has(result.error.code)) {
      // Only the reload can tell whether this device is signed out: another tab
      // may have signed in again since the list was loaded. It also supersedes
      // a refresh sent before the revocation, which could still list the session.
      await refresh();
    } else {
      publish();
    }
    return revoked;
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh,
    requestRevoke(sessionId) {
      if (revoking.has(sessionId) || !sessions.some((session) => session.id === sessionId)) {
        return;
      }
      confirmingId = sessionId;
      revokeError = null;
      publish();
    },
    cancelRevoke() {
      confirmingId = null;
      publish();
    },
    confirmRevoke
  };
}

/** The built-in clients answer with an error envelope; a custom one may throw. */
async function settle<TEnvelope>(
  call: () => Promise<TEnvelope | AuthFnErrorEnvelope>
): Promise<TEnvelope | AuthFnErrorEnvelope> {
  try {
    return await call();
  } catch (error) {
    return {
      ok: false,
      error: {
        code: 'AUTHFN_NETWORK_ERROR',
        message: error instanceof Error ? error.message : 'AuthFn request failed',
        retryable: true
      },
      requestId: ''
    };
  }
}

/** Turns a success without a usable list, such as an empty 2xx answer, into an error to retry. */
function checkList(
  result: AuthFnListSessionsEnvelope | AuthFnErrorEnvelope
): AuthFnListSessionsEnvelope | AuthFnErrorEnvelope {
  if (!result.ok) {
    return result;
  }
  const sessions: unknown = result.data?.sessions;
  const currentSessionId: unknown = result.data?.currentSessionId;
  if (
    (currentSessionId === undefined || typeof currentSessionId === 'string') &&
    Array.isArray(sessions) &&
    sessions.every((session) => typeof session?.id === 'string' && Array.isArray(session.methods))
  ) {
    return result;
  }
  return {
    ok: false,
    error: {
      code: 'AUTHFN_INTERNAL_ERROR',
      message: 'AuthFn returned an invalid sessions list',
      retryable: true
    },
    requestId: result.requestId
  };
}

/** The value comes from the server unchecked; `new Date` throws on some objects. */
function toDate(value: unknown): Date | null {
  const date = typeof value === 'string' || value instanceof Date ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date : null;
}
