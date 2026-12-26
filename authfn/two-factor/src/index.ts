import type { Route } from '@superfunctions/http';
import type {
  TwoFactorEnrollmentUser,
  TwoFactorPluginConfig,
  TwoFactorPluginRuntimeConfig
} from 'authfn/plugin-types';
import {
  AUTHFN_LEGACY_USER_REFERENCE_MAX_LENGTH,
  AuthFnTwoFactorEnrollmentForbiddenError,
  type AuthFnPlugin,
  type AuthFnPluginRuntimeContext,
  type AuthFnSchemaDefinition
} from 'authfn';
import {
  appendTwoFactorMethodToSession,
  confirmTwoFactorEnrollment,
  createTwoFactorEnrollment,
  disableTwoFactorEnrollment,
  getTwoFactorPluginConfig,
  resolveTwoFactorAttemptLimits,
  satisfyTwoFactorChallenge
} from 'authfn/core/two-factor';
import { AuthFnNotFoundError } from 'authfn/core/errors';
import { assertValidCsrf, issueSession, requireCookieSession, revokeSessionById } from 'authfn/core/sessions';
import { issueSessionCookies } from 'authfn/core/cookies';
import { createAuthFnRouteMeta } from 'authfn/http/router';
import { jsonSuccess } from 'authfn/http/envelopes';
import { emitAuthEvent, eventRequestId } from 'authfn/core/observability';
import { readPluginRuntimeConfig } from 'authfn/core/plugin-runtime';

export type {
  TwoFactorEnrollmentUser,
  TwoFactorPluginConfig,
  TwoFactorPluginRuntimeConfig
} from 'authfn/plugin-types';

export function authFnTwoFactorPlugin(
  config: TwoFactorPluginConfig = {}
): AuthFnPlugin<'twoFactor', TwoFactorPluginRuntimeConfig, false> {
  return {
    name: 'twoFactor',
    schema: () => (config.schema ? withAttemptLimitFields(config.schema) : createTwoFactorSchema()),
    // A bad limit fails when the server is set up, not on every code check.
    validateConfig: (runtime) => {
      resolveTwoFactorAttemptLimits(getTwoFactorPluginConfig(runtime) ?? {});
    },
    routes: (ctx) => createTwoFactorRoutes(ctx)
  };
}

/**
 * A schema override written for an earlier version has no attempt-limit
 * columns, and every TOTP check would fail on them. The default definitions
 * are added to the enrollments table where the override has none; the
 * override's own fields, including custom column names, are kept.
 */
function withAttemptLimitFields(schemas: AuthFnSchemaDefinition['schemas']): AuthFnSchemaDefinition['schemas'] {
  const defaults = createTwoFactorSchema().find((table) => table.modelName === 'two_factor_enrollments')!.fields;
  return schemas.map((table) => {
    if (table.modelName !== 'two_factor_enrollments') {
      return table;
    }
    return {
      ...table,
      fields: {
        failedAttemptCount: defaults.failedAttemptCount!,
        lockedUntil: defaults.lockedUntil!,
        ...table.fields
      }
    };
  });
}

