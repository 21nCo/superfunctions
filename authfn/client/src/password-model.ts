import type { AuthFnClient, AuthFnErrorEnvelope, AuthFnPasswordChangeClient, AuthFnSuccessEnvelope } from './types.js';

export type AuthFnPasswordResetClient = Pick<AuthFnClient, 'startPasswordReset' | 'completePasswordReset'>;

export type AuthFnPasswordError =
  | 'invalid-email'
  | 'missing-code'
  | 'missing-current-password'
  | 'missing-new-password'
  | 'invalid-code'
  | 'expired-code'
  | 'replayed-code'
  | 'invalid-credentials'
  | 'invalid-input'
  | 'session-required'
  | 'rate-limited'
  | 'unavailable'
  | 'request-failed'
  | 'update-unconfirmed'
  | 'handoff-failed';

type PasswordState<Step extends string> = Readonly<{
  step: Step | 'complete' | 'cancelled';
  pending: boolean;
  error: AuthFnPasswordError | null;
}>;

export type AuthFnPasswordResetState = PasswordState<'email' | 'code'>;
export type AuthFnPasswordChangeState = PasswordState<'password'>;

export interface AuthFnPasswordOptions {
  /** Owns navigation after a confirmed update. A failure reports `handoff-failed` on the complete step. */
  onComplete(): void | Promise<void>;
}

interface PasswordModel<State> {
  getState(): State;
  /** Listens for changes. Read the initial snapshot with getState(). */
  subscribe(listener: (state: State) => void): () => void;
  /**
   * Ends the flow and skips navigation. Once an update is handed to the client,
   * cancellation reports `update-unconfirmed` because the request may still apply.
   */
  cancel(): void;
}

export interface AuthFnPasswordResetModel extends PasswordModel<AuthFnPasswordResetState> {
  requestCode(email: string): Promise<void>;
  /** Requests a fresh code for the address already entered. */
  resendCode(): Promise<void>;
  submitReset(input: { code: string; newPassword: string }): Promise<void>;
}

export interface AuthFnPasswordChangeModel extends PasswordModel<AuthFnPasswordChangeState> {
  submitChange(input: { currentPassword: string; newPassword: string }): Promise<void>;
}

/**
 * Request a code, then submit it with the new password. The model retains the
 * reset address for resends and keeps all form values out of snapshots. The app
 * owns the code and password fields and clears them on `complete` or `cancelled`.
 */
export function createAuthFnPasswordResetModel(
  client: AuthFnPasswordResetClient,
  options: AuthFnPasswordOptions
): AuthFnPasswordResetModel {
  let email = '';
  const { model, run, canSubmit, reject } = createPasswordFlow<'email' | 'code'>('email', options, () => { email = ''; });

  async function sendCode(address: string): Promise<void> {
    await run((signal) => client.startPasswordReset({ email: address }, { signal }), (result) => {
      if (!result.ok) return { error: passwordError(result.error) };
      if (result.data?.sent !== true) return { error: 'request-failed' };
      email = address;
      return { step: 'code' };
    });
  }

  return {
    ...model,
    async requestCode(address) {
      if (!canSubmit('email')) return;
      const value = address.trim();
      if (!value.includes('@')) return reject('invalid-email');
      await sendCode(value);
    },
    async resendCode() {
      if (!canSubmit('code')) return;
      await sendCode(email);
    },
    async submitReset({ code, newPassword }) {
      if (!canSubmit('code')) return;
      const value = code.trim();
      if (!value) return reject('missing-code');
      if (!newPassword) return reject('missing-new-password');
      await run(
        (signal) => client.completePasswordReset({ email, code: value, newPassword }, { signal }),
        updateOutcome,
        'update-unconfirmed'
      );
    }
  };
}

/**
 * Changes the signed-in account's password. The app owns the password fields and
 * clears them on `complete` or `cancelled`. With `update-unconfirmed`, the
 * password may already have changed. A client without `changePassword` reports
 * `unavailable` on submission.
 */
export function createAuthFnPasswordChangeModel(
  client: Partial<AuthFnPasswordChangeClient>,
  options: AuthFnPasswordOptions
): AuthFnPasswordChangeModel {
  const { model, run, canSubmit, reject } = createPasswordFlow('password', options);
  return {
    ...model,
    async submitChange({ currentPassword, newPassword }) {
      if (!canSubmit('password')) return;
      const changePassword = client.changePassword;
      if (!changePassword) return reject('unavailable');
      if (!currentPassword) return reject('missing-current-password');
      if (!newPassword) return reject('missing-new-password');
      await run(
        (signal) => changePassword.call(client, { currentPassword, newPassword }, { signal }),
        updateOutcome,
        'update-unconfirmed'
      );
    }
  };
}

