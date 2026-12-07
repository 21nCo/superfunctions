import type { Adapter } from '@superfunctions/db';
import { resolveArtifactStorageTarget, resolveStorageTarget, type PolicyRegistry } from './policies.js';
import { DISPLACED_OBJECT_KIND, PROCESSING_RUN_KIND, UPLOAD_INTENT_KIND, recordedStorageTarget } from './processing/service.js';

/** Read at call time: this module and the processing service import each other. */
function referencesNothing(kind: string): boolean {
  return kind === PROCESSING_RUN_KIND || kind === DISPLACED_OBJECT_KIND || kind === UPLOAD_INTENT_KIND;
}

/**
 * One stored object: the same key in two storage targets is two objects, so
 * every reference check compares the target and the key.
 */
export function storageRef(target: string, key: string): string {
  return `${target}\u0000${key}`;
}

export function parseStorageRef(ref: string): { target: string; key: string } {
  const split = ref.indexOf('\u0000');
  return { target: ref.slice(0, split), key: ref.slice(split + 1) };
}

/**
 * True when a delete failed only because the object is already gone. Only an
 * object-specific answer counts: a bare HTTP 404 may come from a missing
 * bucket or a proxy route, with the object still stored.
 */
export function isObjectAlreadyDeleted(error: unknown): boolean {
  const err = error as { code?: unknown; name?: unknown } | null;
  if (!err || typeof err !== 'object') return false;
  return err.code === 'STORAGE_NOT_FOUND' || err.code === 'ENOENT' || err.name === 'NoSuchKey' || err.name === 'NotFound';
}

export interface StorageReferenceLookup {
  db: Adapter;
  namespace: string;
  policies?: Pick<PolicyRegistry, 'get'>;
}

/**
 * Returns the refs among `candidates` that a `fileVersions` or `fileArtifacts`
 * row still references; a processing run row stores no object, and a record of
 * an object no row names (displaced, or an upload's own) is not read from, so
 * neither references anything. Each row's target comes from its file's policy: the storage target
 * for a version, the artifact storage target for an artifact. An artifact row
 * that recorded another target references the object there too, since the
 * policy may have changed since it was stored.
 * Rows of the `exclude` file are ignored; with a `versionId`, only that
 * version's rows are.
 */
export async function findReferencedStorageRefs(
  lookup: StorageReferenceLookup,
  candidates: ReadonlySet<string>,
  exclude?: { fileId: string; versionId?: string },
): Promise<Set<string>> {
  const isExcluded = (row: { fileId: string; versionId: string }) =>
    exclude !== undefined &&
    row.fileId === exclude.fileId &&
    (exclude.versionId === undefined || row.versionId === exclude.versionId);
  const references = await findReferences(lookup, candidates);
  return new Set(references.filter((reference) => !isExcluded(reference)).map((reference) => reference.ref));
}

/**
 * The IDs of the files whose `fileVersions` or `fileArtifacts` rows reference
 * the one object `ref`, by the rules of `findReferencedStorageRefs`. Only
 * rows with the object's key are read.
 */
export async function findFilesReferencing(lookup: StorageReferenceLookup, ref: string): Promise<Set<string>> {
  const references = await findReferences(lookup, new Set([ref]), parseStorageRef(ref).key);
  return new Set(references.map((reference) => reference.fileId));
}

/** Every row reference to one of `candidates`; with `storageKey`, only rows with that key are read. */
async function findReferences(
  lookup: StorageReferenceLookup,
  candidates: ReadonlySet<string>,
  storageKey?: string,
): Promise<Array<{ ref: string; fileId: string; versionId: string }>> {
  const { db, namespace, policies } = lookup;
  const references: Array<{ ref: string; fileId: string; versionId: string }> = [];
  if (candidates.size === 0) {
    return references;
  }
  const byKey = storageKey === undefined ? [] : [{ field: 'storageKey', operator: 'eq' as const, value: storageKey }];

  const allVersions = await db.findMany<{ fileId: string; versionId: string; storageKey: string }>({
    model: 'fileVersions',
    where: byKey,
    select: ['fileId', 'versionId', 'storageKey'],
    namespace,
  });
  const allArtifacts = await db.findMany<{
    fileId: string; versionId: string; kind: string; storageKey: string; metadata?: Record<string, unknown>;
  }>({
    model: 'fileArtifacts',
    where: byKey,
    select: ['fileId', 'versionId', 'kind', 'storageKey', 'metadata'],
    namespace,
  });
  const fileIds = [...new Set([...allVersions, ...allArtifacts].map((row) => row.fileId))];
  const allFiles = storageKey !== undefined && fileIds.length === 0 ? [] : await db.findMany<{ fileId: string; policy: string }>({
    model: 'files',
    where: storageKey === undefined ? [] : [{ field: 'fileId', operator: 'in', value: fileIds }],
    select: ['fileId', 'policy'],
    namespace,
  });
  const policyByFileId = new Map(allFiles.map((entry) => [entry.fileId, entry.policy]));
  const policyFor = (fileId: string) => policies?.get(policyByFileId.get(fileId) ?? '') ?? {};

  for (const version of allVersions) {
    const ref = storageRef(resolveStorageTarget(policyFor(version.fileId)), version.storageKey);
    if (candidates.has(ref)) {
      references.push({ ref, fileId: version.fileId, versionId: version.versionId });
    }
  }

  for (const artifact of allArtifacts) {
    if (referencesNothing(artifact.kind)) continue;
    const targets = [resolveArtifactStorageTarget(policyFor(artifact.fileId)), recordedStorageTarget(artifact)];
    for (const target of targets) {
      const ref = target === undefined ? '' : storageRef(target, artifact.storageKey);
      if (candidates.has(ref)) {
        references.push({ ref, fileId: artifact.fileId, versionId: artifact.versionId });
      }
    }
  }

  return references;
}
