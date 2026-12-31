import type { Route } from '@superfunctions/http';
import type { MultiRegionPluginConfig, MultiRegionPluginRuntimeConfig } from 'authfn/plugin-types';
import type {
  AuthFnPlugin,
  AuthFnPluginRuntimeContext,
  AuthFnEnvironment,
  AuthFnHookContext,
  AuthFnSchemaDefinition
} from 'authfn';
import {
  AUTHFN_LEGACY_USER_REFERENCE_MAX_LENGTH,
  AuthFnConfigError,
  AuthFnValidationError
} from 'authfn';
import { resolveCookiePolicy } from 'authfn/core/cookies';
import {
  buildLookupResult,
  ensureRegionAlignmentForIdentifier,
  ensureRegionAlignmentForUser,
  getMultiRegionPluginConfig,
  normalizeIdentifier,
  registerUserRegion,
  unregisterRegionLookupForIdentifier
} from 'authfn/core/regions';
import { resolveEnvironment } from 'authfn/core/environment';
import { createAuthFnRouteMeta } from 'authfn/http/router';
import { jsonSuccess } from 'authfn/http/envelopes';
import { emitAuthEvent, eventRequestId } from 'authfn/core/observability';
import {
  authFnVerifiedRoutingIdentityKey,
  fenceAuthFnIdentityDeletion,
  finalizeAuthFnIdentityDeletion,
  restoreAuthFnIdentityDeletion
} from 'authfn/core/gateway-routing';
import { resolveAuthFnCredentialPlacement } from 'authfn/core/credential-placement-lifecycle';

export type {
  AuthFnCanonicalRoutingConfig,
  AuthFnCredentialPlacementConfig,
  AuthFnIdentityPlacement,
  AuthFnIdentityPlacementDirectoryAdapter,
  AuthFnIdentityPlacementState,
  AuthFnMultiRegionLookupInput,
  AuthFnMultiRegionLookupResult,
  AuthFnMultiRegionRegionConfig,
  AuthFnMultiRegionRegistrationInput,
  AuthFnRegionLookupRecord,
  AuthFnRoutingCellConfig,
  MultiRegionPluginConfig,
  MultiRegionPluginRuntimeConfig
} from 'authfn/plugin-types';
export { authFnMultiRegionEnvironment } from 'authfn/core/regions';
export {
  classifyAuthFnRoute,
  createAuthFnCanonicalGateway,
  createAuthFnCellPlacementMiddleware,
  createAuthFnVerifiedCallerReader,
  createInMemoryAuthFnPlacementDirectory,
  createInMemoryAuthFnRoutingReplayStore,
  createStoreBackedAuthFnPlacementDirectory,
  fenceAuthFnIdentityDeletion,
  finalizeAuthFnIdentityDeletion,
  moveAuthFnIdentityPlacement,
  restoreAuthFnIdentityDeletion,
  tombstoneAuthFnIdentityPlacement
} from 'authfn/core/gateway-routing';
export {
  createAuthFnPlacementContextIssuer,
  createAuthFnPlacementContextVerifier,
  freezeAuthFnPlacementContext
} from 'authfn/core/placement-context';
export type {
  AuthFnPlacementBoundAuthContext,
  AuthFnPlacementContextDeriveInput,
  AuthFnPlacementContextIssuer,
  AuthFnPlacementContextIssuerOptions,
  AuthFnPlacementContextVerifier,
  AuthFnPlacementContextVerifierOptions,
  AuthFnSignedPlacementContext
} from 'authfn/core/placement-context';

