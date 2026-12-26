import type { Route } from '@superfunctions/http';
import type {
  ApiKeyPluginConfig,
  ApiKeyPluginRuntimeConfig
} from 'authfn/plugin-types';
import {
  AUTHFN_LEGACY_USER_REFERENCE_MAX_LENGTH,
  type AuthFnPlugin,
  type AuthFnPluginRuntimeContext,
  type AuthFnSchemaDefinition
} from 'authfn';
import {
  createApiKey,
  createApiKeyCredentialPlacementSource,
  getApiKey,
  listApiKeys,
  revokeApiKeyById,
  rotateApiKey,
  setApiKeyEnabled,
  updateApiKey,
  type RotateApiKeyInput,
  type UpdateApiKeyInput
} from 'authfn/core/api-keys';
import { resolveAuthFnCredentialPlacement } from 'authfn/core/credential-placement-lifecycle';
import { assertValidCsrf, requireCookieSession } from 'authfn/core/sessions';
import { createAuthFnRouteMeta, readOptionalJson } from 'authfn/http/router';
import { jsonSuccess } from 'authfn/http/envelopes';
import { emitAuthEvent, eventRequestId } from 'authfn/core/observability';
import {
  AuthFnConfigError,
  AuthFnPlacementDirectoryUnavailableError,
  AuthFnReauthenticationRequiredError,
  AuthFnValidationError
} from 'authfn/core/errors';
import type { AuthFnSessionRecord } from 'authfn';
import { readPluginRuntimeConfig } from 'authfn/core/plugin-runtime';

export type {
  ApiKeyPluginConfig,
  ApiKeyPluginRuntimeConfig
} from 'authfn/plugin-types';

export function authFnApiKeyPlugin(
  config: ApiKeyPluginConfig = {}
): AuthFnPlugin<'apiKey', ApiKeyPluginRuntimeConfig, false> {
  const options: ApiKeyPluginConfig = {
    schema: config.schema,
    secretPrefix: config.secretPrefix,
    recentAuthenticationSeconds: config.recentAuthenticationSeconds,
    defaultExpiresInSeconds: config.defaultExpiresInSeconds,
    maxExpiresInSeconds: config.maxExpiresInSeconds
  };
  assertPositiveSeconds(options.recentAuthenticationSeconds, 'recentAuthenticationSeconds');
  assertPositiveSeconds(options.defaultExpiresInSeconds, 'defaultExpiresInSeconds');
  assertPositiveSeconds(options.maxExpiresInSeconds, 'maxExpiresInSeconds');
  if (
    options.defaultExpiresInSeconds !== undefined
    && options.maxExpiresInSeconds !== undefined
    && options.defaultExpiresInSeconds > options.maxExpiresInSeconds
  ) {
    throw new AuthFnConfigError('apiKey defaultExpiresInSeconds must not exceed maxExpiresInSeconds', {
      option: 'defaultExpiresInSeconds'
    });
  }
  return {
    name: 'apiKey',
    schema: () => (options.schema ? withIdentityFields(options.schema) : createApiKeySchema()),
    routes: (ctx) => createApiKeyRoutes(ctx, options),
    credentialPlacementSource: (runtimeConfig) => createApiKeyCredentialPlacementSource(runtimeConfig)
  };
}

/**
 * A schema override written for schema v4 or earlier has no external identity,
 * display prefix or enabled columns, and creating a key writes them. The
 * default definitions are added where the override has none; its own fields,
 * including custom column names, are kept.
 */
function withIdentityFields(schemas: AuthFnSchemaDefinition['schemas']): AuthFnSchemaDefinition['schemas'] {
  const { externalIdentity, displayPrefix, enabled } = createApiKeySchema()[0]!.fields;
  return schemas.map((table) => table.modelName === 'api_keys'
    ? { ...table, fields: { externalIdentity: externalIdentity!, displayPrefix: displayPrefix!, enabled: enabled!, ...table.fields } }
    : table);
}

