import type {
  AuthFnAccountDeletionResult,
  AuthFnRuntimeConfig,
  AuthFnHooks,
  AuthFnSession,
  AuthFnTwoFactorEnrollmentRecord,
  AuthFnSocialProviderId,
  AuthFnUserRecord
} from '../types.js';
import { getPasswordCredentialByUserId } from './passwords.js';
import { hasConfirmedTwoFactorEnrollment } from './two-factor.js';
import {
  AUTHFN_DELETED_USER_IDENTITY_KEY,
  AUTHFN_OAUTH_TOKEN_INVENTORY_TIMED_OUT,
  readAuthFnUserOAuthTokenCredentials,
  retireAuthFnUserCredentials,
  revokeAuthFnUserApiKeys,
  startAuthFnUserIdentityKeyResolution,
  type AuthFnUserApiKeyRemoval
} from './credential-placement-lifecycle.js';
import { listOAuthAccountsForUser, type AuthFnOAuthAccountRecord } from './oauth-accounts.js';
import { emitAuthEvent, eventRequestId } from './observability.js';
import {
  getMultiRegionPluginConfig,
  unregisterRegionLookupForIdentifier
} from './regions.js';

export interface AuthFnAccountOAuthAccount {
  id: string;
  provider: AuthFnSocialProviderId;
  email?: string;
  profile?: Record<string, unknown>;
  createdAt: Date | string;
  updatedAt: Date | string;
}

export interface AuthFnAccountDetails {
  user: {
    id: string;
    primaryEmail?: string;
    emailVerifiedAt?: Date | string | null;
    metadata?: Record<string, unknown>;
    createdAt: Date | string;
    updatedAt: Date | string;
  };
  hasPassword: boolean;
  twoFactorEnabled: boolean;
  oauthAccounts: AuthFnAccountOAuthAccount[];
  methods: {
    password: boolean;
    emailOtp: boolean;
    oauth: AuthFnSocialProviderId[];
    twoFactor: boolean;
  };
}

export async function getAccountDetailsForUser(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace' | 'plugins'>,
  user: AuthFnUserRecord
): Promise<AuthFnAccountDetails> {
  const hasPasswordPlugin = hasPlugin(config, 'password');
  const hasSocialOAuthPlugin = hasPlugin(config, 'socialOAuth');
  const hasEmailOtpPlugin = hasPlugin(config, 'emailOtp');
  const hasTwoFactorPlugin = hasPlugin(config, 'twoFactor');
  const [passwordCredential, oauthAccounts, twoFactorEnabled] = await Promise.all([
    hasPasswordPlugin ? getPasswordCredentialByUserId(config, user.id) : null,
    hasSocialOAuthPlugin ? listOAuthAccountsForUser(config, user.id) : [],
    hasTwoFactorPlugin ? hasConfirmedTwoFactorEnrollment(config, user.id) : false
  ]);
  const sanitizedOAuthAccounts = oauthAccounts
    .map(sanitizeOAuthAccount)
    .sort((left, right) => left.provider.localeCompare(right.provider));

  return {
    user: {
      id: user.id,
      primaryEmail: user.primaryEmail,
      emailVerifiedAt: user.emailVerifiedAt ?? null,
      metadata: user.metadata,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt
    },
    hasPassword: Boolean(passwordCredential),
    twoFactorEnabled,
    oauthAccounts: sanitizedOAuthAccounts,
    methods: {
      password: Boolean(passwordCredential),
      emailOtp: hasEmailOtpPlugin && Boolean(user.primaryEmail),
      oauth: sanitizedOAuthAccounts.map((account) => account.provider),
      twoFactor: twoFactorEnabled
    }
  };
}

