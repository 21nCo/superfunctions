import {
  createAuthFnPasswordChangeModel,
  createAuthFnPasswordResetModel,
  type AuthFnPasswordChangeClient,
  type AuthFnPasswordChangeModel,
  type AuthFnPasswordChangeState,
  type AuthFnPasswordOptions,
  type AuthFnPasswordResetClient,
  type AuthFnPasswordResetModel,
  type AuthFnPasswordResetState
} from '@authfn/client';
import { readable, type Readable } from 'svelte/store';

export interface AuthFnPasswordResetStore
  extends Readable<AuthFnPasswordResetState>, Omit<AuthFnPasswordResetModel, 'getState' | 'subscribe'> {}

export interface AuthFnPasswordChangeStore
  extends Readable<AuthFnPasswordChangeState>, Omit<AuthFnPasswordChangeModel, 'getState' | 'subscribe'> {}

/** Request a code and submit the reset. Keep the form fields in the app and clear them on completion or cancellation. */
export function createAuthFnPasswordResetStore(
  client: AuthFnPasswordResetClient,
  options: AuthFnPasswordOptions
): AuthFnPasswordResetStore {
  const { getState, subscribe, ...actions } = createAuthFnPasswordResetModel(client, options);
  return { ...passwordReadable(getState, subscribe), ...actions };
}

/**
 * Change a signed-in user's password. Keep the form fields in the app and clear
 * them on completion or cancellation. A client without password change reports
 * `unavailable` on submission.
 */
export function createAuthFnPasswordChangeStore(
  client: Partial<AuthFnPasswordChangeClient>,
  options: AuthFnPasswordOptions
): AuthFnPasswordChangeStore {
  const { getState, subscribe, ...actions } = createAuthFnPasswordChangeModel(client, options);
  return { ...passwordReadable(getState, subscribe), ...actions };
}

function passwordReadable<State>(
  getState: () => State,
  subscribe: (run: (state: State) => void) => () => void
): Readable<State> {
  return readable(getState(), (set) => {
    set(getState());
    return subscribe(set);
  });
}
