import { isNavigationTarget, snapshotConsentParams } from './http-client.js';
import type { AuthFnErrorEnvelope, AuthFnSuccessEnvelope } from './types.js';

export type AuthFnOAuthConsentDecision = 'approve' | 'deny';
type Reply<T> = Promise<AuthFnSuccessEnvelope<T> | AuthFnErrorEnvelope>;
type Params = Readonly<Record<string, string>>;
type Callback = () => void | Promise<void>;

export interface AuthFnOAuthConsentRequest {
  client: { clientId: string; name: string };
  resource: string;
  scopes: readonly string[];
  params: Params;
  accountLabel?: string;
  workspaces?: readonly { id: string; name: string }[];
}

export interface AuthFnOAuthConsentClient {
  loadOAuthConsent(query: URLSearchParams): Reply<AuthFnOAuthConsentRequest>;
  /** Pass the original `params` from this client's `loadOAuthConsent` result without copying it. */
  decideOAuthConsent(params: Params, decision: AuthFnOAuthConsentDecision): Reply<{ redirectTo: string }>;
}

export interface AuthFnOAuthConsentSource {
  load(): Reply<AuthFnOAuthConsentRequest>;
  decide: AuthFnOAuthConsentClient['decideOAuthConsent'];
}

/** In JSON mode the provider's consent hook returns the validated client, resource, scopes and params in an AuthFn success envelope. */
export function createAuthFnOAuthConsentSource(client: AuthFnOAuthConsentClient, query: URLSearchParams): AuthFnOAuthConsentSource {
  const request = new URLSearchParams(query);
  return {
    load: () => client.loadOAuthConsent(new URLSearchParams(request)),
    decide: (params, decision) => client.decideOAuthConsent(params, decision)
  };
}

