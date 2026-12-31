import { buildRegistry, type BuiltRegistry } from './build-registry';
import { checksumFile, emptyLockFile, readLockFile, type UifnLockFile } from './lockfile';
import { inferFrameworkDependencies } from './plan';
import { assertContainedPath } from './transaction';

export type DiffStatus = 'unchanged' | 'locally-modified' | 'registry-update-available' | 'checksum-mismatch' | 'missing-file' | 'catalog-mismatch' | 'unsafe-path';

export interface DiffEntry {
  lockKey: string;
  path: string;
  status: DiffStatus;
  installedVersion: string;
  registryVersion?: string;
  threeWay: {
    baseSha256: string;
    localSha256?: string;
    incomingSha256?: string;
  };
}

export interface DiffResult {
  ok: boolean;
  lockPath: '.uifn/registry.lock';
  entries: DiffEntry[];
  changed: DiffEntry[];
  catalogTrusted: boolean;
  errors?: BuiltRegistry['errors'];
}

export function diffInstalled(rootDir: string): DiffResult {
  const registry = buildRegistry();
  const { catalogSha256, keyId: signatureKeyId } = registry.trust;
  let lockfile: UifnLockFile;
  try {
    lockfile = readLockFile(rootDir, { catalogSha256, signatureKeyId });
  } catch (cause) {
    if (registry.ok) throw cause;
    const diff = diffLockSnapshot(rootDir, emptyLockFile(catalogSha256, signatureKeyId), registry);
    const lockError = { code: 'UIFN_REGISTRY_LOCK_INVALID', message: 'The installed registry lock could not be read.' };
    return { ...diff, errors: [...registry.errors, lockError] };
  }
  return diffLockSnapshot(rootDir, lockfile, registry);
}

export function diffLockSnapshot(rootDir: string, lockfile: UifnLockFile, registry: BuiltRegistry, keys?: ReadonlySet<string>): DiffResult {
  // An invalid catalog has no artifacts to compare with, so it never means that an update is available.
  const catalogMatches = registry.ok && lockfile.catalogSha256 === registry.trust.catalogSha256 && lockfile.signatureKeyId === registry.trust.keyId;
  const entries = Object.entries(lockfile.items).flatMap(([lockKey, entry]) => {
    if (keys && !keys.has(lockKey)) return [];
    const manifest = registry.byLockKey[lockKey];
    const incomingFramework = manifest?.frameworks?.[entry.framework];
    const incomingFiles = new Map(incomingFramework?.files.map((file) => [file.destination, file.outputSha256]) ?? []);
    const incomingDependencies = catalogMatches && manifest && incomingFramework
      ? inferFrameworkDependencies(manifest, entry.framework)
      : undefined;
    const dependenciesChanged = incomingDependencies !== undefined && (
      !Array.isArray(entry.dependencies) || entry.dependencies.length !== incomingDependencies.length ||
      incomingDependencies.some(incoming => !entry.dependencies.some(installed =>
        installed?.name === incoming.name && installed.version === incoming.version && installed.relationship === incoming.relationship,
      ))
    );
    return entry.files.map((file): DiffEntry => {
      const incomingSha256 = incomingFiles.get(file.path);
      const baseSha256 = file.installedSha256;
      const identity = { lockKey, path: file.path, installedVersion: entry.version, registryVersion: manifest?.version };
      let localSha256: string | undefined;
      let status: DiffStatus;
      try {
        assertContainedPath(rootDir, file.path);
        if (file.installedSha256 !== file.outputSha256 || file.sourceSha256 !== file.outputSha256) status = 'checksum-mismatch';
        else {
          localSha256 = checksumFile(rootDir, file.path);
          if (localSha256 !== file.installedSha256) status = 'locally-modified';
          else if (!catalogMatches) status = 'catalog-mismatch';
          else if (!manifest || incomingSha256 !== file.outputSha256 || manifest.version !== entry.version || dependenciesChanged) status = 'registry-update-available';
          else status = 'unchanged';
        }
      } catch (cause) {
        const code = cause instanceof Error && 'code' in cause ? cause.code : undefined;
        if (code === 'ENOENT' || code === 'ENOTDIR') status = 'missing-file';
        else if (code === 'UIFN_REGISTRY_PATH_ESCAPE' || code === 'UIFN_REGISTRY_SYMLINK_ESCAPE' || code === 'EISDIR') status = 'unsafe-path';
        else throw cause;
      }
      return { ...identity, status, threeWay: { baseSha256, localSha256, incomingSha256 } };
    });
  });
  const changed = entries.filter((entry) => entry.status !== 'unchanged');
  return { ok: registry.ok && changed.length === 0, lockPath: '.uifn/registry.lock', entries, changed, catalogTrusted: registry.trust.ok, ...(registry.ok ? {} : { errors: registry.errors }) };
}
