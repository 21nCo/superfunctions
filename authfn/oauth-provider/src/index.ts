import { findUserById } from 'authfn/core/users';
import { AUTHFN_DELETED_USER_IDENTITY_KEY } from 'authfn/core/credential-placement-lifecycle';
import type { AuthFnPlugin, AuthFnRuntimeConfig } from 'authfn';
import { createAuthorizeRoutes } from './authorize/index.js';
import { createDeviceRoutes, createDeviceSchema, validateDeviceConfig } from './device/index.js';
import { createIntrospectionRoute } from './introspection/index.js';
import { createMetadataRoute } from './metadata/index.js';
import {
  createRegistrationRoutes,
  createRegistrationSchema,
  validateRegistrationConfig,
  withClientRegistration
} from './registration/index.js';
import { createRevocationRoute } from './revocation/index.js';
import {
  createOAuthProviderRuntime,
  OAUTH_PROVIDER_PLUGIN_NAME,
  readOAuthProviderRuntimeConfig
} from './runtime.js';
import {
  createOAuthCredentialPlacementSource,
  createOAuthProviderSchema,
  eraseOAuthUserData,
  type OAuthStore
} from './store.js';
import { createEventSchema } from './events.js';
import { createTokenRoute } from './token/index.js';
import type { OAuthProviderPluginConfig, OAuthProviderPluginRuntimeConfig } from './types.js';

export { OAUTH_AUTHORIZE_PATH } from './authorize/index.js';
export {
  acknowledgeOAuthLifecycleEvents,
  OAUTH_EVENTS_DEFAULT_PAGE_SIZE,
  OAUTH_EVENTS_MAX_PAGE_SIZE,
  readOAuthLifecycleEvents,
  type OAuthLifecycleEvent,
  type OAuthLifecycleEventKind,
  type OAuthLifecycleEventPage,
  type ReadOAuthLifecycleEventsOptions
} from './events.js';
export {
  OAUTH_DEVICE_AUTHORIZATION_PATH,
  OAUTH_DEVICE_CODE_GRANT_TYPE,
  OAUTH_DEVICE_CODE_TTL_SECONDS,
  OAUTH_DEVICE_POLL_INTERVAL_SECONDS,
  OAUTH_DEVICE_VERIFICATION_PATH,
  type OAuthDeviceAuthorizationConfig,
  type OAuthDeviceAuthorizationRateLimit,
  type OAuthDeviceUserCodeRateLimit,
  type OAuthDeviceVerificationError,
  type OAuthDeviceVerificationInput
} from './device/index.js';
export { OAUTH_INTROSPECTION_PATH } from './introspection/index.js';
export { OAUTH_METADATA_PATH } from './metadata/index.js';
export { OAUTH_REGISTRATION_PATH } from './registration/index.js';
export { createKVOAuthRegisteredClientStore, InvalidRegisteredClientError } from './registration/shared-client-store.js';
export { OAUTH_REVOCATION_PATH } from './revocation/index.js';
export { OAUTH_TOKEN_PATH } from './token/index.js';
export {
  createOAuthCredentialPlacementSource,
  disconnectOAuthClient,
  eraseOAuthUserData,
  OAuthUserDeletedError,
  revokeOAuthGrant,
  verifyOAuthAccessToken,
  type OAuthStore
} from './store.js';
export * from './types.js';

/** The cell's AuthFn runtime config, so the erasure uses its credential placement too. */
function hookStore(config: AuthFnRuntimeConfig | undefined): OAuthStore {
  if (!config) {
    throw new Error('Account deletion hook ran without the AuthFn config');
  }
  return config;
}

/** Carries the captured identity and any outstanding retirement work into erasure. */
function accountDeletionOptions({ operationState }: { operationState?: Map<symbol, unknown> }) {
  const identityKey = operationState?.get(AUTHFN_DELETED_USER_IDENTITY_KEY);
  return { identityKey: typeof identityKey === 'string' ? identityKey : undefined, operationState };
}

/**
 * OAuth 2.1 authorization server for AuthFn: RFC 8414 metadata, the
 * authorization endpoint (authorization code with PKCE S256 only), the token
 * endpoint (code exchange; refresh with rotation and reuse detection),
 * revocation (RFC 7009) and introspection (RFC 7662). Every token is bound to
 * one resource (RFC 8707) and carries the granted AuthFn scopes. Public
 * clients such as MCP hosts can register themselves (RFC 7591) or use a
 * Client ID Metadata Document URL as their `client_id` when `registration`
 * enables it. CLIs can sign in with the device authorization grant (RFC 8628)
 * when `deviceAuthorization` enables it.
 */
export function authFnOAuthProviderPlugin(
  config: OAuthProviderPluginConfig = {}
): AuthFnPlugin<typeof OAUTH_PROVIDER_PLUGIN_NAME, OAuthProviderPluginRuntimeConfig, true> {
  return {
    name: OAUTH_PROVIDER_PLUGIN_NAME,
    // A custom schema predating client registration, the device grant or
    // lifecycle events still gets their tables, which `resolveClient`, token
    // validity and the recorded transitions use; a table it defines itself is kept.
    schema: () => config.schema ? [
      ...config.schema,
      ...[...createRegistrationSchema(), ...createDeviceSchema(), ...createEventSchema()]
        .filter((table) => !config.schema!.some((own) => own.modelName === table.modelName))
    ] : createOAuthProviderSchema(),
    // Account deletion erases the user's provider data once the user row is
    // gone, so a hook that vetoes the deletion (the app's own, or another
    // plugin's) never costs the user their connected apps. By then the
    // user's credentials are already dead (validity reads the user), and a
    // request still running undoes its own writes (`fenceDeletedUser`). The
    // default `observe` policy keeps a failed sweep from stopping other
    // plugins' after-deletion hooks; it is reported as `authfn.plugin.failed`,
    // and calling `eraseOAuthUserData` again finishes it.
    hooks: {
      afterAccountDelete: async (ctx, result) => {
        await eraseOAuthUserData(hookStore(ctx.config), result.userId, accountDeletionOptions(ctx));
      },
      // A delete whose acknowledgement was lost reports a failure although
      // the user row is gone; erase only when it really is.
      afterAccountDeleteFailure: async (ctx, failure) => {
        const store = hookStore(ctx.config);
        if (!(await findUserById(store, failure.userId))) {
          await eraseOAuthUserData(store, failure.userId, accountDeletionOptions(ctx));
        }
      }
    },
    validateConfig: (runtimeConfig) => {
      const runtime = readOAuthProviderRuntimeConfig(runtimeConfig);
      validateRegistrationConfig(runtime.registration);
      validateDeviceConfig(runtime.deviceAuthorization);
    },
    routes: (ctx) => {
      const runtime = withClientRegistration(createOAuthProviderRuntime(ctx));
      return [
        createMetadataRoute(runtime),
        ...createAuthorizeRoutes(runtime),
        createTokenRoute(runtime),
        createRevocationRoute(runtime),
        createIntrospectionRoute(runtime),
        ...createRegistrationRoutes(runtime),
        ...createDeviceRoutes(runtime)
      ];
    },
    // The stored tokens `backfillAuthFnCredentialPlacements` indexes on an opted-in cell.
    credentialPlacementSource: (runtimeConfig) => createOAuthCredentialPlacementSource({
      database: runtimeConfig.database,
      namespace: runtimeConfig.namespace ?? 'authfn'
    })
  };
}
