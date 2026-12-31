import type { Route } from '@superfunctions/http';
import { AuthFnValidationError } from 'authfn/core/errors';
import { assertValidCsrf, getCookieSessionState, requireCookieSession } from 'authfn/core/sessions';
import { createAuthFnRouteMeta, readOptionalJson } from 'authfn/http/router';
import { jsonSuccess } from 'authfn/http/envelopes';
import { handleOAuth, OAuthError, oauthErrorResponse, readSingleParams } from '../http.js';
import { isS256Challenge } from '../pkce.js';
import {
  matchesRedirectUri,
  requireResource,
  resolveEndpoints,
  resolveRequestedScopes,
  type OAuthProviderRuntime
} from '../runtime.js';
import {
  createGrantWithCode,
  deleteConsent,
  findConsentScopes,
  OAuthUserDeletedError,
  readGeneration,
  recordConsent,
  revokeGrantWithBoundedRetirement,
  commitApprovalEvent,
  deleteMergedConsents,
  dropApprovalEvent
} from '../store.js';
import type { OAuthAuthorizationRequestParams, OAuthProviderClient, OAuthProviderUser } from '../types.js';

export const OAUTH_AUTHORIZE_PATH = '/oauth/authorize';

/** A validated request, or an error to return to the client's redirect URI. */
type AuthorizationRequest =
  | { ok: true; client: OAuthProviderClient; params: OAuthAuthorizationRequestParams; scopes: string[] }
  | { ok: false; redirectUri: string; state?: string; error: OAuthError };

/**
 * Validates an authorization request (RFC 6749 4.1.1, RFC 7636 4.3, RFC 8707
 * 2). A problem with `client_id` or `redirect_uri` throws, because the client
 * cannot be trusted with a redirect (RFC 6749 4.1.2.1); anything else is
 * returned for an error redirect.
 */
async function validateAuthorizationRequest(
  runtime: OAuthProviderRuntime,
  request: Request,
  params: Map<string, string>
): Promise<AuthorizationRequest> {
  const clientId = params.get('client_id');
  const client = clientId ? await runtime.resolveClient(clientId, request) : undefined;
  if (!client) {
    throw new OAuthError('invalid_request', 'Unknown client_id');
  }
  const redirectUri = params.get('redirect_uri');
  if (!redirectUri || !matchesRedirectUri(client, redirectUri)) {
    throw new OAuthError('invalid_request', 'redirect_uri is missing or not registered for this client');
  }

  const state = params.get('state');
  try {
    if (params.get('response_type') !== 'code') {
      throw new OAuthError('unsupported_response_type', 'Only response_type=code is supported');
    }
    const challenge = params.get('code_challenge');
    if (params.get('code_challenge_method') !== 'S256' || !challenge || !isS256Challenge(challenge)) {
      throw new OAuthError('invalid_request', 'PKCE with code_challenge_method=S256 is required');
    }
    const resource = requireResource(runtime, params.get('resource'));
    const scopes = resolveRequestedScopes(resource, params.get('scope'));
    return {
      ok: true,
      client,
      scopes,
      params: {
        response_type: 'code',
        client_id: client.clientId,
        redirect_uri: redirectUri,
        scope: scopes.join(' '),
        ...(state === undefined ? {} : { state }),
        code_challenge: challenge,
        code_challenge_method: 'S256',
        resource: resource.resource
      }
    };
  } catch (error) {
    if (error instanceof OAuthError) {
      return { ok: false, redirectUri, state, error };
    }
    throw error;
  }
}

/** Validates, answering a client or redirect URI problem directly. */
async function validateOrRespond(
  runtime: OAuthProviderRuntime,
  request: Request,
  readParams: () => Map<string, string>
): Promise<AuthorizationRequest | Response> {
  try {
    return await validateAuthorizationRequest(runtime, request, readParams());
  } catch (error) {
    if (error instanceof OAuthError) {
      return oauthErrorResponse(error);
    }
    throw error;
  }
}

/**
 * Builds the redirect back to the client, with `iss` (RFC 9207): the
 * redirect URI byte for byte, then the form-encoded response parameters
 * (RFC 6749 3.1.2). The registered query is never parsed and reserialized;
 * configuration rejects one that uses a response parameter name, so they
 * never collide.
 */
