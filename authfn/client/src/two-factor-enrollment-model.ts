import { createModelState } from './model-state.js';
import { SIGNED_OUT_CODES } from './sessions-screen.js';
import type { AuthFnClient, AuthFnErrorEnvelope } from './types.js';

export type AuthFnTwoFactorEnrollmentClient = Pick<AuthFnClient,
  'getSession' | 'enableTwoFactor' | 'confirmTwoFactor'>;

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
   * The server may have turned two-factor on, and the user may not have the recovery codes. True when a
   * confirmation ended without a clear answer, when it was for another enrollment, and when abandon() dropped the
   * codes while a code was being checked or while they were on screen. Stays true until a later answer shows
   * whether two-factor is on. If an abandoned confirmation succeeds after all, it stays true. Tell the user to
   * keep the authenticator entry, and read the account to find out.
   */
  readonly mayBeEnabled: boolean;
}

/** What the user adds to an authenticator app. */
export interface AuthFnTwoFactorSetup {
  readonly secret: string;
  readonly otpauthUri: string;
}

/**
 * Create one per enrollment screen and signed-in account.
 *
 * Call `abandon()` whenever the signed-in account changes, also when another tab changes it. Until the app does,
 * codes already on the screen for the earlier account stay there, and codes already requested for it can still
 * appear within the length of one request.
 */
export interface AuthFnTwoFactorEnrollmentModel {
  getState(): AuthFnTwoFactorEnrollmentState;
  /** Subscribes to future snapshots. Use getState() to read the current snapshot. */
  subscribe(listener: (state: AuthFnTwoFactorEnrollmentState) => void): () => void;
  /**
   * Requests a new secret and new recovery codes. They replace earlier unconfirmed ones on the server, also
   * those another tab still shows. The secret is kept only if the same account is signed in before and after the
   * request.
   *
   * What stays open: if the account changes to another one and back during that request, the model cannot notice
   * and shows the other account's secret, and with the Python server it can later show its recovery codes too.
   */
  start(): Promise<void>;
  /** The secret to show. Null outside the `confirm` step. */
  getSetup(): AuthFnTwoFactorSetup | null;
  /**
   * While `mayBeEnabled` is true, `signed-out` and `not-allowed` do not end the `confirm` step. The next code from
   * the authenticator settles whether two-factor is on and brings the recovery codes. After `signed-out`, keep the
   * model while the same user signs in again, which can already ask for a code. Call abandon() as soon as another
   * account signs in.
   *
   * The recovery codes are shown only if the answer names this enrollment. The Python server names none, so the
   * model then reads the session and shows them only to the account that enrolled.
   *
   * What stays open: if the same account set up two-factor again in another tab, this model can show the replaced
   * codes, which no longer work. The Python server does not name the enrollment, and the TypeScript server keeps
   * the name when it replaces an unconfirmed one.
   */
  confirm(code: string): Promise<void>;
  /**
   * Drops the secret and the recovery codes at once, also while a request runs or the codes are on screen. A late
   * answer brings nothing back. `pending` stays true until it arrives; then `start` works again. Call it when the
   * user gives up, signs out for good, or another account signs in.
   *
   * This is the final discard. To let the user leave and come back, keep the model and do not call it. While
   * `mayBeEnabled` is true or a code is being checked, ask the user first, because these recovery codes may be the
   * valid ones and cannot be shown again.
   */
  abandon(): void;
  /** The codes to show. Null outside the `recovery-codes` step. */
  getRecoveryCodes(): readonly string[] | null;
  /** The user has saved the codes. They are dropped and cannot be read again. */
  acknowledgeRecoveryCodes(): void;
}

interface Enrollment {
  id: string;
  /** The account that was signed in when the secret was requested. */
  owner: string;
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

  // The secret and the codes are referenced only by `enrollment`, never across a request, so dropping it drops them.

  async function readAccount(): Promise<string | undefined> {
    const session = await client.getSession({ fresh: true });
    return session.ok ? session.data?.session?.actorId : undefined;
  }

  async function requestSecret(owner: string): Promise<AuthFnTwoFactorEnrollmentError | null> {
    const result = await client.enableTwoFactor();
    if (!result.ok) return enrollmentError(result.error.code);
    const created = readEnrollment(result.data, owner);
    if (getState().step !== 'abandoned') enrollment = created;
    return created ? null : 'request-failed';
  }

  /** Whether a confirmed enrollment is this one, or null when that cannot be told now. */
  async function isConfirmed(id: string, owner: string, confirmedId: unknown): Promise<boolean | null> {
    if (confirmedId !== undefined && confirmedId !== null) return confirmedId === id;
    const account = await readAccount();
    return account ? account === owner : null;
  }

