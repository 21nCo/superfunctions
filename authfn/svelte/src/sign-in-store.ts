import {
  createAuthFnSignInModel,
  type AuthFnSignInClient,
  type AuthFnSignInModel,
  type AuthFnSignInOptions,
  type AuthFnSignInState
} from '@authfn/client';
import type { Readable } from 'svelte/store';
import { toReadable } from './model-readable.js';

export interface AuthFnSignInStore
  extends Readable<AuthFnSignInState>, Omit<AuthFnSignInModel, 'getState' | 'subscribe'> {}

/** Exposes the sign-in model as a Svelte readable store with bound actions. */
export function createAuthFnSignInStore(
  client: AuthFnSignInClient,
  options: AuthFnSignInOptions
): AuthFnSignInStore {
  const { getState, subscribe, ...actions } = createAuthFnSignInModel(client, options);
  return { ...toReadable({ getState, subscribe }), ...actions };
}
