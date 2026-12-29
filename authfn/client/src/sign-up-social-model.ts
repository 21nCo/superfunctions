import type { AuthFnBrowserHandoff, AuthFnBrowserHandoffResult } from './browser-handoff.js';
import type { AuthFnClient, AuthFnSession, AuthFnSocialProviderId } from './types.js';

export type AuthFnSignUpClient = Pick<AuthFnClient, 'signUpWithPassword'>;
type PasswordInput = Omit<Parameters<AuthFnSignUpClient['signUpWithPassword']>[0], 'sessionMode'>;
type HandoffResult = Exclude<AuthFnBrowserHandoffResult, { status: 'not-callback' }>;

export type AuthFnSignUpError = 'invalid-email' | 'missing-password' | 'invalid-sign-up-details'
  | 'account-conflict' | 'rate-limited' | 'provider-unavailable' | 'request-failed'
  | 'redirect-failed' | 'handoff-failed' | 'handoff-callback-failed' | 'onboarding-failed';

export interface AuthFnSignUpState {
  readonly step: 'password' | 'provider-selected' | 'awaiting-handoff' | 'handoff-cancelled'
    | 'two-factor-required' | 'signed-up';
  readonly provider: AuthFnSocialProviderId | null;
  readonly pending: boolean;
  readonly error: AuthFnSignUpError | null;
}

export interface AuthFnSignUpSocialOptions {
  providers: readonly AuthFnSocialProviderId[];
  handoff: Pick<AuthFnBrowserHandoff, 'begin' | 'complete' | 'abandon'>;
  returnTo: string;
  /** In a regional app, pin the start client to this same region. */
  regionId?: string;
  startSocialSignIn: AuthFnClient['startSocialSignIn'];
  onRedirect(url: string): void | Promise<void>;
  /** The app cleans its callback URL, installs a returned token or continues a second-factor challenge here. */
  onHandoff(result: HandoffResult): void | Promise<void>;
}

export interface AuthFnSignUpOptions {
  social?: AuthFnSignUpSocialOptions;
  /** Called after a password session is issued or after a completed social handoff is handled. */
  onOnboarding(session: AuthFnSession): void | Promise<void>;
}

export interface AuthFnSignUpModel {
  getState(): AuthFnSignUpState;
  /** Subscribes to future snapshots. Use getState() to read the current snapshot. */
  subscribe(listener: (state: AuthFnSignUpState) => void): () => void;
  selectProvider(provider: AuthFnSocialProviderId | null): void;
  submitPassword(input: PasswordInput): Promise<void>;
  startSocialSignIn(): Promise<void>;
  /** Retires the handoff started by this model when the user closes or cancels the flow. */
  cancelSocialHandoff(): Promise<void>;
  /** Can also run in a fresh model after navigation, using the app's persisted handoff store. */
  completeSocialHandoff(callbackUrl: string | URL): Promise<void>;
}