export {
  AUTHFN_GATEWAY_KEY_ADMISSION_TIMEOUT_MS,
  AUTHFN_GATEWAY_OPERATION_KEY_HEADER,
  AUTHFN_GATEWAY_VERIFIER_ID,
  createAuthFnGatewayKeyAdmission
} from 'authfn/core/gateway-key-admission';
export type { AuthFnGatewayKeyAdmissionOptions } from 'authfn/core/gateway-key-admission';
export { AUTHFN_GATEWAY_OUTCOME_TIMEOUT_MS } from 'authfn/core/gateway-protected-routes';
export type {
  AuthFnGatewayAdmission,
  AuthFnGatewayAdmissionResult,
  AuthFnGatewayOutcome,
  AuthFnGatewayProtectedRoute,
  AuthFnGatewayProtectedRoutesOptions
} from 'authfn/core/gateway-protected-routes';

const DELETION_FENCE_OPERATION = Symbol('authfn.multiRegion.deletionFence');

interface AuthFnOwnedDeletionFence {
  identityKey: string;
  epoch: number;
}
export type {
  AuthFnCallerRefusal,
  AuthFnCanonicalGateway,
  AuthFnCanonicalGatewayOptions,
  AuthFnCellPlacementMiddlewareOptions,
  AuthFnGatewayCallerIdentityOptions,
  AuthFnGatewayCell,
  AuthFnGatewayIdentity,
  AuthFnGatewayResourceRoutes,
  AuthFnGatewayVerifiedCaller,
  AuthFnIdentityMoveCallbacks,
  AuthFnRouteClassification,
  AuthFnRouteScope,
  AuthFnRoutingRequestBinding,
  AuthFnVerifiedCallerReaderOptions,
  AuthFnVerifiedCallerResult
} from 'authfn/core/gateway-routing';
export {
  createAuthFnBearerIdentityResolver,
  createAuthFnOAuthRequestIdentityResolver,
  createInMemoryAuthFnCredentialPlacementIndex,
  createStoreBackedAuthFnCredentialPlacementIndex,
  hashAuthFnCredential
} from 'authfn/core/credential-placement';
export type {
  AuthFnBearerIdentityResolverOptions,
  AuthFnCredentialPlacementEntry,
  AuthFnCredentialPlacementIndex,
  AuthFnCredentialPlacementIndexOptions,
  AuthFnCredentialPlacementRetireResult,
  AuthFnCredentialPlacementWrite,
  AuthFnCredentialPlacementWriteResult,
  AuthFnOAuthRequestIdentityResolverOptions
} from 'authfn/core/credential-placement';
export {
  AUTHFN_NON_EXPIRING_CREDENTIAL_PLACEMENT_EXPIRY,
  backfillAuthFnCredentialPlacements,
  resolveAuthFnCredentialPlacement
} from 'authfn/core/credential-placement-lifecycle';
export type {
  AuthFnCredentialPlacementBackfillResult,
  AuthFnCredentialPlacementSource,
  AuthFnResolvedCredentialPlacement,
  AuthFnStoredCredential,
  AuthFnStoredCredentialState,
  AuthFnStoredCredentialStatus
} from 'authfn/core/credential-placement-lifecycle';

