import { isNavigationTarget } from './http-client.js';
import type { AuthFnErrorEnvelope, AuthFnSuccessEnvelope } from './types.js';

export type AuthFnOAuthConsentDecision = 'approve' | 'deny';
type Reply<T> = Promise<AuthFnSuccessEnvelope<T> | AuthFnErrorEnvelope>;
type Params = Readonly<Record<string, string>>;

export interface AuthFnOAuthConsentRequest {
  client: { clientId: string; name: string };
  resource: string;
  scopes: readonly string[];
  params: Params;
  accountLabel?: string;
  workspaces?: readonly { id: string; name: string }[];
}

export interface AuthFnOAuthConsentClient {
  /** Sends the authorization query for the server to validate and describe. */
  loadOAuthConsent(query: URLSearchParams): Reply<AuthFnOAuthConsentRequest>;
  decideOAuthConsent(params: Params, decision: AuthFnOAuthConsentDecision): Reply<{ redirectTo: string }>;
}

export interface AuthFnOAuthConsentSource {
  load(): Reply<AuthFnOAuthConsentRequest>;
  decide: AuthFnOAuthConsentClient['decideOAuthConsent'];
}

/**
 * For JSON reads, the app's provider consent hook should return an AuthFn
 * success envelope containing the validated client, resource, scopes and
 * params. The provider handles decisions on its authorization route.
 */
export function createAuthFnOAuthConsentSource(
  client: AuthFnOAuthConsentClient,
  query: URLSearchParams
): AuthFnOAuthConsentSource {
  const request = new URLSearchParams(query);
  return {
    load: () => client.loadOAuthConsent(new URLSearchParams(request)),
    decide: (params, decision) => client.decideOAuthConsent(params, decision)
  };
}

export interface AuthFnOAuthConsentView {
  client: AuthFnOAuthConsentRequest['client'];
  appName?: string;
  rights: readonly { scope: string; label: string }[];
  accountLabel?: string;
  workspaces?: AuthFnOAuthConsentRequest['workspaces'];
  redirect: { address: string; host?: string; scheme?: string; local: boolean };
}

export type AuthFnOAuthConsentState =
  | { kind: 'loading' | 'leaving' | 'refused' | 'expired' | 'signed-out' }
  | { kind: 'ready'; view: AuthFnOAuthConsentView }
  | { kind: 'sending'; decision: AuthFnOAuthConsentDecision; view: AuthFnOAuthConsentView }
  | { kind: 'fault'; code: string; retryable: boolean; view?: AuthFnOAuthConsentView };

export interface AuthFnOAuthConsentOptions {
  onRedirect(address: string): void | Promise<void>;
  onSignedOut(): void | Promise<void>;
  describeResource?(resource: string): string | undefined;
  describeScope?(scope: string, resource: string): string | undefined;
}

export interface AuthFnOAuthConsentModel {
  getState(): AuthFnOAuthConsentState;
  /** Subscribes to future changes. Use getState() for the current snapshot. */
  subscribe(listener: (state: AuthFnOAuthConsentState) => void): () => void;
  load(): Promise<void>;
  allow(): Promise<void>;
  deny(): Promise<void>;
}

const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost']);
const SIGNED_OUT = new Set(['AUTHFN_UNAUTHENTICATED', 'AUTHFN_SESSION_EXPIRED', 'AUTHFN_SESSION_REVOKED', 'login_required']);