function createApiKeySchema(): AuthFnSchemaDefinition['schemas'] {
  return [
    {
      modelName: 'api_keys',
      fields: {
        id: { type: 'string', required: true, fieldName: 'id', maxLength: 255 },
        userId: {
          type: 'string',
          required: false,
          fieldName: 'user_id',
          maxLength: AUTHFN_LEGACY_USER_REFERENCE_MAX_LENGTH
        },
        name: { type: 'string', required: false, fieldName: 'name' },
        // Nullable, like the two below: keys created before schema v5 have no value.
        externalIdentity: { type: 'string', required: false, fieldName: 'external_identity', maxLength: 255 },
        secretHash: { type: 'string', required: true, fieldName: 'secret_hash', maxLength: 255 },
        displayPrefix: { type: 'string', required: false, fieldName: 'display_prefix' },
        enabled: { type: 'boolean', required: false, fieldName: 'enabled' },
        scopes: { type: 'json', required: false, fieldName: 'scopes' },
        metadata: { type: 'json', required: false, fieldName: 'metadata' },
        expiresAt: { type: 'date', required: false, fieldName: 'expires_at' },
        revokedAt: { type: 'date', required: false, fieldName: 'revoked_at' },
        lastUsedAt: { type: 'date', required: false, fieldName: 'last_used_at' },
        createdAt: { type: 'date', required: true, fieldName: 'created_at' },
        updatedAt: { type: 'date', required: true, fieldName: 'updated_at' }
      },
      indexes: [
        {
          // Owner-scoped reads also filter on userId, which is too wide to
          // share an index with another string within MySQL's key limit.
          name: 'idx_authfn_api_keys_external_identity_created_at',
          fields: ['externalIdentity', 'createdAt']
        },
        {
          name: 'idx_authfn_api_keys_secret_hash',
          fields: ['secretHash'],
          unique: true
        },
        {
          name: 'idx_authfn_api_keys_user_id_created_at',
          fields: ['userId', 'createdAt']
        }
      ]
    }
  ];
}

