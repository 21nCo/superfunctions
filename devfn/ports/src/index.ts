export { allocateEphemeralPort, bindProbe, connectionRefused, isPortAvailable, parseDockerListeners, parseWindowsNetstatListeners, scanListenerState, scanListeners, type BindProbe } from "./listeners.js";
export { withFileLock, withRoutingLock } from "./lock.js";
export { canonicalBirthSignature, isProcessId, parsePersistedProxyRoutes, type PersistedProxyRoute } from "./proxy-state.js";
export { effectiveProxySettings, parseProxyOwner, proxyOwnerStatus, type EffectiveProxySettings, type ProxyOwner } from "./proxy-owner.js";
export { ADMIN_PORT_ENV, FIXED_PUBLIC_ORIGIN_PORT, HTTP_PORT_ENV, HTTPS_PORT_ENV, ProxySettingsError, defaultProxySettings, parseRecordedProxySettings, proxySettingsConflict, requestedProxySettings, sameProxySettings, type ProxySettings } from "./proxy-settings.js";
export { renderPolicyInventory, resolvePolicy } from "./policy.js";
export { isFetchBlockedPort } from "./blocked.js";
export { FilePortRegistry, inspectContainerRunning, isProcessAlive, renderPortInventory } from "./registry.js";
export * from "./types.js";