async function clientRedirectUrl(
  runtime: OAuthProviderRuntime,
  request: Request,
  redirectUri: string,
  values: Record<string, string | undefined>
): Promise<string> {
  const response = new URLSearchParams();
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined) {
      response.append(name, value);
    }
  }
  response.append('iss', (await resolveEndpoints(runtime, request)).issuer);
  // An empty query is a '?' that is the first and last character.
  const query = redirectUri.indexOf('?');
  let separator = '&';
  if (query < 0) {
    separator = '?';
  } else if (query === redirectUri.length - 1 || redirectUri.endsWith('&')) {
    separator = '';
  }
  return `${redirectUri}${separator}${response.toString()}`;
}

function errorRedirectValues(error: OAuthError, state: string | undefined): Record<string, string | undefined> {
  return { error: error.error, error_description: error.description, state };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function redirect(location: string): Response {
  return new Response(null, { status: 302, headers: { location, 'cache-control': 'no-store' } });
}

function consentCovers(consented: string[] | null, scopes: string[]): boolean {
  return consented !== null && scopes.every((scope) => consented.includes(scope));
}

/**
 * Creates the grant and its code: for an approval (`approved`), after
 * recording the consent; otherwise only when remembered consent covers the
 * scopes. Returns `null` when there is no such consent or the app was
 * disconnected meanwhile. The disconnect generation is read before consent
 * and again after the grant exists (see `disconnectOAuthClient`); consent is
 * recorded and read for that generation only, so an approval begun before a
 * disconnect never authorizes anything after it. On a new generation this
 * authorization revokes its grant and removes the consent it recorded.
 */
async function issueCodeFenced(
  runtime: OAuthProviderRuntime,
  user: OAuthProviderUser,
  request: AuthorizationRequest & { ok: true },
  approved: boolean
): Promise<Record<string, string | undefined> | null> {
  const { store } = runtime;
  const triple = { clientId: request.client.clientId, userId: user.id, resource: request.params.resource };
  const generation = await readGeneration(store, triple);
  const consent = approved
    ? await recordConsent(store, { ...triple, scopes: request.scopes, generation, now: runtime.now() })
    : undefined;
  if (!consentCovers(await findConsentScopes(store, triple, generation), request.scopes)) {
    if (consent) await dropApprovalEvent(store, consent.event);
    return null;
  }
  const withdraw = async (grantId?: string) => {
    if (consent) await dropApprovalEvent(store, consent.event);
    if (grantId) await revokeGrantWithBoundedRetirement(store, grantId, 'consent_withdrawn', runtime.now());
    if (consent) await deleteConsent(store, consent.id);
  };
  let issued: { grantId: string; code: string };
  try {
    issued = await createGrantWithCode(store, {
      ...triple,
      scopes: request.scopes,
      redirectUri: request.params.redirect_uri,
      codeChallenge: request.params.code_challenge,
      now: runtime.now()
    });
  } catch (error) {
    // An approval that issues no code records no grant of consent.
    if (consent && !(error instanceof OAuthUserDeletedError)) await withdraw().catch(() => undefined);
    throw error;
  }
  // The approval stands only once its `oauth.consent.granted` event commits;
  // otherwise it is withdrawn and records no grant of consent.
  let stands = await readGeneration(store, triple) === generation &&
    consentCovers(await findConsentScopes(store, triple, generation), request.scopes);
  // An error here leaves the outcome unknown (the write may have committed),
  // so nothing is rolled back: the request fails without its code.
  if (stands && consent) stands = await commitApprovalEvent(store, consent.event, runtime.now());
  if (stands) {
    // The approvals this one merged go once it stands; leftovers only repeat scopes.
    if (consent) await deleteMergedConsents(store, consent.merged).catch(() => undefined);
    return { code: issued.code, state: request.params.state };
  }
  await withdraw(issued.grantId);
  return null;
}

/** A user deleted while the authorization ran is treated as a withdrawn authorization. */
async function issueCode(
  runtime: OAuthProviderRuntime,
  user: OAuthProviderUser,
  request: AuthorizationRequest & { ok: true },
  approved: boolean
): Promise<Record<string, string | undefined> | null> {
  try {
    return await issueCodeFenced(runtime, user, request, approved);
  } catch (error) {
    if (error instanceof OAuthUserDeletedError) {
      return null;
    }
    throw error;
  }
}

export function createAuthorizeRoutes(runtime: OAuthProviderRuntime): Route[] {
  const routes: Route[] = [
    {
      method: 'GET',
      path: OAUTH_AUTHORIZE_PATH,
      meta: createAuthFnRouteMeta('oauthAuthorize', 'OAuth 2.1 authorization endpoint', { mode: 'hybrid' }),
      handler: async (request) => {
        const validated = await validateOrRespond(
          runtime,
          request,
          () => readSingleParams(new URL(request.url).searchParams)
        );
        if (validated instanceof Response) {
          return validated;
        }
        if (!validated.ok) {
          return redirect(await clientRedirectUrl(
            runtime,
            request,
            validated.redirectUri,
            errorRedirectValues(validated.error, validated.state)
          ));
        }

        const state = await getCookieSessionState(runtime.ctx.config, request);
        if (!state.session || !state.user) {
          return runtime.config.loginRequired({ request, returnTo: request.url });
        }
        const user = { id: state.user.id, primaryEmail: state.user.primaryEmail };

        if (validated.client.trusted) {
          // Without a code there is no remembered consent: ask for it.
          const values = await issueCode(runtime, user, validated, false);
          if (values) {
            return redirect(await clientRedirectUrl(runtime, request, validated.params.redirect_uri, values));
          }
        }

        return runtime.config.consent({
          request,
          user,
          client: {
            clientId: validated.client.clientId,
            name: validated.client.name,
            trusted: validated.client.trusted === true
          },
          resource: validated.params.resource,
          scopes: validated.scopes,
          params: validated.params,
          decisionUrl: (await resolveEndpoints(runtime, request)).authorization
        });
      }
    },
    {
      method: 'POST',
      path: OAUTH_AUTHORIZE_PATH,
      meta: createAuthFnRouteMeta('oauthAuthorizeDecision', 'Record the consent decision for an OAuth authorization', {
        mode: 'cookie-session',
        csrf: true
      }),
      handler: async (request) => {
        const session = await requireCookieSession(runtime.ctx.config, request);
        assertValidCsrf(request, session);
        let body: unknown;
        try {
          body = await readOptionalJson<Record<string, unknown>>(request);
        } catch (error) {
          if (error instanceof AuthFnValidationError) {
            return oauthErrorResponse(new OAuthError('invalid_request', 'The decision body must be valid JSON'));
          }
          throw error;
        }
        if (!isPlainObject(body)) {
          return oauthErrorResponse(new OAuthError('invalid_request', 'The decision body must be a JSON object'));
        }
        const params = new Map<string, string>();
        const validated = await validateOrRespond(runtime, request, () => {
          for (const [name, value] of Object.entries(body)) {
            if (typeof value !== 'string') {
              throw new OAuthError('invalid_request', `Parameter ${name} must be a string`);
            }
            params.set(name, value);
          }
          return params;
        });
        if (validated instanceof Response) {
          return validated;
        }

        const decision = params.get('decision');
        let values: Record<string, string | undefined>;
        if (!validated.ok) {
          values = errorRedirectValues(validated.error, validated.state);
        } else if (decision === 'approve') {
          const user = { id: session.user.id, primaryEmail: session.user.primaryEmail };
          values = await issueCode(runtime, user, validated, true) ?? errorRedirectValues(
            new OAuthError('access_denied', 'The authorization was withdrawn while it was being approved'),
            validated.params.state
          );
        } else if (decision === 'deny') {
          values = errorRedirectValues(
            new OAuthError('access_denied', 'The user denied the authorization request'),
            validated.params.state
          );
        } else {
          return oauthErrorResponse(new OAuthError('invalid_request', 'decision must be approve or deny'));
        }

        const redirectUri = validated.ok ? validated.params.redirect_uri : validated.redirectUri;
        return jsonSuccess(request, {
          redirectTo: await clientRedirectUrl(runtime, request, redirectUri, values)
        }, { headers: { 'cache-control': 'no-store' } });
      }
    }
  ];
  // A failing credential index is answered as a retryable `temporarily_unavailable`, without a code.
  return routes.map((route) => ({
    ...route,
    handler: (request, context) => handleOAuth(async () => route.handler(request, context))
  }));
}