function createTwoFactorSchema(): AuthFnSchemaDefinition['schemas'] {
  return [
    {
      modelName: 'two_factor_enrollments',
      fields: {
        id: { type: 'string', required: true, fieldName: 'id', maxLength: 255 },
        userId: {
          type: 'string',
          required: true,
          fieldName: 'user_id',
          maxLength: AUTHFN_LEGACY_USER_REFERENCE_MAX_LENGTH
        },
        secretEncrypted: { type: 'string', required: true, fieldName: 'secret_encrypted' },
        lastUsedCounter: { type: 'number', required: false, fieldName: 'last_used_counter' },
        failedAttemptCount: { type: 'number', required: false, fieldName: 'failed_attempt_count' },
        lockedUntil: { type: 'date', required: false, fieldName: 'locked_until' },
        confirmedAt: { type: 'date', required: false, fieldName: 'confirmed_at' },
        createdAt: { type: 'date', required: true, fieldName: 'created_at' },
        updatedAt: { type: 'date', required: true, fieldName: 'updated_at' }
      },
      indexes: [
        {
          name: 'idx_authfn_two_factor_enrollments_user_id',
          fields: ['userId'],
          unique: true
        }
      ]
    },
    {
      modelName: 'two_factor_recovery_codes',
      fields: {
        id: { type: 'string', required: true, fieldName: 'id', maxLength: 255 },
        enrollmentId: { type: 'string', required: true, fieldName: 'enrollment_id', maxLength: 255 },
        codeHash: { type: 'string', required: true, fieldName: 'code_hash', maxLength: 255 },
        usedAt: { type: 'date', required: false, fieldName: 'used_at' },
        createdAt: { type: 'date', required: true, fieldName: 'created_at' }
      },
      indexes: [
        {
          name: 'idx_authfn_two_factor_recovery_codes_code_hash',
          fields: ['codeHash'],
          unique: true
        },
        {
          name: 'idx_authfn_two_factor_recovery_codes_enrollment_id',
          fields: ['enrollmentId']
        }
      ]
    },
    {
      modelName: 'two_factor_challenges',
      fields: {
        id: { type: 'string', required: true, fieldName: 'id', maxLength: 255 },
        userId: {
          type: 'string',
          required: true,
          fieldName: 'user_id',
          maxLength: AUTHFN_LEGACY_USER_REFERENCE_MAX_LENGTH
        },
        primaryMethod: { type: 'string', required: true, fieldName: 'primary_method' },
        expiresAt: { type: 'date', required: true, fieldName: 'expires_at' },
        consumedAt: { type: 'date', required: false, fieldName: 'consumed_at' },
        createdAt: { type: 'date', required: true, fieldName: 'created_at' },
        updatedAt: { type: 'date', required: true, fieldName: 'updated_at' }
      },
      indexes: [
        {
          name: 'idx_authfn_two_factor_challenges_expires_at',
          fields: ['expiresAt']
        },
        {
          name: 'idx_authfn_two_factor_challenges_user_id',
          fields: ['userId']
        }
      ]
    }
  ];
}

/**
 * Ends a session just issued for a challenge that is no longer stored. A
 * password change or reset removes the user's challenges first and ends their
 * sessions after that. So either this check sees the challenge gone, or the
 * session was stored early enough for the change or reset to end it.
 */
async function assertChallengeStillStored(
  ctx: AuthFnPluginRuntimeContext,
  { id: challengeId, userId }: { id: string; userId: string },
  sessionId: string
): Promise<void> {
  const { database } = ctx.config;
  const challenge = {
    model: 'two_factor_challenges',
    where: [{ field: 'id', operator: 'eq' as const, value: challengeId }],
    namespace: ctx.namespace
  };
  try {
    // Waits for an open password change that removes this challenge. Stores the
    // user id that is already there: no column changes.
    if (database.capabilities?.transactions?.supported === true) {
      await database.updateMany({ ...challenge, data: { userId } });
    }
    const stored = await database.findOne(challenge);
    if (!stored) {
      throw new AuthFnNotFoundError('Two-factor challenge not found', { challengeId });
    }
  } catch (error) {
    try {
      await revokeSessionById(ctx.config, sessionId);
    } catch (revokeError) {
      // Already gone, for example removed together with the account.
      if (!(revokeError instanceof AuthFnNotFoundError)) throw revokeError;
    }
    throw error;
  }
}

/** Fails closed: only `true` from the app's callback lets the user enroll. */
async function assertEnrollmentAllowed(
  config: TwoFactorPluginRuntimeConfig,
  user: { id: string; primaryEmail?: string | null }
): Promise<void> {
  if (config.authorizeEnrollment === undefined) {
    return;
  }
  // SQL adapters return a missing email as null; the callback's contract is that it is absent.
  const subject: TwoFactorEnrollmentUser = { id: user.id };
  if (user.primaryEmail != null) {
    subject.primaryEmail = user.primaryEmail;
  }
  let allowed: unknown;
  try {
    allowed = await config.authorizeEnrollment(subject);
  } catch {
    // The callback's error may name internal policy or services, so it is not passed on.
    allowed = false;
  }
  if (allowed !== true) {
    throw new AuthFnTwoFactorEnrollmentForbiddenError();
  }
}

