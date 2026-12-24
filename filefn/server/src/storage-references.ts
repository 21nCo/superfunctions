import type { Adapter } from '@superfunctions/db';
import { deriveImportId } from './ids.js';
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
 * bucket or a proxy route, with the object still stored. Stricter on
 * purpose than the not-found checks for reads and imports, since a wrong
 * answer here drops the only record of a stored object.
 */
export function isObjectAlreadyDeleted(error: unknown): boolean {
  const err = error as { code?: unknown; name?: unknown } | null;
  if (!err || typeof err !== 'object') return false;
  return err.code === 'STORAGE_NOT_FOUND' || err.code === 'ENOENT' || err.name === 'NoSuchKey' || err.name === 'NotFound';
}

type StorageAnswer = { code?: unknown; Code?: unknown; name?: unknown; Key?: unknown; UploadId?: unknown };

function storageAnswer(error: unknown, codes: string[]): StorageAnswer | undefined {
  const err = error as StorageAnswer | null;
  if (!err || typeof err !== 'object') return undefined;
  return [err.code, err.Code, err.name].some((value) => typeof value === 'string' && codes.includes(value)) ? err : undefined;
}

/**
 * True when a delete failed because this exact object is gone, for cleanup
 * that then drops its only record of the object. Stricter than
 * isObjectAlreadyDeleted: the AWS SDK names an empty or HTML 404 (a proxy
 * route, a missing bucket) `NotFound` too, so that name does not count, and an
 * answer naming another key does not either.
 */
export function isObjectAbsent(error: unknown, key: string): boolean {
  const err = storageAnswer(error, ['NoSuchKey', 'STORAGE_NOT_FOUND', 'ENOENT']);
  return err !== undefined && (err.Key === undefined || err.Key === key);
}

/** True when storage answered that this exact multipart upload no longer exists. */
export function isUploadAbsent(error: unknown, uploadId: string): boolean {
  const err = storageAnswer(error, ['NoSuchUpload']);
  return err !== undefined && (err.UploadId === undefined || err.UploadId === uploadId);
}

export interface StorageReferenceLookup {
  db: Adapter;
  namespace: string;
  policies?: Pick<PolicyRegistry, 'get'>;
  /**
   * Match a candidate by its key alone, whatever target a row resolves to. For
   * upload cleanup: a session's keys are its own, and a policy that moves
   * (even during this lookup) must not hide a row that uses one.
   */
  anyTarget?: boolean;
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
 * version's rows are. An unfinished import references nothing (see
 * `findStorageRefUse`).
 */
export async function findReferencedStorageRefs(
  lookup: StorageReferenceLookup,
  candidates: ReadonlySet<string>,
  exclude?: { fileId: string; versionId?: string },
): Promise<Set<string>> {
  return (await findStorageRefUse(lookup, candidates, exclude)).referenced;
}

export interface StorageRefUse {
  /** Refs a `fileVersions` or `fileArtifacts` row references. */
  referenced: Set<string>;
  /**
   * Refs an unfinished import claims: a `files` row points at the import's
   * version ID, but no `fileVersions` row has it. The import may still publish
   * the object, or be deleted without ever naming its key, so upload cleanup
   * keeps both the object and its own record of it.
   */
  claimed: Set<string>;
}

/** `findReferencedStorageRefs`, with the refs unfinished imports claim reported apart. */
export async function findStorageRefUse(
  lookup: StorageReferenceLookup,
  candidates: ReadonlySet<string>,
  exclude?: { fileId: string; versionId?: string },
): Promise<StorageRefUse> {
  const { db, namespace, policies } = lookup;
  const referenced = new Set<string>();
  const claimed = new Set<string>();
  if (candidates.size === 0) {
    return { referenced, claimed };
  }

  const isExcluded = (row: { fileId: string; versionId: string }) =>
    exclude !== undefined &&
    row.fileId === exclude.fileId &&
    (exclude.versionId === undefined || row.versionId === exclude.versionId);

  const readVersions = () => db.findMany<{ fileId: string; versionId: string; storageKey: string }>({
    model: 'fileVersions',
    where: [],
    select: ['fileId', 'versionId', 'storageKey'],
    namespace,
  });
  const readFiles = () => db.findMany<{ fileId: string; policy: string; currentVersionId?: string | null }>({
    model: 'files',
    where: [],
    select: ['fileId', 'policy', 'currentVersionId'],
    namespace,
  });
  // With anyTarget the files come first: an import that publishes in between,
  // and whose file may already have moved on to a newer version, then has
  // either its claim or its version seen here. Otherwise the versions come
  // first: a version's target needs its file's policy.
  const filesFirst = lookup.anyTarget ? await readFiles() : undefined;
  const allVersions = await readVersions();
  const allFiles = filesFirst ?? (await readFiles());
  const policyByFileId = new Map(allFiles.map((entry) => [entry.fileId, entry.policy]));
  const policyFor = (fileId: string) => policies?.get(policyByFileId.get(fileId) ?? '') ?? {};
  const candidatesByKey = new Map<string, string[]>();
  for (const candidate of lookup.anyTarget ? candidates : []) {
    const { key } = parseStorageRef(candidate);
    candidatesByKey.set(key, [...(candidatesByKey.get(key) ?? []), candidate]);
  }
  const noteReference = (target: string, key: string) => {
    const ref = storageRef(target, key);
    if (candidates.has(ref)) referenced.add(ref);
    for (const candidate of candidatesByKey.get(key) ?? []) referenced.add(candidate);
  };

  // An import's version ID is derived from its ref, so a claim is recognised by
  // deriving it for each candidate (with anyTarget, on each target in use).
  const targets = new Set(allFiles.map((entry) => resolveStorageTarget(policyFor(entry.fileId))));
  const candidatesByImportVersionId = new Map<string, string[]>();
  for (const candidate of candidates) {
    const { key } = parseStorageRef(candidate);
    const refs = lookup.anyTarget ? [...targets].map((target) => storageRef(target, key)) : [];
    for (const ref of [candidate, ...refs]) {
      const versionId = deriveImportId('ver', ref);
      candidatesByImportVersionId.set(versionId, [...(candidatesByImportVersionId.get(versionId) ?? []), candidate]);
    }
  }
  const publishedVersionIds = new Set(allVersions.map((version) => version.versionId));
  for (const { fileId, currentVersionId } of allFiles) {
    if (!currentVersionId || publishedVersionIds.has(currentVersionId)) continue;
    if (isExcluded({ fileId, versionId: currentVersionId })) continue;
    for (const candidate of candidatesByImportVersionId.get(currentVersionId) ?? []) claimed.add(candidate);
  }

  for (const version of allVersions) {
    if (!isExcluded(version)) noteReference(resolveStorageTarget(policyFor(version.fileId)), version.storageKey);
  }

  const allArtifacts = await db.findMany<{
    fileId: string; versionId: string; kind: string; storageKey: string; metadata?: Record<string, unknown>;
  }>({
    model: 'fileArtifacts',
    where: [],
    select: ['fileId', 'versionId', 'kind', 'storageKey', 'metadata'],
    namespace,
  });
  for (const artifact of allArtifacts) {
    if (referencesNothing(artifact.kind) || isExcluded(artifact)) continue;
    const targets = [resolveArtifactStorageTarget(policyFor(artifact.fileId)), recordedStorageTarget(artifact)];
    for (const target of targets) {
      if (target !== undefined) noteReference(target, artifact.storageKey);
    }
  }

  return { referenced, claimed };
}
