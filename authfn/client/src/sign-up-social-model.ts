import type { AuthFnBrowserHandoff, AuthFnBrowserHandoffBeginResult, AuthFnBrowserHandoffResult } from './browser-handoff.js';
import type { AuthFnClient, AuthFnSession, AuthFnSocialProviderId } from './types.js';

export type AuthFnSignUpClient = Pick<AuthFnClient, 'signUpWithPassword'>;
type PasswordInput = Omit<Parameters<AuthFnSignUpClient['signUpWithPassword']>[0], 'sessionMode'>;
type HandoffResult = Exclude<AuthFnBrowserHandoffResult, { status: 'not-callback' }>;

interface HandoffCompletion {
  controller: AbortController;
  returning: Promise<AuthFnBrowserHandoffResult>;
  handling?: Promise<void>;
  onboarding?: boolean;
}

export type AuthFnSignUpError = 'invalid-email' | 'missing-password' | 'invalid-sign-up-details'
  | 'account-conflict' | 'email-not-verified' | 'rate-limited' | 'provider-unavailable' | 'request-failed'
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
  /**
   * The app cleans its callback URL, installs a returned token or continues a second-factor challenge here.
   * A rejection after the return consumes the handoff allows a fresh sign-up attempt.
   */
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
  /**
   * Retires the model's handoff and ignores late return results when the user cancels.
   * An app handoff callback already in progress can finish before a retry is enabled.
   * Once onboarding begins, it owns the completed sign-up and cancellation has no effect.
   */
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
  let starting: Promise<AuthFnBrowserHandoffBeginResult> | undefined;
  let completing: HandoffCompletion | undefined;
  let navigation: { id: string; failed: boolean } | undefined;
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

  async function run(action: () => Promise<Partial<AuthFnSignUpState>>, settleAfter?: Promise<unknown>): Promise<void> {
    publish({ pending: true, error: null });
    let update: Partial<AuthFnSignUpState>;
    try {
      update = await action();
    } catch {
      update = { error: 'request-failed' };
    }
    if (settleAfter) {
      publish(update);
      const unlock = () => publish({ pending: false });
      void settleAfter.then(unlock, unlock);
    } else {
      publish({ ...update, pending: false });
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
      if (state.pending || state.step === 'signed-up' || state.step === 'two-factor-required' || handoffId) return;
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
      // Cancellation can take ownership before begin returns an ID.
      const attempt = Promise.resolve().then(() => social.handoff.begin({
        returnTo: social.returnTo,
        regionId: social.regionId
      }));
      starting = attempt;
      publish({ pending: true, error: null });
      let redirectTo: URL | undefined;
      let error: AuthFnSignUpError = 'request-failed';
      try {
        const begun = await attempt;
        if (starting !== attempt) return;
        handoffId = begun.handoffId;
        const result = await social.startSocialSignIn({ provider, ...begun.start });
        if (result.ok) {
          const url = new URL(result.data.redirectTo);
          if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) redirectTo = url;
        } else {
          error = signUpError(result.error.code);
        }
      } catch {
        // Setup, transport and invalid redirect URLs use the same fixed error.
      }
      if (starting !== attempt) return;
      starting = undefined;
      if (!redirectTo || !handoffId) {
        const update = handoffId ? await retireHandoff(error) : { error };
        publish({ ...update, pending: false });
        return;
      }

      const redirect = { id: handoffId, failed: false };
      navigation = redirect;
      // Same-page returns and cancellation can run while the app navigates.
      publish({ step: 'awaiting-handoff', pending: false });
      try {
        if (navigation === redirect) await social.onRedirect(redirectTo.href);
      } catch {
        if (navigation !== redirect || handoffId !== redirect.id) return;
        if (state.pending) {
          // Callback processing owns the handoff until its result is known.
          redirect.failed = true;
        } else {
          await run(() => retireHandoff('redirect-failed'));
        }
      } finally {
        if (navigation === redirect && !redirect.failed) navigation = undefined;
      }
    },
    async cancelSocialHandoff() {
      const attempt = starting;
      const completion = completing;
      if (completion?.onboarding) return;
      if (!attempt && !completion && (state.pending || !handoffId)) return;
      starting = undefined;
      completing = undefined;
      navigation = undefined;
      completion?.controller.abort();
      // A fresh model needs the return itself to retire the origin-bound record.
      // A running app handler must finish its session work before another attempt starts.
      const settleAfter = completion?.handling ?? (handoffId ? undefined : completion?.returning);
      await run(async () => {
        if (!handoffId && attempt) {
          const begun = await attempt.catch(() => undefined);
          handoffId = begun?.handoffId;
        }
        return handoffId ? retireHandoff(null) : { step: 'handoff-cancelled' };
      }, settleAfter);
    },
    async completeSocialHandoff(callbackUrl) {
      const { pending, step, error } = state;
      if (!social || pending || step === 'signed-up' || step === 'two-factor-required' || step === 'handoff-cancelled') return;
      const controller = new AbortController();
      const expectedHandoffId = handoffId;
      const callback = typeof callbackUrl === 'string' ? callbackUrl : callbackUrl.href;
      const attempt: HandoffCompletion = {
        controller,
        returning: Promise.resolve().then(() => social.handoff.complete(callback, expectedHandoffId, controller.signal))
      };
      completing = attempt;
      publish({ pending: true, error: null });
      let update: Partial<AuthFnSignUpState> = { error };
      try {
        const result = await attempt.returning;
        if (completing !== attempt || result.status === 'not-callback') return;

        // Origin mismatches and failures before accessing the record leave
        // the stored handoff available for the real return.
        const consumed = result.status !== 'failed'
          || (handoffId && result.handoffId === handoffId && result.reason !== 'origin-mismatch');
        update = {};
        if (consumed) {
          handoffId = undefined;
          update = { step: state.provider ? 'provider-selected' : 'password' };
        }

        try {
          attempt.handling = Promise.resolve().then(() => {
            if (!controller.signal.aborted) return social.onHandoff(result);
          });
          await attempt.handling;
        } catch {
          update = { ...update, error: 'handoff-callback-failed' };
          return;
        } finally {
          attempt.handling = undefined;
        }
        if (completing !== attempt) return;
        if (result.status === 'completed') {
          attempt.onboarding = true;
          update = await onboard(result.session);
        } else if (result.status === 'two-factor-required') {
          update = { step: 'two-factor-required', provider: null };
        } else {
          update = { ...update, error: 'handoff-failed' };
        }
      } catch {
        update = { error: 'request-failed' };
      } finally {
        if (completing === attempt) {
          completing = undefined;
          if (navigation?.failed) {
            const { id } = navigation;
            navigation = undefined;
            if (handoffId === id) update = await retireHandoff('redirect-failed');
          }
          publish({ ...update, pending: false });
        }
      }
    }
  };
}

function signUpError(code: string): AuthFnSignUpError {
  switch (code) {
    case 'AUTHFN_VALIDATION_ERROR': return 'invalid-sign-up-details';
    case 'AUTHFN_CONFLICT':
    case 'AUTHFN_ACCOUNT_ALREADY_EXISTS': return 'account-conflict';
    case 'AUTHFN_EMAIL_NOT_VERIFIED': return 'email-not-verified';
    case 'AUTHFN_RATE_LIMITED': return 'rate-limited';
    default: return 'request-failed';
  }
}
