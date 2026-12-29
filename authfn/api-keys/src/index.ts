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
  assertApiKeyLifetime,
  authenticateRootApiKey,
  cancelApiKeyUsage,
  commitApiKeyUsage,
  createApiKey,
  createApiKeyCredentialPlacementSource,
  getApiKey,
  getApiKeyQuota,
  getApiKeyRateLimit,
  getApiKeyRateLimitStatus,
  issueRootApiKey,
  listApiKeys,
  readApiKeyRole,
  revokeApiKeyById,
  rotateApiKey,
  setApiKeyEnabled,
  setApiKeyRateLimit,
  updateApiKey,
  verifyApiKey,
  type ApiKeyRateLimit,
  type ApiKeyRateLimitAccess,
  type RootApiKeyPrincipal,
  type RootApiKeyScope,
  type RotateApiKeyInput,
  type UpdateApiKeyInput
} from 'authfn/core/api-keys';
import { resolveAuthFnCredentialPlacement } from 'authfn/core/credential-placement-lifecycle';
import { assertValidCsrf, readAuthorizationCredential, requireCookieSession } from 'authfn/core/sessions';
import { createAuthFnRouteMeta, readOptionalJson } from 'authfn/http/router';
import { jsonSuccess } from 'authfn/http/envelopes';
import { emitAuthEvent, eventRequestId } from 'authfn/core/observability';
import {
  AuthFnApiKeyRevokedError,
  AuthFnConfigError,
  AuthFnPlacementDirectoryUnavailableError,
  AuthFnReauthenticationRequiredError,
  AuthFnUnauthenticatedError,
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
    schema: () => (options.schema ? withV5Fields(options.schema) : createApiKeySchema()),
    routes: (ctx) => createApiKeyRoutes(ctx, options),
    credentialPlacementSource: (runtimeConfig) => createApiKeyCredentialPlacementSource(runtimeConfig)
  };
}

/**
 * A schema override written for schema v4 or earlier has none of the columns
 * of schema v5, and AuthFn writes them. The default definitions are added
 * where the override has none; its own fields, including custom column names,
 * are kept.
 */
