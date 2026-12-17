export const registryPackage = {
  name: '@uifn/registry',
  layer: 'registry',
  status: 'ga-candidate',
  sourcePolicy: 'clean-room',
} as const;

export * from './add';
export * from './build-registry';
export * from './cli';
export * from './diagnostics';
export { diffInstalled, type DiffEntry, type DiffResult, type DiffStatus } from './diff';
export {
  checksumContent, checksumFile, emptyLockFile, lockfilePath, readLockFile, readSelectedComponentsFile,
  selectedComponentsPath, selectedFromLock, serializeLockFile, serializeSelectedComponents,
  type UifnLockFile, type UifnLockFileEntry, type UifnSelectedComponentsFile,
} from './lockfile';
export {
  inferFrameworkDependencies, planInstall, type PlanInstallOptions, type RegistryInstallPlan,
  type RegistryPlanDependency, type RegistryPlanFile, type RegistryPlanResult,
} from './plan';
export * from './remove';
export * from './schema';
export * from './transaction';
export * from './trust';
export * from './update';
export * from './preset';
export {
  EXPECTED_COMPONENTS,
  EXPECTED_HOOKS,
  validateCatalog,
  type CatalogValidationResult,
} from './validate-catalog';