function createApiKeyRoutes(
  ctx: AuthFnPluginRuntimeContext,
  config: ApiKeyPluginConfig
): Route[] {
  const runtimeConfig = readPluginRuntimeConfig<ApiKeyPluginRuntimeConfig>(ctx, 'apiKey');
  // Opted-in multi-region cells index each key before returning it and retire it on revocation.
  const credentialPlacement = resolveAuthFnCredentialPlacement(ctx.config);

  /** Disabling is always allowed; enabling, like creating a key, may need a recent sign-in. */
  const enabledRoute = (enabled: boolean): Route => ({
    method: 'POST',
    path: `/api-keys/:keyId/${enabled ? 'enable' : 'disable'}`,
    meta: createAuthFnRouteMeta(
      enabled ? 'enableApiKey' : 'disableApiKey',
      `${enabled ? 'Enable' : 'Disable'} an API key of the current user`,
      { mode: 'cookie-session', csrf: true }
    ),
    handler: async (request, context) => {
      const state = await requireCookieSession(ctx.config, request);
      assertValidCsrf(request, state);
      if (enabled) assertRecentAuthentication(state.sessionRecord, config, runtimeConfig.now?.() ?? new Date());
      const { keyId } = context.params;
      const key = await setApiKeyEnabled(ctx.config, { userId: state.user.id }, keyId, enabled, {
        now: runtimeConfig.now
      });
      const outcome = enabled ? 'enabled' : 'disabled';
      await emitAuthEvent(ctx.config, {
        type: `authfn.api_key.${outcome}`,
        requestId: eventRequestId(request),
        actorId: state.user.id,
        userId: state.user.id,
        outcome,
        metadata: { keyId }
      });
      return jsonSuccess(request, { key });
    }
  });

  return [
    {
      method: 'POST',
      path: '/api-keys',
      meta: createAuthFnRouteMeta('createApiKey', 'Create a new API key for the current user', {
        mode: 'cookie-session',
        csrf: true
      }),
      handler: async (request) => {
        const state = await requireCookieSession(ctx.config, request);
        assertValidCsrf(request, state);
        const now = runtimeConfig.now?.() ?? new Date();
        assertRecentAuthentication(state.sessionRecord, config, now);
        const body = await request.json() as {
          name?: string;
          scopes?: unknown;
          metadata?: Record<string, unknown>;
          expiresAt?: string;
        };
        const expiresAt = resolveApiKeyExpiry(body.expiresAt, config, now);
        const created = await createApiKey(ctx.config, {
          userId: state.user.id,
          name: body.name ?? 'api-key',
          // createApiKey rejects scopes outside ctx.config.scopes, and any
          // value other than an array of strings (including null), with HTTP
          // 400 before anything is stored. Only an omitted field means none.
          scopes: body.scopes as string[] | undefined,
          metadata: body.metadata,
          expiresAt
        }, {
          now: runtimeConfig.now,
          secretPrefix: config.secretPrefix,
          credentialPlacement
        });

        await emitAuthEvent(ctx.config, {
          type: 'authfn.api_key.created',
          requestId: eventRequestId(request),
          actorId: state.user.id,
          userId: state.user.id,
          outcome: 'created',
          metadata: {
            keyId: created.keyId,
            scopes: created.record.scopes ?? []
          }
        });

        return jsonSuccess(request, {
          keyId: created.keyId,
          secret: created.secret,
          secretReturnedOnce: true
        }, {
          status: 201
        });
      }
    },
    {
      method: 'GET',
      path: '/api-keys',
      meta: createAuthFnRouteMeta('listApiKeys', 'List API keys for the current user', {
        mode: 'cookie-session'
      }),
      handler: async (request, context) => {
        const state = await requireCookieSession(ctx.config, request);
        const page = await listApiKeys(ctx.config, { userId: state.user.id }, {
          limit: readPageLimit(context.query.get('limit')),
          cursor: context.query.get('cursor') ?? undefined,
          now: runtimeConfig.now
        });
        return jsonSuccess(request, page);
      }
    },
    {
      method: 'GET',
      path: '/api-keys/:keyId',
      meta: createAuthFnRouteMeta('getApiKey', 'Get an API key of the current user', {
        mode: 'cookie-session'
      }),
      handler: async (request, context) => {
        const state = await requireCookieSession(ctx.config, request);
        const key = await getApiKey(ctx.config, { userId: state.user.id }, context.params.keyId, {
          now: runtimeConfig.now
        });
        return jsonSuccess(request, { key });
      }
    },
    {
      method: 'PATCH',
      path: '/api-keys/:keyId',
      meta: createAuthFnRouteMeta('updateApiKey', 'Update an API key of the current user', {
        mode: 'cookie-session',
        csrf: true
      }),
      handler: async (request, context) => {
        const state = await requireCookieSession(ctx.config, request);
        assertValidCsrf(request, state);
        const now = runtimeConfig.now?.() ?? new Date();
        // An update can widen a key or make it last longer, so it needs what creating one needs.
        assertRecentAuthentication(state.sessionRecord, config, now);
        const scope = { userId: state.user.id };
        const { keyId } = context.params;
        const { createdAt } = await getApiKey(ctx.config, scope, keyId);
        const changes = readApiKeyUpdate(await readOptionalJson(request), config, createdAt);
        const key = await updateApiKey(ctx.config, scope, keyId, changes, {
          now: runtimeConfig.now,
          credentialPlacement
        });
        await emitAuthEvent(ctx.config, {
          type: 'authfn.api_key.updated',
          requestId: eventRequestId(request),
          actorId: state.user.id,
          userId: state.user.id,
          outcome: 'updated',
          metadata: {
            keyId,
            fields: Object.keys(changes),
            ...(changes.scopes === undefined ? {} : { scopes: changes.scopes })
          }
        });
        return jsonSuccess(request, { key });
      }
    },
    enabledRoute(false),
    enabledRoute(true),
    {
      method: 'POST',
      path: '/api-keys/:keyId/rotate',
      meta: createAuthFnRouteMeta('rotateApiKey', 'Issue a replacement for an API key of the current user', {
        mode: 'cookie-session',
        csrf: true
      }),
      handler: async (request, context) => {
        const state = await requireCookieSession(ctx.config, request);
        assertValidCsrf(request, state);
        const now = runtimeConfig.now?.() ?? new Date();
        assertRecentAuthentication(state.sessionRecord, config, now);
        const scope = { userId: state.user.id };
        const { keyId } = context.params;
        const { expiresAt } = await getApiKey(ctx.config, scope, keyId);
        const input: RotateApiKeyInput = readApiKeyUpdate(await readOptionalJson(request), config, now);
        // The new key's lifetime starts now, also when it keeps the old key's expiry.
        if (input?.expiresAt === undefined) assertWithinMaxLifetime(expiresAt, config, now);
        const created = await rotateApiKey(ctx.config, scope, keyId, input, {
          now: runtimeConfig.now,
          secretPrefix: config.secretPrefix,
          credentialPlacement
        });
        await emitAuthEvent(ctx.config, {
          type: 'authfn.api_key.rotated',
          requestId: eventRequestId(request),
          actorId: state.user.id,
          userId: state.user.id,
          outcome: 'rotated',
          metadata: { keyId, replacedByKeyId: created.keyId, scopes: created.record.scopes ?? [] }
        });
        return jsonSuccess(request, {
          keyId: created.keyId,
          secret: created.secret,
          secretReturnedOnce: true,
          replacesKeyId: keyId
        }, {
          status: 201
        });
      }
    },
    {
      method: 'DELETE',
      path: '/api-keys/:keyId',
      meta: createAuthFnRouteMeta('revokeApiKey', 'Revoke an API key for the current user', {
        mode: 'cookie-session',
        csrf: true
      }),
      handler: async (request, context) => {
        const state = await requireCookieSession(ctx.config, request);
        assertValidCsrf(request, state);
        const emitRevoked = () => emitAuthEvent(ctx.config, {
          type: 'authfn.api_key.revoked',
          requestId: eventRequestId(request),
          actorId: state.user.id,
          userId: state.user.id,
          outcome: 'revoked',
          metadata: {
            keyId: context.params.keyId
          }
        });
        try {
          await revokeApiKeyById(ctx.config, context.params.keyId, {
            userId: state.user.id,
            now: runtimeConfig.now,
            credentialPlacement
          });
        } catch (error) {
          // The key is revoked; only retiring its routing entry failed. The
          // revocation is reported, and the retryable error lets the client
          // repeat the request to retire the entry.
          if (error instanceof AuthFnPlacementDirectoryUnavailableError) await emitRevoked();
          throw error;
        }
        await emitRevoked();
        return jsonSuccess(request, {
          revoked: true,
          keyId: context.params.keyId
        });
      }
    }
  ];
}

