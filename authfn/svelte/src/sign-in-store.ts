import {
  createAuthFnSignInModel,
  type AuthFnSignInClient,
  type AuthFnSignInModel,
  type AuthFnSignInOptions,
  type AuthFnSignInState
} from '@authfn/client';
import { readable, type Readable } from 'svelte/store';

export interface AuthFnSignInStore
  extends Readable<AuthFnSignInState>, Omit<AuthFnSignInModel, 'getState' | 'subscribe'> {}

/** Exposes the sign-in model as a Svelte readable store with bound actions. */
export function createAuthFnSignInStore(
  client: AuthFnSignInClient,
  options: AuthFnSignInOptions
): AuthFnSignInStore {
  const { getState, subscribe: subscribeToModel, ...actions } = createAuthFnSignInModel(client, options);
  const { subscribe } = readable(getState(), (set) => {
    set(getState());
    return subscribeToModel(set);
  });
  return { subscribe, ...actions };
}
