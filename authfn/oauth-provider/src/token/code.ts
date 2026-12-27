import { OAuthError, requireParam } from '../http.js';
import { verifyS256 } from '../pkce.js';
import { isMetadataDocumentClientId } from '../registration/document.js';
import { allowsStoredRedirectUri, redirectPolicyOf } from '../registration/metadata.js';
import { LOCALHOST_ORIGIN, type OAuthProviderRuntime } from '../runtime.js';
import {
  claimCode,
  findCode,
  findLiveGrant,
  retireTokenPlacementsAfterCommit,
  revokeGrantWithBoundedRetirement,
  stageTokens,
  type IssuedTokens
} from '../store.js';
import type { OAuthProviderClient } from '../types.js';

function invalidGrant(description: string): OAuthError {
  return new OAuthError('invalid_grant', description);
}

/**
 * Revokes the grant of a spent code (RFC 6749 4.1.2) presented for a metadata
 * document client that does not resolve now, with the redirect_uri and
 * code_verifier the code is bound to. It never issues anything. A request
 * with client credentials is not one of such a public client.
 */
export async function revokeSpentCodeOfUnresolvedClient(
  runtime: OAuthProviderRuntime,
  request: Request,
  params: Map<string, string>
): Promise<void> {
  const [clientId, code, verifier] = ['client_id', 'code', 'code_verifier'].map((name) => params.get(name));
  if (params.get('grant_type') !== 'authorization_code' || !clientId || !code || !verifier ||
    !isMetadataDocumentClientId(clientId) || runtime.findClient(clientId) ||
    request.headers.has('authorization') || params.has('client_secret')) {
    return;
  }
  const record = await findCode(runtime.store, code);
  if (record?.consumedAt && record.clientId === clientId && params.get('redirect_uri') === record.redirectUri &&
    verifyS256(verifier, record.codeChallenge)) {
    await revokeGrantWithBoundedRetirement(runtime.store, record.grantId, 'code_replay', runtime.now());
  }
}

/**
 * Authorization code grant (RFC 6749 4.1.3, RFC 7636 4.6). A code works once:
 * when its own client presents a spent code again with the right
 * redirect_uri and code_verifier, the whole grant is revoked, so tokens
 * already issued from it stop working (RFC 6749 4.1.2, 10.5).
 */
export async function exchangeAuthorizationCode(
  runtime: OAuthProviderRuntime,
  client: OAuthProviderClient,
  params: Map<string, string>
): Promise<IssuedTokens> {
  const code = requireParam(params, 'code');
  const verifier = requireParam(params, 'code_verifier');
  const now = runtime.now();
  const record = await findCode(runtime.store, code);
  if (!record) {
    throw invalidGrant('Authorization code is invalid');
  }
  // Bind the presenter to the code before anything else: only the client the
  // code was issued to, holding the PKCE verifier, may trigger replay
  // revocation. Anyone else holding a spent code gets invalid_grant and the
  // grant stays untouched.
  if (record.clientId !== client.clientId) {
    throw invalidGrant('Authorization code was issued to another client');
  }
  if (params.get('redirect_uri') !== record.redirectUri) {
    throw invalidGrant('redirect_uri does not match the authorization request');
  }
  if (!verifyS256(verifier, record.codeChallenge)) {
    throw invalidGrant('code_verifier does not match the code_challenge');
  }
  if (record.consumedAt) {
    await revokeGrantWithBoundedRetirement(runtime.store, record.grantId, 'code_replay', now);
    throw invalidGrant('Authorization code has already been used');
  }
  // A self-registered client keeps an opt-in redirect form only while its
  // redirect policy allows it, also for a code issued before the change.
  // Checked after replay revocation, which a spent code still triggers.
  // A configured client wins over a self-registered one of the same ID (see
  // `withClientRegistration`), so the ID alone does not make it one. But no
  // configured client can list an `http://localhost` URI: a code for one was
  // issued to a self-registered client, whose policy still decides.
  if ((!runtime.findClient(client.clientId) || LOCALHOST_ORIGIN.test(record.redirectUri)) &&
    !allowsStoredRedirectUri(record.redirectUri, redirectPolicyOf(runtime.config.registration, client.clientId))) {
    throw invalidGrant('redirect_uri is no longer allowed for this client');
  }
  if (record.expiresAt.getTime() <= now.getTime()) {
    throw invalidGrant('Authorization code has expired');
  }
  const resource = params.get('resource');
  if (resource !== undefined && resource !== record.resource) {
    throw new OAuthError('invalid_target', 'resource does not match the authorization request');
  }

  const grant = await findLiveGrant(runtime.store, record.grantId);
  if (!grant) {
    throw invalidGrant('Authorization grant is no longer valid');
  }

  // The tokens are staged first; the conditional claim on the code commits
  // them and is the single-use guarantee: a concurrent redemption that loses
  // the race is a replay, and its staged tokens never become valid.
  const { tokens, claimId, records } = await stageTokens(runtime.store, grant, grant.scopes, now, record.id);
  if (!(await claimCode(runtime.store, record.id, now, claimId))) {
    await revokeGrantWithBoundedRetirement(runtime.store, record.grantId, 'code_replay', now);
    throw invalidGrant('Authorization code has already been used');
  }
  // A disconnect, revocation or user removal that completed before the claim
  // committed wins: the code stays spent and its tokens are inert.
  if (!(await findLiveGrant(runtime.store, record.grantId))) {
    // The tokens are already inert; retiring their entries is best effort.
    await retireTokenPlacementsAfterCommit(runtime.store, records, now);
    throw invalidGrant('Authorization grant is no longer valid');
  }
  return tokens;
}