export function authFnMultiRegionPlugin(
  config: MultiRegionPluginConfig = {}
): AuthFnPlugin<'multiRegion', MultiRegionPluginRuntimeConfig> {
  const plugin: AuthFnPlugin<'multiRegion', MultiRegionPluginRuntimeConfig> = {
    name: 'multiRegion',
    schema: () => config.schema ?? createMultiRegionSchema(),
    routes: (ctx) => createMultiRegionRoutes(ctx),
    hookFailurePolicy: {
      afterUserCreate: 'fail',
      afterAccountDelete: 'fail',
      afterAccountDeleteFailure: 'fail'
    },
    validateConfig: (runtimeConfig) => {
      const pluginConfig = getMultiRegionPluginConfig(runtimeConfig);
      // Rejects an incomplete credentialPlacement at startup.
      resolveAuthFnCredentialPlacement(runtimeConfig);
      if (pluginConfig?.routing?.mode !== 'gateway') return;
      if (!pluginConfig.routing.publicAuthority || !pluginConfig.routing.placementDirectory) {
        throw new AuthFnConfigError('Gateway-mode multi-region AuthFn requires publicAuthority and placementDirectory');
      }
      if (
        !pluginConfig.routing.identityKeyForIdentifier
        || !pluginConfig.routing.identityKeyForUserId
      ) {
        throw new AuthFnConfigError(
          'Gateway-mode multi-region AuthFn requires identityKeyForIdentifier and identityKeyForUserId for placement tombstones'
        );
      }
      if (pluginConfig.routing.cell && !pluginConfig.routing.cell.replayStore) {
        throw new AuthFnConfigError('Gateway-mode AuthFn cells require a replayStore');
      }
    },
    hooks: {
      beforeUserCreate: async (ctx, input) => {
        const authConfig = ctx.config;
        const runtime = ctx.environment;
        const primaryEmail = readOptionalString(input.primaryEmail);
        if (!authConfig || !runtime || !primaryEmail) {
          return input;
        }
        const pluginConfig = getMultiRegionPluginConfig(authConfig) ?? {};

        if (pluginConfig.routing?.mode === 'gateway') {
          return input;
        }

        await ensureRegionAlignmentForIdentifier(authConfig, pluginConfig, {
          identifier: primaryEmail,
          environment: runtime,
          request: ctx.request
        });
        return input;
      },
      afterUserCreate: async (ctx, payload) => {
        const authConfig = ctx.config;
        const userId = readRequiredString(payload.id);
        const runtime = ctx.environment;
        if (!authConfig || !runtime) {
          return;
        }
        const pluginConfig = getMultiRegionPluginConfig(authConfig) ?? {};

        await registerUserRegion(authConfig, pluginConfig, {
          user: {
            id: userId,
            primaryEmail: readOptionalString(payload.primaryEmail)
          },
          environment: runtime,
          request: ctx.request,
          operationState: ctx.operationState
        });
      },
      beforeSessionIssue: async (ctx, input) => {
        const authConfig = ctx.config;
        if (!authConfig || !ctx.actorId || !ctx.environment) {
          return input;
        }
        const pluginConfig = getMultiRegionPluginConfig(authConfig) ?? {};

        if (pluginConfig.routing?.mode === 'gateway') {
          return {
            ...input,
            regionId: ctx.environment.regionId ?? readOptionalString(input.regionId)
          };
        }

        const alignment = await ensureRegionAlignmentForUser(authConfig, pluginConfig, {
          userId: ctx.actorId,
          environment: ctx.environment,
          request: ctx.request
        });

        return {
          ...input,
          regionId: alignment.regionId ?? readOptionalString(input.regionId)
        };
      },
      beforeAccountDelete: async (ctx, input) => {
        const authConfig = ctx.config;
        const primaryEmail = readOptionalString(input.primaryEmail);
        if (!authConfig) return input;
        const pluginConfig = getMultiRegionPluginConfig(authConfig) ?? {};
        if (pluginConfig.routing?.mode !== 'gateway') return input;
        if (!ctx.operationState) {
          throw new AuthFnValidationError('Account deletion operation state is required');
        }
        const routing = pluginConfig.routing;
        const identityKey = await deletionIdentityKey(
          ctx.request,
          input.delegated === true,
          readOptionalString(input.userId),
          primaryEmail,
          routing
        );
        if (!identityKey) {
          throw new AuthFnValidationError(
            'Gateway-mode account deletion requires a verified identity routing key'
          );
        }
        const fence = await fenceAuthFnIdentityDeletion(
          routing.placementDirectory,
          identityKey
        );
        ctx.operationState.set(DELETION_FENCE_OPERATION, {
          identityKey,
          epoch: fence.epoch
        } satisfies AuthFnOwnedDeletionFence);
        return input;
      },
      afterAccountDelete: async (ctx, result) => {
        const authConfig = ctx.config;
        const primaryEmail = readOptionalString(result.primaryEmail);
        if (!authConfig) return;
        const pluginConfig = getMultiRegionPluginConfig(authConfig) ?? {};

        if (pluginConfig.routing?.mode === 'gateway') {
          const routing = pluginConfig.routing;
          const ownedFence = readOwnedDeletionFence(ctx);
          if (!ownedFence) {
            throw new AuthFnValidationError(
              'Gateway-mode account deletion requires owned fence state'
            );
          }
          await finalizeAuthFnIdentityDeletion(
            routing.placementDirectory,
            ownedFence.identityKey,
            undefined,
            ownedFence.epoch
          );
        }

        if (primaryEmail) {
          await unregisterRegionLookupForIdentifier(authConfig, pluginConfig, primaryEmail);
        }
      },
      afterAccountDeleteFailure: async (ctx) => {
        const authConfig = ctx.config;
        if (!authConfig) return;
        const pluginConfig = getMultiRegionPluginConfig(authConfig) ?? {};
        if (pluginConfig.routing?.mode !== 'gateway') return;
        const ownedFence = readOwnedDeletionFence(ctx);
        if (!ownedFence) return;
        const routing = pluginConfig.routing;
        await restoreAuthFnIdentityDeletion(
          routing.placementDirectory,
          ownedFence.identityKey,
          undefined,
          ownedFence.epoch
        );
      }
    }
  };
  return plugin;
}

