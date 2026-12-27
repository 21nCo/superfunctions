import { bindRegionalChallengeCompletion } from './regional-client.js';
import type {
  AuthFnClient,
  AuthFnErrorEnvelope,
  AuthFnSession,
  AuthFnSuccessEnvelope
} from './types.js';

export type AuthFnSignInClient = Pick<AuthFnClient,
  'signInWithPassword' | 'sendOtp' | 'verifyOtp' | 'completeTwoFactorChallenge'>;

type Step =
  | { kind: 'password' | 'email' | 'signed-in' }
  | { kind: 'email-code'; email: string }
  | {
    kind: 'two-factor';
    challengeId: string;
    expiresAt: number | undefined;
    restartAt: 'password' | 'email';
    complete: AuthFnSignInClient['completeTwoFactorChallenge'];
  };

export type AuthFnSignInError =
  | 'invalid-email'
  | 'missing-password'
  | 'missing-code'
  | 'invalid-credentials'
  | 'email-not-verified'
  | 'rate-limited'
  | 'invalid-email-code'
  | 'expired-email-code'
  | 'replayed-email-code'
  | 'invalid-two-factor-code'
  | 'two-factor-restart-required'
  | 'request-failed'
  | 'redirect-failed';

export interface AuthFnSignInState {
  readonly step: Step['kind'];
  readonly pending: boolean;
  readonly error: AuthFnSignInError | null;
}

export interface AuthFnSignInOptions {
  /** Called once a sign-in has issued a cookie session, after any second factor. */
  onRedirect(session: AuthFnSession): void | Promise<void>;
}

export interface AuthFnSignInModel {
  getState(): AuthFnSignInState;
  /** Subscribes to future changes. Read the current snapshot with getState(). */
  subscribe(listener: (state: AuthFnSignInState) => void): () => void;
  /** Starts over with the chosen method. Ignored while pending or after success. */
  selectMethod(method: 'password' | 'email-otp'): void;
  submitPassword(input: { email: string; password: string }): Promise<void>;
  requestEmailCode(email: string): Promise<void>;
  resendEmailCode(): Promise<void>;
  submitEmailCode(code: string): Promise<void>;
  submitTwoFactorCode(code: string): Promise<void>;
}