export async function deleteAccountForUser(
  config: AuthFnRuntimeConfig,
  hooks: Partial<AuthFnHooks>,
  input: {
    user: AuthFnUserRecord;
    session?: AuthFnSession;
    request?: Request;
    actorId?: string;
    /** True for administrator/delegated deletion, independent of actor identity. */
    delegated?: boolean;
  }
): Promise<AuthFnAccountDeletionResult> {
  const user = input.user;
  const actorId = input.actorId ?? user.id;
  const counts: Record<string, number> = {};
  const hookContext = {
    config,
    request: input.request,
    session: input.session,
    actorId,
    operationState: new Map<symbol, unknown>()
  };
  let oauthInventoryIncomplete = false;

  try {
    await hooks.beforeAccountDelete?.(hookContext, {
      userId: user.id,
      primaryEmail: user.primaryEmail,
      sessionId: input.session?.id,
      delegated: input.delegated === true
    });

    // Read before anything is deleted, so retiring their entries afterwards
    // reads nothing. Placement-only and never throwing: a failed read never
    // stops the deletion; a backfill retires the tokens it missed.
    const oauthTokens = await readAuthFnUserOAuthTokenCredentials(config, user.id);
    oauthInventoryIncomplete = oauthTokens.incomplete;
    // Started while the user still exists, for a host resolver that loads the user.
    const identityKeyResolution = startAuthFnUserIdentityKeyResolution(config, user.id);

    if (hasPlugin(config, 'twoFactor')) {
      const enrollments = await config.database.findMany<AuthFnTwoFactorEnrollmentRecord>({
        model: 'two_factor_enrollments',
        where: [{ field: 'userId', operator: 'eq', value: user.id }],
        namespace: namespace(config)
      });
      let recoveryCodes = 0;
      for (const enrollment of enrollments) {
        recoveryCodes += await deleteMany(config, 'two_factor_recovery_codes', 'enrollmentId', enrollment.id);
      }
      counts.twoFactorRecoveryCodes = recoveryCodes;
      counts.twoFactorChallenges = await deleteMany(config, 'two_factor_challenges', 'userId', user.id);
      counts.twoFactorEnrollments = await deleteMany(config, 'two_factor_enrollments', 'userId', user.id);
    }

    if (hasPlugin(config, 'nativeHandoff')) {
      counts.nativeHandoffCodes = await deleteMany(config, 'native_handoff_codes', 'userId', user.id);
    }
    // On an opted-in cell the keys are revoked here and deleted below once
    // their routing entries are retired.
    let apiKeys: AuthFnUserApiKeyRemoval | undefined;
    if (hasPlugin(config, 'apiKey')) {
      apiKeys = await revokeAuthFnUserApiKeys(config, user.id, new Date());
      counts.apiKeys = apiKeys.deleted;
    }
    if (hasPlugin(config, 'socialOAuth')) {
      counts.oauthAccounts = await deleteMany(config, 'oauth_accounts', 'userId', user.id);
    }
    if (hasPlugin(config, 'password')) {
      counts.passwordCredentials = await deleteMany(config, 'password_credentials', 'userId', user.id);
    }
    if (hasPlugin(config, 'emailOtp') && user.primaryEmail) {
      counts.otpChallenges = await deleteMany(config, 'otp_challenges', 'email', user.primaryEmail.trim().toLowerCase());
    }
    const multiRegion = getMultiRegionPluginConfig(config);
    if (multiRegion && user.primaryEmail) {
      await unregisterRegionLookupForIdentifier(config, multiRegion, user.primaryEmail);
    }
    if (multiRegion) {
      counts.regionProfiles = await deleteMany(config, 'region_profiles', 'userId', user.id);
    }

    counts.sessions = await deleteMany(config, 'sessions', 'userId', user.id);
    // Carried past the user's deletion for retiring the entries below; bounded and never failing.
    const identityKey = await identityKeyResolution.settle();
    // For a plugin's erasure after the deletion (`retireAuthFnDeletedUserCredentials`).
    if (identityKey !== undefined) hookContext.operationState.set(AUTHFN_DELETED_USER_IDENTITY_KEY, identityKey);
    counts.users = await deleteMany(config, 'users', 'id', user.id);
    // Only after every local deletion, bounded, and never failing it: the
    // revoked key rows it cannot retire stay until a backfill retires their
    // entries and deletes them (their owner is gone), as for the tokens.
    const retirement = await retireAuthFnUserCredentials(config, user.id, {
      apiKeys, oauthTokens, identityKey, operationState: hookContext.operationState
    }, new Date())
      .catch(() => ({
        apiKeysDeleted: apiKeys?.deleted ?? 0,
        apiKeysKept: (apiKeys?.pending.length ?? 0) + (apiKeys?.unread?.revoked ?? 0),
        oauthTokensUnretired: oauthTokens.credentials.length,
        inventoriesUnread: (apiKeys?.unread ? 1 : 0) + (oauthTokens.incomplete ? 1 : 0)
      }));
    if (apiKeys) counts.apiKeys = retirement.apiKeysDeleted;
    if (retirement.apiKeysKept > 0) counts.apiKeysAwaitingPlacementRetirement = retirement.apiKeysKept;
    if (retirement.oauthTokensUnretired > 0) counts.oauthTokensAwaitingPlacementRetirement = retirement.oauthTokensUnretired;
    if (retirement.inventoriesUnread > 0) counts.credentialInventoriesAwaitingBackfill = retirement.inventoriesUnread;
  } catch (error) {
    try {
      await hooks.afterAccountDeleteFailure?.(hookContext, {
        userId: user.id,
        primaryEmail: user.primaryEmail,
        sessionId: input.session?.id,
        delegated: input.delegated === true,
        error
      });
    } catch (hookError) {
      if (hookError instanceof Error && hookError.cause === undefined) {
        hookError.cause = error;
      }
      throw hookError;
    }
    throw error;
  }

  const result: AuthFnAccountDeletionResult = {
    deleted: true,
    userId: user.id,
    primaryEmail: user.primaryEmail,
    delegated: input.delegated === true,
    counts
  };

  await hooks.afterAccountDelete?.(hookContext, result);
  if (!oauthInventoryIncomplete && hookContext.operationState.has(AUTHFN_OAUTH_TOKEN_INVENTORY_TIMED_OUT)) {
    counts.credentialInventoriesAwaitingBackfill = (counts.credentialInventoriesAwaitingBackfill ?? 0) + 1;
  }

  try {
    await emitAuthEvent(config, {
      type: 'authfn.account.deleted',
      requestId: eventRequestId(input.request),
      actorId,
      sessionId: input.session?.id,
      userId: user.id,
      regionId: input.session?.regionId,
      outcome: 'deleted',
      metadata: {
        counts
      }
    });
  } catch {
    // Deletion should not be reported as failed if observability is unavailable.
  }

  return result;
}

function hasPlugin(config: Pick<AuthFnRuntimeConfig, 'plugins'>, name: string): boolean {
  return config.plugins.some((plugin) => plugin.name === name);
}

function sanitizeOAuthAccount(account: AuthFnOAuthAccountRecord): AuthFnAccountOAuthAccount {
  return {
    id: account.id,
    provider: account.provider,
    email: account.email,
    profile: account.profile,
    createdAt: account.createdAt,
    updatedAt: account.updatedAt
  };
}

async function deleteMany(
  config: Pick<AuthFnRuntimeConfig, 'database' | 'namespace'>,
  model: string,
  field: string,
  value: unknown
): Promise<number> {
  const removed = await config.database.deleteMany({
    model,
    where: [{ field, operator: 'eq', value }],
    namespace: namespace(config)
  });
  // Some adapters report a count they could not read as NaN (Drizzle's
  // SQLite proxy); the result's counts stay numbers.
  return Number.isFinite(removed) && removed > 0 ? removed : 0;
}

function namespace(config: Pick<AuthFnRuntimeConfig, 'namespace'>): string {
  return config.namespace ?? 'authfn';
}
