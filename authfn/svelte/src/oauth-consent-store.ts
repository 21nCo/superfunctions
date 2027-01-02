import {
  createAuthFnOAuthConsentModel,
  type AuthFnOAuthConsentModel,
  type AuthFnOAuthConsentOptions,
  type AuthFnOAuthConsentSource,
  type AuthFnOAuthConsentState
} from '@authfn/client';
import { readable, type Readable } from 'svelte/store';

export interface AuthFnOAuthConsentStore
  extends Readable<AuthFnOAuthConsentState>, Omit<AuthFnOAuthConsentModel, 'getState' | 'subscribe'> {}

export function createAuthFnOAuthConsentStore(
  source: AuthFnOAuthConsentSource,
  options: AuthFnOAuthConsentOptions
): AuthFnOAuthConsentStore {
  const { getState, subscribe: subscribeToModel, ...actions } = createAuthFnOAuthConsentModel(source, options);
  const { subscribe } = readable(getState(), (set) => {
    set(getState());
    return subscribeToModel(set);
  });
  return { subscribe, ...actions };
}