function createPasswordFlow<Step extends string>(initial: Step, options: AuthFnPasswordOptions, clear?: () => void) {
  type State = PasswordState<Step>;
  const listeners = new Set<(state: State) => void>();
  let state: State = Object.freeze({ step: initial, pending: false, error: null });
  let activeRequest: { controller: AbortController; cancelError: AuthFnPasswordError | null } | undefined;

  function publish(step: State['step'], pending: boolean, error: AuthFnPasswordError | null = null): State {
    const snapshot = Object.freeze({ step, pending, error });
    state = snapshot;
    for (const listener of [...listeners]) {
      // Cancellation during a notification can already have delivered a newer state.
      if (state !== snapshot) break;
      try {
        listener(snapshot);
      } catch {
        // A subscriber must not interrupt the operation or delivery to other subscribers.
      }
    }
    return snapshot;
  }

  function reject(error: AuthFnPasswordError): void {
    publish(state.step, false, error);
  }

  async function run<Result>(
    request: (signal: AbortSignal) => Promise<Result>,
    resolve: (result: Result) => { step: Step | 'complete' } | { error: AuthFnPasswordError },
    fallback: AuthFnPasswordError = 'request-failed'
  ): Promise<void> {
    const pending = publish(state.step, true);
    if (state !== pending) return;

    const controller = new AbortController();
    activeRequest = { controller, cancelError: fallback === 'update-unconfirmed' ? fallback : null };
    let outcome: ReturnType<typeof resolve>;
    try {
      const response = await request(controller.signal);
      if (state !== pending) return;
      outcome = resolve(response);
    } catch {
      outcome = { error: fallback };
    } finally {
      activeRequest = undefined;
    }
    if (state !== pending) return;
    if ('error' in outcome) return reject(outcome.error);
    if (outcome.step !== 'complete') {
      publish(outcome.step, false);
      return;
    }

    clear?.();
    publish('complete', true);
    let error: AuthFnPasswordError | null = null;
    try {
      await options.onComplete();
    } catch {
      error = 'handoff-failed';
    }
    publish('complete', false, error);
  }

  const model: PasswordModel<State> = {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    cancel() {
      if (state.step === 'complete' || state.step === 'cancelled') return;
      clear?.();
      const request = activeRequest;
      publish('cancelled', false, request?.cancelError);
      request?.controller.abort();
    }
  };

  return { model, run, reject, canSubmit: (step: Step) => state.step === step && !state.pending };
}

function updateOutcome(
  result: AuthFnSuccessEnvelope<{ passwordUpdated: true }> | AuthFnErrorEnvelope
): { step: 'complete' } | { error: AuthFnPasswordError } {
  if (result.ok) {
    return result.data?.passwordUpdated === true
      ? { step: 'complete' }
      : { error: 'update-unconfirmed' };
  }
  // A write can precede a transport or internal failure. The client also
  // reports a response missing the confirmation flag as an internal error.
  const { code, details } = result.error;
  if (code === 'AUTHFN_NETWORK_ERROR' || code === 'AUTHFN_INTERNAL_ERROR' || details?.passwordMayHaveChanged === true) {
    return { error: 'update-unconfirmed' };
  }
  return { error: passwordError(result.error) };
}

function passwordError({ code }: AuthFnErrorEnvelope['error']): AuthFnPasswordError {
  switch (code) {
    case 'AUTHFN_OTP_INVALID': return 'invalid-code';
    case 'AUTHFN_OTP_EXPIRED': return 'expired-code';
    case 'AUTHFN_OTP_REPLAYED': return 'replayed-code';
    case 'AUTHFN_INVALID_CREDENTIALS': return 'invalid-credentials';
    case 'AUTHFN_VALIDATION_ERROR': return 'invalid-input';
    case 'AUTHFN_UNAUTHENTICATED':
    case 'AUTHFN_SESSION_EXPIRED':
    case 'AUTHFN_SESSION_REVOKED': return 'session-required';
    case 'AUTHFN_RATE_LIMITED': return 'rate-limited';
    case 'AUTHFN_NOT_IMPLEMENTED': return 'unavailable';
    default: return 'request-failed';
  }
}
