import type { Adapter } from '@superfunctions/db';
import type { StorageAdapter } from '@superfunctions/storage';
import { deriveImportId, isUploadPartKey } from './ids.js';
import { resolveArtifactStorageTarget, resolveStorageTarget, type PolicyRegistry } from './policies.js';
import type { CompletionPublication } from './upload-sessions/service.js';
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

type ObjectStat = Pick<StorageAdapter, 'statObject'>;

/**
 * Returns a confirmed spelling, or undefined when there is none to check or
 * the adapter cannot use it directly. A missing object or an answer with a
 * third key (null) requires a new stat of the requested key, since the
 * original object may have disappeared or been replaced.
 */
export async function respelledKey(storage: ObjectStat, target: string, key: string, kept: string): Promise<string | null | undefined> {
  if (!kept || kept === key) return undefined;
  try {
    return (await storage.statObject({ key: kept, target })).key === kept ? kept : null;
  } catch (error) {
    const err = error as (StorageAnswer & { statusCode?: unknown }) | null;
    // A wrapper may report a private key on a miss. Recheck the original
    // object instead of treating the miss as proof that anything was deleted.
    if (err?.code === 'STORAGE_NOT_FOUND' || err?.code === 'ENOENT' || err?.name === 'NoSuchKey' || err?.name === 'NotFound') return null;
    if (err?.statusCode === 404 && err.Key === kept) return null;
    // The candidate came from storage and may be private to the adapter.
    if (err?.code === 'STORAGE_INVALID_KEY') return undefined;
    throw error;
  }
}

/**
 * True when a delete failed only because the object is already gone. Only an
 * object-specific answer counts: a bare HTTP 404 may come from a missing
 * bucket or a proxy route, with the object still stored, and an answer whose
 * `Key` is another key, or null (unreadable), is not about it. Stricter on
 * purpose than the not-found checks for reads and imports, since a wrong
 * answer here drops the only record of a stored object.
 */
export function isObjectAlreadyDeleted(error: unknown, key: string): boolean {
  const err = error as StorageAnswer | null;
  if (!err || typeof err !== 'object') return false;
  if (err.Key !== undefined && err.Key !== key) return false;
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
 * route, a missing bucket) `NotFound` too, so that name does not count.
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
   * (even during this lookup) must not hide a row that uses one. For file
   * deletion on an adapter with one store: a key is one object there.
   */
  anyTarget?: boolean;
  /**
   * Candidates a row without a recorded target references by key alone: its
   * file's policy may have moved since, so its object may be in any target.
   */
  matchUnplaced?: ReadonlySet<string>;
}

/**
 * Returns the refs among `candidates` that a `fileVersions` or `fileArtifacts`
 * row still references; a processing run row stores no object, and a record of
 * an object no row names (displaced, or an upload's own) is not read from, so
 * neither references anything. Each row's target comes from its file's policy: the storage target
 * for a version, the artifact storage target for an artifact. A row that
 * recorded another target references the object there too, since the policy may
 * have changed since it was stored.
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
  /** Refs a `fileVersions` or `fileArtifacts` row references, or a publication that has yet to write its version. */
  referenced: Set<string>;
  /**
   * Refs an unfinished import claims: a `files` row points at the import's
   * version ID, but no `fileVersions` row has it. No import of an upload's
   * key is finished any more, but the object may be the only copy of the bytes:
   * upload cleanup keeps it, and its own record of it, while the file still
   * points at that import (not once it is deleted or replaced).
   */
  claimed: Set<string>;
}

/** Bound values per query: D1 allows 100. */
const IMPORT_LOOKUP_BATCH = 90;

/**
 * The upload part keys among `keys` that a finished import published, whatever
 * policy target it used. An import's version ID is derived from target and key,
 * so this reads only the unique `versionId` index, never a whole table: every
 * completed proxy upload runs it. No import can publish a part between this
 * lookup and a delete (see `isUploadPartKey`), and dedup never shares one: an
 * imported version has no checksum. Must read the primary database, as
 * `findStorageRefUse` must.
 */
