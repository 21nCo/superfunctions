export {
  defineIconTarget, loadConfig, loadDeclaredConfig, type DeclaredIconFnConfig, type IconEntry, type IconFnConfig,
  type IconStyleFamily, type IconStyleVariants, type LoadedIconFnConfig, type NonReactIconTarget,
  type ReactIconTarget, type StrictIconTarget,
} from "./config.js";
export { buildManifest, checkLicenses, classifyLicense, renderNotices } from "./license.js";
export type { LicenseClass, LicenseManifestEntry, LicenseViolation } from "./license.js";
export { resolveIcon, type ResolvedIcon, type ResolveIconOptions } from "./resolve.js";
