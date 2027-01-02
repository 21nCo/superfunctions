import { createModelState } from './model-state.js';
import { SIGNED_OUT_CODES } from './sessions-screen.js';
import type { AuthFnClient } from './types.js';

export type AuthFnTwoFactorEnrollmentClient = Pick<AuthFnClient, 'enableTwoFactor' | 'confirmTwoFactor'>;

export type AuthFnTwoFactorEnrollmentError =
  | 'missing-code'
  /** The server gives one answer for a wrong code, an expired code and a code already used. */
  | 'invalid-or-expired-code'
  | 'rate-limited'
  | 'already-enabled'
  | 'not-allowed'
  | 'enrollment-not-found'
  | 'signed-out'
  | 'request-failed';

export interface AuthFnTwoFactorEnrollmentState {
  readonly step: 'start' | 'confirm' | 'recovery-codes' | 'enabled' | 'abandoned';
  readonly pending: boolean;
  readonly error: AuthFnTwoFactorEnrollmentError | null;
  /**
   * A confirmation ended without a clear answer, so the server may have turned two-factor on. Stays true until
   * a later confirmation or start settles it, also after the enrollment is abandoned. Tell the user to keep the
   * authenticator entry, and read the account to find out.
   */
  readonly mayBeEnabled: boolean;
}

/** What the user adds to an authenticator app. */
export interface AuthFnTwoFactorSetup {
  readonly secret: string;
  readonly otpauthUri: string;
}

/** Create one per enrollment screen and signed-in account. */
export interface AuthFnTwoFactorEnrollmentModel {
  getState(): AuthFnTwoFactorEnrollmentState;
  /** Subscribes to future snapshots. Use getState() to read the current snapshot. */
  subscribe(listener: (state: AuthFnTwoFactorEnrollmentState) => void): () => void;
  /**
   * Requests a new secret and new recovery codes. They replace earlier unconfirmed ones on the server, also
   * those another tab still shows.
   */
  start(): Promise<void>;
  /** The secret to show. Null outside the `confirm` step. */
  getSetup(): AuthFnTwoFactorSetup | null;
  /**
   * While `mayBeEnabled` is true the model stays in `confirm`, also after `signed-out` or `not-allowed`. The next
   * code from the authenticator settles whether two-factor is on and brings the recovery codes. After
   * `signed-out`, keep the model while the same user signs in again, which can already ask for a code. Call
   * abandon() if another account signs in.
   */
  confirm(code: string): Promise<void>;
  /**
   * Drops the secret and the recovery codes of an unconfirmed enrollment. While the secret is still being
   * requested, `pending` stays true until the answer arrives and is dropped; then `start` works again.
   * Has no effect while a code is being checked, because the answer may bring the recovery codes.
   *
   * This is the final discard. To let the user leave and come back, keep the model and do not call it: the
   * `confirm` step stays as it is. While `mayBeEnabled` is true, ask the user first, because these recovery
   * codes may already be the valid ones and cannot be shown again.
   */
  abandon(): void;
  /** The codes to show. Null outside the `recovery-codes` step. */
  getRecoveryCodes(): readonly string[] | null;
  /** The user has saved the codes. They are dropped and cannot be read again. */
  acknowledgeRecoveryCodes(): void;
}

interface Enrollment {
  id: string;
  setup: AuthFnTwoFactorSetup;
  recoveryCodes: readonly string[];
}

/**
 * UI-neutral two-factor enrollment. The secret and the recovery codes stay out of snapshots, so logging or
 * persisting the state cannot record them. Screens read them through getSetup() and getRecoveryCodes().
 */