/** Anything but digits becomes NaN, which `listApiKeys` rejects with HTTP 400. */
function readPageLimit(limit: string | null): number | undefined {
  if (limit === null) {
    return undefined;
  }
  return /^\d+$/.test(limit) ? Number(limit) : Number.NaN;
}

/**
 * Refuses key creation, update, enabling and rotation from a session that was not signed in recently. The
 * session's creation time is its sign-in time; a session issued by a handoff
 * from another session is never treated as a fresh sign-in.
 */
function assertRecentAuthentication(
  session: AuthFnSessionRecord,
  config: ApiKeyPluginConfig,
  now: Date
): void {
  const windowSeconds = config.recentAuthenticationSeconds;
  if (windowSeconds === undefined) {
    return;
  }
  const isHandoffSession = typeof session.metadata?.sourceSessionId === 'string';
  const signedInAt = new Date(session.createdAt).getTime();
  if (
    isHandoffSession
    || !Number.isFinite(signedInAt)
    || now.getTime() - signedInAt > windowSeconds * 1000
  ) {
    throw new AuthFnReauthenticationRequiredError('Sign in again to create or change an API key', {
      recentAuthenticationSeconds: windowSeconds
    });
  }
}

/** Applies the configured default and maximum lifetime to a requested key expiry. */
function resolveApiKeyExpiry(
  requested: string | undefined,
  config: ApiKeyPluginConfig,
  now: Date
): Date | undefined {
  const expiresAt = requested
    ? new Date(requested)
    : config.defaultExpiresInSeconds !== undefined
      ? new Date(now.getTime() + config.defaultExpiresInSeconds * 1000)
      : undefined;
  assertWithinMaxLifetime(expiresAt, config, now);
  return expiresAt;
}

/** `createdAt` is when the key was or is being created, so updates cannot add up to a longer life. */
function assertWithinMaxLifetime(expiresAt: Date | null | undefined, config: ApiKeyPluginConfig, createdAt: Date): void {
  if (config.maxExpiresInSeconds === undefined) {
    return;
  }
  const latest = new Date(createdAt).getTime() + config.maxExpiresInSeconds * 1000;
  if (!expiresAt || Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() > latest) {
    throw new AuthFnValidationError('API key expiry exceeds the allowed lifetime', {
      field: 'expiresAt',
      maxExpiresInSeconds: config.maxExpiresInSeconds
    });
  }
}

/** The body of an update or rotation with its expiry as a date; the core call validates the fields. */
function readApiKeyUpdate(body: unknown, config: ApiKeyPluginConfig, createdAt: Date): UpdateApiKeyInput {
  if (typeof body !== 'object' || body === null || !('expiresAt' in body)) {
    return body as UpdateApiKeyInput;
  }
  if (body.expiresAt !== null && typeof body.expiresAt !== 'string') {
    throw new AuthFnValidationError('API key expiry must be a valid date', { field: 'expiresAt' });
  }
  const expiresAt = body.expiresAt === null ? null : new Date(body.expiresAt);
  assertWithinMaxLifetime(expiresAt, config, createdAt);
  return { ...body, expiresAt };
}

function assertPositiveSeconds(value: number | undefined, option: string): void {
  if (value === undefined) {
    return;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new AuthFnConfigError(`apiKey ${option} must be a positive whole number of seconds`, {
      option,
      value: String(value)
    });
  }
}