export async function findImportedKeys(
  lookup: { db: Adapter; namespace: string; policies?: Pick<PolicyRegistry, 'get'> & Partial<Pick<PolicyRegistry, 'list'>> },
  keys: Iterable<string>,
  target?: string,
): Promise<Set<string>> {
  const { db, namespace, policies } = lookup;
  const targets = new Set([target ?? resolveStorageTarget({}), ...[{}, ...(policies?.list?.() ?? [])].map(resolveStorageTarget)]);
  const keyByVersionId = new Map<string, string>();
  for (const key of keys) {
    if (!isUploadPartKey(key)) continue;
    for (const name of targets) keyByVersionId.set(deriveImportId('ver', storageRef(name, key)), key);
  }
  const versionIds = [...keyByVersionId.keys()];
  const imported = new Set<string>();
  for (let i = 0; i < versionIds.length; i += IMPORT_LOOKUP_BATCH) {
    const rows = await db.findMany<{ versionId: string }>({
      model: 'fileVersions',
      where: [{ field: 'versionId', operator: 'in', value: versionIds.slice(i, i + IMPORT_LOOKUP_BATCH) }],
      select: ['versionId'],
      namespace,
    });
    for (const { versionId } of rows) imported.add(keyByVersionId.get(versionId)!);
  }
  return imported;
}

/**
 * The publications whose completion has yet to finish. One an earlier server
 * recorded may name another upload's object before any version does. A row whose
 * record cannot be decoded is left out: no completion can finish it either.
 */
async function readOpenPublications(db: Adapter, namespace: string): Promise<CompletionPublication[]> {
  const model = 'uploadSessions';
  const open = await db.findMany<{ uploadSessionId: string }>({
    model, where: [{ field: 'status', operator: 'eq', value: 'publishing' }], select: ['uploadSessionId'], namespace,
  });
  const rows = await Promise.all(open.map(({ uploadSessionId }) => db.findOne<{ completionPublication?: CompletionPublication | null }>({
    model, where: [{ field: 'uploadSessionId', operator: 'eq', value: uploadSessionId }], select: ['completionPublication'], namespace,
  }).catch((error: unknown) => {
    if (error instanceof SyntaxError || (error instanceof TypeError && error.message.includes('contains invalid JSON text'))) return null;
    throw error;
  })));
  return rows.flatMap((row) => row?.completionPublication ?? []);
}

/**
 * `findReferencedStorageRefs`, with the refs unfinished imports claim reported
 * apart. A delete of an upload's object that follows is safe against imports:
 * `importObject` publishes no version for an upload key, so only claims and
 * versions an earlier server wrote are left to find. With `anyTarget` the files
 * are read before the versions, so an import seen between the two shows its
 * claim or its version. The reads need the primary database, not a replica that
 * may lag behind it.
 */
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

  // Before the versions: a publication that finishes meanwhile has its version seen.
  const publications = await readOpenPublications(db, namespace);
  const readVersions = () => db.findMany<{
    fileId: string; versionId: string; storageKey: string; storageTarget?: string | null;
  }>({
    model: 'fileVersions',
    where: [],
    select: ['fileId', 'versionId', 'storageKey', 'storageTarget'],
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

  for (const candidate of candidates) {
    const { target, key } = parseStorageRef(candidate);
    if (publications.some((open) => open.storageKey === key &&
      (lookup.anyTarget || open.storageTarget == null || open.storageTarget === target))) referenced.add(candidate);
  }

  const unplacedByKey = new Map<string, string[]>();
  for (const candidate of lookup.matchUnplaced ?? []) {
    const { key } = parseStorageRef(candidate);
    unplacedByKey.set(key, [...(unplacedByKey.get(key) ?? []), candidate]);
  }
  for (const version of allVersions) {
    if (isExcluded(version)) continue;
    noteReference(resolveStorageTarget(policyFor(version.fileId)), version.storageKey);
    if (version.storageTarget) noteReference(version.storageTarget, version.storageKey);
    else for (const candidate of unplacedByKey.get(version.storageKey) ?? []) referenced.add(candidate);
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
      else for (const candidate of unplacedByKey.get(artifact.storageKey) ?? []) referenced.add(candidate);
    }
  }

  return { referenced, claimed };
}