  return {
    getState,
    subscribe,
    async start() {
      const { step, pending } = getState();
      if (pending || (step !== 'start' && step !== 'abandoned')) return;
      publish({ step: 'start', pending: true, error: null });
      let error: AuthFnTwoFactorEnrollmentError | null = 'request-failed';
      try {
        const session = await client.getSession({ fresh: true });
        const owner = session.ok ? session.data?.session?.actorId : undefined;
        if (!session.ok) error = enrollmentError(session.error.code);
        else if (!owner) error = 'signed-out';
        else if (getState().step !== 'abandoned') {
          error = await requestSecret(owner);
          // The account can change after it was read, and the secret then belongs to another one.
          if (!error && getState().step !== 'abandoned' && await readAccount() !== owner) error = 'request-failed';
        }
      } catch {
        // Custom clients can throw. Snapshots only expose the errors defined here.
        error = 'request-failed';
      }
      if (error) enrollment = null;
      // Both answers settle an earlier confirmation, also when this start was abandoned.
      const settled = (!error || error === 'already-enabled') && { mayBeEnabled: false };
      if (getState().step === 'abandoned') {
        return publish({ pending: false, ...settled, ...(error === 'already-enabled' && { error }) });
      }
      if (error) publish({ pending: false, ...settled, error });
      else publish({ pending: false, ...settled, step: 'confirm' });
    },
    getSetup: () => (getState().step === 'confirm' && enrollment?.setup) || null,
    async confirm(code) {
      const { step, pending, mayBeEnabled } = getState();
      if (pending || step !== 'confirm' || !enrollment) return;
      const { id, owner } = enrollment;
      const value = code.trim();
      if (!value) return publish({ error: 'missing-code' });
      publish({ pending: true, error: null });
      // Without a clear answer the enrollment is kept: the server may have confirmed it.
      let update: Partial<AuthFnTwoFactorEnrollmentState> = { error: 'request-failed', mayBeEnabled: true };
      try {
        const result = await client.confirmTwoFactor({ code: value });
        if (!result.ok) {
          update = confirmationFailure(result.error, mayBeEnabled);
        } else if (result.data?.enabled === true && getState().step !== 'abandoned') {
          const confirmed = await isConfirmed(id, owner, result.data.enrollmentId);
          if (confirmed) {
            // A server can be set up to issue no recovery codes.
            update = { step: enrollment?.recoveryCodes.length ? 'recovery-codes' : 'enabled', mayBeEnabled: false };
          } else if (confirmed === false) {
            // Another account, or a newer enrollment: these codes are not for whoever is signed in now.
            update = { step: 'start', error: 'enrollment-not-found', mayBeEnabled: true };
          }
        }
      } catch {
        // Custom clients can throw.
      }
      if (getState().step === 'abandoned') {
        // The warning goes back only if the answer shows that this code changed nothing.
        return publish({ pending: false, mayBeEnabled: update.mayBeEnabled === undefined ? mayBeEnabled : true });
      }
      if (update.step === 'start' || update.step === 'enabled') enrollment = null;
      publish({ ...update, pending: false });
    },
    abandon() {
      const { step, pending } = getState();
      if (step === 'enabled' || step === 'abandoned' || (step === 'start' && !pending)) return;
      enrollment = null;
      const unseen = step === 'recovery-codes' || (step === 'confirm' && pending);
      publish({ step: 'abandoned', error: null, ...(unseen && { mayBeEnabled: true }) });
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
}, owner: string): Enrollment | null {
  const isText = (value: unknown) => typeof value === 'string' && value !== '';
  if (![id, secret, otpauthUri].every(isText) || !Array.isArray(recoveryCodes) || !recoveryCodes.every(isText)) {
    return null;
  }
  return { id, owner, setup: Object.freeze({ secret, otpauthUri }), recoveryCodes: Object.freeze([...recoveryCodes]) };
}

function confirmationFailure(
  { code, details }: AuthFnErrorEnvelope['error'],
  mayBeEnabled: boolean
): Partial<AuthFnTwoFactorEnrollmentState> {
  const error = enrollmentError(code);
  if (error === 'enrollment-not-found') {
    // The server names the user or the enrollment when there is none to confirm. It names the session when that
    // ended after the confirmation.
    const missing = !details?.sessionId && Boolean(details?.userId || details?.enrollmentId);
    return missing ? { step: 'start', error } : { error, mayBeEnabled: true };
  }
  if (error === 'not-allowed' || error === 'signed-out') {
    // Checked before the code, so these say nothing about an earlier confirmation.
    return mayBeEnabled ? { error } : { step: 'start', error };
  }
  // The CSRF token is checked before the code too.
  return error === 'request-failed' && code !== 'AUTHFN_CSRF_INVALID' ? { error, mayBeEnabled: true } : { error };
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
