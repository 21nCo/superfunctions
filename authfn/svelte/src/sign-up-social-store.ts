import {
  createAuthFnSignUpModel,
  type AuthFnSignUpClient,
  type AuthFnSignUpModel,
  type AuthFnSignUpOptions,
  type AuthFnSignUpState
} from '@authfn/client';
import type { Readable } from 'svelte/store';
import { toReadable } from './model-readable.js';

export interface AuthFnSignUpStore
  extends Readable<AuthFnSignUpState>, Omit<AuthFnSignUpModel, 'getState' | 'subscribe'> {}

/** Exposes the sign-up and social handoff model as a Svelte readable store. */
export function createAuthFnSignUpStore(client: AuthFnSignUpClient, options: AuthFnSignUpOptions): AuthFnSignUpStore {
  const { getState, subscribe, ...actions } = createAuthFnSignUpModel(client, options);
  return { ...toReadable({ getState, subscribe }), ...actions };
}