function withV5Fields(schemas: AuthFnSchemaDefinition['schemas']): AuthFnSchemaDefinition['schemas'] {
  const { externalIdentity, displayPrefix, enabled, rateLimit, rateLimitWindowSeconds } = createApiKeySchema()[0]!.fields;
  const added = { externalIdentity, displayPrefix, enabled, rateLimit, rateLimitWindowSeconds } as typeof schemas[number]['fields'];
  return schemas.map((table) => table.modelName === 'api_keys'
    ? { ...table, fields: { ...added, ...table.fields } }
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
        // Nullable, like displayPrefix, enabled and the rate limit: keys created before schema v5 have no value.
        externalIdentity: { type: 'string', required: false, fieldName: 'external_identity', maxLength: 255 },
        secretHash: { type: 'string', required: true, fieldName: 'secret_hash', maxLength: 255 },
        displayPrefix: { type: 'string', required: false, fieldName: 'display_prefix' },
        enabled: { type: 'boolean', required: false, fieldName: 'enabled' },
        // Both or neither: a row with one of them has no limit of its own.
        rateLimit: { type: 'number', required: false, fieldName: 'rate_limit' },
        rateLimitWindowSeconds: { type: 'number', required: false, fieldName: 'rate_limit_window_seconds' },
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

  /**
   * The root key a machine presents. Cookies are never read, and every other
   * credential, or a root key that may not act, gets the same refusal.
   */
  const requireRootKey = async (request: Request): Promise<RootApiKeyPrincipal> => {
    const credential = readAuthorizationCredential(request);
    const root = credential && await authenticateRootApiKey(ctx.config, credential.secret, {
      now: runtimeConfig.now,
      requestId: eventRequestId(request)
    }).catch((error: unknown) => {
      if (error instanceof AuthFnApiKeyRevokedError) return null;
      throw error;
    });
    if (!root) throw new AuthFnUnauthenticatedError('A valid root key is required');
    return root;
  };

  /** Counts, or gives back, what a verification reserved. Every outcome answers 200 with its code, as a verification does. */
  const settleRoute = (action: 'commit' | 'cancel'): Route => ({
    method: 'POST',
    path: `/api-keys/usage/${action}`,
    meta: createAuthFnRouteMeta(
      `${action}ApiKeyUsage`,
      `${action === 'commit' ? 'Count' : 'Give back'} the reserved usage of a verified API key with a root key`,
      { mode: 'bearer' }
    ),
    handler: async (request) => {
      const root = await requireRootKey(request);
      const { keyId, reservationId } = await readTexts(request, ['keyId', 'reservationId']);
      const settle = action === 'commit' ? commitApiKeyUsage : cancelApiKeyUsage;
      return jsonSuccess(request, await settle(ctx.config, root, { keyId, reservationId }), { headers: { 'cache-control': 'no-store' } });
    }
  });

  /** A key's rate limit, or where the key stands with it, for its owner's session or, under `managed/`, for a root key that covers it. */
  const rateLimitRoute = (method: 'GET' | 'PUT', managed: boolean, status = false): Route => ({
    method,
    path: `/api-keys/${managed ? 'managed/' : ''}:keyId/rate-limit${status ? '/status' : ''}`,
    meta: createAuthFnRouteMeta(
      `${method === 'GET' ? 'get' : 'set'}${managed ? 'Managed' : ''}ApiKeyRateLimit${status ? 'Status' : ''}`,
      `${method === 'GET' ? 'Get' : 'Set'} the rate limit ${status ? 'status ' : ''}of an API key ${managed ? 'with a root key' : 'of the current user'}`,
      managed ? { mode: 'bearer' } : { mode: 'cookie-session', ...(method === 'PUT' ? { csrf: true } : {}) }
    ),
    handler: async (request, context) => {
      let access: ApiKeyRateLimitAccess;
      if (managed) {
        access = await requireRootKey(request);
      } else {
        const state = await requireCookieSession(ctx.config, request);
        if (method === 'PUT') {
          assertValidCsrf(request, state);
          assertRecentAuthentication(state.sessionRecord, config, runtimeConfig.now?.() ?? new Date());
        }
        access = { userId: state.user.id };
      }
      const { keyId } = context.params;
      const detail = status
        ? { rateLimit: await getApiKeyRateLimitStatus(ctx.config, access, keyId) }
        : method === 'GET'
        ? await getApiKeyRateLimit(ctx.config, access, keyId)
        : await setApiKeyRateLimit(ctx.config, access, keyId, await readRateLimit(request), {
            now: runtimeConfig.now, requestId: eventRequestId(request)
          });
      return jsonSuccess(request, detail, { headers: { 'cache-control': 'no-store' } });
    }
  });

  /** Where a key stands with its quota, for the same callers as its rate limit. */
  const quotaRoute = (managed: boolean): Route => ({
    method: 'GET',
    path: `/api-keys/${managed ? 'managed/' : ''}:keyId/quota`,
    meta: createAuthFnRouteMeta(
      `get${managed ? 'Managed' : ''}ApiKeyQuota`,
      `Get the quota of an API key ${managed ? 'with a root key' : 'of the current user'}`,
      { mode: managed ? 'bearer' : 'cookie-session' }
    ),
    handler: async (request, context) => {
      const access = managed ? await requireRootKey(request) : { userId: (await requireCookieSession(ctx.config, request)).user.id };
      const quota = await getApiKeyQuota(ctx.config, access, context.params.keyId);
      return jsonSuccess(request, { quota }, { headers: { 'cache-control': 'no-store' } });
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
      method: 'POST',
      path: '/api-keys/root',
      meta: createAuthFnRouteMeta('issueRootApiKey', 'Issue a root key for one tenant of the current user', {
        mode: 'cookie-session',
        csrf: true
      }),
      handler: async (request) => {
        const state = await requireCookieSession(ctx.config, request);
        assertValidCsrf(request, state);
        const now = runtimeConfig.now?.() ?? new Date();
        assertRecentAuthentication(state.sessionRecord, config, now);
        const { name, rootScope, metadata, expiresAt } = readRootKeyRequest(await readOptionalJson(request));
        // The owner scope refuses the installation and another user's tenant.
        const created = await issueRootApiKey(ctx.config, { userId: state.user.id }, {
          name: name ?? 'root-key',
          rootScope: rootScope?.type === 'tenant' ? { userId: state.user.id, ...rootScope } : rootScope,
          metadata,
          expiresAt: resolveApiKeyExpiry(expiresAt, config, now)
        }, {
          now: runtimeConfig.now,
          secretPrefix: config.secretPrefix
        });
        await emitAuthEvent(ctx.config, {
          type: 'authfn.api_key.created',
          requestId: eventRequestId(request),
          actorId: state.user.id,
          userId: state.user.id,
          outcome: 'created',
          metadata: { keyId: created.keyId, scopes: [], role: 'root' }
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
      method: 'POST',
      path: '/api-keys/verify',
      meta: createAuthFnRouteMeta('verifyApiKey', 'Verify an API key with a root key', { mode: 'bearer' }),
      handler: async (request) => {
        const root = await requireRootKey(request);
        const { secret, operationKey } = await readVerification(request);
        // Emits the event, and answers `invalid` for a key outside the root key's scope.
        const verification = await verifyApiKey(ctx.config, root, secret, {
          now: runtimeConfig.now,
          requestId: eventRequestId(request),
          operationKey
        });
        return jsonSuccess(request, verification, { headers: { 'cache-control': 'no-store' } });
      }
    },
    settleRoute('commit'),
    settleRoute('cancel'),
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
    rateLimitRoute('GET', false),
    rateLimitRoute('PUT', false),
    rateLimitRoute('GET', true),
    rateLimitRoute('PUT', true),
    rateLimitRoute('GET', false, true),
    rateLimitRoute('GET', true, true),
    quotaRoute(false),
    quotaRoute(true),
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
        const { keyId } = context.params;
        // rotateApiKey checks the maximum lifetime, also of an expiry the new key inherits.
        const input: RotateApiKeyInput = readApiKeyUpdate(await readOptionalJson(request), {}, now);
        const created = await rotateApiKey(ctx.config, { userId: state.user.id }, keyId, input, {
          now: runtimeConfig.now,
          maxExpiresInSeconds: config.maxExpiresInSeconds,
          secretPrefix: config.secretPrefix,
          credentialPlacement
        });
        await emitAuthEvent(ctx.config, {
          type: 'authfn.api_key.rotated',
          requestId: eventRequestId(request),
          actorId: state.user.id,
          userId: state.user.id,
          outcome: 'rotated',
          metadata: {
            keyId,
            replacedByKeyId: created.keyId,
            scopes: created.record.scopes ?? [],
            ...(readApiKeyRole(created.record) === 'root' ? { role: 'root' } : {})
          }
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

const ROOT_KEY_FIELDS: ReadonlySet<string> = new Set(['name', 'rootScope', 'metadata', 'expiresAt']);

/** The body of a root key request. An unknown field, such as `scopes`, is refused; the core call checks the scope. */
function readRootKeyRequest(body: unknown): {
  name?: string;
  /** A tenant without a `userId` is one of the signed-in user. */
  rootScope: Extract<RootApiKeyScope, { type: 'installation' }> | {
    type: 'tenant';
    userId?: string | null;
    externalIdentity: string;
  };
  metadata?: Record<string, unknown>;
  expiresAt?: string;
} {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new AuthFnValidationError('A root key request must be an object');
  }
  const field = Object.keys(body).find((name) => !ROOT_KEY_FIELDS.has(name));
  if (field !== undefined) {
    throw new AuthFnValidationError('Unknown root key field', { field });
  }
  const request = body as ReturnType<typeof readRootKeyRequest>;
  if (request.expiresAt !== undefined && typeof request.expiresAt !== 'string') {
    throw new AuthFnValidationError('API key expiry must be a valid date', { field: 'expiresAt' });
  }
  return request;
}

/**
 * The key to verify and the client's operation key, if any. The error is always
 * the same: the parser's message or an unknown field's name can hold the key.
 */
const readVerification = (request: Request) => readTexts(request, ['secret'], ['operationKey']);

/** Reads a body that has exactly these fields, all of them text; the `optional` ones may be left out. */
async function readTexts<Field extends string, Optional extends string = never>(
  request: Request,
  fields: Field[],
  optional: Optional[] = []
): Promise<Record<Field, string> & Partial<Record<Optional, string>>> {
  const body: unknown = await request.json().catch(() => null);
  if (typeof body === 'object' && body !== null && !Array.isArray(body)
    && fields.every((field) => Object.keys(body).includes(field))
    && Object.entries(body).every(([field, value]) => [...fields, ...optional].includes(field as Field) && typeof value === 'string')) {
    return body as Record<Field, string> & Partial<Record<Optional, string>>;
  }
  throw new AuthFnValidationError(`The body must be an object with ${fields.join(' and ')}${optional.length ? `, and optionally ${optional.join()},` : ''} as text`);
}

/** The new setting, or null to remove it. An empty body is refused, not taken as null; the core call checks the setting. */
async function readRateLimit(request: Request): Promise<ApiKeyRateLimit | null> {
  try {
    return await request.json() as ApiKeyRateLimit | null;
  } catch {
    throw new AuthFnValidationError('The body must be { "limit", "windowSeconds" } or null');
  }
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
  assertApiKeyLifetime(expiresAt, config.maxExpiresInSeconds, now);
  return expiresAt;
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
  assertApiKeyLifetime(expiresAt, config.maxExpiresInSeconds, createdAt);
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
