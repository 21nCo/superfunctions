export { DevFnConfigError, type ConfigErrorCode } from "./errors.js";
export { isCredentialKey, assertEnvironmentKeyCasing } from "./credentials.js";
export { discoverProject, renderDevFnConfig } from "./discovery.js";
export { DEVFN_CONFIG_CANDIDATES, findDevFnRoot, loadDevFnConfig, loadDevFnPolicy, loadTrustedDevFnConfig, resolveDevFnManifestPath } from "./load.js";
export { resolveContainedPath } from "./paths.js";
export { classifyLegacyDarwinIdentity, classifyProcessIdentity, matchesProcessIdentity, processBirthSignature, processExists, processGroupStatus, processIdentityStatus, startedProcessBirthSignature, type ProcessGroupStatus, type ProcessIdentityStatus } from "./process-identity.js";
export { CHECKOUT_STATE_ADAPTERS, exactLocalName, resourceEnvironmentKeys, resourceToken, validateDevFnConfig, validateDevFnPolicy } from "./schema.js";
export { configDigest, defaultStateDir, isProjectTrusted, readTrustedManifest, trustProject } from "./trust.js";
/** Default wait of a route health check when its timeoutMs is omitted. */
export const ROUTE_HEALTH_DEFAULT_TIMEOUT_MS = 30_000;
export type * from "./types.js";

export function defineDevFnConfig<T extends import("./types.js").DevFnConfig>(config: T): T { return config; }
export function defineDevFnPolicy<T extends import("./types.js").DevFnPolicy>(policy: T): T { return policy; }