export function createAuthFnTwoFactorEnrollmentModel(
  client: AuthFnTwoFactorEnrollmentClient
): AuthFnTwoFactorEnrollmentModel {
  const { getState, subscribe, publish } = createModelState<AuthFnTwoFactorEnrollmentState>({
    step: 'start', pending: false, error: null, mayBeEnabled: false
  });
  let enrollment: Enrollment | null = null;

  return {
    getState,
    subscribe,
    async start() {
      const { step, pending } = getState();
      if (pending || (step !== 'start' && step !== 'abandoned')) return;
      publish({ step: 'start', pending: true, error: null });
      let created: Enrollment | null = null;
      let error: AuthFnTwoFactorEnrollmentError = 'request-failed';
      try {
        const result = await client.enableTwoFactor();
        if (result.ok) created = readEnrollment(result.data);
        else error = enrollmentError(result.error.code);
      } catch {
        // Custom clients can throw. Snapshots only expose the errors defined here.
      }
      if (getState().step === 'abandoned') {
        return publish({ pending: false, ...(error === 'already-enabled' && { error, mayBeEnabled: false }) });
      }
      enrollment = created;
      if (created) return publish({ step: 'confirm', pending: false, mayBeEnabled: false });
      publish({ pending: false, error, ...(error === 'already-enabled' && { mayBeEnabled: false }) });
    },
    getSetup: () => (getState().step === 'confirm' && enrollment?.setup) || null,
    async confirm(code) {
      if (getState().pending || getState().step !== 'confirm' || !enrollment) return;
      const value = code.trim();
      if (!value) return publish({ error: 'missing-code' });
      publish({ pending: true, error: null });
      // Without a clear answer the enrollment is kept: the server may have confirmed it.
      let update: Partial<AuthFnTwoFactorEnrollmentState> = { error: 'request-failed', mayBeEnabled: true };
      try {
        const result = await client.confirmTwoFactor({ code: value });
        if (!result.ok) {
          const error = enrollmentError(result.error.code);
          // These refusals come before the code is checked, so they say nothing about an earlier confirmation.
          const refused = error === 'not-allowed' || error === 'signed-out';
          // The server can confirm and then find the session gone. The CSRF token is checked before that.
          const unclear = error === 'enrollment-not-found' ||
            (error === 'request-failed' && result.error.code !== 'AUTHFN_CSRF_INVALID');
          if (refused && !getState().mayBeEnabled) update = { step: 'start', error };
          else update = { error, ...(unclear && { mayBeEnabled: true }) };
        } else if (result.data?.enabled === true && (result.data.enrollmentId ?? enrollment.id) === enrollment.id) {
          // The Python server names no enrollment in its answer.
          // A server can be set up to issue no recovery codes.
          update = { step: enrollment.recoveryCodes.length > 0 ? 'recovery-codes' : 'enabled', mayBeEnabled: false };
        }
      } catch {
        // Custom clients can throw.
      }
      if (update.step === 'start' || update.step === 'enabled') enrollment = null;
      publish({ ...update, pending: false });
    },
    abandon() {
      const { step, pending } = getState();
      // In `start` only a pending request can be abandoned, in `confirm` only an idle one.
      if (pending ? step !== 'start' : step !== 'confirm') return;
      enrollment = null;
      publish({ step: 'abandoned', error: null });
    },
    getRecoveryCodes: () => (getState().step === 'recovery-codes' && enrollment?.recoveryCodes) || null,
    acknowledgeRecoveryCodes() {
      if (getState().step !== 'recovery-codes') return;
      enrollment = null;
      publish({ step: 'enabled' });
    }
  };
}

/** Null for a success without usable material, such as an empty 2xx answer. */
function readEnrollment({ enrollmentId: id, secret, otpauthUri, recoveryCodes }: {
  enrollmentId: string;
  secret: string;
  otpauthUri: string;
  recoveryCodes: string[];
}): Enrollment | null {
  const isText = (value: unknown) => typeof value === 'string' && value !== '';
  if (![id, secret, otpauthUri].every(isText) || !Array.isArray(recoveryCodes) || !recoveryCodes.every(isText)) {
    return null;
  }
  return { id, setup: Object.freeze({ secret, otpauthUri }), recoveryCodes: Object.freeze([...recoveryCodes]) };
}

function enrollmentError(code: string): AuthFnTwoFactorEnrollmentError {
  if (SIGNED_OUT_CODES.has(code)) return 'signed-out';
  switch (code) {
    case 'AUTHFN_2FA_INVALID_CODE': return 'invalid-or-expired-code';
    case 'AUTHFN_RATE_LIMITED': return 'rate-limited';
    case 'AUTHFN_CONFLICT': return 'already-enabled';
    case 'AUTHFN_2FA_ENROLLMENT_FORBIDDEN': return 'not-allowed';
    case 'AUTHFN_NOT_FOUND': return 'enrollment-not-found';
    default: return 'request-failed';
  }
}
