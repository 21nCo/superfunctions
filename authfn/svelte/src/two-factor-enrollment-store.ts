import {
  createAuthFnTwoFactorEnrollmentModel,
  type AuthFnTwoFactorEnrollmentClient,
  type AuthFnTwoFactorEnrollmentModel,
  type AuthFnTwoFactorEnrollmentState
} from '@authfn/client';
import type { Readable } from 'svelte/store';
import { toReadable } from './model-readable.js';

export interface AuthFnTwoFactorEnrollmentStore
  extends Readable<AuthFnTwoFactorEnrollmentState>, Omit<AuthFnTwoFactorEnrollmentModel, 'getState' | 'subscribe'> {}

/**
 * Exposes two-factor enrollment as a Svelte readable store. The secret and the recovery codes are not part of
 * the store value: read them with getSetup() and getRecoveryCodes() inside the block for their step.
 */
export function createAuthFnTwoFactorEnrollmentStore(
  client: AuthFnTwoFactorEnrollmentClient
): AuthFnTwoFactorEnrollmentStore {
  const { getState, subscribe, ...actions } = createAuthFnTwoFactorEnrollmentModel(client);
  return { ...toReadable({ getState, subscribe }), ...actions };
}