function createMultiRegionSchema(): AuthFnSchemaDefinition['schemas'] {
  return [
    {
      modelName: 'region_profiles',
      fields: {
        id: { type: 'string', required: true, fieldName: 'id', maxLength: 255 },
        userId: {
          type: 'string',
          required: true,
          fieldName: 'user_id',
          maxLength: AUTHFN_LEGACY_USER_REFERENCE_MAX_LENGTH
        },
        regionId: { type: 'string', required: true, fieldName: 'region_id', maxLength: 255 },
        authority: { type: 'string', required: true, fieldName: 'authority' },
        domain: { type: 'string', required: false, fieldName: 'domain' },
        createdAt: { type: 'date', required: true, fieldName: 'created_at' },
        updatedAt: { type: 'date', required: true, fieldName: 'updated_at' }
      },
      indexes: [
        {
          name: 'idx_authfn_region_profiles_region_id',
          fields: ['regionId']
        },
        {
          name: 'idx_authfn_region_profiles_user_id',
          fields: ['userId'],
          unique: true
        }
      ]
    }
  ];
}

function createMultiRegionRoutes(ctx: AuthFnPluginRuntimeContext): Route[] {
  return [
    {
      method: 'POST',
      path: '/regions/lookup',
      meta: createAuthFnRouteMeta('lookupRegion', 'Lookup region routing guidance for an identifier', {
        mode: 'none'
      }, { scope: 'global' }),
      handler: async (request) => {
        const runtime = await resolveEnvironment(ctx.config, request);
        const body = await request.json() as Record<string, unknown>;
        const pluginConfig = getMultiRegionPluginConfig(ctx.config) ?? {};
        if (pluginConfig.routing?.mode === 'gateway') {
          const routing = pluginConfig.routing;
          if (typeof body.identifier !== 'string') {
            throw new AuthFnValidationError('A valid identifier is required', { field: 'identifier' });
          }
          const identifier = normalizeIdentifier(body.identifier);
          const authority = new URL(routing.publicAuthority).origin;
          await emitAuthEvent(ctx.config, {
            type: 'authfn.region.lookup',
            requestId: eventRequestId(request),
            regionId: runtime.regionId,
            outcome: 'local',
            metadata: {
              authority,
              continueLocally: true
            }
          });
          return jsonSuccess(request, {
            identifier,
            authority,
            continueLocally: true
          });
        }
        const lookup = await buildLookupResult(ctx.config, pluginConfig, {
          identifier: typeof body.identifier === 'string' ? body.identifier : '',
          request,
          environment: runtime
        });

        await emitAuthEvent(ctx.config, {
          type: 'authfn.region.lookup',
          requestId: eventRequestId(request),
          userId: lookup.userId,
          regionId: lookup.regionId,
          outcome: lookup.continueLocally ? 'local' : 'redirect',
          metadata: {
            authority: lookup.authority,
            continueLocally: lookup.continueLocally
          }
        });

        // The user id stays on the server: the route needs no sign-in, so it
        // must not tell callers which user an email belongs to.
        const { userId: _userId, ...publicLookup } = lookup;
        return jsonSuccess(request, publicLookup);
      }
    },
    {
      method: 'GET',
      path: '/environment',
      meta: createAuthFnRouteMeta('getEnvironment', 'Get resolved environment and cookie/provider overrides', {
        mode: 'none'
      }, { scope: 'global' }),
      handler: async (request) => {
        const runtime = await resolveEnvironment(ctx.config, request);
        const cookiePolicy = resolveCookiePolicy(ctx.config, request, runtime);

        return jsonSuccess(request, {
          issuer: runtime.issuer,
          baseUrl: runtime.baseUrl,
          regionId: pluginConfigForEnvironment(ctx)?.routing?.mode === 'gateway'
            ? null
            : runtime.regionId ?? null,
          cookie: {
            prefix: cookiePolicy.prefix,
            domain: cookiePolicy.domain ?? null,
            secure: cookiePolicy.secure,
            sameSite: cookiePolicy.sameSite,
            path: cookiePolicy.path,
            sessionCookieName: cookiePolicy.sessionCookieName,
            csrfCookieName: cookiePolicy.csrfCookieName
          },
          oauth: sanitizeRuntimeOAuth(runtime)
        });
      }
    }
  ];
}