export interface AuthFnOAuthConsentView extends Pick<AuthFnOAuthConsentRequest, 'client' | 'accountLabel' | 'workspaces'> {
  appName?: string;
  rights: readonly { scope: string; label: string }[];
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

const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost']);
const SIGNED_OUT = new Set(['AUTHFN_UNAUTHENTICATED', 'AUTHFN_SESSION_EXPIRED', 'AUTHFN_SESSION_REVOKED', 'login_required']);
const REVERSE_DOMAIN_SCHEME = /^[a-z][a-z0-9+-]*(?:\.[a-z0-9+-]+)+:$/;
// Match the provider's reserved schemes, including browser families and web/extension handlers.
const RESERVED_SCHEME = /^(?:web\+|ext\+|(?:chrome|googlechrome|edge|microsoft-edge|ms-browser|moz|firefox|safari|x-safari|webkit|opera|brave|vivaldi|samsunginternet|duckduckgo|yandexbrowser|ucbrowser|intent|android)(?:-|:)|(?:http|https|ws|wss|ftp|file|data|javascript|vbscript|blob|about|filesystem|view-source|resource|devtools|jar|wyciwyg|googlechromes|content|isolated-app|mailto|tel|sms|urn):$)/;

function parseAddress(value: unknown): URL | undefined {
  if (typeof value !== 'string' || !/^[!-~]+$/.test(value) || /[#\\]/.test(value) || !URL.canParse(value)) return;
  const url = new URL(value);
  if (url.username || url.password) return;
  if (/^https?:\/\//i.test(value) && (url.protocol === 'https:' || LOOPBACK.has(url.hostname))) return url;
  if (REVERSE_DOMAIN_SCHEME.test(url.protocol)) return url;
  return url.protocol.length <= 65 && !RESERVED_SCHEME.test(url.protocol) ? url : undefined;
}

function matchesAddress(address: string, shown: URL, answer: unknown): answer is string {
  const target = parseAddress(answer);
  if (!target || typeof answer !== 'string' || !answer.startsWith(address) ||
      target.protocol !== shown.protocol || target.host !== shown.host || target.pathname !== shown.pathname) return false;
  if (answer === address) return true;
  const query = address.indexOf('?');
  const separator = query < 0 ? '?' : query === address.length - 1 || address.endsWith('&') ? '' : '&';
  if (!answer.startsWith(separator, address.length)) return false;
  return ![...target.searchParams.keys()].slice(shown.searchParams.size).some((key) => shown.searchParams.has(key));
}

/** UI-neutral consent state. The query used to load is never used as page data. */
export function createAuthFnOAuthConsentModel(source: AuthFnOAuthConsentSource, options: AuthFnOAuthConsentOptions) {
  const listeners = new Set<(state: AuthFnOAuthConsentState) => void>();
  let state: AuthFnOAuthConsentState = { kind: 'loading' };
  let current: { params: Params; address: string; shown: URL; view: AuthFnOAuthConsentView } | undefined;
  let busy = false;
  function publish(next: AuthFnOAuthConsentState) {
    state = Object.freeze(next);
    for (const listener of [...listeners]) listener(state);
  }
  const fault = (code: string, retryable: boolean) => publish({ kind: 'fault', code, retryable, view: current?.view });
  async function run(action: () => Promise<Callback | void>) {
    busy = true;
    let callback;
    try { callback = await action(); }
    catch { fault('request-failed', true); }
    finally { busy = false; }
    const snapshot = state;
    try { await callback?.(); }
    catch { if (state === snapshot) fault('callback-failed', false); }
  }
  function fail({ error }: AuthFnErrorEnvelope, loading: boolean): Callback | void {
    const { code, details } = error;
    if (SIGNED_OUT.has(code) || details?.status === 401) {
      current = undefined;
      publish({ kind: 'signed-out' });
      return () => options.onSignedOut();
    }
    if (code === 'invalid_request' || code === 'invalid_grant' || details?.status === 410) {
      current = undefined;
      return publish({ kind: 'expired' });
    }
    const url = details?.authorizationUrl;
    if (loading && code === 'AUTHFN_REDIRECT_REQUIRES_NAVIGATION' &&
        typeof url === 'string' && !/[\s\\]/.test(url) && isNavigationTarget(url.split('?')[0])) {
      publish({ kind: 'leaving' });
      return () => options.onRedirect(url);
    }
    fault(code, error.retryable);
  }
  async function decide(decision: AuthFnOAuthConsentDecision) {
    if (busy || !current || !(state.kind === 'ready' || state.kind === 'fault' && state.retryable)) return;
    const { params, address, shown, view } = current;
    await run(async () => {
      publish({ kind: 'sending', decision, view });
      const reply = await source.decide(params, decision);
      if (!reply.ok) return fail(reply, false);
      const answer = reply.data?.redirectTo;
      if (!matchesAddress(address, shown, answer)) return fault('invalid-redirect', false);
      current = undefined;
      publish({ kind: decision === 'approve' ? 'leaving' : 'refused' });
      return () => options.onRedirect(answer);
    });
  }
  return {
    getState: () => state,
    subscribe(listener: (state: AuthFnOAuthConsentState) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async load() {
      if (busy || state.kind === 'leaving' || state.kind === 'refused') return;
      current = undefined;
      await run(async () => {
        if (state.kind !== 'loading') publish({ kind: 'loading' });
        const reply = await source.load();
        if (!reply.ok) return fail(reply, true);
        if (!reply.data) return fault('invalid-request-data', false);
        const { params, client, resource, scopes, accountLabel, workspaces } = reply.data;
        const address = params?.redirect_uri;
        const shown = parseAddress(address);
        if (!params || typeof address !== 'string' || !shown || typeof client?.name !== 'string' || typeof client.clientId !== 'string' ||
            typeof resource !== 'string' || !Array.isArray(scopes) || !scopes.every((scope) => typeof scope === 'string') ||
            !Object.values(params).every((value) => typeof value === 'string') ||
            (accountLabel !== undefined && typeof accountLabel !== 'string') ||
            (workspaces !== undefined && (!Array.isArray(workspaces) ||
             !workspaces.every((item) => typeof item?.id === 'string' && typeof item.name === 'string')))) {
          return fault('invalid-request-data', false);
        }
        const snapshot = snapshotConsentParams(params);
        const view: AuthFnOAuthConsentView = {
          client: { clientId: client.clientId, name: client.name },
          appName: options.describeResource?.(resource),
          rights: scopes.map((scope) => ({ scope, label: options.describeScope?.(scope, resource) || scope })),
          accountLabel, workspaces,
          redirect: {
            address, local: shown.protocol === 'http:',
            ...(shown.origin === 'null' ? { scheme: shown.protocol.slice(0, -1) } : { host: shown.host })
          }
        };
        current = { params: snapshot, address, shown, view };
        publish({ kind: 'ready', view });
      });
    },
    allow: () => decide('approve'),
    deny: () => decide('deny')
  };
}
export type AuthFnOAuthConsentModel = ReturnType<typeof createAuthFnOAuthConsentModel>;