function createTwoFactorRoutes(ctx: AuthFnPluginRuntimeContext): Route[] {
  const config = readPluginRuntimeConfig<TwoFactorPluginRuntimeConfig>(ctx, 'twoFactor');

  return [
    {
      method: 'POST',
      path: '/2fa/enroll',
      meta: createAuthFnRouteMeta('enrollTwoFactor', 'Create a 2FA enrollment and recovery codes', {
        mode: 'cookie-session',
        csrf: true
      }),
      handler: async (request) => {
        const state = await requireCookieSession(ctx.config, request);
        assertValidCsrf(request, state);
        await assertEnrollmentAllowed(config, state.user);
        const created = await createTwoFactorEnrollment(ctx.config, state.user, config);
        return jsonSuccess(request, {
          enrollmentId: created.enrollment.id,
          secret: created.secret,
          otpauthUri: created.otpauthUri,
          recoveryCodes: created.recoveryCodes
        });
      }
    },
    {
      method: 'POST',
      path: '/2fa/confirm',
      meta: createAuthFnRouteMeta('confirmTwoFactor', 'Confirm a 2FA enrollment with a valid TOTP code', {
        mode: 'cookie-session',
        csrf: true
      }),
      handler: async (request) => {
        const state = await requireCookieSession(ctx.config, request);
        assertValidCsrf(request, state);
        await assertEnrollmentAllowed(config, state.user);
        const body = await request.json() as { code?: string };
        const enrollment = await confirmTwoFactorEnrollment(ctx.config, state.user.id, body.code ?? '', config);
        const methods = await appendTwoFactorMethodToSession(ctx.config, state.session.id);
        await emitAuthEvent(ctx.config, {
          type: 'authfn.2fa.enabled',
          requestId: eventRequestId(request),
          actorId: state.user.id,
          userId: state.user.id,
          sessionId: state.session.id,
          outcome: 'enabled',
          metadata: {
            enrollmentId: enrollment.id,
            methods
          }
        });
        return jsonSuccess(request, {
          enabled: true,
          enrollmentId: enrollment.id,
          sessionMethods: methods
        });
      }
    },
    {
      method: 'POST',
      path: '/2fa/challenge',
      meta: createAuthFnRouteMeta('completeTwoFactorChallenge', 'Complete a pending two-factor sign-in challenge', {
        mode: 'none'
      }),
      handler: async (request) => {
        const body = await request.json() as { challengeId?: string; code?: string };
        const satisfied = await satisfyTwoFactorChallenge(
          ctx.config,
          body.challengeId ?? '',
          body.code ?? '',
          config
        );
        await emitAuthEvent(ctx.config, {
          type: 'authfn.2fa.challenged',
          requestId: eventRequestId(request),
          actorId: satisfied.user.id,
          userId: satisfied.user.id,
          outcome: 'completed',
          metadata: {
            challengeId: satisfied.challenge.id,
            primaryMethod: satisfied.challenge.primaryMethod,
            usedRecoveryCode: satisfied.usedRecoveryCode
          }
        });
        const endSessionIfChallengeRemoved = (sessionId: string) =>
          assertChallengeStillStored(ctx, satisfied.challenge, sessionId);
        const issued = await issueSession(ctx.config, {
          ...ctx.hooks,
          async afterSessionIssue(hookContext, session) {
            // The host's hook must not hear of a session that is refused here.
            await endSessionIfChallengeRemoved(session.id);
            await ctx.hooks.afterSessionIssue?.(hookContext, session);
          }
        }, {
          request,
          userId: satisfied.user.id,
          primaryEmail: satisfied.user.primaryEmail,
          methods: satisfied.methods
        });
        await endSessionIfChallengeRemoved(issued.session.id);
        const cookies = issueSessionCookies(issued.cookiePolicy!, issued.sessionToken, issued.csrfToken);

        return jsonSuccess(request, {
          twoFactorSatisfied: true,
          session: issued.session
        }, {
          setCookies: Object.values(cookies)
        });
      }
    },
    {
      method: 'POST',
      path: '/2fa/disable',
      meta: createAuthFnRouteMeta('disableTwoFactor', 'Disable 2FA with a valid TOTP or recovery code', {
        mode: 'cookie-session',
        csrf: true
      }),
      handler: async (request) => {
        const state = await requireCookieSession(ctx.config, request);
        assertValidCsrf(request, state);
        const body = await request.json() as { code?: string };
        await disableTwoFactorEnrollment(ctx.config, state.user.id, body.code ?? '', config);
        return jsonSuccess(request, {
          disabled: true
        });
      }
    }
  ];
}
