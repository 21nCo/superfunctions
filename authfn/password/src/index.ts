import type { Route } from '@superfunctions/http';
import type {
  PasswordPluginConfig,
  PasswordPluginRuntimeConfig
} from 'authfn/plugin-types';
import {
  AUTHFN_LEGACY_USER_REFERENCE_MAX_LENGTH,
  type AuthFnPlugin,
  type AuthFnPluginRuntimeContext,
  type AuthFnPasswordHashCost,
  type AuthFnSchemaDefinition
} from 'authfn';
import { createAuthFnRouteMeta, readOptionalJson } from 'authfn/http/router';
import { authenticateAccountRequest, issueSession, revokeSessionById } from 'authfn/core/sessions';
import { resolveEnvironment } from 'authfn/core/environment';
import {
  assertPasswordHashCost,
  getPasswordCredentialByUserId,
  isSamePasswordCredential,
  signInWithPassword,
  signUpWithPassword
} from 'authfn/core/passwords';
import { AuthFnError, AuthFnInvalidCredentialsError, AuthFnNotFoundError } from 'authfn/core/errors';
import { jsonSuccess } from 'authfn/http/envelopes';
import { assertOtpEmailBudgetConfig, completeResetPassword, sendOtpChallenge } from 'authfn/core/verifications';
import { emitAuthEvent, eventRequestId } from 'authfn/core/observability';
import { emitAccountLinkedEvent } from 'authfn/core/account-linking';
import { buildSessionResponse, type AuthFnSessionResponseMode } from 'authfn/core/session-responses';
import {
  beginTwoFactorChallenge,
  createPendingTwoFactorResponse,
  getTwoFactorPluginConfig
} from 'authfn/core/two-factor';
import { readPluginRuntimeConfig } from 'authfn/core/plugin-runtime';
import { supportsTransactions } from 'authfn/core/transactions';
import {
  countsPasswordAttemptsLocally,
  createPasswordAttemptLimiter,
  handleChangePassword,
  lockStoredPassword
} from './change-password.js';

export type {
  PasswordPluginConfig,
  PasswordPluginRuntimeConfig
} from 'authfn/plugin-types';

export function authFnPasswordPlugin(
  config: PasswordPluginConfig = {}
): AuthFnPlugin<'password', PasswordPluginRuntimeConfig, false> & { readonly otpEmailLimits: PasswordOtpEmailLimits } {
  // One snapshot of the factory `otp` options for the routes, the startup
  // check and the published limits, so later changes to the caller's object
  // cannot make them disagree. Other options are read as before.
  const factoryOtp: PasswordPluginConfig['otp'] = config.otp ? { ...config.otp } : undefined;
  const passwordHashCost = config.passwordHashCost === undefined ? 'current' : config.passwordHashCost;
  assertPasswordHashCost(passwordHashCost);
  return {
    name: 'password',
    // Read by core so every OTP route applies these deprecated limits.
    otpEmailLimits: {
      maxFailedAttemptsPerEmail: factoryOtp?.maxFailedAttemptsPerEmail,
      maxChallengesPerEmail: factoryOtp?.maxChallengesPerEmail,
      emailAttemptWindowSeconds: factoryOtp?.emailAttemptWindowSeconds,
      // Reset codes may live this long, so every route's scan must reach them.
      challengeTtlSeconds: factoryOtp?.challengeTtlSeconds
    },
    schema: () => config.schema ?? createPasswordSchema(),
    validateConfig: (runtime) => assertOtpEmailBudgetConfig(runtime, {
      // The same merge the routes use, so the lifetime checked is theirs.
      ...factoryOtp,
      ...readPluginRuntimeConfig<PasswordPluginRuntimeConfig>(runtime, 'password').otp
    }),
    routes: (ctx) => createPasswordRoutes(ctx, config, factoryOtp, passwordHashCost)
  };
}

/** Per-email limits from the deprecated `otp` factory options. */
export interface PasswordOtpEmailLimits {
  maxFailedAttemptsPerEmail?: number;
  maxChallengesPerEmail?: number;
  emailAttemptWindowSeconds?: number;
  challengeTtlSeconds?: number;
}

