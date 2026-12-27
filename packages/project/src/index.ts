/**
 * @superfunctions/project
 *
 * Reads a project that uses Superfunctions. This entry loads without `typescript` or `jiti`.
 */

export { ensureConfigPath, loadConfig } from './config/load.js';
export { findConfig, type FoundConfigs } from './config/find.js';
export {
  loadConfigModule,
  type LoadConfigModuleOptions,
  type LoadedConfigModule,
  type LoadedConfigModuleContext,
} from './config/module.js';
export { discoverLibraryConfigs, type DiscoveredConfig } from './libraries/configs.js';
export { detectInstalledLibraries, type DetectedLibrary } from './libraries/installed.js';
export { loadLibraryConfig } from './libraries/load.js';
export * from './packages/discover.js';
export { readSuperfunctionsField, type SuperfunctionsField } from './packages/field.js';
export type { ParsedLibraryInit, PlacementIndexId } from './source/init-calls.js';
export { parseInitCalls, type InitCallsResult } from './source/parse-init-calls.js';