/** UI-neutral cookie sign-in. Credentials and challenge IDs stay out of snapshots. */
export function createAuthFnSignInModel(
  client: AuthFnSignInClient,
  options: AuthFnSignInOptions
): AuthFnSignInModel {
  const listeners = new Set<(state: AuthFnSignInState) => void>();
  const notificationQueue: Array<() => void> = [];
  let step: Step = { kind: 'password' };
  let state: AuthFnSignInState = Object.freeze({ step: step.kind, pending: false, error: null });

  function publish(pending: boolean, error: AuthFnSignInError | null): void {
    const snapshot = Object.freeze({ step: step.kind, pending, error });
    state = snapshot;
    const subscribers = [...listeners];
    notificationQueue.push(() => {
      for (const listener of subscribers) listener(snapshot);
    });
    // A subscriber can publish again. Finish delivering this snapshot first.
    if (notificationQueue.length > 1) return;
    try {
      for (const notify of notificationQueue) notify();
    } finally {
      notificationQueue.length = 0;
    }
  }

  async function run(action: () => Promise<AuthFnSignInError | null>): Promise<void> {
    let error: AuthFnSignInError | null = 'request-failed';
    try {
      publish(true, null);
      error = await action();
    } catch {
      // Custom clients can throw. The snapshot only exposes model-defined errors.
    } finally {
      publish(false, error);
    }
  }

  async function finish(
    result: AuthFnErrorEnvelope | AuthFnSuccessEnvelope<{ session: AuthFnSession | null } | { verified: true }>
  ): Promise<AuthFnSignInError | null> {
    if (!result.ok) {
      const { code, details } = result.error;
      const challengeId = details?.challengeId;
      if (step.kind === 'two-factor') {
        // Python uses the same detail-free error for a wrong code and an expired challenge.
        const expiredWithoutDetails = challengeId === undefined && details?.userId === undefined &&
          step.expiresAt !== undefined && step.expiresAt <= Date.now();
        if (code === 'AUTHFN_NOT_FOUND' ||
          (code === 'AUTHFN_2FA_INVALID_CODE' && (challengeId === step.challengeId || expiredWithoutDetails))) {
          step = { kind: step.restartAt };
          return 'two-factor-restart-required';
        }
      }
      if ((step.kind === 'password' || step.kind === 'email-code') && code === 'AUTHFN_2FA_REQUIRED' &&
        typeof challengeId === 'string' && challengeId.trim()) {
        const expiresAt = details?.expiresAt;
        step = {
          kind: 'two-factor',
          challengeId,
          expiresAt: typeof expiresAt === 'string' ? Date.parse(expiresAt) : undefined,
          restartAt: step.kind === 'password' ? 'password' : 'email',
          complete: bindRegionalChallengeCompletion(result, (input) => client.completeTwoFactorChallenge(input))
        };
        return null;
      }
      return signInError(result.error);
    }

    const data = result.data;
    const session = data && 'session' in data ? data.session : null;
    if (session?.type !== 'session' || !session.id) return 'request-failed';

    step = { kind: 'signed-in' };
    try {
      await options.onRedirect(session);
      return null;
    } catch {
      return 'redirect-failed';
    }
  }

  async function sendCode(email: string): Promise<AuthFnSignInError | null> {
    const result = await client.sendOtp({ email, purpose: 'sign-in' });
    if (!result.ok) return signInError(result.error);
    if (result.data?.sent !== true) return 'request-failed';
    step = { kind: 'email-code', email };
    return null;
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    selectMethod(method) {
      if (state.pending || step.kind === 'signed-in') return;
      const kind = method === 'password' ? 'password' : 'email';
      if (step.kind === kind && state.error === null) return;
      step = { kind };
      publish(false, null);
    },
    async submitPassword({ email, password }) {
      if (state.pending || step.kind !== 'password') return;
      const address = email.trim();
      if (!address.includes('@')) return publish(false, 'invalid-email');
      if (!password) return publish(false, 'missing-password');
      await run(async () => finish(await client.signInWithPassword({ email: address, password })));
    },
    async requestEmailCode(email) {
      if (state.pending || step.kind !== 'email') return;
      const address = email.trim();
      if (!address.includes('@')) return publish(false, 'invalid-email');
      await run(() => sendCode(address));
    },
    async resendEmailCode() {
      if (state.pending || step.kind !== 'email-code') return;
      const { email } = step;
      await run(() => sendCode(email));
    },
    async submitEmailCode(code) {
      if (state.pending || step.kind !== 'email-code') return;
      const { email } = step;
      const value = code.trim();
      if (!value) return publish(false, 'missing-code');
      await run(async () => finish(await client.verifyOtp({ email, code: value, purpose: 'sign-in' })));
    },
    async submitTwoFactorCode(code) {
      if (state.pending || step.kind !== 'two-factor') return;
      const { challengeId, complete } = step;
      const value = code.trim();
      if (!value) return publish(false, 'missing-code');
      await run(async () => finish(await complete({ challengeId, code: value })));
    }
  };
}

function signInError({ code }: AuthFnErrorEnvelope['error']): AuthFnSignInError {
  switch (code) {
    case 'AUTHFN_INVALID_CREDENTIALS': return 'invalid-credentials';
    case 'AUTHFN_EMAIL_NOT_VERIFIED': return 'email-not-verified';
    case 'AUTHFN_RATE_LIMITED': return 'rate-limited';
    case 'AUTHFN_OTP_INVALID': return 'invalid-email-code';
    case 'AUTHFN_OTP_EXPIRED': return 'expired-email-code';
    case 'AUTHFN_OTP_REPLAYED': return 'replayed-email-code';
    case 'AUTHFN_2FA_INVALID_CODE': return 'invalid-two-factor-code';
    default: return 'request-failed';
  }
}
