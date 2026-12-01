import type { Route } from '@superfunctions/http';
import { createAuthFnRouteMeta } from 'authfn/http/router';
import { AuthFnPlacementDirectoryUnavailableError } from 'authfn/core/errors';
import { authenticateClient, handleOAuth, OAuthError, oauthJson, readFormBody } from '../http.js';
import type { OAuthProviderRuntime } from '../runtime.js';
import type { IssuedTokens } from '../store.js';
import { exchangeDeviceCode, OAUTH_DEVICE_CODE_GRANT_TYPE } from '../device/index.js';
import { exchangeAuthorizationCode } from './code.js';
import { refreshAccessToken } from './refresh.js';

export const OAUTH_TOKEN_PATH = '/oauth/token';

function exchange(
  runtime: OAuthProviderRuntime,
  client: Awaited<ReturnType<typeof authenticateClient>>,
  params: Map<string, string>
): Promise<IssuedTokens> {
  const grantType = params.get('grant_type');
  if (grantType === 'authorization_code') {
    return exchangeAuthorizationCode(runtime, client, params);
  }
  if (grantType === 'refresh_token') {
    return refreshAccessToken(runtime, client, params);
  }
  if (grantType === OAUTH_DEVICE_CODE_GRANT_TYPE && runtime.config.deviceAuthorization) {
    return exchangeDeviceCode(runtime, client, params);
  }
  throw grantType
    ? new OAuthError('unsupported_grant_type', 'This grant type is not supported')
    : new OAuthError('invalid_request', 'Parameter grant_type is required');
}

export function createTokenRoute(runtime: OAuthProviderRuntime): Route {
  return {
    method: 'POST',
    path: OAUTH_TOKEN_PATH,
    meta: createAuthFnRouteMeta('oauthToken', 'OAuth 2.1 token endpoint', { mode: 'none' }),
    handler: (request) => handleOAuth(async () => {
      const params = await readFormBody(request);
      const client = await authenticateClient(runtime, request, params);
      let issued: IssuedTokens;
      try {
        issued = await exchange(runtime, client, params);
      } catch (error) {
        // The credential index failed before the commit point: nothing was
        // spent or returned, so the client may retry.
        if (error instanceof AuthFnPlacementDirectoryUnavailableError) {
          throw new OAuthError('temporarily_unavailable', 'Token issuance is temporarily unavailable; try again later', 503);
        }
        throw error;
      }

      // RFC 6749 5.1: the response carries Cache-Control: no-store.
      return oauthJson({
        access_token: issued.accessToken,
        token_type: 'Bearer',
        expires_in: issued.accessTokenExpiresIn,
        refresh_token: issued.refreshToken,
        scope: issued.scopes.join(' ')
      });
    })
  };
}
