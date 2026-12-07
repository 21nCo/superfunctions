export { loadConfig, type IconFnConfig, type LoadedIconFnConfig } from "./config.js";
export { buildManifest, checkLicenses, classifyLicense, renderNotices } from "./license.js";
export type { LicenseClass, LicenseManifestEntry, LicenseViolation } from "./license.js";
export { resolveIcon, type ResolvedIcon, type ResolveIconOptions } from "./resolve.js";