function parseAddress(value: unknown): URL | undefined {
  if (typeof value !== 'string' || !/^[!-~]+$/.test(value) || /[#\\]/.test(value) || !URL.canParse(value)) return;
  const url = new URL(value);
  if (url.username || url.password) return;
  if (/^https?:\/\//i.test(value)) {
    if (url.protocol === 'https:' || LOOPBACK.has(url.hostname)) return url;
  } else if (/^[a-z][a-z0-9+-]*(?:\.[a-z0-9+-]+)+:$/.test(url.protocol)) {
    return url;
  }
  return undefined;
}

function matchesAddress(address: string, shown: URL, answer: unknown): answer is string {
  const target = parseAddress(answer);
  if (!target || typeof answer !== 'string' || !answer.startsWith(address) ||
      target.protocol !== shown.protocol || target.host !== shown.host || target.pathname !== shown.pathname) {
    return false;
  }
  if (answer === address || address.endsWith('?') || address.endsWith('&') && address.includes('?')) return true;
  return answer[address.length] === (address.includes('?') ? '&' : '?');
}

/** UI-neutral consent state. The query used to load is never used as page data. */
export function createAuthFnOAuthConsentModel(
  source: AuthFnOAuthConsentSource,
  options: AuthFnOAuthConsentOptions
): AuthFnOAuthConsentModel {
  const listeners = new Set<(state: AuthFnOAuthConsentState) => void>();
  let state: AuthFnOAuthConsentState = { kind: 'loading' };
  let current: { params: Params; shown: URL; view: AuthFnOAuthConsentView } | undefined;
  let busy = false;

  function publish(next: AuthFnOAuthConsentState) {
    state = Object.freeze(next);
    for (const listener of [...listeners]) listener(state);
  }

  function fault(code: string, retryable: boolean) {
    publish({ kind: 'fault', code, retryable, view: current?.view });
  }

  async function run(action: () => Promise<void>) {
    busy = true;
    try {
      await action();
    } catch {
      // Once a decision or navigation has been handed over it cannot be retried here.
      const retryable = state.kind === 'loading' || state.kind === 'sending';
      fault(retryable ? 'request-failed' : 'callback-failed', retryable);
    } finally {
      busy = false;
    }
  }

  async function fail({ error }: AuthFnErrorEnvelope, loading: boolean) {
    const { code, details } = error;
    if (SIGNED_OUT.has(code) || (code === 'AUTHFN_INTERNAL_ERROR' && details?.status === 401)) {
      current = undefined;
      publish({ kind: 'signed-out' });
      await options.onSignedOut();
    } else if (code === 'invalid_request' || code === 'invalid_grant' || details?.status === 410) {
      current = undefined;
      publish({ kind: 'expired' });
    } else if (loading && code === 'AUTHFN_REDIRECT_REQUIRES_NAVIGATION' &&
        typeof details?.authorizationUrl === 'string' && isNavigationTarget(details.authorizationUrl)) {
      publish({ kind: 'leaving' });
      await options.onRedirect(details.authorizationUrl);
    } else {
      fault(code, error.retryable);
    }
  }

  async function decide(decision: AuthFnOAuthConsentDecision) {
    if (busy || !current || !(state.kind === 'ready' || state.kind === 'fault' && state.retryable)) return;
    const { params, shown, view } = current;
    await run(async () => {
      publish({ kind: 'sending', decision, view });
      const reply = await source.decide(params, decision);
      if (!reply.ok) return fail(reply, false);
      const answer = reply.data?.redirectTo;
      if (!matchesAddress(params.redirect_uri, shown, answer)) return fault('invalid-redirect', false);
      current = undefined;
      publish({ kind: decision === 'approve' ? 'leaving' : 'refused' });
      await options.onRedirect(answer);
    });
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async load() {
      if (busy || state.kind === 'leaving' || state.kind === 'refused') return;
      current = undefined;
      await run(async () => {
        if (state.kind !== 'loading') publish({ kind: 'loading' });
        const reply = await source.load();
        if (!reply.ok) return fail(reply, true);
        const data = reply.data;
        const params = Object.freeze({ ...data?.params });
        const address = params.redirect_uri;
        const shown = parseAddress(address);
        if (!shown || typeof data.client?.name !== 'string' || typeof data.client.clientId !== 'string' ||
            typeof data.resource !== 'string' || !Array.isArray(data.scopes) ||
            !data.scopes.every((scope) => typeof scope === 'string')) return fault('invalid-request-data', false);
        const view: AuthFnOAuthConsentView = {
          client: { clientId: data.client.clientId, name: data.client.name },
          appName: options.describeResource?.(data.resource),
          rights: data.scopes.map((scope) => ({ scope, label: options.describeScope?.(scope, data.resource) || scope })),
          accountLabel: data.accountLabel,
          workspaces: data.workspaces,
          redirect: {
            address,
            ...(shown.host && /^https?:$/.test(shown.protocol)
              ? { host: shown.host } : { scheme: shown.protocol.slice(0, -1) }),
            local: shown.protocol === 'http:' && LOOPBACK.has(shown.hostname)
          }
        };
        current = { params, shown, view };
        publish({ kind: 'ready', view });
      });
    },
    allow: () => decide('approve'),
    deny: () => decide('deny')
  };
}
