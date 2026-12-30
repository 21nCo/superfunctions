/**
 * @superfunctions/project
 *
 * Reads a project that uses Superfunctions. This entry loads without `typescript` or `jiti`.
 */

export { ensureConfigPath, loadConfig } from './config/load.js';
export { findConfig, type FoundConfigs } from './config/find.js';
export {
  validateLintConfig,
  type LintAdoption, type LintConfig, type LintConfigError, type LintDecline, type LintException, type LintSeverity,
} from './config/lint-config.js';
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
export { DEFAULT_EXCLUDE, DEFAULT_PATTERNS, walkFiles, type WalkFilesOptions } from './files/walk.js';
export { readWorkspaces, resolveCatalogSpec, type Catalogs, type Workspaces } from './workspaces.js';
export {
  classifySpec, readDependencies, readLocalWorktreeLock, satisfiesNpmRange,
  type Dependency, type DependencySection, type DependencySpec, type LocalWorktreeLock,
} from './deps.js';
export { createRegistryClient, type RegistryOptions, type RegistryResult, type VersionManifest } from './registry.js';
export {
  inferAdoption, type AdoptionEntry, type AdoptionInference, type AdoptionMap,
  type AdoptionSource, type InferAdoptionOptions,
} from './adoption.js';
export { loadProject, type LoadProjectOptions, type Project, type ProjectDependency, type ProjectScope } from './project.js';