/** UI-neutral sign-up. Credentials, session data and handoff details stay out of snapshots. */
export function createAuthFnSignUpModel(client: AuthFnSignUpClient, options: AuthFnSignUpOptions): AuthFnSignUpModel {
  const { social } = options;
  const providers = new Set(social?.providers);
  const listeners = new Set<(state: AuthFnSignUpState) => void>();
  const notifications: AuthFnSignUpState[] = [];
  let handoffId: string | undefined;
  let state: AuthFnSignUpState = Object.freeze({ step: 'password', provider: null, pending: false, error: null });

  function publish(update: Partial<AuthFnSignUpState>): void {
    state = Object.freeze({ ...state, ...update });
    notifications.push(state);
    if (notifications.length > 1) return;
    for (const snapshot of notifications) {
      for (const listener of [...listeners]) {
        if (!listeners.has(listener)) continue;
        try {
          listener(snapshot);
        } catch {
          // Observers cannot interrupt a request or prevent other observers from updating.
        }
      }
    }
    notifications.length = 0;
  }

  async function run(action: () => Promise<Partial<AuthFnSignUpState>>): Promise<void> {
    publish({ pending: true, error: null });
    try {
      const update = await action();
      publish({ ...update, pending: false });
    } catch {
      publish({ pending: false, error: 'request-failed' });
    }
  }

  async function onboard(session: AuthFnSession): Promise<Partial<AuthFnSignUpState>> {
    try {
      await options.onOnboarding(session);
      return { step: 'signed-up' };
    } catch {
      return { step: 'signed-up', error: 'onboarding-failed' };
    }
  }

  async function retireHandoff(error: AuthFnSignUpError | null): Promise<Partial<AuthFnSignUpState>> {
    if (!social || !handoffId) return {};
    try {
      await social.handoff.abandon(handoffId);
      handoffId = undefined;
      return { step: error ? 'provider-selected' : 'handoff-cancelled', error };
    } catch {
      return { step: 'awaiting-handoff', error: 'handoff-failed' };
    }
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    selectProvider(provider) {
      if (state.pending || state.step === 'signed-up' || handoffId) return;
      if (provider !== null && !providers.has(provider)) return publish({ error: 'provider-unavailable' });
      publish({ step: provider ? 'provider-selected' : 'password', provider, error: null });
    },
    async submitPassword({ email, password, profile }) {
      if (state.pending || state.step !== 'password') return;
      const address = email.trim();
      if (!address.includes('@')) return publish({ error: 'invalid-email' });
      if (!password) return publish({ error: 'missing-password' });
      await run(async () => {
        const result = await client.signUpWithPassword({ email: address, password, profile, sessionMode: 'cookie' });
        if (!result.ok) return { error: signUpError(result.error.code) };
        const session = result.data?.session;
        if (session?.type !== 'session' || !session.id) return { error: 'request-failed' };
        return onboard(session);
      });
    },
    async startSocialSignIn() {
      const { provider, pending, step } = state;
      if (!social || !provider || pending || (step !== 'provider-selected' && step !== 'handoff-cancelled')) return;
      await run(async () => {
        const begun = await social.handoff.begin({ returnTo: social.returnTo, regionId: social.regionId });
        handoffId = begun.handoffId;
        let redirectTo: URL;
        try {
          const result = await social.startSocialSignIn({ provider, ...begun.start });
          if (!result.ok) return retireHandoff(signUpError(result.error.code));
          redirectTo = new URL(result.data.redirectTo);
          if (!['https:', 'http:'].includes(redirectTo.protocol) || redirectTo.username || redirectTo.password) {
            return retireHandoff('request-failed');
          }
        } catch {
          return retireHandoff('request-failed');
        }
        try {
          await social.onRedirect(redirectTo.href);
          return { step: 'awaiting-handoff' };
        } catch {
          return retireHandoff('redirect-failed');
        }
      });
    },
    async cancelSocialHandoff() {
      if (!state.pending && handoffId) await run(() => retireHandoff(null));
    },
    async completeSocialHandoff(callbackUrl) {
      const { pending, step, error } = state;
      if (!social || pending || step === 'signed-up' || step === 'two-factor-required' || step === 'handoff-cancelled') return;
      await run(async () => {
        const result = await social.handoff.complete(callbackUrl, handoffId);
        if (result.status === 'not-callback') return { error };

        let nextStep: AuthFnSignUpState['step'] = step;
        if (result.status === 'completed') nextStep = 'signed-up';
        if (result.status === 'two-factor-required') nextStep = 'two-factor-required';
        if (result.status !== 'failed') handoffId = undefined;
        try {
          await social.onHandoff(result);
        } catch {
          return { step: nextStep, error: 'handoff-callback-failed' };
        }
        // A failed callback may come from the wrong origin. Leave any pending
        // handoff available for the real return or explicit cancellation.
        if (result.status === 'failed') return { error: 'handoff-failed' };
        return result.status === 'completed' ? onboard(result.session) : { step: nextStep };
      });
    }
  };
}

function signUpError(code: string): AuthFnSignUpError {
  switch (code) {
    case 'AUTHFN_VALIDATION_ERROR': return 'invalid-sign-up-details';
    case 'AUTHFN_CONFLICT': return 'account-conflict';
    case 'AUTHFN_RATE_LIMITED': return 'rate-limited';
    default: return 'request-failed';
  }
}
