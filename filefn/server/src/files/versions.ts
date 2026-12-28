import type { Adapter } from '@superfunctions/db';
import { matchesFileGeneration } from '../ids.js';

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
