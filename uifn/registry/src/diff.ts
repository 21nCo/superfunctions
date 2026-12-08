import { existsSync } from 'node:fs';
import { buildRegistry, type BuiltRegistry } from './build-registry';
import { checksumFile, readLockFile, type UifnLockFile } from './lockfile';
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
}

export function diffInstalled(rootDir: string): DiffResult {
  const registry = buildRegistry();
  const lockfile = readLockFile(rootDir, { catalogSha256: registry.trust.catalogSha256, signatureKeyId: registry.trust.keyId });
  return diffLockSnapshot(rootDir, lockfile, registry);
}

export function diffLockSnapshot(rootDir: string, lockfile: UifnLockFile, registry: BuiltRegistry, keys?: ReadonlySet<string>): DiffResult {
  const catalogMatches = lockfile.catalogSha256 === registry.trust.catalogSha256 && lockfile.signatureKeyId === registry.trust.keyId;
  const entries = Object.entries(lockfile.items).flatMap(([lockKey, entry]) => {
    if (keys && !keys.has(lockKey)) return [];
    const manifest = registry.byLockKey[lockKey];
    const incomingFiles = new Map(manifest?.frameworks?.[entry.framework]?.files.map((file) => [file.destination, file.outputSha256]) ?? []);
    return entry.files.map((file): DiffEntry => {
      const incomingSha256 = incomingFiles.get(file.path);
      const baseSha256 = file.installedSha256;
      const identity = { lockKey, path: file.path, installedVersion: entry.version, registryVersion: manifest?.version };
      let absolute: string;
      try {
        absolute = assertContainedPath(rootDir, file.path);
      } catch (cause) {
        const code = cause instanceof Error && 'code' in cause ? cause.code : undefined;
        if (code !== 'UIFN_REGISTRY_PATH_ESCAPE' && code !== 'UIFN_REGISTRY_SYMLINK_ESCAPE') throw cause;
        return { ...identity, status: 'unsafe-path', threeWay: { baseSha256, incomingSha256 } };
      }
      let localSha256: string | undefined;
      let status: DiffStatus;
      if (file.installedSha256 !== file.outputSha256 || file.sourceSha256 !== file.outputSha256) status = 'checksum-mismatch';
      else if (!existsSync(absolute)) status = 'missing-file';
      else {
        localSha256 = checksumFile(rootDir, file.path);
        if (localSha256 !== file.installedSha256) status = 'locally-modified';
        else if (!catalogMatches) status = 'catalog-mismatch';
        else if (!manifest || incomingSha256 !== file.outputSha256 || manifest.version !== entry.version) status = 'registry-update-available';
        else status = 'unchanged';
      }
      return { ...identity, status, threeWay: { baseSha256, localSha256, incomingSha256 } };
    });
  });
  const changed = entries.filter((entry) => entry.status !== 'unchanged');
  return { ok: registry.ok && changed.length === 0, lockPath: '.uifn/registry.lock', entries, changed, catalogTrusted: registry.trust.ok };
}
