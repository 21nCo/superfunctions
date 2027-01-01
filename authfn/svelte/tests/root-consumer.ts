import {
  createAuthFnClientContext,
  createAuthFnRegionalClientContext,
  createAuthFnSessionStore,
  createAuthFnSessionsStore,
  createAuthFnSignInStore,
  getAuthFnClientContext,
  getAuthFnRegionalClientContext,
  type AuthFnSessionStore,
  type AuthFnSessionsStore,
  type AuthFnSignInStore,
} from '@authfn/svelte';

export const context = {
  createAuthFnClientContext,
  createAuthFnRegionalClientContext,
  getAuthFnClientContext,
  getAuthFnRegionalClientContext,
};

export const stores: {
  session: (...args: Parameters<typeof createAuthFnSessionStore>) => AuthFnSessionStore;
  sessions: (...args: Parameters<typeof createAuthFnSessionsStore>) => AuthFnSessionsStore;
  signIn: (...args: Parameters<typeof createAuthFnSignInStore>) => AuthFnSignInStore;
} = {
  session: createAuthFnSessionStore,
  sessions: createAuthFnSessionsStore,
  signIn: createAuthFnSignInStore,
};
