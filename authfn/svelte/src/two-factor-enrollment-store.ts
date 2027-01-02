import {
  createAuthFnTwoFactorEnrollmentModel,
  type AuthFnTwoFactorEnrollmentClient,
  type AuthFnTwoFactorEnrollmentModel,
  type AuthFnTwoFactorEnrollmentState
} from '@authfn/client';
import { readable, type Readable } from 'svelte/store';

export interface AuthFnTwoFactorEnrollmentStore
  extends Readable<AuthFnTwoFactorEnrollmentState>, Omit<AuthFnTwoFactorEnrollmentModel, 'getState' | 'subscribe'> {}

/**
 * Exposes two-factor enrollment as a Svelte readable store. The secret and the recovery codes are not part of
 * the store value: read them with getSetup() and getRecoveryCodes() inside the block for their step.
 */
export function createAuthFnTwoFactorEnrollmentStore(
  client: AuthFnTwoFactorEnrollmentClient
): AuthFnTwoFactorEnrollmentStore {
  const { getState, subscribe: subscribeToModel, ...actions } = createAuthFnTwoFactorEnrollmentModel(client);
  const { subscribe } = readable(getState(), (set) => {
    set(getState());
    return subscribeToModel(set);
  });
  return { subscribe, ...actions };
}