function createPasswordSchema(): AuthFnSchemaDefinition['schemas'] {
  return [
    {
      modelName: 'password_credentials',
      fields: {
        id: { type: 'string', required: true, fieldName: 'id', maxLength: 255 },
        userId: {
          type: 'string',
          required: true,
          fieldName: 'user_id',
          maxLength: AUTHFN_LEGACY_USER_REFERENCE_MAX_LENGTH
        },
        passwordHash: { type: 'string', required: true, fieldName: 'password_hash' },
        createdAt: { type: 'date', required: true, fieldName: 'created_at' },
        updatedAt: { type: 'date', required: true, fieldName: 'updated_at' }
      },
      indexes: [
        {
          name: 'idx_authfn_password_credentials_user_id',
          fields: ['userId'],
          unique: true
        }
      ]
    }
  ];
}

function createPasswordRoutes(
  ctx: AuthFnPluginRuntimeContext,
  config: PasswordPluginConfig,
  factoryOtp: PasswordPluginConfig['otp'],
  passwordHashCost: AuthFnPasswordHashCost
): Route[] {
  const runtimeConfig = readPluginRuntimeConfig<PasswordPluginRuntimeConfig>(ctx, 'password');
  const otpConfig = {
    ...factoryOtp,
    ...runtimeConfig.otp
  };
  const limitPasswordAttempts = createPasswordAttemptLimiter(ctx);

  return [
    {
      method: 'POST',
      path: '/sign-up/password',
      meta: createAuthFnRouteMeta('signUpWithPassword', 'Create a user and session using email/password', {
        mode: 'none'
      }),
      handler: async (request) => {
        const body = await readOptionalJson<{
          email?: string;
          password?: string;
          profile?: Record<string, unknown>;
          sessionMode?: AuthFnSessionResponseMode;
        }>(request);
        const runtime = await resolveEnvironment(ctx.config, request);
        // Adding a password to the signed-in account needs a session cookie
        // with its CSRF token, or a bearer session token.
        const authenticatedSession = await authenticateAccountRequest(ctx.config, request);
        const result = await signUpWithPassword(ctx.config, ctx.hooks, {
          email: body.email ?? '',
          password: body.password ?? '',
          profile: body.profile
        }, {
          request,
          environment: runtime,
          authenticatedSession,
          policy: {
            compromisedPasswordChecker: config.compromisedPasswordChecker,
            passwordHashCost
          }
        });
        if (result.linkedExistingUser) {
          await emitAccountLinkedEvent(ctx.config, {
            request,
            user: result.user,
            method: 'password',
            regionId: runtime.regionId
          });
        } else {
          await emitAuthEvent(ctx.config, {
            type: 'authfn.user.created',
            requestId: eventRequestId(request),
            actorId: result.user.id,
            userId: result.user.id,
            regionId: runtime.regionId,
            outcome: 'created',
            metadata: {
              email: result.user.primaryEmail
            }
          });
        }
        const issued = await issueSession(ctx.config, ctx.hooks, {
          request,
          userId: result.user.id,
          primaryEmail: result.user.primaryEmail,
          methods: ['password']
        });
        const response = buildSessionResponse(issued, body.sessionMode);

        return jsonSuccess(request, response.data, {
          setCookies: response.setCookies
        });
      }
    },
    {
      method: 'POST',
      path: '/password/reset/start',
      meta: createAuthFnRouteMeta('startPasswordReset', 'Start an OTP-backed password reset flow', {
        mode: 'none'
      }),
      handler: async (request) => {
        const body = await readOptionalJson<{
          email?: string;
        }>(request);
        const result = await sendOtpChallenge(ctx.config, ctx.hooks, otpConfig, {
          request,
          purpose: 'reset-password',
          email: body.email ?? ''
        });

        return jsonSuccess(request, {
          challengeId: result.challenge.id,
          sent: result.delivery.sent
        });
      }
    },
    {
      method: 'POST',
      path: '/password/reset/complete',
      meta: createAuthFnRouteMeta('completePasswordReset', 'Complete a password reset with a valid OTP challenge', {
        mode: 'none'
      }),
      handler: async (request) => {
        const body = await request.json() as {
          email?: string;
          code?: string;
          newPassword?: string;
        };
        const result = await completeResetPassword(ctx.config, {
          ...otpConfig,
          passwordPolicy: {
            compromisedPasswordChecker: config.compromisedPasswordChecker,
            passwordHashCost
          }
        }, {
          purpose: 'reset-password',
          email: body.email ?? '',
          code: body.code ?? '',
          newPassword: body.newPassword ?? '',
          request
        });

        return jsonSuccess(request, result);
      }
    },
    {
      method: 'POST',
      path: '/password/change',
      meta: createAuthFnRouteMeta(
        'changePassword',
        'Change the signed-in account password after confirming the current password',
        {
          mode: 'hybrid',
          csrf: true
        }
      ),
      handler: async (request) => {
        const result = await handleChangePassword(ctx, config, passwordHashCost, limitPasswordAttempts, request);
        return jsonSuccess(request, result);
      }
    },
    {
      method: 'POST',
      path: '/sign-in/password',
      meta: createAuthFnRouteMeta('signInWithPassword', 'Sign in and issue a session using email/password', {
        mode: 'none'
      }),
      handler: async (request) => {
        // Read a copy: the attempt limiter below needs the request unread.
        const body = await request.clone().json() as {
          email?: string;
          password?: string;
          sessionMode?: AuthFnSessionResponseMode;
        };
        if (countsPasswordAttemptsLocally(ctx.config)) {
          // The router counts sign-ins on its own. Counting them here too gives
          // sign-in and password change one allowance for the same password.
          await limitPasswordAttempts(request, typeof body.email === 'string' ? body.email : '');
        }
        const result = await signInWithPassword(ctx.config, {
          email: body.email ?? '',
          password: body.password ?? ''
        }, {
          requireEmailVerifiedForSignIn: config.requireEmailVerifiedForSignIn,
          allowLegacyLongPasswords: config.allowLegacyLongPasswords,
          passwordHashCost,
          request
        });
        const checkCredentialAfterWrite = async (discard: () => Promise<unknown>, last = false) => {
          // Last, once the session or challenge is stored: a password change
          // either sees that row and ends it, or is waited for and compared here.
          const lock = last && supportsTransactions(ctx.config);
          try {
            if (lock) await lockStoredPassword(ctx.config, result.credential);
            const current = await getPasswordCredentialByUserId(ctx.config, result.user.id);
            if (!isSamePasswordCredential(result.credential, current)) {
              throw new AuthFnInvalidCredentialsError('Invalid email or password');
            }
          } catch (error) {
            await discard();
            if (!lock || error instanceof AuthFnError) throw error;
            throw new AuthFnError('AUTHFN_INTERNAL_ERROR', 'Sign-in could not be completed. Try again', {
              status: 503,
              retryable: true
            });
          }
        };
        const twoFactorConfig = getTwoFactorPluginConfig(ctx.config);
        if (twoFactorConfig) {
          const challenge = await beginTwoFactorChallenge(
            ctx.config,
            result.user,
            'password',
            twoFactorConfig
          );
          if (challenge) {
            const discardChallenge = () =>
              ctx.config.database.delete({
                model: 'two_factor_challenges',
                where: [{ field: 'id', operator: 'eq', value: challenge.challenge.id }],
                namespace: ctx.namespace
              });
            await checkCredentialAfterWrite(discardChallenge);
            await emitAuthEvent(ctx.config, {
              type: 'authfn.2fa.challenged',
              requestId: eventRequestId(request),
              actorId: result.user.id,
              userId: result.user.id,
              outcome: 'required',
              metadata: {
                challengeId: challenge.challenge.id,
                primaryMethod: 'password'
              }
            });
            await checkCredentialAfterWrite(discardChallenge, true);
            throw createPendingTwoFactorResponse(challenge.challenge);
          }
        }
        const discardSession = async (sessionId: string) => {
          try {
            await revokeSessionById(ctx.config, sessionId);
          } catch (error) {
            if (error instanceof AuthFnNotFoundError) return;
            // The account may also disappear between the revoke read and write.
            const remaining = await ctx.config.database.findOne({
              model: 'sessions',
              where: [{ field: 'id', operator: 'eq', value: sessionId }],
              namespace: ctx.namespace
            });
            if (remaining) throw error;
          }
        };
        const issued = await issueSession(ctx.config, {
          ...ctx.hooks,
          async afterSessionIssue(hookContext, session) {
            const discard = () => discardSession(session.id);
            await checkCredentialAfterWrite(discard);
            await ctx.hooks.afterSessionIssue?.(hookContext, session);
            await checkCredentialAfterWrite(discard);
          }
        }, {
          request,
          userId: result.user.id,
          primaryEmail: result.user.primaryEmail,
          methods: ['password']
        });
        await checkCredentialAfterWrite(() => discardSession(issued.session.id), true);
        const response = buildSessionResponse(issued, body.sessionMode);

        return jsonSuccess(request, response.data, {
          setCookies: response.setCookies
        });
      }
    }
  ];
}