function pluginConfigForEnvironment(ctx: AuthFnPluginRuntimeContext): MultiRegionPluginRuntimeConfig | null {
  return getMultiRegionPluginConfig(ctx.config);
}

function sanitizeRuntimeOAuth(runtime: AuthFnEnvironment): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(runtime.oauth ?? {}).map(([providerId, config]) => {
      const record = isRecord(config) ? config : {};
      return [
        providerId,
        {
          clientId: typeof record.clientId === 'string' ? record.clientId : null,
          hasClientSecret: typeof record.clientSecret === 'string',
          hasClientSecretResolver: typeof record.clientSecretResolver === 'function',
          allowlistedRedirectUris: readStringArray(record.allowlistedRedirectUris),
          allowlistedReturnTo: readStringArray(record.allowlistedReturnTo),
          scopes: readStringArray(record.scopes)
        }
      ];
    })
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function readRequiredString(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('multi-region hook requires a user id');
  }
  return value;
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function readOwnedDeletionFence(ctx: AuthFnHookContext): AuthFnOwnedDeletionFence | null {
  const value = ctx.operationState?.get(DELETION_FENCE_OPERATION);
  if (!value || typeof value !== 'object') return null;
  const identityKey = 'identityKey' in value ? readOptionalString(value.identityKey) : undefined;
  const epoch = 'epoch' in value ? value.epoch : undefined;
  return identityKey && typeof epoch === 'number' && Number.isSafeInteger(epoch)
    ? { identityKey, epoch }
    : null;
}

async function deletionIdentityKey(
  request: Request | undefined,
  delegated: boolean,
  targetUserId: string | undefined,
  primaryEmail: string | undefined,
  routing: Extract<MultiRegionPluginRuntimeConfig['routing'], { mode: 'gateway' }>
): Promise<string | null> {
  if (delegated && targetUserId) {
    return readOptionalString(await routing.identityKeyForUserId(targetUserId)) ?? null;
  }
  if (!delegated) {
    const verifiedIdentityKey = authFnVerifiedRoutingIdentityKey(request);
    if (verifiedIdentityKey) return verifiedIdentityKey;
  }
  if (primaryEmail) {
    return routing.identityKeyForIdentifier(normalizeIdentifier(primaryEmail));
  }
  return targetUserId
    ? readOptionalString(await routing.identityKeyForUserId(targetUserId)) ?? null
    : null;
}
