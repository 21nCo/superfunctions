import { OAuthError, requireParam } from '../http.js';
import type { OAuthProviderRuntime } from '../runtime.js';
import {
  activeTokenState,
  claimRefreshToken,
  findLiveGrant,
  findToken,
  retireRotatedTokenPlacementAfterCommit,
  retireTokenPlacementsAfterCommit,
  revokeGrantWithBoundedRetirement,
  settleEvent,
  refreshClaimWitness,
  stageEvent,
  stageTokens,
  type GrantRevocationEvent,
  type IssuedTokens
} from '../store.js';
import type { OAuthProviderClient, OAuthTokenRecord } from '../types.js';

/** Reuse of a spent refresh token, recorded when it revokes the grant. */
function reuseDetected(record: OAuthTokenRecord): GrantRevocationEvent {
  return { kind: 'oauth.refresh.reuse_detected', userId: record.userId, clientId: record.clientId, resource: record.resource };
}

function invalidGrant(description: string): OAuthError {
  return new OAuthError('invalid_grant', description);
}

/**
 * Refresh token grant (RFC 6749 6) with rotation: every use spends the
 * refresh token and returns a new one. Presenting a spent refresh token is
 * reuse, which revokes the whole grant (OAuth 2.1 4.3.1).
 */
export async function refreshAccessToken(
  runtime: OAuthProviderRuntime,
  client: OAuthProviderClient,
  params: Map<string, string>
): Promise<IssuedTokens> {
  const token = requireParam(params, 'refresh_token');
  const now = runtime.now();
  const record = await findToken(runtime.store, token);
  if (record?.kind !== 'refresh' || record.clientId !== client.clientId) {
    throw invalidGrant('Refresh token is invalid');
  }
  if (record.rotatedAt) {
    await revokeGrantWithBoundedRetirement(runtime.store, record.grantId, 'refresh_reuse', now, reuseDetected(record));
    throw invalidGrant('Refresh token has already been used');
  }
  const active = await activeTokenState(runtime.store, record, 'refresh', now);
  if (!active) {
    throw invalidGrant('Refresh token is expired or revoked');
  }

  const resource = params.get('resource');
  if (resource !== undefined && resource !== record.resource) {
    throw new OAuthError('invalid_target', 'resource does not match the grant');
  }
  const scope = params.get('scope');
  const scopes = scope === undefined ? active.grant.scopes : [...new Set(scope.split(' '))];
  if (scopes.some((entry) => !active.grant.scopes.includes(entry))) {
    throw new OAuthError('invalid_scope', 'scope must not exceed the original grant');
  }

  // Staged tokens become valid only when this claim on the refresh token commits.
  const { tokens, claimId, records } = await stageTokens(runtime.store, active.grant, scopes, now, record.id);
  // The rotation's event commits with the same claim as its tokens.
  const event = await stageEvent(runtime.store, {
    kind: 'oauth.refresh.rotated',
    userId: record.userId,
    clientId: record.clientId,
    resource: record.resource,
    grantId: record.grantId,
    witness: refreshClaimWitness(record.id),
    claimId,
    now
  });
  const rotated = await claimRefreshToken(runtime.store, record.id, now, claimId);
  await settleEvent(runtime.store, event, rotated, now);
  if (!rotated) {
    await revokeGrantWithBoundedRetirement(runtime.store, record.grantId, 'refresh_reuse', now, reuseDetected(record));
    throw invalidGrant('Refresh token has already been used');
  }
  // As for a code: a grant or user that ended before the claim committed wins.
  if (!(await findLiveGrant(runtime.store, record.grantId))) {
    await retireTokenPlacementsAfterCommit(runtime.store, [record, ...records], now);
    throw invalidGrant('Refresh token is expired or revoked');
  }
  // The spent refresh token stops routing. The new tokens are committed, so
  // a failing or slow index must neither lose nor hold them back: the cell
  // refuses the spent token by itself, and a later revocation or backfill
  // retires its entry.
  await retireRotatedTokenPlacementAfterCommit(runtime.store, record, now);
  return tokens;
}
