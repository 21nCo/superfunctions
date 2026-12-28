import type { Adapter } from '@superfunctions/db';
import { getStorageCapabilities, STORAGE_TARGET_NOT_CONFIGURED, type StorageAdapter } from '@superfunctions/storage';
import { versionStorageTargetNotConfigured } from '../errors.js';
import { matchesFileGeneration } from '../ids.js';
import { createLogger, reportError, type Logger } from '../observability/logger.js';
import { resolveStorageTarget, type Policy } from '../policies.js';

type VersionTarget = { versionId: string; storageTarget?: string | null };
type TargetPolicy = Pick<Policy, 'storageTarget'>;
const fallbackLogger = createLogger();

/** The target where the object was stored, or the file policy's target for an older row. */
export function versionStorageTarget(version: VersionTarget, policy: TargetPolicy = {}): string {
  return version.storageTarget || resolveStorageTarget(policy);
}

/** Check a recorded target before using it for storage I/O. */
export function requireVersionStorageTarget(
  storage: StorageAdapter,
  version: VersionTarget,
  policy?: TargetPolicy,
  logger: Logger = fallbackLogger,
): string {
  const target = versionStorageTarget(version, policy);
  if (version.storageTarget) {
    try {
      getStorageCapabilities(storage, target);
    } catch (error) {
      // By code: a host's router may come from another copy of the storage package.
      if ((error as { code?: unknown } | null)?.code !== STORAGE_TARGET_NOT_CONFIGURED) throw error;
      const failure = versionStorageTargetNotConfigured(version.versionId);
      reportError(logger, failure.message, { versionId: version.versionId, storageTarget: target });
      throw failure;
    }
  }
  return target;
}

interface StoredFile {
  fileId: string;
  currentVersionId: string;
  generationId?: string | null;
}

interface StoredVersion {
  fileId: string;
  versionId: string;
  generationId?: string | null;
}

/** The marks on the rows authorized together, including the legacy nulls. */
export function fileVersionGeneration(file: Pick<StoredFile, 'generationId'>, version: Pick<StoredVersion, 'generationId'>) {
  return { file: file.generationId ?? null, version: version.generationId ?? null };
}

/** Strict mark equality, including a legacy null mark. */
export function hasSameGeneration(
  left: Pick<StoredVersion, 'generationId'>,
  right: Pick<StoredVersion, 'generationId'>,
): boolean {
  return (left.generationId ?? null) === (right.generationId ?? null);
}

/**
 * Whether a version row belongs to this stored file: both carry the same mark.
 * An unmarked version belongs to a file from before marks, and to any file
 * that names it as its current version (a server that writes no marks
 * published it). `file` is the row as stored, with its mark.
 */
export function isVersionOfFile(file: StoredFile, version: StoredVersion): boolean {
  if (version.fileId !== file.fileId) return false;
  if (version.generationId == null && version.versionId === file.currentVersionId) return true;
  return matchesFileGeneration(version.generationId ?? null, file.generationId);
}

/** The version of this ID, when it belongs to the file (see isVersionOfFile). */
export async function findFileVersion<T extends StoredVersion>(
  db: Adapter,
  namespace: string,
  file: StoredFile,
  versionId: string,
): Promise<T | null> {
  const version = await db.findOne<T>({
    model: 'fileVersions',
    where: [
      { field: 'fileId', operator: 'eq', value: file.fileId },
      { field: 'versionId', operator: 'eq', value: versionId },
    ],
    namespace,
  });
  return version && isVersionOfFile(file, version) ? version : null;
}
