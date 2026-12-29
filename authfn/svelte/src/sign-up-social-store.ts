import {
  createAuthFnSignUpModel,
  type AuthFnSignUpClient,
  type AuthFnSignUpModel,
  type AuthFnSignUpOptions,
  type AuthFnSignUpState
} from '@authfn/client';
import { readable, type Readable } from 'svelte/store';

export interface AuthFnSignUpStore
  extends Readable<AuthFnSignUpState>, Omit<AuthFnSignUpModel, 'getState' | 'subscribe'> {}

/** Exposes the sign-up and social handoff model as a Svelte readable store. */
export function createAuthFnSignUpStore(client: AuthFnSignUpClient, options: AuthFnSignUpOptions): AuthFnSignUpStore {
  const { getState, subscribe: subscribeToModel, ...actions } = createAuthFnSignUpModel(client, options);
  const { subscribe } = readable(getState(), (set) => {
    set(getState());
    return subscribeToModel(set);
  });
  return { subscribe, ...actions };
}
