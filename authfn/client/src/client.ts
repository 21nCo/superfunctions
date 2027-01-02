import { createAuthFnHttpClient } from './http-client.js';
import type { AuthFnOAuthConsentClient } from './oauth-consent-model.js';
import { createSessionReuse, createSessionSource, type SessionReuse } from './session-reuse.js';
import { createAuthFnSessionTransportAuth } from './transport-auth-internal.js';
import type {
  AuthFnClient,
  AuthFnClientOptions,
  AuthFnPasswordChangeClient,
  AuthFnSessionReuseClient,
  AuthFnSocialHandoffClient
} from './types.js';

type BuiltInAuthFnClient = AuthFnClient & AuthFnSocialHandoffClient & AuthFnPasswordChangeClient &
  AuthFnSessionReuseClient & AuthFnOAuthConsentClient;
const AUTHORIZE_PATH = '/oauth/authorize';

export function createAuthFnClient(options: AuthFnClientOptions = {}) {
  return createAuthFnClientWithReuse(options, createSessionReuse(options.sessionReuse));
}

/**
 * Builds a client on the given reuse state, which the clients of a regional
 * client share. Not exported from the package.
 */
export function createAuthFnClientWithReuse(
  options: AuthFnClientOptions,
  reuse: SessionReuse | undefined,
  consentClient?: symbol
): BuiltInAuthFnClient {
  const plainHttp = createAuthFnHttpClient(options, consentClient);
  const http = reuse ? reuse.guard(plainHttp) : plainHttp;
  const sessionSource = reuse ? createSessionSource(options) : undefined;

  return {
    loadOAuthConsent: (query) => http.requestJson({
      method: 'GET', path: AUTHORIZE_PATH, oauthConsent: query
    }),
    decideOAuthConsent: (params, decision) => http.requestJson({
      method: 'POST', path: AUTHORIZE_PATH, oauthConsent: params, csrf: true, body: { ...params, decision }
    }),
    createTransportAuth: (input) =>
      createAuthFnSessionTransportAuth({
        credentials: options.credentials,
        bearerToken: options.bearerToken,
        ...input,
        cookieAccessor: input?.cookieAccessor ?? options.cookieAccessor,
        cookiePrefix: input?.cookiePrefix ?? options.cookiePrefix
      }),
    getSession: (input) => {
      if (reuse && sessionSource) {
        return reuse.getSession(sessionSource, input);
      }
      if (input?.fresh) {
        // Another region of a regional client can have an answer kept.
        reuse?.invalidate();
      }
      return http.requestJson({
        method: 'GET',
        path: '/session',
        ...(input?.signal ? { signal: input.signal } : {})
      });
    },
    invalidateSession: () => reuse?.invalidate(),
    getAccountDetails: () =>
      http.requestJson({
        method: 'GET',
        path: '/account'
      }),
    deleteAccount: () =>
      http.requestJson({
        method: 'DELETE',
        path: '/account',
        csrf: true
      }),
    signUpWithPassword: (input) =>
      http.requestJson({
        method: 'POST',
        path: '/sign-up/password',
        body: input,
        // Adding a password to the signed-in account needs the CSRF token.
        csrf: true
      }),
    signInWithPassword: (input) =>
      http.requestJson({
        method: 'POST',
        path: '/sign-in/password',
        body: input
      }),
    signOut: (input) =>
      http.requestJson({
        method: 'POST',
        path: '/sign-out',
        body: input ?? {},
        csrf: true
      }),
    listSessions: () =>
      http.requestJson({
        method: 'GET',
        path: '/sessions'
      }),
    revokeSession: (input) =>
      http.requestJson({
        method: 'POST',
        path: `/sessions/${encodeURIComponent(input.sessionId)}/revoke`,
        csrf: true
      }),
    sendOtp: (input) =>
      http.requestJson({
        method: 'POST',
        path: '/otp/send',
        body: input
      }),
    startPasswordReset: (input) =>
      http.requestJson({
        method: 'POST',
        path: '/password/reset/start',
        body: input
      }),
    verifyOtp: (input) =>
      http.requestJson({
        method: 'POST',
        path: '/otp/verify',
        body: input,
        // A signed-in user verifying their own email proves they hold the
        // account with the CSRF token; without it the code counts as a first
        // proof of the mailbox by someone else.
        csrf: true
      }),
    completePasswordReset: (input) =>
      http.requestJson({
        method: 'POST',
        path: '/password/reset/complete',
        body: input
      }),
    changePassword: (input) =>
      http.requestJson({
        method: 'POST',
        path: '/password/change',
        body: { currentPassword: input.currentPassword, newPassword: input.newPassword },
        csrf: true,
        sensitiveBody: 'password-change'
      }),
    startSocialSignIn: (input) =>
      http.requestJson({
        method: 'POST',
        path: '/social/start',
        body: input
      }),
    disconnectSocialAccount: (input) =>
      http.requestJson({
        method: 'POST',
        path: `/social/disconnect/${encodeURIComponent(input.provider)}`,
        csrf: true
      }),
    exchangeSocialHandoff: (input) =>
      http.requestJson({
        method: 'POST',
        path: '/social/handoff/exchange',
        body: input,
        sensitiveBody: true
      }),
    startNativeHandoff: () =>
      http.requestJson({
        method: 'POST',
        path: '/handoff/native/start',
        csrf: true
      }),
    startWebHandoff: (input) =>
      http.requestJson({
        method: 'POST',
        path: '/handoff/web/start',
        body: input ?? {}
      }),
    createApiKey: (input) =>
      http.requestJson({
        method: 'POST',
        path: '/api-keys',
        body: input,
        csrf: true
      }),
    listApiKeys: (input) => {
      const query = new URLSearchParams();
      if (input?.limit !== undefined) query.set('limit', String(input.limit));
      if (input?.cursor !== undefined) query.set('cursor', input.cursor);
      const search = query.toString();
      return http.requestJson({
        method: 'GET',
        path: search ? `/api-keys?${search}` : '/api-keys'
      });
    },
    revokeApiKey: (input) =>
      http.requestJson({
        method: 'DELETE',
        path: `/api-keys/${encodeURIComponent(input.keyId)}`,
        csrf: true
      }),
    enableTwoFactor: () =>
      http.requestJson({
        method: 'POST',
        path: '/2fa/enroll',
        csrf: true
      }),
    confirmTwoFactor: (input) =>
      http.requestJson({
        method: 'POST',
        path: '/2fa/confirm',
        body: input,
        csrf: true
      }),
    completeTwoFactorChallenge: (input) =>
      http.requestJson({
        method: 'POST',
        path: '/2fa/challenge',
        body: input
      }),
    disableTwoFactor: (input) =>
      http.requestJson({
        method: 'POST',
        path: '/2fa/disable',
        body: input,
        csrf: true
      }),
    lookupRegion: (input) =>
      http.requestJson({
        method: 'POST',
        path: '/regions/lookup',
        body: input
      }),
    getEnvironment: () =>
      http.requestJson({
        method: 'GET',
        path: '/environment'
      })
  };
}
